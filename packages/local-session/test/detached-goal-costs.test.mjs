import { it, expect } from 'vitest'
import { hasOriginalJobDispatch, observeCommittedJobCharges, chargeEvent } from '../src/goal-run-store.mjs'
const round = 'r1',
  goalId = 'g1',
  sessionId = 'session',
  birth = 'original-birth',
  j = 'child'
const c = { sessionId, inputId: j, start: 1, step: 1, purpose: 'review' },
  key = JSON.stringify([sessionId, j, 1, 1, 'review'])
const receipt = {
  ...c,
  version: 1,
  outcome: 'end',
  attempts: [{ inputTokens: 15, cacheReadTokens: 8, inputTokenSemantics: 'includes-cache', outputTokens: 4 }],
}
const job = {
  kind: 'review',
  id: j,
  sessionId,
  birth,
  modelDispatch: true,
  parentCall: { inputId: round },
  usageReceipt: receipt,
}
it('shows verified attempts without completing or charging their missing dispatch twice', () => {
  const d = source()
  const pending = { ...receipt, outcome: 'retry-pending' }
  const observed = { ...job, usageReceipt: undefined, retryUsage: pending }
  const before = structuredClone(d)
  expect(observeCommittedJobCharges(d, [observed, observed])).toEqual({
    added: 1,
    usage: { knownTokens: 56, attempts: 3, partial: 0, missing: 1, complete: false },
  })
  expect(d).toEqual(before)
  expect(() => chargeEvent(d, round, pending)).toThrow(
    expect.objectContaining({ code: 'GOAL_USAGE_UNCONFIRMED' }),
  )
  const turn = { ...pending, purpose: 'turn', inputId: round }
  d.dispatches.clear()
  d.dispatches.set(JSON.stringify([sessionId, round, 1, 1, 'turn']), { ...turn, roundInput: round, goalId })
  expect(observeCommittedJobCharges(d, [], [turn, turn, { ...turn, sessionId: 'elsewhere' }])).toEqual({
    added: 1,
    usage: { knownTokens: 56, attempts: 3, partial: 0, missing: 1, complete: false },
  })
})
function source() {
  return {
    state: { goalId, runId: 'run1', sessionId, birth },
    dispatches: new Map([[key, { ...c, roundInput: round, goalId }]]),
    rounds: new Map([[round, { goalId }]]),
    costs: new Map(),
    totals: new Map([[goalId, { knownTokens: 37, attempts: 2, missing: 1, partial: 0 }]]),
  }
}
it('reads only known job dispatches for the original session, birth, round and current goal; no read mutates the ledger', () => {
  const d = source(),
    before = structuredClone(d)
  const bad = [
    { ...job, birth: 'other' },
    { ...job, id: 'other' },
    { ...job, sessionId: 'other' },
    { ...job, parentCall: { inputId: 'other' } },
    { ...job, modelDispatch: false },
    { ...job, usageReceipt: { ...receipt, step: 2 } },
  ]
  expect(observeCommittedJobCharges(d, bad)).toMatchObject({
    added: 0,
    usage: { knownTokens: 37, missing: 1 },
  })
  expect(observeCommittedJobCharges(d, [...bad, job, job])).toEqual({
    added: 1,
    usage: { knownTokens: 56, attempts: 3, partial: 0, missing: 0, complete: true },
  })
  expect(d).toEqual(before)
  d.state.goalId = 'a-new-goal'
  expect(hasOriginalJobDispatch(d, job, receipt)).toBe(false)
})
it('keeps unknown fields unknown and rejects conflicting originals while repeated receipts cannot charge twice', () => {
  const d = source(),
    partial = { ...receipt, attempts: [{ outputTokens: 4 }] },
    p = { ...job, usageReceipt: partial }
  expect(observeCommittedJobCharges(d, [p])).toMatchObject({
    usage: { complete: false, knownTokens: 41, partial: 1, missing: 0 },
  })
  expect(() => observeCommittedJobCharges(d, [job, p])).toThrow(
    expect.objectContaining({ code: 'GOAL_COST_CONFLICT' }),
  )
  d.costs.set(key, { digest: chargeEvent(d, round, receipt).digest })
  d.totals.set(goalId, { knownTokens: 56, attempts: 3, missing: 0, partial: 0 })
  expect(observeCommittedJobCharges(d, [job])).toMatchObject({
    added: 0,
    usage: { knownTokens: 56, attempts: 3 },
  })
})
