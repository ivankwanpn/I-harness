import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import { expect, it } from 'vitest'
import messageMarkdown from '../src/message-markdown.mjs'

const display = (text) => renderToStaticMarkup(<Markdown remarkPlugins={[messageMarkdown]}>{text}</Markdown>)

it('keeps drive separators in local document links and accepts explicit paths with spaces', () => {
  expect(display(String.raw`[Doc](D:\work\.notes\_draft.md)`)).toContain('href="/D:/work/.notes/_draft.md"')
  expect(display('Before [Doc](D:/work/New Report.html) after')).toBe(
    '<p>Before <a href="/D:/work/New%20Report.html">Doc</a> after</p>')
  expect(display('[Doc](file:///D:/work/one.pdf)')).toContain('href="/D:/work/one.pdf"')
  expect(display('[Doc][here]\n\n[here]: D:\\work\\.notes\\report.md')).toContain('href="/D:/work/.notes/report.md"')
  for (const s of ['![Img](D:/work/Some sheet.jpg)', '[text](https://example.org/Some words.html)',
    '\\[text](D:/work/Some words.html)', '~~~\n[text](D:/work/Some words.html)\n~~~'])
    expect(display(s)).not.toContain('<a href="/D:')
})

it('recognizes emphasis around CJK punctuation without a separating space', () => {
  expect(display('**執行紀錄：**主代理讀取兩個檔案。')).toContain('<strong>執行紀錄：</strong>主代理')
  expect(display('結果**「已完成」**全部通過')).toContain('結果<strong>「已完成」</strong>全部通過')
  expect(display('**用量：**20 tokens')).toContain('<strong>用量：</strong>20 tokens')
})

it('leaves inline and fenced code alone and retains tables, task lists and strikethrough', () => {
  const literal = '**執行紀錄：**主代理'
  expect(display('\u0060' + literal + '\u0060')).toContain('<code>' + literal + '</code>')
  expect(display('~~~\n' + literal + '\n~~~')).toContain('<pre><code>' + literal)
  expect(display('狀態 | 結論\n---|---\n已讀 | **結果：**正常')).toContain('<table>')
  expect(display('- [x] 完成')).toContain('type="checkbox"')
  expect(display('~~before~~')).toContain('<del>before</del>')
})

it('keeps the line ending before a closing fence in the code copied from the timeline', () => {
  const code = '  中文 🧪\r\n\t// e\u0301  \r\n\r\n'
  expect(display('~~~js\r\n' + code + '~~~')).toContain('class="language-js">' + code + '</code>')
  expect(display('~~~\n  x\n~~~')).toContain('<code>  x\n</code>')
})
