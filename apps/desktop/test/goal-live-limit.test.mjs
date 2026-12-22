import { randomUUID } from 'node:crypto'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '@ih-neo/test-support'
import { startWorkspaceWorker } from './fixtures/workspace-worker.mjs'

const first = 'timeline.mjs'
const missing = 'timeline.test.mjs'
const objective = '請完整讀取 timeline.mjs 和 timeline.test.mjs，核對兩份檔案。'
const blocked = 'The second file has not been checked.'
const verification = { reason: 'missing-read', path: missing }
const goalId = 'check-pair'

async function fixture(limit) {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-limit-'))
  const workspace = join(root.path, 'project')
  await mkdir(workspace)
  // Both files exist. The model deliberately obtains only the first receipt.
  for (const file of [first, missing]) await writeFile(join(workspace, file), 'Private fixture text for ' + file)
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
        return { tool: 'read_file', id: 'read-' + round, args: { path: first } }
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

it.skipIf(!process.env.IH_AUDIT_GATEWAY).each([1, 2, 3])(
  'retains the last verification and the actual stop reason with a round cap of %i', async limit => {
    const { birth, peer, rpc, initial, open, close, rounds, receipts, errors, approvals } = await fixture(limit)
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
      const read = JSON.parse(receipts.find(result => result.id === 'read-' + n).content)
      expect(read).toMatchObject({ path: first, content: 'Private fixture text for ' + first })
      expect(receipts.find(result => result.id === 'finish-' + n).content).toContain(missing)
    }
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
