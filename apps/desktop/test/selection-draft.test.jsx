import { JSDOM } from 'jsdom'
import { readFileSync } from 'node:fs'
import React, { act, useRef } from 'react'
import { Terminal } from '@xterm/xterm'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { referenceLimits } from '@ih-neo/core'
import { useComposerReferences } from '../src/use-composer-references.mjs'
import { fileSelectionLabel, SelectionDraft, SelectionRegion, selectedTextRange } from '../src/selection-draft.jsx'
import { selectedSourceOffset } from '../src/FileReferences.jsx'
import { SidebarFile } from '../src/SidebarFiles.jsx'
import { LocalCommandPage } from '../src/LocalCommands.jsx'
import { RecordedOutputs } from '../src/RecordedOutputs.jsx'
import { shellTab } from '../src/command-activity.mjs'
import { setLanguage } from '../src/ui-language.mjs'

vi.mock('../build/retained.mjs', () => ({}))

let dom, root, draft, editor, bridge, scope, issue, locked, owner
const view = { sessionId: 'main', birth: 'a'.repeat(64), selectionVersion: 1 }
const button = () => document.querySelector('.neo-selection-add')
const render = (content, props = {}) => act(async () => root.render(<Workbench {...view} {...props}>{content}</Workbench>))
function Workbench({ children, ...props }) {
  const field = useRef(null)
  const { selectionDraft } = useComposerReferences({
    bridge, scope, editor: field, draft, issue, closeDrawer() {}, locked: () => locked,
    update(next) { draft.current = next }, ...props,
  })
  owner = selectionDraft
  return <SelectionDraft.Provider value={selectionDraft}>
    <textarea ref={field} defaultValue={draft.current.text} />
    {children}
  </SelectionDraft.Provider>
}

beforeEach(async () => {
  dom = new JSDOM('<div id="app"></div>', { url: 'https://fixture.invalid', pretendToBeVisual: true })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('localStorage', dom.window.localStorage)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  setLanguage('zh-Hant')
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.getElementById('app'))
  draft = { current: { text: 'keep my draft', delivery: 'queue' } }
  scope = { current: { id: 'main' } }
  issue = vi.fn()
  locked = false
  bridge = { request: vi.fn(async () => {}), onEvent: vi.fn(() => () => {}) }
})
afterEach(async () => {
  await act(async () => root.unmount())
  dom.window.close()
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

async function select(node, start, end, target = node.parentNode, tail = node) {
  await act(async () => {
    document.getSelection().setBaseAndExtent(node, start, tail, end)
    target.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true }))
  })
}
const click = () => act(async () => button().click())

it('adds just the selected versioned file lines, retaining whitespace, caret and delivery', async () => {
  const path = 'src/測試 file.ts', content = 'ignored😀\r\n  selected\r\nsecond line\r\nprivate'
  const file = { content, path, version: 'blob-id', revision: 'commit-id', source: 'proposal', offset: 0, totalBytes: 45 }
  bridge.request.mockResolvedValue(file)
  await render(<SidebarFile sessionId="main" path={path} revision={file.revision} bridge={bridge} />)
  editor = document.querySelector('textarea')
  editor.setSelectionRange(3, 6, 'backward')
  const node = document.querySelector('pre code').firstChild
  await select(node, content.indexOf('private'), content.indexOf('  selected'))
  expect(draft.current.references).toBeUndefined()
  expect(selectedSourceOffset(node.parentNode, file, document.getSelection())).toBeUndefined()
  expect(button().textContent).toBe('加入草稿')
  await click()
  expect(draft.current).toMatchObject({ text: 'keep my draft', delivery: 'queue', references: [{
    kind: 'file', name: path + ':2-3 · commit-id · blob-id', content: '  selected\r\nsecond line\r\n',
  }] })
  expect(draft.current.references[0].id).toBeTruthy()
  expect(document.activeElement).toBe(editor)
  expect([editor.selectionStart, editor.selectionEnd, editor.selectionDirection]).toEqual([3, 6, 'backward'])
  expect(bridge.request.mock.calls.map(([method]) => method)).toEqual(['previewFile'])
  expect(button()).toBeNull()
})

it('maps marked text to original bytes without inventing a line or changing symbol rules', async () => {
  const content = '甲🙂hi there', path = 'test.ts', version = 'v'
  const file = { content, path, version, offset: 500 }
  await render(<pre>甲🙂<mark>hi</mark> there</pre>)
  const pre = document.querySelector('pre')
  await select(pre.querySelector('mark').firstChild, 0, 4, pre, pre.lastChild)
  const selection = document.getSelection()
  const range = selectedTextRange(pre, content, selection)
  expect(range.text).toBe('hi the')
  expect(selectedSourceOffset(pre, file, selection)).toEqual({ offset: 507, text: 'hi the' })
  expect(fileSelectionLabel(file, null, range)).toBe('test.ts · 位元組位置 507 · v')
  const hit = { path, version, line: 70, lineOffset: 500 }
  expect(fileSelectionLabel(file, hit, range)).toBe('test.ts:70 · v')
  expect(fileSelectionLabel(file, { ...hit, version: 'old' }, range)).not.toContain(':70')
  expect(selectedTextRange(pre, 'changed', selection)).toBeUndefined()
  await select(pre.firstChild, 1, 2)
  expect(selectedTextRange(pre, content, selection)).toBeUndefined()
  await select(pre.firstChild, 0, 1, pre, document.getElementById('app'))
  expect(selectedTextRange(pre, content, selection)).toBeUndefined()
})

it.each([['zh-Hant', '將選取文字加入草稿'], ['zh-Hans', '将选中文字加入草稿'], ['en', 'Add selected text to draft']])(
  'supports keyboard selection and activation in %s', async (locale, title) => {
    setLanguage(locale)
    await render(<SelectionRegion sessionId="main" source="out" text="only this" label={() => 'fixture'}>
      <pre tabIndex={0}>only this</pre>
    </SelectionRegion>)
    const pre = document.querySelector('pre')
    pre.focus()
    const key = new window.KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'a', ctrlKey: true })
    await act(async () => { pre.dispatchEvent(key) })
    expect(key.defaultPrevented).toBe(true)
    expect(button().getAttribute('aria-label')).toBe(title)
    await act(async () => {
      button().focus()
      document.getSelection().removeAllRanges()
      document.dispatchEvent(new window.Event('selectionchange'))
    })
    expect(draft.current.references).toBeUndefined()
    await click()
    expect(draft.current.references[0].content).toBe('only this')
  },
)

it('refuses stale, locked and oversized selections without replacing the draft', async () => {
  const region = (text, source) => <SelectionRegion sessionId="main" source={source} text={text} label={() => 'sample'}>
    <pre>{text}</pre>
  </SelectionRegion>
  const choose = () => select(document.querySelector('pre').firstChild, 0, 5)
  await render(region('first output', 1))
  await choose()
  locked = true
  await click()
  locked = false
  await render(region('first output', 2))
  expect(button()).toBeNull()
  await choose()
  const old = owner
  await render(region('first output', 2), { birth: 'b'.repeat(64) })
  expect(button()).toBeNull()
  expect(old.append('old', 'old')).toBe(false)
  await choose()
  await render(region('first output', 2), { birth: 'b'.repeat(64), selectionVersion: 2 })
  expect(button()).toBeNull()
  await render(region('測'.repeat(referenceLimits.bytes / 3 + 1), 3))
  await select(document.querySelector('pre').firstChild, 0, referenceLimits.bytes / 3 + 1)
  await click()
  expect(issue).toHaveBeenCalledWith('選取文字超過 48 KiB，請縮小範圍。')
  expect(draft.current).toEqual({ text: 'keep my draft', delivery: 'queue' })
  expect(bridge.request).not.toHaveBeenCalled()
})

it('does not relabel text from a different session or a stale DOM range', async () => {
  const region = <SelectionRegion sessionId="main" source="r" text="first second" label={() => 'sample'}>
    <pre>first second</pre>
  </SelectionRegion>
  await render(region)
  const node = document.querySelector('pre').firstChild
  await select(node, 0, 5)
  document.getSelection().setBaseAndExtent(node, 6, node, 12)
  await click()
  expect(draft.current.references).toBeUndefined()
  await select(node, 0, 5)
  const previous = owner
  scope.current = { id: 'other' }
  await render(region, { sessionId: 'other' })
  expect(button()).toBeNull()
  expect(previous.append('stale', 'old')).toBe(false)
  expect(draft.current.references).toBeUndefined()
})

it('keeps long selections separate from symbol lookup and honors locks and the attachment limit', async () => {
  const content = 'a'.repeat(257)
  const panel = <SelectionRegion sessionId="main" source="sample" text={content} label={() => 'excerpt'}>
    <pre>{content}</pre>
  </SelectionRegion>
  await render(panel, { hasVideo: true })
  const pre = document.querySelector('pre')
  await select(pre.firstChild, 0, content.length)
  expect(selectedSourceOffset(pre, { content, offset: 0 }, document.getSelection())).toBeUndefined()
  expect(button().disabled).toBe(true)
  await render(panel, { disabled: true })
  expect(button().disabled).toBe(true)
  await render(panel)
  draft.current.references = Array.from({ length: referenceLimits.count }, (_, i) => ({ kind: 'file', name: 'part' + i }))
  await click()
  expect(issue).toHaveBeenCalledWith('每則訊息最多引用 8 個項目。')
  expect(draft.current.references).toHaveLength(referenceLimits.count)
  draft.current.references.pop()
  await click()
  expect(draft.current.references.at(-1).content).toBe(content)
})

it('adds an exact rendered file excerpt and a distinct raw range with original output provenance', async () => {
  const file = { path: 'src/main.ts', content: 'outside\nselected\nprivate', version: 'file-v1', offset: 0 }
  const text = JSON.stringify(file)
  const record = { ref: 'ref-1', sourceSessionId: 'main', revision: 4, callId: 'call', exact: true,
    tool: 'read_file', provenance: 'native' }
  bridge.request.mockResolvedValue({ kind: 'read', offset: 0, text, totalUnits: text.length, record })
  await render(<RecordedOutputs bridge={bridge} view={view} initialRef="ref-1" />)
  await select(document.querySelector('.neo-tool-preview pre').firstChild, 8, 16)
  await click()
  const original = document.querySelector('.neo-output-original')
  original.open = true
  const at = text.indexOf('private')
  await select(original.querySelector('pre').firstChild, at, at + 7)
  await click()
  const [preview, raw] = draft.current.references
  expect(preview.name).toContain('src/main.ts:2 · file-v1')
  expect(preview.name).toContain('ref-1')
  expect(preview.content).toBe('selected')
  expect(raw.name).toContain('UTF-16 ' + at + '–' + (at + 7))
  expect(raw.content).toBe('private')
  expect(bridge.request.mock.calls.map(([method]) => method)).toEqual(['outputs/page'])
})

it('keeps unknown outcomes and absolute UTF-16 positions when quoting a saved command page', async () => {
  const record = { tool: 'run_local_command', ref: 'failed-run', callId: 'step', revision: 5, exact: true,
    errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN', provenance: 'native', sourceSessionId: 'main' }
  bridge.request.mockResolvedValue({ kind: 'read', offset: 200, text: '🙂failed here', totalUnits: 400, record })
  await render(<RecordedOutputs bridge={bridge} view={view} initialRef={record.ref} />)
  await select(document.querySelector('.neo-output-original pre').firstChild, 2, 8)
  await click()
  const [ref] = draft.current.references
  expect(ref.name).toContain('結果未知')
  expect(ref.name).toContain('UTF-16 202–208')
  expect(ref.content).toBe('failed')
})

it('invalidates a changed output tail and quotes only the selected error stream', async () => {
  const id = 'b'.repeat(32), tab = shellTab(view.birth, id)
  const show = status => render(<LocalCommandPage view={view} tab={tab} bridge={bridge}
    commands={[{ id, status, owned: true, command: 'private command' }]} />)
  const output = tail => ({ id, running: false, stdout: { tail: 'private result' }, stderr: { tail } })
  bridge.request.mockResolvedValueOnce(output('first trace')).mockResolvedValueOnce(output('later trace'))
  await show('running')
  const error = () => document.querySelector('pre[aria-label="最近的標準錯誤"]')
  await select(error().firstChild, 0, 5)
  expect(button()).not.toBeNull()
  await show('failed')
  expect(button()).toBeNull()
  await select(error().firstChild, 0, 5)
  await click()
  expect(draft.current.references).toMatchObject([{ content: 'later', name: '最近的標準錯誤 · ' + id + ' · 失敗' }])
  expect(bridge.request.mock.calls.map(([method]) => method)).toEqual(['local-command/details', 'local-command/details'])
})

it('quotes a real xterm selection in a narrow pane without forwarding a command or stale cells', async () => {
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../src/composer-references.css', import.meta.url), 'utf8')
  document.head.append(style)
  document.getElementById('app').style.width = '218px'
  window.matchMedia = () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} })
  window.HTMLCanvasElement.prototype.getContext = () => null
  vi.stubGlobal('getComputedStyle', dom.window.getComputedStyle.bind(dom.window))
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} })
  vi.stubGlobal('requestAnimationFrame', window.requestAnimationFrame.bind(window))
  vi.stubGlobal('cancelAnimationFrame', window.cancelAnimationFrame.bind(window))
  vi.stubGlobal('self', window)
  const { ManualTerminal } = await import('../src/ManualTerminal.jsx')
  const opened = vi.spyOn(Terminal.prototype, 'open')
  const show = async id => {
    const ready = Promise.withResolvers()
    bridge.request.mockImplementation(async method => {
      if (method === 'terminal/ack') ready.resolve()
      if (method === 'terminal/attach') return {
        cols: 80, rows: 24, end: 50, cwd: '/private/path', screen: 'private history\r\ncompiler error\r\nprivate output',
      }
    })
    await render(<ManualTerminal bridge={bridge} sessionId="main" id={id} />)
    await act(async () => ready.promise)
  }
  await show('one')
  const [term] = opened.mock.instances
  const dispose = vi.spyOn(term, 'dispose')
  const paste = vi.spyOn(term, 'paste')
  await act(async () => term.select(0, 1, 8))
  const range = term.getSelectionPosition()
  expect(term.getSelection()).toBe('compiler')
  expect(window.getComputedStyle(button().querySelector('span')).display).toBe('none')
  expect(button().getAttribute('aria-label')).toBe('將選取文字加入草稿')
  await act(async () => new Promise(resolve => term.write('\x1b[2;1Hreplaced', resolve)))
  expect(term.getSelectionPosition()).toEqual(range)
  expect(term.getSelection()).toBe('replaced')
  await click()
  expect(draft.current.references).toBeUndefined()
  await act(async () => term.select(9, 1, 5))
  await click()
  expect(draft.current.references).toMatchObject([{ content: 'error', name: '手動終端機 · one' }])
  expect(paste).not.toHaveBeenCalled()
  expect(bridge.request.mock.calls.map(([method]) => method)).toEqual(['terminal/attach', 'terminal/ack'])
  await act(async () => term.input('x', true))
  expect(bridge.request).toHaveBeenCalledWith('terminal/input', expect.objectContaining({ data: 'x', id: 'one' }))
  await act(async () => term.select(0, 1, 8))
  await show('two')
  expect(button()).toBeNull()
  expect(dispose).toHaveBeenCalledOnce()
  expect(opened).toHaveBeenCalledTimes(2)
})
