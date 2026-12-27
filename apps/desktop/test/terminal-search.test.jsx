import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { Terminal } from '@xterm/xterm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SelectionDraft } from '../src/selection-draft.jsx'
import { setLanguage } from '../src/ui-language.mjs'
import { sidebarTabs } from '../src/sidebar-tabs.mjs'

vi.mock('../build/retained.mjs', () => ({}))

const screen = Array.from({ length: 52 }, (_, index) => index === 3 ? 'ERROR earlier' :
  index === 49 ? 'error later' : 'line ' + index).join('\r\n')
const snapshot = { cwd: '/fixture', screen, cols: 36, rows: 6, end: screen.length }
let dom, root, bridge, receive, attached, ready, opened, append, ManualTerminal
const find = selector => document.querySelector(selector)
const input = () => find('.neo-terminal-find input')
const button = label => find('button[aria-label="' + label + '"]')
const click = label => act(async () => button(label).click())
const sent = () => bridge.request.mock.calls.filter(([kind]) => kind === 'terminal/input')
const render = (id = 'term') => act(async () => root.render(
  <SelectionDraft.Provider value={{ sessionId: 's', append }}>
    <ManualTerminal bridge={bridge} sessionId="s" id={id} />
  </SelectionDraft.Provider>,
))
const type = value => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input(), value)
  input().dispatchEvent(new window.Event('input', { bubbles: true }))
})
async function key(target, key, options = {}) {
  const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
  await act(async () => target.dispatchEvent(event))
  return event.defaultPrevented
}
async function show() {
  await render()
  await act(async () => ready.promise)
  return opened.mock.instances.at(-1)
}
async function write(data) {
  const from = ready.end
  const end = from + data.length
  ready = Promise.withResolvers()
  await act(async () => {
    receive({ ...attached, type: 'terminal/data', from, end, data })
    await ready.promise
  })
}

beforeEach(async () => {
  dom = new JSDOM('<div class="neo-tool-sidebar"><button id="tab">Tab</button><input id="elsewhere"/>' +
    '<main style="width:218px" role="tabpanel" aria-labelledby="tab"></main></div>',
  { url: 'https://fixture.invalid', pretendToBeVisual: true })
  vi.stubGlobal('window', dom.window)
  for (const prop of ['document', 'localStorage', 'self']) vi.stubGlobal(prop, window[prop])
  for (const method of ['getComputedStyle', 'requestAnimationFrame', 'cancelAnimationFrame'])
    vi.stubGlobal(method, window[method].bind(window))
  window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })
  window.HTMLCanvasElement.prototype.getContext = () => null
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../src/terminal-bar.css', import.meta.url), 'utf8')
  document.head.append(style)
  const { createRoot } = await import('react-dom/client')
  ManualTerminal = (await import('../src/ManualTerminal.jsx')).ManualTerminal
  root = createRoot(find('main'))
  opened = vi.spyOn(Terminal.prototype, 'open')
  append = vi.fn()
  ready = Promise.withResolvers()
  bridge = {
    onEvent(listener) { receive = listener; return () => {} },
    request: vi.fn(async (kind, owner) => {
      if (kind === 'terminal/attach') {
        attached = owner
        return snapshot
      }
      if (kind === 'terminal/ack') {
        ready.end = owner.end
        ready.resolve()
      }
    }),
  }
})

afterEach(async () => {
  await act(async () => root.unmount())
  setLanguage('zh-Hant')
  dom.window.close()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('searches the real xterm scrollback, without pasting, reporting an input or offering an implicit quote', async () => {
  find('#tab').focus()
  const term = await show()
  expect(term.options.allowProposedApi).toBe(false)
  expect(document.activeElement).toBe(term.textarea)
  expect(button('回到底部')).toBeNull()
  const paste = vi.spyOn(term, 'paste')
  expect(await key(term.textarea, 'F', { ctrlKey: true, shiftKey: true, code: 'KeyF', keyCode: 70 })).toBe(true)
  expect(document.activeElement).toBe(input())
  expect(window.getComputedStyle(input()).minWidth).toBe('0px')
  expect(button('Git 指令')).toBeNull()
  await type('error')
  expect(term.getSelection()).toBe('error')
  expect(term.getSelectionPosition().start.y).toBe(49)
  await key(input(), 'Enter')
  expect(term.getSelectionPosition().start.y).toBe(3)
  expect(term.getSelection()).toBe('ERROR')
  expect(button('回到底部')).toBeTruthy()
  expect(find('.neo-selection-add')).toBeNull()
  await key(input(), 'Enter', { shiftKey: true })
  expect(term.getSelectionPosition().start.y).toBe(49)
  await click('往上搜尋')
  expect(term.getSelectionPosition().start.y).toBe(3)
  await click('回到底部')
  expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY)
  expect(document.activeElement).toBe(input())
  await key(input(), 'Escape')
  expect(input()).toBeNull()
  expect(document.activeElement).toBe(term.textarea)
  expect(term.hasSelection()).toBe(false)
  expect(find('.neo-selection-add')).toBeNull()
  expect(button('Git 指令')).toBeTruthy()
  expect(append).not.toHaveBeenCalled()
  expect(paste).not.toHaveBeenCalled()
  expect(bridge.request.mock.calls.map(([kind]) => kind)).toEqual(['terminal/attach', 'terminal/ack'])
  await act(async () => term.select(0, 49, 5))
  expect(find('.neo-selection-add')).toBeTruthy()
})

it('leaves Ctrl+F to the shell and ignores composition keys while the find field owns input', async () => {
  const term = await show()
  await key(term.textarea, 'f', { ctrlKey: true, code: 'KeyF', keyCode: 70 })
  expect(sent()).toHaveLength(1)
  expect(sent()[0][1].data).toBe('\x06')
  expect(input()).toBeNull()
  await key(term.textarea, 'f', { metaKey: true, code: 'KeyF', keyCode: 70 })
  await type('error')
  await act(async () => input().dispatchEvent(new window.CompositionEvent('compositionstart', { bubbles: true })))
  expect(await key(input(), 'Enter')).toBe(false)
  expect(await key(input(), 'Escape', { keyCode: 229 })).toBe(false)
  expect(await key(input(), 'ArrowUp', { isComposing: true })).toBe(false)
  expect(term.getSelectionPosition().start.y).toBe(49)
  await act(async () => input().dispatchEvent(new window.CompositionEvent('compositionend', { bubbles: true })))
  expect(document.activeElement).toBe(input())
  expect(term.getSelectionPosition().start.y).toBe(49)
  expect(sent()).toHaveLength(1)
  expect(append).not.toHaveBeenCalled()
})

it('keeps tab shortcuts local to the search field in the actual sidebar', async () => {
  const { ToolSidebar } = await import('../src/ToolSidebar.jsx')
  const store = sidebarTabs(window.localStorage, 'terminal-test')
  const tab = 'terminal:' + crypto.randomUUID()
  store.show(tab)
  const reopen = vi.fn()
  await act(async () => root.render(<ToolSidebar layout={store.snapshot()} store={store}
    bridge={bridge} view={{ sessionId: 's', jobs: [] }} workspace="fixture" reopen={reopen} />))
  await act(async () => ready.promise)
  await click('搜尋終端機')
  await type('keep')
  for (const keyName of ['t', 'w']) await key(input(), keyName, { ctrlKey: true })
  await key(input(), 't', { ctrlKey: true, shiftKey: true })
  expect(store.snapshot().tabs).toEqual([tab])
  expect(reopen).not.toHaveBeenCalled()
  expect(input().value).toBe('keep')
  expect(bridge.request.mock.calls.map(([kind]) => kind)).toEqual(['terminal/attach', 'terminal/ack'])
})

it('finds wide text split across terminal rows and keeps subsequent mouse selections independent', async () => {
  const term = await show()
  await write('\r\n' + 'x'.repeat(32) + '編譯失敗')
  await click('搜尋終端機')
  await type('編譯失敗')
  expect(term.getSelection()).toBe('編譯失敗')
  expect(find('.neo-selection-add')).toBeNull()
  await act(async () => term.select(0, 3, 5))
  await click('關閉搜尋')
  expect(term.getSelection()).toBe('ERROR')
  expect(append).not.toHaveBeenCalled()
  expect(sent()).toEqual([])
})

it('drops an old find and never redirects the next keystroke to a reattaching terminal', async () => {
  const first = await show()
  await click('搜尋終端機')
  await type('error')
  const original = attached
  ready = Promise.withResolvers()
  await act(async () => receive({ ...original, type: 'terminal/resync', end: screen.length }))
  await vi.waitFor(() => expect(opened).toHaveBeenCalledTimes(2))
  await act(async () => ready.promise)
  expect(attached.watch).not.toBe(original.watch)
  expect(input()).toBeNull()
  expect(document.activeElement).not.toBe(first.textarea)
  expect(document.activeElement).not.toBe(opened.mock.instances[1].textarea)
  expect(opened.mock.instances[1].hasSelection()).toBe(false)
  expect(sent()).toEqual([])
})

it('picks up a later first hit but keeps an older selection in place during continuing output', async () => {
  const term = await show()
  await click('搜尋終端機')
  await type('failure')
  expect(find('[role=status]').textContent).toBe('無相符項目')
  await write('\r\nfailure')
  await act(async () => new Promise(resolve => setTimeout(resolve, 300)))
  expect(term.getSelection()).toBe('failure')
  expect(find('[role=status]')).toBeNull()
  await type('error')
  await click('往上搜尋')
  const top = term.buffer.active.viewportY
  await write('\r\nerror\r\nnext\r\n'.repeat(25))
  expect(term.buffer.active.viewportY).toBe(top)
  expect(term.getSelectionPosition().start.y).toBe(3)
  expect(button('回到底部')).toBeTruthy()
  await click('關閉搜尋')
  await click('回到底部')
  expect(document.activeElement).toBe(term.textarea)
  expect(button('回到底部')).toBeNull()
  expect(sent()).toEqual([])
})

it('does not take focus from another control during delayed attachment', async () => {
  const delayed = Promise.withResolvers()
  bridge.request.mockImplementationOnce(() => delayed.promise)
  find('#tab').focus()
  await render()
  find('#elsewhere').focus()
  await act(async () => { delayed.resolve(snapshot); await ready.promise })
  expect(document.activeElement).toBe(find('#elsewhere'))
  expect(sent()).toEqual([])
})

it.each([['zh-Hant', '搜尋終端機', '回到底部'], ['zh-Hans', '搜索终端', '回到底部'], ['en', 'Find in terminal', 'Jump to bottom']])(
  'allows scrollback navigation after exit without a new terminal or input in %s', async (language, search, bottom) => {
    setLanguage(language)
    const term = await show()
    await act(async () => receive({ ...attached, type: 'terminal/exit', end: ready.end, exitCode: 1 }))
    await click(search)
    await type('earlier')
    expect(button(bottom)).toBeTruthy()
    expect(term.getSelection()).toBe('earlier')
    expect(sent()).toEqual([])
    expect(opened).toHaveBeenCalledOnce()
  },
)
