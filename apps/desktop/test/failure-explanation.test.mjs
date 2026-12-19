import { expect, it } from 'vitest'
import { failureExplanation } from '../src/failure-message.mjs'
import { applyNotice, initialView, timelineRows } from '../src/view.mjs'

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
