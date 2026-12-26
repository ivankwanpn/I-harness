import { mkdir, mkdtempDisposable, readdir, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { createDesktopHost } from '../src/host.mjs'

const selection = { profile: null, model: 'fixture' }
const objective = 'Inspect the fixture in one automatic round.'
const read = id => ({ tool: 'read_file', id, args: { path: 'item.txt' } })

async function fixture(initial, team = false) {
  const scratch = await mkdtempDisposable(join(await realpath(tmpdir()), 'neo-routing-'))
  const workspace = join(scratch.path, 'workspace')
  const settings = join(scratch.path, 'settings')
  const home = join(scratch.path, 'state')
  const steps = [], facts = [], records = []
  const child = Promise.withResolvers()
  const run = vi.fn()
  let peer, host, release
  onTestFinished(async () => {
    const closing = host?.close()
    child.resolve({ text: 'Stopped.' })
    release?.({ text: 'Stopped.' })
    await closing
    await peer?.close()
    vi.unstubAllEnvs()
    await scratch.remove()
  })
  await mkdir(workspace)
  await mkdir(settings)
  await writeFile(join(workspace, 'item.txt'), 'fixture contents')
  peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 24, completion_tokens: 6 }),
    handleTool({ offered, result }) {
      if (team && !offered.includes('subagent')) return child.promise
      const gate = Promise.withResolvers()
      release = gate.resolve
      steps.push({ type: 'model', offered, result, reply: gate.resolve })
      return gate.promise
    },
  })
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('IH_NEO_HOME', home)
  vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
  vi.stubEnv('IH_NEO_MODEL', selection.model)
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
  const config = { workspace, home, openLocalRunner: async () => ({ shell: 'powershell', run }) }
  const open = () => createDesktopHost(config, event => {
    if (event.type === 'approval/pending' && event.item) steps.push(event)
    if (event.type === 'fault' || event.type === 'teammates/lifecycle-error') steps.push(event)
    if (event.type !== 'committed') return
    const { fact } = event.record
    records.push(event.record)
    facts.push(fact)
    if (['turn/end', 'turn/stopped', 'turn/failed', 'turn/interrupted'].includes(fact.type)) steps.push(fact)
  })
  host = await open()
  // Model requests and cards share one queue so a skipped prompt fails at
  // the first unexpected model request, even if the next operation also asks.
  async function next(type) {
    await vi.waitFor(() => expect(steps.length, facts.map(f => f.type).join(' ')).toBeGreaterThan(0),
      { timeout: 10000, interval: 20 })
    const step = steps.shift()
    expect(step.type, step.code ?? step.result?.id).toBe(type)
    return step
  }
  const { sessionId } = await host.request('create', { mode: 'workspace' })
  const rpc = (kind, params) => host.request(kind, { sessionId, ...params })
  const { birth, selectionVersion } = await rpc('open')
  if (team) await rpc('teammates/mode', { enabled: true })
  if (initial === 'delegate') await rpc('settings/save-reviewer', { revision: 0, selection })
  if (initial === 'full-access')
    await rpc('approval/native-full', { birth, selectionVersion, policy: initial })
  else await rpc('approval/reset', { birth, policy: initial })
  const decide = (item, decision) => rpc('approval/decide', { token: item.token, decision })
  async function tighten(policy = 'ask-all') {
    const { live } = await rpc('open')
    expect(live.approval).toBe(initial)
    const updated = await rpc('approval/change', {
      birth, inputId: live.inputId, start: live.start, expectedRevision: live.approvalRevision, policy,
    })
    expect(updated.policy).toBe(policy)
    expect(updated.revision).toBeGreaterThan(live.approvalRevision)
  }
  const createGoal = () => rpc('goal-v3/control', {
    birth, start: { selection, mode: 'workspace', approval: initial },
    command: { type: 'create', commandId: 'goal', expected: null, objective, maxGoalRounds: 1 },
  })
  async function reopen() {
    await host.close()
    host = await open()
    return rpc('open')
  }
  return { rpc, birth, next, facts, records, tighten, decide, workspace, run, child, createGoal, reopen }
}

async function checkReads(f, origin, wasScoped = false) {
  const first = await f.next('model')
  const admission = f.facts.findLast(fact => fact.type === 'input/admitted')
  expect(admission.origin).toMatchObject(origin)
  expect(first.offered).toContain('read_file')
  expect(first.offered).not.toContain('run_local_command')
  if (wasScoped) {
    expect(admission.approval ?? 'scoped').toBe('scoped')
    expect(first.offered).not.toContain('run_command')
  }
  const { inputId } = admission
  first.reply(read('first'))
  const { item } = await f.next('approval/pending')
  expect(item).toMatchObject({ inputId, callId: 'first', tool: 'read_file', source: { policy: 'ask-all' } })
  await f.decide(item, 'allow')
  const second = await f.next('model')
  expect(JSON.parse(second.result.content)).toMatchObject({ path: 'item.txt', content: 'fixture contents' })
  second.reply(read('second'))
  const again = (await f.next('approval/pending')).item
  expect(again).toMatchObject({ inputId, callId: 'second', tool: 'read_file', source: { policy: 'ask-all' } })
  expect(again.token).not.toBe(item.token)
  await f.decide(again, 'deny')
  const last = await f.next('model')
  expect(last.result.content).not.toContain('fixture contents')
  last.reply({ text: 'Finished.' })
  expect((await f.next('turn/end')).inputId).toBe(inputId)
  const records = f.facts.filter(fact => fact.inputId === inputId)
  const claimed = records.findLast(fact => fact.type === 'turn/approval-policy')
  expect(claimed?.policy ?? admission.approval).toBe('ask-all')
  expect(records.filter(fact => fact.type === 'tool/approval')).toMatchObject([
    { callId: 'first', decision: 'allow' }, { callId: 'second', decision: 'deny' },
  ])
  expect(records.find(fact => fact.type === 'tool/result' && fact.callId === 'second')?.errorCode)
    .toBe('TOOL_APPROVAL_DENIED')
}

it.each(['ask-changes', 'scoped'])('uses ask-all after a goal was created under %s', async initial => {
  const f = await fixture(initial)
  await f.rpc('submit', { mode: 'workspace', inputId: 'human', text: 'Create a goal to inspect the fixture.',
    selection, approval: initial })
  const first = await f.next('model')
  first.reply({ tool: 'create_goal', id: 'create', args: { objective, max_goal_rounds: 1 } })
  const created = await f.next('model')
  const { goal, activation } = JSON.parse(created.result.content)
  expect(activation).toBe('armed')
  await f.tighten()
  created.reply({ text: 'Created.' })
  await f.next('turn/end')
  await checkReads(f, { kind: 'goal', goalId: goal.id, round: 1 }, initial === 'scoped')
}, 30000)

const goalCall = (program, tool, id, args) => program
  ? { tool: 'run_code', id, args: { code: 'return await tools.' + tool + '(' + JSON.stringify(args) + ')' } }
  : { tool, id, args }

it.each([[false, false], [true, false], [false, true], [true, true]])(
  'a read-only assignment can continue without enabling commands or edits (PTC %s, steer %s)', async (program, steer) => {
  const f = await fixture('ask-changes')
  const text = program ? '不要修改任何檔案，請分兩個回合唯讀審查架構，再提交書面分析。'
    : 'Please do not edit the files. Analyze the issues in two separate replies.'
  if (program) await f.rpc('ptc/mode', { enabled: true })
  await f.rpc('submit', { mode: 'workspace', inputId: 'read-only',
    text: steer ? 'Check the fixture.' : text, selection, approval: 'ask-changes' })
  let first = await f.next('model')
  if (steer) {
    await f.rpc('steer', { steerId: 'restriction', text })
    await f.rpc('steer', { steerId: 'language', text: 'Use Traditional Chinese.' })
    first.reply({ text: 'Reviewing the request.' })
    first = await f.next('model')
  }
  first.reply(goalCall(program, 'create_goal', 'create', { objective, max_goal_rounds: 1 }))
  const created = await f.next('model')
  expect(created.result.content).toContain('"activation":"armed"')
  created.reply(goalCall(program, 'create_workspace_file', 'write', { path: 'no.txt', content: 'no' }))
  const rejected = await f.next('model')
  expect(rejected.result.content).toContain('TOOL_EFFECT_UNRESOLVED')
  rejected.reply({ text: 'First analysis.' })
  await f.next('turn/end')
  const next = await f.next('model')
  next.reply(goalCall(program, 'run_command', 'exec', { command: 'node --version' }))
  const blocked = await f.next('model')
  expect(blocked.result.content).toContain('TOOL_EFFECT_UNRESOLVED')
  blocked.reply(goalCall(program, 'read_file', 'read', { path: 'item.txt' }))
  const last = await f.next('model')
  expect(last.result.content).toContain('fixture contents')
  last.reply({ text: 'Second analysis.' })
  await f.next('turn/end')
  expect(f.run).not.toHaveBeenCalled()
  expect(await readdir(f.workspace)).toEqual(['item.txt'])
}, 30000)

it.each(['ask-changes', 'delegate', 'full-access'].flatMap(policy => [[policy, false], [policy, true]]))(
  'creates and verifies a new Goal in its human turn with no extra prompt or round (%s, PTC %s)',
  async (approval, program) => {
    const f = await fixture(approval)
    if (program) await f.rpc('ptc/mode', { enabled: true })
    const text = 'Read item.txt and report the contents.'
    const submission = { mode: 'workspace', inputId: 'assignment', text, selection, approval }
    await f.rpc('submit', submission)
    let step = await f.next('model')
    const invoke = async (name, id, args) => {
      expect(step.offered).toContain(program ? 'run_code' : name)
      step.reply(goalCall(program, name, id, args))
      step = await f.next('model')
      expect(step.result.id).toBe(id)
      const result = JSON.parse(step.result.content)
      if (!program) return result
      expect(result.calls).toMatchObject([{ tool: name, status: 'success' }])
      return result.value
    }
    const first = await invoke('create_goal', 'create', { objective: text })
    expect(first).toMatchObject({ activation: 'armed', goal: { phase: 'active', roundsStarted: 0 } })
    expect(await invoke('read_file', 'verify', { path: 'item.txt' })).toMatchObject({ content: 'fixture contents' })
    const { goal } = await invoke('get_goal', 'inspect', {})
    expect(goal.id).toBe(first.goal.id)
    expect(await invoke('update_goal', 'finish', {
      goal_id: goal.id, revision: goal.revision, action: 'complete',
    })).toMatchObject({ activation: 'disarmed', goal: { phase: 'complete', roundsStarted: 0 } })
    step.reply({ text: 'fixture contents' })
    await f.next('turn/end')
    expect(f.facts.filter(fact => fact.type === 'input/admitted')).toHaveLength(1)
    expect(f.run).not.toHaveBeenCalled()
    expect((await f.rpc('usage/statistics')).modelWork.receipts).toBe(0)
    const cold = await f.reopen()
    expect(await f.rpc('goal-v3/read')).toMatchObject({
      activation: 'disarmed', goal: { status: 'complete', roundsStarted: 0, roundsClosed: 0 },
    })
    if (!program) {
      for (const rows of [f.records, cold.events]) {
        const approvals = rows.filter(({ fact }) => fact.type === 'tool/approval' &&
          ['create', 'finish'].includes(fact.callId))
        expect(approvals).toMatchObject(['create', 'finish'].map(callId => ({
          approvalOrigin: 'host', fact: { callId, decision: 'allow' },
        })))
      }
    }
    // A retry of the same admission is only a receipt lookup after restart.
    expect(await f.rpc('submit', submission)).toMatchObject({ status: 'completed' })
    expect((await f.rpc('open')).inputCount).toBe(1)
  }, 30000,
)

it.each([false, true])('never borrows automatic Goal approval for a previously created goal (PTC %s)', async program => {
  const f = await fixture('delegate')
  if (program) await f.rpc('ptc/mode', { enabled: true })
  const previous = await f.rpc('goal-v3/control', {
    birth: f.birth, command: { type: 'create', commandId: 'previous', expected: null, objective },
  })
  await f.rpc('submit', {
    mode: 'workspace', inputId: 'later', text: 'Review the existing goal.', selection,
    approval: 'delegate', attemptBirth: f.birth, goalAtSend: previous.ref,
  })
  const first = await f.next('model')
  first.reply(goalCall(program, 'update_goal', 'finish', {
    goal_id: previous.ref.id, revision: previous.ref.revision, action: 'complete',
  }))
  const { item } = await f.next('approval/pending')
  expect(item).toMatchObject({ tool: 'update_goal', inputId: 'later', source: { policy: 'delegate' } })
  await f.decide(item, 'deny')
  const next = await f.next('model')
  next.reply({ text: 'Goal kept open.' })
  await f.next('turn/end')
  expect((await f.rpc('goal-v3/read')).goal).toMatchObject({ status: 'active', revision: 1 })
}, 30000)

it.each([false, true])('keeps edits, a different goal and file changes behind approval after creation (PTC %s)', async program => {
  const f = await fixture('ask-changes')
  if (program) await f.rpc('ptc/mode', { enabled: true })
  await f.rpc('submit', { mode: 'workspace', inputId: 'inspect', text: objective, selection, approval: 'ask-changes' })
  const first = await f.next('model')
  first.reply(goalCall(program, 'create_goal', 'create', { objective, max_goal_rounds: 1 }))
  let step = await f.next('model')
  const { ref } = await f.rpc('goal-v3/read')
  expect(ref).toMatchObject({ revision: 1 })
  for (const [name, id, args] of [
    ['update_goal', 'raise-cap', { goal_id: ref.id, revision: 1, action: 'edit', max_goal_rounds: 100 }],
    ['update_goal', 'other', { goal_id: 'different', revision: 1, action: 'complete' }],
    ['create_workspace_file', 'write', { path: 'never.txt', content: 'held' }],
  ]) {
    step.reply(goalCall(program, name, id, args))
    const { item } = await f.next('approval/pending')
    expect(item).toMatchObject({ tool: name, inputId: 'inspect', source: { policy: 'ask-changes' } })
    expect(JSON.parse(item.argumentsJson)).toEqual(args)
    await f.decide(item, 'deny')
    step = await f.next('model')
  }
  expect((await f.rpc('goal-v3/read')).goal).toMatchObject({
    status: 'active', revision: 1, maxGoalRounds: 1, roundsStarted: 0,
  })
  expect(await readdir(f.workspace)).toEqual(['item.txt'])
  await f.rpc('goal-v3/control', { birth: f.birth,
    command: { type: 'pause', commandId: 'pause-after-denial', expected: ref } })
  step.reply({ text: 'Stopped without changing files.' })
  await f.next('turn/end')
}, 30000)

it('requires a fresh human choice for a pending ask-all create after switching to ask-changes', async () => {
  const f = await fixture('ask-all')
  await f.rpc('submit', { mode: 'workspace', inputId: 'task', text: objective, selection, approval: 'ask-all' })
  const first = await f.next('model')
  first.reply({ tool: 'create_goal', id: 'create', args: { objective } })
  const pending = (await f.next('approval/pending')).item
  expect(pending).toMatchObject({ tool: 'create_goal', source: { policy: 'ask-all' } })
  await f.tighten('ask-changes')
  const again = (await f.next('approval/pending')).item
  expect(again).toMatchObject({ tool: 'create_goal', source: { policy: 'ask-changes', reevaluated: true } })
  expect(again.token).not.toBe(pending.token)
  await expect(f.decide(pending, 'allow')).rejects.toMatchObject({ code: 'APPROVAL_CLOSED' })
  await f.decide(again, 'deny')
  const next = await f.next('model')
  next.reply({ text: 'No goal created.' })
  await f.next('turn/end')
  expect((await f.rpc('goal-v3/read')).goal).toBeNull()
}, 30000)

async function waitingGoal(initial, policy) {
  const f = await fixture(initial)
  await f.rpc('submit', { mode: 'workspace', inputId: 'human', text: 'Check the current workspace.',
    selection, approval: initial })
  const human = await f.next('model')
  expect(human.offered.includes('run_local_command')).toBe(initial === 'full-access')
  const armed = await f.createGoal()
  expect(armed).toMatchObject({ activation: 'armed', goal: { roundsStarted: 0 } })
  await f.tighten(policy)
  human.reply({ text: 'Ready.' })
  await f.next('turn/end')
  const round = await f.next('model')
  expect(round.offered).not.toContain('run_local_command')
  return { f, round }
}

const write = { tool: 'create_workspace_file', id: 'write', args: { path: 'never.txt', content: 'held' } }

it.each(['ask-all', 'ask-changes'])('requires a fresh decision for a waiting Goal write after full access changes to %s', async policy => {
  const { f, round } = await waitingGoal('full-access', policy)
  expect(round.offered).toContain('create_workspace_file')
  round.reply(write)
  const { item } = await f.next('approval/pending')
  expect(item).toMatchObject({ inputId: expect.stringMatching(/^goal-v3-round:/), callId: 'write',
    tool: 'create_workspace_file', source: { policy } })
  await f.decide(item, 'deny')
  const result = await f.next('model')
  result.reply({ text: 'Stopped.' })
  await f.next('turn/end')
  expect(f.facts.find(fact => fact.type === 'tool/result' && fact.callId === 'write')?.errorCode)
    .toBe('TOOL_APPROVAL_DENIED')
  expect(await readdir(f.workspace)).toEqual(['item.txt'])
  expect(f.run).not.toHaveBeenCalled()
}, 30000)

it.each([
  ['scoped', 'ask-changes'],
  ['ask-all', 'scoped'],
])('keeps scoped tool restrictions on a waiting Goal when %s changes to %s', async (initial, policy) => {
  const { f, round } = await waitingGoal(initial, policy)
  expect(round.offered).not.toContain('create_workspace_file')
  round.reply(write)
  const result = await f.next('model')
  expect(f.facts.find(fact => fact.type === 'tool/result' && fact.callId === 'write')?.errorCode)
    .toBe('TOOL_APPROVAL_UNAVAILABLE')
  expect(await readdir(f.workspace)).toEqual(['item.txt'])
  result.reply({ text: 'Write unavailable.' })
  await f.next('turn/end')
}, 30000)

it('keeps a waiting ask-all goal from borrowing a later full-access grant', async () => {
  const f = await fixture('ask-all')
  await f.rpc('submit', { mode: 'workspace', inputId: 'human', text: 'Check the current workspace.',
    selection, approval: 'ask-all' })
  const human = await f.next('model')
  await f.createGoal()
  const { live, selectionVersion } = await f.rpc('open')
  await f.rpc('approval/native-full', {
    birth: f.birth, selectionVersion, inputId: live.inputId, start: live.start,
    expectedRevision: live.approvalRevision, policy: 'full-access',
  })
  human.reply({ text: 'Ready.' })
  await f.next('turn/end')
  await checkReads(f, { kind: 'goal', goalId: 'goal', round: 1 })
}, 30000)

it('honors a new one-time read approval after full access is withdrawn during an active Goal round', async () => {
  const f = await fixture('full-access')
  await f.createGoal()
  const round = await f.next('model')
  expect(round.offered).toContain('run_local_command')
  await f.tighten()
  round.reply(read('after-switch'))
  const { item } = await f.next('approval/pending')
  expect(item).toMatchObject({ inputId: expect.stringMatching(/^goal-v3-round:/), callId: 'after-switch',
    tool: 'read_file', source: { policy: 'ask-all' } })
  await f.decide(item, 'allow')
  const { offered, result, reply } = await f.next('model')
  expect(offered).not.toContain('run_local_command')
  expect(JSON.parse(result.content)).toMatchObject({ path: 'item.txt', content: 'fixture contents' })
  reply({ text: 'Read confirmed.' })
  await f.next('turn/end')
}, 30000)

it('refuses a stale full-access tool from the model request sent before the Goal policy changed', async () => {
  const f = await fixture('full-access')
  await f.createGoal()
  const issued = await f.next('model')
  expect(issued.offered).toContain('run_local_command')
  await f.tighten()
  issued.reply({ tool: 'run_local_command', id: 'late', args: { command: 'echo stale' } })
  const next = await f.next('model')
  expect(next.offered).not.toContain('run_local_command')
  expect(f.facts.find(fact => fact.type === 'tool/result' && fact.callId === 'late')?.errorCode)
    .toBe('TOOL_UNAVAILABLE')
  expect(f.run).not.toHaveBeenCalled()
  next.reply({ text: 'Command unavailable.' })
  await f.next('turn/end')
}, 30000)

it('uses the current policy when a delayed Team report wakes the idle lead', async () => {
  const f = await fixture('full-access', true)
  await f.rpc('submit', { mode: 'workspace', inputId: 'human', text: 'Ask a reviewer to report back.',
    selection, approval: 'full-access' })
  const first = await f.next('model')
  first.reply({ tool: 'subagent', id: 'assign', args: {
    name: 'checker', role: 'reviewer', description: 'Review the fixture', prompt: 'Report when ready.',
  } })
  const assigned = await f.next('model')
  expect(JSON.parse(assigned.result.content).accepted).toBe(true)
  assigned.reply({ text: 'Delegated.' })
  await f.next('turn/end')
  await f.rpc('approval/reset', { birth: f.birth, policy: 'ask-all' })
  f.child.resolve({ text: 'Ready to inspect.' })
  await checkReads(f, { kind: 'host', purpose: 'teammate' })
}, 30000)

it('retains the human no-edit constraint on a delayed Team delivery after the lead has settled', async () => {
  const f = await fixture('full-access', true)
  await f.rpc('submit', { mode: 'workspace', inputId: 'owner', text: 'Have a reviewer check the fixture.',
    selection, approval: 'full-access' })
  const first = await f.next('model')
  first.reply({ tool: 'subagent', id: 'check', args: {
    name: 'late', role: 'reviewer', description: 'Review', prompt: 'Send the result.',
  } })
  const assigned = await f.next('model')
  await f.rpc('steer', { steerId: 'read', text: '不要修改任何檔案，請唯讀審查。' })
  assigned.reply({ text: 'Started.' })
  const acknowledged = await f.next('model')
  acknowledged.reply({ text: 'Read only.' })
  await f.next('turn/end')
  f.child.resolve({ text: 'The file is ready.' })
  const followup = await f.next('model')
  followup.reply({ tool: 'create_workspace_file', id: 'new', args: { path: 'blocked.txt', content: 'forbidden' } })
  const blocked = await f.next('model')
  expect(blocked.result.content).toContain('TOOL_EFFECT_UNRESOLVED')
  expect(await readdir(f.workspace)).toEqual(['item.txt'])
  blocked.reply({ text: 'Review complete.' })
  await f.next('turn/end')
}, 30000)
