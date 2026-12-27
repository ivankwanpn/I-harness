import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SidebarFile, WorkspaceFileBrowser } from '../src/SidebarFiles.jsx'
import { fileMatches, locateText, locationPages } from '../src/file-preview-navigation.mjs'
import { setLanguage } from '../src/ui-language.mjs'

vi.mock('../build/retained.mjs', () => ({}))

const path = 'src/測試 file.ts'
const version = 'v'.repeat(64)
let root, dom, bridge, scroll, clipboard
beforeEach(async () => {
  dom = new JSDOM('<main></main>', { url: 'https://fixture.invalid' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('localStorage', dom.window.localStorage)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  clipboard = vi.fn(async () => {})
  Object.defineProperty(window.navigator, 'clipboard', { value: { writeText: clipboard } })
  vi.stubGlobal('navigator', window.navigator)
  window.HTMLElement.prototype.scrollIntoView = scroll = vi.fn()
  setLanguage('zh-Hant')
  bridge = { request: vi.fn(), onEvent: () => () => {} }
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.querySelector('main'))
})
afterEach(async () => {
  await act(async () => root.unmount())
  dom.window.close()
  vi.unstubAllGlobals()
})

function pages(parts, props = {}) {
  const totalBytes = Buffer.byteLength(parts.join(''))
  let next = 0
  return parts.map(content => {
    const offset = next
    next += Buffer.byteLength(content)
    return { path, source: 'workspace', version, offset, content, totalBytes,
      ...(next < totalBytes && { nextOffset: next }), ...props }
  })
}
const show = (props = {}) => act(async () => root.render(<SidebarFile sessionId="one" path={path} bridge={bridge} {...props} />))
const find = selector => document.querySelector(selector)
const button = label => Array.from(document.querySelectorAll('button')).find(n =>
  n.getAttribute('aria-label') === label || n.textContent.trim() === label)
const click = node => act(async () => node.click())
const press = async (node, key, options = {}) => {
  const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
  await act(async () => { node.dispatchEvent(event) })
  return event.defaultPrevented
}
const type = text => act(async () => {
  const input = find('.neo-file-find input')
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, text)
  input.dispatchEvent(new window.Event('input', { bubbles: true }))
})

it('uses one-based UTF-16 positions with intact CRLF, trailing empty lines and Unicode scalars', () => {
  const text = '甲\r\n🙂あ\r\n尾\r'
  expect(locateText(text, { line: 2, column: 1 })).toEqual({ start: 3, end: 5 })
  expect(locateText(text, { line: 2, column: 2 })).toEqual({ error: 'column' })
  expect(locateText(text, { line: 2, column: 3 })).toEqual({ start: 5, end: 6 })
  expect(locateText(text, { line: 2, column: 4 })).toEqual({ start: 6, end: 6 })
  expect(locateText(text, { line: 2, column: 5 })).toEqual({ error: 'column' })
  expect(locateText('abc', { line: 1, column: 3 }, true)).toEqual({ start: 2, end: 3 })
  expect(locateText('abc', { line: 1, column: 4 }, true)).toEqual({ pending: true })
  expect(locateText(text, { line: 4 }, true)).toEqual({ pending: true })
  expect(locateText(text, { line: 4 })).toEqual({ start: 10, end: 10 })
  expect(locateText(text, { line: 0 })).toEqual({ error: 'line' })
  expect(locateText(text, { line: 2, endLine: 1 })).toEqual({ error: 'line' })
  expect(locateText('', { line: 1 })).toEqual({ start: 0, end: 0 })
})

it('opens the requested range once and copies only the relative path or the selected location', async () => {
  const chunks = pages(['first\r', '\n第二🙂行\r', '\nthird\nmore'])
  bridge.request.mockImplementation(async (kind, q) => {
    if (kind === 'suggestFiles') return { items: [] }
    if (kind === 'previewFile') return chunks.find(row => row.offset === (q.offset ?? 0))
  })
  const open = (sequence, location) => act(async () => root.render(
    <WorkspaceFileBrowser sessionId="one" path={path} workspace="/fixture" bridge={bridge}
      query="" setQuery={() => {}} choose={() => {}} selection={{ sequence, location }} />,
  ))
  await open(1, { line: 2, endLine: 3 })
  expect(find('code mark').textContent).toBe('第二🙂行\r\nthird')
  expect(find('pre code').textContent).toBe(chunks.map(p => p.content).join(''))
  expect(find('.neo-source-detail').textContent).toContain('目前版本')
  expect(scroll).toHaveBeenCalledOnce()
  const reads = () => bridge.request.mock.calls.filter(([kind]) => kind === 'previewFile').map(([, q]) => q)
  expect(reads()).toEqual([{ sessionId: 'one', path },
    ...chunks.slice(1).map(c => ({ sessionId: 'one', path, version, offset: c.offset }))])
  await click(button('複製相對路徑'))
  await click(button('複製位置 ' + path + ':2-3'))
  expect(clipboard.mock.calls).toEqual([[path], [path + ':2-3']])
  await open(1, { line: 2, endLine: 3 })
  expect(scroll).toHaveBeenCalledOnce()
  expect(reads()).toHaveLength(3)
  await open(2, { line: 2, column: 3 })
  expect(find('code mark').textContent).toBe('🙂')
  await click(button('複製位置 ' + path + ':2:3'))
  expect(clipboard).toHaveBeenLastCalledWith(path + ':2:3')
  expect(scroll).toHaveBeenCalledTimes(2)
})

it('stops a distant jump after one bounded batch and requires a gesture to continue', async () => {
  const chunks = pages(Array.from({ length: 20 }, (_, i) => 'line ' + (i + 1) + '\n'))
  bridge.request.mockImplementation(async (_, q) => chunks.find(row => row.offset === (q.offset ?? 0)))
  await show({ location: { line: Number.MAX_SAFE_INTEGER } })
  expect(bridge.request).toHaveBeenCalledTimes(locationPages)
  expect(find('mark')).toBeNull()
  await click(button('繼續定位'))
  expect(bridge.request).toHaveBeenCalledTimes(2 * locationPages)
  await click(button('繼續定位'))
  expect(bridge.request).toHaveBeenCalledTimes(20)
  expect(button('繼續定位')).toBeUndefined()
  expect(document.body.textContent).toContain('指定行號超出檔案範圍')
  expect(clipboard).not.toHaveBeenCalled()
})

it('ignores a paused read that resolves after the user continues', async () => {
  const [first, second] = pages(['start\n', 'end'])
  const late = Promise.withResolvers()
  bridge.request.mockResolvedValueOnce(first).mockReturnValueOnce(late.promise).mockResolvedValueOnce(second)
  await show({ location: { line: 2 } })
  await click(button('暫停定位'))
  expect(find('pre code').textContent).toBe(first.content)
  await click(button('繼續定位'))
  expect(find('mark').textContent).toBe('end')
  await act(async () => late.resolve({ ...second, content: 'old' }))
  expect(find('mark').textContent).toBe('end')
  expect(bridge.request).toHaveBeenCalledTimes(3)
})

it('keeps pages apart across a refresh, another session and a changed file', async () => {
  const [first, second] = pages(['old\n', 'stale'])
  const wait = Promise.withResolvers()
  bridge.request.mockResolvedValueOnce(first).mockReturnValueOnce(wait.promise)
    .mockResolvedValueOnce(first).mockResolvedValueOnce({ ...second, version: 'changed' })
    .mockResolvedValueOnce(pages(['first\nfresh'], { version: 'new' })[0])
  await show({ location: { line: 2 } })
  await click(button('重新讀取檔案'))
  expect(find('[role=alert]').textContent).toContain('檔案版本已改變')
  expect(find('pre code').textContent).toBe('old\n')
  await show({ sessionId: 'two', location: { line: 2 } })
  await act(async () => wait.resolve(second))
  expect(find('mark').textContent).toBe('fresh')
  expect(document.body.textContent).not.toContain('stale')
  expect(find('[role=alert]')).toBeNull()
})

it('keeps the last located version on a file hint and relocates only after refresh', async () => {
  let receive, watchId, reads = 0
  bridge.onEvent = fn => { receive = fn; return () => {} }
  bridge.request.mockImplementation(async (method, q) => {
    if (method === 'files/watch') { watchId = q.watchId; return { available: true } }
    if (method === 'previewFile') {
      reads++
      return pages(['first\nrevision ' + reads], { version: 'v' + reads })[0]
    }
  })
  await show({ live: true, location: { line: 2 } })
  expect(find('mark').textContent).toBe('revision 1')
  await act(async () => receive({ type: 'workspace/file-hint', sessionId: 'one', watchId }))
  expect(reads).toBe(1)
  expect(find('.neo-source-detail').textContent).not.toContain('目前版本')
  expect(document.body.textContent).toContain('畫面保留原選取版本')
  await click(button('重新讀取檔案'))
  expect(reads).toBe(2)
  expect(find('mark').textContent).toBe('revision 2')
  expect(find('.neo-source-detail').textContent).toContain('目前版本')
})

it('finds literal matches across a page boundary and cycles them without a workspace search', async () => {
  const [first, last] = pages(['before\r\nAb[', '] and\nAB[] tail'])
  bridge.request.mockResolvedValueOnce(first).mockResolvedValueOnce(last)
  await show()
  expect(await press(find('pre'), 'f', { ctrlKey: true, shiftKey: true })).toBe(false)
  expect(await press(find('pre'), 'f', { ctrlKey: true })).toBe(true)
  const field = find('.neo-file-find input')
  expect(document.activeElement).toBe(field)
  await type('ab[]')
  expect(find('.neo-file-find [role=status]').textContent).toContain('僅搜尋已載入範圍')
  expect(find('mark')).toBeNull()
  await click(button('讀取下一頁'))
  expect(find('mark').textContent).toBe('Ab[]')
  expect(find('pre').textContent).toBe(first.content + last.content)
  expect(find('.neo-file-find [role=status]').textContent).toBe('1 / 2')
  expect(button('複製位置 ' + path + ':2')).toBeDefined()
  expect(await press(field, 'Enter', { isComposing: true })).toBe(false)
  expect(find('mark').textContent).toBe('Ab[]')
  expect(await press(field, 'Enter')).toBe(true)
  expect(find('mark').textContent).toBe('AB[]')
  expect(button('複製位置 ' + path + ':3')).toBeDefined()
  await press(field, 'Enter', { shiftKey: true })
  expect(find('mark').textContent).toBe('Ab[]')
  await press(field, 'F3', { shiftKey: true })
  expect(find('mark').textContent).toBe('AB[]')
  await click(button('下一處符合文字'))
  expect(find('mark').textContent).toBe('Ab[]')
  await type('no such text')
  expect(find('.neo-file-find [role=status]').textContent).toBe('找不到符合的文字')
  await press(field, 'Escape')
  expect(find('.neo-file-find')).toBeNull()
  expect(document.activeElement).toBe(button('搜尋本檔'))
  expect(bridge.request.mock.calls.map(([kind]) => kind)).toEqual(['previewFile', 'previewFile'])
})

it('starts a search at an existing hit and can read the beginning of that same Git revision', async () => {
  const revision = 'a'.repeat(40)
  const [first, next] = pages(['needle\n', 'tail'], { revision, source: 'proposal' })
  const hit = { path, version, offset: next.offset, lineOffset: next.offset, line: 2, column: 1, matchBytes: 4 }
  bridge.request.mockResolvedValueOnce(next).mockResolvedValueOnce(first).mockResolvedValueOnce(next)
  await show({ revision, hit })
  expect(find('.neo-source-detail').textContent).not.toContain('目前版本')
  expect(find('mark').textContent).toBe('tail')
  await press(find('pre'), 'f', { metaKey: true })
  await type('needle')
  expect(find('mark')).toBeNull()
  await click(button('從頭讀取'))
  expect(find('mark').textContent).toBe('needle')
  expect(bridge.request).toHaveBeenLastCalledWith('previewFile', { sessionId: 'one', path, revision, version, offset: 0 })
  await click(button('讀取下一頁'))
  expect(find('pre').textContent).toBe('needle\ntail')
  await click(button('關閉搜尋'))
  expect(find('mark')).toBeNull()
  expect(button('複製位置 ' + path + ':2:1')).toBeUndefined()
})

it('copies the selected multi-line position only, and ignores a range replaced before the click', async () => {
  bridge.request.mockResolvedValue(pages(['private\r\n甲🙂\r\n乙\r\nend'])[0])
  await show()
  const code = find('pre code'), text = code.firstChild
  async function select() {
    await act(async () => {
      document.getSelection().setBaseAndExtent(text, text.data.indexOf('end'), text, text.data.indexOf('甲'))
      code.dispatchEvent(new window.MouseEvent('pointerup', { bubbles: true }))
    })
  }
  await select()
  expect(clipboard).not.toHaveBeenCalled()
  const position = '複製位置 ' + path + ':2-3'
  await click(button(position))
  expect(clipboard).toHaveBeenCalledWith(path + ':2-3')
  await select()
  document.getSelection().setBaseAndExtent(text, 0, text, 1)
  await click(button(position))
  expect(clipboard).toHaveBeenCalledOnce()
  clipboard.mockRejectedValueOnce(Error('clipboard busy'))
  await click(button('複製相對路徑'))
  expect(button('複製相對路徑').getAttribute('title')).toBe('複製失敗')
  expect(bridge.request).toHaveBeenCalledOnce()
})

it.each([
  ['zh-Hant', '搜尋本檔', '複製相對路徑', '目前版本'],
  ['zh-Hans', '在文件中查找', '复制相对路径', '当前版本'],
  ['en', 'Find in file', 'Copy relative path', 'Current version'],
])('keeps search and copy accessible in a narrow %s pane', async (language, search, copy, current) => {
  setLanguage(language)
  const style = document.createElement('style')
  style.textContent = readFileSync(new URL('../src/file-preview-tools.css', import.meta.url), 'utf8')
  document.head.append(style)
  find('main').style.width = '212px'
  bridge.request.mockResolvedValue(pages(['text'])[0])
  await show()
  expect(find('.neo-source-detail').textContent).toContain(current)
  await click(button(search))
  expect(window.getComputedStyle(find('.neo-file-find')).flexWrap).toBe('wrap')
  expect(document.activeElement.getAttribute('aria-label')).toBe(search)
  await click(button(copy))
  expect(clipboard).toHaveBeenCalledWith(path)
  expect(bridge.request).toHaveBeenCalledOnce()
})

it('keeps offsets on the original text through Unicode folding and sparse result pages', () => {
  const text = 'İ🙂' + 'a.'.repeat(10000) + ' A.'
  const matches = fileMatches(text, 'a.')
  expect(matches.count).toBe(10001)
  for (const i of [0, 127, 128, 1999, 9999, 10000]) {
    const { start, end } = matches.at(i)
    expect(text.slice(start, end)).toBe(i === 10000 ? 'A.' : 'a.')
  }
})
