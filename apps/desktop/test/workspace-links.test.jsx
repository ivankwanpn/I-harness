import React from 'react'
import { JSDOM } from 'jsdom'
import { renderToStaticMarkup } from 'react-dom/server'
import Markdown from 'react-markdown'
import { expect, it, vi } from 'vitest'
import messageMarkdown from '../src/message-markdown.mjs'
import { openWorkspaceLink, workspaceLink } from '../src/workspace-links.mjs'
import { sidebarTabs } from '../src/sidebar-tabs.mjs'

it.each([
  ['README.md#L2', 'README.md', { line: 2 }],
  ['src/a%20b.ts:42:5', 'src/a b.ts', { line: 42, column: 5 }],
  ['./index.ts:82-94', 'index.ts', { line: 82, endLine: 94 }],
  ['docs/示範.md#L42-L56', 'docs/示範.md', { line: 42, endLine: 56 }],
  ['nested%5Csub%5C%23.md#L2-3', 'nested/sub/#.md', { line: 2, endLine: 3 }],
  ['src/sample.js', 'src/sample.js', undefined],
  ['.editorconfig', '.editorconfig', undefined],
])('opens the exact relative workspace target %s', (link, path, location) => {
  expect(workspaceLink(link)).toEqual({ path, location })
})

it('leaves non-workspace destinations, parent traversal and invalid ranges out of the reader', () => {
  for (const link of ['', null, '/file', '././a', '//server/a', 'C:/repo/a', 'file:///a', 'file:123',
    'https://example.org/a.md', 'data:text/plain,Hello', 'mailto:hello@example.org', 'example:8080',
    '../a', 'docs/%2E%2E/file', '%5C%5Cserver%5Cdocument', 'docs/a%00b', 'src/%zz',
    'a.ts?b=2', 'a.ts:1#L2', 'a.ts#anchor', 'a.ts:0', 'a.ts:17-1', 'a.ts#L1-L0', 'a.ts:2:0',
    'a.ts#L123456789123456789123456789', 'a.ts#L1#L2', 'a.ts%3Finput']) {
    expect(workspaceLink(link), String(link)).toBeUndefined()
  }
})

it('only handles explicit links from committed answers, preserving punctuation and raw code', () => {
  const html = renderToStaticMarkup(
    <Markdown remarkPlugins={[messageMarkdown]}>{'[開啟](index.ts:7) [文件](docs/a%20b.md#L2-L3) [站點](https://example.org) `fn.ts:4`'}</Markdown>,
  )
  const dom = new JSDOM('<div data-row-id="message:8"><div class="timeline-assistant">' + html + '</div></div>')
  try {
    const links = [...dom.window.document.querySelectorAll('a')]
    expect(links).toHaveLength(3)
    const open = vi.fn(), preventDefault = vi.fn()
    const rows = [{ role: 'assistant', kind: 'message', id: 'message:8' }]
    const click = (index, options = {}, items = rows) =>
      openWorkspaceLink({ button: 0, target: links[index], preventDefault, ...options }, items, open)
    click(0, { defaultPrevented: true })
    click(0, { ctrlKey: true })
    click(1, {}, [{ ...rows[0], transient: true }])
    click(1, {}, [{ ...rows[0], role: 'user' }])
    click(1, {}, [{ ...rows[0], id: 'message:9' }])
    click(2)
    expect(preventDefault).not.toHaveBeenCalled()
    click(0)
    click(1)
    expect(open.mock.calls).toEqual([
      ['index.ts', { line: 7 }],
      ['docs/a b.md', { line: 2, endLine: 3 }],
    ])
    expect(preventDefault).toHaveBeenCalledTimes(2)
  } finally { dom.window.close() }
})

it('replaces prior pinned positions on an explicit open and never saves a search extract', () => {
  let raw
  const storage = { getItem: () => raw, setItem: (_, value) => { raw = value } }
  const tabs = sidebarTabs(storage, 'test')
  const target = 'file:a.ts'
  const pinned = { hit: { version: 'older', preview: 'test selection' }, revision: 'test-snapshot' }
  tabs.openFile('a.ts', 'files', true, pinned)
  expect(tabs.fileSelection(target)).toEqual({ ...pinned, sequence: 1 })
  tabs.openFile('a.ts', undefined, true, { location: { line: 6 } })
  expect(tabs.fileSelection(target)).toEqual({ location: { line: 6 }, sequence: 2 })
  tabs.openFile('a.ts', undefined, true)
  expect(tabs.fileSelection(target)).toEqual({ sequence: 3 })
  expect(tabs.snapshot().tabs).toEqual([target])
  expect(raw).not.toMatch(/line|snapshot|older|test selection/)
  tabs.close(target)
  expect(tabs.fileSelection(target)).toBeUndefined()
})
