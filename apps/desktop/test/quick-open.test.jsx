import React, { act } from 'react'
import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { QuickOpen } from '../src/QuickOpen.jsx'
import { adjacentSession, bindings, commandQuery, keyAction, matchingCommands } from '../src/workbench-commands.mjs'
import { useWorkbenchCommands } from '../src/use-workbench-commands.mjs'

const local = { id: 'a', name: 'Studio', path: '/testing/studio', archived: [{ id: 'old', birth: 'old-birth' }] }
const remote = { id: 'b', name: 'Other', path: '/testing/other' }
const state = { projects: [], folders: [local, remote] }
const chats = [
  { id: 'first', birth: 'one', updatedAt: 4 }, { id: 'second', birth: 'two', updatedAt: 2 },
  { id: 'old', birth: 'old-birth', updatedAt: 5 },
]
let root, props
const el = (selector) => document.querySelector(selector)
const input = () => el('[role=combobox]')
const rows = () => [...document.querySelectorAll('[role=option]')]
const labels = () => rows().map((r) => r.querySelector('span').textContent)
const press = (key, options = {}, target = input()) => act(async () => {
  target.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }))
})
const type = (value) => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input(), value)
  input().dispatchEvent(new window.Event('input', { bubbles: true }))
})
const wait = (ms = 200) => act(() => vi.advanceTimersByTimeAsync(ms))
const render = (overrides) => act(async () => {
  Object.assign(props, overrides)
  root.render(<QuickOpen {...props} />)
})

beforeEach(async () => {
  const { window } = new JSDOM('<main></main>', { url: 'https://quick.test' })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  vi.stubGlobal('window', window)
  vi.stubGlobal('document', window.document)
  vi.stubGlobal('localStorage', window.localStorage)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.HTMLDialogElement.prototype.showModal = function () { this.open = true }
  window.HTMLDialogElement.prototype.close = function () { this.open = false }
  const { createRoot } = await import('react-dom/client')
  root = createRoot(el('main'))
  props = {
    current: 'first', scope: 'a', sessions: chats, sort: 'recent', mode: 'all',
    hasFiles: true, openFile: vi.fn(), close: vi.fn(), findMessages: vi.fn(),
    navigation: {
      bridge: {
        request: vi.fn(async name => name === 'navigation/sessions'
          ? { sessions: [{ id: 'other', title: '新工作', birth: 'other-birth', updatedAt: 6 }] }
          : { items: [] }),
        onEvent: () => () => {},
      },
      state, tree: {}, label: (id) => ({ first: '第一次', second: '第二次', old: 'archived' })[id],
      pickConversation: vi.fn(),
    },
    commands: [{ id: 'general', label: '設定', keys: 'Ctrl+,', Icon: () => <i />, alias: 'preferences', run: vi.fn() }],
  }
})
afterEach(async () => {
  await act(async () => root.unmount())
  window.close()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

it.each(['Escape', 'Ctrl+K', 'button', 'backdrop', 'cancel', 'command'])(
  'restores the original selection before dismissing via %s', async action => {
    const field = document.createElement('textarea')
    field.className = 'composer-input'
    field.value = '四月的報表保留草稿。'
    document.body.prepend(field)
    field.focus()
    field.setSelectionRange(2, 6, 'backward')
    field.scrollTop = 35
    // Model Chromium returning focus without an insertion point.
    window.HTMLDialogElement.prototype.close = function () {
      this.open = false
      field.focus()
      field.setSelectionRange(0, 0)
      field.scrollTop = 0
    }
    await render({ mode: 'actions' })
    if (action === 'Escape') await press('Escape')
    if (action === 'Ctrl+K') await press('k', { ctrlKey: true, code: 'KeyK' })
    if (action === 'button') await act(async () => el('.neo-quick-escape').click())
    if (action === 'backdrop') await act(async () => el('dialog').click())
    if (action === 'cancel') await act(async () =>
      el('dialog').dispatchEvent(new window.Event('cancel', { cancelable: true })))
    if (action === 'command') await press('Enter')
    expect(props.close).toHaveBeenCalledOnce()
    expect(document.activeElement).toBe(field)
    expect(field.selectionStart).toBe(2)
    expect(field.selectionEnd).toBe(6)
    expect(field.selectionDirection).toBe('backward')
    expect(field.scrollTop).toBe(35)
    expect(props.commands[0].run).toHaveBeenCalledTimes(action === 'command' ? 1 : 0)
  },
)

it.each(['replacement', 'changed', 'other control', 'empty'])(
  'only restores the selection for the same composer, including an empty caret (%s)', async scenario => {
    const old = document.createElement('textarea')
    old.className = scenario === 'other control' ? 'settings-field' : 'composer-input'
    old.value = scenario === 'empty' ? '' : 'keep'
    document.body.prepend(old)
    old.focus()
    old.setSelectionRange(0, 0)
    const restore = vi.spyOn(old, 'setSelectionRange')
    window.HTMLDialogElement.prototype.close = function () {
      this.open = false
      document.querySelector('textarea').focus()
    }
    await render()
    if (scenario === 'replacement') old.replaceWith(old.cloneNode(true))
    if (scenario === 'changed') old.value = 'next'
    await press('Escape')
    expect(restore).toHaveBeenCalledTimes(scenario === 'empty' ? 1 : 0)
  },
)

it('opens on recent local conversations without a disk scan and excludes hidden sessions', async () => {
  await render()
  await wait()
  expect(document.activeElement).toBe(input())
  expect(labels()).toEqual(['第二次', '設定'])
  expect(props.navigation.bridge.request).not.toHaveBeenCalled()
  await press('Enter')
  expect(props.navigation.pickConversation).toHaveBeenCalledWith(local, 'second')
  expect(props.close).toHaveBeenCalledOnce()
})

it('selects an action by alias or its binding and honours IME and key repeat', async () => {
  await render()
  await type('>PrefERences')
  await wait()
  expect(labels()).toEqual(['設定'])
  await type('>ctrl+,')
  await press('Enter', { isComposing: true })
  await press('Enter', { keyCode: 229 })
  await press('Enter', { repeat: true })
  expect(props.commands[0].run).not.toHaveBeenCalled()
  await press('Enter')
  expect(props.commands[0].run).toHaveBeenCalledOnce()
  expect(props.navigation.bridge.request).not.toHaveBeenCalled()
})

it('lets a short hint distinguish same-title chats without renaming or reordering them', async () => {
  const ids = ['qa-a1', 'qa-b2']
  const sessions = ids.map((id, i) => ({ id, birth: 'private-log-' + i, updatedAt: 2 - i }))
  await render({ mode: 'conversations', current: 'other', sessions, navigation: {
    ...props.navigation, state: { projects: [], folders: [local] }, label: () => '相同的提問',
  } })
  await wait()
  expect(labels()).toEqual(['相同的提問', '相同的提問'])
  expect(rows().map(row => row.querySelector('small').textContent)).toEqual(['Studio · #qa-a', 'Studio · #qa-b'])
  expect(rows()[1].title).not.toContain('private-log')
  await type('qa-b')
  await wait()
  expect(rows()[0].title).toContain('#qa-b')
  await press('Enter')
  expect(props.navigation.pickConversation).toHaveBeenCalledExactlyOnceWith(local, 'qa-b2')
})

it('keeps the selected chat anchored when another folder finishes reading', async () => {
  let resolve
  props.navigation.bridge.request = vi.fn(() => new Promise(done => { resolve = done }))
  await render({ mode: 'conversations' })
  await press('ArrowDown')
  expect(el('[aria-selected=true]').textContent).toContain('第二次')
  await act(async () => resolve({ sessions: [{ id: 'new', title: 'Newest', updatedAt: 20 }] }))
  expect(labels()[0]).toBe('Newest')
  expect(el('[aria-selected=true]').id).toBe(input().getAttribute('aria-activedescendant'))
  await press('Enter')
  expect(props.navigation.pickConversation).toHaveBeenCalledWith(local, 'second')
})

it('does not execute a different command if an explicitly selected result disappears', async () => {
  await render()
  await press('ArrowDown')
  expect(el('[aria-selected=true]').textContent).toContain('設定')
  await render({ commands: [] })
  await press('Enter')
  expect(props.navigation.pickConversation).not.toHaveBeenCalled()
  expect(props.close).not.toHaveBeenCalled()
  await press('ArrowUp')
  await press('Enter')
  expect(props.navigation.pickConversation).toHaveBeenCalledWith(local, 'second')
})

it('puts actual visits first without opening another workspace or ordering by a background update', async () => {
  const entry = { folderId: 'b', sessionId: 'other', birth: 'remote-birth', title: '昨天的工作' }
  props.navigation.visits = { recent: [entry], pending: false, go: vi.fn() }
  await render()
  expect(labels()[0]).toBe(entry.title)
  expect(props.navigation.bridge.request).not.toHaveBeenCalled()
  await press('Enter')
  expect(props.navigation.visits.go).toHaveBeenCalledWith(entry)
  expect(props.navigation.pickConversation).not.toHaveBeenCalled()
})

it('navigates by folder and chat identity only after explicit selection', async () => {
  await render()
  await type('#新工作')
  expect(labels()[0]).toBe('新工作')
  expect(props.navigation.pickConversation).not.toHaveBeenCalled()
  await press('Enter')
  expect(props.navigation.pickConversation).toHaveBeenCalledWith(remote, 'other')
  expect(props.findMessages).not.toHaveBeenCalled()
})

it('passes the query to full text search rather than sending a message', async () => {
  await render()
  await type('#需要原文')
  await press('Enter')
  expect(props.findMessages).toHaveBeenCalledWith('all', '需要原文')
})

it('isolates the file picker, ignores obsolete reads and descends into a directory without closing', async () => {
  let old
  const request = props.navigation.bridge.request = vi.fn(async (method, p) => {
    if (method === 'closeFilePicker') return
    if (p.query === 'src') return new Promise((resolve) => { old = resolve })
    if (p.query === '新') return { items: [{ kind: 'directory', path: '新/' }] }
    return { items: [{ kind: 'file', path: '新/樣本.txt' }] }
  })
  await render()
  await type('@src')
  await wait()
  await type('@新')
  await wait()
  expect(request.mock.calls[1][1]).toMatchObject({ query: '新', sessionId: 'first', surface: 'quick-open' })
  await act(async () => old({ items: [{ kind: 'file', path: 'old.js' }] }))
  expect(labels()).toEqual(['新'])
  await press('Enter')
  expect(props.close).not.toHaveBeenCalled()
  await wait()
  expect(labels()).toEqual(['樣本.txt'])
  await press('Enter')
  expect(props.openFile).toHaveBeenCalledWith('新/樣本.txt')
  await act(async () => root.render(null))
  expect(request).toHaveBeenLastCalledWith('closeFilePicker', expect.objectContaining({ surface: 'quick-open' }))
})

it('opens a quoted workspace path or an exact position without searching a different root', async () => {
  await render({ mode: 'files', workspace: 'D:\\project' })
  await type('"D:\\project\\Docs\\April Report.html"')
  expect(labels()).toEqual(['April Report.html'])
  await press('Enter')
  expect(props.openFile).toHaveBeenCalledExactlyOnceWith('Docs/April Report.html')
  await act(async () => root.render(null))
  await render({ mode: 'files', workspace: 'D:\\project' })
  await type('D:/projects/other.md')
  await press('Enter')
  expect(props.openFile).toHaveBeenCalledOnce()
  await type('src/main.ts:40:5')
  await press('Enter')
  expect(props.openFile).toHaveBeenLastCalledWith('src/main.ts', { line: 40, column: 5 })
})

it('does not call a file picker in a window without a workspace', async () => {
  await render({ current: undefined, scope: undefined, sessions: [], hasFiles: false })
  await type('@some')
  await wait()
  expect(props.navigation.bridge.request).not.toHaveBeenCalled()
  await press('Escape')
  expect(props.close).toHaveBeenCalledOnce()
})

it('binds primary shortcuts to a single active workbench and leaves modal, terminal and side inputs alone', async () => {
  const findMessages = vi.fn(), setPanel = vi.fn(), launchTool = vi.fn()
  function Shortcuts() {
    const editor = React.useRef()
    useWorkbenchCommands({
      view: { sessionId: 'first', birth: 'active' }, info: {}, sessions: chats, sidebar: {}, activity: {},
      editor, navigation: {}, findMessages, setPanel, launchTool, openPage: vi.fn(),
    })
    return <><textarea ref={editor} /><div className="xterm"><textarea /></div><div className="neo-linked-chat"><textarea /></div></>
  }
  await act(async () => root.render(<Shortcuts />))
  for (const field of document.querySelectorAll('textarea')) {
    await press('f', { ctrlKey: true, code: 'KeyF' }, field)
    await press('k', { metaKey: true, code: 'KeyK' }, field)
    await press('t', { ctrlKey: true, altKey: true, code: 'KeyT' }, field)
  }
  const dialog = document.createElement('dialog')
  dialog.open = true
  document.body.append(dialog)
  await press('k', { ctrlKey: true }, el('textarea'))
  expect(findMessages.mock.calls).toEqual([['session']])
  expect(setPanel.mock.calls).toEqual([['quick:all']])
  expect(launchTool.mock.calls).toEqual([['terminal']])
})

it('retains original key scopes and checks the action registry for collisions', () => {
  const k = { ctrlKey: true, key: 'k', code: 'KeyK' }
  expect(keyAction(k)).toBe('quick')
  for (const patch of [{ defaultPrevented: true }, { isComposing: true }, { repeat: true },
    { keyCode: 229 }, { getModifierState: () => true }, { key: 'Dead' }, { metaKey: true }])
    expect(keyAction({ ...k, ...patch })).toBeUndefined()
  expect(new Set(Object.values(bindings)).size).toBe(Object.keys(bindings).length)
  expect(adjacentSession(chats.map(s => ({ s })), 'first', -1)).toBe('old')
  expect(commandQuery('#abc', 'files')).toEqual({ section: 'files', text: '#abc' })
  expect(matchingCommands([{ label: 'A B' }, { label: 'A' }], 'Ａ')[0].label).toBe('A')
})
