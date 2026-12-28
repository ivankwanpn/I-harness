import { readFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

// Exercise the real host handlers without starting Electron, a server or a browser.
const source = readFileSync(new URL('../src/manual-browser.cjs', import.meta.url), 'utf8')
function fixture() {
  const win = Object.assign(new EventEmitter(), {
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    isDestroyed: () => false, getContentSize: () => [1200, 800],
    webContents: Object.assign(new EventEmitter(), { focus: vi.fn(), getZoomFactor: () => 1 }),
  })
  const pages = [], events = [], menus = []
  const clipboard = { writeText: vi.fn() }
  const electron = {
    clipboard,
    Menu: { buildFromTemplate: template => ({ popup: () => menus.push(template) }) },
    session: { fromPartition: () => Object.assign(new EventEmitter(), {
      setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(),
    }) },
    WebContentsView: class {
      constructor({ webPreferences }) {
        this.setVisible = vi.fn()
        this.setBounds = vi.fn()
        this.setBorderRadius = vi.fn()
        let sequence = 0
        const wc = this.webContents = Object.assign(new EventEmitter(), {
          webPreferences, setWindowOpenHandler: vi.fn(), loadURL: vi.fn(async () => {}),
          url: '', getURL: () => wc.url, getTitle: () => '', isLoading: () => false,
          navigationHistory: { canGoBack: () => true, canGoForward: () => false, goBack: vi.fn() },
          isDestroyed: () => false, close: vi.fn(), copy: vi.fn(), paste: vi.fn(), reload: vi.fn(),
          findInPage: vi.fn(() => ++sequence), stopFindInPage: vi.fn(), focus: vi.fn(),
        })
        pages.push(wc)
      }
    },
  }
  const api = {}
  runInNewContext(source, { exports: api, URL, require: name => name === 'electron' ? electron : { randomUUID } })
  const host = api.manualBrowser(win, event => events.push(event), label => 'ui/' + label)
  host.select('main')
  function attach(sessionId = 'main', id = randomUUID()) {
    const mount = randomUUID()
    const run = (kind, args) => host.request('browser/' + kind, { sessionId, id, mount, ...args })
    run('attach')
    run('start')
    const show = () => run('show', { bounds: { x: 100, y: 100, width: 320, height: 480 } })
    return { id, mount, run, show }
  }
  return { host, attach, pages, events, menus, clipboard }
}

it('allows shorthand only in a submitted address and keeps invalid input out of the guest', () => {
  const { attach, pages } = fixture()
  const { run } = attach()
  expect(pages).toHaveLength(0)
  expect(() => run('navigate', { url: 'localhost:8080' })).toThrow()
  for (const url of ['not-an-address', 'file:///c:/tmp', 'data:text/plain,ok', 'javascript:alert(1)', '//example.test',
    'https://user:sensitive@example.test', 'name@example.test', 'example.test:99999', 'http:\\evil.test'])
    expect(() => run('navigate', { url, typed: true })).toThrow()
  expect(pages).toHaveLength(0)
  for (const [url, target] of [
    ['localhost:8080/demo', 'http://localhost:8080/demo'],
    ['127.0.0.1:443', 'http://127.0.0.1:443/'],
    ['[::1]:3000', 'http://[::1]:3000/'],
    ['example.test/a?x=2#p', 'https://example.test/a?x=2#p'],
    ['https://localhost:3000', 'https://localhost:3000/'],
  ]) {
    run('navigate', { url, typed: true })
    expect(pages[0].loadURL).toHaveBeenLastCalledWith(target)
  }
  expect(pages).toHaveLength(1)
  const wc = pages[0]
  expect(wc.webPreferences).toMatchObject({ sandbox: true, nodeIntegration: false, contextIsolation: true })
  expect(wc.setWindowOpenHandler.mock.calls[0][0]({ url: 'https://example.test/' })).toEqual({ action: 'deny' })
  const denied = { url: 'https://secret@example.test', preventDefault: vi.fn() }
  wc.emit('will-redirect', denied)
  expect(denied.preventDefault).toHaveBeenCalledOnce()
})

it('keeps the failed destination editable for a retry instead of reloading the previous page', () => {
  const { attach, pages } = fixture()
  const { run } = attach()
  const url = 'https://target.test/b'
  run('navigate', { url })
  const [wc] = pages
  wc.url = 'https://previous.test/'
  wc.emit('did-fail-load', {}, -105, 'ERR_NAME_NOT_RESOLVED', url, true)
  expect(run('state')).toMatchObject({ url, error: 'ERR_NAME_NOT_RESOLVED' })
  run('reload')
  expect(wc.loadURL).toHaveBeenCalledTimes(2)
  expect(wc.loadURL).toHaveBeenLastCalledWith(url)
  expect(wc.reload).not.toHaveBeenCalled()
})

it('isolates guest keys, permissions, menu callbacks and late results across tab mounts and conversations', () => {
  const { host, attach, pages, events, menus, clipboard } = fixture()
  const tab = attach()
  tab.run('navigate', { url: 'https://example.test' })
  tab.show()
  const [wc] = pages
  const key = (key, input) => {
    const event = { preventDefault: vi.fn() }
    wc.emit('before-input-event', event, { type: 'keyDown', key, ...input })
    return event.preventDefault.mock.calls.length === 1
  }
  expect(key('f', { control: true, isComposing: true })).toBe(false)
  expect(key('Escape')).toBe(false)
  for (const [value, action] of [['l', 'address'], ['f', 'find'], ['r', 'reload'], ['t', 'new'], ['w', 'close']]) {
    expect(key(value, { control: true })).toBe(true)
    expect(events.at(-1)).toMatchObject({ sessionId: 'main', id: tab.id, mount: tab.mount, action })
  }
  tab.run('find', { token: 1, query: 'a' })
  tab.run('find', { token: 2, query: 'abc' })
  tab.run('find', { token: 3, query: 'abc', forward: false })
  expect(wc.findInPage.mock.calls[2]).toEqual(['abc', { forward: false, findNext: false }])
  const result = (requestId, finalUpdate = true) => wc.emit('found-in-page', {},
    { requestId, finalUpdate, matches: 5, activeMatchOrdinal: 2 })
  result(1)
  result(3, false)
  result(3)
  expect(events.filter(e => e.type === 'browser/found')).toEqual([
    { type: 'browser/found', id: tab.id, mount: tab.mount, sessionId: 'main', token: 3, active: 2, total: 5 },
  ])
  const menu = linkURL => {
    wc.emit('context-menu', {}, { linkURL, isEditable: true, editFlags: { canCopy: true, canPaste: true } })
    return label => menus.at(-1).find(item => item.label === 'ui/' + label)
  }
  expect(menu('file:///invalid')('複製連結')).toBeUndefined()
  const link = 'https://example.test/b'
  const lookup = menu(link)
  lookup('貼上').click()
  expect(wc.paste).toHaveBeenCalledOnce()
  lookup('複製連結').click()
  expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith(link)
  lookup('在新分頁開啟連結').click()
  expect(events.at(-1)).toMatchObject({ action: 'link', url: link, mount: tab.mount })
  const reload = lookup('重新載入網頁')
  wc.emit('did-start-navigation', { isMainFrame: true })
  reload.click()
  expect(wc.reload).not.toHaveBeenCalled()
  expect(wc.stopFindInPage).toHaveBeenCalledWith('clearSelection')
  tab.run('find', { token: 4, query: 'new' })
  const copy = menu(link)('複製連結')
  const other = attach()
  other.run('navigate', { url: link })
  other.show()
  expect(pages[1].webPreferences.session).toBe(wc.webPreferences.session)
  expect(key('f', { control: true })).toBe(false)
  expect(() => tab.run('find', { token: 5, query: 'a' })).toThrow()
  copy.click()
  result(4)
  expect(clipboard.writeText).toHaveBeenCalledOnce()
  expect(events.filter(e => e.type === 'browser/found')).toHaveLength(1)
  host.select('second')
  expect(() => attach('second', tab.id)).toThrow()
  const fresh = attach('second')
  fresh.run('navigate', { url: link })
  expect(pages[2].webPreferences.session).not.toBe(wc.webPreferences.session)
  fresh.show()
  fresh.run('find', { token: 6, query: 'close' })
  fresh.run('close')
  expect(() => fresh.run('start')).toThrow()
  pages[2].emit('found-in-page', {}, { requestId: 1, finalUpdate: true, matches: 2, activeMatchOrdinal: 1 })
  expect(events.filter(e => e.type === 'browser/found')).toHaveLength(1)
  host.close()
})
