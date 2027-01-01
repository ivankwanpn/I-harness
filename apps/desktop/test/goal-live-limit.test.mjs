import { randomUUID } from 'node:crypto'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { startWorkspaceWorker } from './fixtures/workspace-worker.mjs'

const first = 'timeline.mjs'
const missing = 'timeline.test.mjs'
const progression = [first, 'timeline-data.mjs', 'timeline-view.mjs', missing]
const blocked = 'The final file has not been checked.'
const verification = { reason: 'missing-read', path: missing }
const goalId = 'check-pair'
const live = it.skipIf(!process.env.IH_AUDIT_GATEWAY)

async function fixture(limit, progress = false) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-limit-'))
  const workspace = join(root.path, 'project')
  await mkdir(workspace)
  // The model-reported case makes real progress on each refusal. The pair
  // deliberately repeats the same missing receipt, even with room for round 3.
  const files = progress ? progression : [first, missing]
  const objective = progress ? `請完整讀取 ${files.join('、')}。` : '請完整讀取 timeline.mjs 和 timeline.test.mjs，核對兩份檔案。'
  for (const file of files) await writeFile(join(workspace, file), 'Private fixture text for ' + file)
  const rounds = []
  const receipts = []
  const errors = []
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 18, completion_tokens: 4, total_tokens: 22 }),
    onError: error => errors.push(error.message),
    handleTool({ body, result }) {
      if (!result) {
        const round = Number(/Goal round (\d+) of/.exec(body.messages.at(-1).content)?.[1])
        rounds.push(round)
        return { tool: 'read_file', id: 'read-' + round, args: { path: progress ? files[round - 1] : first } }
      }
      receipts.push(result)
      const turn = rounds.at(-1)
      const goal = { goal_id: goalId, revision: 1 }
      if (result.id === 'read-' + turn)
        return { tool: 'update_goal', id: 'finish-' + turn, args: { ...goal, action: 'complete' } }
      if (result.id === 'finish-' + limit)
        return { tool: 'update_goal', id: 'block', args: { ...goal, action: 'blocked', blocked_reason: blocked } }
      return { text: 'The requested verification is incomplete.' }
    },
  })
  const workers = []
  let worker, sessionId, send
  onTestFinished(async () => {
    for (const { child, exited } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill()
      await exited
    }
    await peer.close()
    await root.remove()
  })
  const rpc = (kind, payload = {}) => send(kind, { sessionId, ...payload })
  async function open() {
    worker = startWorkspaceWorker(root.path, {
      IH_NEO_BASE_URL: peer.baseUrl, IH_NEO_PROTOCOL: 'chat', IH_NEO_MODEL: 'fixture', IH_NEO_API_KEY: 'synthetic',
    })
    workers.push(worker)
    send = worker.client(randomUUID())
    await send('init', { workspace })
    sessionId ??= (await send('create', { mode: 'workspace' })).sessionId
    return rpc('open')
  }
  async function close() {
    worker.child.send({ kind: 'shutdown-all' })
    expect(await worker.exited).toEqual([0, null])
  }
  const { birth } = await open()
  const initial = await rpc('goal-v3/control', {
    birth,
    command: { type: 'create', commandId: goalId, expected: null, objective, maxGoalRounds: limit },
    start: { selection: { profile: null, model: 'fixture' }, mode: 'workspace', approval: 'ask-changes' },
  })
  return { birth, peer, rpc, initial, open, close, rounds, receipts, errors,
    approvals: () => workers.flatMap(w => w.events.filter(m => m.event.type === 'approval/pending' && m.event.item)) }
}

live.each([1, 2, 3])(
  'retains the last verification and the actual stop reason with a round cap of %i', async limit => {
    const progress = limit === 3
    const { birth, peer, rpc, initial, open, close, rounds, receipts, errors, approvals } = await fixture(limit, progress)
    expect(initial.goal).toMatchObject({ id: goalId, revision: 1, status: 'active' })
    expect(initial.lastVerification).toBeUndefined()
    const settled = await vi.waitFor(async () => {
      const state = await rpc('goal-v3/read')
      expect(state.goal, JSON.stringify({ rounds, errors, coordinator: state.coordinator })).toMatchObject({
        status: 'blocked', roundsStarted: limit, roundsClosed: limit, openRound: null,
      })
      return state
    }, { timeout: 15000, interval: 80 })
    const reason = limit < 3 ? 'round-limit' : 'model-reported'
    expect(settled.goal.blockedReason.code).toBe(reason)
    expect(settled.activation).toBe('disarmed')
    expect(approvals()).toEqual([])
    const expected = Array.from({ length: limit }, (_, i) => i + 1)
    expect(rounds).toEqual(expected)
    expect(errors).toEqual([])
    const page = await rpc('open')
    const facts = page.events.map(row => row.fact)
    const started = facts.filter(fact => fact.type === 'turn/start').map(fact => fact.inputId)
    expect(started).toHaveLength(limit)
    expect(new Set(started).size).toBe(limit)
    expect(facts.filter(fact => fact.type === 'turn/end').map(fact => fact.inputId)).toEqual(started)
    const audited = snapshot => snapshot.events.filter(({ fact }) => fact.type === 'tool/approval')
      .map(({ fact, approvalOrigin }) => [fact.callId, fact.decision, approvalOrigin])
    const hostReports = [...expected.map(n => 'finish-' + n), 'block'].map(callId => [callId, 'allow', 'host'])
    expect(audited(page)).toEqual(hostReports)
    const results = facts.filter(fact => fact.type === 'tool/result')
    expect(results.map(fact => [fact.callId, fact.errorCode])).toEqual([
      ...expected.flatMap(n => [['read-' + n, undefined], ['finish-' + n, 'GOAL_TOOL_VERIFICATION_REQUIRED']]),
      ['block', limit < 3 ? 'GOAL_TOOL_BLOCK_THRESHOLD' : undefined],
    ])
    for (const n of expected) {
      const path = progress ? progression[n - 1] : first
      const read = JSON.parse(receipts.find(result => result.id === 'read-' + n).content)
      expect(read).toMatchObject({ path, content: 'Private fixture text for ' + path })
      const refusal = receipts.find(result => result.id === 'finish-' + n).content
      expect(refusal).toContain(progress ? progression[n] : missing)
      expect(refusal).not.toContain('automatic continuation will stop after this reply')
    }
    if (progress) expect(settled.goal.blockedReason).toEqual({ code: 'model-reported', message: blocked })
    const calls = peer.calls.length
    expect(calls).toBe(3 * limit + 1)
    await close()
    const reopened = await open()
    const cold = await rpc('goal-v3/read')
    expect(reopened).toMatchObject({ birth, headRevision: page.headRevision, live: null, pending: [] })
    expect(audited(reopened)).toEqual(hostReports)
    expect(cold).toMatchObject({ activation: 'disarmed', goal: settled.goal, ref: settled.ref })
    const cleared = await rpc('goal-v3/control', { birth,
      command: { type: 'clear', expected: cold.ref, commandId: 'remove-blocked' },
    })
    expect(cleared.goal).toBeNull()
    expect(cleared.lastVerification).toBeUndefined()
    expect((await rpc('goal-v3/read')).lastVerification).toBeUndefined()
    await close()
    console.log('Goal live limit', JSON.stringify({
      limit, rounds, requests: calls, extraAfterReopen: peer.calls.length - calls, pending: approvals().length,
      rejected: results.filter(r => r.errorCode === 'GOAL_TOOL_VERIFICATION_REQUIRED').length,
      modelBlock: results.at(-1).errorCode ?? 'accepted', reason: cold.goal.blockedReason.code,
      open: cold.goal.openRound, started: cold.goal.roundsStarted, closed: cold.goal.roundsClosed,
      verification: settled.lastVerification, restored: cold.lastVerification,
    }))
    expect(peer.calls).toHaveLength(calls)
    expect(settled.lastVerification).toEqual(verification)
    expect(cold.lastVerification).toEqual(verification)
  }, 45000,
)

live('parks after two identical missing receipts below cap 3 and stays disarmed on cold open', async () => {
  const { peer, rpc, birth, initial, open, close, rounds, receipts, errors, approvals } = await fixture(3)
  const settled = await vi.waitFor(async () => {
    const state = await rpc('goal-v3/read')
    expect(state, JSON.stringify({ rounds, errors, coordinator: state.coordinator })).toMatchObject({
      activation: 'disarmed', ref: initial.ref,
      goal: { id: goalId, status: 'active', revision: 1, maxGoalRounds: 3, roundsStarted: 2, roundsClosed: 2, openRound: null },
      coordinator: { state: 'active-disarmed', armed: false, phase: null,
        halted: { code: 'GOAL_VERIFICATION_STALLED', round: 2, reason: expect.stringContaining('same evidence') } },
    })
    return state
  }, { timeout: 15000, interval: 80 })
  expect(settled.goal.blockedReason).toBeUndefined()
  expect(settled.lastVerification).toBeUndefined()
  expect(rounds).toEqual([1, 2])
  expect(peer.calls).toHaveLength(6)
  expect(receipts.map(r => r.id)).toEqual(['read-1', 'finish-1', 'read-2', 'finish-2'])
  for (const n of [1, 2]) {
    expect(JSON.parse(receipts.find(r => r.id === 'read-' + n).content)).toMatchObject({ path: first })
    expect(receipts.find(r => r.id === 'finish-' + n).content).toContain(missing)
  }
  expect(receipts.at(-1).content).toContain('automatic continuation will stop after this reply')
  const page = await rpc('open')
  const facts = page.events.map(row => row.fact)
  const starts = facts.filter(f => f.type === 'turn/start').map(f => f.inputId)
  expect(starts).toHaveLength(2)
  expect(new Set(starts).size).toBe(2)
  expect(facts.filter(f => f.type === 'turn/end').map(f => f.inputId)).toEqual(starts)
  expect(facts.filter(f => f.type === 'tool/result').map(f => [f.callId, f.errorCode])).toEqual([
    ['read-1', undefined], ['finish-1', 'GOAL_TOOL_VERIFICATION_REQUIRED'],
    ['read-2', undefined], ['finish-2', 'GOAL_TOOL_VERIFICATION_REQUIRED'],
  ])
  await close()
  const reopened = await open()
  expect(reopened).toMatchObject({ birth, headRevision: page.headRevision, live: null, pending: [] })
  const cold = await rpc('goal-v3/read')
  expect(cold).toMatchObject({ activation: 'disarmed', goal: settled.goal, ref: settled.ref, seq: settled.seq,
    coordinator: { state: 'active-disarmed', armed: false, phase: null } })
  expect(cold.lastVerification).toBeUndefined()
  await close()
  expect(rounds).toEqual([1, 2])
  expect(peer.calls).toHaveLength(6)
  expect(approvals()).toEqual([])
  expect(errors).toEqual([])
}, 45000)
