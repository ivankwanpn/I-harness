import { expect, it } from 'vitest'
import { failureExplanation } from '../src/failure-message.mjs'
import { applyNotice, initialView, timelineRows } from '../src/view.mjs'

const mismatch = 'MODEL_CONTINUATION_MISMATCH'
const explanation = '模型無法接續這個回合。已保留先前的工作紀錄。'
const turn = { inputId: 'question', start: 2 }
const fault = {
  type: 'fault', sessionId: 's', sequence: 5, component: 'model', code: mismatch, message: mismatch, ...turn,
}
function activeView() {
  const events = [
    { revision: 1, fact: { type: 'input/admitted', inputId: turn.inputId, text: 'Check the files' } },
    { revision: 2, fact: { type: 'turn/start', inputId: turn.inputId } },
    { revision: 3, fact: { type: 'tool/request', ...turn, text: '',
      calls: [{ id: 'ptc', name: 'run_code', argumentsPreview: '{}' }] } },
    { revision: 4, fact: { type: 'tool/result', ...turn, request: 3, callId: 'ptc',
      errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN', outputPreview: 'No confirmed result.' } },
  ]
  return initialView({ sessionId: 's', sequence: 4, events, pending: [{ ...turn, status: 'started' }],
    headRevision: 4, live: { ...turn, phase: 'requesting', step: 4 } })
}

it('shows a continuation mismatch on its turn only, without changing the preceding uncertain tool result', () => {
  const reported = applyNotice(activeView(), fault)
  expect(reported).toMatchObject({ sequence: 5, issue: null, live: turn })
  const failed = applyNotice(reported, { type: 'committed', sessionId: 's', sequence: 6,
    record: { revision: 5, fact: { type: 'turn/failed', ...turn, code: mismatch } } })
  expect(failed).toMatchObject({ sequence: 6, issue: null, live: null, pending: [] })
  const rows = timelineRows(failed.records)
  expect(rows.find(row => row.name === 'run_code')).toMatchObject({ waitState: 'unknown', resultReceived: true })
  expect(rows.filter(row => row.label === 'turn/failed')).toMatchObject([{
    inputId: turn.inputId, inputRevision: 1, seqs: [5], code: mismatch, title: explanation + ' · ' + mismatch,
  }])
  expect(timelineRows(failed.records, [], true)).toEqual(rows)
  const next = applyNotice(failed, { type: 'committed', sessionId: 's', sequence: 7,
    record: { revision: 6, fact: { type: 'input/admitted', inputId: 'next', text: 'Next request' } } })
  expect(next.issue).toBeNull()
  expect(next.pending).toMatchObject([{ inputId: 'next', status: 'queued' }])
  expect(applyNotice(next, { ...fault, sequence: 8, component: 'journal', code: 'WRITE_FAILED', message: 'WRITE_FAILED' }).issue)
    .toBe('WRITE_FAILED')
})

it('retains independent diagnostics when only one fault belongs to the active turn', () => {
  const current = { ...activeView(), issue: 'Earlier journal error' }
  expect(applyNotice(current, fault).issue).toBe(current.issue)
  for (const change of [
    { inputId: 'another' }, { start: 1 }, { inputId: undefined, start: undefined },
    { component: 'journal' }, { component: 'tool' }, { cleanupCode: 'CLEANUP_FAILED' },
  ]) {
    expect(applyNotice(current, { ...fault, ...change }).issue).toBe(explanation)
  }
  expect(applyNotice({ ...current, live: null }, fault).issue).toBe(explanation)
  expect(applyNotice({ ...current, live: { inputId: turn.inputId } }, { ...fault, start: undefined }).issue)
    .toBe(explanation)
  expect(applyNotice(current, { ...fault, message: 'Distinct details' }).issue).toBe(mismatch + ' · Distinct details')
  expect(applyNotice(current, { ...fault, code: 'QUOTA', message: 'QUOTA' }).issue).toBe(failureExplanation('QUOTA'))
  expect(applyNotice(current, { ...fault, sessionId: 'another' })).toBe(current)
})

it('explains known provider failure codes and leaves unknown codes alone', () => {
  expect(failureExplanation('QUOTA')).toBe('供應商額度不足。請查看供應商用量。')
  expect(failureExplanation('AUTH')).toBe('供應商拒絕授權。請檢查模型與提供商的憑證。')
  expect(failureExplanation('INVALID_API_KEY')).toBe('供應商拒絕授權。請檢查模型與提供商的憑證。')
  expect(failureExplanation('RATE_LIMIT')).toBe('供應商暫時限制請求。請稍後重試。')
  expect(failureExplanation('PROXY_UNAVAILABLE')).toContain('尚未送出')
  expect(failureExplanation('PROXY_REQUEST_FAILED')).toContain('先核對已收到的結果')
  expect(failureExplanation('PROXY_REQUEST_FAILED')).not.toContain('尚未送出')
  expect(failureExplanation('CONTEXT_WINDOW_EXCEEDED')).toContain('上下文上限')
  expect(failureExplanation('NOT_A_CODE')).toBeUndefined()
  expect(failureExplanation(undefined)).toBeUndefined()
})

it('shows the explanation instead of a bare fault code in the composer', () => {
  const view = initialView({ sessionId: 's', sequence: 0, events: [], pending: [], headRevision: 0, writable: false })
  const quota = { type: 'fault', sessionId: 's', sequence: 1, component: 'model', code: 'QUOTA', message: 'QUOTA' }
  expect(applyNotice(view, quota)).toMatchObject({ issue: '供應商額度不足。請查看供應商用量。' })
  // A distinct host explanation stays verbatim beside its code.
  expect(
    applyNotice(view, { ...quota, code: 'MODEL_NOT_CONFIGURED', message: '請先在工作台選擇模型。' }),
  ).toMatchObject({ issue: 'MODEL_NOT_CONFIGURED · 請先在工作台選擇模型。' })
  // Unknown codes still appear as they arrived.
  expect(applyNotice(view, { ...quota, code: 'CUSTOM_FAILURE', message: 'CUSTOM_FAILURE' })).toMatchObject({
    issue: 'CUSTOM_FAILURE',
  })
})

it('keeps the explanation on the persisted turn outcome after reopening', () => {
  const records = [
    { revision: 1, fact: { type: 'input/admitted', inputId: 'i', text: 'ask' } },
    { revision: 2, fact: { type: 'turn/start', inputId: 'i' } },
    { revision: 3, fact: { type: 'turn/failed', inputId: 'i', start: 2, code: 'QUOTA' } },
  ]
  const row = timelineRows(records).find((r) => r.id === 'outcome:3')
  expect(row).toMatchObject({ code: 'QUOTA', title: '供應商額度不足。請查看供應商用量。 · QUOTA' })
})

it('keeps the specific wording for codes with their own outcome message', () => {
  const records = [
    { revision: 1, fact: { type: 'input/admitted', inputId: 'i', text: 'ask' } },
    { revision: 2, fact: { type: 'turn/start', inputId: 'i' } },
    { revision: 3, fact: { type: 'turn/failed', inputId: 'i', start: 2, code: 'MODEL_TRUNCATED' } },
  ]
  expect(timelineRows(records).find((r) => r.id === 'outcome:3').title).toBe(
    '模型輸出遭截斷，這次回答未完成 · MODEL_TRUNCATED',
  )
})
