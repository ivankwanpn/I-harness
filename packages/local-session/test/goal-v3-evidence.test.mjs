import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { openTextEventHistory, turnOriginJournalHeader } from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { replaySessionGoalV3, transitionSessionGoalV3 } from '@ih-neo/session-goal'
import * as workspaceTools from '@ih-neo/workspace-tools'
import { goalV3Tools } from '../src/goal-v3-tools.mjs'
import { recoveryArgsDigest, recoveryFileKey, recoveryOperationKey } from '../src/tool-recovery.mjs'
import { todoWriteTool } from '../src/session-todos.mjs'
import { checkedWorkspaceFiles, goalTurnIntegration, turnVerification } from '../src/teammate-verification.mjs'
import { teammateChildSessionId } from '../src/teammates-actor-host.mjs'

const { workspaceFileReader } = workspaceTools
const sessionId = 'proof'
const signal = new AbortController().signal
const revision = 'a'.repeat(40)
const sha = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const origin = { kind: 'goal', goalId: 'A', revision: 1, round: 1 }
const childOrigin = { kind: 'host', purpose: 'teammate' }

// Committed schema-4 facts, including the actual next completion request.
// The history replay throws if a synthetic request/result pairing is wrong.
function transcript(id, inputId, source, text) {
  const facts = [
    { type: 'input/admitted', inputId, origin: source, text },
    { type: 'turn/start', inputId },
  ]
  const header = turnOriginJournalHeader(id)
  let start = 2
  const log = {
    sessionId: id, open: true, header: () => header,
    records() {
      const ops = [{ kind: 'header', value: header }, ...facts.map(neoTextFact => ({ kind: 'meta', patch: { neoTextFact } }))]
      return ops.map((op, i) => ({ seq: i + 1, entries: [], ops: [op], digest: sha(op) }))
    },
    history() { return openTextEventHistory(log) },
  }
  const request = (name, args, answer = '') => {
    const callId = 'c-' + facts.length
    const request = facts.push({ type: 'tool/request', inputId, start, text: answer,
      calls: [{ id: callId, name, argumentsJson: JSON.stringify(args) }] })
    return { sessionId: id, start, inputId, request, callId, signal }
  }
  const settle = ({ request, callId }, output) => facts.push({ type: 'tool/result', inputId, start, request, callId, ...output })
  const record = (name, args, result, extra = {}) => {
    const { request: revision, callId } = request(name, args)
    settle({ request: revision, callId }, { content: JSON.stringify(result), ...extra })
    return { request: revision, callId }
  }
  const finish = () => facts.push({ type: 'turn/end', inputId, start, answer: 'All passed.' })
  const next = (origin, text) => {
    if (facts.at(-1).type !== 'turn/interrupted') finish()
    inputId = 'next-' + facts.length
    facts.push({ type: 'input/admitted', inputId, origin, text })
    start = facts.push({ type: 'turn/start', inputId })
  }
  const interrupted = (name, args, { policy = 'ask-all', change, phase, before, decision, approvedBeforeChange } = {}) => {
    if (policy !== 'scoped') facts[start - 2].approval = policy
    const switchPolicy = call => facts.push({
      type: 'turn/approval-policy', inputId, start, policy: change, previousRevision: start,
      ...(phase && { call: { request: call.request, callId: call.callId, phase } }),
    })
    if (change && before) switchPolicy()
    const { request: revision, callId } = request(name, args)
    const key = { inputId, start, request: revision, callId }
    const approve = switched => facts.push({ type: 'tool/approval', ...key, decision,
      ...(switched && { policy: change, source: 'responder' }) })
    if (approvedBeforeChange) approve(false)
    if (change && !before) switchPolicy(key)
    if (decision && !approvedBeforeChange) approve(!!change)
    facts.push({ type: 'turn/interrupted', inputId, start })
    return key
  }
  const steer = (text, origin, status, beforeApply) => {
    const after = facts.length, steerId = 'steer-' + after
    facts.push({ type: 'steer/admitted', inputId, start, steerId, text, origin })
    beforeApply?.()
    if (status === 'applied')
      facts.push({ type: 'steer/applied', inputId, start, after: beforeApply ? facts.length : after, steerIds: [steerId] })
    if (status === 'cancelled') facts.push({ type: 'steer/cancelled', inputId, start, steerId })
  }
  const enqueue = (text, origin) =>
    facts.push({ type: 'input/admitted', inputId: 'queued-' + facts.length, origin, text })
  return { log, request, record, settle, finish, next, steer, interrupted, enqueue }
}

function fixture(objective, { budgetTokens = null, source = {}, currentOrigin = origin, inputText = objective, activation } = {}) {
  const history = transcript(sessionId, 'round', currentOrigin, inputText)
  let state = replaySessionGoalV3(sessionId)
  const stored = new Map()
  const events = []
  const apply = command => {
    const next = transitionSessionGoalV3(state, command)
    if (next.kind === 'rejected') throw Error(next.reason)
    if (next.kind === 'applied') {
      state = next.state
      stored.set(command.commandId, next.event.command)
      events.push(next.event)
    }
    return { goal: state.goal }
  }
  apply({ type: 'create', commandId: 'A', expected: null, actor: 'user', objective,
    ...(budgetTokens !== null && { budgetTokens }) })
  apply({ type: 'admit-round', commandId: 'admit', expected: state.goal.ref, actor: 'host' })
  const store = {
    async state() { return state },
    async command(_id, build) { return apply(await build(state, id => stored.get(id), Object.freeze([...events]))) },
  }
  const snapshots = new Map()
  let childReads = 0
  const [,, update] = goalV3Tools({
    sessionId, store, activation,
    originFor: () => currentOrigin,
    evidenceSource: {
      log: history.log,
      assertWorkspace: async () => {},
      activityGeneration: async id => { childReads++; return snapshots.get(id) },
      isTeammateTranscript: (id, log) => log.sessionId === id,
      ...source,
    },
  })
  const delegate = (memberId, turnId, role = 'test_engineer') => {
    const text = 'Work ' + memberId
    const root = { sessionId, birth: history.log.records()[0].digest }
    const child = transcript(teammateChildSessionId(root, memberId), turnId, childOrigin, text)
    snapshots.set(child.log.sessionId, child.log)
    const member = { id: memberId, parentId: sessionId, role, isRoot: false }
    history.record('subagent', { role, description: text, prompt: text }, { accepted: true, member })
    return {
      ...child,
      deliver(reportedTurn = turnId) {
        child.finish()
        expect(child.log.history().inputs[0].status).toBe('completed')
        history.record('wait_agent', {}, { agents: [{ ...member, status: 'idle',
          lastReceipt: { status: 'completed', turnId: reportedTurn, summary: 'All passed.' } }] })
      },
    }
  }
  const continueAfter = (...controls) => {
    const action = (actor, command) => apply({ ...command, actor, commandId: 'cmd-' + events.length, expected: state.goal.ref })
    action('host', { type: 'close-round' })
    for (const command of controls) action('user', command)
    action('host', { type: 'admit-round' })
    currentOrigin = { ...origin, revision: state.goal.ref.revision, round: state.goal.roundsStarted }
    history.next(currentOrigin, state.goal.objective)
  }
  const reply = text => {
    if (state.goal.openRound !== null)
      apply({ type: 'close-round', commandId: 'settled', actor: 'host', expected: state.goal.ref })
    currentOrigin = { kind: 'human' }
    history.next(currentOrigin, text)
  }
  let ctx, completionRevision
  const complete = async (options = {}) => {
    completionRevision ??= state.goal.ref.revision
    const args = { goal_id: 'A', revision: completionRevision, action: 'complete', ...options.args }
    ctx ??= options.context ?? history.request('update_goal', args, 'All passed.')
    expect(history.log.history().inputs[0].start).toBe(2)
    const output = await update.execute(args, ctx)
    if (options.commit) {
      history.settle(ctx, output)
      ctx = undefined
    }
    return output
  }
  return { ...history, delegate, complete, continueAfter, reply, childReads: () => childReads, goal: () => state.goal, apply }
}

const snapshot = (changes = {}) => ({
  kind: 'confined-snapshot-check-receipt', checkId: 'invoice', revision, verdict: 'passed',
  launched: true, treeDrained: true, stopRequested: false, terminalReason: 'natural-exit', exitCode: 0,
  streams: { stdout: { eof: true, truncated: false }, stderr: { eof: true, truncated: false } },
  ...changes,
})
const source = { proposal: { status: async () => ({ revision }) } }
const check = (history, receipt, extra) => history.record('run_confined_snapshot_check', { checkId: 'invoice' }, receipt, extra)
const pending = 'GOAL_TOOL_VERIFICATION_REQUIRED'

const resume = [{ type: 'pause' }, { type: 'resume' }]

it.each([
  ['unapproved', {}, true],
  ['denied', { decision: 'deny' }, true],
  ['approved', { decision: 'allow' }, false],
  ['implicit', { policy: 'scoped' }, false],
  ['before request', { change: 'scoped', before: true }, true],
  ['pending review', { change: 'scoped', phase: 'pending' }, true],
  ['new approval', { change: 'ask-changes', phase: 'pending', decision: 'allow' }, false],
  ['prior approval', { change: 'scoped', decision: 'allow', approvedBeforeChange: true }, false],
  ['implicit dispatch', { policy: 'scoped', change: 'ask-all', phase: 'dispatched' }, false],
  ['before dispatch', { policy: 'scoped', change: 'ask-all' }, true],
])('distinguishes unstarted checks from missing effects after a policy switch (%s)', async (_, options, accepted) => {
  const f = fixture('Run verify_types.', { source })
  f.interrupted('verify_types', { revision }, options)
  f.continueAfter(...resume)
  f.record('verify_types', { revision }, { revision, status: 'completed', checkedFiles: 5, ok: true, verdict: 'passed' })
  expect((await f.complete()).errorCode).toBe(accepted ? undefined : pending)
})

it.each(['create_workspace_file', 'run_workspace_check'])(
  'accepts only the later delivered and checked version after an interrupted unapproved %s', async name => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'neo-goal-unstarted-'))
    onTestFinished(() => rm(workspace, { recursive: true, force: true }))
    const file = 'invoice.txt'
    const f = fixture('Create invoice.txt and run checkId=invoice.', { source: { workspace } })
    const args = { path: file, content: 'fixed' }
    f.interrupted(name, name === 'create_workspace_file' ? args : { checkId: 'invoice' }, { policy: 'ask-changes' })
    f.continueAfter(...resume)
    await writeFile(path.join(workspace, file), args.content)
    const page = await (await workspaceFileReader(workspace))({ path: file }, signal)
    f.record('create_workspace_file', args, { path: file, version: page.version, totalBytes: page.totalBytes })
    f.record('read_file', { path: file }, page)
    f.record('run_workspace_check', { checkId: 'invoice' }, {
      kind: 'workspace-check-receipt', checkId: 'invoice', status: 'passed', exitCode: 0, closeObserved: true,
      truncated: false, checkedFiles: [{ path: file, version: page.version }],
    })
    expect((await f.complete()).errorCode).toBeUndefined()
    expect(f.goal().completion.evidence).toHaveLength(2)
  },
)

const localId = 'a'.repeat(32)
const finishedJob = { id: localId, status: 'completed', exitCode: 0, running: false }
const launchedJob = { status: 'running', jobId: localId, exitCode: null, truncated: false }
const launchArgs = { command: 'npm test', run_in_background: true }

it.each(['same', 'stale', 'wrong-id', 'wrong-request', 'prior', 'running', 'failed', 'conflict', 'later-write', 'no-receipt', 'pid-only', 'unconfirmed'])(
  'matches a native background test result to its original operation and tested files (%s)', async scenario => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'neo-goal-background-'))
    onTestFinished(() => rm(workspace, { recursive: true, force: true }))
    const file = 'invoice.txt'
    await writeFile(path.join(workspace, file), 'fixed')
    const page = await (await workspaceFileReader(workspace))({ path: file }, signal)
    const f = fixture('Fix invoice.txt and run npm test.', { source: { workspace } })
    const write = () => f.record('create_workspace_file', { path: file, content: page.content },
      { path: file, version: page.version, totalBytes: page.totalBytes })
    if (scenario !== 'later-write') write()
    f.record('read_file', { path: file }, page)
    const observe = (value = finishedJob) => f.record('check_local_command',
      { id: scenario === 'wrong-request' ? 'b'.repeat(32) : localId }, value)
    if (scenario === 'prior') observe()
    f.record('run_local_command', launchArgs, launchedJob)
    if (scenario === 'later-write') write()
    if (scenario === 'conflict') observe({ ...finishedJob, status: 'failed', exitCode: 2 })
    if (scenario === 'stale') await writeFile(path.join(workspace, file), 'edited')
    if (!['prior', 'no-receipt'].includes(scenario)) observe({
      ...finishedJob,
      ...(scenario === 'running' && { status: 'running', running: true }),
      ...(scenario === 'failed' && { exitCode: 1 }),
      ...(scenario === 'wrong-id' && { id: 'c'.repeat(32) }),
      ...(scenario === 'pid-only' && { id: undefined, pid: 12345 }),
      ...(scenario === 'unconfirmed' && { running: null }),
    })
    expect((await f.complete()).errorCode).toBe(scenario === 'same' ? undefined : pending)
    if (scenario === 'same') expect(JSON.parse(f.goal().completion.evidence[0])).toMatchObject({ jobId: localId })
  },
)

it.each(['Run npm test.', 'Run npm test and report the exit code.', '請執行 npm test。'])(
  'can verify an execution-only goal from its own successful terminal receipt (%s)', async objective => {
    const f = fixture(objective)
    f.record('run_local_command', launchArgs, launchedJob)
    f.continueAfter(...resume)
    f.record('check_local_command', { id: localId }, finishedJob)
    expect((await f.complete()).errorCode).toBeUndefined()
    expect(JSON.parse(f.goal().completion.evidence[0])).toMatchObject({ jobId: localId, runner: 'npm' })
  },
)

it.each(['wrong-id', 'lost', 'unconfirmed', 'failed', 'not-started', 'completed'])(
  'does not let a conflicting operation journal overrule the exact background identity (%s)', async status => {
    const f = fixture('Run npm test.', { source: { async localReceipt() {
      if (status === 'lost') return
      return { id: status === 'wrong-id' ? 'd'.repeat(32) : localId, status, exitCode: status === 'failed' ? 1 : 0 }
    } } })
    f.record('run_local_command', launchArgs, launchedJob)
    f.record('check_local_command', { id: localId }, finishedJob)
    expect((await f.complete()).errorCode).toBe(['lost', 'completed'].includes(status) ? undefined : pending)
  },
)

it('uses the original nested command identity instead of a guest value or a process id', async () => {
  const calls = []
  const f = fixture('Run npm test.', { source: { async localReceipt(key) {
    calls.push(key)
    return { id: localId, status: 'completed', exitCode: 0 }
  } } })
  const code = 'await tools.run_local_command({ command: "npm test", run_in_background: true })'
  const { request, callId: outerCallId } = f.record('run_code', { code }, {
    type: 'ptc/run', version: 1, runId: 'r1', scriptBytes: Buffer.byteLength(code),
    scriptDigest: 'sha256:' + createHash('sha256').update(code).digest('hex'),
    value: { ...finishedJob, id: 'e'.repeat(32) }, calls: [{
      callId: 'c1', tool: 'run_local_command', args: launchArgs, effect: 'execute', status: 'settled',
      dispatched: true, handlerInvoked: true, started: true, ignoredSettlement: false,
      outcome: { kind: 'success', value: launchedJob },
    }],
  })
  expect((await f.complete()).errorCode).toBeUndefined()
  expect(calls).toEqual([{ inputId: 'round', start: 2, request, outerCallId, callId: 'ptc:r1:c1' }])
  expect(JSON.parse(f.goal().completion.evidence[0])).toMatchObject({ jobId: localId, index: 1 })
})

it('does not count a known refused test as completed without a later successful receipt', async () => {
  const f = fixture('Run npm test.', { source: { async localReceipt() {
    return { id: localId, status: 'not-started' }
  } } })
  f.interrupted('run_local_command', launchArgs, { policy: 'full-access', decision: 'allow' })
  f.continueAfter(...resume)
  expect((await f.complete()).errorCode).toBe(pending)
})

it.each(['completed', 'not-started', 'missing', 'unknown', 'failed'])(
  'checks an approved shell interrupted before the core result against the exact journal key (%s)', async status => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'neo-goal-journal-'))
    onTestFinished(() => rm(workspace, { recursive: true, force: true }))
    const file = 'invoice.txt'
    await writeFile(path.join(workspace, file), 'fixed')
    const page = await (await workspaceFileReader(workspace))({ path: file }, signal)
    const lookups = []
    const f = fixture('Fix invoice.txt and run npm test.', { source: { workspace, async localReceipt(key) {
      lookups.push(key)
      if (status !== 'missing') return { id: localId, status,
        ...(status === 'completed' && { exitCode: 0 }), ...(status === 'failed' && { exitCode: 1 }) }
    } } })
    f.record('read_file', { path: file }, page)
    const key = f.interrupted('run_local_command', launchArgs, { policy: 'full-access', decision: 'allow' })
    f.continueAfter(...resume)
    if (status === 'not-started') f.record('run_local_command', { command: 'npm test' }, { exitCode: 0, truncated: false })
    expect((await f.complete()).errorCode).toBe(['completed', 'not-started'].includes(status) ? undefined : pending)
    expect(lookups).toEqual([key])
  },
)
it.each([
  ['pause and resume', resume],
  ['round limit', [{ type: 'edit', maxGoalRounds: 9 }]],
  ['threshold', [{ type: 'edit', budgetTokens: 250 }]],
  ['unchanged objective', [{ type: 'edit', objective: 'Finish validation.', maxGoalRounds: 10 }]],
])('preserves the original human requirement through %s', async (_case, controls) => {
  const objective = 'Finish validation.'
  const f = fixture(objective, { currentOrigin: { kind: 'human' }, inputText: 'Run verify_tests before delivery.' })
  f.record('create_goal', { objective }, { goal: { id: 'A', revision: 1, objective } })
  f.continueAfter(...controls)
  expect((await f.complete()).errorCode).toBe(pending)
})

it.each(['passed', 'failed', 'stale'])('rechecks a %s original child receipt on resume', async status => {
  const f = fixture('Finish validation.', { source })
  const tester = f.delegate('tester', 'child')
  check(tester, snapshot(status === 'failed' ? { verdict: 'failed', exitCode: 1 } :
    status === 'stale' ? { revision: 'b'.repeat(40) } : {}))
  tester.deliver()
  f.continueAfter(...resume)
  expect((await f.complete()).errorCode).toBe(status === 'passed' ? undefined : pending)
  expect(f.childReads()).toBe(1)
  if (status === 'passed')
    expect(JSON.parse(f.goal().completion.evidence[0])).toMatchObject({ memberId: 'tester', turnId: 'child', revision })
})

it('separates a changed objective even after an edit back to the original text', async () => {
  const f = fixture('checkId=invoice', { source })
  check(f, snapshot())
  f.continueAfter({ type: 'edit', objective: 'Check a different build.' }, { type: 'edit', objective: 'checkId=invoice' })
  expect((await f.complete()).errorCode).toBe(pending)
})

it('does not require a superseded check after a real change of objective', async () => {
  const f = fixture('Run verify_tests.', { source, currentOrigin: { kind: 'human' } })
  f.record('create_goal', { objective: 'Run verify_tests.' }, { goal: { id: 'A', revision: 1 } })
  check(f, snapshot({ verdict: 'failed', exitCode: 1 }))
  f.continueAfter(...resume, { type: 'edit', objective: 'Explain the new design.' })
  expect((await f.complete()).errorCode).toBeUndefined()
  expect(f.goal().completion.evidence).toEqual([])
})

it.each(['not run', 'failed', 'passed'])('an autonomous refinement retains the requested check and its evidence (%s)', async status => {
  const f = fixture('Run checkId=invoice.', { source })
  if (status !== 'not run') check(f, snapshot(status === 'failed' ? { verdict: 'failed', exitCode: 1 } : {}))
  f.apply({ type: 'edit', commandId: 'refine', actor: 'model', expected: f.goal().ref, objective: 'Explain the cause.' })
  f.continueAfter()
  const result = await f.complete()
  expect(result.errorCode, result.content).toBe(status === 'passed' ? undefined : pending)
  if (status === 'passed') expect(JSON.parse(f.goal().completion.evidence[0])).toMatchObject({ kind: 'check', id: 'invoice' })
})

it('does not drop an undelivered file when the model rewrites a goal as an investigation', async () => {
  const f = fixture('Create invoice.md.')
  f.apply({ type: 'edit', commandId: 'refine', actor: 'model', expected: f.goal().ref, objective: 'Find the cause.' })
  f.continueAfter()
  const result = await f.complete()
  expect(result.errorCode).toBe(pending)
  expect(result.content).toContain('invoice.md')
})

it.each([
  '修正發票計算並執行回歸測試，通過後由我驗收',
  'Run npm test and wait for my acceptance',
  'Run npm test',
  '請執行回歸測試並確認通過。',
  '修复舍入问题，运行回归测试。',
  'Run the regression tests before closing.',
])('requires actual test evidence or the stipulated user decision (%s)', async objective => {
  const f = fixture(objective)
  expect((await f.complete()).errorCode).toBe(pending)
})

it.each(['通過後由我驗收', '等待用户验收', '需要我確認。', '完成后需要我验收。', '不需要我確認格式，最後由我驗收。',
  'Wait for my acceptance', 'Get user sign-off before closing.'])(
  'keeps explicit user acceptance pending even after verification (%s)', async objective => {
    const f = fixture(objective, { source })
    check(f, snapshot())
    expect((await f.complete()).errorCode).toBe(pending)
  },
)

it.each(['執行回歸測試', 'Run the regression tests'])('reuses a verified regression receipt (%s)', async objective => {
  const f = fixture(objective, { source })
  check(f, snapshot())
  expect((await f.complete()).errorCode).toBeUndefined()
  expect(f.goal().completion.evidence).toHaveLength(1)
})

it.each(['What does npm test do?', 'Explain how to run regression tests.', 'Do not wait for my acceptance.',
  '不需要我確認，完成分析就結案。', '完成後不需要我驗收。', '不需要我确认就结案。', '不需我验收。',
  '只需說明如何執行回歸測試，不必由我驗收。', '解释 npm test 的作用。'])(
  'does not mistake discussion or negation for a new test or approval requirement (%s)', async objective => {
    const f = fixture(objective)
    expect((await f.complete()).errorCode).toBeUndefined()
  },
)

it.each([
  ['applied', { kind: 'human' }, false],
  ['cancelled', { kind: 'human' }, true],
  ['pending', { kind: 'human' }, true],
  ['applied', { kind: 'host', purpose: 'teammate' }, true],
])('includes only applied human steering in goal evidence (%s, %o)', async (status, by, accepted) => {
  const f = fixture('Finish validation.')
  f.steer('另須執行 verify_tests 才能結案。', by, status)
  expect((await f.complete()).errorCode).toBe(accepted ? undefined : pending)
})

it.each([true, false])('retains applied steering only within its original objective after resume (%s)', async changed => {
  const f = fixture('Finish validation.')
  f.steer('Run the regression tests.', { kind: 'human' }, 'applied')
  f.continueAfter(...resume, ...(changed ? [{ type: 'edit', objective: 'Explain the workflow.' }] : []))
  expect((await f.complete()).errorCode).toBe(changed ? undefined : pending)
})

it.each([true, false])('only a committed objective edit retires the original file requirement (edited=%s)', async edited => {
  const f = await filePair('Read original.md.', ['original.md', 'replacement.md'])
  f.steer('改成只讀取 replacement.md，取消原本 original.md 的要求。', { kind: 'human' }, 'applied')
  if (edited) f.continueAfter({ type: 'edit', objective: 'Read replacement.md.' })
  await f.recordRead(1)
  const result = await f.complete()
  expect(result.errorCode).toBe(edited ? undefined : pending)
  if (!edited) expect(result.content).toContain('original.md')
})

it.each(['preempted', 'requested', 'steer-required', 'host', 'after-steer', 'after-create', 'cancelled', 'unknown', 'unknown-flag', 'success'])(
  'distinguishes an obsolete pre-dispatch write from effects of the creating request (%s)', async scenario => {
    const objective = scenario === 'requested' ? 'Create obsolete.txt' : 'Review the supplied invoice.'
    const text = scenario === 'steer-required' ? 'Create a goal to write obsolete.txt' : 'Create a goal now to review the supplied invoice.'
    const f = fixture(objective, { currentOrigin: { kind: 'human' }, inputText: 'Check the current conversation.' })
    const name = 'obsolete.txt'
    const write = () => f.record('create_workspace_file', { path: name, content: 'old' },
      { path: name, version: 'e'.repeat(64), totalBytes: 3 },
      scenario === 'success' ? {} : { errorCode: scenario === 'cancelled' ? 'TOOL_CANCELLED' :
        scenario === 'unknown' ? 'TOOL_EXECUTION_OUTCOME_UNKNOWN' : 'TOOL_CANCELLED_BEFORE_DISPATCH',
        ...(scenario === 'unknown-flag' && { outcomeUnknown: true }) })
    f.steer(text, scenario === 'host' ? childOrigin : { kind: 'human' }, 'applied',
      ['after-steer', 'after-create'].includes(scenario) ? undefined : write)
    if (scenario === 'after-steer') write()
    f.record('create_goal', { objective }, { goal: { id: 'A', revision: 1, objective } })
    if (scenario === 'after-create') write()
    f.continueAfter()
    const result = await f.complete()
    expect(result.errorCode).toBe(scenario === 'preempted' ? undefined : pending)
    if (scenario === 'preempted') expect(f.goal().completion.evidence).toEqual([])
  },
)

it.each(['both', 'one', 'late', 'future-pin', 'rerun'])(
  'requires coverage of all final changes at check time even after a reread (%s)', async scenario => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'neo-proof-scope-'))
    onTestFinished(() => rm(workspace, { recursive: true, force: true }))
    const read = await workspaceFileReader(workspace)
    const f = fixture('Update a.ts and b.ts. Run checkId=invoice.', { source: { workspace } })
    const a = { path: 'a.ts', content: 'a' }, b = { path: 'b.ts', content: 'b' }
    for (const file of [a, b]) {
      await writeFile(path.join(workspace, file.path), file.content)
      file.page = await read({ path: file.path }, signal)
    }
    const write = ({ path, content, page }) => f.record('create_workspace_file', { path, content },
      { path, version: page.version, totalBytes: page.totalBytes })
    const verify = files => f.record('run_workspace_check', { checkId: 'invoice' }, {
      kind: 'workspace-check-receipt', checkId: 'invoice', status: 'passed', exitCode: 0,
      closeObserved: true, truncated: false, checkedFiles: files.map(({ path, page }) => ({ path, version: page.version })),
    })
    write(a)
    if (scenario === 'both' || scenario === 'one') write(b)
    verify(['both', 'future-pin'].includes(scenario) ? [a, b] : [a])
    if (!['both', 'one'].includes(scenario)) write(b)
    f.record('read_file', { path: b.path }, b.page)
    if (scenario === 'rerun') verify([a, b])
    expect((await f.complete()).errorCode).toBe(['both', 'rerun'].includes(scenario) ? undefined : pending)
  },
)

it.each(['ok', 'missing-version', 'different', 'failed', 'compound', 'user'])(
  'requires a successful version-bound matching package test command (%s)', async scenario => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'neo-proof-shell-'))
    onTestFinished(() => rm(workspace, { recursive: true, force: true }))
    const file = 'invoice.txt'
    await writeFile(path.join(workspace, file), 'fixed')
    const read = await workspaceFileReader(workspace)
    const f = fixture('Verify the delivered revision and run npm test' +
      (scenario === 'user' ? ' and wait for my acceptance' : ''), { source: { workspace } })
    if (scenario !== 'missing-version') f.record('read_file', { path: file }, await read({ path: file }, signal))
    const command = scenario === 'different' ? 'pnpm test' : scenario === 'compound' ? 'echo npm test' : 'npm test'
    f.record('run_local_command', { command }, { exitCode: scenario === 'failed' ? 1 : 0, truncated: false })
    expect((await f.complete()).errorCode).toBe(scenario === 'ok' ? undefined : pending)
  },
)

const nodeCommand = 'node --test labels.test.mjs'
const nodeSuccess = {
  status: 'completed', exitCode: 0, stdoutTruncated: false, stderrTruncated: false,
}

it.each(['direct', 'program', 'failed', 'stale', 'other script', 'other runner', 'other tool', 'missing readback'])(
  'requires the named Node test on the delivered version (%s)', async scenario => {
    const f = await filePair(
      '修復 labels.mjs 的 collectLabels。先讀取 labels.mjs 和 labels.test.mjs。只改第一個檔案。' +
      '請用內建的編輯工具改檔，讀回改完的檔案，再以 run_command 執行 node --test labels.test.mjs 並核實六項測試都通過。',
      ['labels.mjs', 'labels.test.mjs'],
    )
    const file = 'labels.mjs'
    const prior = await f.recordRead(0)
    const test = await f.recordRead(1)
    await writeFile(path.join(f.workspace, file), 'updated')
    const page = await (await workspaceFileReader(f.workspace))({ path: file }, signal)
    f.record('edit_workspace_file', { path: file, version: prior.version, oldText: prior.content, newText: page.content },
      { path: file, version: page.version, totalBytes: page.totalBytes })
    if (scenario !== 'missing readback') await f.recordRead(0)
    const command = scenario === 'other script' ? 'node --test other.test.mjs'
      : scenario === 'other runner' ? 'npm test' : nodeCommand
    if (scenario === 'other tool') f.record('run_local_command', { command }, { exitCode: 0, truncated: false })
    else if (scenario === 'direct' || scenario === 'stale') f.record('run_command', { command }, nodeSuccess)
    else {
      const code = 'await tools.run_command(' + JSON.stringify({ command }) + ')'
      f.record('run_code', { code }, {
        type: 'ptc/run', version: 1, registry: true, status: 'completed', partial: false, runId: 'r',
        scriptBytes: Buffer.byteLength(code), scriptDigest: 'sha256:' + createHash('sha256').update(code).digest('hex'),
        value: nodeSuccess, calls: [{
          callId: 'test', tool: 'run_command', args: { command }, effect: 'execute', status: 'settled',
          dispatched: true, handlerInvoked: true, started: true, ignoredSettlement: false,
          outcome: { kind: 'success', value: { ...nodeSuccess, exitCode: scenario === 'failed' ? 1 : 0 } },
        }],
      })
    }
    if (scenario === 'stale') await writeFile(path.join(f.workspace, file), 'changed after test')
    const result = await f.complete()
    const accepted = ['direct', 'program'].includes(scenario)
    expect(result.errorCode, result.content).toBe(accepted ? undefined : pending)
    if (accepted) {
      const receipt = JSON.parse(f.goal().completion.evidence[0])
      expect(receipt).toMatchObject({ kind: 'check', tool: 'run_command', runner: 'node', versions: [page.version, test.version] })
      expect(receipt.index).toBe(scenario === 'program' ? 1 : undefined)
      expect(JSON.stringify(receipt)).not.toContain('labels.test.mjs')
    }
  },
)

it.each([
  ['node --test', 'node --test', true],
  ['node --test', nodeCommand, false],
  [nodeCommand, 'node --test', false],
  [nodeCommand, 'node --test ./labels.test.mjs', true],
  [nodeCommand, 'node --test tmp/labels.test.mjs', false],
  [nodeCommand, 'node --test labels.test.mjs other.js', false],
  ['node --test test/a.js test/b.cjs', 'node --test test/a.js test/b.cjs', true],
  ['node --test test/a.js test/b.cjs', 'node --test test/a.js', false],
  [nodeCommand, 'echo ' + nodeCommand, false],
  [nodeCommand, nodeCommand + ' && echo ok', false],
  [nodeCommand, nodeCommand + '; exit 0', false],
  [nodeCommand, nodeCommand + '\nexit 0', false],
  [nodeCommand, 'node --test ../labels.test.mjs', false],
  [nodeCommand, 'node --test /labels.test.mjs', false],
  [nodeCommand, 'node --test --only labels.test.mjs', false],
  [nodeCommand, 'npm test', false],
])('requires a complete Node test command and its exact arguments (%s, %s)', async (wanted, command, accepted) => {
  const f = fixture('Run ' + wanted + '.')
  f.record('run_local_command', { command }, { exitCode: 0, truncated: false })
  expect((await f.complete()).errorCode).toBe(accepted ? undefined : pending)
})

it.each([{ exitCode: 1 }, { status: 'running' }, { cancelled: true }, { signal: 'SIGTERM' },
  { stdoutTruncated: true }, { running: true }, { outcomeUnknown: true }, { jobId: localId }])(
  'refuses an unconfirmed Node test result (%j)', async change => {
    const f = fixture('Run ' + nodeCommand + '.')
    f.record('run_command', { command: nodeCommand }, { ...nodeSuccess, ...change })
    expect((await f.complete()).errorCode).toBe(pending)
  },
)

it.each([true, false])('requires matching file-version evidence independently of entry metadata (%s)', async matches => {
  const f = await filePair('Run `node --test labels.test.mjs`.', ['labels.test.mjs'])
  const page = await f.recordRead(0)
  const pin = { path: page.path, version: page.version }
  f.record('run_workspace_check', { checkId: 'labels' }, {
    kind: 'workspace-check-receipt', checkId: 'labels', status: 'passed', exitCode: 0,
    closeObserved: true, truncated: false, argv: ['node', '--test', './labels.test.mjs'],
    checkedFiles: [pin], observedFileVersions: [matches ? pin : { ...pin, path: 'other.js' }],
    testEntryPoints: ['labels.test.mjs'], coverage: null,
  })
  expect((await f.complete()).errorCode).toBe(matches ? undefined : pending)
})

it.each([
  [['/usr/local/bin/node', '--test', 'labels.test.mjs'], true],
  [['node', '--test labels.test.mjs'], false],
  [['node --test', 'labels.test.mjs'], false],
  [['node', '--test', 'other.test.mjs'], false],
  [['node', '--test', 'labels.test.mjs', ''], false],
])('matches a Node test in an approved workspace check by exact argv (%j)', async (argv, ok) => {
  const f = await filePair('Run `node --test labels.test.mjs`.', ['labels.test.mjs'])
  const page = await f.recordRead(0)
  f.record('run_workspace_check', { checkId: 'labels' }, {
    kind: 'workspace-check-receipt', checkId: 'labels', status: 'passed', exitCode: 0,
    closeObserved: true, truncated: false, argv, checkedFiles: [{ path: page.path, version: page.version }],
  })
  expect((await f.complete()).errorCode).toBe(ok ? undefined : pending)
})

it.each([
  [['/usr/local/bin/npm', 'test'], true],
  [['C:/bin/npm.cmd', 'run', 'test'], true],
  [['/usr/local/bin/npm test'], false],
  [['/usr/local/bin/npm', 'run test'], false],
  [['/usr/local/bin/npm', 'run', 'lint'], false],
])('matches the approved package test argv by argument (%j)', async (argv, accepted) => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'neo-proof-argv-'))
  onTestFinished(() => rm(workspace, { recursive: true, force: true }))
  const file = 'invoice.txt'
  await writeFile(path.join(workspace, file), 'fixed')
  const { version } = await (await workspaceFileReader(workspace))({ path: file }, signal)
  const f = fixture('Run npm test', { source: { workspace } })
  f.record('run_workspace_check', { checkId: 'invoice' }, {
    kind: 'workspace-check-receipt', checkId: 'invoice', status: 'passed', exitCode: 0, argv,
    closeObserved: true, truncated: false, checkedFiles: [{ path: file, version }],
  })
  expect((await f.complete()).errorCode).toBe(accepted ? undefined : pending)
})

it.each([
  ['failed', snapshot({ verdict: 'failed', exitCode: 1 })],
  ['unknown', snapshot({ treeDrained: false })],
  ['unrun', snapshot({ verdict: 'stopped', launched: false, exitCode: null, terminalReason: 'stopped-before-start' })],
  ['stale', snapshot({ revision: 'b'.repeat(40) })],
  ['mismatched check', snapshot({ checkId: 'other' })],
  ['unconfirmed', snapshot(), { errorCode: 'OUTCOME_UNKNOWN' }],
  ['never attempted'],
])('does not complete on prose with a %s check', async (_, receipt, extra) => {
  const f = fixture('checkId=invoice', { source })
  const tester = f.delegate('tester', 'test-A')
  if (receipt) check(tester, receipt, extra)
  tester.deliver()
  expect((await f.complete()).errorCode).toBe(pending)
  expect(f.goal()).toMatchObject({ status: 'active', openRound: 1 })
})

it.each([null, 100])('reuses the original same-version receipts without model evidence, budget %s', async budgetTokens => {
  const f = fixture('checkId=invoice', { budgetTokens, source })
  const author = f.delegate('author', 'initial', 'implementer')
  author.deliver()
  const tester = f.delegate('tester', 'later')
  check(tester, snapshot())
  tester.deliver()
  expect((await f.complete({ args: { evidence: [] } })).errorCode).toBeUndefined()
  expect(f.goal()).toMatchObject({ status: 'complete', completion: { actor: 'model' } })
  const proof = JSON.stringify(f.goal().completion.evidence)
  expect(proof).toContain(revision)
  expect(proof).toContain('invoice')
  expect(proof).not.toContain('All passed')
  expect(f.childReads()).toBe(2)
  expect(goalTurnIntegration(f.goal(), 'tester', 'later', tester.log.history())).toEqual({ turnId: 'later', goalId: 'A', revision: 2 })
  expect(goalTurnIntegration(f.goal(), 'tester', 'later', author.log.history())).toBeUndefined()
  expect(goalTurnIntegration(f.goal(), 'tester', 'earlier', tester.log.history())).toBeUndefined()
  expect(goalTurnIntegration(f.goal(), 'author', 'initial', author.log.history())).toBeUndefined()
  expect((await f.complete()).errorCode).toBeUndefined()
  expect(f.childReads()).toBe(2)
})

it('will not promote a different child turn, even with identical prose', async () => {
  const f = fixture('checkId=invoice', { source })
  const tester = f.delegate('tester', 'earlier')
  check(tester, snapshot())
  tester.deliver('other')
  expect((await f.complete()).errorCode).toBe(pending)
})

it('keeps a user-only acceptance pending even with a valid check or an ordinary human question', async () => {
  const f = fixture('acceptance=user checkId=invoice', { source, currentOrigin: { kind: 'human' } })
  check(f, snapshot())
  expect((await f.complete()).errorCode).toBe(pending)
  expect(f.goal().status).toBe('active')
})

const human = { kind: 'human' }
const acceptance = '這個目標我已驗收通過，請結案'
const seenGoal = { ...source, hasCurrentGoalRef: () => true }

it.each([
  acceptance, '我已驗收通過', '这个目标我已验收通过，请结案。', 'I accept this goal as complete.',
  '我確認這個目標已完成', '我已驗收通過，請結案。謝謝', '我确认这个目标已完成。', '我已验收通过，请结案。谢谢！',
])(
  'binds explicit acceptance to the current human input, goal version and prior check (%s)', async text => {
    const calls = []
    const f = fixture('Run checkId=invoice and wait for my acceptance.', { source: { ...source,
      hasCurrentGoalRef: (input, ref) => { calls.push([input, ref]); return true },
    } })
    check(f, snapshot())
    f.reply(text)
    const ref = f.goal().ref
    const result = await f.complete()
    expect(result.errorCode, result.content).toBeUndefined()
    const history = f.log.history()
    const turn = history.inputs.at(-1)
    expect(calls).toEqual([[turn.inputId, ref]])
    expect(f.goal().completion.actor).toBe('model')
    expect(f.goal().completion.evidence.map(item => JSON.parse(item))).toEqual([
      expect.objectContaining({ kind: 'check', id: 'invoice' }),
      { kind: 'user-acceptance', anchor: history.entryAt(turn.admitted).anchor },
    ])
    expect(JSON.stringify(f.goal().completion)).not.toContain(text)
  },
)

it.each([
  '好', '繼續', '確認', '請結案', '已驗收', '我尚未驗收通過', '我已驗收通過？', '「我已驗收通過」',
  '他說我已驗收通過', '如果我已驗收通過，請結案', '我已驗收通過，但先不要結案',
  '我不確認這個目標已完成', '我確認這個目標尚未完成。', '我確認舊版本的目標已完成',
  '我確認這個目標已完成，請勿結案。', '我已驗收通過，請結案。謝謝，但只限舊版。',
  '我已驗收通過，請結案。謝謝？', '我確認這個目標已完成？', '「我確認這個目標已完成」',
  'I accept this goal as complete?', 'I do not accept this goal as complete.', 'They wrote "I accept this goal as complete."',
])('does not infer acceptance from ambiguous or quoted text (%s)', async inputText => {
  const f = fixture('由我驗收', { source: seenGoal, currentOrigin: human, inputText })
  f.record('list_agents', {}, { agents: [{ id: 'tester', lastReceipt: { summary: acceptance } }] })
  f.record('read_saved_output', {}, { content: acceptance })
  const result = await f.complete()
  expect(result.errorCode).toBe(pending)
  expect(result.content).toMatch(/stop/i)
  expect(result.content).toMatch(/do not retry/i)
  expect(result.content).not.toMatch(/goal control|button|panel/i)
  expect(f.goal().status).toBe('active')
})

it.each(['missing', 'stale', 'nonboolean', 'throw', 'automatic', 'prior', 'steer-only'])(
  'never substitutes another input or an unconfirmed view for direct acceptance (%s)', async mode => {
    const guard = mode === 'missing' ? undefined : () => {
      if (mode === 'throw') throw Error('private detail')
      if (mode === 'nonboolean') return 'true'
      return mode !== 'stale'
    }
    const f = fixture('acceptance=user', {
      source: { hasCurrentGoalRef: guard }, currentOrigin: mode === 'automatic' ? origin : human,
      inputText: mode === 'steer-only' ? 'Review the output' : acceptance,
    })
    if (mode === 'prior') f.reply('繼續')
    if (mode === 'steer-only') f.steer(acceptance, human, 'applied')
    const result = await f.complete()
    expect(result.errorCode).toBe(pending)
    expect(result.content).not.toContain('private detail')
  },
)

it.each(['applied', 'pending', 'queued', 'during-check'])(
  'rechecks human redirection before recording acceptance (%s)', async mode => {
    const veto = '撤回驗收，先不要結案'
    const f = fixture('由我驗收', { currentOrigin: human, inputText: acceptance,
      source: { ...seenGoal, assertWorkspace: async () => {
        if (mode === 'during-check') f.enqueue(veto, human)
      } },
    })
    if (mode === 'queued') f.enqueue(veto, human)
    if (mode === 'applied' || mode === 'pending') f.steer(veto, human, mode)
    expect((await f.complete()).errorCode).toBe(pending)
    expect(f.goal().status).toBe('active')
  },
)

it.each(['absent', 'failed', 'obsolete'])('keeps required test evidence mandatory after acceptance (%s)', async mode => {
  const f = fixture('checkId=invoice 由我驗收', { source: seenGoal })
  if (mode !== 'absent') check(f, snapshot(mode === 'failed' ? { verdict: 'failed', exitCode: 1 } :
    { revision: 'b'.repeat(40) }))
  f.reply(acceptance)
  expect((await f.complete()).errorCode).toBe(pending)
})

it.each([true, false])('never uses acceptance for a later file version in the same turn (same turn %s)', async same => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'neo-acceptance-'))
  onTestFinished(() => rm(workspace, { recursive: true, force: true }))
  const name = 'report.md'
  await writeFile(path.join(workspace, name), 'Original')
  const read = await workspaceFileReader(workspace)
  const page = await read({ path: name }, signal)
  const f = fixture('Create report.md and wait for my acceptance.', { source: { workspace, hasCurrentGoalRef: () => true } })
  if (same) f.reply(acceptance)
  f.record('create_workspace_file', { path: name, content: page.content },
    { path: name, version: page.version, totalBytes: page.totalBytes })
  f.record('read_file', { path: name }, page)
  if (!same) f.reply(acceptance)
  expect((await f.complete()).errorCode).toBe(same ? pending : undefined)
})

it.each(['cancelled', 'denied', 'unknown', 'missing write', 'missing read', 'stale'])(
  'keeps a verified delivery when an extra edit is cancelled during acceptance (%s)', async scenario => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'neo-acceptance-'))
    onTestFinished(() => rm(workspace, { recursive: true, force: true }))
    const name = 'report.md'
    await writeFile(path.join(workspace, name), 'Original')
    const page = await (await workspaceFileReader(workspace))({ path: name }, signal)
    const f = fixture('Create report.md and read it back. Wait for my acceptance.', {
      source: { workspace, hasCurrentGoalRef: () => true },
    })
    if (scenario !== 'missing write') f.record('create_workspace_file', { path: name, content: page.content },
      { path: name, version: page.version, totalBytes: page.totalBytes })
    if (scenario !== 'missing read') f.record('read_file', { path: name }, page)
    f.reply(acceptance)
    f.record('edit_workspace_file', { path: name, version: page.version, oldText: 'Original', newText: 'Changed' }, {}, {
      errorCode: scenario === 'denied' ? 'TOOL_APPROVAL_DENIED' : 'TOOL_CANCELLED_BEFORE_DISPATCH',
      ...(scenario === 'unknown' && { outcomeUnknown: true }),
    })
    if (scenario === 'stale') await writeFile(path.join(workspace, name), 'Changed')
    const result = await f.complete()
    expect(result.errorCode, result.content).toBe(scenario === 'cancelled' ? undefined : pending)
    if (scenario === 'cancelled') expect(f.goal().completion.evidence.map(s => JSON.parse(s))).toMatchObject([
      { kind: 'file', version: page.version }, { kind: 'user-acceptance' },
    ])
  },
)

it.each(['apply_patch', 'apply_source_patch', 'apply_symbol_rename', 'edit_source_workspace_file',
  'create_source_file', 'run_local_command', 'run_command'])(
  'requires fresh acceptance after a write-capable operation (%s)', async tool => {
    const f = fixture('由我驗收', { source: seenGoal, currentOrigin: human, inputText: acceptance })
    f.record(tool, { command: 'write' }, { created: true, revision, exitCode: 0 })
    expect((await f.complete()).errorCode).toBe(pending)
  },
)

it('allows a read-only review after a prior write and a cancelled redirection', async () => {
  const f = fixture('由我驗收', { source: seenGoal })
  f.record('apply_patch', {}, { revision })
  f.reply(acceptance)
  f.steer('先不要結案', human, 'cancelled')
  f.record('get_goal', {}, { goal: f.goal() })
  expect((await f.complete()).errorCode).toBeUndefined()
})

it.each([false, true])('distinguishes a prevented dispatch from an uncertain change (unknown %s)', async unknown => {
  const f = fixture('由我驗收', { source: seenGoal, currentOrigin: human, inputText: acceptance })
  f.record('run_local_command', { command: 'write' }, {},
    { errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH', ...(unknown && { outcomeUnknown: true }) })
  expect((await f.complete()).errorCode).toBe(unknown ? pending : undefined)
})

it.each(['create_workspace_file', 'edit_workspace_file'])(
  'keeps acceptance for an unstarted %s without waiving a required write or an unknown effect', async tool => {
    for (const scenario of ['prevented', 'denied', 'required', 'unknown', 'stale']) {
      const f = fixture(scenario === 'required' ? '建立 report.md，完成後由我驗收' : '由我驗收', {
        source: { hasCurrentGoalRef: () => scenario !== 'stale' }, currentOrigin: human, inputText: acceptance,
      })
      f.record(tool, { path: 'report.md' }, {}, {
        errorCode: scenario === 'denied' ? 'TOOL_APPROVAL_DENIED' : 'TOOL_CANCELLED_BEFORE_DISPATCH',
        ...(scenario === 'unknown' && { outcomeUnknown: true }),
      })
      const result = await f.complete()
      expect(result.errorCode, scenario).toBe(['prevented', 'denied'].includes(scenario) ? undefined : pending)
    }
  },
)

it.each(['direct', 'program'])('preserves acceptance after a refused command but never counts a refused check (%s)', async mode => {
  function denied(f, tool, args) {
    if (mode === 'direct') return f.record(tool, args, {}, { errorCode: 'TOOL_APPROVAL_DENIED' })
    const code = 'await tools.' + tool + '(' + JSON.stringify(args) + ')'
    f.record('run_code', { code }, {
      type: 'ptc/run', version: 1, registry: true, status: 'completed', partial: false, runId: 'r',
      scriptBytes: Buffer.byteLength(code), scriptDigest: 'sha256:' + createHash('sha256').update(code).digest('hex'),
      value: snapshot(), calls: [{
        callId: 'c1', tool, args, effect: 'execute', concurrencySafe: false, status: 'settled',
        dispatched: true, handlerInvoked: true, started: true, ignoredSettlement: false,
        outcome: { kind: 'denied' },
      }],
    })
  }
  const accepted = fixture('由我驗收', { source: seenGoal, currentOrigin: human, inputText: acceptance })
  denied(accepted, 'run_local_command', { command: 'write' })
  expect((await accepted.complete()).errorCode).toBeUndefined()

  const unchecked = fixture('Run checkId=invoice', { source })
  denied(unchecked, 'run_confined_snapshot_check', { checkId: 'invoice' })
  const result = await unchecked.complete()
  expect(result.errorCode).toBe(pending)
  expect(result.content).toContain('unrun')
})

it('does not apply the acceptance gate to an ordinary objective', async () => {
  const f = fixture('Explain the provided data.', { currentOrigin: human, inputText: '確認',
    source: { hasCurrentGoalRef() { throw Error('unexpected acceptance lookup') } },
  })
  expect((await f.complete()).errorCode).toBeUndefined()
  expect(f.goal().completion.evidence).toEqual([])
})

it.each(['我確認這個目標已完成', '我已驗收通過，請結案。謝謝'])(
  'rejects explicit acceptance against a stale goal revision (%s)', async inputText => {
    const f = fixture('由我驗收', { source: { hasCurrentGoalRef: () => false }, currentOrigin: human, inputText })
    expect((await f.complete()).errorCode).toBe(pending)
  },
)

it('permits a scoped user closure without rewriting the unrun check or accepting a forged integration', async () => {
  const f = fixture('checkId=invoice', { source })
  const tester = f.delegate('tester', 'test-A')
  check(tester, snapshot({ verdict: 'stopped', launched: false, exitCode: null, terminalReason: 'stopped-before-start' }))
  tester.deliver()
  expect((await f.complete()).errorCode).toBe(pending)
  const before = tester.log.records()
  const rejected = turnVerification(tester.log.history(), 'test-A', 2)
  expect(rejected.checks[0].status).toBe('unrun')
  f.apply({ type: 'complete', commandId: 'user-decision', actor: 'user', expected: f.goal().ref,
    evidence: ['User closes A with invoice unrun', JSON.stringify({
      kind: 'check', memberId: 'tester', turnId: 'test-A', anchor: tester.log.history().entryAt(4).anchor,
    })] })
  expect(f.goal().completion.actor).toBe('user')
  expect(goalTurnIntegration(f.goal(), 'tester', 'test-A', tester.log.history())).toBeUndefined()
  expect(tester.log.records()).toEqual(before)
  expect(turnVerification(tester.log.history(), 'test-A', 2)).toEqual(rejected)
})

it.each(['Explain the design tradeoffs.', 'What does verify_types do?', 'Describe run_workspace_check.'])(
  'does not impose an executable criterion on a conversational objective (%s)', async objective => {
  const f = fixture(objective)
  expect((await f.complete()).errorCode).toBeUndefined()
  expect(f.goal().completion.evidence).toEqual([])
})

it.each([
  'Run verify_tests and prove it passes.',
  'Run run_workspace_check before completing.',
  'Create report.md and verify its contents by reading it back.',
  'Please execute `start_typecheck` before closing.',
  'The verify_types check must pass.',
  '請先執行 verify_tests，確認通過再結案。',
  '运行 run_workspace_check 并确认成功。',
  '請建立「docs/結果.md」並重讀。',
  '创建报告.md，然后检查内容。',
  'Write "docs/release notes.md" and read it back.',
  'Read docs/verification.md and verify the full contents.',
  '請核對 `docs/report.md` 的內容。',
  '請修復 config.json 的格式錯誤。',
  '請把 config.json 改成新版',
  '把結果存到 report.md',
  'Describe verify_tests but run run_workspace_check.',
  '不要執行 verify_types，請執行 verify_tests。',
  'Create ../outside.md and read it back.',
])('requires original receipts for an explicit action, without accessing a named path (%s)', async objective => {
  let reads = 0
  const f = fixture(objective, { source: { proposal: {
    ...source.proposal, readFilePage: async () => { reads++; throw Error('no authority') },
  } } })
  expect((await f.complete()).errorCode).toBe(pending)
  expect(f.goal().status).toBe('active')
  expect(reads).toBe(0)
})

it.each([
  'Explain how to run verify_tests() without running it.',
  'Explain how to run verify_tests and create report.md.',
  'Discuss whether to create report.md. Do not create any files.',
  'Do not run run_workspace_check or create report.md.',
  'What does run_workspace_check({ "checkId": "invoice" }) do?',
  'How do I create report.md and read it back?',
  '只說明如何執行 verify_tests()，不用真的跑。',
  '解释如何运行 run_workspace_check，不要执行。',
  '僅討論如何建立「docs/結果.md」及重讀。',
  '无需创建报告.md，也不要执行 verify_types()。',
  'Compare verify_tests and verify_types.',
  '只說明如何讀取並比對 timeline.mjs 和 timeline.test.mjs。',
  'Do not read and compare timeline.mjs and timeline.test.mjs.',
  'Explain how to run node --test test/sample.test.js.',
  '不要執行 node --test labels.test.mjs。',
  '請說明如何修復 config.json 的格式錯誤。',
  '不要把 config.json 改成新版，也不要把結果存到 report.md。',
  '只討論如何讀取 a.js，b.js 和 c.js。',
  '請勿閱讀 invoices.mjs 或 invoices.test.mjs。',
  '只討論如何閱讀 invoices.mjs。',
  '不要阅读 invoices.mjs 和 invoices.test.mjs。',
  '仅讨论如何阅读 invoices.mjs。',
  'Describe the tool with checkId=invoice.',
])('keeps discussion and negative directives conversational (%s)', async objective => {
  const f = fixture(objective)
  expect((await f.complete()).errorCode).toBeUndefined()
})

it('does not substitute a passing result from another named tool', async () => {
  const f = fixture('Run verify_tests.', { source })
  check(f, snapshot())
  expect((await f.complete()).errorCode).toBe(pending)
})

it('accepts a requested native tool on the current revision even when the text names another tool for discussion', async () => {
  const f = fixture('Explain verify_tests but run verify_types.', { source })
  f.record('verify_types', { revision }, { revision, status: 'completed', checkedFiles: 1, ok: true, verdict: 'passed' })
  expect((await f.complete()).errorCode).toBeUndefined()
})

it.each([true, false])('evaluates the requested verify_tests receipt on the current revision (same=%s)', async same => {
  const f = fixture('Run verify_tests and prove it passes.', { source })
  const pin = same ? revision : 'c'.repeat(40)
  const stream = { eof: true, bytes: 0, sha256: 'e'.repeat(64) }
  f.record('verify_tests', { revision: pin }, {
    revision: pin, launched: true, verdict: 'passed', treeDrained: true, exitCode: 0, terminalReason: 'natural-exit',
    streams: { stdout: stream, stderr: stream }, stopRequested: false,
    summary: { success: true, version: '1', counts: { tests: 1, passed: 1, failed: 0, cancelled: 0, skipped: 0, todo: 0 },
      registered: { files: 1, tests: 1, passed: 1 } },
  })
  expect((await f.complete({ args: { evidence: [] } })).errorCode).toBe(same ? undefined : pending)
})

it('keeps the explicit originating human requirement when the model omitted it from the goal', async () => {
  const f = fixture('Finish validation.', { currentOrigin: { kind: 'human' }, inputText: '請執行 verify_tests 並確認通過。' })
  f.record('create_goal', { objective: 'Finish validation.' }, { goal: { id: 'A', revision: 1 } })
  expect((await f.complete()).errorCode).toBe(pending)
})

it.each([
  ['Create evidence.md and read it back.', true, true],
  ['Read evidence.md and verify the complete contents.', false, true],
  ['重讀 evidence.md。', false, true],
  ['创建 evidence.md 并读回。', true, true],
  ['Create evidence.md and read it back.', false, false],
  ['Create something-else.md and read it back.', true, false],
  ['Read evidence.md and create a separate document named summary.md.', false, false],
  ['請先讀取 evidence.md 並建立 summary.md。', false, false],
])('matches the exact authorized native read and write receipts (%s, written=%s)', async (objective, written, accepted) => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'neo-goal-report-'))
  onTestFinished(() => rm(workspace, { recursive: true, force: true }))
  const file = 'evidence.md'
  await writeFile(path.join(workspace, file), 'Test evidence')
  const read = await workspaceFileReader(workspace)
  const page = await read({ path: file }, signal)
  const f = fixture(objective, { source: { workspace } })
  if (written) f.record('create_workspace_file', { path: file, content: page.content },
    { path: file, version: page.version, totalBytes: page.totalBytes })
  f.record('read_file', { path: file }, page)
  expect((await f.complete()).errorCode).toBe(accepted ? undefined : pending)
  if (accepted) expect(JSON.parse(f.goal().completion.evidence[0])).toMatchObject({ kind: 'file', version: page.version })
})

it('rejects forged model proof, a tool result from an unrelated source and a missing ID in the requested set', async () => {
  const forged = fixture('checkId=invoice', { source })
  expect((await forged.complete({ args: { evidence: ['passed'] } })).errorCode).toBe('GOAL_TOOL_INVALID_UPDATE')
  const replay = fixture('checkId=invoice', { source })
  replay.record('read_saved_output', {}, snapshot())
  expect((await replay.complete()).errorCode).toBe(pending)
  const partial = fixture('checkId=invoice and checkId=sales', { source })
  check(partial, snapshot())
  expect((await partial.complete()).content).toContain('sales')
})

it.each([true, false])('limits snapshot acceptance in ordinary workspaces to an explicitly pinned commit (%s)', async same => {
  const f = fixture('Run checkId=invoice on commit ' + (same ? revision : 'b'.repeat(40)))
  check(f, snapshot())
  expect((await f.complete()).errorCode).toBe(same ? undefined : pending)
})

it('does not let a second teammate overwrite a failed check from the first assignment', async () => {
  const f = fixture('checkId=invoice', { source })
  const first = f.delegate('first', 'turn-1')
  check(first, snapshot({ verdict: 'failed', exitCode: 1 }))
  first.deliver()
  const other = f.delegate('second', 'turn-2')
  check(other, snapshot())
  other.deliver()
  expect((await f.complete()).errorCode).toBe(pending)
})

it('refuses an unversioned ordinary check even when its exit status was successful', async () => {
  const f = fixture('Fix invoice.')
  f.record('run_workspace_check', { checkId: 'invoice' }, {
    kind: 'workspace-check-receipt', checkId: 'invoice', status: 'passed', exitCode: 0,
    closeObserved: true, truncated: false,
  })
  expect((await f.complete()).content).toContain('unversioned')
})

it('does not equate a tester’s prose with a recorded check for a changed deliverable', async () => {
  const f = fixture('Fix invoice.')
  f.record('create_workspace_file', { path: 'invoice.ts' }, { path: 'invoice.ts', version: 'd'.repeat(64) })
  f.delegate('tester', 'test-A').deliver()
  expect((await f.complete()).content).toContain('no check was recorded')
})

it('keeps a failed attempt to write a requested report open', async () => {
  const f = fixture('Deliver report.md')
  f.record('create_workspace_file', { path: 'report.md', content: 'attempted' }, {},
    { errorCode: 'TOOL_APPROVAL_DENIED' })
  expect((await f.complete()).errorCode).toBe(pending)
})

it('does not use an unrelated file version as evidence for a workspace change', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'neo-goal-proof-'))
  onTestFinished(() => rm(workspace, { recursive: true, force: true }))
  const read = await workspaceFileReader(workspace)
  await writeFile(path.join(workspace, 'change.txt'), 'updated')
  await writeFile(path.join(workspace, 'other.txt'), 'unrelated')
  const file = await read({ path: 'change.txt' }, signal)
  const other = await read({ path: 'other.txt' }, signal)
  const f = fixture('Fix the issue and pass checkId=invoice', { source: { workspace } })
  f.record('create_workspace_file', { path: file.path, content: file.content },
    { path: file.path, version: file.version, totalBytes: file.totalBytes })
  f.record('run_workspace_check', { checkId: 'invoice' }, {
    kind: 'workspace-check-receipt', checkId: 'invoice', status: 'passed', exitCode: 0, closeObserved: true,
    truncated: false, checkedFiles: [{ path: other.path, version: other.version }],
  })
  expect((await f.complete()).errorCode).toBe(pending)
})

it('retains the original failure anchor when a matching check is run again successfully', async () => {
  const f = fixture('verify_types', { source })
  const args = { revision }
  const receipt = { revision, status: 'completed', checkedFiles: 2, ok: true, verdict: 'passed' }
  f.record('verify_types', args, { ...receipt, ok: false, verdict: 'failed' }, { errorCode: 'TYPECHECK_DIAGNOSTICS' })
  const failure = f.log.history().entryAt(4).anchor
  f.record('verify_types', args, receipt)
  expect((await f.complete()).errorCode).toBeUndefined()
  expect(JSON.parse(f.goal().completion.evidence[0])).toMatchObject({ failure: { anchor: failure }, revision })
})

it.each(['matched', 'stale', 'missing', 'cross-session', 'cross-input', 'pending', 'failed'])(
  'looks up the original background job and rejects an acknowledgement alone (%s)', async scenario => {
    const job = { id: 'job-1', sessionId, inputId: 'round', start: 2, kind: 'verify_types', project: 'tsconfig.json',
      revision, status: 'passed', result: { revision, status: 'completed', checkedFiles: 1, ok: true, verdict: 'passed' } }
    let lookups = 0
    const f = fixture('start_typecheck', { source: { ...source, jobs: {
      async forGoal(id, birth, inputs) {
        lookups++
        expect(id).toBe(sessionId)
        expect(birth).toBe(f.log.records()[0].digest)
        expect(inputs.has('round')).toBe(true)
        return scenario === 'missing' ? [] : [job]
      },
    } } })
    Object.assign(job, f.record('start_typecheck', { revision }, { id: job.id, status: 'accepted' }))
    if (scenario === 'stale') job.result.revision = 'd'.repeat(40)
    if (scenario === 'cross-session') job.sessionId = 'other'
    if (scenario === 'cross-input') job.inputId = 'other'
    if (scenario === 'pending' || scenario === 'failed') job.status = scenario
    expect((await f.complete()).errorCode).toBe(scenario === 'matched' ? undefined : pending)
    expect(lookups).toBe(1)
  },
)

it.each(['reversed', 'missing page', 'unsettled', 'failed', 'wrong file', 'different source', 'unconfirmed', 'different args',
  'tampered', 'changed on disk', 'wrong run'])('uses only confirmed native pages during a PTC completion (%s)', async scenario => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'neo-live-pages-'))
  onTestFinished(() => rm(workspace, { recursive: true, force: true }))
  const filename = 'report.md'
  await writeFile(path.join(workspace, filename), 'first part\nsecond part\n')
  const read = await workspaceFileReader(workspace)
  const first = await read({ path: filename, maxBytes: 11 }, signal)
  const last = await read({ path: filename, version: first.version, offset: first.nextOffset }, signal)
  const args = {
    c1: { path: filename, maxBytes: 11 },
    ca: { path: filename, version: first.version, offset: first.nextOffset },
  }
  if (scenario === 'different source') args.ca.sourceId = 'elsewhere'
  const receipt = (callId, page) => ({
    tool: 'read_file', callId, effect: 'read', status: 'settled', outcome: 'success', change: 'none',
    argsDigest: recoveryArgsDigest(args[callId]), fileKey: recoveryFileKey('read_file', args[callId]),
    ref: 'ptc-call.' + callId, content: JSON.stringify(page),
  })
  const tail = receipt('ca', last)
  if (scenario === 'unsettled') Object.assign(tail, { status: 'unknown', outcome: 'unknown' })
  if (scenario === 'failed') Object.assign(tail, { outcome: 'failed' })
  if (scenario === 'unconfirmed') delete tail.ref
  if (scenario === 'wrong file') tail.fileKey = recoveryFileKey('read_file', { path: 'other.md' })
  if (scenario === 'different args') tail.argsDigest = recoveryArgsDigest(args.c1)
  if (scenario === 'tampered') tail.content = JSON.stringify({ ...last, content: last.content.replace('second', 'broken') })
  if (scenario === 'changed on disk') await writeFile(path.join(workspace, filename), 'new')
  const calls = [tail, receipt('c1', first), { tool: 'update_goal', callId: 'cb', effect: 'write' }]
  if (scenario === 'missing page') calls.shift()
  const f = fixture('Read the complete report.md.', { source: {
    workspace, readProgram: async () => ({ status: 'partial', runId: 'r', calls }),
    programReads: new Map([['ptc:r:cb', id => args[id]]]),
  } })
  const outer = f.request('run_code', { code: 'await tools.update_goal(args)' })
  const context = { ...outer, nestedCall: true, outerCallId: outer.callId,
    callId: scenario === 'wrong run' ? 'ptc:other:cb' : 'ptc:r:cb' }
  const result = await f.complete({ context })
  expect(result.errorCode, result.content).toBe(scenario === 'reversed' ? undefined : pending)
  if (scenario === 'changed on disk') {
    expect(result.content).toContain('lead read requestAnchor=' + f.log.history().entryAt(outer.request).anchor)
    expect(result.content).toContain('callIndex=0 partialIndex=2')
    expect(result.content).not.toMatch(/ptc-call|innerCallId|first part|second part/)
  }
  if (scenario === 'reversed') {
    const [proof] = f.goal().completion.evidence
    expect(JSON.parse(proof)).toMatchObject({ kind: 'file', version: first.version,
      read: { anchor: f.log.history().entryAt(outer.request).anchor, callIndex: 0, innerCallId: 'ca' } })
    expect(proof).not.toContain('second part')
  }
})

it.each(['read', 'write', 'execute', 'unknown'])('checks same-program effects before a nested completion (%s)', async effect => {
  const f = fixture('Review the findings.', { source: { async readProgram(log, key) {
    expect(key.callId).toBe('c-2')
    expect(log.sessionId).toBe(sessionId)
    return { status: effect === 'unknown' ? 'unknown' : 'partial', runId: 'r',
      calls: [{ tool: 'previous', callId: 'c1', effect }, { tool: 'update_goal', callId: 'c2', effect: 'write' }] }
  } } })
  const outer = f.request('run_code', { code: 'await tools.update_goal(args)' })
  const context = { ...outer, nestedCall: true, outerCallId: outer.callId, callId: 'ptc:r:c2' }
  expect((await f.complete({ context })).errorCode).toBe(effect === 'read' ? undefined : pending)
})

it.each([
  ['todo_write', true], ['update_todos', true], ['with read', true],
  ['failed', false], ['denied', false], ['unknown', false], ['missing attestation', false],
  ['replacement', false], ['wrong effect', false], ['other mutation', false], ['prior update', false],
  ['file write', false], ['command', false], ['subagent', false], ['pending child', false],
  ['missing delivery', false], ['missing check', false], ['wrong call id', false],
])('checks the original operation before accepting a goal after local progress (%s)', async (scenario, accepted) => {
  const prior = { tool: 'todo_write', effect: 'write', callId: 'c1', status: 'settled', outcome: 'success', change: 'unknown' }
  if (scenario === 'update_todos') prior.tool = 'update_todos'
  if (scenario === 'unknown') Object.assign(prior, { status: 'unknown', outcome: 'unknown' })
  if (scenario === 'failed') Object.assign(prior, { outcome: 'failed', errorCode: 'INVALID_TODO_REQUEST' })
  if (scenario === 'denied') Object.assign(prior, { status: 'not-started', outcome: 'denied', change: 'none' })
  if (scenario === 'wrong effect') prior.effect = 'read'
  if (scenario === 'other mutation') prior.tool = 'team_task_update'
  if (scenario === 'prior update') prior.tool = 'update_goal'
  const calls = [prior]
  if (scenario === 'with read') calls.push({ tool: 'get_goal', effect: 'read', callId: 'get' })
  if (scenario === 'file write') calls.push({ tool: 'edit_workspace_file', effect: 'write', callId: 'edit' })
  if (scenario === 'command') calls.push({ tool: 'run_command', effect: 'execute', callId: 'exec' })
  if (scenario === 'subagent') calls.push({ tool: 'subagent', effect: 'execute', callId: 'spawn' })
  calls.push({ tool: 'update_goal', effect: 'write', callId: 'finish' })
  const objective = scenario === 'missing delivery' ? 'Create report.md.'
    : scenario === 'missing check' ? 'Run node --test labels.test.mjs.' : 'Review the findings.'
  const f = fixture(objective, { source: {
    isSessionLocalWrite: scenario === 'missing attestation' ? undefined : name => name === prior.tool && scenario !== 'replacement',
    readProgram: async () => ({ status: 'partial', runId: 'r', calls }),
  } })
  if (scenario === 'pending child') f.delegate('pending', 'still-working')
  const outer = f.request('run_code', { code: 'await tools.todo_write(args); return await tools.update_goal(goal)' })
  const context = { ...outer, nestedCall: true, outerCallId: outer.callId,
    callId: scenario === 'wrong call id' ? 'ptc:other:finish' : 'ptc:r:finish' }
  const result = await f.complete({ context })
  expect(result.errorCode, result.content).toBe(accepted ? undefined : pending)
  if (accepted) expect(f.goal().completion.evidence).toEqual([])
})

it.each(['delivered', 'rejected'])('orders a %s live read after the preceding committed program in one model batch', async kind => {
  const base = await mkdtemp(path.join(tmpdir(), 'neo-goal-batch-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const workspace = path.join(base, 'work')
  await mkdir(workspace)
  const ws = await localWorkspace(workspace, {
    home: path.join(base, 'home'), ptc: { mode: 'registry', execution: { timeoutMs: 10000 }, maxTimeoutMs: 10000,
      limits: { maxStructuredStringLength: kind === 'delivered' ? 4096 : 2048 } },
  })
  onTestFinished(() => ws.close())
  const location = ws.location(sessionId, { workspaceEdits: true })
  await withResource(await location.writer(false), async log => {
    const birth = log.records()[0].digest
    const store = await ws.goalV3(sessionId, birth)
    const objective = 'Create labels.mjs and read it back.'
    await store.apply({ actor: 'user', type: 'create', commandId: 'A', expected: null, objective })
    const calls = [
      'const path="labels.mjs"; const {version}=await tools.create_workspace_file({path,content:"x".repeat(1500)+"!"});' +
        'return await tools.edit_workspace_file({path,version,oldText:"!",newText:"y".repeat(1500)})',
      'try { await tools.read_file({path:"labels.mjs"}) } catch {} return await tools.update_goal({goal_id:"A",revision:1,action:"complete"})',
    ].map((code, i) => ({ id: 'run-' + i, name: 'run_code', argumentsJson: JSON.stringify({ code }) }))
    let requests = 0
    const model = {
      binding: { version: 1, model: 'fixture', profile: null, fingerprint: 'f'.repeat(64) },
      async generate(_request, emit) {
        if (++requests === 1) return { type: 'tools', calls }
        emit('Done')
        return { type: 'end' }
      },
    }
    await withResource(await location.execute(log, model, {
      goalV3Coordinator: { sessionId, birth, activation: () => 'disarmed', canArm: () => true, arm: async () => true, wake: async () => {} },
      operatorTools: () => ws.workspaceChatTools(), requestApproval: async () => 'allow',
    }), async actor => {
      await actor.session.submit('work', objective, { origin: human, approval: 'ask-all', allowLiveTools: true })
      expect((await actor.session.settled('work')).status).toBe('completed')
    })
    const history = openTextEventHistory(log)
    const results = history.page().events.filter(({ fact }) => fact.type === 'tool/result')
    expect(requests).toBe(2)
    expect(results.map(e => e.fact.callId)).toEqual(['run-0', 'run-1'])
    expect(results[0].fact.request).toBe(results[1].fact.request)
    expect(JSON.parse(results[0].fact.content).calls.map(c => c.outcome.kind)).toEqual(['success', 'success'])
    const last = JSON.parse(results[1].fact.content)
    const goal = await store.read()
    if (kind === 'rejected') {
      expect(last.calls[0].outcome).toMatchObject({ kind: 'error', error: { code: 'invalid-result' } })
      expect(results[1].fact.content).toContain(pending)
      expect(goal.status).toBe('active')
      return
    }
    expect(last.calls.map(c => c.outcome.kind), results[1].fact.content).toEqual(['success', 'success'])
    expect(goal.status).toBe('complete')
    expect(JSON.parse(goal.completion.evidence[0])).toMatchObject({ kind: 'file',
      read: { anchor: history.entryAt(results[1].fact.request).anchor, callIndex: 1, innerCallId: last.calls[0].callId } })
  })
}, 30000)

it.each(['builtin', 'replacement'])('uses a single PTC completion after %s todo_write with earlier committed delivery checks', async kind => {
  const base = await mkdtemp(path.join(tmpdir(), 'neo-goal-progress-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const workspace = path.join(base, 'work')
  await mkdir(workspace)
  const ws = await localWorkspace(workspace, {
    home: path.join(base, 'home'),
    ptc: { mode: 'registry', execution: { timeoutMs: 10000 }, maxTimeoutMs: 10000 },
    ...(kind === 'replacement' && { toolPackages: [{
      id: 'replacement', supersedes: ['todos'], tools: [todoWriteTool(() => ({}), sessionId)],
      mount: () => ({ execute: async () => ({ content: 'Updated todo list.' }) }),
    }] }),
  })
  onTestFinished(() => ws.close())
  const location = ws.location(sessionId, { workspaceEdits: true })
  await withResource(await location.writer(false), async log => {
    const birth = log.records()[0].digest
    const store = await ws.goalV3(sessionId, birth)
    const objective = 'Create labels.mjs and read it back. Run node --test labels.test.mjs.'
    await store.apply({ actor: 'user', type: 'create', commandId: 'A', expected: null, objective })
    const scripts = [
      'await tools.create_workspace_file({path:"labels.mjs",content:"export {}"}); return await tools.read_file({path:"labels.mjs"})',
      'return await tools.run_command({command:"node --test labels.test.mjs"})',
      'await tools.todo_write({todos:[{content:"Verify changes",status:"completed"}]});' +
        'return await tools.update_goal({goal_id:"A",revision:1,action:"complete"})',
    ]
    const model = {
      binding: { version: 1, model: 'fixture', profile: null, fingerprint: 'f'.repeat(64) },
      async generate(_request, emit) {
        const code = scripts.shift()
        if (code) return { type: 'tools', calls: [{ id: 'run', name: 'run_code', argumentsJson: JSON.stringify({ code }) }] }
        emit('Done')
        return { type: 'end' }
      },
    }
    const command = {
      definition: { name: 'run_command', description: 'Return a test fixture receipt.', inputSchema: {
        type: 'object', properties: { command: { type: 'string' } }, required: ['command'], additionalProperties: false,
      } },
      effect: 'execute', confirmEachCall: true, requiresLiveAdmission: true,
      execute: async () => ({ content: JSON.stringify(nodeSuccess) }),
    }
    await withResource(await location.execute(log, model, {
      goalV3Coordinator: { sessionId, birth, activation: () => 'disarmed', canArm: () => true, arm: async () => true, wake: async () => {} },
      operatorTools: () => [...ws.workspaceChatTools(), command],
      requestApproval: async () => 'allow',
    }), async actor => {
      await actor.session.submit('work', objective, { origin: human, approval: 'ask-all', allowLiveTools: true })
      expect((await actor.session.settled('work')).status).toBe('completed')
    })
    const runs = openTextEventHistory(log).page().events.filter(({ fact }) => fact.type === 'tool/result')
    expect(runs).toHaveLength(3)
    const last = JSON.parse(runs[2].fact.content)
    expect(last.calls.map(c => c.tool)).toEqual(['todo_write', 'update_goal'])
    expect(last.calls[0].outcome.kind).toBe('success')
    const { inputId, start, request, callId } = runs[2].fact
    const saved = await ws.ptcRuns(sessionId, birth).recover(log, { inputId, start, request, callId })
    expect(saved.calls[0].sessionLocalWrite).toBe(kind === 'builtin' ? true : undefined)
    expect(last.calls[0]).not.toHaveProperty('sessionLocalWrite')
    const goal = await store.read()
    if (kind === 'builtin') {
      expect(last.calls[1].outcome.kind, runs[2].fact.content).toBe('success')
      expect(goal.status).toBe('complete')
      expect(goal.completion.evidence.map(s => JSON.parse(s).kind)).toEqual(['check', 'file'])
    } else {
      expect(runs[2].fact.content).toContain(pending)
      expect(goal.status).toBe('active')
    }
  })
}, 30000)

it.each([
  ['partial', 'todo_write', undefined, true],
  ['partial', 'todo_write', false, true],
  ['partial', 'todo_write', 'true', true],
  ['partial', 'todo_write', true, false],
  ['partial', 'update_todos', true, false],
  ['recorded', 'update_todos', undefined, true],
  ['recorded', 'update_todos', true, false],
])('checks the original %s %s receipt after reopening (saved %s, mounted now %s)', async (status, tool, saved, current) => {
  const queries = []
  const f = fixture('Review the findings.', { source: {
    isSessionLocalWrite(name) { queries.push(name); return current },
    readProgram: async () => ({ status, runId: 'r', calls: [{
      tool, effect: 'write', status: 'settled', outcome: 'success', change: 'unknown',
      ...(saved !== undefined && { sessionLocalWrite: saved }),
    }] }),
  } })
  f.interrupted('run_code', { code: 'await tools.' + tool + '(args)' }, { decision: 'allow' })
  f.continueAfter(...resume)
  const result = await f.complete()
  expect(result.errorCode).toBe(saved === true ? undefined : pending)
  expect(queries).toEqual([])
})

it.each([
  ['unknown command', false], ['missing journal', false], ['unreadable', false],
  ['read only', true], ['not started', true], ['outer denied', true],
  ['settled progress', true], ['replacement progress', false], ['progress and unknown', false],
  ['later same command', true], ['later other command', false],
])('checks an interrupted program before reusing an earlier successful test (%s)', async (scenario, accepted) => {
  const args = { command: 'npm test' }
  const success = { status: 'completed', exitCode: 0, stdoutTruncated: false, stderrTruncated: false }
  const command = { tool: 'run_command', effect: 'execute', status: 'unknown', change: 'unknown', outcome: 'unknown' }
  const lookups = []
  const f = fixture('Run npm test.', { source: { async readProgram(log, key) {
    lookups.push([log.sessionId, key])
    if (scenario === 'missing journal') return { status: 'unknown', runId: null, calls: [] }
    if (scenario === 'unreadable') throw Error('private details')
    const progress = { tool: 'todo_write', effect: 'write', status: 'settled', outcome: 'success', change: 'unknown',
      ...(scenario !== 'replacement progress' && { sessionLocalWrite: true }) }
    if (scenario === 'progress and unknown') return { status: 'partial', runId: 'r', calls: [progress, command] }
    const call = scenario.endsWith(' progress') ? progress
      : scenario === 'read only' ? { tool: 'read_file', effect: 'read' }
      : scenario === 'not started' ? { ...command, status: 'not-started', outcome: 'denied', change: 'none' }
      : scenario.startsWith('later') ? { ...command, operationKey: recoveryOperationKey('run_command', args) }
      : command
    return { status: 'partial', runId: 'r', calls: [call] }
  } } })
  f.record('run_command', args, success)
  f.continueAfter()
  const key = f.interrupted('run_code', { code: 'await tools.run_command({command:"npm test"})' },
    { decision: scenario === 'outer denied' ? 'deny' : 'allow' })
  f.continueAfter()
  if (scenario.startsWith('later'))
    f.record('run_command', scenario === 'later same command' ? args : { command: 'pnpm test' }, success)
  const result = await f.complete()
  expect(result.errorCode).toBe(accepted ? undefined : pending)
  expect(lookups).toEqual(scenario === 'outer denied' ? [] : [[sessionId, key]])
  expect(result.content).not.toContain('private details')
})

it.each(['previous', 'different', 'later'])('uses only a later verified delivery after an interrupted program write (%s)', async when => {
  const args = { path: 'report.md', content: 'ok' }
  const page = { path: args.path, content: args.content, totalBytes: 2, offset: 0, version: 'b'.repeat(64) }
  const f = fixture('Create report.md and read it back.', { source: {
    proposal: { ...source.proposal, readFilePage: async () => page },
    readProgram: async () => ({ status: 'partial', runId: 'r', calls: [{
      tool: 'edit_workspace_file', effect: 'write', change: 'unknown', status: 'unknown', outcome: 'unknown',
      fileKey: recoveryFileKey('edit_workspace_file', { path: when === 'different' ? 'other.md' : args.path }),
    }] }),
  } })
  const deliver = () => {
    f.record('create_workspace_file', args, { path: args.path, totalBytes: 2, version: page.version })
    f.record('read_file', { path: args.path }, page)
  }
  if (when === 'previous') {
    deliver()
    f.continueAfter()
  }
  f.interrupted('run_code', { code: 'await tools.edit_workspace_file(args)' }, { decision: 'allow' })
  f.continueAfter()
  if (when !== 'previous') deliver()
  expect((await f.complete()).errorCode).toBe(when === 'later' ? undefined : pending)
})

it('ignores a guest inspection claiming success over a failed host check', async () => {
  const f = fixture('checkId=invoice', { source })
  const code = 'inspect({status:"passed"})'
  f.record('run_code', { code }, {
    type: 'ptc/run', version: 1, runId: 'r', scriptBytes: Buffer.byteLength(code),
    scriptDigest: 'sha256:' + createHash('sha256').update(code).digest('hex'),
    value: snapshot(), calls: [{
      callId: 'c1', tool: 'run_confined_snapshot_check', args: { checkId: 'invoice' },
      effect: 'execute', status: 'settled', dispatched: true, handlerInvoked: true, started: true, ignoredSettlement: false,
      outcome: { kind: 'success', value: snapshot({ verdict: 'failed', exitCode: 1 }) },
    }],
  })
  const result = await f.complete()
  expect(result.errorCode).toBe(pending)
  expect(result.content).toContain('failed')
})

it('pins only observed files, detects a change during the check and refuses obsolete workspace results', async () => {
  const workspace = await mkdtemp(path.join(tmpdir(), 'neo-goal-proof-'))
  onTestFinished(() => rm(workspace, { recursive: true, force: true }))
  const file = 'invoice.txt'
  await writeFile(path.join(workspace, file), 'previous')
  const read = await workspaceFileReader(workspace)
  const original = await read({ path: file }, signal)
  const f = fixture('checkId=invoice', { source: { workspace } })
  f.record('read_file', { path: file }, original)
  const anchor = lastAnchor(f)
  const confirm = await checkedWorkspaceFiles(f.log.history(), { inputId: 'round', start: 2, request: 5, signal }, workspace)
  const checkedFiles = await confirm()
  await writeFile(path.join(workspace, file), 'changed after check')
  await expect(confirm()).rejects.toBeDefined()
  f.record('run_workspace_check', { checkId: 'invoice' }, {
    kind: 'workspace-check-receipt', checkId: 'invoice', status: 'passed', exitCode: 0,
    closeObserved: true, truncated: false, checkedFiles,
  })
  const result = await f.complete()
  expect(result.errorCode).toBe(pending)
  expect(result.content).toContain('An unnamed file changed since the recorded version')
  expect(result.content).toContain('lead read anchor=' + anchor)
  expect(result.content).not.toContain(file)
})

const timelineNames = ['timeline.mjs', 'timeline.test.mjs']
const pairedRead = '核對同一 Goal、不同回合、timeline.mjs 和 timeline.test.mjs 版本未變'

async function filePair(objective, names = timelineNames, options = {}) {
  const workspace = await mkdtemp(path.join(tmpdir(), 'neo-goal-files-'))
  onTestFinished(() => rm(workspace, { recursive: true, force: true }))
  const read = await workspaceFileReader(workspace)
  const f = fixture(objective, { ...options, source: { workspace } })
  for (const name of names) {
    const filename = path.join(workspace, name)
    if (path.dirname(filename) !== workspace) await mkdir(path.dirname(filename), { recursive: true })
    await writeFile(filename, 'Private fixture contents ' + name)
  }
  return {
    ...f, workspace,
    async recordRead(index, options = {}) {
      const args = { path: names[index], ...options }
      const page = await read(args, signal)
      f.record('read_file', args, page)
      return page
    },
  }
}

it.each(['nested', 'with readback only', 'root', 'unindexed', 'wrong project', 'duplicate', 'explicit root', 'different file'])(
  'scopes only an explicit, unique Project update to a nested file (%s)', async mode => {
    const pathName = 'Project/README.en.md'
    const msg = mode === 'wrong project' ? 'For Beta, update README.en.md.'
      : mode === 'explicit root' ? 'For Project, update ./README.en.md.' : 'For Project, update README.en.md.'
    const f = await filePair(msg, [pathName])
    await mkdir(path.join(f.workspace, 'Project/.git'))
    if (mode === 'duplicate') f.steer(msg, { kind: 'human' }, 'applied')
    if (mode === 'root') await writeFile(path.join(f.workspace, 'README.en.md'), 'root')
    f.record('find_files', { query: 'README.en.md' }, { source: 'workspace', nextCursor: null,
      nestedRepositories: [{ path: 'Project/', indexed: mode !== 'unindexed' }],
      items: [{ path: mode === 'different file' ? 'Project/other.md' : pathName, kind: 'file' }] })
    const old = await f.recordRead(0)
    await writeFile(path.join(f.workspace, pathName), 'new')
    const page = await (await workspaceFileReader(f.workspace))({ path: pathName }, signal)
    if (mode !== 'with readback only') f.record('edit_workspace_file',
      { path: pathName, version: old.version, oldText: old.content, newText: 'new' },
      { path: pathName, version: page.version, totalBytes: page.totalBytes })
    await f.recordRead(0)
    expect((await f.complete()).errorCode).toBe(mode === 'nested' ? undefined : pending)
  },
)

it.each(['success', 'local', 'nested', 'chinese', 'stale', 'no baseline', 'missing readback', 'unchanged',
  'foreign source', 'truncated', 'background', 'exit', 'other edit', 'model hint', 'plain', 'ambiguous',
  'partial baseline', 'partial result', 'other turn', 'unknown', 'compound', 'two commands',
  'not a version', 'version prefix', 'reverse', 'pending shell', 'wrong arguments', 'full version', 'paged'])(
  'checks an explicit script result without treating an exit as a write (%s)', async mode => {
    const name = mode === 'nested' ? 'Project/README.en.md' : 'README.en.md'
    const [from, to] = mode === 'not a version' ? ['false', 'true'] : mode === 'reverse' ? ['rc.9', 'rc.8']
      : mode === 'full version' ? ['0.2.2-neo-rc.9', '0.2.2-neo-rc.10'] : ['rc.9', 'rc.10']
    const exact = 'Update ' + name + ' via script: ' + from + ' -> ' + to
    const prompt = mode === 'plain' ? 'Update ' + name : mode === 'chinese' ? '更新 ' + name + ' 以腳本替換：rc.9 -> rc.10' : exact
    const f = await filePair(prompt, [name], mode === 'model hint' ? { currentOrigin: { kind: 'human' }, inputText: 'Update README.en.md.' } : {})
    if (mode === 'ambiguous') f.steer('Update README.en.md via script: rc.9 -> rc.11', { kind: 'human' }, 'applied')
    if (mode === 'pending shell') {
      f.interrupted('run_local_command', { command: 'node old.js' }, { decision: 'allow' })
      f.continueAfter()
    }
    const input = 'first ' + from + '\nsecond ' + from + (mode === 'version prefix' ? '0' : '') + '\n'
    const readAll = async () => {
      let part = await f.recordRead(0, { maxBytes: 9 })
      while (part.nextOffset != null) part = await f.recordRead(0, { offset: part.nextOffset, version: part.version, maxBytes: 9 })
    }
    const fn = path.join(f.workspace, name)
    await writeFile(fn, input)
    if (mode === 'paged') await readAll()
    else if (mode === 'foreign source') {
      const read = await workspaceFileReader(f.workspace)
      f.record('read_file', { path: name, sourceId: 'foreign' }, await read({ path: name }, signal))
    } else if (mode !== 'no baseline') await f.recordRead(0, mode === 'partial baseline' ? { maxBytes: 5 } : {})
    if (mode === 'other turn') f.continueAfter()
    const command = mode === 'wrong arguments' ? 'node noop.js' : 'node scripts/bump.mjs ' + from + ' ' + to + ' --write'
    const receipt = mode === 'local' ? { exitCode: 0, truncated: false } : { ...nodeSuccess }
    if (mode === 'truncated') receipt.stdoutTruncated = true
    if (mode === 'background') receipt.jobId = 'pending'
    if (mode === 'exit') receipt.exitCode = 1
    if (mode === 'two commands') f.record('run_command', { command }, nodeSuccess)
    f.record(mode === 'local' ? 'run_local_command' : 'run_command',
      { command: mode === 'compound' ? command + '; echo ok' : command }, receipt,
      mode === 'unknown' ? { errorCode: 'COMMAND_TIMEOUT', outcomeUnknown: true } : {})
    const output = input.replaceAll(from, to)
    if (mode !== 'unchanged') await writeFile(fn, output + (mode === 'other edit' ? 'extra' : ''))
    if (mode === 'paged') await readAll()
    else if (mode !== 'missing readback') await f.recordRead(0, mode === 'partial result' ? { maxBytes: 5 } : {})
    if (mode === 'stale') await writeFile(fn, 'changed later')
    const result = await f.complete()
    if (['success', 'local', 'nested', 'chinese', 'full version', 'paged'].includes(mode)) {
      expect(result.errorCode, result.content).toBeUndefined()
      const evidence = JSON.parse(f.goal().completion.evidence[0])
      expect(evidence).toMatchObject({ kind: 'script-result', sha256: createHash('sha256').update(output).digest('hex') })
      expect(evidence.baseline).toBeDefined()
      expect(evidence.read).toBeDefined()
      expect(JSON.stringify(evidence)).not.toContain(command)
    } else expect(result.errorCode).toBe(pending)
  },
)


it.each(['other source', 'foreign return'])('rejects %s as a project guide or readback', async mode => {
  const name = 'Project/AGENTS.md'
  const f = await filePair('For Project, read AGENTS.md.', [name])
  await mkdir(path.join(f.workspace, 'Project/.git'))
  f.record('find_files', { query: 'AGENTS.md' }, { source: 'workspace', nextCursor: null,
    nestedRepositories: [{ path: 'Project/', indexed: true }], items: [{ path: name, kind: 'file' }] })
  const page = await (await workspaceFileReader(f.workspace))({ path: name }, signal)
  f.record('read_file', { path: name, ...(mode === 'other source' && { sourceId: 'other' }) },
    { ...page, ...(mode === 'foreign return' && { sourceId: 'other' }) })
  expect((await f.complete()).errorCode).toBe(pending)
})

it.each(['-hotfix.1', '+build.8', '.1', '0', '_beta', 'B', '-windows-arm64.zip', '-windows-x64-portable.zip.old', '.md.dev', 'prefix-', 'prefix+'])(
  'does not replace a prefix or suffix of another release: %s', async suffix => {
    const name = 'notes.md'
    const from = '0.2.2-neo-rc.9', to = '0.2.2-neo-rc.10'
    const f = await filePair('Update ' + name + ' via script: ' + from + ' -> ' + to, [name])
    const file = path.join(f.workspace, name)
    const content = from + ' and ' + (suffix.startsWith('prefix') ? suffix + from : from + suffix)
    await writeFile(file, content)
    await f.recordRead(0)
    f.record('run_command', { command: 'node scripts/bump.mjs ' + from + ' ' + to + ' --write' }, nodeSuccess)
    await writeFile(file, content.replaceAll(from, to))
    await f.recordRead(0)
    expect((await f.complete()).errorCode).toBe(pending)
  },
)

const invoiceFiles = ['invoices.mjs', 'invoices.test.mjs']
it.each([
  ['先閱讀再修改 invoices.mjs。', 'invoices.mjs'],
  ['阅读后修复 invoices.mjs。', 'invoices.mjs'],
  ['閱讀 invoices.mjs 後修改 invoices.test.mjs。', 'invoices.test.mjs'],
  ['读取 invoices.mjs 之后再修复 invoices.test.mjs。', 'invoices.test.mjs'],
  ['讀取 invoices.mjs 後再修改 invoices.mjs。', 'invoices.mjs'],
  ['請閱讀及修改 invoices.mjs。', 'invoices.mjs'],
  ['閱讀 "invoices.mjs" 後請修改 "invoices.test.mjs"。', 'invoices.test.mjs'],
  ['先閱讀再逐項修改 invoices.mjs。', 'invoices.mjs'],
  ['阅读后务必修复 invoices.mjs。', 'invoices.mjs'],
  ['請閱讀、修改 invoices.mjs。', 'invoices.mjs'],
  ['參考「閱讀.md」修改 invoices.mjs。', 'invoices.mjs'],
  ['依照 `閱讀.md` 修正 invoices.mjs。', 'invoices.mjs'],
  ['參考 `read.md` 修改 invoices.mjs。', 'invoices.mjs'],
])('keeps the required write after a read in the same clause (%s)', async (objective, target) => {
  const f = await filePair(objective, invoiceFiles)
  await f.recordRead(0)
  await f.recordRead(1)
  const result = await f.complete()
  expect(result.errorCode).toBe(pending)
  expect(result.content).toContain(target)
  expect(result.content).toContain('write receipt')
  expect(f.goal().status).toBe('active')
})

it.each([
  ['閱讀 `稍後修改 notes.md`。', '稍後修改 notes.md'],
  ['閱讀「稍後修改.md」。', '稍後修改.md'],
  ['閱讀 invoices.mjs 後不要修改 invoices.test.mjs。', 'invoices.mjs'],
  ['閱讀 invoices.mjs 後說明如何修復 invoices.test.mjs。', 'invoices.mjs'],
  ['閱讀 invoices.mjs 後不要再修改 invoices.test.mjs。', 'invoices.mjs'],
  ['閱讀 invoices.mjs 後說明如何再修改 invoices.test.mjs。', 'invoices.mjs'],
  ['請閱讀「閱讀並修改 invoices.txt」。', '閱讀並修改 invoices.txt'],
  ['Read "notes and edits.md".', 'notes and edits.md'],
])('preserves a read-only request with quoted or incidental actions (%s)', async (objective, name) => {
  const f = await filePair(objective, [name])
  await f.recordRead(0)
  const result = await f.complete()
  expect(result.errorCode, result.content).toBeUndefined()
  expect(f.goal().completion.evidence).toHaveLength(1)
})

const invoiceRequests = {
  '繁體': '第一個回合只閱讀 invoices.mjs，回覆第一份簡短的規則摘要就結束該回合。然後由你自行接續下一個回合，讀取 invoices.test.mjs，引用剛才整理的規則逐項核對並交付遺漏案例清單。',
  '简体': '第一个回合只阅读 invoices.mjs，回复第一份简短的规则摘要就结束该回合。然后由你自行接续下一个回合，读取 invoices.test.mjs，引用刚才整理的规则逐项核对并交付遗漏案例清单。',
}

it.each(Object.keys(invoiceRequests).flatMap(script =>
  ['direct', 'ptc'].flatMap(mode => ['both', 'missing first', 'changed first', 'missing second']
    .map(scenario => [script, mode, scenario]))))(
  'checks both invoice reads across turns (%s, %s, %s)', async (script, mode, scenario) => {
    const objective = invoiceRequests[script]
    const f = await filePair(objective, invoiceFiles, { currentOrigin: human })
    const read = await workspaceFileReader(f.workspace)
    function record(tool, args, value) {
      if (mode === 'direct') return f.record(tool, args, value)
      const code = 'return await tools.' + tool + '(' + JSON.stringify(args) + ')'
      f.record('run_code', { code }, {
        type: 'ptc/run', version: 1, registry: true, status: 'completed', partial: false,
        runId: 'r-' + f.log.records().length, scriptBytes: Buffer.byteLength(code),
        scriptDigest: 'sha256:' + createHash('sha256').update(code).digest('hex'),
        calls: [{
          callId: 'c1', tool, args, effect: tool === 'read_file' ? 'read' : 'write', status: 'settled',
          dispatched: true, handlerInvoked: true, started: true, ignoredSettlement: false,
          outcome: { kind: 'success', value },
        }],
      })
    }
    record('create_goal', { objective }, { goal: { id: 'A', revision: 1 } })
    const first = await read({ path: invoiceFiles[0] }, signal)
    if (scenario !== 'missing first') record('read_file', { path: first.path }, first)
    f.continueAfter()
    if (scenario === 'changed first') await writeFile(path.join(f.workspace, first.path), 'changed after reading')
    const second = await read({ path: invoiceFiles[1] }, signal)
    if (scenario !== 'missing second') record('read_file', { path: second.path }, second)
    const result = await f.complete()
    if (scenario !== 'both') {
      expect(result.errorCode).toBe(pending)
      expect(result.content).toContain(scenario === 'missing second' ? second.path : first.path)
      expect(f.goal().status).toBe('active')
      return
    }
    expect(result.errorCode, result.content).toBeUndefined()
    const proof = f.goal().completion.evidence.map(s => JSON.parse(s))
    expect(proof.map(item => item.version)).toEqual([first.version, second.version])
    const history = f.log.history()
    expect(proof.map(item => history.entryAt(Number(item.read.anchor.split('.')[0])).record.fact.inputId))
      .toEqual(history.inputs.map(input => input.inputId))
  })

it.each([
  ['讀取 a.js，b.js', ['a.js', 'b.js']],
  ['讀取 a.js,b.js', ['a.js', 'b.js']],
  ['Read a.js, b.js and c.js', ['a.js', 'b.js', 'c.js']],
  ['Read a.js, b.js & c.js.', ['a.js', 'b.js', 'c.js']],
  ['Read a.js, b.js, and c.js.', ['a.js', 'b.js', 'c.js']],
  ['Read a.js, example.js and read.js.', ['a.js', 'example.js', 'read.js']],
  ['讀取 a.js，b.js，不要讀取 c.js。', ['a.js', 'b.js']],
  ['閱讀 invoices.mjs，請勿閱讀 invoices.test.mjs。', ['invoices.mjs']],
  ['只讨论是否阅读 invoices.mjs，阅读 invoices.test.mjs。', ['invoices.test.mjs']],
  ['Read `a.js`, "b.js" and `c.js`.', ['a.js', 'b.js', 'c.js']],
  ['讀取檔案a.js', ['a.js']],
  ['讀取「檔案a.js」', ['檔案a.js']],
  ['讀取 產品更新記錄.md。', ['產品更新記錄.md']],
  ['讀取 修改記錄.md。', ['修改記錄.md']],
  ['讀取 更新.md。', ['更新.md']],
  ['讀取 資料/更新.json。', ['資料/更新.json']],
  ['閱讀 產品更新記錄.md 及 修改記錄.md。', ['產品更新記錄.md', '修改記錄.md']],
  ['閱讀 產品更新記錄.md，更新.md。', ['產品更新記錄.md', '更新.md']],
  ['閱讀invoices.mjs。', ['invoices.mjs']],
])('requires a current native read for each named file (%s)', async (objective, names) => {
  const missing = await filePair(objective, names)
  expect((await missing.complete()).errorCode).toBe(pending)
  for (let count = 1; count <= names.length; count++) {
    const f = await filePair(objective, names)
    for (let i = 0; i < count; i++) await f.recordRead(i)
    const result = await f.complete()
    if (count < names.length) {
      expect(result.errorCode).toBe(pending)
      expect(result.content).toContain(names[count])
    } else {
      expect(result.errorCode, result.content).toBeUndefined()
      expect(f.goal().completion.evidence).toHaveLength(count)
    }
  }
})

it.each([
  ['請讀取 JSON 物件的 invoice.total 欄位，回傳數字。資料為 {"invoice":{"total":3}}。', true],
  ['读取 JSON 对象的 invoice.total 字段。{"invoice":{"total":0}}', true],
  ['Read the value of invoice.total from this JSON: {"invoice":{"total":null}}.', true],
  ['Read the value of invoice.total from this JSON: {"invoice":{"other":3}}.', false],
  ['Read the value of invoice.constructor from this JSON: {"invoice":{}}.', false],
  ['Read invoice.total. JSON: {"invoice":{"total":3}}.', false],
  ['Read the value of invoice.total from this JSON file: input.json. Example: {"invoice":{"total":3}}.', false],
  ['請讀取 JSON 檔案 invoice.total。資料為 {"invoice":{"total":3}}。', false],
  ['Read the value of invoice.total from this JSON: {"invoice":{"total":3}}. Read invoice.total.', false],
  ['Create invoice.total. JSON: {"invoice":{"total":3}}.', false],
])('distinguishes an existing inline JSON field from a workspace file (%s)', async (objective, ok) => {
  const f = fixture(objective)
  expect((await f.complete()).errorCode).toBe(ok ? undefined : pending)
  if (ok) expect(f.goal().completion.evidence).toEqual([])
})

it.each([
  ['只讀取 prefix.md 前 32 個位元組，不要讀取其餘內容。', 32],
  ['只读取 prefix.md 的前 8 个字节。', 8],
  ['Read only the first 12 bytes of prefix.md.', 12],
])('verifies the requested byte prefix at the recorded version (%s)', async (objective, maxBytes) => {
  const f = await filePair(objective, ['prefix.md'])
  const page = await f.recordRead(0, { maxBytes })
  expect(page.nextOffset).toBe(maxBytes)
  const result = await f.complete()
  expect(result.errorCode, result.content).toBeUndefined()
  expect(JSON.parse(f.goal().completion.evidence[0])).toMatchObject({
    kind: 'file', version: page.version, readBytes: maxBytes, totalBytes: page.totalBytes,
    sha256: createHash('sha256').update(page.content).digest('hex'),
  })
})

it('can verify a complete short file within a prefix smaller than the minimum page', async () => {
  const f = await filePair('Read only the first 3 bytes of prefix.md.', ['prefix.md'])
  await writeFile(path.join(f.workspace, 'prefix.md'), 'abc')
  const page = await f.recordRead(0, { maxBytes: 4 })
  f.record('run_workspace_check', { checkId: 'prefix' }, {
    kind: 'workspace-check-receipt', checkId: 'prefix', status: 'passed', exitCode: 0,
    closeObserved: true, truncated: false, checkedFiles: [{ path: './prefix.md', version: page.version }],
  })
  expect((await f.complete()).errorCode).toBeUndefined()
})

it.each(['只讀取 prefix.md 前 4 個位元組，不要讀取其餘內容。', 'Read only the first 4 bytes of prefix.md.'])(
  'does not certify a full read as a restricted prefix (%s)', async objective => {
    const f = await filePair(objective, ['prefix.md'])
    await f.recordRead(0)
    const result = await f.complete()
    expect(result.errorCode).toBe('GOAL_TOOL_VERIFICATION_REQUIRED')
    expect(result.content).toContain('beyond the requested prefix')
  })

it('limits the verifier itself to the requested prefix', async () => {
  const name = 'prefix.md'
  const page = { path: name, version: revision, offset: 0, totalBytes: 80, content: '12345678', nextOffset: 8 }
  const queries = []
  const f = fixture('Read only the first 8 bytes of prefix.md.', { source: { proposal: {
    ...source.proposal, readFilePage: async args => { queries.push(args); return page },
  } } })
  f.record('read_file', { path: name, maxBytes: 8 }, page)
  const result = await f.complete()
  expect(result.errorCode, result.content).toBeUndefined()
  expect(queries).toEqual([{ path: name, revision, version: page.version, offset: 0, maxBytes: 8 }])
})

it.each([
  'Read only the first 4 bytes of prefix.md. Read the first 8 bytes of prefix.md.',
  'Read the first 8 bytes of prefix.md. Read only the first 4 bytes of prefix.md.',
  'Read only the first 4 bytes of prefix.md. Read only the first 8 bytes of prefix.md.',
])('rejects conflicting read bounds without asking for more bytes (%s)', async objective => {
  const f = await filePair(objective, ['prefix.md'])
  await f.recordRead(0, { maxBytes: 8 })
  const result = await f.complete()
  expect(result.errorCode).toBe(pending)
  expect(result.content).toContain('conflicting read requirements')
})

it('detects an over-read under a different spelling of the same path', async () => {
  const f = await filePair('Read only the first 4 bytes of prefix.md.', ['prefix.md'])
  await f.recordRead(0, { path: './prefix.md', maxBytes: 8 })
  await f.recordRead(0, { maxBytes: 4 })
  const result = await f.complete()
  expect(result.errorCode).toBe(pending)
  expect(result.content).toContain('beyond the requested prefix')
})

it('allows compatible read sizes within the explicit ceiling', async () => {
  const f = await filePair('Read only the first 8 bytes of prefix.md. Read the first 4 bytes of prefix.md.', ['prefix.md'])
  await f.recordRead(0, { maxBytes: 8 })
  const result = await f.complete()
  expect(result.errorCode, result.content).toBeUndefined()
  expect(JSON.parse(f.goal().completion.evidence[0])).toMatchObject({ readBytes: 8 })
})

it.each([1, 2, 3])('keeps workspace check pins within a %i-byte read ceiling', async limit => {
  const name = 'prefix.md'
  const f = await filePair('Read only the first ' + limit + ' bytes of prefix.md.', [name])
  const read = await workspaceFileReader(f.workspace)
  const page = await read({ path: name, maxBytes: 4 }, signal)
  f.record('read_file', { path: name, maxBytes: limit }, {
    ...page, content: page.content.slice(0, limit), nextOffset: limit,
  })
  f.record('run_workspace_check', { checkId: 'prefix' }, {
    kind: 'workspace-check-receipt', checkId: 'prefix', status: 'passed', exitCode: 0,
    closeObserved: true, truncated: false, checkedFiles: [{ path: name, version: page.version }],
  })
  const probe = vi.fn(read)
  const reader = vi.spyOn(workspaceTools, 'workspaceFileReader').mockResolvedValue(probe)
  onTestFinished(() => reader.mockRestore())
  expect((await f.complete()).errorCode).toBe(pending)
  expect(probe).not.toHaveBeenCalled()
})

it.each([4, 12])('honors an explicit read limit after creating the same file (%i bytes read)', async maxBytes => {
  const name = 'prefix.md'
  const content = '123456789abc'
  const file = { path: name, version: revision, totalBytes: 12 }
  const page = size => ({ ...file, offset: 0, content: content.slice(0, size), ...(size < 12 && { nextOffset: size }) })
  const queries = []
  const f = fixture('Create prefix.md. Read only the first 4 bytes of prefix.md.', { source: { proposal: {
    ...source.proposal, readFilePage: async args => { queries.push(args); return page(args.maxBytes) },
  } } })
  f.record('create_workspace_file', { path: name, content }, file)
  f.record('read_file', { path: name, maxBytes }, page(maxBytes))
  const result = await f.complete()
  if (maxBytes > 4) {
    expect(result.errorCode, result.content).toBe(pending)
    expect(result.content).toContain('beyond the requested prefix')
    expect(queries).toEqual([])
    return
  }
  expect(result.errorCode, result.content).toBeUndefined()
  expect(queries).toEqual([{ path: name, version: revision, revision, offset: 0, maxBytes: 4 }])
  expect(JSON.parse(f.goal().completion.evidence[0])).toMatchObject({
    kind: 'file', version: revision, readBytes: 4, totalBytes: 12, read: { anchor: expect.any(String) },
    sha256: createHash('sha256').update('1234').digest('hex'),
  })
})

it.each(['valid', 'missing', 'before write', 'wrong version', 'wrong prefix', 'wrong length', 'unrestricted'])(
  'keeps the versioned write and UTF-8 readback checks for a restricted delivery (%s)', async scenario => {
    const name = 'prefix.md'
    const content = '文!12345678'
    const objective = scenario === 'unrestricted'
      ? 'Create prefix.md. Read the first 4 bytes of prefix.md.'
      : '建立 prefix.md。只讀取 prefix.md 前 4 個位元組。'
    const f = await filePair(objective, [name])
    await writeFile(path.join(f.workspace, name), content)
    const args = { path: name, maxBytes: 4 }
    const page = await (await workspaceFileReader(f.workspace))(args, signal)
    expect(page).toMatchObject({ content: '文!', nextOffset: 4, totalBytes: 12 })
    if (scenario === 'before write') f.record('read_file', args, page)
    const created = scenario === 'wrong prefix' ? '文?12345678' : scenario === 'wrong length' ? content + 'x' : content
    f.record('create_workspace_file', { path: name, content: created },
      { path: name, version: page.version, totalBytes: page.totalBytes })
    if (scenario !== 'missing' && scenario !== 'before write')
      f.record('read_file', args, scenario === 'wrong version' ? { ...page, version: '0'.repeat(64) } : page)
    const result = await f.complete()
    expect(result.errorCode, result.content).toBe(scenario === 'valid' ? undefined : pending)
    if (scenario === 'valid') {
      expect(JSON.parse(f.goal().completion.evidence[0])).toMatchObject({
        version: page.version, readBytes: 4, totalBytes: 12, sha256: createHash('sha256').update('文!').digest('hex'),
      })
    } else if (scenario !== 'unrestricted') expect(result.content).not.toMatch(/read all pages|needs a complete read/i)
  })

it('can verify an exact prefix just beyond the maximum native read size', async () => {
  const f = await filePair('Read only the first 65537 bytes of prefix.md.', ['prefix.md'])
  await writeFile(path.join(f.workspace, 'prefix.md'), 'x'.repeat(65540))
  const page = await f.recordRead(0, { maxBytes: 65533 })
  await f.recordRead(0, { offset: page.nextOffset, version: page.version, maxBytes: 4 })
  const result = await f.complete()
  expect(result.errorCode, result.content).toBeUndefined()
  expect(JSON.parse(f.goal().completion.evidence[0])).toMatchObject({
    readBytes: 65537, totalBytes: 65540, sha256: createHash('sha256').update('x'.repeat(65537)).digest('hex'),
  })
})

it.each(['short', 'changed', 'empty receipt', 'later full', 'earlier full', 'write', 'stable'])(
  'never treats a prefix as a stronger or unverified result (%s)', async scenario => {
    const prefix = 'Read only the first 8 bytes of prefix.md.'
    const objective = {
      'later full': prefix + ' Read prefix.md.',
      'earlier full': 'Read prefix.md. ' + prefix,
      write: 'Create prefix.md. ' + prefix,
      stable: prefix + ' Read prefix.md across turns and confirm the version is unchanged.',
    }[scenario] ?? prefix
    const f = await filePair(objective, ['prefix.md'])
    if (scenario !== 'empty receipt') await f.recordRead(0, { maxBytes: scenario === 'short' ? 4 : 8 })
    if (scenario === 'changed') await writeFile(path.join(f.workspace, 'prefix.md'), 'Private fixture contents CHANGED')
    expect((await f.complete()).errorCode).toBe(pending)
  })

it.each(['out of order', 'overlap', 'gap', 'other version', 'wrong content', 'invalid EOF', 'before write'])(
  'checks coverage of parallel versioned file pages (%s)', async scenario => {
    const name = 'pages.md'
    const f = await filePair(scenario === 'before write' ? 'Create pages.md and read it back.' : 'Read pages.md.', [name])
    const read = await workspaceFileReader(f.workspace)
    const full = await read({ path: name }, signal)
    await f.recordRead(0, { maxBytes: 8 })
    if (scenario === 'before write') f.record('create_workspace_file', { path: name, content: full.content },
      { path: name, version: full.version, totalBytes: full.totalBytes })
    const args = { path: name, offset: scenario === 'gap' ? 17 : 16, version: full.version }
    const last = await read(args, signal)
    if (scenario === 'other version') last.version = 'f'.repeat(64)
    if (scenario === 'wrong content') last.content = 'x'.repeat(last.content.length)
    if (scenario === 'invalid EOF') last.nextOffset = last.totalBytes
    f.record('read_file', args, last)
    await f.recordRead(0, { offset: 8, version: full.version, maxBytes: scenario === 'overlap' ? 12 : 8 })
    const result = await f.complete()
    const ok = scenario === 'out of order' || scenario === 'overlap'
    expect(result.errorCode, result.content).toBe(ok ? undefined : pending)
    if (ok) expect(JSON.parse(f.goal().completion.evidence[0])).toMatchObject({
      kind: 'file', version: full.version, sha256: createHash('sha256').update(full.content).digest('hex'),
    })
  })

it('accepts a complete zero-byte read of an existing empty file at its pinned version', async () => {
  const f = await filePair('Read empty.txt.', ['empty.txt'])
  await writeFile(path.join(f.workspace, 'empty.txt'), '')
  const page = await f.recordRead(0)
  expect(page).toMatchObject({ content: '', totalBytes: 0, offset: 0 })
  const result = await f.complete()
  expect(result.errorCode, result.content).toBeUndefined()
  expect(JSON.parse(f.goal().completion.evidence[0])).toMatchObject({
    kind: 'file', version: page.version, sha256: createHash('sha256').digest('hex'),
  })
})

it.each([
  ['Create an empty marker.txt and read it back.', 'marker.txt', '', true],
  ['建立空白檔案 marker.txt 並讀回。', 'marker.txt', '', true],
  ['建立一個空白檔案 marker.txt 並讀回。', 'marker.txt', '', true],
  ['建立一個空白檔案 marker.txt 並讀回。', 'marker.txt', 'x', false],
  ['创建一个空白文件 marker.txt 并读回。', 'marker.txt', '', true],
  ['创建一个空白文件 marker.txt 并读回。', 'marker.txt', 'x', false],
  ['Create an empty marker.txt and read it back.', 'marker.txt', 'not empty', false],
  ['Create a report.md and read it back.', 'report.md', '', false],
  ['Create empty.md and read it back.', 'empty.md', '', false],
  ['Create a non-empty report.md and read it back.', 'report.md', '', false],
])('validates an intentional empty delivery against its own write and read (%s)', async (objective, name, content, ok) => {
  const f = await filePair(objective, [name])
  await writeFile(path.join(f.workspace, name), content)
  const { version, totalBytes } = await (await workspaceFileReader(f.workspace))({ path: name }, signal)
  f.record('create_workspace_file', { path: name, content }, { path: name, version, totalBytes })
  await f.recordRead(0)
  const result = await f.complete()
  expect(result.errorCode, result.content).toBe(ok ? undefined : pending)
  if (ok) expect(JSON.parse(f.goal().completion.evidence[0])).toMatchObject({
    kind: 'file', version, read: { anchor: expect.any(String) }, sha256: createHash('sha256').digest('hex'),
  })
})

it.each([
  ['請修復 config.json 的格式錯誤。', 'config.json'],
  ['請把 config.json 改成新版', 'config.json'],
  ['把結果存到 report.md', 'report.md'],
])('requires the write even if a matching file was read (%s)', async (objective, name) => {
  const f = await filePair(objective, [name])
  await f.recordRead(0)
  const result = await f.complete()
  expect(result.errorCode).toBe(pending)
  expect(result.content).toContain(name)
  expect(result.content).toMatch(/write receipt/)
})

it.each([
  ['enumerated prefix', pairedRead],
  ['space', '核對 timeline.mjs 和 timeline.test.mjs 版本未變'],
  ['adjacent', '核對timeline.mjs和timeline.test.mjs版本未變'],
  ['list', '讀取 timeline.mjs、timeline.test.mjs'],
  ['backticks', '核對同一 Goal、不同回合、`timeline.mjs` 和 `timeline.test.mjs` 版本未變'],
  ['quoted list', '讀取「timeline.mjs」與「timeline.test.mjs」'],
  ['English', 'Read timeline.mjs and timeline.test.mjs.'],
  ['negative limit', '讀取 timeline.mjs 及 timeline.test.mjs。不得修改 notes.md，不啟動命令或子代理。'],
  ['negative comparison', '跨輪讀取 timeline.mjs 和 timeline.test.mjs，不用確認版本未變。'],
  ['different file', '跨輪讀取 timeline.mjs 和 timeline.test.mjs，說明 report.md 版本未變。'],
  ['separate sentence', '跨輪讀取 timeline.mjs 和 timeline.test.mjs。套件版本未變。'],
])('keeps both file requirements when parsing a two-file instruction (%s)', async (_, objective) => {
  const f = await filePair(objective)
  if (objective.includes('不同回合')) {
    await f.recordRead(0)
    await f.recordRead(1)
    f.continueAfter(...resume)
  }
  const first = await f.recordRead(0)
  const second = await f.recordRead(1, { inline: true })
  const result = await f.complete()
  expect(result.errorCode, result.content).toBeUndefined()
  expect(f.goal().completion.evidence.map(s => JSON.parse(s).version)).toEqual([first.version, second.version])
})

it.each([
  ['only earlier', /current turn/],
  ['only current', /baseline/],
  ['same turn twice', /baseline/],
  ['partial earlier', /baseline/],
  ['partial current', /current turn/],
  ['split pages', /baseline/],
  ['wrong contents', /contents/],
  ['other file', /baseline/],
  ['previous objective', /baseline/],
])('requires two complete independent turn receipts for a stable version (%s)', async (mode, reason) => {
  const objective = '跨輪核對 timeline.mjs 版本未變'
  const f = await filePair(mode === 'previous objective' ? 'Read timeline.mjs' : objective)
  if (mode === 'other file') await f.recordRead(1)
  else if (mode === 'wrong contents') {
    const file = timelineNames[0]
    const page = await (await workspaceFileReader(f.workspace))({ path: file }, signal)
    f.record('read_file', { path: file }, { ...page, content: 'X'.repeat(page.totalBytes) })
  } else if (!['only current', 'same turn twice'].includes(mode)) {
    await f.recordRead(0, ['partial earlier', 'split pages'].includes(mode) ? { maxBytes: 4 } : {})
  }
  if (mode !== 'same turn twice') {
    f.continueAfter(...resume, ...(mode === 'previous objective' ? [{ type: 'edit', objective }] : []))
  } else await f.recordRead(0)
  if (mode !== 'only earlier') await f.recordRead(0, mode === 'partial current' ? { maxBytes: 4 } :
    mode === 'split pages' ? { offset: 4 } : {})
  const result = await f.complete()
  expect(result.errorCode).toBe(pending)
  expect(result.content).toContain(timelineNames[0])
  expect(result.content).toMatch(reason)
})

it.each([
  ['跨輪核對 timeline.mjs 版本未變', 0, false],
  ['跨轮核对 timeline.mjs 版本未变', 0, false],
  ['Read timeline.mjs across turns and confirm the version remains unchanged.', 0, false],
  ['核對 timeline.mjs 版本未變', 0, false],
  ['跨輪核對 timeline.mjs 版本未變', 1, true],
  ['更新 timeline.mjs 並讀回最新版本', 0, true],
  ['Read the latest timeline.mjs.', 0, true],
])('distinguishes a requested stable version from an edit or unrelated change (%s, file %i)', async (objective, index, ok) => {
  const f = await filePair(objective)
  const before = await f.recordRead(0)
  const selected = index ? await f.recordRead(index) : before
  f.continueAfter(...resume)
  const changed = 'Different content'
  await writeFile(path.join(f.workspace, selected.path), changed)
  const page = await (await workspaceFileReader(f.workspace))({ path: selected.path }, signal)
  f.record('edit_workspace_file', { path: selected.path, version: selected.version,
    oldText: selected.content, newText: changed }, { path: selected.path, version: page.version, totalBytes: page.totalBytes })
  await f.recordRead(0)
  const result = await f.complete()
  expect(result.errorCode).toBe(ok ? undefined : pending)
  if (!ok) expect(result.content).toContain('changed between the recorded reads')
})

const compoundComparisons = [
  '請在首次自動續輪中讀取並比對同一 Goal、不同回合、timeline.mjs 和 timeline.test.mjs 版本未變，核對三筆預期數字。',
  '跨轮读取并确认 timeline.mjs 和 timeline.test.mjs 版本未变。',
  'Read and compare timeline.mjs and timeline.test.mjs across two turns and confirm the versions are unchanged.',
  '跨輪讀取並比對 timeline.mjs 和 timeline.test.mjs，確認版本未變。',
  '跨輪讀取 timeline.mjs，timeline.test.mjs，確認版本未變。',
  '读取 timeline.mjs 和 timeline.test.mjs，确认跨轮版本未变。',
  'Read and compare timeline.mjs and timeline.test.mjs across turns, verify their versions remain unchanged.',
]

it.each(compoundComparisons)('cannot complete a joined read and comparison without both pairs of receipts (%s)', async objective => {
  const f = await filePair(objective)
  await f.recordRead(0)
  await f.recordRead(1)
  f.continueAfter(...resume)
  await f.recordRead(0)
  const result = await f.complete()
  expect(result.errorCode).toBe(pending)
  expect(result.content).toContain('timeline.test.mjs')
  expect(result.content).toContain('current turn')
  expect(f.goal().status).toBe('active')
})

it.each([pairedRead, ...compoundComparisons])('retains both turn references for each file after a cross-round comparison (%s)', async objective => {
  const f = await filePair(objective)
  for (const i of [0, 1]) await f.recordRead(i)
  f.continueAfter(...resume)
  for (const i of [0, 1]) await f.recordRead(i)
  const result = await f.complete()
  expect(result.errorCode).toBeUndefined()
  const history = f.log.history()
  const proof = f.goal().completion.evidence.map(item => JSON.parse(item))
  expect(proof).toHaveLength(2)
  for (const item of proof) {
    const input = ref => history.entryAt(Number(ref.anchor.split('.')[0])).record.fact.inputId
    expect(input(item.baseline)).toBe(history.inputs[0].inputId)
    expect(input(item.read)).toBe(history.inputs[1].inputId)
  }
})

it.each(['first', 'second', 'partial', 'stale', 'superseded objective', 'saved output', 'forged program'])(
  'reports which evidence is missing or unusable without leaking content (%s)', async problem => {
    const f = await filePair('讀取 `timeline.mjs` 和 `timeline.test.mjs` 全文')
    const absent = problem === 'first' ? 0 : 1
    if (problem === 'superseded objective') {
      await f.recordRead(1)
      f.continueAfter({ type: 'edit', objective: '核對 timeline.mjs 及 timeline.test.mjs 的全文' })
    }
    await f.recordRead(1 - absent)
    if (problem === 'partial') await f.recordRead(absent, { maxBytes: 4 })
    if (problem === 'stale') {
      await f.recordRead(absent)
      await writeFile(path.join(f.workspace, timelineNames[absent]), 'New content on disk')
    }
    if (problem === 'saved output' || problem === 'forged program') {
      const name = timelineNames[absent]
      const page = await (await workspaceFileReader(f.workspace))({ path: name }, signal)
      if (problem === 'saved output') f.record('read_saved_output', {}, page)
      else f.record('run_code', { code: 'inspect(page)' }, { type: 'ptc/run', version: 1, value: page, calls: [] })
    }
    const result = await f.complete()
    expect(result.errorCode).toBe(pending)
    expect(result.content).toContain(timelineNames[absent])
    if (problem === 'partial') expect(result.content).toMatch(/complete|partial|page/i)
    if (problem === 'stale') expect(result.content).toMatch(/version|changed/i)
    expect(result.content).not.toContain(f.workspace)
    expect(result.content).not.toMatch(/Private fixture|New content on disk/)
    expect(f.goal().status).toBe('active')
  },
)

it.each(['stable', 'changed', 'latest', 'wrong pin'])(
  'binds a cross-round comparison to the two observed versions (%s)', async mode => {
    const f = await filePair(mode === 'latest' ? '讀取 timeline.mjs 和 timeline.test.mjs 的最新版本' : pairedRead)
    const first = await f.recordRead(0)
    const original = await f.recordRead(1)
    f.continueAfter(...resume)
    if (mode !== 'stable') await writeFile(path.join(f.workspace, timelineNames[1]), 'Later version')
    await f.recordRead(0, { version: first.version })
    if (mode === 'wrong pin') {
      const page = await (await workspaceFileReader(f.workspace))({ path: original.path }, signal)
      f.record('read_file', { path: original.path, version: original.version }, page)
    } else await f.recordRead(1)
    const result = await f.complete()
    if (['stable', 'latest'].includes(mode)) {
      expect(result.errorCode).toBeUndefined()
      expect(f.goal().completion.evidence).toHaveLength(2)
    } else {
      expect(result.errorCode).toBe(pending)
      expect(result.content).toContain(original.path)
      expect(result.content).toMatch(/version|changed/i)
    }
  },
)

it('rejects a matching file receipt from another session before reading any workspace bytes', async () => {
  const other = transcript('other', 'round', origin, pairedRead)
  for (const name of timelineNames)
    other.record('read_file', { path: name }, { path: name, version: 'a'.repeat(64), offset: 0, totalBytes: 1, content: 'a' })
  const f = fixture(pairedRead, { source: { log: other.log } })
  const out = await f.complete()
  expect(out.errorCode).toBe(pending)
  expect(out.content).toMatch(/session identity/i)
})

it.each(['../sensitive.md', '/private/sensitive.md', 'token=sensitive.md'])(
  'keeps unsafe requested names out of the model diagnostic (%s)', async name => {
    const f = fixture('Read `' + name + '`')
    const result = await f.complete()
    expect(result.errorCode).toBe(pending)
    expect(result.content).not.toContain('sensitive')
  },
)

function lastAnchor({ log }) {
  const history = log.history()
  return history.entryAt(history.headRevision).anchor
}

it.each(['missing', 'stale'])('keeps a %s unnamed native write open and reports the same pin on retry', async mode => {
  const missingEvidence = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true)
  const activation = { activation: () => 'armed', canArm: () => true, arm: async () => true, missingEvidence }
  const draft = 'private-draft.md'
  const f = await filePair('Deliver final.md.', ['final.md', draft], { activation })
  const read = await workspaceFileReader(f.workspace)
  for (const name of ['final.md', draft]) {
    const page = await read({ path: name }, signal)
    f.record('create_workspace_file', { path: name, content: page.content }, {
      path: name, bytes: page.totalBytes, version: page.version, anchor: 'forged', index: 99, memberId: 'private',
    })
    if (name === 'final.md') await f.recordRead(0)
  }
  const anchor = lastAnchor(f)
  const file = path.join(f.workspace, draft)
  if (mode === 'missing') await rm(file)
  else await writeFile(file, 'private replacement')
  const first = await f.complete({ commit: true })
  expect(first.errorCode).toBe(pending)
  expect(first.content).toContain('An unnamed file')
  expect(first.content).toContain('lead write anchor=' + anchor + ' callIndex=0')
  expect(first.content).toContain(mode === 'missing' ? 'ENOENT' : 'changed since the recorded version')
  expect(first.content).not.toMatch(/private|final\.md|forged|index=99/i)
  expect(first.content).not.toContain(f.workspace)

  f.continueAfter()
  if (mode === 'stale') await rm(file)
  f.record('run_command', { command: 'node private-cleanup.js' }, { ...nodeSuccess, stdout: 'private: deleted' })
  f.record('read_saved_output', {}, { deleted: true, temporary: true, anchor, path: draft })
  const again = await f.complete()
  expect(again.errorCode).toBe(pending)
  expect(again.content).toContain('ENOENT')
  expect(again.content).toContain('lead write anchor=' + anchor)
  expect(again.content).toContain('automatic continuation will stop')
  expect(again.content).not.toMatch(/private|deleted|temporary/i)
  expect(missingEvidence).toHaveBeenCalledTimes(2)
  const [a, b] = missingEvidence.mock.calls
  expect(a[0]).not.toBe(b[0])
  expect(a[3]).toMatch(/^[a-f0-9]{64}$/)
  expect(b[3]).toBe(a[3])
  expect(again.content).not.toContain(b[3])
  expect(f.goal().status).toBe('active')
})

// Distinct inner slots share one native result. The guest value and IDs
// deliberately disagree with (or must stay out of) the refusal's locator.
function pinProgram(history, steps) {
  const code = '/* private script */ ' + steps.map(([tool]) => `await tools.${tool}(args)`).join('; ')
  history.record('run_code', { code }, {
    type: 'ptc/run', version: 1, registry: true, status: 'completed', partial: false, runId: 'private-run',
    scriptBytes: Buffer.byteLength(code), scriptDigest: 'sha256:' + createHash('sha256').update(code).digest('hex'),
    value: { anchor: 'forged', assignment: 'forged', index: 99, temporary: true },
    calls: steps.map(([tool, args, value, effect], i) => ({
      callId: 'private-call-' + i, tool, args, effect, status: 'settled', dispatched: true, handlerInvoked: true,
      started: true, ignoredSettlement: false, outcome: { kind: 'success', value },
    })),
  })
  return lastAnchor(history)
}

it.each(['missing', 'stale', 'superseded'])('locates the exact child assignment and %s draft version', async mode => {
  const name = 'private-draft.md'
  const f = await filePair('Review the results.', [name])
  const author = f.delegate('private-author', 'private-turn', 'implementer')
  const message = 'private follow-up'
  author.next(childOrigin, message)
  const messageId = author.log.history().inputs[1].inputId
  const target = { id: 'private-author', parentId: sessionId }
  const unrelated = ['find_files', { query: 'private' }, { items: [] }, 'read']
  const assignment = pinProgram(f, [unrelated,
    ['send_message', { target: target.id, message }, { accepted: true, target, messageId }, 'write'],
  ])
  const read = await workspaceFileReader(f.workspace)
  const page = await read({ path: name }, signal)
  const anchor = pinProgram(author, [unrelated,
    ['create_workspace_file', { path: name, content: page.content },
      { path: name, bytes: page.totalBytes, version: page.version }, 'write'],
    ['read_file', { path: name }, page, 'read'],
  ])
  const file = path.join(f.workspace, name)
  if (mode === 'missing') await rm(file)
  else await writeFile(file, 'private final revision')
  let latest
  if (mode === 'superseded') {
    latest = await read({ path: name }, signal)
    author.record('edit_workspace_file', { path: name, version: page.version, oldText: page.content, newText: latest.content },
      { path: name, bytes: latest.totalBytes, version: latest.version })
    author.record('read_file', { path: name }, latest)
  }
  author.deliver(messageId)
  const result = await f.complete()
  if (latest) {
    expect(result.errorCode, result.content).toBeUndefined()
    expect(f.goal().completion.evidence.map(item => JSON.parse(item).version)).toEqual([latest.version])
    return
  }
  expect(result.errorCode).toBe(pending)
  const location = `assignment=${assignment} assignmentIndex=2 anchor=${anchor}`
  expect(result.content).toContain(`child write ${location} index=2`)
  expect(result.content).toContain(`child read ${location} index=3`)
  expect(result.content).toContain('version=' + page.version.slice(0, 12))
  expect(result.content).not.toContain(page.version)
  expect(result.content).toContain('An unnamed file')
  expect(result.content).toContain(mode === 'missing' ? 'ENOENT' : 'changed since the recorded version')
  expect(result.content).not.toMatch(/private|forged|index=99|temporary/i)
  expect(result.content).not.toContain(f.workspace)
  expect(f.goal().status).toBe('active')
})

it.each([
  ['Read', 'final.md'], ['Deliver', 'final.md'], ['Read', '.private/hidden.md'], ['Deliver', 'private=hidden.md'],
])('refuses an explicitly requested missing file after matching receipts: %s %s', async (action, name) => {
  const f = await filePair(action + ' `' + name + '`.', [name])
  let write
  if (action === 'Deliver') {
    const page = await (await workspaceFileReader(f.workspace))({ path: name }, signal)
    f.record('create_workspace_file', { path: name, content: page.content },
      { path: name, bytes: page.totalBytes, version: page.version })
    write = lastAnchor(f)
  }
  await f.recordRead(0)
  const read = lastAnchor(f)
  await rm(path.join(f.workspace, name))
  const result = await f.complete()
  expect(result.errorCode).toBe(pending)
  expect(result.content).toContain(name === 'final.md' ? 'File "final.md"' : 'The requested file')
  expect(result.content).toContain('ENOENT')
  if (write) expect(result.content).toContain('lead write anchor=' + write)
  expect(result.content).toContain('lead read anchor=' + read)
  expect(result.content).not.toMatch(/unnamed|private|hidden/i)
  expect(f.goal().status).toBe('active')
})

it.each(['unknown error', 'different version'])('reports an original read on %s without trusting text or IDs', async mode => {
  const page = { path: 'report.md', version: revision, offset: 0, totalBytes: 7, content: 'private' }
  const f = fixture('Read report.md.', { source: { proposal: {
    ...source.proposal, async readFilePage() {
      if (mode === 'different version') return { ...page, version: 'b'.repeat(40) }
      throw Object.assign(Error('ENOENT private-path private-command'), { code: 'private-error' })
    },
  } } })
  f.record('read_file', { path: page.path }, { ...page, ref: { anchor: 'forged', index: 99 } })
  const anchor = lastAnchor(f)
  const result = await f.complete()
  expect(result.errorCode).toBe(pending)
  expect(result.content).toContain(mode === 'different version' ? 'changed since the recorded version' :
    'could not be read back at the recorded version')
  expect(result.content).toContain('lead read anchor=' + anchor)
  expect(result.content).not.toMatch(/ENOENT|private|forged|index=99/i)
})

it('locates a check-only pin without attributing it to a later single-file read', async () => {
  const name = 'private-check.md'
  const f = await filePair('Run checkId=invoice.', [name])
  const page = await (await workspaceFileReader(f.workspace))({ path: name }, signal)
  f.record('read_files', { paths: [name] }, { files: [page] })
  f.record('run_workspace_check', { checkId: 'invoice' }, {
    kind: 'workspace-check-receipt', checkId: 'invoice', status: 'passed', exitCode: 0, closeObserved: true,
    truncated: false, checkedFiles: [{ path: name, version: page.version }], argv: ['private-command'],
  })
  const anchor = lastAnchor(f)
  await f.recordRead(0)
  await rm(path.join(f.workspace, name))
  const result = await f.complete()
  expect(result.errorCode).toBe(pending)
  expect(result.content).toContain('ENOENT')
  expect(result.content).toContain(`lead check anchor=${anchor} callIndex=0 pinIndex=0`)
  expect(result.content).not.toMatch(/private|lead read|lead write/i)
})

it.each(['current', 'stale', 'missing', 'partial', 'mismatched', 'paged'])('checks a %s reread of the delivered report', async mode => {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-goal-proof-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'w')
  await mkdir(workspace)
  const file = 'findings.md'
  const content = 'Private details of the original failure and verification.'.repeat(mode === 'paged' ? 1250 : 1)
  await writeFile(path.join(workspace, file), content)
  const read = await workspaceFileReader(workspace)
  const { version, totalBytes } = await read({ path: file }, signal)
  const f = fixture('Deliver findings.md', { source: { workspace } })
  f.record('create_workspace_file', { path: file, content }, { path: file, version, totalBytes })
  if (mode !== 'missing') {
    let offset = 0
    do {
      const page = await read({ path: file, offset, maxBytes: mode === 'partial' ? 8 : 16384 }, signal)
      if (mode === 'mismatched') page.content = 'X'.repeat(page.content.length)
      f.record('read_file', { path: file, offset }, page)
      offset = page.nextOffset
    } while (offset && mode !== 'partial')
  }
  if (mode === 'stale') await writeFile(path.join(workspace, file), 'Other report')
  const verified = mode === 'current' || mode === 'paged'
  expect((await f.complete()).errorCode).toBe(verified ? undefined : pending)
  if (verified) {
    const proof = JSON.stringify(f.goal().completion.evidence)
    expect(proof).toContain(version)
    expect(proof).toContain(createHash('sha256').update(content).digest('hex'))
    expect(proof).not.toContain(content)
  }
})

it.each(['unique', 'both', 'root-only', 'unread', 'wrong', 'stale', 'unindexed', 'explicit-root', 'root-prose', 'incidental', 'different-project', 'both-read', 'conflict', 'second-instruction', 'mixed-labels', 'duplicate', 'duplicate-label', 'label-conflict', 'labelled'])(
  'requires applicable, versioned AGENTS.md evidence (%s)', async mode => {
    const workspace = await mkdtemp(path.join(tmpdir(), 'neo-proof-guide-'))
    onTestFinished(() => rm(workspace, { recursive: true, force: true }))
    const name = 'Project/AGENTS.md'
    const read = await workspaceFileReader(workspace)
    const root = ['root-only', 'both', 'both-read'].includes(mode)
    const project = mode === 'different-project' ? 'Another' : 'Project'
    const f = fixture(mode === 'duplicate' ? 'For Project, read AGENTS.md' :
      mode === 'duplicate-label' ? 'Project: Project\nProject: Project\nFor Project, read AGENTS.md' :
      mode === 'label-conflict' ? 'Project: Project\nFor Beta, read the applicable AGENTS.md' :
      mode === 'labelled' ? 'Project: Project\nRead the applicable AGENTS.md' :
      mode === 'conflict' ? 'For Project, read AGENTS.md; For Beta, read AGENTS.md.' :
      mode === 'second-instruction' ? 'For Project, read AGENTS.md' :
      mode === 'mixed-labels' ? 'Project: Project\nProject: Beta\nRead the applicable AGENTS.md' :
      mode === 'incidental' ? 'Discuss Project. Read AGENTS.md' :
      mode === 'root-prose' ? 'For Project, read AGENTS.md at the root' :
      root ? (mode !== 'root-only' ? `Read AGENTS.md and ${name}` : 'Read AGENTS.md') :
      `For ${project}, read ${mode === 'explicit-root' ? './' : ''}AGENTS.md. Read ${project}/AGENTS.md`, { source: { workspace } })
    if (mode === 'duplicate') f.steer('For Project, read AGENTS.md', { kind: 'human' }, 'applied')
    if (mode === 'second-instruction') f.steer('For Beta, read AGENTS.md', { kind: 'human' }, 'applied')
    if (root) await writeFile(path.join(workspace, 'AGENTS.md'), 'root guide')
    if (mode === 'both-read') f.record('read_file', { path: 'AGENTS.md' }, await read({ path: 'AGENTS.md' }, signal))
    if (mode !== 'root-only') {
      await mkdir(path.join(workspace, 'Project/.git'), { recursive: true })
      await writeFile(path.join(workspace, name), 'nested guide')
      f.record('find_files', { query: 'AGENTS.md' }, { source: 'workspace', nextCursor: null,
        nestedRepositories: [{ path: 'Project/', indexed: mode !== 'unindexed' }], items: [{ path: name, kind: 'file' }] })
      if (mode !== 'unread') f.record('read_file', { path: mode === 'wrong' ? 'Other/AGENTS.md' : name }, await read({ path: name }, signal))
      if (mode === 'stale') await writeFile(path.join(workspace, name), 'new guide')
    } else f.record('read_file', { path: 'AGENTS.md' }, await read({ path: 'AGENTS.md' }, signal))
    const result = await f.complete()
    expect(result.errorCode, result.content).toBe(['unique', 'root-only', 'both-read', 'labelled'].includes(mode) ? undefined : pending)
  },
)
