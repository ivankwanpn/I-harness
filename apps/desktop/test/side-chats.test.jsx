import React, { act } from 'react'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { JSDOM } from 'jsdom'
import { asideReplyId } from '@ih-neo/core'
import { SideQuestionList, SideQuestionPage } from '../src/SideQuestions.jsx'
import { sideAnchor, sideChats, sideTab } from '../src/side-chat.mjs'
import { sidebarTabs } from '../src/sidebar-tabs.mjs'
import { conversationDrafts } from '../src/composer-recovery.mjs'
import { applyNotice } from '../src/view.mjs'

vi.mock('../build/retained.mjs', () => ({ listenForegroundEscape: () => () => {} }))
const choices = [
  { profile: 'north', model: 'cedar', label: 'Cedar', reasoningEfforts: ['high', 'max'] },
  { profile: 'south', model: 'elm', label: 'Elm', reasoningEfforts: ['high', 'max'] },
]
const parentModel = { profile: 'north', model: 'cedar', reasoningEffort: 'high' }
const birth = 'f'.repeat(64)
const view = { sessionId: 'demo', birth, live: { start: 2, inputId: 'active' }, asides: [] }
const a = { asideId: 'one', text: 'private topic A', answer: 'private answer A', status: 'completed', admitted: 3 }
const b = { asideId: 'two', text: 'private topic B', preview: 'in flight', status: 'asking', admitted: 6, listening: true }
const reply = { ...a, asideId: asideReplyId('one', 'next'), text: 'follow up', answer: 'later', admitted: 9 }
const A = sideTab(birth, 'one')
const B = sideTab(birth, 'two')
let root, store, bridge
const render = element => act(async () => root.render(element))
const find = selector => document.querySelector(selector)
const click = selector => act(async () => find(selector).click())
const show = (key, asides, extra = {}) => {
  store.show(key)
  const current = { ...view, asides, ...extra }
  return render(<SideQuestionPage key={key} page={key} view={current} store={store}
    chat={sideChats(current).find(c => c.key === key)} bridge={bridge}
    choices={extra.choices ?? choices} parentModel={parentModel} />)
}
const type = value => act(async () => {
  const t = find('.neo-side-chat textarea')
  Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set.call(t, value)
  t.dispatchEvent(new window.Event('input', { bubbles: true }))
})
beforeEach(async () => {
  const dom = new JSDOM('<main></main>', { url: 'https://local.test' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(find('main'))
  bridge = { deliver: vi.fn(), request: vi.fn(async () => ({})) }
  store = sidebarTabs(window.localStorage, 'test')
})
afterEach(async () => {
  await act(async () => root.unmount())
  window.close()
  vi.unstubAllGlobals()
})

it('keeps an attached retry in its page and never starts a countdown or an action on passive re-open', async () => {
  const live = { ...view.live, inputId: b.asideId }
  const original = { ...view, sequence: 1, pending: [], live, asides: [a, b] }
  const retry = { inputId: b.asideId, start: b.admitted, step: b.admitted, phase: 'waiting',
    httpStatus: 503, code: 'SERVER', retriesUsed: 1, maxRetries: 3, nextAttemptAt: Date.now() + 45000 }
  const after = (base, data) => applyNotice(base, { type: 'model/aside-retry-progress',
    sessionId: base.sessionId, sequence: base.sequence + 1, retry: data })
  expect(after(original, { ...retry, start: 2 }).asides).toEqual(original.asides)
  const waiting = after(original, retry)
  expect(waiting.retry).toBeUndefined()
  expect(waiting.asides[0]).toBe(a)
  await show(B, waiting.asides, { live })
  expect(find('.neo-retry-progress').textContent).toContain('第 2 / 3 次')
  expect(find('.neo-retry-progress').textContent).toContain('HTTP 503')
  expect(find('[role="timer"]')).toBeTruthy()
  await click('button[aria-label="停止旁問"]')
  expect(bridge.request).toHaveBeenCalledWith('cancelAside', { sessionId: view.sessionId, asideId: b.asideId })
  await show(B, [{ ...waiting.asides[1], listening: false }], { live: null })
  expect(find('.neo-retry-progress').textContent).toContain('僅供檢視')
  expect(find('[role="timer"]')).toBeNull()
  expect(find('button[aria-label="停止旁問"]')).toBeNull()
  expect(bridge.request).toHaveBeenCalledTimes(1)
  expect(bridge.deliver).not.toHaveBeenCalled()
  await show(B, after(waiting, { ...retry, phase: 'recovered' }).asides)
  expect(find('.neo-retry-progress')).toBeNull()
})

it('orders independent side chats by their latest question, keeps each locator stable and stores no content in tabs', async () => {
  const chats = sideChats({ ...view, asides: [a, b, reply] })
  expect(chats.map(t => t.key)).toEqual([A, B])
  expect(chats[0].title).toBe(a.text)
  expect(sideTab(birth, reply.asideId)).toBe(A)
  expect(sideAnchor(A)).toEqual({ birth, id: 'one' })
  const open = vi.fn()
  await render(<SideQuestionList chats={chats} open={open} />)
  expect(document.body.textContent).not.toContain(a.answer)
  await click('.neo-job-rows button')
  expect(open).toHaveBeenCalledWith(A)
  await click('.neo-team-kicker button')
  expect(open).toHaveBeenLastCalledWith()

  await show(A, [a, b, reply])
  expect(document.body.textContent).toContain(a.answer)
  expect(document.body.textContent).toContain(reply.answer)
  expect(document.body.textContent).not.toContain(b.text)
  await type('private unsent draft')
  await show(B, [a, b, reply])
  expect(find('textarea').value).toBe('')
  expect(document.body.textContent).toContain(b.preview)
  await click('button[aria-label="停止旁問"]')
  expect(bridge.request).toHaveBeenCalledWith('cancelAside', { sessionId: 'demo', asideId: 'two' })
  store.close(A)
  await show(A, [a, b, reply])
  expect(find('textarea').value).toBe('private unsent draft')
  expect(window.localStorage.getItem('test')).not.toContain('private')
  expect(bridge.deliver).not.toHaveBeenCalled()
  await show(A, [a, b, reply], {birth: 'a'.repeat(64)})
  expect(find('textarea')).toBeNull()
})

it('only sends an explicit question, binds the original turn and preserves the same id on uncertain retries', async () => {
  await show(A, [a])
  await type('   ')
  expect(find('button[type=submit]').disabled).toBe(true)
  await type('Why?')
  bridge.deliver.mockRejectedValueOnce(Error('lost acknowledgement'))
    .mockImplementationOnce(async (_kind, payload) => ({
      ok: true, value: { ...payload, inputId: 'active', start: 2, status: 'asking' },
    }))
  await click('button[type=submit]')
  const first = bridge.deliver.mock.calls[0]
  expect(first[0]).toBe('aside')
  expect(first[1]).toMatchObject({sessionId: 'demo', text: 'Why?', attemptBirth: birth, ifStartedAt: 2})
  expect(sideTab(birth, first[1].asideId)).toBe(A)
  expect(find('textarea').value).toBe('Why?')
  await click('button[type=submit]')
  expect(bridge.deliver.mock.calls[1]).toEqual(first)
  expect(find('textarea').value).toBe('')
  expect(bridge.request).not.toHaveBeenCalled()
})

it('restores an unsent side question across recreated conversation tabs and only sends on the manual click', async () => {
  const drafts = conversationDrafts()
  const open = session => sidebarTabs(window.localStorage, session, drafts, 'this-workspace')
  store = open('demo')
  await show(A, [a])
  await type('Private question A')
  store = open('other')
  await show(B, [], { sessionId: 'other' })
  expect(find('textarea').value).toBe('')
  await type('Private question B')
  store = open('demo')
  await show(A, [a])
  expect(find('textarea').value).toBe('Private question A')
  expect(bridge.deliver).not.toHaveBeenCalled()
  bridge.deliver.mockImplementationOnce(async (_kind, payload) => ({
    ok: true, value: { ...payload, inputId: 'active', start: 2, status: 'asking' },
  }))
  await click('button[type=submit]')
  expect(bridge.deliver).toHaveBeenCalledTimes(1)
  expect(bridge.deliver.mock.calls[0][1]).toMatchObject({ sessionId: 'demo', text: 'Private question A' })
  store = open('other')
  await show(B, [], { sessionId: 'other' })
  expect(find('textarea').value).toBe('Private question B')
  store = open('demo')
  await show(A, [a])
  expect(find('textarea').value).toBe('')
  expect(bridge.deliver).toHaveBeenCalledTimes(1)
  for (const id of ['demo', 'other']) expect(window.localStorage.getItem(id)).not.toContain('Private question')
})

it('can draft on idle and refuses to redirect an expired side question into a new foreground turn', async () => {
  await show(B, [], { live: null })
  await type('Keep the draft')
  expect(find('button[type=submit]').disabled).toBe(true)
  await show(B, [])
  bridge.deliver.mockResolvedValueOnce({ok:false, error:{code:'ASIDE_NO_ACTIVE_TURN', message:'ended'}})
  await click('button[type=submit]')
  expect(bridge.deliver.mock.calls[0][0]).toBe('aside')
  expect(bridge.deliver.mock.calls[0][1].asideId).toBe('two')
  expect(find('textarea').value).toBe('Keep the draft')
  expect(find('[role=alert]').textContent).toBe('ended')
  expect(bridge.deliver).toHaveBeenCalledTimes(1)
})

it('keeps model and effort with one side chat, follows the main turn on reset and blocks stale routes', async () => {
  await show(A, [a])
  await click('.neo-aside-model')
  await click('#neo-aside-picker section:last-of-type button')
  await click('[aria-label="旁問思考強度"]')
  await click('#neo-aside-picker [data-option]:last-child')
  const selection = { profile: 'south', model: 'elm', reasoningEffort: 'max' }
  expect(store.sideChoice(A)).toEqual(selection)
  expect(find('.neo-aside-tools').textContent).toContain('ElmMax')
  await show(B, [a])
  expect(find('.neo-aside-tools').textContent).toContain('CedarHigh')
  await show(A, [a], { choices: [choices[0]] })
  await type('Which route?')
  expect(find('button[type=submit]').disabled).toBe(true)
  expect(find('[role=alert]').textContent).toContain('重新選擇')
  await show(A, [a])
  expect(bridge.deliver).not.toHaveBeenCalled()
  bridge.deliver.mockResolvedValue({ ok: false, error: { code: 'MODEL_CHOICE_UNAVAILABLE' } })
  await click('button[type=submit]')
  expect(bridge.deliver.mock.calls[0][1].selection).toEqual(selection)
  await click('[aria-label="跟隨主回合模型"]')
  expect(store.sideChoice(A)).toBeUndefined()
  expect(find('.neo-aside-tools').textContent).toContain('CedarHigh')
  await click('button[type=submit]')
  expect(bridge.deliver.mock.calls[1][1]).not.toHaveProperty('selection')
})
