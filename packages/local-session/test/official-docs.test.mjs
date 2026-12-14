import { it, expect, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { officialDocsTool } from '../src/official-docs.mjs'
import { sessionToolCatalog } from '../src/deferred-tools.mjs'

const url = 'https://nodejs.org/api/buffer.html'
const ctx = { signal: new AbortController().signal }
const response = (html) => new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } })
it('exposes the reader only through live approved discovery and sends no search, system or session data', async () => {
  const html = '<main><h1>Buffer</h1><p>Use bodyBytes 😄</p><script>bad()</script></main>'
  const request = vi.fn(async () => response(html))
  const tool = officialDocsTool(request)
  const catalog = sessionToolCatalog([tool])
  expect(catalog.initial).toEqual([])
  expect(catalog.open(false, 'ask-all')).toBeUndefined()
  expect(catalog.open(true, 'scoped')).toBeUndefined()
  expect(tool.confirmEachCall).toBe(true)
  const view = catalog.open(true, 'ask-changes')
  view.tool.execute({ names: ['read_official_docs'] }, ctx)
  expect(view.takeSelected()).toEqual([tool])
  const result = await tool.execute({ url, find: 'bodyBytes' }, ctx)
  expect(request.mock.calls[0][0]).toBe(url)
  expect(request.mock.calls[0][1]).toMatchObject({
    method: 'GET',
    credentials: 'omit',
    redirect: 'error',
    referrerPolicy: 'no-referrer',
  })
  expect(JSON.stringify(request.mock.calls)).not.toContain('bodyBytes')
  const page = JSON.parse(result.content)
  expect(page).toMatchObject({
    trust: 'untrusted-web-content',
    found: true,
    source: { url, sha256: createHash('sha256').update(html).digest('hex') },
  })
  expect(page.text).toContain('bodyBytes 😄')
  expect(page.text).not.toContain('bad()')
})
it('rejects caller-selected hosts, authority ambiguities and unpinned offsets before any I/O', async () => {
  const request = vi.fn()
  const tool = officialDocsTool(request)
  for (const bad of [
    'http://nodejs.org/api/fs',
    'https://nodejs.org.evil.test/api/path',
    'https://nodejs.org@evil.test/api/fs',
    'https://nodejs.org/api/../user',
    'https://nodejs.org/api/%2f',
    'https://nodejs.org/api//site',
    'https://nodejs.org/api/?token=abc',
    'https://nodejs.org/api/file#abc',
    'https://127.0.0.1/api/fs',
    'file:///tmp/anything',
    'https://nodejs.org/download',
  ]) {
    expect((await tool.execute({ url: bad }, ctx)).errorCode).toBe('DOCS_INVALID_REQUEST')
  }
  expect((await tool.execute({ url, offset: 1 }, ctx)).errorCode).toBe('DOCS_INVALID_REQUEST')
  expect(request).not.toHaveBeenCalled()
})
it('uses verified UTF-8 byte pages, detects changes and labels misses', async () => {
  let html = '<main><p>' + '稅😄'.repeat(3000) + '</p></main>'
  const tool = officialDocsTool(async () => response(html))
  let output = '',
    offset = 0,
    sha256
  do {
    const p = JSON.parse((await tool.execute({ url, offset, sha256 }, ctx)).content)
    expect(p.textRange.startByte).toBe(offset)
    output += p.text
    expect(p.textRange.endByte).toBe(Buffer.byteLength(output))
    sha256 = p.source.sha256
    offset = p.nextOffset
  } while (offset)
  expect(output).toBe('稅😄'.repeat(3000))
  expect(JSON.parse((await tool.execute({ url, find: 'missing' }, ctx)).content).found).toBe(false)
  expect((await tool.execute({ url, sha256, offset: 1 }, ctx)).errorCode).toBe('DOCS_INVALID_REQUEST')
  html += '<p>Changed</p>'
  expect((await tool.execute({ url, sha256, offset: 7 }, ctx)).errorCode).toBe('DOCS_SOURCE_CHANGED')
})
it('binds a later plain-text page to its exact original bytes including the BOM', async () => {
  const data = Buffer.from('\uFEFF' + 'n'.repeat(8192) + '稅額')
  const tool = officialDocsTool(async () => new Response(data, { headers: { 'content-type': 'text/plain' } }))
  const first = JSON.parse((await tool.execute({ url }, ctx)).content)
  const next = JSON.parse(
    (await tool.execute({ url, sha256: first.source.sha256, offset: first.nextOffset }, ctx)).content,
  )
  expect(next.sourceRange).toEqual({ startByte: 8195, endByte: data.length })
  expect(data.subarray(next.sourceRange.startByte, next.sourceRange.endByte).toString()).toBe(next.text)
})
it('does not interpret non-text, redirects, over-limit responses or partial replies', async () => {
  for (const [reply, code] of [
    [Response.redirect(url), 'DOCS_HTTP_UNAVAILABLE'],
    [new Response('a', { status: 206 }), 'DOCS_HTTP_UNAVAILABLE'],
    [
      new Response('bad', { headers: { 'content-type': 'application/octet-stream' } }),
      'DOCS_UNSUPPORTED_CONTENT',
    ],
    [response('x'.repeat(2097153)), 'DOCS_TOO_LARGE'],
  ])
    expect((await officialDocsTool(async () => reply).execute({ url }, ctx)).errorCode).toBe(code)
  const request = vi.fn()
  await expect(
    officialDocsTool(request).execute({ url }, { signal: AbortSignal.abort() }),
  ).rejects.toMatchObject({ name: 'AbortError' })
  expect(request).not.toHaveBeenCalled()
})
