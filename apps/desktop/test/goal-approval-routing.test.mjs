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
  const steps = [], facts = []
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
  host = await createDesktopHost({
    workspace, home, openLocalRunner: async () => ({ shell: 'powershell', run }),
  }, event => {
    if (event.type === 'approval/pending' && event.item) steps.push(event)
    if (event.type === 'fault' || event.type === 'teammates/lifecycle-error') steps.push(event)
    if (event.type !== 'committed') return
    const { fact } = event.record
    facts.push(fact)
    if (['turn/end', 'turn/stopped', 'turn/failed', 'turn/interrupted'].includes(fact.type)) steps.push(fact)
  })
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
  return { rpc, birth, next, facts, tighten, decide, workspace, run, child, createGoal }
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
  if (initial === 'ask-changes') {
    const { item } = await f.next('approval/pending')
    expect(item).toMatchObject({ tool: 'create_goal', source: { policy: 'ask-changes' } })
    await f.decide(item, 'allow')
  }
  const created = await f.next('model')
  const { goal, activation } = JSON.parse(created.result.content)
  expect(activation).toBe('armed')
  await f.tighten()
  created.reply({ text: 'Created.' })
  await f.next('turn/end')
  await checkReads(f, { kind: 'goal', goalId: goal.id, round: 1 }, initial === 'scoped')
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
