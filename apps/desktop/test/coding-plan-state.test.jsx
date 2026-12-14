import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { CodingPlansSettings } from '../src/ConnectionsSettings.jsx'
import { displayBridge } from '../src/display-bridge.mjs'

let dom, root
beforeEach(async () => {
  dom = new JSDOM('<div id="app"></div>', { url: 'http://127.0.0.1/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const fetch = vi.fn().mockRejectedValue(Error('Unexpected network request'))
  const open = vi.fn()
  vi.stubGlobal('fetch', fetch)
  window.fetch = fetch
  window.open = open
  onTestFinished(() => {
    expect(fetch).not.toHaveBeenCalled()
    expect(open).not.toHaveBeenCalled()
  })
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.getElementById('app'))
})

afterEach(async () => {
  try {
    await act(async () => root?.unmount())
  } finally {
    vi.useRealTimers()
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

const disconnected = {
  provider: 'openai-codex',
  status: 'disconnected',
  account: null,
  label: null,
  plan: null,
  windows: [],
  models: [],
}
const pending = { ...disconnected, status: 'pending', login: { code: 'DEMO-ONLY' } }
const connected = {
  ...disconnected,
  status: 'connected',
  account: 'c'.repeat(64),
  label: 'fixture@example.invalid',
  plan: 'Plus',
}
const button = (name) => [...document.querySelectorAll('button')].find((el) => el.textContent.trim() === name)
const focus = () => act(async () => window.dispatchEvent(new window.Event('focus')))

async function click(name) {
  const el = button(name)
  expect(el, 'Missing button ' + name).toBeDefined()
  expect(el.disabled).toBe(false)
  await act(async () => el.click())
}

async function mount(snapshot) {
  const listeners = new Set()
  const read = vi.fn().mockResolvedValue(snapshot)
  const navigate = vi.fn()
  const writes = []
  let reply
  // Also catch unexpected requests swallowed by the page or made during cleanup.
  onTestFinished(() => {
    expect(writes).toStrictEqual([])
    expect(navigate).not.toHaveBeenCalled()
  })
  const bridge = {
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async request(method, params) {
      if (method === 'coding-plans/read' && params === undefined) return structuredClone(await read())
      writes.push([method, structuredClone(params)])
      const result = reply
      reply = undefined
      if (result === undefined) throw Error('Unexpected bridge request ' + method)
      return structuredClone(await result)
    },
  }
  await act(async () => root.render(<CodingPlansSettings bridge={bridge} navigate={navigate} />))
  return {
    read,
    listeners,
    async change(name, params, result) {
      reply = result
      await click(name)
      expect(writes.splice(0)).toStrictEqual([['coding-plans/change', params]])
    },
    async changed(value) {
      if (value) read.mockResolvedValue(value)
      await act(async () => {
        for (const listener of [...listeners]) listener({ type: 'coding-plans/changed' })
      })
    },
  }
}

function loginView() {
  return {
    text: document.body.textContent,
    recheck: button('重新檢查登入'),
    cancel: button('取消登入'),
  }
}

function expectConnected(view = loginView()) {
  expect(view.text).toContain('已連接')
  expect(view.text).toContain(connected.label)
  expect(view.text).not.toContain(pending.login.code)
  expect(view.recheck).toBeUndefined()
  expect(view.cancel).toBeUndefined()
}

it('keeps the single Codex provider visible across login states', async () => {
  const initial = Promise.withResolvers()
  const { changed } = await mount(initial.promise)
  function expectProvider(status) {
    expect(document.body.textContent).toContain(status)
    const selects = document.querySelectorAll('select[aria-label="訂閱提供商"]')
    expect(selects).toHaveLength(1)
    const [select] = selects
    expect(select.closest('[hidden], [aria-hidden="true"]')).toBeNull()
    expect(select.value).toBe('openai-codex')
    expect(Array.from(select.options, (option) => [option.value, option.textContent])).toStrictEqual([
      ['openai-codex', 'OpenAI / Codex'],
    ])
  }
  expectProvider('讀取中')
  await act(async () => initial.resolve(disconnected))
  expectProvider('未連接')
  await changed(pending)
  expectProvider('等待授權')
  await changed(connected)
  expectProvider('已連接')
  expectConnected()
  await changed({ ...connected, status: 'reauth-required' })
  expectProvider('需要重新授權')
})

it('rechecks a pending login with a local read without starting another login', async () => {
  const { change, read } = await mount(disconnected)
  await change('使用 ChatGPT 繼續', { action: 'start', account: null }, pending)
  expect(read).toHaveBeenCalledTimes(1)
  expect(document.body.textContent).toContain(pending.login.code)
  read.mockClear().mockResolvedValue(connected)
  await click('重新檢查登入')
  expect(read).toHaveBeenCalledTimes(1)
  expectConnected()
})

it('reconciles a pending login when the window regains focus without a notification', async () => {
  const { read } = await mount(pending)
  expect(document.body.textContent).toContain('等待授權')
  read.mockClear().mockResolvedValue(connected)
  await focus()
  expect(read).toHaveBeenCalledTimes(1)
  expectConnected()
})

it('keeps the login available for another check after a failed read', async () => {
  const { read } = await mount(pending)
  const failure = Error('無法讀取合成訂閱狀態')
  read.mockRejectedValueOnce(failure).mockResolvedValue(connected)
  await click('重新檢查登入')
  expect(document.querySelector('[role="alert"]').textContent).toContain(failure.message)
  expect(document.body.textContent).toContain(pending.login.code)
  await click('重新檢查登入')
  expectConnected()
  expect(document.querySelector('[role="alert"]')).toBeNull()
})

it('lets the login check finish even while more changed notifications arrive', async () => {
  const { read, changed } = await mount(pending)
  const check = Promise.withResolvers()
  const later = Promise.withResolvers()
  read.mockReturnValueOnce(check.promise).mockReturnValue(later.promise)
  await changed()
  expect(read).toHaveBeenCalledTimes(2)
  await changed()
  await changed()
  // Hold follow-up reads open. Repeated hints must not starve the completed read.
  await act(async () => check.resolve(connected))
  const beforeFollowUp = loginView()
  await act(async () => later.resolve(connected))
  expectConnected()
  expectConnected(beforeFollowUp)
})

it('unlocks a pending start reply while repeated changed notifications await a read', async () => {
  const { read, change, changed } = await mount(disconnected)
  const start = Promise.withResolvers()
  const status = Promise.withResolvers()
  await change('使用 ChatGPT 繼續', { action: 'start', account: null }, start.promise)
  read.mockReturnValue(status.promise)
  await changed()
  await changed()
  await act(async () => start.resolve(pending))
  expect(document.body.textContent).toContain('等待授權')
  expect(document.body.textContent).toContain(pending.login.code)
  expect(button('重新檢查登入').disabled).toBe(false)
  await act(async () => status.resolve(connected))
  expectConnected()
})

it('does not let a stale disconnected read undo a new pending login', async () => {
  const { read, change, changed } = await mount(disconnected)
  const old = Promise.withResolvers()
  read.mockReturnValueOnce(old.promise)
  await changed()
  expect(read).toHaveBeenCalledTimes(2)
  await change('使用 ChatGPT 繼續', { action: 'start', account: null }, pending)
  expect(document.body.textContent).toContain(pending.login.code)
  await act(async () => old.resolve(disconnected))
  expect(document.body.textContent).toContain('等待授權')
  expect(document.body.textContent).toContain(pending.login.code)
  expect(button('重新檢查登入').disabled).toBe(false)
})

it('keeps a successful notification when an older read returns pending last', async () => {
  const old = Promise.withResolvers()
  const { changed } = await mount(old.promise)
  await changed(connected)
  await act(async () => old.resolve(pending))
  expectConnected()
})

it('keeps a successful notification when the start reply arrives late', async () => {
  const { change, changed } = await mount(disconnected)
  const start = Promise.withResolvers()
  await change('使用 ChatGPT 繼續', { action: 'start', account: null }, start.promise)
  await changed(connected)
  const beforeStartReply = loginView()
  await act(async () => start.resolve(pending))
  expectConnected()
  expect(button('更新額度').disabled).toBe(false)
  expectConnected(beforeStartReply)
})

it('keeps a cancellation from another window when start returns pending late', async () => {
  const { read, change, changed } = await mount(disconnected)
  const start = Promise.withResolvers()
  await change('使用 ChatGPT 繼續', { action: 'start', account: null }, start.promise)
  read.mockClear()
  await changed(disconnected)
  expect(read).toHaveBeenCalled()
  await act(async () => start.resolve(pending))
  const view = loginView()
  expect(view.text).toContain('未連接')
  expect(view.text).not.toContain(pending.login.code)
  expect(view.recheck).toBeUndefined()
  expect(view.cancel).toBeUndefined()
  expect(button('使用 ChatGPT 繼續').disabled).toBe(false)
})

it('reads once more if a notification saw the state just before a new login', async () => {
  const { read, change, changed } = await mount(disconnected)
  const start = Promise.withResolvers()
  await change('使用 ChatGPT 繼續', { action: 'start', account: null }, start.promise)
  await changed(disconnected)
  read.mockClear().mockResolvedValue(pending)
  await act(async () => start.resolve(pending))
  expect(read).toHaveBeenCalledTimes(1)
  expect(document.body.textContent).toContain(pending.login.code)
  expect(button('重新檢查登入').disabled).toBe(false)
})

it('uses only the offered context sizes for the selected subscription model', async () => {
  const id = 'fixture-reader'
  const standard = 272000,
    maximum = 872000
  const snapshot = (current) => ({
    ...connected,
    linked: true,
    models: [{ id }],
    contexts: [
      { id, current, standard, maximum },
      { id: 'other', current: 32000 },
    ],
  })
  const { change } = await mount(snapshot(standard))
  const details = document.querySelector('details.neo-plan-context')
  details.open = true
  expect(details.querySelectorAll('button')).toHaveLength(1)
  await change(
    '使用上限 ' + maximum.toLocaleString(),
    {
      action: 'set-context',
      account: connected.account,
      context: { id, current: standard, mode: 'maximum' },
    },
    snapshot(maximum),
  )
  expect(details.open).toBe(true)
  await change(
    '恢復預設 ' + standard.toLocaleString(),
    {
      action: 'set-context',
      account: connected.account,
      context: { id, current: maximum, mode: 'default' },
    },
    snapshot(standard),
  )
  expect(details.textContent).toContain(standard.toLocaleString() + ' tokens')
})

it('preserves a subscription error code across the isolated preload bridge', async () => {
  const changeSubscription = vi.fn(async () => ({
    ok: false,
    error: { code: 'SUBSCRIPTION_CHANGED', message: 'Fixture' },
  }))
  const request = vi.fn()
  const bridge = displayBridge({ changeSubscription, request })
  await expect(bridge.request('coding-plans/change', { action: 'refresh' })).rejects.toMatchObject({
    code: 'SUBSCRIPTION_CHANGED',
  })
  expect(changeSubscription).toHaveBeenCalledTimes(1)
  expect(request).not.toHaveBeenCalled()
})

it('rereads the current account after SUBSCRIPTION_CHANGED with a notification read in flight', async () => {
  const { read, change, changed } = await mount(connected)
  const old = Promise.withResolvers()
  const refresh = Promise.withResolvers()
  const fresh = Promise.withResolvers()
  const stale = { ...connected, label: 'stale-a@example.invalid' }
  const next = { ...connected, account: 'b'.repeat(64), label: 'plan-b@example.invalid' }
  expectConnected()
  read.mockReturnValueOnce(old.promise)
  await changed()
  expect(read).toHaveBeenCalledTimes(2)
  await change('更新額度', { action: 'refresh', account: connected.account }, refresh.promise)
  read.mockClear().mockReturnValue(fresh.promise)
  const failure = Object.assign(Error('帳號已變更，請重新確認。'), { code: 'SUBSCRIPTION_CHANGED' })
  await act(async () => refresh.reject(failure))
  await act(async () => old.resolve(stale))
  expect(document.body.textContent).not.toContain(stale.label)
  expect(read).toHaveBeenCalled()
  await act(async () => fresh.resolve(next))
  expect(document.body.textContent).toContain(next.label)
  expect(document.body.textContent).not.toContain(connected.label)
  expect(button('更新額度').disabled).toBe(false)
})

it.each([pending, connected])('releases the $status view without canceling or signing out', async (state) => {
  vi.useFakeTimers()
  const added = vi.spyOn(window, 'addEventListener')
  const removed = vi.spyOn(window, 'removeEventListener')
  onTestFinished(() => {
    added.mockRestore()
    removed.mockRestore()
  })
  const { read, listeners, changed } = await mount(state)
  expect(listeners.size).toBeGreaterThan(0)
  const old = Promise.withResolvers()
  read.mockReturnValueOnce(old.promise)
  await changed()
  expect(read).toHaveBeenCalledTimes(2)
  await act(async () => root.render(null))
  expect(listeners.size).toBe(0)
  for (const [type, handler] of added.mock.calls) {
    if (type === 'focus') {
      expect(removed.mock.calls.some(([t, fn]) => t === type && fn === handler)).toBe(true)
    }
  }
  await act(async () => old.resolve(state))
  await focus()
  await changed()
  await act(async () => vi.advanceTimersByTimeAsync(60_000))
  expect(read).toHaveBeenCalledTimes(2)
})

function expectUsage(balance, count) {
  const terms = [...document.querySelectorAll('dt')]
  for (const [name, value] of [
    ['可用點數', balance],
    ['可用重置卡', count],
  ]) {
    const term = terms.find((el) => el.textContent === name)
    const detail = term?.nextElementSibling
    expect(detail?.tagName, name).toBe('DD')
    expect(detail.closest('[hidden], [aria-hidden="true"]')).toBeNull()
    expect(detail.textContent).toBe(value)
  }
  for (const el of document.querySelectorAll('button, a, [role="button"], [role="link"]')) {
    expect([el.textContent, el.getAttribute('aria-label'), el.title].join(' ')).not.toMatch(
      /兌換|重置卡|立即重置|redeem|consume/i,
    )
  }
}

it('shows reported zero balances and reset cards and only refreshes usage on request', async () => {
  const { change, changed } = await mount(connected)
  expectConnected()
  expect(document.body.textContent).not.toMatch(/可用點數|可用重置卡/)
  await changed({ ...connected, creditBalance: { balance: '0' }, availableCount: 0 })
  expectUsage('0', '0')
  await change(
    '更新額度',
    { action: 'refresh', account: connected.account },
    {
      ...connected,
      creditBalance: { balance: '12.5' },
      availableCount: 3,
    },
  )
  expectUsage('12.5', '3')
})
