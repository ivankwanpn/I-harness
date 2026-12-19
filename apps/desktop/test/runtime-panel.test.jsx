import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest'
import { ConversationPermissions } from '../src/ConversationPermissions.jsx'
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
const button = (name) => [...document.querySelectorAll('button')].find((el) => el.textContent.trim() === name)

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

const snapshotView = { ...view, fileSourceKind: 'proposal', proposal: true }
async function openPermissions(read, { verification = false, session = snapshotView, handlers = {} } = {}) {
  const bridge = bridgeFor({
    'approval/grants': () => [],
    'tests/runtime': read,
    ...handlers,
  })
  const info = { workspace: '/fixture', verification }
  const setMode = vi.fn()
  const close = vi.fn()
  const show = (current, modeBusy = false) =>
    render(
      <ConversationPermissions
        bridge={bridge}
        info={info}
        view={current}
        modeBusy={modeBusy}
        setMode={setMode}
        close={close}
      />,
    )
  await show(session)
  return { bridge, show, setMode, close }
}

function fact(name) {
  const terms = document.querySelectorAll('dialog[open] dt')
  return [...terms].find((el) => el.textContent.trim() === name).nextElementSibling.textContent
}

function expectEnvironment(label) {
  const text = fact('測試環境')
  expect(text).toContain(label)
  expect(text).not.toMatch(/通過|已驗證|已核對|檢查成功|已就緒/)
}

it('shows the active proposal scope and sends only explicit, available mode changes', async () => {
  const session = { ...view, fileSourceKind: 'proposal', proposal: true, writable: true }
  const { show, setMode, close } = await openPermissions(() => empty, { session })
  const dialog = document.querySelector('dialog[open]')
  expect(dialog.querySelector('h2').textContent).toBe('會話權限')
  expect(dialog.textContent).toContain('會話的操作範圍')
  expect(dialog.textContent).toContain('/fixture')
  expect(dialog.textContent).not.toMatch(/代審模型|設定範圍|核准模式/)
  expect(dialog.querySelector('[aria-label^="核準模式"]')).toBeNull()
  expect(fact('模型讀取來源')).toBe('Git 提案快照')
  expect(fact('模型寫入範圍')).toBe('本會話的 Git 提案')
  const toggle = dialog.querySelector('input[type="checkbox"]')
  expect(toggle.labels[0].textContent).toContain('允許後續訊息編輯此提案')
  expect(toggle.checked).toBe(true)
  expect(toggle.disabled).toBe(false)
  expect(setMode).not.toHaveBeenCalled()
  await act(async () => toggle.click())
  expect(setMode.mock.calls).toStrictEqual([['read']])
  const readOnly = { ...session, writable: false }
  await show(readOnly, true)
  expect(fact('模型寫入範圍')).toBe('唯讀')
  expect(toggle.checked).toBe(false)
  expect(toggle.disabled).toBe(true)
  await act(async () => toggle.click())
  expect(setMode).toHaveBeenCalledOnce()
  await show(readOnly)
  expect(toggle.disabled).toBe(false)
  await act(async () => toggle.click())
  expect(setMode.mock.calls).toStrictEqual([['read'], ['proposal']])
  await act(async () => dialog.dispatchEvent(new window.Event('cancel', { cancelable: true })))
  expect(close).toHaveBeenCalledOnce()
})

it('distinguishes independent Git proposals, read-only sources and revoked folders in chat permissions', async () => {
  const session = { ...view, proposal: true, hasProjectSources: true, writable: true }
  const folders = [
    { id: 'a', workspace: '/a/app', available: true, writable: true },
    { id: 'b', workspace: '/b/app', available: true, writable: false },
    { id: 'c', name: 'offline', available: false, writable: false },
  ]
  const { show } = await openPermissions(() => empty, {
    session,
    handlers: { 'project/sources': () => folders },
  })
  const rows = () => [...document.querySelectorAll('.neo-permission-sources li')].map((el) => el.textContent)
  expect(rows()).toEqual(['/a/app可編輯提案', '/b/app工作區唯讀', 'offline無法存取'])
  await show({ ...session, writable: false })
  expect(rows()).toEqual(['/a/app唯讀提案', '/b/app工作區唯讀', 'offline無法存取'])
})

it('revokes a remembered approval only in the displayed conversation and refreshes the list', async () => {
  const grant = { id: 'grant-a', tool: 'read_file', remaining: 2 }
  const grants = vi.fn().mockResolvedValueOnce([grant]).mockResolvedValue([])
  const revoke = vi.fn()
  const { setMode } = await openPermissions(() => empty, {
    session: { ...view, workspaceEdits: true },
    handlers: { 'approval/grants': grants, 'approval/revoke': revoke },
  })
  const dialog = document.querySelector('dialog[open]')
  expect(dialog.querySelector('input[type="checkbox"]')).toBeNull()
  expect(dialog.textContent).toContain('本會話已記住的核準')
  expect(dialog.querySelector('[title="read_file"]')).not.toBeNull()
  expect(dialog.textContent).toContain('還可使用 2 次')
  expect(grants.mock.calls).toStrictEqual([[{ sessionId }]])
  expect(revoke).not.toHaveBeenCalled()
  await click('撤回')
  expect(revoke.mock.calls).toStrictEqual([[{ sessionId, grant: grant.id }]])
  expect(grants.mock.calls).toStrictEqual([[{ sessionId }], [{ sessionId }]])
  expect(dialog.textContent).not.toContain('本會話已記住的核準')
  expect(button('撤回')).toBeUndefined()
  expect(setMode).not.toHaveBeenCalled()
})

it('reports a saved workspace choice and rereads it when the selection is cleared elsewhere', async () => {
  const read = vi.fn().mockResolvedValueOnce(saved).mockResolvedValue(cleared)
  const { bridge } = await openPermissions(read)
  expect(read.mock.calls).toStrictEqual([[{ sessionId }]])
  expectEnvironment('Linux Node 已選取 · 此工作區')
  await bridge.emit('runtime/changed')
  expect(read.mock.calls).toStrictEqual([[{ sessionId }], [{ sessionId }]])
  expectEnvironment('尚未選擇 Linux Node')
  expect(document.body.textContent).not.toContain('已選取')
})

it('labels a launch override as selected without claiming a successful check', async () => {
  const launch = { ...saved, source: 'launch', file: '/launch/node', sha256: null }
  await openPermissions(() => launch)
  expectEnvironment('Linux Node 已選取 · 啟動參數')
  expect(document.body.textContent).not.toContain('已選取 · 此工作區')
})

it('waits for a session before reading and shows the launch choice while the runtime read is pending', async () => {
  const pending = Promise.withResolvers()
  const read = vi.fn(() => pending.promise)
  const grants = vi.fn(() => [])
  const { show, bridge } = await openPermissions(read, {
    verification: true,
    session: null,
    handlers: { 'approval/grants': grants },
  })
  await bridge.emit('runtime/changed')
  expect(read).not.toHaveBeenCalled()
  expect(grants).not.toHaveBeenCalled()
  expect(document.body.textContent).not.toContain('會話的操作範圍')
  await show(snapshotView)
  expect(read.mock.calls).toStrictEqual([[{ sessionId }]])
  expect(grants.mock.calls).toStrictEqual([[{ sessionId }]])
  expectEnvironment('Linux Node 已選取 · 啟動參數')
  await act(async () => pending.resolve(empty))
  expectEnvironment('Linux Node 已選取 · 啟動參數')
})

it('keeps the latest selection if the initial read returns after runtime/changed', async () => {
  const initial = Promise.withResolvers()
  const read = vi.fn().mockReturnValueOnce(initial.promise).mockResolvedValue(saved)
  const { bridge } = await openPermissions(read)
  await bridge.emit('runtime/changed')
  expect(read.mock.calls).toStrictEqual([[{ sessionId }], [{ sessionId }]])
  expectEnvironment('Linux Node 已選取 · 此工作區')
  await act(async () => initial.resolve(empty))
  expectEnvironment('Linux Node 已選取 · 此工作區')
})
