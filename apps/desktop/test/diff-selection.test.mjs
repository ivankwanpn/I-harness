import { JSDOM } from 'jsdom'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { parseUnifiedDiff } from '../../../baseline/packages/desktop/src/renderer/review/unified-diff.ts'
import { diffLineRange, selectedDiffRange } from '../src/diff-selection.mjs'

const patch = [
  'diff --git a/a.js b/a.js', '--- a/a.js', '+++ b/a.js', '@@ -7,4 +20,5 @@',
  ' context', '-  before🙂()', '+  after()', '+  extra\tone', ' middle', ' tail',
].join('\r\n')
let dom, doc, selection
beforeEach(() => {
  dom = new JSDOM('<main></main>')
  doc = dom.window.document
  selection = doc.getSelection()
})
afterEach(() => dom.window.close())

function render(text = patch, start = 0) {
  const rows = parseUnifiedDiff(text)
  const root = doc.createElement('section')
  root.className = 'neo-review-lines'
  root.innerHTML = '<div class="zc-diff"><div></div></div>'
  doc.body.append(root)
  const body = root.firstChild.firstChild
  const cells = new Map()
  for (let i = start; i < rows.length; i++) {
    const { line, oldLine, newLine } = rows[i]
    const row = doc.createElement('div')
    row.dataset.diffRow = String(i)
    row.innerHTML = '<span class="zc-diff-gutter"><span>' + (oldLine ?? '') + '</span><span>' +
      (newLine ?? '') + '</span></span><code></code>'
    row.lastChild.textContent = line || ' '
    body.append(row)
    cells.set(i, row.lastChild)
  }
  return {
    rows, root, code: i => cells.get(i), node: i => cells.get(i).firstChild,
    select(a, left, b, right) {
      selection.setBaseAndExtent(a, left, b, right)
      return selectedDiffRange(root, rows, selection)
    },
  }
}

it('maps reverse selections over both sides, retaining prefixes, tabs and only the selected characters', () => {
  const { node, select } = render()
  const expected = {
    text: 'fore🙂()\n+  after()\n+  extra\to', first: 5, last: 7,
    oldStart: 8, oldEnd: 8, newStart: 21, newEnd: 22,
  }
  expect(select(node(5), 5, node(7), 10)).toEqual(expected)
  expect(select(node(7), 10, node(5), 5)).toEqual(expected)
  expect(select(node(4), 0, node(8), 7)).toEqual({
    text: ' context\n-  before🙂()\n+  after()\n+  extra\tone\n middle', first: 4, last: 8,
    oldStart: 7, oldEnd: 9, newStart: 20, newEnd: 23,
  })
})

it('measures endpoints inside marks and across their adjacent nodes on a later page', () => {
  const { code, node, select } = render(patch, 5)
  code(6).innerHTML = '+  a<mark>fte</mark>r()'
  const marked = code(6).querySelector('mark').firstChild
  expect(select(marked, 2, node(6), 3)).toEqual({ text: 'aft', first: 6, last: 6, newStart: 21, newEnd: 21 })
  expect(select(code(6), 1, code(6), 2)?.text).toBe('fte')
  expect(select(marked, 1, code(6).lastChild, 1)?.text).toBe('ter')
  expect(select(node(5), 0, marked, 2)?.text).toBe('-  before🙂()\n+  aft')
})

it('keeps selected line breaks without claiming untouched rows or adding placeholder spaces', () => {
  const { node, select } = render(patch + '\n')
  expect(select(node(5), 0, node(6), 0)).toEqual({
    text: '-  before🙂()\n', first: 5, last: 5, oldStart: 8, oldEnd: 8,
  })
  expect(select(node(5), node(5).length, node(6), 4)).toEqual({
    text: '\n+  a', first: 6, last: 6, newStart: 21, newEnd: 21,
  })
  expect(select(node(9), 1, node(10), 1)?.text).toBe('tail\n')
  expect(select(node(5), node(5).length, node(6), 0)).toBeUndefined()
})

it('requires matching source text and contiguous visible row IDs, even in the middle of a selection', () => {
  const { code, node, select } = render()
  const middle = code(6).parentElement
  const read = () => select(node(5), 0, node(7), 4)
  middle.hidden = true
  expect(read()).toBeUndefined()
  middle.hidden = false
  middle.dataset.diffRow = '7'
  expect(read()).toBeUndefined()
  middle.dataset.diffRow = '6'
  code(6).textContent = '+  changed'
  expect(read()).toBeUndefined()
  middle.replaceWith(doc.createElement('p'))
  expect(read()).toBeUndefined()
  code(5).parentElement.nextSibling.remove()
  expect(read()).toBeUndefined()
})

it('does not borrow selections from gutters, another diff, another page or a different viewer', () => {
  const { root, rows, code, node, select } = render()
  const other = render()
  const gutter = code(5).previousSibling.firstChild.firstChild
  expect(select(gutter, 0, node(5), 4)).toBeUndefined()
  expect(select(node(5), 0, other.node(6), 4)).toBeUndefined()
  expect(select(other.node(5), 0, other.node(6), 4)).toBeUndefined()
  root.append(other.root)
  expect(select(node(5), 0, other.node(6), 4)).toBeUndefined()
  expect(select(node(5), 4, node(5), 4)).toBeUndefined()
  expect(selectedDiffRange(root, rows, { rangeCount: 2 })).toBeUndefined()
  code(5).parentElement.dataset.diffRow = ''
  expect(select(node(5), 1, node(5), 4)).toBeUndefined()
})

it('rejects an obsolete row index even when another line repeats the exact same text', () => {
  const { code, node, select } = render('@@ -13,2 +21,2 @@\n same\n same')
  expect(select(node(2), 1, node(2), 5)).toMatchObject({ text: 'same', oldStart: 14, newStart: 22 })
  code(2).parentElement.dataset.diffRow = '1'
  expect(select(node(2), 1, node(2), 5)).toBeUndefined()
})

it('rejects cut Unicode scalars, while preserving whole characters and combining marks', () => {
  const { node, select } = render('@@ -0,0 +1 @@\n+文🙂e\u0301尾')
  expect(select(node(1), 1, node(1), 6)?.text).toBe('文🙂e\u0301')
  expect(select(node(1), 1, node(1), 3)).toBeUndefined()
  expect(select(node(1), 3, node(1), 6)).toBeUndefined()
})

it.each(['diff --git a/b.js b/b.js\n--- a/b.js\n+++ b/b.js', '--- a/b.js\n+++ b/b.js'])(
  'refuses selection across a file header (%s)', header => {
    const { node, rows, select } = render(patch + '\n' + header + '\n@@ -1 +1 @@\n-old\n+new')
    expect(select(node(9), 1, node(rows.length - 1), 4)).toBeUndefined()
    expect(select(node(rows.length - 1), 1, node(rows.length - 1), 4)?.newStart).toBe(1)
  },
)

it('keeps only consecutive source labels per side and recognizes header-like changed code', () => {
  const hunk = render('@@ -3 +7 @@\n one\n@@ -9 +8 @@\n two')
  expect(hunk.select(hunk.node(1), 0, hunk.node(3), 4)).toEqual({
    text: ' one\n@@ -9 +8 @@\n two', first: 1, last: 3, newStart: 7, newEnd: 8,
  })
  const code = render('@@ -1 +1 @@\n--- left\n+++ right')
  expect(code.select(code.node(1), 0, code.node(2), 9)?.text).toBe('--- left\n+++ right')
})

it('uses original row indices for whole-line actions and rejects metadata or invalid source numbers', () => {
  const rows = parseUnifiedDiff(patch)
  expect(diffLineRange(rows, 4)).toEqual({
    first: 4, last: 4, text: ' context', oldStart: 7, oldEnd: 7, newStart: 20, newEnd: 20,
  })
  expect(diffLineRange(rows, 5)).toEqual({ first: 5, last: 5, text: '-  before🙂()', oldStart: 8, oldEnd: 8 })
  expect(diffLineRange(rows, 7)).toEqual({ first: 7, last: 7, text: '+  extra\tone', newStart: 22, newEnd: 22 })
  for (const i of [-1, 0, 1, 2, 3, 10, 4.5, '5']) expect(diffLineRange(rows, i)).toBeUndefined()
  expect(diffLineRange([{ line: '+x', newLine: 0 }], 0)).toBeUndefined()
})
