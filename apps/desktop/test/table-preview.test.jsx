import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { TablePreview } from '../src/TablePreview.jsx'
import { delimitedTable } from '../src/delimited-table.mjs'
import { indexReading } from '../src/report-document.mjs'
import { setLanguage } from '../src/ui-language.mjs'

const file = (content, path = 'fixtures/report.csv') => ({ path, content, version: 'v1' })
const parse = content => delimitedTable(file(content))

it.each([['CSV', ','], ['tsv', '\t']])('decodes %s fields without guessing types or changing whitespace', (ext, sep) => {
  const source = [
    '\ufeff名稱' + sep + '備註' + sep + '數值' + sep,
    '00123' + sep + '"甲' + sep + '乙\r\n下一行 ""🙂"""' + sep + '"=SUM(1,2)"' + sep + '  ',
    '2026-12-28' + sep + '""' + sep + 'TRUE' + sep + '99999999999999999999',
    'short',
  ].join('\r\n')
  expect(delimitedTable(file(source, 'data.' + ext)).rows).toEqual([
    ['名稱', '備註', '數值', ''],
    ['00123', '甲' + sep + '乙\r\n下一行 "🙂"', '=SUM(1,2)', '  '],
    ['2026-12-28', '', 'TRUE', '99999999999999999999'],
    ['short'],
  ])
})

it('distinguishes a final newline from blank records and trailing empty fields', () => {
  expect(parse('a,b\r\n').rows).toEqual([['a', 'b']])
  expect(parse('a,b\r\n\r\n').rows).toEqual([['a', 'b'], ['']])
  expect(parse('a,b\n\n,,\r""\r\n,').rows).toEqual([['a', 'b'], [''], ['', '', ''], [''], ['', '']])
  expect(parse('one,"two\nthree",').rows).toEqual([['one', 'two\nthree', '']])
  expect(parse('a,"""",\uFEFFb').rows).toEqual([['a', '"', '\uFEFFb']])
})

it('rejects malformed quoting, invalid Unicode and incomplete source pages', () => {
  for (const content of ['a,"unclosed', 'a,"quoted"x', 'a,b"c', '"x""', 'bad\0', '\ud800'])
    expect(parse(content)).toEqual({ error: 'invalid' })
  expect(delimitedTable(file('a,b', 'report.txt'))).toEqual({ error: 'invalid' })
  for (const page of [{ offset: 20 }, { nextOffset: 3 }, { totalBytes: 4 }, { truncated: true }])
    expect(delimitedTable({ ...file('a,b'), ...page })).toEqual({ error: 'limit' })
  for (const text of ['', '\ufeff']) expect(parse(text)).toEqual({ error: 'empty' })
})

it('bounds UTF-8 bytes, field length, columns, rows and the entire rendered rectangle', () => {
  const exact = ('x'.repeat(8191) + '\n').repeat(128)
  expect(Buffer.byteLength(exact)).toBe(1024 * 1024)
  expect(parse(exact).rows).toHaveLength(128)
  expect(parse(exact + 'x').error).toBe('limit')
  expect(parse(('漢'.repeat(3000) + '\n').repeat(120)).error).toBe('limit')
  expect(parse('x'.repeat(8192)).rows[0][0]).toHaveLength(8192)
  expect(parse('x'.repeat(8193)).error).toBe('limit')
  const tall = '"' + '\r\n'.repeat(4095) + '"'
  expect(parse(tall + ',' + tall).rows).toHaveLength(1)
  expect(parse(tall + '\nnext').error).toBe('limit')
  expect(parse(','.repeat(127)).rows[0]).toHaveLength(128)
  expect(parse(','.repeat(128)).error).toBe('limit')
  const full = ('a,b,c,d,e,f,g,h,i,j\n').repeat(1000)
  expect(parse(full).rows).toHaveLength(1000)
  expect(parse(full + 'x').error).toBe('limit')
  expect(parse('x\n'.repeat(1001)).error).toBe('limit')
  expect(parse('x\n'.repeat(999) + ','.repeat(10)).error).toBe('limit')
})

let dom, root, article, showSource
beforeEach(async () => {
  dom = new JSDOM('<article class="neo-reading-markdown" tabindex="0"></article>', { url: 'https://fixture.invalid' })
  vi.stubGlobal('window', dom.window)
  vi.stubGlobal('document', dom.window.document)
  vi.stubGlobal('localStorage', dom.window.localStorage)
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  setLanguage('zh-Hant')
  const { createRoot } = await import('react-dom/client')
  article = document.querySelector('article')
  root = createRoot(article)
  showSource = vi.fn()
})
afterEach(async () => {
  await act(async () => root.unmount())
  dom.window.close()
  vi.unstubAllGlobals()
})
const render = value => act(async () => root.render(<TablePreview file={value} showSource={showSource} />))

it('keeps literal formulas and markup in the real reading index and selection without generated labels', async () => {
  const source = file('id,note,formula\n0007,"<b>literal</b> ""text""\n🙂","=SUM(1,2)"\n,,')
  await render(source)
  const table = article.querySelector('table.neo-table-preview')
  expect([...table.querySelectorAll('thead th[scope=col]')].map(t => t.textContent)).toEqual(['id', 'note', 'formula'])
  expect(table.querySelectorAll('tbody td')).toHaveLength(6)
  expect(table.querySelector('input,button,a,b,script,img,iframe')).toBeNull()
  expect(table.rows[1].cells[2].textContent).toBe('=SUM(1,2)')
  const indexed = indexReading(article)
  expect(indexed.text).toBe('id\nnote\nformula\n0007\n<b>literal</b> "text"\n🙂\n=SUM(1,2)\n')
  const text = 'literal</b> "text"\n🙂'
  const start = indexed.text.indexOf(text)
  const selection = document.getSelection()
  selection.addRange(indexed.range(start, start + text.length))
  expect(selection.toString()).toBe(text)
  expect(showSource).not.toHaveBeenCalled()
  await render({ ...source, version: 'v2', content: 'title\nreplacement' })
  expect(indexReading(article).text).toBe('title\nreplacement\n')
})

it('keeps horizontal overflow on the outer reader and distinguishes the first row without extra text', async () => {
  const style = document.createElement('style')
  style.textContent = ['document-preview', 'table-preview'].map(name =>
    readFileSync(new URL('../src/' + name + '.css', import.meta.url), 'utf8')).join('\n')
  document.head.append(style)
  article.style.width = '200px'
  const columns = Array.from({ length: 32 }, (_, i) => 'column ' + i)
  await render(file(columns.join('\t') + '\r\n' + columns.join('\t'), 'table.TSV'))
  const table = article.querySelector('table')
  expect(table.rows[0].cells).toHaveLength(32)
  expect(window.getComputedStyle(article).overflow).toBe('auto')
  expect(window.getComputedStyle(table).display).toBe('table')
  expect(window.getComputedStyle(table).overflow).toBe('visible')
  expect(window.getComputedStyle(table.querySelector('th')).position).toBe('sticky')
  expect(window.getComputedStyle(table.querySelector('td')).whiteSpace).toBe('pre-wrap')
  await render(file('"very\ntall",column\nx,y'))
  expect(article.querySelector('table').dataset.sticky).toBe('false')
})

it.each([
  ['x,"broken', '無法判讀這份表格。'],
  ['', '表格沒有內容。'],
  ['x'.repeat(8193), '這份表格超出預覽上限。'],
])('offers an explicit source action on fallback (%#)', async (source, message) => {
  await render(file(source))
  expect(article.querySelector('table')).toBeNull()
  expect(article.querySelector('[role=status]').textContent).toContain(message)
  expect(showSource).not.toHaveBeenCalled()
  const button = article.querySelector('button')
  expect(button.textContent).toBe('檢視原始碼')
  await act(async () => button.click())
  expect(showSource).toHaveBeenCalledOnce()
})
