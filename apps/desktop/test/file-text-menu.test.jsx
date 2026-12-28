import { JSDOM } from 'jsdom'
import React, { act, useRef } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SelectionDraft, SelectionRegion, fileSelectionLabel, fileSelectionPath } from '../src/selection-draft.jsx'
import { SidebarFile } from '../src/SidebarFiles.jsx'
import { useComposerReferences } from '../src/use-composer-references.mjs'

vi.mock('../build/retained.mjs', () => ({}))

const path = 'src/帳本.ts', version = 'v1', revision = 'r1'
const excerpt = '月結🙂\r\n第二筆\r\n'
const content = '標題\r\n' + excerpt + '月結'
const file = { path, version, revision, source: 'proposal', offset: 0, content, totalBytes: Buffer.byteLength(content) }
const find = selector => document.querySelector(selector)
const items = () => [...document.querySelectorAll('[role=menuitem]')]
const labels = () => items().map(button => button.textContent)
const choose = name => act(async () => items().find(button => button.textContent === name).click())
async function press(target, key, options) {
  const event = new window.KeyboardEvent('keydown', { key, ...options, bubbles: true, cancelable: true })
  await act(async () => { target.dispatchEvent(event) })
  return event.defaultPrevented
}
async function open(target, x = 25) {
  const event = new window.MouseEvent('contextmenu', { button: 2, clientX: x, clientY: 42, bubbles: true, cancelable: true })
  await act(async () => { target.dispatchEvent(event) })
  return event.defaultPrevented
}
function select() {
  const mark = find('mark')
  document.getSelection().setBaseAndExtent(mark.nextSibling, excerpt.length - 2, mark.firstChild, 0)
}

let dom, root, scope, draft, bridge, copy, fileActions, whole, props, outside
function Preview({ source, anchor, actions, disabled, selectionVersion, busy }) {
  const editor = useRef(null)
  const { selectionDraft } = useComposerReferences({
    sessionId: 'one', birth: 'a'.repeat(64), selectionVersion, disabled, scope, bridge, draft, editor,
    issue: vi.fn(), closeDrawer() {}, locked: () => false, update(next) { draft.current = next },
  })
  return <SelectionDraft.Provider value={selectionDraft}>
    <textarea ref={editor} defaultValue={draft.current.text} />
    <section onContextMenu={outside}>
      <SelectionRegion sessionId="one" source={source} text={!busy && source.content} fileActions={actions}
        label={range => fileSelectionLabel(source, anchor, range)}
        locationFor={range => fileSelectionPath(source, anchor, range)}>
        <pre tabIndex={0}><code>{'標題\r\n'}<mark>月結</mark>{source.content.slice(6)}</code></pre>
      </SelectionRegion>
    </section>
  </SelectionDraft.Provider>
}
const render = update => act(async () => {
  Object.assign(props, update)
  root.render(<Preview {...props} />)
})
beforeEach(async () => {
  dom = new JSDOM('<main></main>', { url: 'https://fixture.invalid' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('localStorage', dom.window.localStorage)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  copy = vi.fn(async () => {})
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: copy } })
  vi.stubGlobal('navigator', window.navigator)
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  window.Range.prototype.getClientRects = () => [new window.DOMRect(12, 36, 50, 18), new window.DOMRect(90, 36, 60, 18)]
  const { createRoot } = await import('react-dom/client')
  root = createRoot(find('main'))
  draft = { current: { text: '保留我的草稿', delivery: 'queue' } }
  bridge = { request: vi.fn(async () => file), onEvent: () => () => {} }
  scope = { current: { id: 'one' } }
  whole = vi.fn()
  outside = vi.fn()
  fileActions = vi.fn(() => [['複製相對路徑', null, whole]])
  props = { source: file, actions: fileActions, selectionVersion: 1 }
})
afterEach(async () => {
  await act(async () => root.unmount())
  dom.window.close()
  vi.unstubAllGlobals()
})

it('copies exact raw text across a search mark and quotes the selected version without changing the draft', async () => {
  await render()
  const editor = find('textarea')
  editor.setSelectionRange(1, 4, 'backward')
  select()
  expect(await open(find('mark'))).toBe(true)
  expect(labels()).toEqual(['複製選取文字', '複製位置', '引用至草稿'])
  await choose('複製選取文字')
  expect(copy).toHaveBeenCalledExactlyOnceWith(excerpt)
  expect(document.activeElement).toBe(find('pre'))
  select()
  await open(find('code'))
  await choose('複製位置')
  expect(copy).toHaveBeenLastCalledWith(path + ':2-3')
  select()
  await open(find('mark'))
  await choose('引用至草稿')
  expect(draft.current).toMatchObject({ text: '保留我的草稿', delivery: 'queue',
    references: [{ name: path + ':2-3 · r1 · v1', content: excerpt }] })
  expect(document.activeElement).toBe(editor)
  expect([editor.selectionStart, editor.selectionEnd, editor.selectionDirection]).toEqual([1, 4, 'backward'])
  expect(fileActions).not.toHaveBeenCalled()
  expect(bridge.request).not.toHaveBeenCalled()
  expect(outside).not.toHaveBeenCalled()
})

it('uses file actions outside the fragments of an old selection and forwards only the verified file identity', async () => {
  await render()
  select()
  expect(await open(find('code'), 75)).toBe(true)
  expect(fileActions).toHaveBeenCalledExactlyOnceWith({ path, kind: 'file', version, revision })
  expect(labels()).toEqual(['複製相對路徑'])
  await choose('複製相對路徑')
  expect(whole).toHaveBeenCalledOnce()
  expect(copy).not.toHaveBeenCalled()
  expect(bridge.request).not.toHaveBeenCalled()
})

it('uses a pinned line only on the matching page and honours a disabled draft', async () => {
  const source = { ...file, offset: 500 }
  const anchor = { path, version, lineOffset: 500, line: 40 }
  await render({ source, disabled: true })
  select()
  await open(find('mark'))
  expect(labels()).toEqual(['複製選取文字', '引用至草稿'])
  expect(items()[1].disabled).toBe(true)
  await render({ anchor })
  expect(find('[role=menu]')).toBeNull()
  find('pre').focus()
  select()
  expect(await press(find('pre'), 'F10', { shiftKey: true })).toBe(true)
  await choose('複製位置')
  expect(copy).toHaveBeenCalledExactlyOnceWith(path + ':41-42')
  expect(draft.current.references).toBeUndefined()
})

it('rejects recycled owners, replaced versions and a new selection at another occurrence', async () => {
  await render()
  select()
  await open(find('mark'))
  await render({ selectionVersion: 2 })
  expect(find('[role=menu]')).toBeNull()
  await open(find('code'))
  await render({ source: { ...file, version: 'v2' } })
  expect(find('[role=menu]')).toBeNull()
  const first = find('mark').firstChild
  document.getSelection().setBaseAndExtent(first, 0, first, first.length)
  expect(document.getSelection().toString()).toBe('月結')
  await open(find('mark'))
  const node = find('code').lastChild
  document.getSelection().setBaseAndExtent(node, node.length - 2, node, node.length)
  await choose('引用至草稿')
  expect(document.getSelection().toString()).toBe('月結')
  expect(draft.current.references).toBeUndefined()
  expect(whole).not.toHaveBeenCalled()
  expect(copy).not.toHaveBeenCalled()
})

it('does not intercept a shared region, unavailable preview, invalid DOM or IME shortcut', async () => {
  await render({ actions: undefined })
  select()
  expect(await open(find('mark'))).toBe(false)
  await render({ actions: fileActions, busy: true })
  expect(await open(find('mark'))).toBe(false)
  await render({ busy: false })
  expect(await press(find('pre'), 'ContextMenu', { isComposing: true })).toBe(false)
  find('mark').textContent = 'different'
  expect(await open(find('mark'))).toBe(false)
  expect(find('[role=menu]')).toBeNull()
  expect(outside).toHaveBeenCalledTimes(3)
  expect(fileActions).not.toHaveBeenCalled()
})

it('leaves the real file search open and uses no additional reads when copying a marked hit', async () => {
  await act(async () => root.render(<SidebarFile path={path} revision={revision} bridge={bridge}
    sessionId="one" fileActions={fileActions} />))
  expect(await press(find('pre'), 'f', { ctrlKey: true })).toBe(true)
  const input = find('.neo-file-find input')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, '月結')
    input.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  const hit = find('mark').firstChild
  document.getSelection().setBaseAndExtent(hit, 0, hit, 2)
  await open(find('mark'))
  expect(labels()).toEqual(['複製選取文字', '複製位置'])
  copy.mockRejectedValueOnce(Error('clipboard detail'))
  await choose('複製選取文字')
  expect(copy).toHaveBeenCalledExactlyOnceWith('月結')
  expect(find('[role=alert]').textContent).toBe('複製失敗')
  expect(find('.neo-file-find input').value).toBe('月結')
  expect(find('.neo-file-find [role=status]').textContent).toBe('1 / 2')
  expect(bridge.request.mock.calls.map(([name]) => name)).toEqual(['previewFile'])
})
