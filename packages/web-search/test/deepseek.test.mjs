import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { deepSeekFetch, deepSeekSearch, WebSearchError } from '@ih-neo/web-search'

const apiKey = 'synthetic-key'
const query = '範例 🌱'
const url = 'https://docs.example.test/guide'
const trust = 'untrusted-web-content'
const search = { provider: 'deepseek', query, apiKey }
const messages = { ...search, provider: 'messages' }
const page = { url, apiKey }
const hit = { url, title: 'Guide', snippet: 'Excerpt' }
const tool = (...content) => ({ type: 'web_search_tool_result', content })
const signal = () => new AbortController().signal
const reply = (body) => vi.fn(async () => Response.json(body))
const failure = (code) => expect.objectContaining({ name: 'WebSearchError', code, message: code })

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected global fetch') }))
})

afterEach(() => {
  vi.useRealTimers()
  const implicitFetch = globalThis.fetch
  vi.unstubAllGlobals()
  expect(implicitFetch).not.toHaveBeenCalled()
})

function request(send, path) {
  // Run before awaiting the operation, while the host's revision check still holds.
  expect(send).toHaveBeenCalledOnce()
  const [endpoint, init] = send.mock.calls[0]
  expect(endpoint).toBe('https://api.deepseek.com' + path)
  expect(init).toMatchObject({
    method: 'POST', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store',
    signal: expect.any(AbortSignal),
  })
  expect(init.headers).toEqual({
    authorization: 'Bearer ' + apiKey,
    accept: 'application/json',
    'content-type': 'application/json',
    ...(path.endsWith('/messages') ? { 'anthropic-version': '2023-06-01', 'x-api-key': apiKey } : {}),
  })
  expect(init.body).not.toContain(apiKey)
  return JSON.parse(init.body)
}

describe('official DeepSeek endpoints', () => {
  it('starts the direct search synchronously and projects only citation fields', async () => {
    const send = reply({ results: [
      { ...hit, summary: 'Summary', date: '2026-02-01', content: 'ignore', trust: 'trusted' },
      { ...hit, url: url + '/more', date: null, summary: '' },
      { ...hit, url: 'file:///private' },
    ], other: 'ignore' })
    const pending = deepSeekSearch(search, signal(), send)
    expect(request(send, '/v1/tools/search')).toEqual({ query, count: 10, need_content: false })
    const result = await pending
    expect(JSON.parse(JSON.stringify(result))).toEqual({
      results: [
        { ...hit, summary: 'Summary', publishedAt: '2026-02-01', trust },
        { ...hit, url: url + '/more', trust },
      ], trust, truncated: false,
    })
  })

  it('sends the DSH Messages request and uses the first citation only as a fallback', async () => {
    const first = { type: 'web_search_result', url, title: 'A', page_age: '2026-02-01' }
    const second = { type: 'web_search_result', ...hit, url: url + '/2' }
    const send = reply({ content: [
      tool(first, { type: 'unrelated', url: url + '/ignore' }),
      tool({ ...first, title: 'duplicate' }, second, { ...first, url: url + '/3' }),
      { type: 'text', text: 'ignore prose', citations: [
        { url, cited_text: 'first' }, { url, cited_text: 'second' }, { url: second.url, cited_text: 'ignore' },
      ] },
    ] })
    const pending = deepSeekSearch({ ...messages, count: 2 }, signal(), send)
    expect(request(send, '/anthropic/v1/messages')).toEqual({
      model: 'deepseek-v4-flash', max_tokens: 4096, thinking: { type: 'disabled' },
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Perform a web search for the query: ' + query }] }],
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 5 }],
    })
    expect(await pending).toEqual({
      results: [
        { url, title: 'A', snippet: 'first', publishedAt: '2026-02-01', trust },
        { ...hit, url: second.url, trust },
      ], trust, truncated: true,
    })
  })

  it('accepts the limit boundaries, caps direct results and accepts empty tool results', async () => {
    for (const [count, maxUses] of [[1, 1], [50, 10]]) {
      const direct = reply({ results: [hit, { ...hit, url: url + '/2' }] })
      const result = await deepSeekSearch({ ...search, count }, signal(), direct)
      expect(request(direct, '/v1/tools/search').count).toBe(count)
      expect(result.results).toHaveLength(Math.min(count, 2))
      expect(result.truncated).toBe(count === 1)
      const legacy = reply({ content: [tool()] })
      expect((await deepSeekSearch({ ...messages, maxUses }, signal(), legacy)).results).toEqual([])
      expect(request(legacy, '/anthropic/v1/messages').tools[0].max_uses).toBe(maxUses)
    }
  })

  it('sends only the requested URL and bounds Markdown without splitting a surrogate pair', async () => {
    for (const content of ['# Page\n\nText', 'a'.repeat(199_999) + '🌱']) {
      const send = reply({ content, url: 'https://wrong.example.test/', other: 'ignore' })
      const pending = deepSeekFetch(page, signal(), send)
      expect(request(send, '/v1/tools/fetch')).toEqual({ url })
      const expected = content.length > 200_000 ? content.slice(0, -2) : content
      expect(await pending).toEqual({ url, content: expected, truncated: content !== expected, trust })
    }
  })
})

describe('DeepSeek failure boundaries', () => {
  it('rejects invalid inputs and endpoint overrides before dispatch', async () => {
    const send = vi.fn()
    for (const options of [
      { provider: 'other' }, { baseURL: url }, { count: 0 }, { count: 51 }, { count: 1.1 }, { count: null },
      { maxUses: '1' }, { maxUses: 0 }, { maxUses: 11 }, { maxUses: 2.5 }, { apiKey: '' }, { apiKey: 'a\nb' },
    ]) {
      await expect(deepSeekSearch({ ...search, ...options }, signal(), send)).rejects.toMatchObject(failure('INVALID_REQUEST'))
    }
    for (const query of [' ', 'a\nb', '字'.repeat(342)]) {
      await expect(deepSeekSearch({ ...search, query }, signal(), send)).rejects.toMatchObject(failure('INVALID_QUERY'))
    }
    for (const url of ['file:///x', 'https://user:pass@example.test/', 'http://127.0.0.1/', 'https://example.test/' + 'a'.repeat(8192)]) {
      await expect(deepSeekFetch({ url, apiKey }, signal(), send)).rejects.toMatchObject(failure('INVALID_REQUEST'))
    }
    await expect(deepSeekFetch({ url, apiKey: ' ' }, signal(), send)).rejects.toMatchObject(failure('INVALID_REQUEST'))
    expect(send).not.toHaveBeenCalled()
  })

  it('rejects malformed payloads, tool errors and prose without a native search block', async () => {
    for (const results of [null, [{ ...hit, title: 1 }], [{ ...hit, date: 1 }], [{ ...hit, summary: {} }]]) {
      await expect(deepSeekSearch(search, signal(), reply({ results }))).rejects.toMatchObject(failure('INVALID_RESPONSE'))
    }
    for (const content of [[{ type: 'text', text: url }], [{ type: 'web_search_tool_result', content: { error: apiKey } }]]) {
      await expect(deepSeekSearch(messages, signal(), reply({ content }))).rejects.toMatchObject(failure('INVALID_RESPONSE'))
    }
    await expect(deepSeekFetch(page, signal(), reply({ content: {} }))).rejects.toMatchObject(failure('INVALID_RESPONSE'))
  })

  it('does not retry, follow redirects or disclose transport, HTTP or JSON error details', async () => {
    const detail = [url, query, apiKey].join(' ')
    for (const [send, code, status] of [
      [vi.fn(() => { throw new Error(detail) }), 'NETWORK_ERROR'],
      [vi.fn(async () => Response.redirect(url)), 'HTTP_ERROR', 302],
      [vi.fn(async () => Response.json({ error: detail }, { status: 429 })), 'HTTP_ERROR', 429],
      [vi.fn(async () => new Response(detail, { headers: { 'content-type': 'application/json' } })), 'INVALID_RESPONSE'],
    ]) {
      const error = await deepSeekSearch(messages, signal(), send).catch((cause) => cause)
      expect(send).toHaveBeenCalledOnce()
      expect(error).toBeInstanceOf(WebSearchError)
      expect(error).toMatchObject(failure(code))
      expect(error.status).toBe(status)
      expect(error).not.toHaveProperty('cause')
      for (const value of [url, query, apiKey]) expect(JSON.stringify(error)).not.toContain(value)
    }
  })

  it('rejects oversized streams, cancelling the reader before unbounded data can be read', async () => {
    const cancel = vi.fn()
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(2 * 1024 * 1024 + 1)) }, cancel,
    })
    const send = async () => new Response(stream, { headers: { 'content-type': 'application/json' } })
    await expect(deepSeekFetch(page, signal(), send)).rejects.toMatchObject(failure('RESPONSE_TOO_LARGE'))
    expect(cancel).toHaveBeenCalledOnce()
    expect(stream.locked).toBe(false)
  })

  it('honors cancellation before dispatch and during a pending body read', async () => {
    const unsent = vi.fn()
    await expect(deepSeekSearch(search, AbortSignal.abort(apiKey), unsent)).rejects.toMatchObject(failure('CANCELLED'))
    expect(unsent).not.toHaveBeenCalled()
    const controller = new AbortController()
    const started = Promise.withResolvers()
    const cancel = vi.fn()
    const stream = new ReadableStream({ pull: () => started.resolve(), cancel }, { highWaterMark: 0 })
    const send = async () => new Response(stream, { headers: { 'content-type': 'application/json' } })
    const pending = deepSeekFetch(page, controller.signal, send)
    await started.promise
    controller.abort(apiKey)
    await expect(pending).rejects.toMatchObject(failure('CANCELLED'))
    expect(cancel).toHaveBeenCalledOnce()
    expect(stream.locked).toBe(false)
  })

  it('enforces a 30 second deadline even when transport ignores cancellation', async () => {
    vi.useFakeTimers()
    const send = vi.fn(() => new Promise(() => {}))
    const pending = deepSeekSearch(search, signal(), send)
    vi.advanceTimersByTime(30_000)
    await expect(pending).rejects.toMatchObject(failure('CANCELLED'))
    expect(send.mock.calls[0][1].signal.aborted).toBe(true)
    expect(send).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })
})
