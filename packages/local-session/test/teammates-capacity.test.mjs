import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createTeammatesService, createTeammatesTools, localWorkspace } from '@ih-neo/local-session'
import { BIRTH, CONFIG, ROOT_ACTOR, SESSION, createFixture } from './teammates-fixture.mjs'

const binding = { version: 1, model: 'fixture', profile: null, fingerprint: 'e'.repeat(64) }
const wait = condition => vi.waitFor(condition, { interval: 20, timeout: 10000 })

async function fixture(limit = 1) {
  const f = await createFixture({ faulty: false })
  const project = path.join(f.directory, 'workspace')
  await mkdir(project)
  const ws = await localWorkspace(project, { home: path.join(f.directory, 'home') })
  const opened = [], generated = [], disposed = [], writers = []
  const holds = new Map()
  const pause = key => {
    const gate = Promise.withResolvers()
    holds.set(key, gate)
    return () => gate.resolve()
  }
  // Keep the actual commit-log handle so a closed writer can be distinguished
  // from a released model or an idle-but-resident child.
  const workspace = {
    ...ws,
    location(...args) {
      const loc = ws.location(...args)
      return {
        ...loc,
        async writer(existing) {
          const log = await loc.writer(existing)
          writers.push(log)
          return log
        },
      }
    },
  }
  let service, tools
  const open = async () => {
    service = await createTeammatesService({
      workspace, root: { sessionId: SESSION, birth: BIRTH }, config: CONFIG, ledgerRoot: f.root,
      maxActiveSubagents: async () => limit,
      rootSink: {
        async deliverMessage(effect) {
          await holds.get('delivery')?.promise
          return { inputId: effect.messageId, reportOnly: true }
        },
        async startTurn() { throw Error('A report-only message must not start a turn.') },
      },
      modelFactory(selection) {
        opened.push(selection)
        const index = opened.length
        return {
          binding,
          async generate(request, emit) {
            generated.push({ index, inputId: request.inputId, name: selection.name })
            await holds.get(selection.name)?.promise
            emit('Result for ' + selection.name)
            return { type: 'end' }
          },
          async dispose() {
            disposed.push(index)
            await holds.get('close-' + index)?.promise
          },
        }
      },
    })
    tools = Object.fromEntries(createTeammatesTools(service).map(t => [t.definition.name, t]))
  }
  onTestFinished(async () => {
    for (const gate of holds.values()) gate.resolve()
    await service?.close()
    await ws.close()
  })
  await open()
  let sequence = 0
  const run = (tool, args = {}) => tools[tool].execute(args, {
    sessionId: SESSION, inputId: 'lead', request: 2, start: 1, callId: 'call' + (++sequence),
    signal: new AbortController().signal,
  })
  const spawn = name => run('subagent', {
    name, role: 'reviewer', description: 'Review a change', prompt: 'Give a short verdict.',
  })
  return {
    run, spawn, pause, opened, generated, disposed, writers, tools, ledger: f.ledger(),
    get service() { return service },
    setLimit(value) { limit = value },
    async reopen() { await service.close(); await open() },
  }
}

it('serializes concurrent admissions and rechecks idle wakes while preserving work already accepted', async () => {
  const f = await fixture(2)
  const releaseA = f.pause('alpha')
  const releaseB = f.pause('beta')
  const [first, second, overflow] = await Promise.all(['alpha', 'beta', 'gamma'].map(f.spawn))
  expect([first.errorCode, second.errorCode]).toEqual([undefined, undefined])
  expect(overflow).toMatchObject({ errorCode: 'TEAMMATE_CAPACITY', content: expect.stringMatching(/2\/2.*list_agents.*wait_agent/) })
  expect(f.tools.list_agents.concurrencySafe).toBe(true)
  const roster = JSON.parse((await f.run('list_agents')).content)
  expect(roster.capacity).toEqual({ active: 2, limit: 2 })
  expect(roster.agents.filter(m => m.slotOccupied).map(m => m.role)).toEqual(['reviewer', 'reviewer'])
  f.setLimit(1)
  const followUp = await f.run('send_message', { target: 'alpha', message: 'One more detail.' })
  expect(followUp.errorCode).toBeUndefined()
  expect((await f.service.listAgents()).capacity).toEqual({ active: 2, limit: 1 })
  releaseB()
  await wait(() => expect(f.disposed).toEqual([2]))
  const refused = await f.run('send_message', { target: 'beta', message: 'Cannot start yet.' })
  expect(refused).toMatchObject({ errorCode: 'TEAMMATE_CAPACITY', content: expect.stringContaining('1/1') })
  expect(f.opened).toHaveLength(2)
  releaseA()
  await wait(() => expect(f.disposed).toEqual([2, 1]))
  expect(f.generated.filter(row => row.name === 'alpha').map(row => row.index)).toEqual([1, 1])
  expect((await f.service.listAgents()).capacity).toEqual({ active: 0, limit: 1 })
  expect((await f.service.inspect()).state.messages.some(m => m.body === 'Cannot start yet.')).toBe(false)
  expect((await f.spawn('alpha')).content).toMatch(/name-taken.*send_message/)
  expect((await f.spawn('gamma')).errorCode).toBeUndefined()
  await wait(() => expect(f.disposed).toHaveLength(3))
}, 30000)

it('releases the child before parent delivery and joins that publication at close', async () => {
  const f = await fixture()
  const deliver = f.pause('delivery')
  await f.spawn('alpha')
  await wait(() => expect(f.writers.map(log => log.open)).toEqual([false]))
  const done = vi.fn()
  const closed = f.service.close().then(done)
  await new Promise(resolve => setImmediate(resolve))
  expect(done).not.toHaveBeenCalled()
  deliver()
  await closed
  const { state } = await f.ledger.read()
  expect(state.receipts).toHaveLength(1)
  expect(state.messages.filter(row => row.kind === 'completion')).toHaveLength(1)
}, 30000)

it('keeps every name, recent receipts and unconsumed mail when the roster outgrows the historical limit', async () => {
  const f = await fixture()
  // Replay host-attested facts without paying for a model or consuming any
  // notifications. The recorded child sessions stay cold throughout.
  let revision = 0
  const host = { kind: 'host' }
  const apply = async (actor, command) => {
    const result = await f.ledger.apply(actor, { ...command, expectedRevision: revision })
    expect(result.status).toBe('applied')
    revision = result.revision
    return result.state
  }
  for (let i = 1; i <= 9; i++) {
    const name = 'reader-' + i
    const state = await apply(ROOT_ACTOR, {
      type: 'spawn', operationId: name, name, role: 'reviewer', description: 'Read', kind: 'fresh',
    })
    const memberId = state.members.at(-1).id
    await apply(host, { type: 'member-launched', memberId, operationId: name, sessionId: 'session-' + i })
    await apply(host, { type: 'turn-started', memberId, turnId: name })
    await apply(host, { type: 'turn-completed', memberId, turnId: name, summary: 'Result ' + i })
  }
  const [first, second, all, selected] = await Promise.all([
    f.run('list_agents'), f.run('list_agents'), f.run('wait_agent', { timeoutMs: 0 }),
    f.run('wait_agent', { targets: ['reader-1'], timeoutMs: 0 }),
  ])
  expect(first).toEqual(second)
  const list = JSON.parse(first.content)
  expect(list.capacity).toEqual({ active: 0, limit: 1 })
  expect(list.agents).toHaveLength(10)
  expect(list.agents[1]).toMatchObject({
    name: 'reader-1', status: 'idle', slotOccupied: false, lastReceipt: { status: 'completed', summaryOmitted: true },
  })
  expect(list.agents.filter(m => m.lastReceipt?.summary)).toHaveLength(8)
  const pending = JSON.parse(all.content)
  // Compact results keep text once: only the oldest agent's omitted
  // summary must still be inline. Resolve every other entry in this response.
  expect(pending.messages.map((m, i) => {
    if (i === 0) {
      expect(m.bodyRef).toBeUndefined()
      return m.body
    }
    expect(m.body).toBeUndefined()
    expect(m.bodyRef).toBe(`agents[${i}].lastReceipt.summary`)
    expect(m.completion.summaryRef).toBe(m.bodyRef)
    expect(pending.agents[i].id).toBe(m.from)
    return pending.agents[i].lastReceipt.summary
  })).toEqual(Array.from({ length: 9 }, (_, i) => 'Result ' + (i + 1)))
  const full = JSON.parse((await f.run('wait_agent', { timeoutMs: 0, fullDetails: true })).content)
  expect(full.messages.map(m => m.body)).toEqual(Array.from({ length: 9 }, (_, i) => 'Result ' + (i + 1)))
  expect(pending.agents[0].lastReceipt).toMatchObject({ summaryOmitted: true })
  expect(JSON.parse(selected.content).agents[0].lastReceipt.summary).toBe('Result 1')
  expect((await f.service.listAgents()).agents[1].lastReceipt.summary).toBe('Result 1')
  expect((await f.ledger.read()).state.revision).toBe(revision)
  expect(f.opened).toEqual([])
}, 30000)

it('waits for delayed disposal before reopening the same role, writer and route exactly once', async () => {
  const f = await fixture()
  const release = f.pause('close-1')
  const first = JSON.parse((await f.spawn('alpha')).content).member
  await wait(() => expect(f.disposed).toEqual([1]))
  const send = f.run('send_message', { target: first.id, message: 'Follow up while closing.' })
  await wait(async () => expect((await f.service.listAgents()).capacity.active).toBe(1))
  expect(f.opened).toHaveLength(1)
  expect(f.writers[0].open).toBe(true)
  release()
  expect((await send).errorCode).toBeUndefined()
  await wait(() => expect(f.writers.map(log => log.open)).toEqual([false, false]))
  expect(f.disposed).toEqual([1, 2])
  expect(f.opened[1]).toMatchObject({
    memberId: first.id, role: 'reviewer', sessionId: f.opened[0].sessionId, previousBinding: binding,
  })
  expect(f.opened[1].capabilities).not.toContain('edit')
  const before = await f.service.inspect()
  await f.reopen()
  expect(f.service.restored).toEqual([])
  expect(f.opened).toHaveLength(2)
  expect((await f.service.inspect()).state.receipts).toEqual(before.state.receipts)
  expect((await f.run('send_message', { target: 'alpha', message: 'Review the final version.' })).errorCode)
    .toBeUndefined()
  await wait(() => expect(f.writers.map(log => log.open)).toEqual([false, false, false]))
  expect(f.opened[2]).toMatchObject({ memberId: first.id, previousBinding: binding })
  expect(f.generated.map(row => row.index)).toEqual([1, 2, 3])
  expect(new Set(f.generated.map(row => row.inputId)).size).toBe(3)
}, 30000)
