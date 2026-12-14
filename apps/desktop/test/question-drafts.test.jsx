import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { QuestionCard } from '../src/QuestionCard.jsx'
import { createQuestionDrafts } from '../src/question-drafts.mjs'

const note = { id: 'note', label: '附註', question: '要加什麼附註？', options: [] }
const format = {
  id: 'format',
  label: '格式',
  question: '使用哪種格式？',
  options: [
    { id: 'txt', label: '文字', description: '純文字' },
    { id: 'csv', label: '表格', description: '方便統計' },
  ],
}
const batch = { token: 'token-a', requestId: 'request-a', questions: [note, format] }
const single = { ...batch, questions: [note] }
let root, dom, drafts, reply, touch
beforeEach(async () => {
  dom = new JSDOM('<div id="app"></div>', { url: 'https://example.invalid' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.getElementById('app'))
  drafts = createQuestionDrafts()
  reply = vi.fn()
  touch = vi.fn()
})
afterEach(async () => {
  try {
    await act(async () => root.unmount())
  } finally {
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

const render = (card) => act(async () => root.render(card))
const show = (id, item = batch, scope = 'workspace-a') =>
  render(
    <QuestionCard
      item={{ ...item, scope: { sessionId: id } }}
      sessionScope={scope}
      sessionId={id}
      drafts={drafts}
      reply={reply}
      touch={touch}
    />,
  )
const input = () => document.querySelector('input')
const next = () => document.querySelector('[aria-label="下一題"]')
const send = () => document.querySelector('.neo-question-send')
const choice = () => document.querySelectorAll('[aria-pressed]')[1]
const click = (button) => act(async () => button.click())
async function type(value) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input(), value)
    input().dispatchEvent(new window.Event('input', { bubbles: true }))
  })
}

it('restores text, option and current question on A → B → A without submitting or touching on return', async () => {
  await show('A', { ...batch, deadline: Date.now() + 60000 })
  await type('  保留空白  ')
  await click(next())
  await click(choice())
  await show('B')
  expect(input().value).toBe('')
  await type('另一個會話')
  touch.mockClear()
  const refreshed = { ...batch, deadline: Date.now() + 120000 }
  drafts.sync('workspace-a', 'A', refreshed)
  await show('A', refreshed)
  expect(document.querySelector('h3').textContent).toBe(format.question)
  expect(choice().getAttribute('aria-pressed')).toBe('true')
  expect(touch).not.toHaveBeenCalled()
  expect(reply).not.toHaveBeenCalled()
  await click(document.querySelector('[aria-label="上一題"]'))
  expect(input().value).toBe('  保留空白  ')
  await click(send())
  expect(reply).toHaveBeenCalledExactlyOnceWith(batch.token, {
    requestId: batch.requestId,
    status: 'answered',
    answers: [
      { questionId: 'note', kind: 'text', text: '  保留空白  ' },
      { questionId: 'format', kind: 'option', optionId: 'csv' },
    ],
  })
  await show('B')
  expect(input().value).toBe('另一個會話')
  await show('A')
  expect(input().value).toBe('')
  expect(send().disabled).toBe(true)
})

it('isolates identical session IDs and questions by workspace and window after full unmounts', async () => {
  const original = drafts
  await show('same')
  await type('專案甲')
  await render(null)
  await show('same', batch, 'workspace-b')
  expect(input().value).toBe('')
  await type('專案乙')
  drafts = createQuestionDrafts()
  await show('same', batch, 'workspace-b')
  expect(input().value).toBe('')
  await render(null)
  drafts = original
  await show('same')
  expect(input().value).toBe('專案甲')
  await show('same', batch, 'workspace-b')
  expect(input().value).toBe('專案乙')
  expect(window.localStorage.length + window.sessionStorage.length).toBe(0)
  expect(reply).not.toHaveBeenCalled()
})

it('waits for a confirmed session snapshot before clearing a background draft', async () => {
  await show('A')
  await type('等待重新載入')
  await render(null)
  drafts.sync('workspace-a', 'A', undefined)
  drafts.sync('workspace-a', 'A', { ...single, scope: { sessionId: 'B' } })
  drafts.sync('workspace-b', 'A', null)
  await show('A')
  expect(input().value).toBe('等待重新載入')
  await act(async () => drafts.sync('workspace-a', 'A', null))
  expect(input()).toBeNull()
  await render(null)
  await show('A')
  expect(input().value).toBe('')
})

it.each([
  ['token', { ...batch, token: 'token-b' }],
  ['request', { ...batch, requestId: 'request-b' }],
  ['question', { ...batch, questions: [{ ...note, question: '新的問題？' }, format] }],
  ['options', { ...batch, questions: [note, { ...format, options: [...format.options].reverse() }] }],
])('discards the old draft when the %s changes in place', async (_, replacement) => {
  await show('A')
  await type('舊內容')
  await click(next())
  await click(choice())
  await show('A', replacement)
  expect(input().value).toBe('')
  expect(send().disabled).toBe(true)
  await show('A')
  expect(input().value).toBe('')
  expect(reply).not.toHaveBeenCalled()
})

it('drops only the dismissed batch and sends no draft answers', async () => {
  await show('A')
  await type('尚未答完')
  await click(document.querySelector('.neo-skip'))
  expect(reply.mock.calls).toEqual([[batch.token, { requestId: batch.requestId, status: 'dismissed' }]])
  await render(null)
  await show('A')
  expect(input().value).toBe('')
})

it('forgets a resolved background question and handles a closed response on the visible card', async () => {
  await show('A', single)
  await type('逾時')
  await show('B', single)
  await type('已失效')
  drafts.sync('workspace-a', 'A', null)
  reply.mockRejectedValueOnce(Object.assign(Error('已結束'), { code: 'QUESTION_CLOSED' }))
  await click(send())
  expect(input()).toBeNull()
  await show('A', single)
  expect(input().value).toBe('')
  await show('B', single)
  expect(input().value).toBe('')
})

it('clears the draft when a touch reports expiry without trying to answer', async () => {
  const timed = { ...single, deadline: Date.now() + 60000 }
  touch.mockRejectedValueOnce(Object.assign(Error('已結束'), { code: 'QUESTION_CLOSED' }))
  await show('A', timed)
  await type('修改時逾時')
  expect(input()).toBeNull()
  await render(null)
  await show('A', timed)
  expect(input().value).toBe('')
  expect(reply).not.toHaveBeenCalled()
})

it('keeps an in-flight reply locked across visits and allows a manual retry after failure', async () => {
  const first = Promise.withResolvers()
  reply.mockReturnValueOnce(first.promise)
  await show('A', single)
  await type('等候確認')
  await click(send())
  await show('B')
  await show('A', single)
  expect(send().disabled).toBe(true)
  await act(async () => first.reject(Error('暫時失敗')))
  expect(input().value).toBe('等候確認')
  expect(send().disabled).toBe(false)
  expect(reply).toHaveBeenCalledTimes(1)
  await click(send())
  expect(reply).toHaveBeenCalledTimes(2)
})

it('ignores a late receipt for a replaced question', async () => {
  const first = Promise.withResolvers()
  reply.mockReturnValueOnce(first.promise)
  const replacement = { ...single, token: 'token-b' }
  await show('A', single)
  await type('第一筆')
  await click(send())
  await show('A', replacement)
  await type('第二筆')
  await render(null)
  await act(async () => first.resolve())
  await show('A', replacement)
  expect(input().value).toBe('第二筆')
})

it('keeps credential-like text and private answers out of the window draft', async () => {
  const item = { ...batch, questions: [note, { ...format, question: '請輸入密碼' }] }
  await show('A', item)
  await type('原始輸入')
  await type('password=fixture-only')
  await click(next())
  await type('不應保留')
  await render(null)
  await show('A', item)
  expect(input().value).toBe('')
  await click(document.querySelector('[aria-label="上一題"]'))
  expect(input().value).toBe('')
  expect(reply).not.toHaveBeenCalled()
})

it('supports an unscoped caller with only local input state and explicit submission', async () => {
  await render(<QuestionCard item={single} reply={reply} />)
  await type('  ')
  expect(send().disabled).toBe(true)
  await type('本次回覆')
  await click(send())
  expect(reply).toHaveBeenCalledTimes(1)
})
