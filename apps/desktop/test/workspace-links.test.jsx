import React, { act, useRef } from 'react'
import { JSDOM } from 'jsdom'
import Markdown from 'react-markdown'
import { expect, it, vi } from 'vitest'
import messageMarkdown from '../src/message-markdown.mjs'
import { workspaceLink } from '../src/workspace-links.mjs'
import { useAnswerLinks } from '../src/DocumentActions.jsx'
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

it('routes only committed answer links, preserving punctuation, code samples and modified clicks', async () => {
  const dom = new JSDOM('<main></main>', { url: 'https://fixture.invalid' })
  for (const key of ['window','document','MutationObserver']) vi.stubGlobal(key, dom.window[key])
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  const root = (await import('react-dom/client')).createRoot(document.querySelector('main'))
  const open = vi.fn(), web = vi.fn()
  const row = { role: 'assistant', kind: 'message', id: 'message:8' }
  const sample = '[開啟](index.ts:7) [文件](docs/a%20b.md#L2-L3) [站點](https://example.org) `fn.ts:4`'
  function Example({ record, online }) {
    const ref = useRef(null)
    const { onLink } = useAnswerLinks(ref, [record], open, { openLink: online && web })
    return <div ref={ref} className="neo-timeline-area" onClick={onLink}>
      <div data-row-id="message:8"><div className="timeline-assistant">
        <Markdown remarkPlugins={[messageMarkdown]}>{sample}</Markdown>
      </div></div>
    </div>
  }
  const show = (record, online = false) => act(async () => root.render(<Example record={record} online={online} />))
  try {
    await show(row)
    expect(document.links).toHaveLength(3)
    expect(document.querySelector('code').getAttribute('role')).toBeNull()
    const click = (index, options = {}) => {
      const event = new window.MouseEvent('click',{bubbles:true,cancelable:true,...options})
      if (options.defaultPrevented) event.preventDefault()
      let handled
      const block = e => { handled = e.defaultPrevented; e.preventDefault() }
      document.addEventListener('click', block)
      document.links[index].dispatchEvent(event)
      document.removeEventListener('click', block)
      return handled ?? event.defaultPrevented
    }
    click(0, { defaultPrevented: true })
    expect(click(0, { ctrlKey: true })).toBe(false)
    for (const changes of [{ transient: true }, { role: 'user' }, { id:'message:9' }]) {
      await show({ ...row, ...changes },true)
      expect(click(1)).toBe(false)
      expect(click(2)).toBe(false)
    }
    await show(row)
    expect(click(2)).toBe(false)
    expect(open).not.toHaveBeenCalled()
    expect(web).not.toHaveBeenCalled()
    expect(click(0)).toBe(true)
    expect(click(1)).toBe(true)
    expect(open.mock.calls).toEqual([
      ['index.ts', { line: 7 }],
      ['docs/a b.md', { line: 2, endLine: 3 }],
    ])
    await show(row,true)
    expect(click(2)).toBe(true)
    expect(web).toHaveBeenCalledExactlyOnceWith('https://example.org/')
  } finally {
    await act(async () => root.unmount())
    dom.window.close()
    vi.unstubAllGlobals()
  }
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
