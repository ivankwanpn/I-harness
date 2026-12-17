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
