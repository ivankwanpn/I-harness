import { describe, expect, it, vi } from 'vitest'
import { connectMcpClient, McpRequestError } from '../src/index.ts'
import { hello, memoryPeer, readings, specimen, toolPeer } from './memory-peer.mjs'

const connectLegacy = (transport, options = {}) => connectMcpClient(transport, { ...options, mode: 'legacy' })

describe('handshake and tool discovery', () => {
  it('offers the newest handshake version and passes each negotiated revision to subsequent writes', async () => {
    for (const version of ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']) {
      const peer = toolPeer(undefined, hello(version))
      const session = await connectLegacy(peer.transport, {
        clientInfo: { name: 'review-host', version: '3' },
      })
      expect(peer.sent).toEqual([
        {
          version: undefined,
          frame: {
            jsonrpc: '2.0',
            id: expect.any(String),
            method: 'initialize',
            params: {
              protocolVersion: '2025-11-25',
              capabilities: {},
              clientInfo: { name: 'review-host', version: '3' },
            },
          },
        },
        { version, frame: { jsonrpc: '2.0', method: 'notifications/initialized' } },
      ])
      expect(session.server).toEqual(hello(version))
      await session.close()
      expect([peer.detached, peer.closes]).toEqual([1, 1])
    }
  })

  it('closes rejected handshakes before becoming ready and honors a host version pin', async () => {
    for (const greeting of [
      hello('2026-07-28'),
      hello('2024-11-05'),
      hello('2025-06-18', { tools: false }),
    ]) {
      const peer = toolPeer(undefined, greeting)
      const ready = connectLegacy(peer.transport, { protocolVersions: ['2025-06-18'] })
      await expect(ready).rejects.toMatchObject({
        code: greeting.protocolVersion === '2025-06-18' ? 'protocol' : 'unsupported-version',
      })
      expect(peer.frames('initialize')[0].params.protocolVersion).toBe('2025-06-18')
      expect(peer.frames('notifications/initialized')).toHaveLength(0)
      expect([peer.detached, peer.closes]).toEqual([1, 1])
    }
  })

  it('uses only advertised tool capability and locally rejects a listed task-only tool', async () => {
    const quiet = toolPeer(undefined, hello(undefined, { resources: {} }))
    const noTools = await connectLegacy(quiet.transport)
    expect(await noTools.listTools()).toEqual([])
    await expect(noTools.callTool('inspect_label')).rejects.toMatchObject({
      code: 'unsupported-capability',
      outcomeUnknown: false,
    })
    expect(quiet.sent).toHaveLength(2)
    await noTools.close()

    const peer = toolPeer(
      (msg, link) => {
        if (msg.method === 'tools/list')
          link.reply(msg.id, { tools: [{ ...specimen, execution: { taskSupport: 'required' } }] })
      },
      hello(undefined, { tools: {}, tasks: { requests: { tools: { call: {} } } } }),
    )
    const session = await connectLegacy(peer.transport)
    const [tool] = await session.listTools()
    await expect(session.callTool(tool.name)).rejects.toMatchObject({ code: 'unsupported-capability' })
    expect(peer.frames('tools/call')).toHaveLength(0)
    await session.close()
  })

  it('follows opaque cursors through an empty page and merges identical overlapping definitions', async () => {
    const second = { ...specimen, name: 'shelf_count' }
    const overlap = {
      ...specimen,
      inputSchema: {
        required: ['label'],
        properties: { label: { type: 'string' } },
        type: 'object',
      },
    }
    const pages = [
      { tools: [specimen], nextCursor: '' },
      { tools: [], nextCursor: 'next/+?=' },
      { tools: [overlap, second] },
    ]
    const peer = toolPeer((msg, link) => {
      if (msg.method === 'tools/list') link.reply(msg.id, pages.shift())
    })
    const session = await connectLegacy(peer.transport)
    expect(await session.listTools()).toEqual([specimen, second])
    const requests = peer.frames('tools/list')
    expect(requests.map((r) => r.params)).toEqual([{}, { cursor: '' }, { cursor: 'next/+?=' }])
    expect(new Set(requests.map((r) => r.id)).size).toBe(3)
    await session.close()
  })

  it.each([
    [
      'cursor cycle',
      [
        { tools: [], nextCursor: 'a' },
        { tools: [], nextCursor: 'b' },
        { tools: [], nextCursor: 'a' },
      ],
      9,
    ],
    [
      'conflicting overlap',
      [{ tools: [specimen], nextCursor: 'a' }, { tools: [{ ...specimen, description: 'Changed' }] }],
      9,
    ],
    ['page bound', [{ tools: [specimen], nextCursor: 'more' }], 1],
  ])('rejects the whole discovery on %s', async (_scenario, pages, maxPages) => {
    const expectedCount = pages.length
    const peer = toolPeer((msg, link) => {
      if (msg.method === 'tools/list') link.reply(msg.id, pages.shift())
    })
    const session = await connectLegacy(peer.transport)
    await expect(session.listTools({ maxPages })).rejects.toMatchObject({ code: 'pagination' })
    expect(peer.frames('tools/list')).toHaveLength(expectedCount)
    await session.close()
  })
})

describe('tool outcomes and request correlation', () => {
  it('preserves ordered content and structured results for both ordinary success and tool failure', async () => {
    const payload = { content: readings, structuredContent: { count: 2 }, _meta: { fixture: true } }
    const peer = toolPeer((msg, link) => {
      if (msg.method !== 'tools/call') return
      if (msg.params.name === 'inspect_label') link.reply(msg.id, payload)
      else if (msg.params.name === 'empty_label') link.reply(msg.id, { ...payload, isError: true })
      else
        link.deliver({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32602, message: 'Unknown label tool', data: { slot: 4 } },
        })
    })
    const session = await connectLegacy(peer.transport)
    expect(await session.callTool('inspect_label', { label: 'blue' })).toEqual({
      ...payload,
      resultType: 'complete',
      isError: false,
    })
    expect(await session.callTool('empty_label')).toEqual({
      ...payload,
      resultType: 'complete',
      isError: true,
    })
    const request = session.callTool('absent')
    await expect(request).rejects.toBeInstanceOf(McpRequestError)
    await expect(request).rejects.toMatchObject({ code: -32602, data: { slot: 4 }, method: 'tools/call' })
    expect(peer.frames('tools/call').map((m) => m.params.arguments)).toEqual([{ label: 'blue' }, {}, {}])
    await session.close()
  })

  it('correlates concurrent calls and handles independent server request IDs in a March batch', async () => {
    const peer = toolPeer(undefined, hello('2025-03-26'))
    const session = await connectLegacy(peer.transport)
    const one = session.callTool('read', { label: 1 })
    const two = session.callTool('read', { label: 2 })
    const [first, second] = peer.frames('tools/call')
    peer.deliver([
      { jsonrpc: '2.0', id: first.id, method: 'ping' },
      { jsonrpc: '2.0', method: 'notifications/tools/list_changed' },
      { jsonrpc: '2.0', id: 81, method: 'sampling/createMessage', params: {} },
      { jsonrpc: '2.0', id: second.id, result: { content: [{ type: 'text', text: 'two' }] } },
    ])
    expect(peer.sent.at(-1).frame).toEqual([
      { jsonrpc: '2.0', id: first.id, result: {} },
      { jsonrpc: '2.0', id: 81, error: { code: -32601, message: 'Method not found' } },
    ])
    peer.reply(first.id, { content: [{ type: 'text', text: 'one' }] })
    expect((await one).content[0].text).toBe('one')
    expect((await two).content[0].text).toBe('two')
    await session.close()
  })

  it('rejects invalid arguments before sending and reports an unusable reply without retrying', async () => {
    const peer = toolPeer((msg, link) => {
      if (msg.method === 'tools/call')
        link.reply(msg.id, { content: [{ type: 'image', mimeType: 'image/png' }] })
    })
    const session = await connectLegacy(peer.transport)
    const circular = {}
    circular.self = circular
    await expect(session.callTool('read', circular)).rejects.toMatchObject({
      code: 'invalid-argument',
      outcomeUnknown: false,
    })
    await expect(session.callTool('read')).rejects.toMatchObject({ code: 'protocol', outcomeUnknown: true })
    expect(peer.frames('tools/call')).toHaveLength(1)
    await session.close()
  })
})

describe('cancellation and transport cleanup', () => {
  it('cancels one issued call promptly, ignores its late reply, and leaves another call usable', async () => {
    let writeAborted = false
    const peer = toolPeer((msg, _link, signal) => {
      if (msg.method === 'tools/call' && msg.params.name === 'mark_label') {
        return new Promise((_, reject) =>
          signal.addEventListener(
            'abort',
            () => {
              writeAborted = true
              reject(signal.reason)
            },
            { once: true },
          ),
        )
      }
    })
    const session = await connectLegacy(peer.transport)
    const controller = new AbortController()
    const cancelled = session.callTool('mark_label', {}, { signal: controller.signal })
    const pending = session.callTool('read_label')
    const [mark, read] = peer.frames('tools/call')
    controller.abort()
    await expect(cancelled).rejects.toMatchObject({ code: 'cancelled', outcomeUnknown: true })
    expect(writeAborted).toBe(true)
    expect(peer.frames('notifications/cancelled').map((m) => m.params.requestId)).toEqual([mark.id])
    peer.reply(mark.id, { content: [{ type: 'text', text: 'late mark' }] })
    peer.reply(read.id, { content: [] })
    expect(await pending).toEqual({ resultType: 'complete', content: [], isError: false })
    await expect(session.callTool('mark_label', {}, { signal: controller.signal })).rejects.toMatchObject({
      code: 'cancelled',
      outcomeUnknown: false,
    })
    expect(peer.frames('tools/call')).toHaveLength(2)
    await session.close()
  })

  it('times out a missing reply locally and releases the request timer', async () => {
    vi.useFakeTimers()
    try {
      const peer = toolPeer()
      const session = await connectLegacy(peer.transport)
      const request = session.callTool('mark_label', {}, { timeoutMs: 8 })
      const rejected = expect(request).rejects.toMatchObject({ code: 'timeout', outcomeUnknown: true })
      await vi.advanceTimersByTimeAsync(8)
      await rejected
      expect(peer.frames('tools/call')).toHaveLength(1)
      expect(peer.frames('notifications/cancelled')[0].params.requestId).toBe(peer.frames('tools/call')[0].id)
      await session.close()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('closes an interrupted handshake without cancelling initialize, even with a stalled notification write', async () => {
    for (const phase of ['initialize', 'notifications/initialized']) {
      const reached = Promise.withResolvers()
      const controller = new AbortController()
      const peer = memoryPeer((msg, link) => {
        if (msg.method === phase) {
          reached.resolve()
          return new Promise(() => {})
        }
        if (msg.method === 'initialize') link.reply(msg.id, hello())
      })
      const connecting = connectLegacy(peer.transport, { signal: controller.signal })
      await reached.promise
      controller.abort()
      await expect(connecting).rejects.toMatchObject({ code: 'cancelled' })
      expect(peer.frames('notifications/cancelled')).toHaveLength(0)
      expect([peer.detached, peer.closes]).toEqual([1, 1])
    }
  })

  it.each(['disconnect', 'send failure', 'close'])(
    'settles outstanding work once on %s and never repeats a recorded action',
    async (cause) => {
      let recorded = 0
      const disposal = Promise.withResolvers()
      const peer = toolPeer(
        (msg) => {
          if (msg.method !== 'tools/call') return
          recorded++
          if (cause === 'send failure') throw new Error('Acknowledgement lost after recording')
          return new Promise(() => {})
        },
        hello(),
        () => disposal.promise,
      )
      const session = await connectLegacy(peer.transport)
      const reading = session.listTools()
      const call = session.callTool('stamp')
      if (cause === 'disconnect') peer.disconnect()
      if (cause === 'close') void session.close()
      const code = cause === 'close' ? 'closed' : 'disconnected'
      await Promise.all([
        expect(call).rejects.toMatchObject({ code, outcomeUnknown: true }),
        expect(reading).rejects.toMatchObject({ code, outcomeUnknown: false }),
      ])
      expect(session.closed).toBe(true)
      await expect(session.callTool('stamp')).rejects.toMatchObject({ code, outcomeUnknown: false })
      const closing = session.close()
      expect(session.close()).toBe(closing)
      expect([peer.detached, peer.closes, recorded]).toEqual([1, 1, 1])
      disposal.resolve()
      await closing
    },
  )

  it('reports unconfirmed transport cleanup while keeping a closed session unusable', async () => {
    vi.useFakeTimers()
    try {
      const peer = toolPeer(undefined, hello(), () => new Promise(() => {}))
      const session = await connectLegacy(peer.transport, { timeoutMs: 25 })
      const closing = session.close()
      const rejected = expect(closing).rejects.toMatchObject({ code: 'timeout' })
      await vi.advanceTimersByTimeAsync(25)
      await rejected
      expect([session.closed, peer.detached, peer.closes, vi.getTimerCount()]).toEqual([true, 1, 1, 0])
      expect(session.close()).toBe(closing)
    } finally {
      vi.useRealTimers()
    }
  })
})
