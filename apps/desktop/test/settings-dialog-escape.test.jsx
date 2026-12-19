import { JSDOM } from 'jsdom'
import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

vi.mock('../build/retained.mjs', () => ({
  ComposerSurface: () => null,
  SearchInput: () => null,
  TitleBar: () => null,
}))
vi.mock('react-dom/client', async (load) => {
  const { createRoot } = await load()
  return {
    createRoot(node) {
      root = createRoot(node)
      return root
    },
  }
})

const find = (selector) => document.querySelector(selector)
const button = (text) => [...document.querySelectorAll('button')].find((b) => b.textContent.trim() === text)
const click = (node) =>
  act(async () => {
    node.focus()
    node.click()
  })

// jsdom doesn't run the browser's default action for Escape. Only an unconsumed
// keydown can request cancellation; the dialog can still veto that request.
async function escape(options = {}) {
  const event = new window.KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
    ...options,
  })
  const target = document.activeElement
  const dialog = target.closest('dialog[open]')
  await act(async () => {
    if (!target.dispatchEvent(event) || !dialog?.open) return
    if (dialog.dispatchEvent(new window.Event('cancel', { cancelable: true }))) dialog.close()
  })
  return event
}

let dom, root, replies
beforeEach(async () => {
  vi.resetModules()
  dom = new JSDOM('<div id="root"></div>', { url: 'https://desktop.invalid/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('self', window)
  vi.stubGlobal('Event', window.Event)
  vi.stubGlobal('localStorage', window.localStorage)
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.HTMLCanvasElement.prototype.getContext = () => null
  window.HTMLDialogElement.prototype.showModal = function () {
    this.opener = document.activeElement
    this.open = true
    this.querySelector('button').focus()
  }
  window.HTMLDialogElement.prototype.close = function () {
    this.open = false
    // A dialog removed before close() has already lost its native focus return.
    if (this.isConnected) this.opener.focus()
  }
  const folder = { id: 'test', path: '/fixture/demo' }
  replies = {
    'window/location': {
      visit: 1,
      config: { sessionScope: folder.id, workspace: folder.path, initialSession: 'main' },
      history: { sessions: [] },
    },
    'navigation/list': { revision: 1, folders: [folder], projects: [] },
    'navigation/sessions': { sessions: [] },
    'computer-use/pending': { items: [] },
    'approval/sessions': [],
    'window/language': null,
    'projects/discard': null,
    models: { choices: [] },
  }
  const bridge = {
    onEvent: () => () => {},
    async request(method) {
      if (Object.hasOwn(replies, method)) return replies[method]
      throw Error('Offline: ' + method)
    },
  }
  window.neo = { ...bridge, media: bridge, forWorkspace: () => bridge, onWorkspace: () => () => {} }
  await act(async () => {
    await import('../src/renderer.jsx')
  })
  await click(find('.navigation-settings'))
})

afterEach(async () => {
  try {
    await act(async () => root?.unmount())
  } finally {
    root = undefined
    dom.window.close()
    vi.unstubAllGlobals()
  }
})

it('leaves Escape to native diagnostics, restores the About trigger, then exits on a second press', async () => {
  await click(button('關於 I-Harness'))
  const about = find('[data-settings-page="about"]')
  const trigger = button('會話診斷')
  await click(trigger)
  const dialog = find('dialog[open]')
  expect(document.activeElement).toBe(dialog.querySelector('[aria-label="關閉會話診斷"]'))
  const cancel = vi.fn()
  dialog.addEventListener('cancel', cancel)
  expect((await escape()).defaultPrevented).toBe(false)
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(find('dialog')).toBeNull()
  expect(find('[data-settings-page="about"]')).toBe(about)
  expect(document.activeElement).toBe(trigger)
  await escape({ repeat: true })
  expect(about.isConnected).toBe(true)
  await escape()
  expect(find('.neo-settings')).toBeNull()
  expect(document.activeElement).toBe(find('.navigation-settings'))
})

it('restores focus on button close and respects IME and an already handled Escape', async () => {
  await click(button('關於 I-Harness'))
  const trigger = button('會話診斷')
  await click(trigger)
  await click(find('[aria-label="關閉會話診斷"]'))
  expect(document.activeElement).toBe(trigger)
  expect((await escape({ isComposing: true })).defaultPrevented).toBe(false)
  expect((await escape({ keyCode: 229 })).defaultPrevented).toBe(false)
  trigger.addEventListener('keydown', (event) => event.preventDefault(), { once: true })
  await escape()
  expect(trigger.isConnected).toBe(true)
})

it('lets provider removal cancel when idle but veto dismissal while a change is pending', async () => {
  replies['settings/providers'] = {
    rows: [{ id: 'demo', name: 'Demo', revision: '1', configured: true, models: [], removal: 'connection' }],
  }
  await click(button('供應商與模型'))
  await click(find('.neo-provider-summary'))
  const trigger = button('移除供應商')
  await click(trigger)
  await escape()
  expect(find('dialog')).toBeNull()
  expect(document.activeElement).toBe(trigger)

  const pending = Promise.withResolvers()
  replies['settings/change-provider'] = pending.promise
  await click(trigger)
  const dialog = find('dialog[open]')
  const cancel = vi.fn()
  dialog.addEventListener('cancel', cancel)
  await click(button('確認移除'))
  expect(button('確認移除').disabled).toBe(true)
  await escape()
  expect(cancel).toHaveBeenCalledTimes(1)
  expect(find('dialog[open]')).toBe(dialog)
  await act(async () => pending.resolve({ rows: [] }))
  expect(find('dialog')).toBeNull()
  expect(find('[data-settings-page="providers"]')).not.toBeNull()
})

it.each(['編輯專案', '封存對話'])('returns from %s to the persistent menu trigger in settings', async (action) => {
  await click(button('專案與工作區'))
  const trigger = find('.neo-settings .project-more > button')
  await click(trigger)
  await click(button(action))
  expect(find('dialog[open]').contains(document.activeElement)).toBe(true)
  await escape()
  expect(find('dialog')).toBeNull()
  expect(document.activeElement).toBe(trigger)
  await escape()
  expect(find('.neo-settings')).toBeNull()
})
