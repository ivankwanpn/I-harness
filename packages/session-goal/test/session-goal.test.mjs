import { describe, expect, it } from 'vitest'
import { replaySessionGoal, transitionSessionGoal } from '../src/index.ts'

const sessionId = 'repo-session'
const objective = 'Publish the offline lint runner with a reproducible smoke check'
const empty = () => replaySessionGoal(sessionId)
const create = (extra = {}) => ({
  type: 'create',
  actor: 'user',
  commandId: 'request-1',
  expected: null,
  objective,
  ...extra,
})
const user = (state, type, commandId, extra = {}) => ({
  type,
  commandId,
  actor: 'user',
  expected: state.goal.ref,
  ...extra,
})
const usage = (state, commandId, tokens) => ({
  type: 'record-usage',
  commandId,
  actor: 'host',
  expected: state.goal.ref,
  tokens,
})

function apply(state, command) {
  const result = transitionSessionGoal(state, command)
  expect(result.kind).toBe('applied')
  return result
}

describe('session goal lifecycle', () => {
  it('clears only the current goal and preserves monotonic revisions and duplicate receipts', () => {
    const first = apply(empty(), create())
    const clear = user(first.state, 'clear', 'clear-1')
    expect(transitionSessionGoal(first.state, { ...clear, actor: 'host' }).kind).toBe('rejected')
    const removed = apply(first.state, clear)
    expect(removed.state.goal).toBeNull()
    expect(removed.event.version).toBe(2)
    expect(() => replaySessionGoal(sessionId, [first.event, { ...removed.event, version: 1 }])).toThrow('event envelope')
    const next = apply(removed.state, create({ commandId: 'new-goal' }))
    expect(next.state.goal.ref).toEqual({ sessionId, id: 'new-goal', revision: 3 })
    const restored = replaySessionGoal(sessionId, [first.event, removed.event, next.event])
    expect(restored.goal).toEqual(next.state.goal)
    expect(transitionSessionGoal(restored, clear)).toEqual({ kind: 'duplicate', revision: 2 })
    expect(transitionSessionGoal(restored, { ...clear, commandId: 'stale' })).toMatchObject({
      kind: 'rejected', reason: 'stale-ref',
    })
  })

  it('creates only from a concrete user command and keeps an unset budget across work', () => {
    const initial = empty()
    expect(initial.goal).toBeNull()
    expect(transitionSessionGoal(initial, create({ actor: 'host' }))).toEqual({
      kind: 'rejected',
      reason: 'invalid-command',
    })
    expect(transitionSessionGoal(initial, create({ objective: '  ' }))).toEqual({
      kind: 'rejected',
      reason: 'invalid-command',
    })

    const started = apply(initial, create())
    const measured = apply(started.state, usage(started.state, 'usage-1', 750_000))
    expect(initial.goal).toBeNull()
    expect(started.state.goal).toEqual({
      ref: { sessionId, id: 'request-1', revision: 1 },
      objective,
      status: 'active',
      budgetTokens: null,
      usedTokens: 0,
    })
    expect(measured.state.goal).toMatchObject({ status: 'active', usedTokens: 750_000, budgetTokens: null })
  })

  it('pauses, changes the objective while paused, resumes, and preserves completion evidence', () => {
    const started = apply(empty(), create())
    const paused = apply(started.state, user(started.state, 'pause', 'request-2'))
    const revisedObjective = 'Publish the offline lint runner and document its exit codes'
    const changed = apply(
      paused.state,
      user(paused.state, 'change', 'request-3', { objective: revisedObjective }),
    )
    expect(changed.state.goal).toMatchObject({ status: 'paused', objective: revisedObjective })
    const resumed = apply(changed.state, user(changed.state, 'resume', 'request-4'))
    const evidence = [
      'Historical fixture had exit code 2',
      'The packaged runner printed the documented message',
    ]
    const completed = apply(resumed.state, user(resumed.state, 'complete', 'request-5', { evidence }))
    evidence.push('Client-side modification after submitting')
    expect(completed.state.goal).toMatchObject({
      status: 'complete',
      objective: revisedObjective,
      completion: { actor: 'user', evidence: evidence.slice(0, 2), revision: 5 },
    })
    expect(completed.state.goal.ref.id).toBe(started.state.goal.ref.id)
    expect(transitionSessionGoal(completed.state, user(completed.state, 'resume', 'request-6'))).toEqual({
      kind: 'rejected',
      reason: 'goal-complete',
    })
    expect(
      transitionSessionGoal(completed.state, user(completed.state, 'change', 'request-7', { objective })),
    ).toEqual({ kind: 'rejected', reason: 'goal-complete' })
  })

  it('checks session and revision before accepting evidence and keeps authority at the command boundary', () => {
    const started = apply(empty(), create()).state
    const other = apply(replaySessionGoal('different-session'), create()).state
    const fromOtherSession = user(other, 'pause', 'foreign')
    expect(transitionSessionGoal(started, fromOtherSession)).toEqual({
      kind: 'rejected',
      reason: 'stale-ref',
    })
    const changed = apply(
      started,
      user(started, 'change', 'change-1', { objective: 'Package a read-only scanner' }),
    ).state

    const staleProof = user(started, 'complete', 'proof', {
      actor: 'host',
      evidence: ['Previous output passed'],
    })
    expect(transitionSessionGoal(changed, staleProof)).toEqual({ kind: 'rejected', reason: 'stale-ref' })
    for (const evidence of [[], [' '], Array(1)]) {
      const invalid = user(changed, 'complete', 'proof', { evidence })
      expect(transitionSessionGoal(changed, invalid)).toEqual({ kind: 'rejected', reason: 'invalid-command' })
    }
    const manualPause = user(changed, 'pause', 'pause-from-executor', { actor: 'host' })
    expect(transitionSessionGoal(changed, manualPause)).toEqual({
      kind: 'rejected',
      reason: 'invalid-command',
    })
    const proof = user(changed, 'complete', 'proof', {
      actor: 'host',
      evidence: ['Scanner ran without write access'],
    })
    expect(apply(changed, proof).state.goal.completion.actor).toBe('host')
  })

  it('honors an explicit budget, keeps overshoot, and requires resume after raising the limit', () => {
    const started = apply(empty(), create({ budgetTokens: 100 }))
    const exhausted = apply(started.state, usage(started.state, 'turn-17', 105))
    expect(exhausted.state.goal).toMatchObject({
      status: 'budget-exhausted',
      usedTokens: 105,
      budgetTokens: 100,
    })
    expect(transitionSessionGoal(exhausted.state, usage(started.state, 'turn-17', 105))).toEqual({
      kind: 'duplicate',
      revision: 2,
    })
    expect(transitionSessionGoal(exhausted.state, user(exhausted.state, 'resume', 'resume-now'))).toEqual({
      kind: 'rejected',
      reason: 'budget-exhausted',
    })

    const extended = apply(exhausted.state, user(exhausted.state, 'change', 'extend', { budgetTokens: 200 }))
    expect(extended.state.goal).toMatchObject({ status: 'paused', usedTokens: 105, budgetTokens: 200 })
    const resumed = apply(extended.state, user(extended.state, 'resume', 'resume-now'))
    const edited = apply(resumed.state, user(resumed.state, 'change', 'remove-limit', { budgetTokens: null }))
    expect(edited.state.goal).toMatchObject({ status: 'active', usedTokens: 105, budgetTokens: null })
  })

  it('preserves an explicit pause through late accounting and accepts verified completion at the budget', () => {
    const started = apply(empty(), create({ budgetTokens: 50 })).state
    const paused = apply(started, user(started, 'pause', 'stop-to-review')).state
    const atBudget = apply(paused, usage(paused, 'prior-work', 50)).state
    expect(atBudget.goal.status).toBe('paused')
    expect(transitionSessionGoal(atBudget, user(atBudget, 'resume', 'resume'))).toEqual({
      kind: 'rejected',
      reason: 'budget-exhausted',
    })

    const proof = ['Offline command returned zero in the packaged build']
    const complete = apply(atBudget, user(atBudget, 'complete', 'done', { evidence: proof })).state
    const late = apply(complete, usage(complete, 'prior-cleanup-work', 5)).state
    expect(late.goal).toMatchObject({
      status: 'complete',
      usedTokens: 55,
      completion: { evidence: proof, revision: 4 },
    })
  })

  it('recovers after a lost acknowledgement without reapplying old commands', () => {
    const started = apply(empty(), create())
    const pauseCommand = user(started.state, 'pause', 'pause-with-lost-ack')
    const paused = apply(started.state, pauseCommand)
    const resumed = apply(paused.state, user(paused.state, 'resume', 'resume-after-review'))
    const events = JSON.parse(JSON.stringify([started.event, paused.event, resumed.event, paused.event]))
    expect(events[0]).toEqual(started.event)
    const restored = replaySessionGoal(sessionId, events)
    expect(Object.keys(restored)).toEqual(['sessionId', 'goal'])
    expect(restored.goal).toEqual(resumed.state.goal)
    expect(transitionSessionGoal(restored, pauseCommand)).toEqual({ kind: 'duplicate', revision: 2 })
    expect(transitionSessionGoal(restored, { ...pauseCommand, expected: restored.goal.ref })).toEqual({
      kind: 'rejected',
      reason: 'command-conflict',
    })
    const liveResume = apply(restored, user(restored, 'resume', 'resume-after-restart'))
    expect(liveResume.state.goal.ref.revision).toBe(4)
  })

  it('rejects unfinished replacement and starts a fresh goal only against the current completed ref', () => {
    const started = apply(empty(), create()).state
    expect(transitionSessionGoal(started, create({ expected: started.goal.ref, commandId: 'new' }))).toEqual({
      kind: 'rejected',
      reason: 'unfinished-goal',
    })
    const completed = apply(
      started,
      user(started, 'complete', 'done', { evidence: ['Package check passed'] }),
    ).state
    const next = apply(
      completed,
      create({
        expected: completed.goal.ref,
        objective: 'Review the changelog',
        commandId: 'next',
      }),
    ).state
    expect(next.goal).toEqual({
      ref: { sessionId, id: 'next', revision: 3 },
      objective: 'Review the changelog',
      status: 'active',
      budgetTokens: null,
      usedTokens: 0,
    })
    expect(completed.goal.completion.evidence).toEqual(['Package check passed'])
    expect(transitionSessionGoal(next, usage(completed, 'stale-ledger', 1))).toEqual({
      kind: 'rejected',
      reason: 'stale-ref',
    })
  })

  it('rejects corrupt, missing and conflicting journal records', () => {
    const started = apply(empty(), create())
    const paused = apply(started.state, user(started.state, 'pause', 'pause'))
    expect(() => replaySessionGoal(sessionId, [{ ...started.event, sessionId: 'another' }])).toThrow(
      'event envelope',
    )
    expect(() => replaySessionGoal(sessionId, [{ ...started.event, revision: 2 }])).toThrow('Out-of-order')
    expect(() => replaySessionGoal(sessionId, [paused.event])).toThrow('stale-ref')
    expect(() =>
      replaySessionGoal(sessionId, [
        started.event,
        paused.event,
        { ...paused.event, command: { ...paused.event.command, type: 'resume' } },
      ]),
    ).toThrow('Conflicting')
    expect(() =>
      replaySessionGoal(sessionId, [
        started.event,
        { ...paused.event, command: { ...paused.event.command, actor: 'host' } },
      ]),
    ).toThrow('event command')
  })

  it('validates agreed budget amounts and avoids overflow in token accounting', () => {
    const initial = empty()
    for (const budgetTokens of [0, -1, 1.5, Infinity, null]) {
      expect(transitionSessionGoal(initial, create({ budgetTokens }))).toEqual({
        kind: 'rejected',
        reason: 'invalid-command',
      })
    }
    const started = apply(initial, create()).state
    const counted = apply(started, usage(started, 'large-ledger', Number.MAX_SAFE_INTEGER)).state
    expect(transitionSessionGoal(counted, usage(counted, 'overflow', 1))).toEqual({
      kind: 'rejected',
      reason: 'overflow',
    })
    expect(transitionSessionGoal(counted, usage(counted, 'invalid', -1))).toEqual({
      kind: 'rejected',
      reason: 'invalid-command',
    })
  })
})
