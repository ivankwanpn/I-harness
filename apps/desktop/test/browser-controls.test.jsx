import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ManualBrowser } from '../src/ManualBrowser.jsx'

const url = 'https://demo.test/docs'
const page = { url, canBack: true, loading: false }
const config = { sessionId: 'a', id: 'browser-a' }
const element = selector => document.querySelector(selector)
const button = label => element('button[aria-label="' + label + '"]')
const address = () => element('.neo-browser-bar input')
const field = () => element('.neo-browser-find input')
const count = () => element('.neo-browser-find [role=status]')?.textContent
const click = node => act(async () => node.click())
const tick = (ms = 1) => act(async () => vi.advanceTimersByTimeAsync(ms))
const key = (target, key, extra) => act(async () => {
  target.dispatchEvent(new window.KeyboardEvent('keydown', { key, cancelable: true, bubbles: true, ...extra }))
})
const type = (target, value) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(target, value)
  target.dispatchEvent(new window.Event('input', { bubbles: true }))
})
let root, bridge, listeners, openLink, returnToChat
const mount = (props = {}) => act(async () => root.render(
  <ManualBrowser bridge={bridge} openLink={openLink} returnToChat={returnToChat}
    key={props.id ?? config.id} {...config} {...props} />,
))
const calls = kind => bridge.request.mock.calls.filter(([method]) => method === kind).map(([, params]) => params)
const event = (data) => act(async () => {
  for (const fn of listeners) fn({ type: 'browser/shortcut', ...calls('browser/attach').at(-1), ...data })
})

it('drops delayed tab shortcuts after a remount or while a dialog covers the page', async () => {
  const onTabAction = vi.fn()
  await mount({ onTabAction })
  const first = calls('browser/attach').at(-1)
  await mount({ id: 'another', onTabAction })
  await mount({ onTabAction })
  expect(calls('browser/attach').at(-1).mount).not.toBe(first.mount)
  for (const action of ['new', 'close', 'reopen']) await event({ ...first, action })
  await mount({ onTabAction, covered: true })
  await event({ action: 'close' })
  expect(onTabAction).not.toHaveBeenCalled()
  await mount({ onTabAction })
  for (const action of ['new', 'close', 'reopen']) await event({ action })
  expect(onTabAction.mock.calls).toEqual([['new'], ['close'], ['reopen']])
})

beforeEach(async () => {
  const { window } = new JSDOM('<main></main><input id="outside"><dialog></dialog>', { url: 'https://app.test/' })
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('MutationObserver', window.MutationObserver)
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.stubGlobal('requestAnimationFrame', fn => setTimeout(fn, 1))
  vi.stubGlobal('cancelAnimationFrame', clearTimeout)
  window.HTMLElement.prototype.getBoundingClientRect = () => ({
    left: 20, top: field() ? 120 : 80, width: 300, height: field() ? 200 : 240,
  })
  const { createRoot } = await import('react-dom/client')
  root = createRoot(element('main'))
  openLink = vi.fn()
  returnToChat = vi.fn()
  listeners = new Set()
  bridge = {
    request: vi.fn(async (method, options) => {
      if (method === 'browser/attach') return page
      if (method === 'browser/navigate' && options.url === 'invalid') throw Error('Invalid URL')
    }),
    onEvent: fn => { listeners.add(fn); return () => listeners.delete(fn) },
  }
})
afterEach(async () => {
  try {
    await act(async () => root.unmount())
    expect(listeners.size).toBe(0)
    expect(window.localStorage.length).toBe(0)
  } finally {
    vi.useRealTimers()
    window.close()
    vi.unstubAllGlobals()
  }
})

it('only opens or copies a confirmed address on an explicit action, and allows correction of a refused draft', async () => {
  await mount()
  await event({ action: 'address' })
  expect(document.activeElement).toBe(address())
  expect(address().selectionEnd).toBe(url.length)
  expect(calls('window/open-url')).toEqual([])
  await click(button('複製網址'))
  expect(calls('window/copy-text')).toEqual([{ text: url }])
  await click(button('在系統瀏覽器開啟'))
  expect(calls('window/open-url')).toEqual([{ url, sessionId: 'a' }])
  await type(address(), 'invalid')
  await act(async () => address().form.requestSubmit())
  expect(element('[role=alert]').textContent).toContain('Invalid URL')
  expect(address().value).toBe('invalid')
  expect(button('在系統瀏覽器開啟').disabled).toBe(true)
  await type(address(), 'localhost:3000')
  await act(async () => address().form.requestSubmit())
  expect(calls('browser/navigate').at(-1)).toMatchObject({ url: 'localhost:3000', typed: true })
  await key(address(), 'r', { ctrlKey: true })
  expect(calls('browser/reload')).toHaveLength(1)
  await event({ type: 'browser/state', state: { ...page, loading: true } })
  await click(button('停止載入'))
  expect(calls('browser/stop')).toHaveLength(1)
  await event({ action: 'link', url })
  await event({ action: 'link', url, mount: 'old' })
  await event({ action: 'link', url, sessionId: 'wrong' })
  expect(openLink).toHaveBeenCalledExactlyOnceWith(url)
  await click(button('回到對話'))
  expect(returnToChat).toHaveBeenCalledOnce()
  expect(calls('browser/close')).toEqual([])
})

it('finds inside the active page only and discards out-of-order, closed or replaced search results', async () => {
  await mount()
  await key(element('#outside'), 'f', { ctrlKey: true })
  await key(address(), 'f', { ctrlKey: true, isComposing: true })
  expect(field()).toBeNull()
  await key(address(), 'f', { ctrlKey: true })
  expect(document.activeElement).toBe(field())
  expect(calls('browser/show').at(-1).bounds.y).toBe(120)
  await type(field(), 'old')
  await type(field(), 'needle')
  await tick(150)
  expect(calls('browser/find')).toHaveLength(1)
  const first = calls('browser/find')[0]
  expect(first).toMatchObject({ query: 'needle', forward: true })
  const report = { type: 'browser/found', token: first.token, active: 1, total: 3 }
  await event(report)
  expect(count()).toBe('1 / 3')
  await key(field(), 'F3')
  const next = calls('browser/find').at(-1)
  expect(next.token).not.toBe(first.token)
  await event({ ...report, token: next.token, active: 2 })
  await event(report)
  expect(count()).toBe('2 / 3')
  await key(field(), 'F3', { shiftKey: true })
  expect(calls('browser/find').at(-1).forward).toBe(false)
  await key(field(), 'Escape')
  expect(field()).toBeNull()
  expect(document.activeElement).toBe(button('在網頁中尋找'))
  expect(calls('browser/stop-find')).toHaveLength(1)
  await event({ action: 'find' })
  await event(report)
  expect(count()).toBe('')
  await key(field(), 'Escape')
  expect(calls('browser/focus')).toHaveLength(1)
  await event({ action: 'find' })
  await type(field(), 'pending')
  await event({ type: 'browser/state', state: { ...page, navigation: 2 } })
  expect(field()).toBeNull()
  await event({ action: 'find' })
  await type(field(), 'switched')
  await mount({ id: 'browser-b' })
  await tick(200)
  expect(calls('browser/find')).toHaveLength(3)
  expect(calls('browser/detach')).toHaveLength(1)
  expect(field()).toBeNull()
})

it('hides the guest for native dialogs opened by attribute and rejects shortcuts while an overlay is up', async () => {
  await mount()
  const shown = () => bridge.request.mock.calls.filter(([k]) => /browser\/(show|hide)/.test(k)).at(-1)[0]
  expect(shown()).toBe('browser/show')
  await act(async () => { element('dialog').open = true })
  await tick()
  expect(shown()).toBe('browser/hide')
  await event({ action: 'find' })
  await event({ action: 'link', url })
  expect(field()).toBeNull()
  expect(openLink).not.toHaveBeenCalled()
  await act(async () => { element('dialog').open = false })
  await tick()
  expect(shown()).toBe('browser/show')
  await mount({ covered: true })
  expect(shown()).toBe('browser/hide')
})
