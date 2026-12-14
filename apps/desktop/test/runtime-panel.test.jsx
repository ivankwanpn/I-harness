import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { AccessSettings } from '../src/PreferenceSections.jsx'
import { ProjectTests } from '../src/ProjectTests.jsx'

vi.mock('../build/retained.mjs', () => ({ listenForegroundEscape: () => () => {} }))

const sessionId = 'runtime-fixture'
const view = { sessionId, jobs: [] }
const empty = { configured: false, source: null, revision: 6, file: null, sha256: null }
const saved = {
  configured: true,
  source: 'workspace',
  revision: 7,
  file: '/tools/node',
  sha256: 'b'.repeat(64),
}
const cleared = { ...empty, revision: 8 }
const profile = {
  runtimeSha256: saved.sha256,
  platform: 'linux',
  version: '22.16.0',
  arch: 'arm64',
  libc: 'musl',
  modules: '127',
}

let dom, root
beforeEach(async () => {
  dom = new JSDOM('<div id="app"></div>', { url: 'http://127.0.0.1/' })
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
    vi.useRealTimers()
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

function bridgeFor(handlers) {
  const listeners = new Set()
  const unexpected = []
  // The panels catch bridge errors, including any unexpected attempt to start a job.
  onTestFinished(() => expect(unexpected).toEqual([]))
  return {
    async request(method, params) {
      if (Object.hasOwn(handlers, method)) return handlers[method](params)
      unexpected.push(method)
      throw Error('Unexpected request ' + method)
    },
    onEvent(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    emit(type) {
      return act(async () => {
        for (const listener of [...listeners]) listener({ type })
      })
    },
  }
}

const render = (element) => act(async () => root.render(element))
const button = (name) =>
  [...document.querySelectorAll('button')].find((el) => el.textContent.trim() === name)

async function click(name) {
  const el = button(name)
  expect(el, 'Missing button ' + name).toBeDefined()
  expect(el.disabled).toBe(false)
  await act(async () => el.click())
}

async function openWithoutPackage(handlers) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const list = vi.fn(({ query }) => {
    if (query.view === 'packages') return { packages: [], revision: 'a'.repeat(40) }
    throw Object.assign(Error('該提交沒有這個套件的 package.json。'), { code: 'TEST_PACKAGE_MISSING' })
  })
  const bridge = bridgeFor({ 'tests/list': list, ...handlers })
  const openJob = vi.fn()
  onTestFinished(() => expect(openJob).not.toHaveBeenCalled())
  await render(<ProjectTests bridge={bridge} view={view} openJob={openJob} />)
  const summary = document.querySelector('summary')
  await act(async () => {
    const toggled = new Promise((resolve) =>
      summary.parentElement.addEventListener('toggle', resolve, { once: true }),
    )
    summary.click()
    await toggled
  })
  // Allow the debounced package lookup to finish before checking for automatic execution.
  await act(async () => {
    vi.runOnlyPendingTimers()
  })
  expect(list).toHaveBeenCalledWith({ sessionId, query: { packageDir: '.' } })
  expect(document.querySelector('[role="alert"]').textContent).toContain('package.json')
}

it('checks a newly selected Linux Node only on request even when the project has no package.json', async () => {
  let selection = empty
  const read = vi.fn(() => selection)
  const pick = vi.fn(() => {
    selection = saved
    return selection
  })
  const clear = vi.fn(() => {
    selection = cleared
    return selection
  })
  const pending = Promise.withResolvers()
  const check = vi.fn(() => pending.promise)
  await openWithoutPackage({
    'tests/runtime': read,
    'tests/pick-runtime': pick,
    'tests/clear-runtime': clear,
    'tests/check-runtime': check,
  })
  expect(read).toHaveBeenCalledWith({ sessionId })
  expect(button('檢查執行環境')).toBeUndefined()
  expect(pick).not.toHaveBeenCalled()
  expect(clear).not.toHaveBeenCalled()
  await click('選擇 Linux Node')
  expect(pick.mock.calls).toStrictEqual([[{ sessionId, revision: empty.revision }]])
  await act(async () => {
    vi.runOnlyPendingTimers()
  })
  expect(check).not.toHaveBeenCalled()
  await click('檢查執行環境')
  expect(button('檢查執行環境').disabled).toBe(true)
  expect(document.body.textContent).not.toContain('ABI')
  await act(async () => pending.resolve(profile))
  expect(check.mock.calls).toStrictEqual([[{ sessionId, revision: saved.revision }]])
  for (const field of ['Node 22.16.0', 'Linux arm64', 'musl', 'ABI 127'])
    expect(document.body.textContent).toContain(field)

  await click('清除選擇')
  expect(clear.mock.calls).toStrictEqual([[{ sessionId, revision: saved.revision }]])
  expect(button('檢查執行環境')).toBeUndefined()
  expect(document.body.textContent).not.toMatch(/22\.16\.0|arm64|musl|ABI 127/)
  expect(check).toHaveBeenCalledTimes(1)
})

it('keeps the saved selection available for a manual retry after a failed runtime check', async () => {
  const check = vi.fn().mockRejectedValueOnce(Error('無法讀取所選 Node')).mockResolvedValue(profile)
  await openWithoutPackage({ 'tests/runtime': () => saved, 'tests/check-runtime': check })
  expect(check).not.toHaveBeenCalled()
  await click('檢查執行環境')
  expect(document.querySelector('[role="alert"]').textContent).toContain('無法讀取所選 Node')
  expect(document.body.textContent).not.toContain('ABI')
  expect(check).toHaveBeenCalledTimes(1)
  await click('檢查執行環境')
  expect(check).toHaveBeenCalledTimes(2)
  expect(document.body.textContent).toContain('ABI 127')
  expect(document.body.textContent).not.toContain('無法讀取所選 Node')
})

async function openAccess(read, { verification = false, session = view } = {}) {
  const bridge = bridgeFor({
    'settings/reviewer': () => ({ revision: 0, reviewer: null }),
    models: () => ({ choices: [] }),
    'approval/grants': () => [],
    'tests/runtime': read,
  })
  const info = { workspace: '/fixture', verification }
  await render(<AccessSettings bridge={bridge} info={info} view={session} />)
  return bridge
}

function expectEnvironment(label) {
  const term = [...document.querySelectorAll('dt')].find((el) => el.textContent.trim() === '測試環境')
  const text = term.nextElementSibling.textContent
  expect(text).toContain(label)
  expect(text).not.toMatch(/通過|已驗證|已核對|檢查成功|已就緒/)
}

it('reports a saved workspace choice and rereads it when the selection is cleared elsewhere', async () => {
  const read = vi.fn().mockResolvedValueOnce(saved).mockResolvedValue(cleared)
  const bridge = await openAccess(read)
  expect(read.mock.calls).toStrictEqual([[{ sessionId }]])
  expectEnvironment('Linux Node 已選取 · 此工作區')
  await bridge.emit('runtime/changed')
  expect(read.mock.calls).toStrictEqual([[{ sessionId }], [{ sessionId }]])
  expectEnvironment('尚未選擇 Linux Node')
  expect(document.body.textContent).not.toContain('已選取')
})

it('labels a launch override as selected without claiming a successful check', async () => {
  const launch = { ...saved, source: 'launch', file: '/launch/node', sha256: null }
  await openAccess(() => launch, { verification: true })
  expectEnvironment('Linux Node 已選取 · 啟動參數')
  expect(document.body.textContent).not.toContain('已選取 · 此工作區')
})

it('can show a launch choice before a session exists without requesting session data', async () => {
  const read = vi.fn()
  await openAccess(read, { verification: true, session: null })
  expectEnvironment('Linux Node 已選取 · 啟動參數')
  expect(read).not.toHaveBeenCalled()
})

it('keeps the latest selection if the initial read returns after runtime/changed', async () => {
  const initial = Promise.withResolvers()
  const read = vi.fn().mockReturnValueOnce(initial.promise).mockResolvedValue(saved)
  const bridge = await openAccess(read)
  await bridge.emit('runtime/changed')
  expect(read.mock.calls).toStrictEqual([[{ sessionId }], [{ sessionId }]])
  expectEnvironment('Linux Node 已選取 · 此工作區')
  await act(async () => initial.resolve(empty))
  expectEnvironment('Linux Node 已選取 · 此工作區')
})
