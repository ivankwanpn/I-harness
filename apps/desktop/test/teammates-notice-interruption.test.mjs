import { randomUUID } from 'node:crypto'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { takeComposerRecovery, writeComposerRecovery } from '../src/composer-recovery.mjs'
import { timelineRows } from '../src/view.mjs'
import { startWorkspaceWorker } from './fixtures/workspace-worker.mjs'

// The child runs the real worker. Pause only the Desktop host's call to the
// public core API, after its append succeeded and before the next operation.
function pauseAfter(name) {
  const preload = `
    import { registerHooks } from 'node:module'
    registerHooks({
      resolve(specifier, context, next) {
        const resolved = next(specifier, context)
        if (specifier !== '@ih-neo/core' || !context.parentURL?.endsWith('/desktop/src/host.mjs')) return resolved
        const url = JSON.stringify(resolved.url)
        const code = 'import * as core from ' + url + '; export * from ' + url + ';' +
          'export async function ${name}(...args) {' +
          '  const row = await core.${name}(...args);' +
          '  process.send({ event: { type: "test/paused", inputId: row.inputId } });' +
          '  await new Promise(() => {});' +
          '}'
        return { url: 'data:text/javascript;base64,' + Buffer.from(code).toString('base64'), shortCircuit: true }
      },
    })
  `
  return '--import=data:text/javascript;base64,' + Buffer.from(preload).toString('base64')
}

const report = 'The shared result is 42.'
const draft = { text: 'Private unsent draft', delivery: 'queue' }
const queued = { inputId: 'queued', text: 'Unrelated queued question' }
const call = (id, tool, args) => ({ id, tool, args })
const spawn = name => call('spawn-' + name, 'subagent', {
  name, role: 'reviewer', description: name, prompt: 'Read for ' + name,
})
const wait = name => call('wait-' + name, 'wait_agent', { targets: [name], timeoutMs: 15000 })
const notice = input => input.origin?.purpose === 'teammate'
const ticket = ({ inputId, admitted }) => ({ inputId, admitted })

// Reconstruct the durable queue independently of the cold view's filtering.
function pendingTickets(view) {
  const tickets = new Map()
  for (const { revision, fact } of view.events) {
    const { inputId, type } = fact
    if (type === 'input/admitted') tickets.set(inputId, { inputId, admitted: revision })
    if (type === 'turn/start' || type === 'input/cancelled') tickets.delete(inputId)
  }
  return [...tickets.values()]
}

async function fixture(handleTool) {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-notice-interruption-'))
  const workspace = path.join(scratch.path, 'project')
  const workers = [], errors = [], requests = [], received = new Map()
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 24, completion_tokens: 6 }),
    onError: error => errors.push(error.message),
    handleTool({ body, result, offered }) {
      const prompt = body.messages.at(-1).content
      if (body.messages.some(m => m.content?.includes(draft.text) || m.content === queued.text))
        throw Error('Sent dormant text')
      const send = action => {
        if (!offered.includes(action.tool)) throw Error('Unavailable ' + action.tool)
        requests.push(action.id)
        return action
      }
      if (result) {
        if (received.has(result.id)) throw Error('Repeated tool result ' + result.id)
        received.set(result.id, result.content)
      }
      return handleTool(prompt, result, send, body)
    },
  })
  onTestFinished(async () => {
    for (const w of workers) {
      if (w.child.exitCode === null && w.child.signalCode === null) w.child.kill()
      await w.exited
    }
    await peer.close()
    await scratch.remove()
  })
  await mkdir(workspace)
  await writeFile(path.join(workspace, 'shared.txt'), '42')
  let active, send, sessionId, birth
  const rpc = (kind, args = {}) => send(kind, { sessionId, ...args })
  const open = () => rpc('open', { draft: { inputId: 'unsent', text: draft.text, attemptBirth: birth } })
  const usage = async () => (await rpc('teammates/usage', { birth })).usage
  const launch = async pause => {
    active = startWorkspaceWorker(scratch.path, {
      IH_NEO_BASE_URL: peer.baseUrl, IH_NEO_PROTOCOL: 'chat', IH_NEO_MODEL: 'ledger', IH_NEO_API_KEY: 'synthetic',
      ...(pause && { NODE_OPTIONS: pauseAfter(pause) }),
    })
    workers.push(active)
    send = active.client(randomUUID())
    await send('init', { workspace })
    sessionId ??= (await send('create', { mode: 'workspace' })).sessionId
    const view = await open()
    birth ??= view.birth
    expect(view.birth).toBe(birth)
    expect(view.draftReceipt).toBeUndefined()
    return view
  }
  const kill = async () => {
    expect(active.child.kill('SIGKILL')).toBe(true)
    expect((await active.exited)[1]).toBe('SIGKILL')
  }
  const stop = async () => {
    active.child.send({ kind: 'shutdown-all' })
    expect(await active.exited).toEqual([0, null])
  }
  const until = async read => {
    let value
    await vi.waitFor(async () => {
      if (!errors.length) expect(value = await read(), requests.join(',')).toBeTruthy()
    }, { timeout: 15000, interval: 60 })
    expect(errors).toEqual([])
    return value
  }
  const approval = name => until(() => active.events.find(m => m.event.item?.callId === 'spawn-' + name)?.event.item)
  const decide = item => rpc('approval/decide', { token: item.token, decision: 'allow', repeat: 'once' })
  const submit = input => rpc('submit', { ...input, mode: 'workspace', approval: 'ask-changes' })
  const sent = view => view.events.filter(e => e.fact.type === 'tool/result').map(e => e.fact.callId)
  const retired = view => view.events.filter(e => e.fact.type === 'input/cancelled').map(e => e.fact.inputId)
  const interrupt = async (stale, firstNotice) => {
    await kill()
    const first = await launch(firstNotice ? 'cancelQueuedInput' : 'acknowledgeInterruptedTurn')
    expect(first.unconfirmed).toMatchObject({ inputId: 'lead' })
    const { inputId, start } = first.unconfirmed
    if (stale) await expect(decide(stale)).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
    const interrupted = rpc('acknowledge', { inputId, start }).catch(error => error)
    const paused = await until(() => active.events.find(m => m.event.type === 'test/paused')?.event)
    expect(paused.inputId).toBe(firstNotice ?? inputId)
    await kill()
    expect((await interrupted).message).toContain('Worker closed')
    return { inputId, start }
  }
  await launch()
  await rpc('teammates/mode', { enabled: true })
  return { peer, requests, received, workers, errors, rpc, sessionId, workspace, birth, open, usage,
    launch, stop, until, approval, decide, submit, sent, retired, interrupt, events: () => active.events }
}

it.each([0, 1])('reopens twice after %i read notices were retired before a second worker crash', async cancelled => {
  let alphaRef, handoff
  const { peer, requests, received, workers, errors, rpc, sessionId, workspace, birth, open, usage,
    launch, stop, until, approval, decide, submit, sent, retired, interrupt, events } =
    await fixture((prompt, result, send, body) => {
      if (!result) {
        if (prompt === 'Review shared work') return send(spawn('alpha'))
        if (prompt.startsWith('Read for ')) return send(call('file-' + prompt.split(' ').at(-1), 'read_file', { path: 'shared.txt' }))
        if (prompt === 'Integrate the alpha receipt') {
          const record = body.messages.findLast(m => m.content?.startsWith('Local interruption record.'))
          handoff = JSON.parse(record.content.split('\n').at(-1))
          alphaRef = handoff.receipts.find(r => r.callId === 'wait-alpha')?.ref
          if (!alphaRef) throw Error('No historical alpha receipt')
          return send(call('select-reader', 'tool_search', { names: ['read_saved_output'] }))
        }
        throw Error('Unexpected model wake')
      }
      if (result.id.startsWith('file-')) {
        if (JSON.parse(result.content).content.trim() !== '42') throw Error('Unexpected read')
        return { text: report }
      }
      switch (result.id) {
        case 'spawn-alpha': return send(wait('alpha'))
        case 'wait-alpha': return send(spawn('gamma'))
        case 'spawn-gamma': return send(wait('gamma'))
        case 'wait-gamma': return send(spawn('beta'))
        // Beta has the same summary but was never presented via wait or list.
        case 'spawn-beta': return send(spawn('unapproved'))
        case 'select-reader': return send(call('recover', 'read_saved_output', { kind: 'read', ref: alphaRef, limit: 16000 }))
        case 'recover': {
          const [alpha] = JSON.parse(JSON.parse(result.content).text).agents
          return { text: 'Integrated ' + alpha.name + ' — ' + JSON.parse(alpha.lastReceipt.summary).answer }
        }
        default: throw Error('Unexpected result ' + result.id)
      }
    })
  const storage = new Map()
  const composer = { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) }

  expect(writeComposerRecovery(composer, workspace, sessionId, { draft })).toBe(true)
  await submit({ inputId: 'lead', text: 'Review shared work' })
  const reports = []
  for (const name of ['alpha', 'gamma', 'beta']) {
    await decide(await approval(name))
    // Pin each admitted ID before authorizing the next, independently of the text.
    reports.push(await until(async () => (await open()).pending.filter(notice)[reports.length]))
  }
  const stale = await approval('unapproved')
  await submit(queued)
  const initial = await open()
  const ids = reports.map(r => r.inputId)
  expect(new Set(ids).size).toBe(3)
  expect(new Set(reports.map(r => r.text)).size).toBe(1)
  expect(JSON.parse(reports[0].text).answer).toBe(report)
  const queue = initial.pending.filter(i => i.status === 'queued')
  expect(queue.map(r => r.inputId)).toEqual([...ids, queued.inputId])
  const results = ['spawn-alpha', 'wait-alpha', 'spawn-gamma', 'wait-gamma', 'spawn-beta']
  expect(sent(initial)).toEqual(results)
  const ref = initial.events.find(e => e.fact.callId === 'wait-alpha').outputRef
  expect(ref).toMatch(/^ro1\./)
  const original = received.get('wait-alpha')
  expect(JSON.parse(original).agents[0]).toMatchObject({ name: 'alpha', lastReceipt: { summary: reports[0].text } })
  const total = await usage()
  const before = { model: peer.calls.length, requested: requests.length, returned: received.size,
    childReads: requests.filter(id => id.startsWith('file-')).length,
    spawns: results.filter(id => id.startsWith('spawn-')).length, tokens: total.knownTotalTokens }
  expect(before).toEqual({ model: 12, requested: 9, returned: 8, childReads: 3, spawns: 3, tokens: 360 })
  // An interrupted lead has known charges, but no completed final response.
  expect(total).toMatchObject({ attempts: 12, totalReports: 12, knownTotalTokens: 360, complete: false })
  expect(total.byAgent.filter(a => !a.isRoot)).toHaveLength(3)
  await interrupt(stale, cancelled ? ids[0] : undefined)

  const verify = async (view, count) => {
    expect(view.unconfirmed).toBeNull()
    expect(view.dormantQueue).toBe(true)
    expect(pendingTickets(view)).toEqual(queue.slice(count).map(ticket))
    expect(view.pending).toEqual(queue.slice(2))
    expect(retired(view)).toEqual(ids.slice(0, count))
    expect(view.events.filter(e => e.fact.type === 'turn/interrupted')).toHaveLength(1)
    expect(view.events.filter(e => e.fact.type === 'turn/start').map(e => e.fact.inputId)).toEqual(['lead'])
    expect(view.events.some(e => e.fact.inputId === 'unsent')).toBe(false)
    expect(takeComposerRecovery(composer, workspace, sessionId)).toEqual({ draft, attempt: null })
    const rows = timelineRows(view.events)
    for (const [i, item] of reports.entries()) {
      const row = rows.find(r => r.id === 'teammate-report:' + item.admitted)
      expect(row.turn.id).toBe(item.inputId)
      if (i < count) expect(row).toMatchObject({ kind: 'message', role: 'assistant', text: expect.stringContaining(report) })
      else expect(row.detail).toContain(report)
    }
    const page = await rpc('outputs/page', { birth, readerId: 'history', query: { kind: 'read', ref, limit: 16000 } })
    await rpc('outputs/close', { readerId: 'history' })
    expect(page.text).toBe(original)
    const roster = (await rpc('teammates/quarantine/read')).agents.filter(a => !a.isRoot)
    expect(roster.map(a => a.name).sort()).toEqual(['alpha', 'beta', 'gamma'])
    for (const agent of roster) {
      expect(agent.parentId).toBe(sessionId)
      expect(agent.lastReceipt.summary).toBe(reports[0].text)
      const work = await rpc('teammates/activity', { birth, memberId: agent.id })
      expect(work).toMatchObject({ turns: 1, calls: [{ name: 'read_file', state: 'completed' }] })
    }
    expect(sent(view)).toEqual(results)
    const current = await usage()
    expect(current).toMatchObject({ attempts: total.attempts, totalReports: total.totalReports,
      knownTotalTokens: total.knownTotalTokens, complete: false })
    expect(current.byAgent.filter(a => !a.isRoot)).toEqual(total.byAgent.filter(a => !a.isRoot))
    expect(peer.calls).toHaveLength(before.model)
    expect(requests).toHaveLength(before.requested)
    expect(received.size).toBe(before.returned)
    expect(errors).toEqual([])
    return roster
  }

  const second = await launch()
  await verify(second, cancelled)
  // The visible head is the unread report. An older window can still send
  // the original durable head ticket, but cannot skip the unread notice.
  await expect(rpc('resumeQueue', ticket(queue[3]))).rejects.toMatchObject({ code: 'QUEUE_CHANGED' })
  expect((await open()).headRevision).toBe(second.headRevision)
  const retry = () => rpc('resumeQueue', ticket(queue[cancelled]))
  const head = await retry()
  expect(head).toMatchObject({ inputId: ids[cancelled], status: 'cancelled' })
  expect(await retry()).toEqual(head)
  const settled = await open()
  await verify(settled, 2)
  expect(settled.headRevision - second.headRevision).toBe(2 - cancelled)
  await stop()

  const third = await launch()
  const roster = await verify(third, 2)
  expect(third.headRevision).toBe(settled.headRevision)
  const restored = { reopens: 2, extraModel: peer.calls.length - before.model, extraTools: received.size - before.returned,
    extraRequests: requests.length - before.requested, retired: retired(third).length,
    pending: third.pending.map(item => notice(item) ? 'unread' : 'human'), tokens: (await usage()).knownTotalTokens }
  await expect(decide(stale)).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
  await submit({ inputId: 'integrate', text: 'Integrate the alpha receipt' })
  const end = await until(() => events().map(m => m.event.record?.fact)
    .find(f => f?.type === 'turn/end' && f.inputId === 'integrate'))
  expect(end.answer).toBe('Integrated alpha — ' + report)
  expect(alphaRef).toBe(ref)
  expect(handoff.inputId).toBe('lead')
  expect(handoff.receipts.find(row => row.callId === 'spawn-unapproved')).toMatchObject({state:'not-started'})
  expect(handoff.scope.reportCount).toBe(roster.length)
  expect(handoff.scope.reports).toHaveLength(roster.length)
  for (const agent of roster) {
    expect(handoff.scope.reports).toContainEqual({
      memberId: agent.id, role: agent.role, status: agent.status, activeTurnId: agent.activeTurnId,
      delivered: { turnId: agent.lastReceipt.turnId, status: agent.lastReceipt.status },
    })
  }
  expect(JSON.stringify(handoff)).not.toContain(report)
  expect(JSON.parse(received.get('recover')).text).toBe(original)
  const done = await open()
  expect(done.pending).toEqual(queue.slice(2))
  expect(done.dormantQueue).toBe(true)
  expect(retired(done)).toEqual(ids.slice(0, 2))
  expect(done.events.filter(e => e.fact.type === 'turn/start').map(e => e.fact.inputId)).toEqual(['lead', 'integrate'])
  expect(sent(done)).toEqual([...results, 'select-reader', 'recover'])
  const after = await usage()
  expect(after).toMatchObject({ attempts: 15, totalReports: 15, knownTotalTokens: 450, complete: false })
  expect(after.byAgent.filter(a => !a.isRoot)).toEqual(total.byAgent.filter(a => !a.isRoot))
  expect(peer.calls).toHaveLength(15)
  expect(requests.slice(before.requested)).toEqual(['select-reader', 'recover'])
  expect(takeComposerRecovery(composer, workspace, sessionId)).toEqual({ draft, attempt: null })
  expect(errors).toEqual([])
  await stop()
  const reopened = await launch()
  expect(reopened.pending).toEqual(queue.slice(2))
  expect(pendingTickets(reopened)).toEqual(queue.slice(2).map(ticket))
  expect(reopened.dormantQueue).toBe(true)
  expect(peer.calls).toHaveLength(15)
  await stop()
  expect(workers.flatMap(w => w.events).filter(m => ['fault', 'teammates/lifecycle-error'].includes(m.event.type))).toEqual([])
  console.info('R4R9 ' + JSON.stringify({ cancelled, before, restored, integration: {
    model: peer.calls.length - before.model, tools: received.size - before.returned,
    tokens: after.knownTotalTokens, complete: after.complete, pending: done.pending.length,
  } }))
}, 90000)

it.each(['missing follow-up', 'PTC count only'])('keeps the unread report across both crashes with %s', async scenario => {
  const count = scenario === 'PTC count only'
  const gate = Promise.withResolvers()
  const { peer, requests, received, rpc, open, usage, launch, stop, until, decide, submit, sent, retired, interrupt, events } =
    await fixture((prompt, result, send) => {
      if (prompt === 'Read for alpha') return { text: report }
      if (!result && prompt === 'Check the report') {
        if (!count) return send(spawn('alpha'))
        return send(call('hidden', 'run_code', { code: [
          'await tools.subagent(' + JSON.stringify(spawn('alpha').args) + ')',
          'const full = await tools.wait_agent({targets:["alpha"],timeoutMs:10000})',
          'inspect({count:full.agents.length})',
        ].join('\n') }))
      }
      if (result?.id === 'spawn-alpha') return send(wait('alpha'))
      if (result?.id === 'wait-alpha') return gate.promise
      if (result?.id === 'hidden') return send(call('next', 'run_code', {
        code: 'await tools.subagent(' + JSON.stringify(spawn('unapproved').args) + ')',
      }))
      throw Error('Unexpected model wake')
    })
  if (count) await rpc('ptc/mode', { enabled: true })
  await submit({ inputId: 'lead', text: 'Check the report' })
  const pending = i => until(() => events().filter(m => m.event.item?.token)[i]?.event.item)
  const first = await pending(0)
  // A newer queued human request has priority over injecting mail into the
  // current step. Keep a genuine uninspected report behind this boundary.
  if (count) await submit(queued)
  await decide(first)
  const message = await until(async () => (await open()).pending.find(notice))
  const seen = await until(() => received.get(count ? 'hidden' : 'wait-alpha'))
  const stale = count && await pending(1)
  if (count) {
    expect(seen).not.toContain(report)
    expect(JSON.parse(seen)).toEqual({
      type: 'ptc/run', version: 1, status: 'completed', partial: false, value: { count: 1 },
      calls: [{ tool: 'subagent', status: 'success' }, { tool: 'wait_agent', status: 'success' }],
    })
  } else expect(seen).toContain(report)
  const before = peer.calls.length
  const total = await usage()
  expect(requests).toEqual(count ? ['hidden', 'next'] : ['spawn-alpha', 'wait-alpha'])
  expect(total).toMatchObject({ knownTotalTokens: 90, complete: false })
  let turn
  try { turn = await interrupt(stale) }
  finally { gate.resolve({ text: 'Closed' }) }
  for (let i = 0; i < 2; i++) {
    const restored = await launch()
    expect(restored.events.filter(e => e.fact.type === 'turn/interrupted')).toHaveLength(1)
    await rpc('acknowledge', turn)
    const view = await open()
    expect(view.headRevision).toBe(restored.headRevision)
    expect(view.pending.map(ticket)).toEqual(count
      ? [expect.objectContaining({ inputId: queued.inputId }), ticket(message)]
      : [ticket(message)])
    expect(view.pending.at(-1)).toEqual(message)
    expect(view.dormantQueue).toBe(true)
    expect(retired(view)).toEqual([])
    expect(sent(view)).toEqual(count ? ['hidden'] : ['spawn-alpha', 'wait-alpha'])
    expect((await rpc('teammates/quarantine/read')).agents.filter(a => !a.isRoot)).toMatchObject([{ name: 'alpha' }])
    expect(await usage()).toMatchObject({ knownTotalTokens: total.knownTotalTokens, complete: false })
    expect(peer.calls).toHaveLength(before)
    await stop()
  }
  console.info('R4R9 ' + JSON.stringify({ scenario, reopens: 2, unread: 1, modelBefore: before,
    extraModel: peer.calls.length - before, tokens: total.knownTotalTokens,
    requested: requests.length, returned: received.size }))
}, 90000)
