import { mkdir, mkdtempDisposable, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as native from '@ih-neo/session-commit-log'
import { GOAL_V3_RUN_JOURNAL_KIND, withResource } from '@ih-neo/local-session'
import { startLocalModels } from '@ih-neo/test-support'
import { createDesktopHost } from '../src/host.mjs'

const task = 'Review the supplied invoice.'
const instruction = 'Create a goal now to review the supplied invoice.'
const initial = 'Check the current conversation.'
const previous = 'Summarize the earlier report first.'
const redirect = 'Change direction and only draft a shopping list.'
const hold = '先不要繼續，告訴我進度'
const inputId = 'ordinary'
const sessionId = 'main'

function create(program) {
  const args = { objective: task, max_goal_rounds: 2 }
  return program
    ? { tool: 'run_code', id: 'create', args: { code: 'inspect(await tools.create_goal(' + JSON.stringify(args) + '))' } }
    : { tool: 'create_goal', id: 'create', args }
}

async function fixture(program, scenario, update) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-goal-steering-'))
  const workspace = join(root.path, 'project')
  await mkdir(workspace)
  const gates = {
    initial: Promise.withResolvers(), previous: Promise.withResolvers(),
    created: Promise.withResolvers(), round: Promise.withResolvers(),
  }
  const events = []
  const calls = []
  const failures = []
  const peer = await startLocalModels({
    onError: error => failures.push(error.message),
    usage: () => ({ prompt_tokens: 20, completion_tokens: 7, total_tokens: 27 }),
    async handleTool({ body, result, offered }) {
      const text = body.messages.at(-1).content
      if (update) {
        if (result) {
          calls.push(result.id + '-receipt')
          return { text: 'Recorded.' }
        }
        const args = update()
        calls.push(args.action)
        return { tool: 'update_goal', id: args.action, args }
      }
      if (text === initial) {
        calls.push('initial')
        await gates.initial.promise
        if (scenario === 'obsolete-write')
          return { tool: 'create_workspace_file', id: 'obsolete', args: { path: 'obsolete.txt', content: 'stale' } }
        return { text: 'Ready.' }
      }
      if (text === previous) {
        calls.push('previous')
        await gates.previous.promise
        return { text: 'Earlier summary.' }
      }
      if (text === instruction) {
        const tool = create(program)
        calls.push(offered.includes(tool.tool) ? tool.tool : 'missing-' + tool.tool)
        return tool
      }
      if (result?.id === 'create') {
        calls.push('receipt')
        gates.receipt = result.content
        await gates.created.promise
        return { text: 'Goal saved.' }
      }
      if (text === hold || text === redirect) {
        calls.push('later')
        return { text: 'Changing course.' }
      }
      if (result?.id === 'finish') {
        calls.push('completion-receipt')
        gates.completion = result.content
        return { text: 'Review finished.' }
      }
      if (text.includes('Goal round 1 of 2') && text.includes(task)) {
        calls.push('round-1')
        await gates.round.promise
        if (scenario === 'obsolete-write') {
          const { id, revision } = JSON.parse(gates.receipt).goal
          return { tool: 'update_goal', id: 'finish', args: { action: 'complete', goal_id: id, revision } }
        }
        return { text: 'Working.' }
      }
      calls.push('unexpected')
      return { text: 'Unexpected request.' }
    },
  })
  for (const [key, value] of Object.entries({
    IH_NEO_BASE_URL: peer.baseUrl, IH_NEO_MODEL: 'fixture', IH_NEO_PROTOCOL: 'chat',
    IH_NEO_API_KEY: 'synthetic', IH_CONFIG_DIR: join(root.path, 'config'),
  })) vi.stubEnv(key, value)
  let run
  const storage = {
    ...native,
    async createCommitLog(options, input) {
      const writer = await native.createCommitLog(options, input)
      if (input.header?.kind === GOAL_V3_RUN_JOURNAL_KIND) run = { root: options.root, sessionId: options.sessionId }
      return writer
    },
  }
  const ledger = async () => withResource(await native.openCommitLog(run, 'read'), log =>
    log.records().at(-1).ops[0].patch.value)
  const host = await createDesktopHost({ workspace, home: join(root.path, 'state'), storage }, event => events.push(event))
  onTestFinished(async () => {
    const closing = host.close()
    for (const gate of [gates.initial, gates.previous, gates.created, gates.round]) gate.resolve()
    await closing
    await peer.close()
    vi.unstubAllEnvs()
    await root.remove()
  })
  const rpc = (kind, data = {}) => host.request(kind, { sessionId, ...data })
  await rpc('open')
  if (program) await rpc('ptc/mode', { enabled: true })
  const until = async condition => {
    await vi.waitFor(() => {
      expect(condition() || failures.length > 0, JSON.stringify({ calls, failed: events.find(e => e.type === 'fault') })).toBe(true)
    }, { interval: 25, timeout: 8000 })
    expect(failures).toEqual([])
  }
  return { gates, rpc, calls, events, until, ledger, workspace }
}

it('notifies the open session after model edits and clears a disarmed blocked goal without a new round', async () => {
  let args
  const { rpc, calls, events, until } = await fixture(false, 'disarmed', () => args)
  const saved = await rpc('goal-v3/control', {
    birth: null, expectedSeq: 0, command: { type: 'create', expected: null, commandId: 'invoice', objective: task },
  })
  let view = await rpc('goal-v3/control', {
    birth: saved.birth, command: { type: 'blocked', expected: saved.ref, commandId: 'hold', blockedReason: 'Missing invoice' },
  })
  expect(view).toMatchObject({ activation: 'disarmed', goal: { status: 'blocked' } })
  const objective = 'Review the revised invoice.'
  for (const action of ['edit', 'clear']) {
    const start = events.length
    const inputId = 'foreground-' + action
    args = { action, goal_id: view.ref.id, revision: view.ref.revision, ...(action === 'edit' && { objective }) }
    await rpc('submit', {
      inputId, text: action === 'edit' ? 'Edit the goal to review the revised invoice.' : 'Clear the current goal.',
      mode: 'workspace', approval: 'ask-changes', attemptBirth: view.birth, goalAtSend: view.ref,
    })
    await until(() => events.some(e => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === inputId))
    // No manual refresh, wake or second input to uncover the new state.
    const notices = events.slice(start).filter(e => e.type === 'goal-v3/changed')
    expect(notices).toMatchObject([{ sessionId, event: 'goal-v3/tool-applied' }])
    const next = await rpc('goal-v3/read')
    expect(next).toMatchObject({ sessionId, seq: view.seq + 1, activation: 'disarmed',
      goal: action === 'edit' ? { status: 'blocked', objective, revision: view.ref.revision + 1 } : null })
    view = next
  }
  expect(calls).toEqual(['edit', 'edit-receipt', 'clear', 'clear-receipt'])
  expect(events.filter(e => e.record?.fact.type === 'turn/start').map(e => e.record.fact.inputId))
    .toEqual(['foreground-edit', 'foreground-clear'])
}, 25000)

it.each([
  ['direct', false], ['steered', false], ['direct', true], ['steered', true],
  ['earlier-steer', false], ['obsolete-write', false],
  ['stop-after', false], ['redirect-after', false], ['redirect-after', true],
])('first automatic Goal dispatch follows the creating request (%s, run_code=%s)', async (scenario, program) => {
  const { gates, rpc, calls, events, until, ledger, workspace } = await fixture(program, scenario)
  const steered = scenario !== 'direct'
  const negative = scenario.endsWith('-after')
  const records = () => events.filter(e => e.type === 'committed').map(e => e.record)
  const steer = (steerId, text) => {
    const start = records().find(row => row.fact.type === 'turn/start').revision
    const birth = events.find(e => e.record?.fact.type === 'input/admitted')?.birth
    return rpc('steer', { steerId, text, attemptBirth: birth, ifStartedAt: start })
  }
  await rpc('submit', { inputId, text: steered ? initial : instruction, mode: 'workspace' })
  if (steered) {
    await until(() => calls.includes('initial'))
    if (scenario === 'earlier-steer') {
      await steer('earlier', previous)
      gates.initial.resolve()
      await until(() => calls.includes('previous'))
    }
    await steer('request', instruction)
    if (scenario === 'obsolete-write') {
      // The old server response has emitted nothing. Keep it blocked until
      // the same turn commits the tool request following the new instruction.
      await until(() => records().some(({ fact }) => fact.type === 'tool/request' &&
        fact.inputId === inputId && fact.calls.some(call => call.id === 'create' && call.name === 'create_goal')))
    }
    gates.initial.resolve()
    gates.previous.resolve()
  }
  await until(() => calls.includes('receipt'))
  const created = await rpc('goal-v3/read')
  expect(created, gates.receipt?.slice(0, 380)).toMatchObject({
    activation: 'armed', goal: { revision: 1, status: 'active', roundsStarted: 0, objective: task },
  })
  const receipt = JSON.parse(gates.receipt)
  if (program) expect(receipt.calls).toMatchObject([{ tool: 'create_goal', status: 'success' }])
  expect(program ? receipt.value : receipt).toMatchObject({ activation: 'armed', goal: { id: created.ref.id, revision: 1 } })
  const armed = await ledger()
  expect(armed).toMatchObject({ originInputId: inputId, goalId: created.ref.id, revision: 1 })
  const creatingRequest = records().find(row => row.fact.type === 'tool/result' && row.fact.callId === 'create').fact.request
  expect(armed.originRequest).toBe(creatingRequest)
  if (negative) await steer('later', scenario === 'stop-after' ? hold : redirect)
  gates.created.resolve()
  // No additional input, control, manual wake or live refresh after creation.
  await until(() => calls.includes('round-1') || events.some(e => e.event === 'goal-v3/halted'))
  const current = await rpc('goal-v3/read')
  const settled = await ledger()
  const journal = records()
  const timeline = journal.map(({ revision, fact }) => [revision, fact.type, fact.inputId, fact.steerIds ?? fact.steerId ?? fact.callId])
  const admissions = journal.filter(row => row.fact.type === 'input/admitted' && row.fact.inputId.startsWith('goal-v3-round:'))
  console.log('Goal first dispatch', JSON.stringify({
    scenario, program, calls, timeline, notices: events.filter(e => e.type === 'goal-v3/changed').map(e => e.event),
    ref: current.ref, activation: current.activation, state: current.coordinator, rounds: current.goal.roundsStarted,
    source: settled.originInputId, creatingRequest, halt: settled.halted?.code, sameRun: settled.runId === armed.runId,
  }))
  expect(settled.runId).toBe(armed.runId)
  expect(settled.originRequest).toBe(creatingRequest)
  expect(current.ref).toEqual(created.ref)
  if (scenario === 'obsolete-write') {
    const ordinary = journal.map(row => row.fact).filter(fact => fact.inputId === inputId)
    expect(ordinary.filter(fact => fact.type === 'tool/request').flatMap(fact => fact.calls))
      .toMatchObject([{ id: 'create', name: 'create_goal' }])
    expect(ordinary.filter(fact => fact.type === 'tool/result').map(fact => fact.callId)).toEqual(['create'])
    expect(await readdir(workspace)).toEqual([])
  }
  expect(journal.filter(row => row.fact.type === 'turn/end' && row.fact.inputId === inputId)).toHaveLength(1)
  expect(journal.filter(row => row.fact.type === 'steer/applied').flatMap(row => row.fact.steerIds))
    .toEqual([...(scenario === 'earlier-steer' ? ['earlier'] : []), ...(steered ? ['request'] : []),
      ...(negative ? ['later'] : [])])
  expect(current.activation).toBe(negative ? 'disarmed' : 'armed')
  expect(current.goal.roundsStarted).toBe(negative ? 0 : 1)
  expect(admissions).toHaveLength(negative ? 0 : 1)
  expect(calls).toEqual([
    ...(steered ? ['initial'] : []), ...(scenario === 'earlier-steer' ? ['previous'] : []),
    program ? 'run_code' : 'create_goal', 'receipt', negative ? 'later' : 'round-1',
  ])
  if (scenario === 'obsolete-write') {
    gates.round.resolve()
    await until(() => calls.includes('completion-receipt'))
    const result = records().find(row => row.fact.callId === 'finish').fact
    console.log('Goal after steering before tool request', JSON.stringify({ calls, error: result.errorCode ?? null }))
    expect(result.errorCode, gates.completion).toBeUndefined()
    await vi.waitFor(async () => {
      const done = await rpc('goal-v3/read')
      expect(done).toMatchObject({ activation: 'disarmed', goal: {
        id: created.ref.id, status: 'complete', roundsStarted: 1, roundsClosed: 1, openRound: null,
      } })
    }, { timeout: 8000 })
    expect(records().filter(row => row.fact.type === 'turn/start')).toHaveLength(2)
    expect(calls).toEqual(['initial', 'create_goal', 'receipt', 'round-1', 'completion-receipt'])
    expect(await readdir(workspace)).toEqual([])
  }
}, 25000)
