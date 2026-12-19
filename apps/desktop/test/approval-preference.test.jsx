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
it('explains the built-in session exception and per-call controls in the actual policy menu', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  const choose = vi.fn()
  await render(<ApprovalSelect value="ask-changes" fullAccess choose={choose} />)
  const trigger = document.querySelector('.composer-approval-trigger')
  trigger.getBoundingClientRect = () => ({ width: 150, height: 30, left: 20, top: 40, bottom: 70 })
  await act(async () => trigger.click())
  const description = (name) => {
    const option = document.querySelector(`[role="menuitemradio"][aria-label="${name}"]`)
    return document.getElementById(option.getAttribute('aria-describedby')).textContent
  }
  expect(description('寫入或執行前詢問')).toMatch(/內建會話待辦.*todo_write.*免問/)
  expect(description('完整存取權')).toMatch(/run_command.*cua_control.*逐次詢問/)
  expect(description('要求核准')).toContain('每次工具操作')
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
