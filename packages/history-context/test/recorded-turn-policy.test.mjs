import { expect, it } from 'vitest'
import { readRecordedTurnEvidence } from '@ih-neo/history-context'

const turn = { inputId: 'active', start: 2 }
const scope = {
  ...turn,
  throughRevision: 14,
  step: 14,
  coveredBatches: 2,
  coveredCalls: 3,
  coveredErrors: 1,
}
const first = { request: 3, callId: 'a' }
const second = { request: 3, callId: 'b' }
const last = { request: 11, callId: 'a' }
const request = (...ids) => ({
  type: 'tool/request',
  text: 'Inspect',
  calls: ids.map((id) => ({ id, name: 'inspect', argumentsJson: '{}' })),
})
const change = (previousRevision, policy, call) => ({
  type: 'turn/approval-policy',
  previousRevision,
  policy,
  ...(call && { call }),
})
const facts = {
  3: request('a', 'b'),
  4: change(2, 'ask-all', { ...first, phase: 'dispatched' }),
  5: { type: 'tool/result', ...first, content: 'first result' },
  6: change(4, 'scoped', { ...second, phase: 'pending' }),
  7: { type: 'tool/approval', ...second, decision: 'deny', policy: 'scoped', source: 'responder' },
  8: change(6, 'ask-changes'),
  9: { type: 'tool/result', ...second, content: 'denied', errorCode: 'TOOL_APPROVAL_DENIED' },
  10: change(8, 'scoped'),
  11: request('a'),
  12: { type: 'tool/approval', ...last, decision: 'allow', policy: 'scoped', source: 'policy' },
  13: change(10, 'ask-all'),
  14: { type: 'tool/result', ...last, content: 'last result' },
}
const list = { kind: 'list', fromBatch: 1, throughBatch: 2 }
const mismatch = { kind: 'unavailable', reason: 'record-mismatch' }

function evidence(query, overrides = {}, counts = {}) {
  const entryAt = (revision) => {
    const fact =
      revision === turn.start
        ? { type: 'turn/start', inputId: turn.inputId }
        : { ...turn, ...facts[revision], ...overrides[revision] }
    return { record: { revision, fact } }
  }
  return readRecordedTurnEvidence({ ...scope, ...counts }, entryAt, query)
}

it('keeps dispatched and pending calls paired across policy changes without exposing controls', () => {
  expect(evidence(list).records).toEqual([
    { ...first, batch: 1, resultRevision: 5, tool: 'inspect', isError: false },
    {
      ...second,
      batch: 1,
      resultRevision: 9,
      tool: 'inspect',
      isError: true,
      errorCode: 'TOOL_APPROVAL_DENIED',
    },
    { ...last, batch: 2, resultRevision: 14, tool: 'inspect', isError: false },
  ])
  expect(evidence({ kind: 'read', ...first, field: 'result' })).toMatchObject({ text: 'first result' })
  expect(evidence({ kind: 'read', ...last, field: 'result' })).toMatchObject({ text: 'last result' })
  expect(evidence({ kind: 'read', request: 4, field: 'assistant' })).toEqual({
    kind: 'unavailable',
    reason: 'out-of-range',
  })
})

it('preserves a denial across a policy change and still checks coverage before returning a page', () => {
  const page = { ...list, limit: 1 }
  expect(evidence(page, { 9: { errorCode: 'TOOL_FAILED' } })).toEqual(mismatch)
  for (const counts of [{ coveredBatches: 3 }, { coveredCalls: 4 }, { coveredErrors: 2 }])
    expect(evidence(page, {}, counts)).toEqual(mismatch)
})

it('rejects a policy change from another input or start even after the selected result', () => {
  const query = { kind: 'read', ...first, field: 'result' }
  expect(evidence(query, { 6: { inputId: 'other' } })).toEqual(mismatch)
  expect(evidence(query, { 10: { start: 1 } })).toEqual(mismatch)
})
