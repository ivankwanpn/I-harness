import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ReviewDiff } from '../src/ReviewDiff.jsx'
import { SelectionDraft } from '../src/selection-draft.jsx'
import { diffMatches, diffSections } from '../src/review-diff-navigation.mjs'
import { setLanguage } from '../src/ui-language.mjs'

// Exercise the real retained preview and its paging without a desktop build.
// The reference tree does not install React. Resolve it from this app.
vi.mock('../build/retained.mjs', async () => {
  const { readFile } = await import('node:fs/promises')
  const { createRequire } = await import('node:module')
  const { Script } = await import('node:vm')
  const { transform } = await import('esbuild')
  const { parseUnifiedDiff } = await import('../../../baseline/packages/desktop/src/renderer/review/unified-diff.ts')
  const { uiText } = await import('../src/ui-language.mjs')
  const file = new URL('../../../baseline/packages/desktop/src/renderer/vendor/zcode/LightweightDiffPreview.tsx', import.meta.url)
  const { code } = await transform(await readFile(file, 'utf8'), { loader: 'tsx', jsx: 'automatic', format: 'cjs' })
  const module = {}, load = createRequire(import.meta.url)
  new Script(code).runInNewContext({ module, require: id => {
    if (id.endsWith('/unified-diff.ts')) return { parseUnifiedDiff }
    if (id.endsWith('/i18n.ts')) return { useText: () => uiText }
    return load(id)
  } })
  return { ...module.exports, parseUnifiedDiff }
})

const header = ['diff --git a/a.js b/a.js', 'index 1234..abcd 100644', '--- a/a.js', '+++ b/a.js']
const patch = [...header, '@@ -1 +1 @@', '-old', '+same Same', '@@ -22 +23 @@ name', '-value', '+added'].join('\r\n')
let dom, root
beforeEach(async () => {
  dom = new JSDOM('<main></main>', { url: 'https://desktop.invalid/' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('localStorage', dom.window.localStorage)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const { createRoot } = await import('react-dom/client')
  root = createRoot(document.querySelector('main'))
})
afterEach(async () => {
  await act(async () => root.unmount())
  setLanguage('zh-Hant')
  dom.window.close()
  vi.unstubAllGlobals()
})

const render = text => act(async () => root.render(<ReviewDiff text={text} />))
const find = selector => document.querySelector(selector)
const button = label => [...document.querySelectorAll('button')].find(el =>
  (el.getAttribute('aria-label') ?? el.textContent.trim()) === label)
const click = label => act(async () => button(label).click())
const current = () => find('[data-current] code')
const visible = () => [...document.querySelectorAll('.zc-diff code')].map(el => el.textContent)
const input = () => find('input[type=search]')
const type = value => act(async () => {
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input(), value)
  input().dispatchEvent(new window.Event('input', { bubbles: true }))
})
async function key(key, options = {}) {
  const event = new window.KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options })
  await act(async () => document.activeElement.dispatchEvent(event))
  return event.defaultPrevented
}

function mountedReview(text = patch) {
  const source = { sessionId: 'ledger', path: 'src/a.js', revision: 'b'.repeat(40), version: 'first' }
  const draft = { sessionId: 'ledger', owner: {}, append: vi.fn(() => true) }
  const show = (data = source) => act(async () => {
    root.render(<SelectionDraft.Provider value={{ ...draft }}><ReviewDiff source={data} text={text} /></SelectionDraft.Provider>)
  })
  return { source, draft, show }
}

async function selectRows(first, last = first, start = 0) {
  const selection = document.getSelection()
  const range = document.createRange()
  range.setStart(first.firstChild, start)
  range.setEnd(last, last.childNodes.length)
  selection.removeAllRanges()
  selection.addRange(range)
  await act(async () => last.dispatchEvent(new window.Event('pointerup', { bubbles: true })))
}
const quote = () => find('.neo-selection-add')
const byRow = n => find('[data-diff-row="' + n + '"] code')

it('quotes only a range of a compacted file diff with both old and new positions', async () => {
  const { draft, show, source } = mountedReview()
  await show()
  expect(byRow(3)).toBeNull()
  await selectRows(byRow(5), byRow(6))
  await act(async () => quote().click())
  expect(draft.append).toHaveBeenCalledWith('差異節錄 · src/a.js · 原第 1 行 · 新第 1 行 · bbbbbbbbbb', '-old\n+same Same')
  expect(quote()).toBeNull()
  await selectRows(byRow(6), byRow(6), 6)
  await show({ ...source, version: 'replacement' })
  expect(quote()).toBeNull()
  await selectRows(byRow(5))
  draft.owner = {}
  await show({ ...source, version: 'replacement' })
  expect(quote()).toBeNull()
  await show({ ...source, sessionId: 'elsewhere' })
  await selectRows(byRow(5))
  expect(quote()).toBeNull()
  expect(draft.append).toHaveBeenCalledTimes(1)
})

it('adds a matching line only by explicit choice, and uses the selection inside a mark verbatim', async () => {
  const { draft, show } = mountedReview()
  await show()
  await click('搜尋差異')
  await type('same')
  const line = () => find('.neo-diff-quote-line')
  expect(draft.append).not.toHaveBeenCalled()
  await act(async () => line().click())
  expect(draft.append).toHaveBeenCalledWith('差異節錄 · src/a.js · 新第 1 行 · bbbbbbbbbb', '+same Same')
  await selectRows(find('mark'))
  await act(async () => quote().click())
  expect(draft.append).toHaveBeenLastCalledWith('差異節錄 · src/a.js · 新第 1 行 · bbbbbbbbbb', 'same')
  draft.disabled = true
  await show()
  expect(line().disabled).toBe(true)
  await selectRows(current())
  expect(quote().disabled).toBe(true)
  await type('abcd')
  expect(line()).toBeNull()
  expect(quote()).toBeNull()
  expect(draft.append).toHaveBeenCalledTimes(2)
})

it('distinguishes the tail after an omission, skips hidden lines and maintains locations on the second page', async () => {
  const text = [...header, '@@ -0,0 +1,900 @@', ...Array.from({ length: 900 }, (_, n) => '+item ' + (n+1))].join('\n')
  const { draft, show } = mountedReview(text)
  await show()
  await selectRows(byRow(403), byRow(506))
  expect(quote()).toBeNull()
  await selectRows(byRow(904))
  await act(async () => quote().click())
  expect(draft.append).toHaveBeenCalledWith('差異節錄 · src/a.js · 新第 900 行 · bbbbbbbbbb', '+item 900')
  await click('逐段瀏覽差異')
  await click('下一段')
  await selectRows(byRow(804), byRow(805))
  await act(async () => quote().click())
  expect(draft.append).toHaveBeenLastCalledWith('差異節錄 · src/a.js · 新第 800–801 行 · bbbbbbbbbb', '+item 800\n+item 801')
})

it('clears stale selections before reusing a page for the same lines at different positions', async () => {
  const text = ['@@ -0,0 +1,845 @@', ...Array(845).fill('+same')].join('\n')
  const { draft, show } = mountedReview(text)
  await show()
  await click('逐段瀏覽差異')
  await selectRows(byRow(2), byRow(3))
  expect(quote()).toBeTruthy()
  await click('下一段')
  expect(quote()).toBeNull()
  expect(byRow(2)).toBeNull()
  await selectRows(byRow(802), byRow(803))
  const button = quote()
  button.focus()
  document.getSelection().removeAllRanges()
  await act(async () => button.click())
  expect(draft.append).toHaveBeenCalledTimes(1)
  expect(draft.append).toHaveBeenCalledWith('差異節錄 · src/a.js · 新第 802–803 行 · bbbbbbbbbb', '+same\n+same')
  await selectRows(byRow(802))
  await click('回到差異摘要')
  expect(quote()).toBeNull()
})

it('finds a literal in the omitted middle of a long multi-file patch without changing lines or numbering', async () => {
  const rows = [
    'diff --git a/old b/old', 'deleted file mode 100644', '--- a/old', '+++ /dev/null', '@@ -1,480 +0,0 @@',
    ...Array.from({ length: 480 }, (_, i) => '-removed ' + i),
    'diff --git a/new b/new', 'new file mode 100644', '--- /dev/null', '+++ b/new', '@@ -0,0 +1,920 @@',
    ...Array.from({ length: 920 }, (_, i) => i === 263 ? '+\tA.[1]  preserve  ' : '+added ' + i),
    '\\ No newline at end of file',
  ]
  await render(rows.join('\r\n'))
  expect(button('逐段瀏覽差異')).toBeTruthy()
  expect(visible()).not.toContain(rows[753])
  await click('搜尋差異')
  await type('a.[1]')
  expect(current().textContent).toBe(rows[753])
  expect(find('mark').textContent).toBe('A.[1]')
  expect(find('[data-current]').dataset.kind).toBe('added')
  expect(find('[data-current] .zc-diff-gutter').textContent).toBe('264')
  expect(find('.neo-diff-position').textContent).toContain('a/new b/new')
  expect(find('.neo-diff-position').textContent).toContain('差異第 754 行')
  expect(visible()).toEqual(rows.slice(353, 1153))
  const selection = document.createRange()
  selection.selectNodeContents(current())
  expect(selection.toString()).toBe(rows[753])
  await click('自動換行')
  expect(find('.neo-review-lines').dataset.wrap).toBe('false')
  expect(current().textContent).toBe(rows[753])
  await click('返回差異檢閱')
  expect(button('逐段瀏覽差異')).toBeTruthy()
  await click('逐段瀏覽差異')
  expect(visible()).toEqual(rows.slice(0, 800))
  await click('下一段')
  expect(visible()).toEqual(rows.slice(800))
})

it('cycles real hunk headers in both directions and keeps deletion, creation and rename metadata intact', async () => {
  const lines = [
    'diff --git a/old b/new', 'similarity index 60%', 'rename from old', 'rename to new',
    '--- a/old', '+++ b/new', '@@ -9 +0,0 @@', '-@@ -1 +1 @@',
    '@@ -10,0 +12 @@ title', '+@@ -2 +2 @@', ' @@ -3 +3 @@', '@@ invalid @@',
  ]
  const text = lines.join('\n')
  expect(diffSections(text).hunks).toEqual([6, 8])
  await render(text)
  expect(button('Git 標頭')).toBeUndefined()
  await click('上一個差異區段')
  expect(current().textContent).toBe(lines[8])
  expect(find('[role=status]').textContent).toBe('區段 2 / 2')
  expect(find('[data-kind=removed] .zc-diff-gutter').textContent).toBe('9')
  expect(find('[data-kind=added] .zc-diff-gutter').textContent).toBe('12')
  await click('下一個差異區段')
  expect(current().textContent).toBe(lines[6])
  expect(visible()).toEqual(lines)
  await click('返回差異檢閱')
  await render(lines.slice(0, 4).join('\n'))
  expect(button('下一個差異區段')).toBeUndefined()
  await click('搜尋差異')
  await type('rename to')
  expect(current().textContent).toBe('rename to new')
})

it('supports Enter, Shift+Enter and F3 without consuming IME input, then restores focus and the original preview', async () => {
  await render(patch)
  button('自動換行').focus()
  expect(await key('f', { ctrlKey: true })).toBe(true)
  expect(document.activeElement).toBe(input())
  await type('same')
  expect(find('mark').textContent).toBe('same')
  expect(find('[role=status]').textContent).toBe('1 / 2')
  expect(await key('Enter', { isComposing: true })).toBe(false)
  expect(await key('Enter', { keyCode: 229 })).toBe(false)
  expect(find('mark').textContent).toBe('same')
  await key('Enter')
  expect(find('mark').textContent).toBe('Same')
  await key('Enter', { shiftKey: true })
  expect(find('mark').textContent).toBe('same')
  await key('F3', { shiftKey: true })
  expect(find('mark').textContent).toBe('Same')
  await type('missing')
  expect(find('[role=status]').textContent).toBe('找不到符合的文字')
  expect(button('下一處符合文字').disabled).toBe(true)
  expect(await key('Escape')).toBe(true)
  expect(input()).toBeNull()
  expect(document.activeElement).toBe(button('搜尋差異'))
  expect(visible()).toEqual(patch.split('\r\n').slice(4))
})

it('reveals a matching hidden Git header temporarily, respects explicit expansion and drops stale positions', async () => {
  await render(patch)
  await click('搜尋差異')
  await type('1234..abcd')
  expect(current().textContent).toBe(header[1])
  expect(button('Git 標頭').getAttribute('aria-pressed')).toBe('true')
  await click('返回差異檢閱')
  expect(button('Git 標頭').getAttribute('aria-pressed')).toBe('false')
  await click('Git 標頭')
  await click('搜尋差異')
  await type('same')
  expect(visible()).toEqual(patch.split('\r\n'))
  await render('diff --git a/B b/B\nold mode 100644\nnew mode 100755')
  expect(input()).toBeNull()
  expect(current()).toBeNull()
  expect(visible()).toEqual(['diff --git a/B b/B', 'old mode 100644', 'new mode 100755'])
})

it('retains original offsets for unicode, repeated literals and a long line', () => {
  const matches = diffMatches([{ line: 'İ😀[x]' }, { line: '[x]'.repeat(100000) }], '[X]')
  expect(matches.count).toBe(100001)
  expect(matches.at(0)).toEqual({ row: 0, start: 3, end: 6 })
  expect(matches.at(100000)).toEqual({ row: 1, start: 299997, end: 300000 })
  expect(matches.at(100001)).toBeUndefined()
})

it.each([['zh-Hant', '搜尋差異', '下一個差異區段', '區段 1 / 2'],
  ['zh-Hans', '搜索差异', '下一个差异区段', '区段 1 / 2'],
  ['en', 'Find in diff', 'Next hunk', 'Hunk 1 / 2']])('labels the find and hunk controls in %s', async (language, search, next, status) => {
  setLanguage(language)
  await render(patch)
  await click(next)
  expect(find('[role=status]').textContent).toBe(status)
  await click(search)
  expect(input().getAttribute('aria-label')).toBe(search)
})
