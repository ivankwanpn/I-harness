import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { GOAL_V3_RUN_JOURNAL_KIND, goalV3RunJournal, localWorkspace, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '@ih-neo/test-support'
import { createDesktopHost } from '../src/host.mjs'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const sessionId = 'main'
const start = {
  selection: { profile: 'local', model: 'fixture', reasoningEffort: 'high' },
  mode: 'workspace', approval: 'ask-changes',
}
const create = {
  type: 'create', commandId: 'panel-create', expected: null,
  objective: 'Read proof.txt exactly once.', maxGoalRounds: 2,
}

async function fixture(action, { failActivation = false } = {}) {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-goal-control-'))
  const workspace = path.join(scratch.path, 'workspace')
  const home = path.join(scratch.path, 'home')
  const settings = path.join(scratch.path, 'settings')
  await mkdir(workspace)
  await mkdir(settings)
  await writeFile(path.join(workspace, 'proof.txt'), 'unique evidence\n')
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('IH_NEO_HOME', home)
  vi.stubEnv('NEO_LOCAL_GOAL_TEST', 'loopback-only')
  vi.stubEnv('NO_PROXY', '*')
  const hold = Promise.withResolvers()
  let foreground = false
  let humanCalls = 0
  let chatGoal
  const reads = []
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 30, completion_tokens: 8, total_tokens: 38 }),
    async handleTool({ result }) {
      if (action === 'chat' && humanCalls === 0) {
        humanCalls++
        return { tool: 'create_goal', id: 'human-create', args: { objective: create.objective, max_goal_rounds: 2 } }
      }
      if (result?.id === 'human-create') {
        humanCalls++
        chatGoal = JSON.parse(result.content)
        await hold.promise
        return { text: 'Goal created.' }
      }
      if (foreground) {
        foreground = false
        humanCalls++
        await hold.promise
        return { text: 'Foreground finished.' }
      }
      if (!result) return { tool: 'read_file', args: { path: 'proof.txt' }, id: 'read-proof' }
      reads.push(result)
      await hold.promise
      return { text: 'Evidence checked.' }
    },
  })
  const transport = globalThis.fetch
  vi.stubGlobal('fetch', (url, options) => {
    if (new URL(url instanceof Request ? url.url : url).origin !== peer.baseUrl) throw Error('Unexpected transport')
    return transport(url, { ...options, redirect: 'error' })
  })
  await writeFile(path.join(settings, 'settings.json'), JSON.stringify({
    llm: { providers: { local: {
      protocol: 'openai-completions', apiKeyEnv: 'NEO_LOCAL_GOAL_TEST', baseURL: peer.baseUrl,
      models: ['fixture', 'alternative'].map(id => ({ id, name: id })),
    } } },
  }))
  const ws = await localWorkspace(workspace, { home })
  // Create only the real workspace journal. There is no preparatory model request.
  const birth = await withResource(await ws.location(sessionId, { workspaceEdits: true }).writer(false),
    log => log.records()[0].digest)
  const notices = []
  let ledger, ledgerRoot, host, other
  let injected = 0
  const storage = {
    ...ws.storage,
    async createCommitLog(options, input) {
      if (input.header?.kind === GOAL_V3_RUN_JOURNAL_KIND) {
        ledgerRoot = options.root
        ledger = goalV3RunJournal(ws.storage, options.root, sessionId, birth, ws.assertWorkspace, { stateRoot: home })
        if (failActivation) {
          failActivation = false
          injected++
          throw Error('Interrupted before writing the activation')
        }
      }
      return ws.storage.createCommitLog(options, input)
    },
  }
  const openHost = () => createDesktopHost({
    workspace, home, storage,
    // A native full-access grant is available only to hosts with a runner.
    openLocalRunner: async () => ({ shell: 'powershell', run: () => { throw Error('Unexpected command') } }),
  }, notice => notices.push(notice))
  const rpc = (kind, payload = {}) => host.request(kind, { sessionId, ...payload })
  const reopen = async () => {
    await host?.close()
    host = await openHost()
    expect((await rpc('open')).birth).toBe(birth)
  }
  async function secondWindow() {
    other = await openHost()
    const request = (kind, payload = {}) => other.request(kind, { sessionId, ...payload })
    expect((await request('open')).birth).toBe(birth)
    return request
  }
  onTestFinished(async () => {
    hold.resolve()
    await other?.close()
    await host?.close()
    await peer.close()
    await ws.close()
    await scratch.remove()
  })
  await reopen()
  const command = action !== 'resume' ? create : {
    type: 'resume', commandId: 'panel-resume', expected: (await rpc('goal-v3/control', { command: create })).ref,
  }
  const control = (binding = start) => rpc('goal-v3/control', { command, start: binding })
  async function occupy() {
    foreground = true
    await rpc('submit', { ...start, inputId: 'human', text: 'Hold the foreground open.' })
    await vi.waitFor(() => expect(humanCalls).toBe(1), { timeout: 10000 })
  }
  async function inspect(request = rpc) {
    const { activation, goal } = await request('goal-v3/read')
    const record = await ledger?.read()
    const head = record && await withResource(
      await ws.storage.openCommitLog({ root: ledgerRoot, sessionId: birth }, 'read'),
      log => log.records().at(-1),
    )
    return {
      activation, status: goal?.status, halt: record?.halted?.code ?? null, runId: record?.runId?.slice(0, 12) ?? null,
      head: head ? head.seq + '.' + head.digest.slice(0, 12) : null, revision: goal?.revision,
      ticket: record?.current?.inputId?.slice(-12) ?? null, phase: record?.current?.phase ?? null,
      started: goal?.roundsStarted, closed: goal?.roundsClosed,
      arms: notices.filter(n => n.event === 'goal-v3/armed').length,
      admissions: notices.filter(n => n.record?.fact.type === 'input/admitted' && n.record.fact.origin?.kind === 'goal').length,
      injected, humanCalls, models: peer.calls.length - humanCalls,
      tools: notices.filter(n => n.record?.fact.type === 'tool/result').length,
      goalTools: notices.filter(n => n.record?.fact.type === 'tool/result' &&
        n.record.fact.inputId.startsWith('goal-v3-round:')).length,
    }
  }
  async function dispatched() {
    await vi.waitFor(() => expect(reads).toHaveLength(1), { timeout: 10000 })
    expect(reads[0].id).toBe('read-proof')
    expect(JSON.parse(reads[0].content).content).toBe('unique evidence\n')
    return vi.waitFor(async () => {
      const state = await inspect()
      expect(state).toMatchObject({
        activation: 'armed', runId: expect.any(String), ticket: expect.any(String), phase: 'dispatched',
        arms: 1, admissions: 1, started: 1, closed: 0, models: 2, tools: 1,
      })
      return state
    }, { timeout: 5000 })
  }
  async function afterDispatch(before, request = rpc) {
    const state = await inspect(request)
    // If work was wrongly dispatched, also collect its actual model and tool counts.
    if (state.admissions <= before.admissions) return state
    await vi.waitFor(() => expect(reads).toHaveLength(state.admissions), { timeout: 10000 })
    return inspect(request)
  }
  async function replay(before) {
    await control()
    return afterDispatch(before)
  }
  return {
    control, rpc, inspect, dispatched, replay, reopen, secondWindow, occupy, afterDispatch, created: () => chatGoal,
    release: () => hold.resolve(), ledger: () => ledger.read(),
  }
}

it('R7: stopping the human turn after create_goal arms but before first dispatch fences the goal', async () => {
  const f = await fixture('chat')
  const inputId = 'lead-create'
  await f.rpc('submit', { ...start, approval: 'scoped', inputId, text: 'Create a goal to read proof.txt once.' })
  await vi.waitFor(() => expect(f.created()?.activation).toBe('armed'), { timeout: 10000 })
  expect((await f.ledger()).originInputId).toBe(inputId)
  const before = await f.inspect()
  expect(before).toMatchObject({
    activation: 'armed', runId: expect.any(String), arms: 1, ticket: null,
    started: 0, admissions: 0, humanCalls: 2, tools: 1, models: 0, goalTools: 0,
  })
  await expect(f.rpc('cancel', { inputId })).resolves.toMatchObject({ status: 'stopped' })
  await vi.waitFor(async () => {
    const state = await f.inspect()
    expect(state.activation === 'disarmed' || state.admissions > 0).toBe(true)
  }, { timeout: 10000 })
  const after = await f.afterDispatch(before)
  console.log('R7 foreground stop', { before, after })
  expect(after).toMatchObject({
    activation: 'disarmed', status: 'paused', started: 0, admissions: 0, humanCalls: 2, tools: 1, models: 0, goalTools: 0,
  })
  expect((await f.rpc('open')).unconfirmed).toBeNull()
}, 30000)

it.each(['create', 'resume'])('E: duplicate %s keeps the dispatched ticket, run and original tool execution', async action => {
  const f = await fixture(action)
  await f.control() // Server committed and armed. Discard the reply before the caller retries.
  const before = await f.dispatched()
  const saved = await f.ledger()
  const after = await f.replay(before)
  console.log('R7 E', action, { before, after })
  expect(after).toEqual(before)
  expect(await f.ledger()).toEqual(saved)
}, 30000)

it.each(['create', 'resume'])('A: reloading and replaying an already armed %s cannot reactivate it', async action => {
  const f = await fixture(action)
  await f.control()
  const before = await f.dispatched()
  await f.reopen()
  const cold = await f.inspect()
  expect(cold).toEqual({ ...before, activation: 'disarmed' })
  const saved = await f.ledger()
  const after = await f.replay(cold)
  console.log('R7 A', action, { before, cold, after })
  expect(after).toEqual(cold)
  expect(await f.ledger()).toEqual(saved)
}, 30000)

it.each(['create', 'resume'])('A: a persisted %s activation without a ticket cannot start on replay after reopen', async action => {
  const f = await fixture(action)
  await f.occupy()
  await f.control()
  const before = await f.inspect()
  expect(before).toMatchObject({
    activation: 'armed', arms: 1, runId: expect.any(String), ticket: null, started: 0,
    humanCalls: 1, models: 0, tools: 0, admissions: 0,
  })
  const saved = await f.ledger()
  await f.reopen()
  const cold = await f.inspect()
  expect(cold).toEqual({ ...before, activation: 'disarmed' })
  const after = await f.replay(cold)
  console.log('R7 A before dispatch', action, { before, cold, after })
  expect(after).toEqual(cold)
  expect(await f.ledger()).toEqual(saved)
}, 30000)

it('A: a completed goal cannot restart when its original response is lost', async () => {
  const f = await fixture('create')
  const initial = await f.control()
  await f.dispatched()
  await f.rpc('goal-v3/control', { command: {
    type: 'complete', commandId: 'verified', expected: initial.ref, evidence: ['read-proof'],
  } })
  // Completing a goal does not kill the in-flight model response. Wait for the
  // original ticket to settle before measuring the effect of replay.
  f.release()
  await vi.waitFor(async () => expect((await f.ledger()).halted?.code).toBe('GOAL_COMPLETE'), { timeout: 10000 })
  const before = await f.inspect()
  expect(before).toMatchObject({ activation: 'disarmed', status: 'complete', started: 1, closed: 1 })
  const after = await f.replay(before)
  console.log('R7 A complete', { before, after })
  expect(after).toEqual(before)
}, 30000)

const retries = [['create', false], ['resume', false], ['create', true], ['resume', true]]
it.each(retries)('B: a matching retry finishes a missing %s activation once (reopen %s)', async (action, reopen) => {
  const f = await fixture(action, { failActivation: true })
  await f.control()
  const before = await f.inspect()
  expect(before).toMatchObject({
    injected: 1, status: 'active', revision: action === 'create' ? 1 : 2,
    activation: 'disarmed', runId: null, arms: 0, admissions: 0, models: 0, tools: 0,
  })
  if (reopen) await f.reopen()
  expect(await f.inspect()).toEqual(before)
  await f.control()
  const after = await f.dispatched()
  expect(after.revision).toBe(before.revision)
  console.log('R7 B', action, { reopen, before, after })
}, 30000)

it('C: a later pause invalidates the missing activation', async () => {
  const f = await fixture('resume', { failActivation: true })
  const pending = await f.control()
  expect(pending.activation).toBe('disarmed')
  await f.rpc('goal-v3/control', { command: { type: 'pause', commandId: 'pause', expected: pending.ref } })
  const before = await f.inspect()
  expect(before).toMatchObject({ status: 'paused', arms: 0, models: 0, tools: 0 })
  const after = await f.replay(before)
  console.log('R7 C', { before, after })
  expect(after).toEqual(before)
}, 30000)

it('C: a missing activation cannot use a full-access grant from a closed host', async () => {
  const f = await fixture('create', { failActivation: true })
  const { birth, selectionVersion } = await f.rpc('open')
  await f.rpc('approval/native-full', { birth, selectionVersion, policy: 'full-access' })
  const binding = { ...start, approval: 'full-access' }
  await f.control(binding)
  const before = await f.inspect()
  expect(before).toMatchObject({ status: 'active', activation: 'disarmed', arms: 0, models: 0, tools: 0 })
  await f.reopen()
  await expect(f.control(binding)).rejects.toMatchObject({ code: 'FULL_ACCESS_UNAVAILABLE' })
  const after = await f.inspect()
  console.log('R7 C revoked', { before, after })
  expect(after).toEqual(before)
}, 30000)

async function stopRound(f) {
  const { current } = await f.ledger()
  await expect(f.rpc('cancel', { inputId: current.inputId })).resolves.toMatchObject({ status: 'stopped' })
  return vi.waitFor(async () => {
    // Measure only once the same captured ledger has the durable pause.
    // Reading a newer halt after capturing the head used to compare the
    // round-close revision against the later pause revision.
    const state = await f.inspect()
    expect(state).toMatchObject({ activation: 'disarmed', status: 'paused', started: 1, closed: 1, ticket: null, tools: 1 })
    expect(state.halt).toBe('GOAL_PAUSED')
    return state
  }, { timeout: 10000 })
}

it('C: stopping an admitted turn leaves the goal disarmed on a repeated control', async () => {
  const f = await fixture('resume')
  await f.control()
  await f.dispatched()
  const before = await stopRound(f)
  const after = await f.replay(before)
  console.log('R7 C stopped', { before, after })
  expect(after).toEqual(before)
}, 30000)

it.each([false, true])('R10: a delayed first resume expires on stop, a fresh one runs once (second host %s)', async separate => {
  const f = await fixture('create')
  await f.control()
  await f.dispatched()
  const other = separate ? await f.secondWindow() : f.rpc
  const resume = (view, commandId) => ({
    birth: view.birth, command: { type: 'resume', commandId, expected: view.ref }, start,
  })
  const delayed = resume(await other('goal-v3/read'), 'from-before-stop')
  const before = await stopRound(f)
  const result = await other('goal-v3/control', delayed).then(() => 'accepted', error => error.code)
  const after = await f.afterDispatch(before, other)
  console.log('R10 delayed first delivery', { separate, result, before, after })
  expect(result).toBe('GOAL_V3_STALE_GOAL')
  expect(after).toEqual(before)
  const fresh = resume(await f.rpc('goal-v3/read'), 'after-stop')
  expect(fresh.command.expected.revision).toBeGreaterThan(delayed.command.expected.revision)
  await f.rpc('goal-v3/control', fresh)
  const resumed = await f.afterDispatch(before)
  console.log('R10 fresh delivery', { separate, resumed })
  expect(resumed).toMatchObject({ activation: 'armed', admissions: 2, started: 2, closed: 1, models: 4, tools: 2 })
  await f.rpc('goal-v3/control', fresh)
  expect(await f.inspect()).toEqual(resumed)
}, 30000)

const conflicts = [['create', false], ['resume', false], ['resume', true]]
it.each(conflicts)('D: a repeated %s rejects a changed start (pending %s)', async (action, pending) => {
  const f = await fixture(action, { failActivation: pending })
  await f.control()
  if (pending) expect(await f.inspect()).toMatchObject({ injected: 1, activation: 'disarmed', arms: 0, models: 0 })
  else await f.dispatched()
  const changes = {
    model: { selection: { ...start.selection, model: 'alternative' } },
    effort: { selection: { ...start.selection, reasoningEffort: 'low' } },
    approval: { approval: 'scoped' },
    mode: { mode: 'read' },
  }
  for (const [name, update] of Object.entries(changes)) {
    const before = await f.inspect()
    const result = await f.control({ ...start, ...update }).then(() => 'accepted', error => error.code)
    const after = await f.inspect()
    console.log('R7 D', action, name, { pending, result, before, after })
    expect.soft(result).toBe(name === 'mode' ? 'INVALID_SESSION_MODE' : 'GOAL_V3_COMMAND_CONFLICT')
    expect.soft(after).toEqual(before)
  }
}, 30000)
