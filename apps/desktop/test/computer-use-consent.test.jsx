import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ComputerUseConsent } from '../src/ComputerUseConsent.jsx'

let dom, root
beforeEach(async () => {
  dom = new JSDOM('<div id="app"></div>', { url: 'https://consent.test/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.getElementById('app'))
})
afterEach(async () => {
  try {
    await act(async () => root?.unmount())
  } finally {
    dom.window.close()
    vi.unstubAllGlobals()
  }
})
const render = (element) => act(async () => root.render(element))
const dialog = () => document.querySelector('[role="dialog"]')
const buttons = () => [...document.querySelectorAll('button')]
const button = (name) => buttons().find((el) => el.textContent.trim() === name)
const click = (name) =>
  act(async () => {
    const el = button(name)
    expect(el, 'Missing button ' + name).toBeDefined()
    el.click()
  })

function bridgeFor(handlers = {}) {
  const listeners = new Set()
  const calls = []
  return {
    calls,
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    emit(notice) {
      return act(async () => {
        for (const listener of [...listeners]) listener(notice)
      })
    },
    async request(method, params) {
      calls.push({ method, params })
      if (Object.hasOwn(handlers, method)) return handlers[method](params)
      if (method === 'computer-use/pending') return { items: [] }
      if (method === 'computer-use/answer') return { requestId: params.requestId }
      throw Error('Unexpected request ' + method)
    },
  }
}

const item = Object.freeze({
  requestId: 'request-1',
  sessionId: 'session-1',
  name: 'Demo App',
  executablePaths: ['C:\\fixture\\demo.exe'],
  readOnly: true,
})

it('renders a clear read-only warning and sends the chosen decision for the matching request', async () => {
  let resolveAnswer
  const bridge = bridgeFor({
    'computer-use/answer': () =>
      new Promise((resolve) => {
        resolveAnswer = resolve
      }),
  })
  await render(<ComputerUseConsent bridge={bridge} />)
  expect(bridge.calls).toContainEqual({ method: 'computer-use/pending', params: undefined })
  expect(dialog()).toBeNull()

  await bridge.emit({ type: 'computer-use/pending', sessionId: 'session-1', requestId: 'request-1', item })
  expect(dialog()).not.toBeNull()
  const text = dialog().textContent
  expect(text).toContain('Demo App')
  expect(text).toContain('C:\\fixture\\demo.exe')
  expect(text).toContain('唯讀觀察與截圖')
  expect(text).toContain('螢幕截圖傳送給模型')
  expect(text).toContain('敏感畫面內容')
  expect(text).toContain('仍不能點擊、輸入、啟動或切換應用')
  expect(text).not.toContain('不會取得畫面截圖')
  for (const label of ['允許此次會話', '一律允許此應用', '拒絕', '一律拒絕此應用', '取消']) {
    expect(button(label), label).toBeDefined()
  }

  await click('一律允許此應用')
  expect(bridge.calls.at(-1)).toEqual({
    method: 'computer-use/answer',
    params: { requestId: 'request-1', sessionId: 'session-1', decision: 'allow-always' },
  })
  // No second answer can be sent while the first is in flight.
  expect(buttons().every((el) => el.disabled)).toBe(true)
  await click('允許此次會話')
  expect(bridge.calls.filter((call) => call.method === 'computer-use/answer')).toHaveLength(1)

  await act(async () => resolveAnswer({ requestId: 'request-1' }))
  expect(dialog()).toBeNull()
})

it('maps each remaining button to its exact decision literal', async () => {
  for (const [label, decision] of [
    ['允許此次會話', 'allow'],
    ['拒絕', 'deny'],
    ['一律拒絕此應用', 'deny-always'],
    ['取消', 'dismissed'],
  ]) {
    const bridge = bridgeFor()
    await render(<ComputerUseConsent bridge={bridge} />)
    await bridge.emit({ type: 'computer-use/pending', sessionId: 'session-1', requestId: 'request-1', item })
    await click(label)
    expect(bridge.calls.filter((call) => call.method === 'computer-use/answer').at(-1)?.params).toEqual({
      requestId: 'request-1',
      sessionId: 'session-1',
      decision,
    })
    expect(dialog()).toBeNull()
  }
})

it('replays pending prompts on mount, clears them on a null notice, and reports failed answers', async () => {
  let answerError = false
  let pendingItems = [item]
  const bridge = bridgeFor({
    'computer-use/pending': () => ({ items: pendingItems }),
    'computer-use/answer': ({ requestId }) => {
      if (answerError) {
        pendingItems = []
        throw Error('This computer-use request is no longer pending.')
      }
      pendingItems = []
      return { requestId }
    },
  })
  await render(<ComputerUseConsent bridge={bridge} />)
  expect(dialog().textContent).toContain('Demo App')
  // A replay after remount still shows the same prompt without auto-allowing.
  await render(<ComputerUseConsent bridge={bridge} />)
  expect(dialog()).not.toBeNull()

  answerError = true
  await click('拒絕')
  // The refresh showed no pending items, so the stale prompt is gone.
  expect(dialog()).toBeNull()
  expect(document.querySelector('.neo-computer-consent-error').textContent).toContain('no longer pending')

  pendingItems = [item]
  await bridge.emit({ type: 'computer-use/pending', sessionId: 'session-1', requestId: 'request-1', item })
  expect(dialog()).not.toBeNull()
  await bridge.emit({ type: 'computer-use/pending', sessionId: 'session-1', requestId: 'request-1', item: null })
  expect(dialog()).toBeNull()
  expect(document.querySelector('.neo-computer-consent-error')).toBeNull()
})

it('keeps focus off approval, isolates shortcuts and dismisses only the current prompt with Escape', async () => {
  const original = document.body.appendChild(document.createElement('input'))
  original.focus()
  const bridge = bridgeFor({
    'computer-use/pending': () => ({ items: [item, { kind: 'system-input', requestId: 'r2', sessionId: 's2' }] }),
  })
  await render(<ComputerUseConsent bridge={bridge} />)
  const shortcut = vi.fn()
  window.addEventListener('keydown', shortcut)
  const key = (key, init) => act(async () => {
    document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', {
      key, bubbles: true, cancelable: true, ...init,
    }))
  })
  const body = dialog().querySelector('.neo-permission-body')
  expect(dialog().matches('dialog[open]')).toBe(true)
  expect(document.activeElement).toBe(body)
  expect(body.contains(dialog().querySelector('h3'))).toBe(true)
  expect(body.contains(dialog().querySelector('footer'))).toBe(false)
  await key('Enter')
  await key('r', { ctrlKey: true, altKey: true })
  await key('Escape', { isComposing: true })
  expect(shortcut).not.toHaveBeenCalled()
  expect(bridge.calls).toHaveLength(1)
  button('允許此次會話').focus()
  await key('Escape')
  expect(document.activeElement).toBe(dialog().querySelector('.neo-permission-body'))
  expect(document.activeElement).not.toBe(body)
  expect(dialog().textContent).toContain('s2')
  await key('Escape', { repeat: true })
  expect(bridge.calls.slice(1)).toEqual([
    { method: 'computer-use/answer', params: { requestId: item.requestId, sessionId: item.sessionId, decision: 'dismissed' } },
  ])
  await act(async () => {
    const cancel = new window.Event('cancel', { cancelable: true })
    dialog().dispatchEvent(cancel)
    expect(cancel.defaultPrevented).toBe(true)
  })
  expect(bridge.calls.at(-1).params).toEqual({ requestId: 'r2', sessionId: 's2', decision: 'dismissed' })
  expect(dialog()).toBeNull()
  expect(document.activeElement).toBe(original)
})

it('does not lose live notices or revive a cancelled request when the pending snapshot arrives late', async () => {
  let finish
  const bridge = bridgeFor({ 'computer-use/pending': () => new Promise((resolve) => { finish = resolve }) })
  await render(<ComputerUseConsent bridge={bridge} />)
  await bridge.emit({ type: 'computer-use/pending', requestId: item.requestId, item: null })
  const next = { ...item, name: 'New app', requestId: 'next', sessionId: 'new-session' }
  await bridge.emit({ type: 'computer-use/pending', item: next })
  await act(async () => finish({ items: [item] }))
  expect(dialog().querySelector('h3').textContent).toContain('New app')
  await click('拒絕')
  expect(bridge.calls.at(-1).params).toEqual({ requestId: 'next', sessionId: 'new-session', decision: 'deny' })
  expect(dialog()).toBeNull()
})

it('renders the system-input session prompt with only session-only system decisions', async () => {
  const bridge = bridgeFor()
  await render(<ComputerUseConsent bridge={bridge} />)
  await bridge.emit({
    type: 'computer-use/pending',
    sessionId: 'session-1',
    requestId: 'system-1',
    item: { kind: 'system-input', requestId: 'system-1', sessionId: 'session-1' },
  })
  const text = dialog().textContent
  expect(text).toContain('允許模型在這段會話中控制滑鼠和鍵盤嗎？')
  expect(text).toContain('滑鼠和鍵盤')
  expect(text).toContain('點擊')
  expect(text).toContain('拖曳')
  expect(text).toContain('捲動')
  expect(text).toContain('輸入文字')
  expect(text).toContain('按下按鍵')
  expect(text).toContain('UI Automation')
  expect(text).toContain('改動前景應用程式')
  expect(text).toContain('把資料送出')
  expect(text).toContain('不再只是唯讀觀察')
  expect(text).toContain('操作前會先等待你停止使用滑鼠和鍵盤')
  expect(text).not.toContain('逐次請你確認')
  expect(text).toContain('不會保存')
  expect(buttons().map((el) => el.textContent.trim())).toEqual(['允許此次會話', '拒絕', '取消'])
  expect(text).not.toContain('一律允許')
  await click('允許此次會話')
  expect(bridge.calls.filter((call) => call.method === 'computer-use/answer')).toEqual([
    {
      method: 'computer-use/answer',
      params: { requestId: 'system-1', sessionId: 'session-1', decision: 'granted' },
    },
  ])
  expect(dialog()).toBeNull()
})

it.each([
  ['允許此次會話', 'granted'],
  ['拒絕', 'denied'],
  ['取消', 'dismissed'],
])('maps the system-input button %s to %s without any always-allow decision', async (label, decision) => {
  const bridge = bridgeFor()
  await render(<ComputerUseConsent bridge={bridge} />)
  await bridge.emit({
    type: 'computer-use/pending',
    sessionId: 'session-1',
    requestId: 'system-2',
    item: { kind: 'system-input', requestId: 'system-2', sessionId: 'session-1' },
  })
  await click(label)
  expect(bridge.calls.filter((call) => call.method === 'computer-use/answer').at(-1)?.params).toEqual({
    requestId: 'system-2',
    sessionId: 'session-1',
    decision,
  })
  expect(dialog()).toBeNull()
})

it('renders stronger screenshot-and-control wording for a controlled application request', async () => {
  const bridge = bridgeFor()
  await render(<ComputerUseConsent bridge={bridge} />)
  await bridge.emit({
    type: 'computer-use/pending',
    sessionId: 'session-1',
    requestId: 'control-app-1',
    item: {
      kind: 'application',
      mode: 'control',
      requestId: 'control-app-1',
      sessionId: 'session-1',
      name: 'Demo App',
      executablePaths: ['C:\\fixture\\demo.exe'],
      readOnly: false,
    },
  })
  const text = dialog().textContent
  expect(text).toContain('Demo App')
  expect(text).toContain('C:\\fixture\\demo.exe')
  expect(text).toContain('截圖')
  expect(text).toContain('控制滑鼠、鍵盤與 UI Automation')
  expect(text).toContain('不再只是唯讀觀察')
  expect(text).toContain('把資料送出')
  expect(text).toContain('系統輸入')
  expect(text).toContain('另行取得本次會話的系統輸入授權')
  expect(text).not.toContain('逐次請你確認')
  expect(text).toContain('控制授權檔')
  expect(text).toContain('與唯讀觀察分開保存')
  for (const label of ['允許此次會話', '一律允許此應用', '拒絕', '一律拒絕此應用', '取消']) {
    expect(button(label), label).toBeDefined()
  }
  await click('一律允許此應用')
  expect(bridge.calls.filter((call) => call.method === 'computer-use/answer').at(-1)?.params).toEqual({
    requestId: 'control-app-1',
    sessionId: 'session-1',
    decision: 'allow-always',
  })
  expect(dialog()).toBeNull()
})
