import { JSDOM } from 'jsdom'
import React, { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { SidebarFile } from '../src/SidebarFiles.jsx'
import { documentLink } from '../src/document-links.mjs'
import { SelectionDraft } from '../src/selection-draft.jsx'

vi.mock('../build/retained.mjs', () => ({}))
vi.mock('../src/PdfPreview.jsx', () => ({ PdfPreview: ({ file }) => <span role="img">{file.path}</span> }))
vi.mock('../src/ImagePreview.jsx', () => ({ ImagePreview: ({ file }) => <span role="img">{file.path}</span> }))

let dom, root
const host = { request: vi.fn(), onEvent: () => () => {} }
const show = (params) => act(async () => root.render(<SidebarFile sessionId="test" bridge={host} {...params} />))
const q = s => document.querySelector(s)
beforeEach(async () => {
  host.request.mockReset()
  dom = new JSDOM('<main></main>', { url: 'https://example.invalid' })
  for (const key of ['window', 'document', 'localStorage', 'MutationObserver']) vi.stubGlobal(key,dom.window[key])
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  window.HTMLElement.prototype.scrollIntoView = vi.fn()
  root = (await import('react-dom/client')).createRoot(q('main'))
})
afterEach(async () => {
  try { await act(async () => root?.unmount()) }
  finally { dom.window.close(); vi.unstubAllGlobals() }
})
it.each([
  ['doc.pdf#L1', undefined, 'application/pdf', 'doc.pdf'],
  ['img.png:2', 'notes/README.md', 'image/png', 'notes/img.png'],
])('opens a binary link without dereferencing source coordinates %s', async (url, parent, mediaType, path) => {
  const target = documentLink(url, 'D:/books', parent)
  expect(target.path).toBe(path)
  host.request.mockResolvedValueOnce({ path, source: 'workspace', totalBytes: 2, version: 'v1', mediaType, dataBase64: 'YWI=' })
  await show(target)
  expect(q('[role=img]').textContent).toBe(path)
  expect(q('[role=alert]')).toBeNull()
  expect(q('.neo-file-focus')).toBeNull()
  expect(host.request).toHaveBeenCalledExactlyOnceWith('previewFileBytes', { sessionId: 'test', path })
})

it('retains the last visible file only when that exact live workspace item temporarily disappears', async () => {
  const path = 'report.md'
  const page = { path, offset: 0, source: 'workspace', totalBytes: 8, version: 'v1', content: '# Before' }
  let missing = false, denied = false
  host.request.mockImplementation(async (kind) => {
    if (kind === 'files/watch') return { available: true }
    if (kind === 'files/unwatch') return {}
    if (denied) throw Error('WORKSPACE_PATH_DENIED')
    if (missing) throw Error('ENOENT')
    return page
  })
  const live = { path, live: true }
  const reload = async () => act(async () => q('[aria-label="重新讀取檔案"]').click())
  await show(live)
  expect(q('article h1').textContent).toBe('Before')
  missing = true
  await reload()
  expect(q('article h1').textContent).toBe('Before')
  expect(q('[role=alert]').textContent).toContain('上次讀取')
  await show({ ...live, sessionId: 'other' })
  expect(q('article h1')).toBeNull()
  expect(q('[role=alert]').textContent).not.toContain('上次讀取')
  missing = false
  await reload()
  expect(q('article h1').textContent).toBe('Before')
  denied = true
  await reload()
  expect(q('article h1')).toBeNull()
  expect(q('[role=alert]').textContent).toContain('WORKSPACE_PATH_DENIED')
})

it('ignores the end of an earlier multi-page document and resets when a new source wins', async () => {
  const file = { path:'intro.md', source:'workspace', version:'v1', totalBytes:15 }
  const late = Promise.withResolvers()
  host.request.mockResolvedValueOnce({ ...file, offset:0, content:'# Intro', nextOffset:7 })
    .mockReturnValueOnce(late.promise)
    .mockResolvedValueOnce({ ...file, offset:0, version:'v2', content:'# Later session' })
  await show({ path:file.path })
  expect(q('article')).toBeNull()
  await show({ path:file.path, sessionId:'second' })
  expect(q('article h1').textContent).toBe('Later session')
  await act(async () => late.resolve({ ...file, offset:7, content:' session' }))
  expect(q('article h1').textContent).toBe('Later session')
  expect(host.request).toHaveBeenCalledTimes(3)
})

it('follows an authored picture link while keeping the image reader on the proposal revision', async () => {
  const path = 'docs/plan.md'
  host.request.mockResolvedValueOnce({ path, offset: 0, source:'proposal', version:'a', revision:'r',
    content:'[![Chart](fig.png)](../README.md#Next)', totalBytes:38 })
    .mockResolvedValueOnce({ path:'docs/fig.png', source:'proposal', revision:'r', version:'img', width:2,
      height:1,totalBytes:3,mediaType:'image/png',dataBase64:'YWJj' })
  const openDocument=vi.fn()
  await show({ path, openDocument, revision:'r' })
  expect(document.links).toHaveLength(1)
  await act(async () => q('article img').click())
  expect(openDocument).toHaveBeenCalledExactlyOnceWith('README.md', { heading: 'Next' })
  expect(host.request).toHaveBeenLastCalledWith('previewFileBytes',{ sessionId:'test', path:'docs/fig.png', revision:'r' })
  expect(q('.neo-document-type').textContent).toContain('Git 提案')
  expect(q('.neo-document-action')).toBeNull()
})

it('does not quote a previous selection when the next context menu belongs to a different paragraph', async () => {
  const path='plan.md'
  const draft={ sessionId:'test', owner:{}, append: vi.fn() }
  host.request.mockResolvedValueOnce({ path, offset:0, source:'workspace', version:'v1', totalBytes:11,
    content:'Keep\n\nOther' })
  await act(async () => root.render(<SelectionDraft.Provider value={draft}>
    <SidebarFile path={path} sessionId="test" bridge={host} />
  </SelectionDraft.Provider>))
  const [first, second] = document.querySelectorAll('article p')
  const selected=document.createRange()
  selected.selectNodeContents(first)
  document.getSelection().addRange(selected)
  await act(async () => second.dispatchEvent(new window.MouseEvent('contextmenu',{button:2,bubbles:true,cancelable:true})))
  expect(q('.neo-row-menu').textContent).not.toContain('引用至草稿')
  expect(draft.append).not.toHaveBeenCalled()
  await act(async () => second.dispatchEvent(new window.Event('pointerdown',{bubbles:true})))
  expect(q('.neo-row-menu')).toBeNull()
})
