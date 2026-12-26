import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { activeApprovalPolicy, ApprovalSelect, useApprovalPolicy } from '../src/ToolApproval.jsx'
import { preferenceKey, savedApproval } from '../src/workspace-preferences.mjs'

vi.mock('../build/retained.mjs', () => ({ listenForegroundEscape: () => () => {} }))

const fixtureInfo = { sessionScope: 'folder-fixture' }
const modes = ['ask-changes', 'ask-all', 'delegate', 'full-access', 'scoped']
const keyFor = (id, scope = fixtureInfo.sessionScope) => preferenceKey(scope, 'approval', id)
let dom, root, storage, latest

function memoryStorage() {
  const data = new Map()
  return {
    data,
    getItem: vi.fn((key) => (data.has(key) ? data.get(key) : null)),
    setItem: vi.fn((key, value) => {
      data.set(key, String(value))
    }),
    removeItem: vi.fn((key) => {
      data.delete(key)
    }),
  }
}

function Harness({ id = 'session-a', workspaceEdits = false, remembered, info = fixtureInfo }) {
  const [policy, choose] = useApprovalPolicy(info, id, workspaceEdits, remembered)
  latest = { policy, choose }
  return (
    <div>
      <output data-testid="policy">{policy}</output>
      {modes.map((mode) => (
        <button key={mode} type="button" onClick={() => choose(mode)}>
          {'choose-' + mode}
        </button>
      ))}
    </div>
  )
}

beforeEach(async () => {
  dom = new JSDOM('<div id="app"></div>', { url: 'https://approval.test/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  storage = memoryStorage()
  vi.stubGlobal('localStorage', storage)
  latest = undefined
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.getElementById('app'))
})

afterEach(async () => {
  try {
    await act(async () => root?.unmount())
  } finally {
    dom.window.close()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  }
})

const render = (element) => act(async () => root.render(element))
async function openMenu(value, restorePending = false) {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  const choose = vi.fn()
  await render(<ApprovalSelect compact value={value} fullAccess restorePending={restorePending} choose={choose} manage={vi.fn()} />)
  const trigger = document.querySelector('.composer-approval-trigger')
  trigger.getBoundingClientRect = () => new window.DOMRect(20, 580, 150, 30)
  await act(async () => trigger.click())
  const menu = document.getElementById(trigger.getAttribute('aria-controls'))
  const options = [...menu.querySelectorAll('[role="menuitemradio"]')]
  expect(options.map((option) => option.ariaLabel)).toEqual(['要求核准', '代我核准', '完整存取權'])
  expect(menu.querySelector('[role="menuitem"]').textContent.trim()).toBe('會話權限')
  return { trigger, menu, options, choose }
}

it('shows only the three public choices and explains where separate permission is still needed', async () => {
  const { trigger, menu, options, choose } = await openMenu('ask-changes')
  expect(options.map(o => o.querySelector('small').textContent)).toEqual([
    '改檔或執行指令前先問我', '由 AI 代審，必要時再問我', '可直接改檔、連網及執行指令',
  ])
  const [ask, delegate, full] = options.map((option) =>
    document.getElementById(option.getAttribute('aria-describedby')).textContent)
  expect(ask).toMatch(/讀取專案.*更新進度免問.*改檔.*執行指令前會先問你/)
  expect(delegate).toMatch(/AI 只審查需要額外核准的操作.*必要時會問你/)
  expect(full).toMatch(/改檔.*執行指令.*控制電腦免逐次核准.*應用程式.*滑鼠和鍵盤仍須另行授權/)
  expect(menu.textContent).not.toMatch(/ask-all|scoped|todo_write|run_command|cua_control/)
  expect(trigger.ariaLabel).toBe('核準模式 · 要求核准')
  expect(document.activeElement).toBe(options[0])
  expect(options.map((option) => option.ariaChecked)).toEqual(['true', 'false', 'false'])
  expect(options.map((option) => option.querySelectorAll('svg').length)).toEqual([2, 1, 1])
  expect(choose).not.toHaveBeenCalled()
})

it.each([
  ['ask-all', '讀取專案時也會詢問'],
  ['scoped', '只允許先前授權的操作'],
])('preserves %s until an explicit replacement and leaves no false check mark', async (policy, note) => {
  const { trigger, menu, options, choose } = await openMenu(policy)
  expect(trigger.ariaLabel).toContain(note)
  expect(menu.textContent).toContain(note)
  expect(menu.querySelector('[aria-checked="true"]')).toBeNull()
  expect(document.activeElement).toBe(options[0])
  expect(choose).not.toHaveBeenCalled()
  await act(async () => options[0].click())
  expect(choose.mock.calls).toEqual([['ask-changes']])
  expect(document.activeElement).toBe(trigger)
  expect(trigger.ariaExpanded).toBe('false')
})

it('marks granted full access in both surfaces and clears it after revocation', async () => {
  const { trigger, menu, options, choose } = await openMenu('full-access')
  expect(trigger.dataset.fullAccess).toBe('true')
  expect(document.activeElement).toBe(options[2])
  expect(options[2].ariaChecked).toBe('true')
  await render(<ApprovalSelect compact value={activeApprovalPolicy('full-access', false, true)} fullAccess choose={choose} />)
  expect(trigger.dataset.fullAccess).toBeUndefined()
  expect(menu.querySelector('[aria-checked="true"]')).toBe(options[0])
  expect(document.activeElement).toBe(options[0])
  expect(choose).not.toHaveBeenCalled()
})

it.each(['ask-changes', 'scoped'])('lets the user replace pending full access without selecting %s', async (fallback) => {
  const { trigger, menu, options, choose } = await openMenu(fallback, true)
  expect(trigger.textContent).toBe('完整存取權 · 待驗證')
  expect(trigger.ariaLabel).toContain('完整存取權 · 待驗證')
  expect(trigger.dataset.fullAccess).toBeUndefined()
  expect(document.getElementById(menu.getAttribute('aria-describedby')).textContent).toBe('完整存取權 · 待驗證')
  expect(menu.querySelector('[aria-checked="true"]')).toBeNull()
  expect(document.activeElement).toBe(options[0])
  expect(choose).not.toHaveBeenCalled()
  await act(async () => options[0].click())
  expect(choose.mock.calls).toEqual([['ask-changes']])
  expect(document.activeElement).toBe(trigger)
})

it('keeps the compact menu in view when the anchor has no room above it', async () => {
  const { trigger, menu, choose } = await openMenu('delegate')
  Object.defineProperties(menu, { offsetWidth: { value: 330 }, scrollHeight: { value: 206 } })
  window.innerWidth = 360
  window.innerHeight = 430
  trigger.getBoundingClientRect = () => new window.DOMRect(260, 42, 36, 32)
  await act(async () => window.dispatchEvent(new window.Event('resize')))
  expect(menu.style.left).toBe('18px')
  expect(menu.style.top).toBe('82px')
  expect(menu.style.maxHeight).toBe('336px')
  expect(document.activeElement.ariaLabel).toBe('代我核准')
  expect(choose).not.toHaveBeenCalled()
})

const currentPolicy = () => document.querySelector('[data-testid="policy"]').textContent
async function click(mode) {
  const button = Array.from(document.querySelectorAll('button')).find(
    (item) => item.textContent === 'choose-' + mode,
  )
  expect(button, 'Missing mode ' + mode).toBeTruthy()
  await act(async () => button.click())
}

it('persists non-full mode choices and restores them per conversation', async () => {
  await render(<Harness id="session-a" workspaceEdits />)
  expect(currentPolicy()).toBe('ask-changes')
  await click('ask-all')
  expect(currentPolicy()).toBe('ask-all')
  expect(storage.setItem).toHaveBeenCalledTimes(1)
  const first = storage.data.get(keyFor('session-a'))
  expect(savedApproval(first)).toMatchObject({ policy: 'ask-all' })
  expect(JSON.parse(first).at).toEqual(expect.any(Number))
  await click('delegate')
  expect(currentPolicy()).toBe('delegate')
  expect(savedApproval(storage.data.get(keyFor('session-a')))).toMatchObject({ policy: 'delegate' })
  await render(<Harness id="session-b" workspaceEdits />)
  expect(currentPolicy()).toBe('ask-changes')
  await click('scoped')
  expect(currentPolicy()).toBe('scoped')
  expect(savedApproval(storage.data.get(keyFor('session-b')))).toMatchObject({ policy: 'scoped' })
  await render(<Harness id="session-a" workspaceEdits />)
  expect(currentPolicy()).toBe('delegate')
  // A fresh mount has no in-memory choices and must restore from storage.
  await act(async () => root.unmount())
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.getElementById('app'))
  latest = undefined
  await render(<Harness id="session-a" workspaceEdits />)
  expect(currentPolicy()).toBe('delegate')
})

it('keeps non-full mode switches active in memory when setItem throws quota', async () => {
  storage.data.set(keyFor('session-a'), JSON.stringify({ policy: 'ask-all', at: 100 }))
  storage.setItem.mockImplementation(() => {
    throw Object.assign(new Error('quota exceeded'), { name: 'QuotaExceededError' })
  })
  await render(<Harness id="session-a" workspaceEdits />)
  expect(currentPolicy()).toBe('ask-all')
  await click('delegate')
  expect(currentPolicy()).toBe('delegate')
  expect(savedApproval(storage.data.get(keyFor('session-a'))).policy).toBe('ask-all')
  expect(storage.setItem).toHaveBeenCalled()
  // Re-rendering the same conversation and unchanged log must not revert.
  await render(<Harness id="session-a" workspaceEdits />)
  expect(currentPolicy()).toBe('delegate')
  // Another conversation neither inherits the fallback nor loses its own storage value.
  storage.data.set(keyFor('session-b'), JSON.stringify({ policy: 'full-access', at: 100 }))
  await render(<Harness id="session-b" workspaceEdits />)
  expect(currentPolicy()).toBe('full-access')
  await click('scoped')
  expect(currentPolicy()).toBe('scoped')
  // Returning to the first conversation keeps its window-local selection.
  await render(<Harness id="session-a" workspaceEdits />)
  expect(currentPolicy()).toBe('delegate')
  await click('ask-all')
  expect(currentPolicy()).toBe('ask-all')
})

it('keeps choices active when preference storage cannot be read or written', async () => {
  vi.stubGlobal('localStorage', {
    getItem: vi.fn(() => {
      throw new Error('storage disabled')
    }),
    setItem: vi.fn(() => {
      throw new Error('storage disabled')
    }),
  })
  await render(<Harness id="session-a" />)
  expect(currentPolicy()).toBe('scoped')
  await click('ask-all')
  expect(currentPolicy()).toBe('ask-all')
  await render(<Harness id="session-a" />)
  expect(currentPolicy()).toBe('ask-all')
})

it('drops a persisted choice after same-window removal without a storage event', async () => {
  vi.stubGlobal('localStorage', {
    getItem: vi.fn((key) => storage.data.get(key)),
    setItem: vi.fn((key, value) => storage.data.set(key, String(value))),
    removeItem: vi.fn((key) => storage.data.delete(key)),
  })
  const remembered = { policy: 'delegate', at: new Date(1_000).toISOString() }
  await render(<Harness id="session-a" remembered={remembered} />)
  expect(currentPolicy()).toBe('delegate')
  await click('ask-all')
  expect(currentPolicy()).toBe('ask-all')
  expect(storage.data.get(keyFor('session-a'))).toContain('ask-all')
  // Same-window removeItem emits no storage event; the missing read must not
  // keep the confirmed write active in memory.
  localStorage.removeItem(keyFor('session-a'))
  expect(storage.data.has(keyFor('session-a'))).toBe(false)
  await render(<Harness id="session-a" remembered={remembered} />)
  expect(currentPolicy()).toBe('delegate')
  await click('ask-all')
  expect(currentPolicy()).toBe('ask-all')
  localStorage.removeItem(keyFor('session-a'))
  await render(<Harness id="session-a" />)
  expect(currentPolicy()).toBe('scoped')
})

it('synchronizes the memory fallback when the session log changes', async () => {
  storage.setItem.mockImplementation(() => {
    throw new Error('quota exceeded')
  })
  await render(<Harness id="session-a" workspaceEdits />)
  expect(currentPolicy()).toBe('ask-changes')
  await click('delegate')
  expect(currentPolicy()).toBe('delegate')
  // Even an older recorded log replaces the window-local fallback once it is
  // the conversation's new remembered policy; without storage the log wins.
  await render(
    <Harness
      id="session-a"
      workspaceEdits
      remembered={{ policy: 'ask-all', at: new Date(0).toISOString() }}
    />,
  )
  expect(currentPolicy()).toBe('ask-all')
  await click('delegate')
  expect(currentPolicy()).toBe('delegate')
  await render(
    <Harness
      id="session-a"
      workspaceEdits
      remembered={{ policy: 'ask-all', at: new Date(Date.now() + 60_000).toISOString() }}
    />,
  )
  expect(currentPolicy()).toBe('ask-all')
})

it('does not resurrect a fallback after the session log snapshot changes away and back', async () => {
  storage.setItem.mockImplementation(() => {
    throw new Error('quota exceeded')
  })
  const S = { policy: 'ask-changes', at: new Date(1_000).toISOString() }
  const T = { policy: 'ask-all', at: new Date(2_000).toISOString() }
  await render(<Harness id="session-a" remembered={S} />)
  expect(currentPolicy()).toBe('ask-changes')
  await click('delegate')
  expect(currentPolicy()).toBe('delegate')
  await render(<Harness id="session-a" remembered={T} />)
  expect(currentPolicy()).toBe('ask-all')
  await render(<Harness id="session-a" remembered={S} />)
  expect(currentPolicy()).toBe('ask-changes')
})

it('synchronizes the memory fallback with external storage changes and clears', async () => {
  storage.data.set(keyFor('session-a'), JSON.stringify({ policy: 'ask-all', at: 100 }))
  storage.setItem.mockImplementation(() => {
    throw new Error('quota exceeded')
  })
  await render(<Harness id="session-a" />)
  expect(currentPolicy()).toBe('ask-all')
  await click('delegate')
  expect(currentPolicy()).toBe('delegate')
  const external = JSON.stringify({ policy: 'scoped', at: Date.now() + 60_000 })
  storage.data.set(keyFor('session-a'), external)
  await act(async () => {
    dom.window.dispatchEvent(
      new dom.window.StorageEvent('storage', { key: keyFor('session-a'), newValue: external }),
    )
  })
  expect(currentPolicy()).toBe('scoped')
  // Choosing again falls back to memory, then a storage clear drops it.
  await click('delegate')
  expect(currentPolicy()).toBe('delegate')
  storage.data.clear()
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.StorageEvent('storage', { key: null }))
  })
  expect(currentPolicy()).toBe('scoped')
})

it('keeps full access as a remembered preference until the window confirms it', async () => {
  storage.data.set(keyFor('session-a'), JSON.stringify({ policy: 'full-access', at: 100 }))
  await render(<Harness id="session-a" workspaceEdits />)
  expect(currentPolicy()).toBe('full-access')
  expect(activeApprovalPolicy(currentPolicy(), false, true)).toBe('ask-changes')
  expect(activeApprovalPolicy(currentPolicy(), false, false)).toBe('scoped')
  expect(activeApprovalPolicy(currentPolicy(), true, true)).toBe('full-access')
  storage.setItem.mockImplementation(() => {
    throw new Error('quota exceeded')
  })
  await click('ask-all')
  expect(currentPolicy()).toBe('ask-all')
  await click('full-access')
  expect(currentPolicy()).toBe('full-access')
  expect(activeApprovalPolicy(currentPolicy(), false, true)).toBe('ask-changes')
  expect(storage.data.get(keyFor('session-a'))).toContain('full-access')
})
