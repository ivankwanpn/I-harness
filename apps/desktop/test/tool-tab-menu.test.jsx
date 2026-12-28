import { JSDOM } from 'jsdom'
import React, { act, useSyncExternalStore } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { sidebarTabs } from '../src/sidebar-tabs.mjs'
import { sideTab } from '../src/side-chat.mjs'

vi.mock('../build/retained.mjs', () => ({}))
vi.mock('../src/ManualTerminal.jsx', () => ({ ManualTerminal: () => null }))
vi.mock('../src/ManualBrowser.jsx', () => ({ ManualBrowser: vi.fn(() => null) }))
vi.mock('../src/SidebarFiles.jsx', () => ({ WorkspaceFileBrowser: vi.fn(() => null) }))

let root, store, props, writeText, fileAction, ToolSidebar
const find = selector => document.querySelector(selector)
const tab = key => document.querySelectorAll('[role=tab]')[store.snapshot().tabs.indexOf(key)]
const item = label => [...document.querySelectorAll('[role=menuitem]')].find(button => button.textContent === label)
const choose = label => act(async () => item(label).click())
async function open(target) {
  const event = new window.MouseEvent('contextmenu', { button: 2, bubbles: true, cancelable: true, clientX: 30, clientY: 18 })
  await act(async () => target.dispatchEvent(event))
  expect(event.defaultPrevented).toBe(true)
}
const keydown = (target, key, options) => act(async () =>
  target.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })))
function Sidebar(inputs) {
  const layout = useSyncExternalStore(store.subscribe, store.snapshot)
  return <ToolSidebar layout={layout} store={store} {...inputs} />
}
const render = options => act(async () => root.render(<Sidebar {...props} {...options} />))

beforeEach(async () => {
  const dom = new JSDOM('<main></main>', { url: 'https://fixture.invalid' })
  vi.stubGlobal('window', dom.window)
  for (const prop of ['document', 'localStorage', 'self']) vi.stubGlobal(prop, window[prop])
  writeText = vi.fn()
  vi.stubGlobal('navigator', Object.assign(window.navigator, { clipboard: { writeText } }))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  ToolSidebar = (await import('../src/ToolSidebar.jsx')).ToolSidebar
  root = createRoot(find('main'))
  store = sidebarTabs(localStorage, 'test-tabs')
  fileAction = vi.fn()
  props = {
    view: { sessionId: 'fixture', birth: 'a'.repeat(64), selectionVersion: 1, jobs: [] },
    bridge: { onEvent: () => () => {}, request: vi.fn() },
    workspace: 'folder', sessionScope: 'scope', returnFocus: vi.fn(),
    fileActions: vi.fn(() => [['Copy path', null, fileAction]]),
    openLink: vi.fn(), returnToChat: vi.fn(), openExternal: vi.fn(),
    reopen: vi.fn((key, from) => store.reopen(key, from)),
  }
})

afterEach(async () => {
  await act(async () => root?.unmount())
  window.close()
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

it('opens on the indicated preview without selecting it, pins it, and forwards the exact file identity', async () => {
  const file = 'file:b/docs.md'
  store.openFile('a/docs.md', undefined, true)
  store.openFile('b/docs.md', undefined, false, { revision: 'r1', hit: { version: 'v1' } })
  const active = store.newTab()
  await render()
  await open(tab(file).querySelector('span'))
  expect(store.snapshot().current).toBe(active)
  expect(tab(file).getAttribute('aria-selected')).toBe('false')
  expect(props.fileActions.mock.calls).toEqual([[{ path: 'b/docs.md', kind: 'file', revision: 'r1', version: 'v1' }]])
  expect(item('關閉右側檔案分頁').disabled).toBe(true)
  expect(item('重新開啟最近關閉的分頁').disabled).toBe(true)
  await choose('固定預覽分頁')
  expect(store.preview()).toBeUndefined()
  expect(store.snapshot().current).toBe(active)
  expect(document.activeElement).toBe(tab(file))
  await keydown(tab(file), 'F10', { shiftKey: true, isComposing: true })
  expect(find('[role=menu]')).toBeNull()
  await keydown(tab(file), 'F10', { shiftKey: true })
  expect(item('固定預覽分頁')).toBeUndefined()
  expect(document.activeElement).toBe(item('Copy path'))
  await keydown(document.activeElement, 'Enter')
  expect(fileAction).toHaveBeenCalledTimes(1)
  await keydown(tab(file), 'ContextMenu')
  await keydown(document.activeElement, 'w', { ctrlKey: true })
  await keydown(document.activeElement, 'Escape')
  expect(find('[role=menu]')).toBeNull()
  expect(document.activeElement).toBe(tab(file))
  expect(store.snapshot().current).toBe(active)
  expect(props.bridge.request).not.toHaveBeenCalled()
})

it('closes only files on the chosen side in one update, preserving tools, drafts and original reopen positions', async () => {
  const terminal = 'terminal:' + crypto.randomUUID()
  const browser = 'browser:' + crypto.randomUUID()
  const chat = sideTab(props.view.birth, 'fixture')
  const keep = 'file:b'
  store.openFile('a', undefined, true)
  store.show(terminal)
  store.openFile('b', undefined, true)
  store.show(chat)
  store.saveSideDraft(chat, { draft: 'keep' })
  store.openFile('c', undefined, true)
  store.show(browser)
  store.show('files')
  store.openFile('d')
  const original = store.snapshot().tabs
  await render()
  const changed = vi.fn()
  store.subscribe(changed)
  await open(tab(keep))
  await choose('關閉右側檔案分頁')
  expect(changed).toHaveBeenCalledTimes(1)
  expect(store.snapshot()).toEqual({ current: keep, visible: true, tabs: ['file:a', terminal, keep, chat, browser, 'files'] })
  expect(store.sideDraft(chat)).toMatchObject({ draft: 'keep' })
  expect(store.preview()).toBeUndefined()
  expect(store.fileSelection('file:d')).toBeUndefined()
  expect(store.recent()).toEqual([{ key: 'file:c', index: 4 }, { key: 'file:d', index: 7 }])
  for (const key of ['file:c', 'file:d']) {
    await open(tab(keep))
    await choose('重新開啟最近關閉的分頁')
    expect(props.reopen).toHaveBeenLastCalledWith(key, keep)
  }
  expect(store.snapshot().tabs).toEqual(original)
  await act(async () => store.show(terminal))
  await open(tab(keep))
  await choose('關閉其他檔案分頁')
  expect(store.snapshot().tabs).toEqual([terminal, keep, chat, browser, 'files'])
  expect(store.snapshot().current).toBe(terminal)
  expect(props.bridge.request).not.toHaveBeenCalled()
  expect(sidebarTabs(localStorage, 'test-tabs').snapshot()).toEqual(store.snapshot())
  await open(tab(keep))
  expect(item('關閉其他檔案分頁').disabled).toBe(true)
  await choose('關閉此分頁')
  expect(store.snapshot().current).toBe(terminal)
  expect(document.activeElement).toBe(tab(terminal))
})

it('closes one specific native tab through its owner and leaves the active tab untouched', async () => {
  const id = crypto.randomUUID()
  const key = 'terminal:' + id
  store.show(key)
  const active = store.newTab()
  await render()
  await open(tab(key).nextElementSibling)
  expect(props.bridge.request).not.toHaveBeenCalled()
  await choose('關閉此分頁')
  expect(props.bridge.request.mock.calls).toEqual([['terminal/close', { sessionId: 'fixture', id }]])
  expect(store.snapshot()).toEqual({ current: active, tabs: [active], visible: true })
  expect(store.recent()).toEqual([])
})

it('resolves the clicked browser only on demand, including when a different tab is active', async () => {
  const id = crypto.randomUUID()
  const key = 'browser:' + id
  store.show(key)
  const active = store.newTab()
  const page = { url: 'https://fixture.invalid/a?q=1#page' }
  props.bridge.request.mockResolvedValue(page)
  await render()
  await open(tab(key))
  expect(props.bridge.request).not.toHaveBeenCalled()
  await choose('複製網址')
  expect(props.bridge.request.mock.calls).toEqual([['browser/state', { sessionId: 'fixture', id }]])
  expect(writeText.mock.calls).toEqual([[page.url]])
  page.url = 'http://fixture.invalid/b'
  await open(tab(key))
  await choose('在系統瀏覽器開啟')
  expect(props.openExternal.mock.calls).toEqual([[page.url]])
  expect(store.snapshot().current).toBe(active)
})

it('rejects unsafe or mismatched browser addresses and stale responses across tab and session changes', async () => {
  const key = 'browser:' + crypto.randomUUID()
  store.show(key)
  const active = store.newTab()
  await render()
  for (const page of [
    { url: 'file:///fixture.txt' }, { url: 'about:blank' }, { url: 'https://name:pass@fixture.invalid' },
    { id: 'wrong', url: 'https://fixture.invalid' }, {},
  ]) {
    props.bridge.request.mockResolvedValueOnce(page)
    await open(tab(key))
    await choose('在系統瀏覽器開啟')
    expect(find('[role=alert]').textContent).toBe('此分頁沒有可用的網頁網址。')
  }
  const first = Promise.withResolvers()
  props.bridge.request.mockReturnValueOnce(first.promise)
  await open(tab(key))
  await choose('複製網址')
  await act(async () => store.show(key))
  await act(async () => store.show(active))
  await act(async () => first.resolve({ url: 'https://fixture.invalid/' }))
  const second = Promise.withResolvers()
  props.bridge.request.mockReturnValueOnce(second.promise)
  await open(tab(key))
  await choose('在系統瀏覽器開啟')
  await render({ view: { ...props.view, sessionId: 'other' } })
  await act(async () => second.resolve({ url: 'https://fixture.invalid/' }))
  expect(props.openExternal).not.toHaveBeenCalled()
  expect(writeText).not.toHaveBeenCalled()
})

it('shares navigation props, keeps explicit document positions and drops open menus when scopes change', async () => {
  const { WorkspaceFileBrowser } = await import('../src/SidebarFiles.jsx')
  const { ManualBrowser } = await import('../src/ManualBrowser.jsx')
  store.openFile('docs.txt', undefined, true)
  const browser = 'browser:' + crypto.randomUUID()
  await render()
  const file = WorkspaceFileBrowser.mock.lastCall[0]
  expect(file).toMatchObject({ fileActions: props.fileActions, openLink: props.openLink, openExternal: props.openExternal, store })
  const location = { line: 42 }
  await act(async () => file.openDocument('readme.txt', location))
  expect(store.fileSelection('file:readme.txt').location).toEqual(location)
  expect(store.preview()).toBeUndefined()
  await open(tab('file:docs.txt'))
  await render({ sessionScope: 'other' })
  expect(find('[role=menu]')).toBeNull()
  expect(fileAction).not.toHaveBeenCalled()
  await act(async () => store.show(browser))
  expect(ManualBrowser.mock.lastCall[0]).toMatchObject({ openLink: props.openLink, returnToChat: props.returnToChat })
})
