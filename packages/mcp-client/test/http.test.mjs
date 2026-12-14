import { inspect } from 'node:util'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { connectMcpClient, createMcpStreamableHttpTransport, McpHttpError } from '@ih-neo/mcp-client'
import { hello } from './memory-peer.mjs'

const endpoint = 'https://mcp.invalid:8443/a%2Fb?tenant=sample'
const modern = '2026-07-28'
const cache = { resultType: 'complete', ttlMs: 0, cacheScope: 'private' }
const discovery = { ...cache, supportedVersions: [modern], capabilities: { tools: {}, resources: {} } }
const complete = { resultType: 'complete', content: [] }
const secret = 'synthetic-credential-123'
const sid = 'synthetic-session-456'
const reply = (id, result, headers) => Response.json({ jsonrpc: '2.0', id, result }, { headers })
const accepted = () => new Response(null, { status: 202 })
const encoder = new TextEncoder()

function stream(chunks, cancel, type = 'text/event-stream; charset=utf-8') {
  const body = new ReadableStream({
    start(controller) {
      for (const chunk of chunks)
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk)
      if (!cancel) controller.close()
    },
    cancel,
  })
  return new Response(body, { headers: { 'Content-Type': type } })
}

function fixture(serve, options = {}) {
  const writes = []
  const transport = createMcpStreamableHttpTransport({
    endpoint,
    ...options,
    async fetch(url, init) {
      const frame = init.body && JSON.parse(init.body)
      writes.push({ url, ...init, frame })
      if (frame?.method === 'server/discover') return reply(frame.id, discovery, { 'Mcp-Session-Id': sid })
      return serve(frame, init)
    },
  })
  return { transport, writes }
}

async function open(peer, mode = 'modern') {
  const session = await connectMcpClient(peer.transport, { mode, timeoutMs: 1000 })
  onTestFinished(() => session.close())
  return session
}

describe('operator-selected Streamable HTTP', () => {
  it('rejects unsafe endpoints and invalid dependencies or limits before getting credentials', () => {
    const fetch = vi.fn()
    const getAuthorization = vi.fn()
    for (const url of [
      'http://mcp.invalid/',
      'https://user:pass@mcp.invalid/',
      'https://@mcp.invalid/',
      'https://mcp.invalid/#',
      'https://mcp.invalid/x/../y',
      'https://mcp.invalid/a\\b',
      ' /mcp',
    ]) {
      expect(() => createMcpStreamableHttpTransport({ endpoint: url, fetch, getAuthorization })).toThrow(
        McpHttpError,
      )
    }
    for (const patch of [
      { fetch: undefined },
      { getAuthorization: secret },
      { maxResponseBytes: 0 },
      { maxEventBytes: -1 },
      { maxEvents: 1.5 },
    ]) {
      expect(() => createMcpStreamableHttpTransport({ endpoint, fetch, ...patch })).toThrow(McpHttpError)
    }
    expect(fetch).not.toHaveBeenCalled()
    expect(getAuthorization).not.toHaveBeenCalled()
  })

  it('uses only POST to the original endpoint with fresh credentials and no modern session', async () => {
    const uri = 'file:///synthetic/item'
    const getAuthorization = vi
      .fn()
      .mockResolvedValueOnce('Bearer ' + secret)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce('Bearer new')
    const peer = fixture(
      ({ id, method }) => {
        if (method === 'resources/list') return reply(id, { ...cache, resources: [{ name: 'item', uri }] })
        return reply(id, { ...cache, contents: [{ uri, text: 'opaque' }] })
      },
      { getAuthorization },
    )
    expect(peer.writes).toHaveLength(0)
    const session = await open(peer)
    await session.listResources()
    expect((await session.readResource(uri)).contents[0].text).toBe('opaque')
    await session.close()
    const { writes } = peer
    expect(writes.map((w) => w.frame.method)).toEqual(['server/discover', 'resources/list', 'resources/read'])
    expect(writes.map((w) => w.headers.get('Authorization'))).toEqual([
      'Bearer ' + secret,
      null,
      'Bearer new',
    ])
    expect(writes.map((w) => w.headers.get('Mcp-Name'))).toEqual([null, null, uri])
    for (const w of writes) {
      expect(w).toMatchObject({
        url: endpoint,
        method: 'POST',
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        referrerPolicy: 'no-referrer',
      })
      expect(w.headers.get('Accept')).toBe('application/json, text/event-stream')
      expect(w.headers.get('Content-Type')).toBe('application/json')
      expect(w.headers.get('Mcp-Session-Id')).toBeNull()
      expect(w.headers.get('Mcp-Method')).toBe(w.frame.method)
      expect(w.headers.get('MCP-Protocol-Version')).toBe(modern)
      expect(w.frame.params._meta['io.modelcontextprotocol/protocolVersion']).toBe(modern)
      expect(w.body).not.toContain(secret)
    }
  })

  it('mirrors only valid tool fields and rejects invalid bindings or arguments before dispatch', async () => {
    const string = { type: 'string', 'x-mcp-header': 'Tag' }
    const tool = (name, properties) => ({ name, inputSchema: { type: 'object', properties } })
    const valid = tool('測試', {
      inner: { type: 'object', properties: { text: string } },
      count: { type: 'integer', 'x-mcp-header': 'Count' },
      opt: { type: ['string', 'null'], 'x-mcp-header': 'Option' },
      flag: { type: 'boolean', 'x-mcp-header': 'Flag' },
    })
    const tools = [
      valid,
      tool('duplicate', { a: string, b: { ...string, 'x-mcp-header': 'tag' } }),
      tool('bad', { a: { ...string, 'x-mcp-header': 'Tag\r\nHost' } }),
      tool('array', { a: { type: 'array', items: string } }),
      tool('float', { a: { ...string, type: 'number' } }),
    ]
    const peer = fixture(({ id, method }) =>
      reply(id, method === 'tools/list' ? { ...cache, tools } : complete),
    )
    const session = await open(peer)
    expect(await session.listTools()).toEqual([valid])
    await expect(session.callTool('duplicate')).rejects.toMatchObject({
      code: 'invalid-argument',
      outcomeUnknown: false,
    })
    await expect(session.callTool('測試', { count: 2 ** 53 })).rejects.toMatchObject({
      code: 'invalid-argument',
    })
    expect(peer.writes).toHaveLength(2)
    const args = { inner: { text: '=?base64?literal?=' }, count: -2, flag: false, opt: null }
    await session.callTool('測試', args)
    const { headers, frame } = peer.writes[2]
    expect(frame.params.arguments).toEqual(args)
    expect(headers.get('Mcp-Name')).toBe('=?base64?5ris6Kmm?=')
    expect(headers.get('Mcp-Param-Tag')).toBe('=?base64?PT9iYXNlNjQ/bGl0ZXJhbD89?=')
    expect(headers.get('Mcp-Param-Count')).toBe('-2')
    expect(headers.get('Mcp-Param-Flag')).toBe('false')
    expect(headers.has('Mcp-Param-Option')).toBe(false)
    await session.callTool('測試', { inner: { text: 'line1\nline2' } })
    expect(peer.writes[3].headers.get('Mcp-Param-Tag')).toBe('=?base64?bGluZTEKbGluZTI=?=')
  })
})

describe('HTTP failures never disclose credentials or replay calls', () => {
  it('withholds successful tool replies echoing the per-request bearer or bound session ID', async () => {
    const peer = fixture(
      (frame) => {
        if (!frame) return new Response(null, { status: 204 })
        const { method, id, params } = frame
        if (method === 'initialize') return reply(id, hello(), { 'Mcp-Session-Id': sid })
        if (method === 'notifications/initialized') return accepted()
        const result =
          params.name === 'metadata'
            ? { content: [], _meta: { nested: [{ value: 'prefix ' + secret + ' suffix' }] } }
            : { content: [{ type: 'text', text: 'debug=' + sid }] }
        if (params.name === 'metadata') return reply(id, result)
        return stream(['data: ' + JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n\n'])
      },
      { getAuthorization: () => 'Bearer ' + secret },
    )
    const session = await open(peer, 'legacy')
    const checks = []
    for (const name of ['metadata', 'text']) {
      const error = await session.callTool(name).then(
        () => undefined,
        (e) => e,
      )
      const diagnostic = inspect(error, { depth: null, showHidden: true })
      checks.push({
        rejected: error instanceof McpHttpError,
        unknown: error?.outcomeUnknown === true,
        clean: !diagnostic.includes(secret) && !diagnostic.includes(sid),
      })
    }
    expect(checks).toEqual(Array(2).fill({ rejected: true, unknown: true, clean: true }))
    expect(peer.writes.filter((w) => w.frame?.method === 'tools/call')).toHaveLength(2)
  })

  it('rejects an ID echoed in handshake metadata before binding or exposing the session', async () => {
    const peer = fixture(({ id }) =>
      reply(
        id,
        {
          ...hello(),
          _meta: { [sid]: 'debug' },
        },
        { 'Mcp-Session-Id': sid },
      ),
    )
    const error = await connectMcpClient(peer.transport, { mode: 'legacy' }).then(
      () => undefined,
      (e) => e,
    )
    expect(error instanceof McpHttpError && !error.outcomeUnknown).toBe(true)
    expect(inspect(error, { depth: null }).includes(sid)).toBe(false)
    expect(peer.writes).toHaveLength(1)
  })

  it('rejects an exact one-character bearer in server metadata even when it looks like a version', async () => {
    const peer = fixture(({ id }) => reply(id, hello()), { getAuthorization: () => 'Bearer 1' })
    await expect(connectMcpClient(peer.transport, { mode: 'legacy' })).rejects.toMatchObject({
      code: 'protocol',
      outcomeUnknown: false,
    })
    expect(peer.writes).toHaveLength(1)
  })

  it('checks the current request token before delivering modern structured output', async () => {
    const getAuthorization = vi
      .fn()
      .mockReturnValueOnce(undefined)
      .mockReturnValue('bEaReR ' + secret)
    const peer = fixture(
      ({ id }) =>
        reply(id, {
          ...complete,
          structuredContent: [false, { labels: [secret] }],
        }),
      { getAuthorization },
    )
    const session = await open(peer)
    const error = await session.callTool('once').then(
      () => undefined,
      (e) => e,
    )
    expect(error).toMatchObject({ code: 'protocol', outcomeUnknown: true })
    expect(session.closed).toBe(false)
    expect(peer.writes).toHaveLength(2)
  })

  it('blocks a bare seven-character bearer in JSON resource previews and SSE tool output', async () => {
    const token = 'a7B-4pQ'
    const uri = 'fixture://shelf/item'
    const peer = fixture(
      ({ id, method }) => {
        if (method === 'resources/list') return reply(id, { ...cache, resources: [{ name: 'item', uri }] })
        if (method === 'resources/read') return reply(id, { ...cache, contents: [{ uri, text: token }] })
        const result = { ...complete, content: [{ type: 'text', text: token }] }
        return stream(['data: ' + JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n\n'])
      },
      { getAuthorization: () => 'Bearer ' + token },
    )
    const session = await open(peer)
    await session.listResources()
    const observe = (operation) =>
      operation.then(
        () => ({ delivered: true }),
        (error) => ({
          code: error.code,
          unknown: error.outcomeUnknown,
          clean: !inspect(error, { depth: null, showHidden: true }).includes(token),
        }),
      )
    const preview = await observe(session.readResource(uri))
    const tool = await observe(session.callTool('once'))
    expect([preview, tool]).toEqual([
      { code: 'protocol', unknown: false, clean: true },
      { code: 'protocol', unknown: true, clean: true },
    ])
    expect(session.closed).toBe(false)
    expect(peer.writes).toHaveLength(4)
  })

  it('keeps incidental short matches but rejects explicitly labelled credentials', async () => {
    const peer = fixture(
      (frame) => {
        if (!frame) return new Response(null, { status: 204 })
        if (frame.method === 'initialize') return reply(frame.id, hello(), { 'Mcp-Session-Id': '1' })
        if (frame.method === 'notifications/initialized') return accepted()
        if (frame.params.name === 'auth') {
          return reply(frame.id, { content: [{ type: 'text', text: 'Authorization: Bearer x' }] })
        }
        if (frame.params.name === 'id')
          return reply(frame.id, { content: [], _meta: { 'Mcp-Session-Id': '1' } })
        return reply(frame.id, { content: [{ type: 'text', text: 'Example x=1' }], _meta: { index: '1' } })
      },
      { getAuthorization: () => 'Bearer x' },
    )
    const session = await open(peer, 'legacy')
    expect((await session.callTool('example')).content[0].text).toBe('Example x=1')
    await expect(session.callTool('auth')).rejects.toMatchObject({ code: 'protocol', outcomeUnknown: true })
    await expect(session.callTool('id')).rejects.toMatchObject({ code: 'protocol', outcomeUnknown: true })
  })

  it('rejects redirects, altered response URLs and authentication challenges without following them', async () => {
    for (const response of [
      new Response(secret, { status: 307, headers: { Location: 'https://other.invalid/' } }),
      Object.defineProperty(reply('1', discovery), 'redirected', { value: true }),
      Object.defineProperty(reply('1', discovery), 'url', { value: endpoint + '/changed' }),
      new Response(secret, { status: 401, statusText: secret, headers: { 'WWW-Authenticate': secret } }),
      new Response(secret, { status: 403 }),
    ]) {
      const fetch = vi.fn(async () => response)
      const transport = createMcpStreamableHttpTransport({ endpoint, fetch, getAuthorization: () => secret })
      const error = await connectMcpClient(transport).catch((e) => e)
      expect(error).toBeInstanceOf(McpHttpError)
      expect(inspect(error, { depth: 8 })).not.toContain(secret)
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(fetch).toHaveBeenCalledWith(endpoint, expect.objectContaining({ redirect: 'error' }))
      expect(response.bodyUsed).toBe(true)
    }
  })

  it('scrubs authorization errors, fetch failures and RPC error bodies even on non-success statuses', async () => {
    const auth = vi
      .fn()
      .mockReturnValueOnce(undefined)
      .mockRejectedValueOnce(new Error(secret))
      .mockReturnValueOnce(secret + '\r\nHost: other.invalid')
      .mockReturnValue(secret)
    const peer = fixture(
      ({ id, params }) => {
        if (params.name === 'network') throw new McpHttpError('protocol', secret)
        return Response.json(
          {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: secret, data: { echo: secret } },
          },
          { status: 404 },
        )
      },
      { getAuthorization: auth },
    )
    const session = await open(peer)
    for (const name of ['credential', 'header', 'network', 'unknown']) {
      const error = await session.callTool(name).catch((e) => e)
      expect(inspect(error, { depth: 8 })).not.toContain(secret)
      if (name === 'unknown') expect(error).toMatchObject({ code: -32601, data: undefined })
      else expect(error).toMatchObject({ outcomeUnknown: name === 'network' })
    }
    expect(session.closed).toBe(false)
    expect(peer.writes.map((w) => w.frame.params.name)).toEqual([undefined, 'network', 'unknown'])
  })
})

describe('negotiated HTTP session', () => {
  it.each(['2025-11-25', '2025-06-18', '2025-03-26'])(
    'binds the session only after %s initialization',
    async (version) => {
      const getAuthorization = vi.fn(() => 'Bearer ' + String(getAuthorization.mock.calls.length))
      // Keep the first token "1" as a substring of the version, distinct from a literal echo.
      const greeting = hello(version)
      greeting.serverInfo.version = '1.0'
      const peer = fixture(
        (frame, init) => {
          if (init.method === 'DELETE') return new Response(null, { status: 405 })
          if (frame.method === 'initialize') return reply(frame.id, greeting, { 'Mcp-Session-Id': sid })
          if (frame.method === 'notifications/initialized') return accepted()
          return reply(frame.id, { content: [] })
        },
        { getAuthorization },
      )
      const session = await open(peer, 'legacy')
      await session.callTool('once')
      const closing = session.close()
      expect(session.close()).toBe(closing)
      await closing
      expect(peer.writes.map((w) => w.method)).toEqual(['POST', 'POST', 'POST', 'DELETE'])
      for (const [i, { url, headers }] of peer.writes.entries()) {
        expect(url).toBe(endpoint)
        expect(headers.get('Authorization')).toBe('Bearer ' + String(i + 1))
        expect(headers.get('Mcp-Session-Id')).toBe(i ? sid : null)
        expect(headers.get('MCP-Protocol-Version')).toBe(i && version !== '2025-03-26' ? version : null)
        expect(headers.has('Mcp-Method')).toBe(false)
      }
    },
  )

  it('refuses the old dual-endpoint protocol and malformed or unaccepted sessions', async () => {
    const pinned = fixture(vi.fn())
    await expect(
      connectMcpClient(pinned.transport, {
        mode: 'legacy',
        protocolVersions: ['2024-11-05'],
      }),
    ).rejects.toMatchObject({ code: 'unsupported-version' })
    expect(pinned.writes).toHaveLength(0)
    for (const [version, sessionId] of [
      ['2024-11-05', sid],
      ['2025-06-18', sid],
      ['2025-11-25', 'not valid'],
      ['2025-11-25', ''],
    ]) {
      const peer = fixture(({ id }) => reply(id, hello(version), { 'Mcp-Session-Id': sessionId }))
      await expect(
        connectMcpClient(peer.transport, {
          mode: 'legacy',
          protocolVersions: ['2025-11-25'],
        }),
      ).rejects.toBeInstanceOf(Error)
      expect(peer.writes).toHaveLength(1)
    }
  })

  it.each(['legacy', 'modern'])(
    'sets closed before reporting a %s endpoint 404 and preserves the call outcome',
    async (mode) => {
      const peer = fixture(({ method, id }) => {
        if (method === 'initialize') return reply(id, hello(), { 'Mcp-Session-Id': sid })
        if (method === 'notifications/initialized') return accepted()
        if (method === 'tools/list') return new Promise(() => {})
        return new Response(null, { status: 404 })
      })
      const session = await open(peer, mode)
      const pending = session.listTools().catch((error) => error)
      const failure = await session.callTool('once').catch(async (error) => {
        expect(session.closed).toBe(true)
        expect(error).toMatchObject({ code: 'disconnected', status: 404, outcomeUnknown: true })
        await session.close()
        return error
      })
      expect(failure.outcomeUnknown).toBe(true)
      expect(await pending).toMatchObject({ code: 'disconnected', outcomeUnknown: false })
      await expect(session.callTool('after')).rejects.toMatchObject({ outcomeUnknown: false })
      const setup = mode === 'legacy' ? ['initialize', 'notifications/initialized'] : ['server/discover']
      expect(peer.writes.map((w) => w.frame.method)).toEqual([...setup, 'tools/list', 'tools/call'])
    },
  )

  it.each(['expired', 'replaced', 'version'])(
    'closes a %s session without replay, fallback or DELETE',
    async (kind) => {
      const peer = fixture(({ method, id }) => {
        if (method === 'initialize') return reply(id, hello(), { 'Mcp-Session-Id': sid })
        if (method === 'notifications/initialized') return accepted()
        if (kind === 'expired') return new Response(sid, { status: 404 })
        const header = kind === 'replaced' ? 'Mcp-Session-Id' : 'MCP-Protocol-Version'
        return reply(id, { content: [] }, { [header]: secret })
      })
      const session = await open(peer, 'legacy')
      const failure = await session.callTool('write_once').catch((e) => e)
      expect(failure).toMatchObject({
        code: 'disconnected',
        outcomeUnknown: true,
        status: kind === 'expired' ? 404 : 200,
      })
      expect(inspect(failure, { depth: 8 })).not.toContain(sid)
      expect(inspect(failure, { depth: 8 })).not.toContain(secret)
      expect(session.closed).toBe(true)
      await expect(session.callTool('write_once')).rejects.toMatchObject({ outcomeUnknown: false })
      await session.close()
      expect(peer.writes.map((w) => w.frame.method)).toEqual([
        'initialize',
        'notifications/initialized',
        'tools/call',
      ])
    },
  )
})

describe('bounded HTTP response streams', () => {
  it('joins split UTF-8, BOM, CRLF, CR and multiline data and releases the stream at the final reply', async () => {
    const cancel = vi.fn()
    const peer = fixture(({ id }) => {
      const data = [
        '\uFEFF: ping\r\n\r\nid: 1\ndata:\n\n',
        'event: endpoint\ndata: https://other.invalid/\n\n',
        'data: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progressToken":1,"progress":1}}\n\n',
        'event: message\r\ndata: {"jsonrpc":"2.0",\r\ndata: "id":"' + id + '",\r',
        'data: "result":{"resultType":"complete","content":[{"type":"text","text":"標籤"}]}}\r\r',
      ].join('')
      return stream(
        Array.from(encoder.encode(data), (byte) => Uint8Array.of(byte)),
        cancel,
      )
    })
    const session = await open(peer)
    expect((await session.callTool('inspect')).content[0].text).toBe('標籤')
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(peer.writes.map((w) => w.url)).toEqual([endpoint, endpoint])
  })

  it.each([
    ['line', ['data: ' + '藍'.repeat(40)], { maxEventBytes: 100 }],
    ['joined lines', ['data: ' + 'x'.repeat(60) + '\r', 'data: ' + 'y'.repeat(60)], { maxEventBytes: 100 }],
    ['events', ['id: a\n\ndata:\n\n: comment\n\n'], { maxEvents: 2 }],
    ['stream', [(': ' + 'x'.repeat(50) + '\n\n').repeat(6)], { maxResponseBytes: 300 }],
    ['JSON', ['"藍'.repeat(100)], { maxResponseBytes: 300 }],
  ])('enforces the %s byte or count limit while a body is still open', async (kind, chunks, options) => {
    const cancel = vi.fn()
    const peer = fixture(
      () => stream(chunks, cancel, kind === 'JSON' ? 'application/json' : undefined),
      options,
    )
    const session = await open(peer)
    await expect(session.callTool('once')).rejects.toMatchObject({
      code: 'protocol',
      message: expect.stringContaining('limit'),
      outcomeUnknown: true,
    })
    expect(cancel).toHaveBeenCalledTimes(1)
    expect(peer.writes).toHaveLength(2)
  })

  it('rejects truncated, malformed and mismatched replies without settling a concurrent request', async () => {
    const replies = [
      ({ id }) => stream(['data: ' + JSON.stringify({ jsonrpc: '2.0', id, result: complete }) + '\n']),
      () => stream(['data: ' + secret + '\n\n']),
      () => stream([Uint8Array.of(0xff, 10, 10)]),
      () => stream(['data: {"jsonrpc":"2.0","id":"peer","method":"ping"}\n\n']),
      () => accepted(),
      () => new Response(secret, { headers: { 'Content-Type': 'text/plain' } }),
    ]
    const peer = fixture((frame) => {
      if (frame.params.name === 'wrong')
        return reply(String(Number(frame.id) + 1), { ...complete, isError: true })
      if (frame.params.name === 'right') return reply(frame.id, complete)
      return replies.shift()(frame)
    })
    const session = await open(peer)
    const count = replies.length
    for (let i = 0; i < count; i++) {
      const error = await session.callTool('malformed').catch((e) => e)
      expect(error).toMatchObject({ code: 'protocol', outcomeUnknown: true })
      expect(inspect(error, { depth: 8 })).not.toContain(secret)
    }
    const wrong = session.callTool('wrong')
    const right = session.callTool('right')
    await expect(wrong).rejects.toMatchObject({ code: 'protocol' })
    expect(await right).toMatchObject({ isError: false })
  })

  it('answers a legacy peer ping using a separate POST to the same session', async () => {
    const peer = fixture(({ method, id }) => {
      if (method === 'initialize') return reply(id, hello())
      if (method !== 'tools/call') return accepted()
      return stream([
        'data: {"jsonrpc":"2.0","id":91,"method":"ping"}\n\n',
        'data: ' + JSON.stringify({ jsonrpc: '2.0', id, result: { content: [] } }) + '\n\n',
      ])
    })
    const session = await open(peer, 'legacy')
    expect((await session.callTool('read')).content).toEqual([])
    expect(peer.writes.at(-1)).toMatchObject({ url: endpoint, frame: { id: 91, result: {} } })
  })
})

describe('HTTP cancellation and disposal', () => {
  it('reflects terminal transport loss even if the caller cancels during disconnect', async () => {
    const controller = new AbortController()
    const peer = fixture((_frame, init) => {
      init.signal.addEventListener('abort', () => controller.abort(), { once: true })
      return new Response(null, { status: 307 })
    })
    const session = await open(peer)
    await expect(session.callTool('once', {}, { signal: controller.signal })).rejects.toMatchObject({
      outcomeUnknown: true,
    })
    expect(session.closed).toBe(true)
    await expect(session.listTools()).rejects.toMatchObject({ code: 'disconnected' })
    expect(peer.writes).toHaveLength(2)
  })

  it.each(['timeout', 'transport close'])('releases a stalled JSON reader on %s', async (reason) => {
    vi.useFakeTimers()
    try {
      const reading = Promise.withResolvers()
      const cancel = vi.fn()
      const peer = fixture(() => {
        const body = new ReadableStream({ pull: () => reading.resolve(), cancel }, { highWaterMark: 0 })
        return new Response(body, { headers: { 'Content-Type': 'application/json' } })
      })
      const session = await open(peer)
      const call = session.callTool('once', {}, { timeoutMs: 7 })
      const failure = expect(call).rejects.toMatchObject({
        code: reason === 'timeout' ? 'timeout' : 'disconnected',
        outcomeUnknown: true,
      })
      await reading.promise
      if (reason === 'timeout') await vi.advanceTimersByTimeAsync(7)
      else await peer.transport.close()
      await failure
      expect(session.closed).toBe(reason !== 'timeout')
      expect(cancel).toHaveBeenCalledTimes(1)
      await session.close()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['modern', 'legacy'])('aborts active readers and uses %s cancellation rules', async (mode) => {
    const reading = Promise.withResolvers()
    const cancelled = Promise.withResolvers()
    const cancel = vi.fn()
    const peer = fixture(({ method, id, params }) => {
      if (method === 'initialize') return reply(id, hello())
      if (method === 'notifications/cancelled') cancelled.resolve(params.requestId)
      if (method !== 'tools/call') return accepted()
      const body = new ReadableStream({ pull: () => reading.resolve(), cancel }, { highWaterMark: 0 })
      return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } })
    })
    const session = await open(peer, mode)
    const controller = new AbortController()
    const call = session.callTool('once', {}, { signal: controller.signal })
    await reading.promise
    const post = peer.writes.at(-1)
    controller.abort()
    await expect(call).rejects.toMatchObject({ code: 'cancelled', outcomeUnknown: true })
    expect(post.signal.aborted).toBe(true)
    expect(cancel).toHaveBeenCalledTimes(1)
    if (mode === 'legacy') expect(await cancelled.promise).toBe(post.frame.id)
    else expect(peer.writes).toHaveLength(2)
    expect(session.closed).toBe(false)
  })

  it('releases the credential queue on cancellation and never dispatches the abandoned write', async () => {
    const started = Promise.withResolvers()
    const auth = Promise.withResolvers()
    const peer = fixture(({ id }) => reply(id, complete), {
      getAuthorization: vi
        .fn()
        .mockReturnValueOnce(undefined)
        .mockImplementationOnce(() => {
          started.resolve()
          return auth.promise
        })
        .mockReturnValue('Bearer next'),
    })
    const session = await open(peer)
    const controller = new AbortController()
    const first = session.callTool('abandoned', {}, { signal: controller.signal })
    await started.promise
    const other = session.callTool('next')
    controller.abort()
    await expect(first).rejects.toMatchObject({ code: 'cancelled' })
    expect((await other).content).toEqual([])
    auth.resolve(secret)
    await session.close()
    expect(peer.writes.map((w) => w.frame.params.name)).toEqual([undefined, 'next'])
  })

  it('closes and cancels a late response even if the host fetch ignores abort', async () => {
    const started = Promise.withResolvers()
    const late = Promise.withResolvers()
    const released = Promise.withResolvers()
    const peer = fixture(() => {
      started.resolve()
      return late.promise
    })
    const session = await open(peer)
    const call = session.callTool('once')
    await started.promise
    const closing = session.close()
    await expect(call).rejects.toMatchObject({ code: 'closed', outcomeUnknown: true })
    await closing
    expect(peer.writes.at(-1).signal.aborted).toBe(true)
    late.resolve(stream([': late'], () => released.resolve()))
    await released.promise
    await expect(session.listTools()).rejects.toMatchObject({ code: 'closed' })
    expect(peer.writes).toHaveLength(2)
  })
})
