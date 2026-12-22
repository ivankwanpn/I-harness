import { expect, it } from 'vitest'
import { reportFromSnapshot } from '../src/session-diagnostics.mjs'

const turn = { inputId: 'original', start: 1 }
const progress = { ...turn, step: 4, phase: 'receiving' }
const facts = [
  { type: 'turn/start', inputId: turn.inputId },
  { type: 'tool/request', ...turn, calls: [{ id: 'write' }, { id: 'skipped' }] },
  { type: 'tool/result', ...turn, request: 2, callId: 'write', errorCode: 'TOOL_TIMEOUT_OUTCOME_UNKNOWN' },
  { type: 'tool/result', ...turn, request: 2, callId: 'skipped', errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH' },
]
const snapshot = {
  inputs: [{ ...turn, status: 'started' }],
  headRevision: facts.length,
  entryAt: revision => ({ record: { fact: facts[revision - 1] } }),
}

it('preserves an uncertain effect behind its skipped sibling without reviving an earlier model stage', () => {
  const report = owner => reportFromSnapshot(snapshot, { owner: owner && { sessionId: 'chat', ...owner } })
  const fault = 'tool-outcome-unconfirmed'
  const held = { active: 'outcome-unconfirmed', hold: 'held', fault, modelStage: 'unknown' }
  expect(report()).toMatchObject({ observer: 'journal-only', ...held })
  expect(report({ progress, unconfirmed: turn.inputId })).toMatchObject(held)
  expect(report({ progress: { ...progress, inputId: 'other' } })).toMatchObject(held)
  expect(report({ progress: { ...progress, start: 3 } })).toMatchObject(held)
  expect(report({ progress: { ...progress, step: 1 } }).modelStage).toBe('unknown')
  expect(report({ progress })).toMatchObject({
    observer: 'live', active: 'started', hold: 'none', fault, modelStage: 'receiving',
  })
})
