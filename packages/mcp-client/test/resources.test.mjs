import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { connectMcpClient, McpRequestError } from '@ih-neo/mcp-client'
import { hello, memoryPeer, readings } from './memory-peer.mjs'

const current = '2026-07-28'
const clientInfo = { name: 'resource-picker', version: '1' }
const cache = { resultType: 'complete', ttlMs: 0, cacheScope: 'private' }
const note = { name: 'note', uri: 'fixture://Shelf/a%2Fb?x=1#top' }
const file = { name: 'note', uri: 'file:///synthetic/note.txt' }
const page = { ...cache, resources: [note] }
const text = { uri: note.uri, text: '藍色', mimeType: 'text/plain' }
const complete = { ...cache, contents: [text] }

function resourcePeer(serve, capabilities = { resources: {} }, legacyVersion) {
  return memoryPeer((msg, link, signal) => {
    if (msg.method === 'server/discover') {
      return link.reply(msg.id, { ...cache, supportedVersions: [current], capabilities })
    }
    if (msg.method === 'initialize') return link.reply(msg.id, hello(legacyVersion, capabilities))
    if (msg.id !== undefined) return serve(msg, link, signal)
  })
}

async function open(peer, mode = 'modern') {
  const session = await connectMcpClient(peer.transport, { clientInfo, mode })
  onTestFinished(() => session.close())
  return session
}

describe('explicit MCP resources', () => {
  it('lists opaque pages using the public entry and reads ordered text and binary only on demand', async () => {
    const descriptor = {
      ...note,
      title: 'Sample',
      description: 'Synthetic shelf',
      size: 6,
      mimeType: 'text/plain',
      icons: [{ src: 'https://icons.invalid/sample', sizes: ['48x48'], theme: 'dark' }],
      annotations: { audience: ['user'], priority: 0.5, lastModified: '2026-01-01T00:00:00Z' },
      _meta: { shelf: 1 },
    }
    const pages = [
      { ...cache, resources: [descriptor], nextCursor: '' },
      { ...cache, ttlMs: 40, resources: [], nextCursor: 'opaque/+?=' },
      { ...cache, resources: [{ uri: note.uri, ...descriptor }, file] },
    ]
    const result = {
      ...cache,
      contents: [text, { uri: 'urn:sample:part', blob: 'AP8=', mimeType: 'image/png', _meta: { part: 2 } }],
      _meta: { collection: 'labels' },
      extension: true,
    }
    const peer = resourcePeer((msg, link) => {
      link.reply(msg.id, msg.method === 'resources/list' ? pages.shift() : result)
    })
    const session = await open(peer)
    const { listResources, readResource } = session
    expect(await session.listTools()).toEqual([])
    expect(peer.sent).toHaveLength(1)
    expect(await listResources()).toEqual([descriptor, file])
    expect(peer.frames('resources/read')).toHaveLength(0)
    expect(await readResource(note.uri)).toEqual(result)
    const meta = {
      'io.modelcontextprotocol/protocolVersion': current,
      'io.modelcontextprotocol/clientInfo': clientInfo,
      'io.modelcontextprotocol/clientCapabilities': {},
    }
    expect(peer.sent.map(({ frame }) => [frame.method, frame.params])).toEqual([
      ['server/discover', { _meta: meta }],
      ['resources/list', { _meta: meta }],
      ['resources/list', { cursor: '', _meta: meta }],
      ['resources/list', { cursor: 'opaque/+?=', _meta: meta }],
      ['resources/read', { uri: note.uri, _meta: meta }],
    ])
    expect(peer.sent.every(({ version }) => version === current)).toBe(true)
    expect(new Set(peer.sent.map(({ frame }) => frame.id)).size).toBe(5)
    for (const uri of [result.contents[1].uri, descriptor.icons[0].src]) {
      await expect(readResource(uri)).rejects.toMatchObject({ code: 'invalid-argument' })
    }
    expect(peer.sent).toHaveLength(5)
  })

  it.each(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'])(
    'uses the negotiated %s handshake and accepts untagged results',
    async (version) => {
      const contents = [
        { uri: file.uri, text: '' },
        { uri: file.uri, blob: 'AQID' },
      ]
      const replies = [{ resources: [], nextCursor: '' }, { resources: [file] }, { contents }]
      const peer = resourcePeer(
        (msg, link) => link.reply(msg.id, replies.shift()),
        { resources: {} },
        version,
      )
      const session = await open(peer, 'legacy')
      expect(await session.listResources()).toEqual([file])
      expect(await session.readResource(file.uri)).toEqual({ resultType: 'complete', contents })
      expect(peer.sent.slice(1).map(({ frame, version }) => [frame.method, frame.params, version])).toEqual([
        ['notifications/initialized', undefined, version],
        ['resources/list', {}, version],
        ['resources/list', { cursor: '' }, version],
        ['resources/read', { uri: file.uri }, version],
      ])
    },
  )

  it.each(['modern', 'legacy'])('gates unsupported resources locally in %s mode', async (mode) => {
    const peer = resourcePeer(() => {}, { tools: {} })
    const session = await open(peer, mode)
    const writes = peer.sent.length
    expect(await session.listResources()).toEqual([])
    await expect(session.readResource(note.uri)).rejects.toMatchObject({
      code: 'unsupported-capability',
      outcomeUnknown: false,
    })
    expect(peer.sent).toHaveLength(writes)
  })

  it('rejects malformed capability declarations and disposes failed setups', async () => {
    for (const resources of [false, [], null, { listChanged: 0 }, { subscribe: 'yes' }]) {
      const peer = resourcePeer(() => {}, { resources })
      await expect(connectMcpClient(peer.transport)).rejects.toMatchObject({ code: 'protocol' })
      expect([peer.detached, peer.closes]).toEqual([1, 1])
    }
  })
})

describe('session-local resource selection', () => {
  it('keeps HTTPS identifiers on the supplied transport and reads fresh data each time', async () => {
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected URL fetch'))
    onTestFinished(() => fetch.mockRestore())
    const uri = 'https://example.invalid/a%2fb'
    const peer = resourcePeer((msg, link) => {
      if (msg.method === 'resources/list') {
        return link.reply(msg.id, { ...cache, resources: [{ uri, name: 'remote', icons: [{ src: uri }] }] })
      }
      const text = String(link.frames('resources/read').length)
      link.reply(msg.id, { ...cache, ttlMs: 60000, contents: [{ uri, text }] })
    })
    const session = await open(peer)
    const [resource] = await session.listResources()
    expect((await session.readResource(resource.uri)).contents).toEqual([{ uri, text: '1' }])
    expect((await session.readResource(resource.uri)).contents).toEqual([{ uri, text: '2' }])
    expect(peer.frames('resources/read').map((msg) => msg.params.uri)).toEqual([uri, uri])
    expect(fetch).not.toHaveBeenCalled()
  })

  it('never follows tool links, guesses URIs or accepts caller or cross-session additions', async () => {
    const peer = resourcePeer(
      (msg, link) => {
        if (msg.method === 'tools/call') link.reply(msg.id, { resultType: 'complete', content: readings })
        if (msg.method === 'resources/list') link.reply(msg.id, page)
        if (msg.method === 'resources/read') link.reply(msg.id, complete)
      },
      { tools: {}, resources: {} },
    )
    const session = await open(peer)
    const other = resourcePeer((msg, link) => link.reply(msg.id, { ...cache, resources: [file] }))
    const second = await open(other)
    await second.listResources()
    await expect(session.readResource(note.uri)).rejects.toMatchObject({ code: 'invalid-argument' })
    const tool = await session.callTool('labels')
    expect(tool.content).toEqual(readings)
    expect(peer.sent.map(({ frame }) => frame.method)).toEqual(['server/discover', 'tools/call'])
    const [listed] = await session.listResources()
    listed.uri = file.uri
    for (const uri of [
      file.uri,
      tool.content[3].uri,
      tool.content[4].resource.uri,
      note.uri.toLowerCase(),
      note.uri + ' ',
      'https://unlisted.invalid/',
      '../note',
      '',
      null,
      { uri: note.uri },
    ]) {
      await expect(session.readResource(uri)).rejects.toMatchObject({ code: 'invalid-argument' })
    }
    await expect(second.readResource(note.uri)).rejects.toMatchObject({ code: 'invalid-argument' })
    expect(await session.readResource(note.uri)).toEqual(complete)
    expect(peer.frames('resources/list')).toHaveLength(1)
    expect(peer.frames('resources/read').map((m) => m.params.uri)).toEqual([note.uri])
    expect(other.frames('resources/read')).toHaveLength(0)
  })

  it('keeps only the latest traversal and invalidates it on list changes without refreshing', async () => {
    const peer = resourcePeer(
      (msg, link) => {
        if (msg.method === 'resources/read') link.reply(msg.id, { contents: [] })
      },
      { resources: { listChanged: true } },
    )
    const session = await open(peer, 'legacy')
    const older = session.listResources()
    const newer = session.listResources()
    const [first, second] = peer.frames('resources/list')
    peer.reply(second.id, { resources: [file] })
    expect(await newer).toEqual([file])
    peer.reply(first.id, { resources: [note] })
    expect(await older).toEqual([note])
    await expect(session.readResource(note.uri)).rejects.toMatchObject({ code: 'invalid-argument' })
    expect(await session.readResource(file.uri)).toEqual({ resultType: 'complete', contents: [] })
    peer.deliver({ jsonrpc: '2.0', method: 'notifications/resources/list_changed' })
    await expect(session.readResource(file.uri)).rejects.toMatchObject({ code: 'invalid-argument' })
    expect(peer.frames('resources/list')).toHaveLength(2)
    expect(peer.frames('resources/read')).toHaveLength(1)
  })

  it.each([
    [
      'cycle',
      [
        { ...page, nextCursor: '' },
        { ...page, nextCursor: '' },
      ],
      'pagination',
    ],
    ['bound', [{ ...page, nextCursor: 'next' }], 'pagination'],
    [
      'conflict',
      [
        { ...page, nextCursor: 'n' },
        { ...cache, resources: [{ ...note, size: 0 }] },
      ],
      'pagination',
    ],
    [
      'changed scope',
      [
        { ...page, nextCursor: 'n' },
        { ...page, cacheScope: 'public' },
      ],
      'protocol',
    ],
  ])('rejects the full traversal and clears old and partial URIs on %s', async (_, pages, code) => {
    const replies = [{ ...cache, resources: [file] }, ...pages]
    const peer = resourcePeer((msg, link) => link.reply(msg.id, replies.shift()))
    const session = await open(peer)
    await expect(session.listResources({ maxPages: 0 })).rejects.toMatchObject({ code: 'invalid-argument' })
    await session.listResources()
    await expect(session.listResources({ maxPages: pages.length })).rejects.toMatchObject({ code })
    for (const uri of [note.uri, file.uri]) {
      await expect(session.readResource(uri)).rejects.toMatchObject({ code: 'invalid-argument' })
    }
    expect(peer.frames('resources/list')).toHaveLength(pages.length + 1)
    expect(peer.frames('resources/read')).toHaveLength(0)
  })
})

describe('resource replies and failures', () => {
  it('checks cache metadata on every modern page and complete read', async () => {
    const invalid = [
      { ttlMs: undefined },
      { ttlMs: -1 },
      { ttlMs: 1.5 },
      { cacheScope: 'shared' },
      { cacheScope: undefined },
      { resultType: undefined },
      { resultType: 'other' },
      { _meta: [] },
    ]
    const replies = [
      ...invalid.flatMap((fields) => [
        { ...page, nextCursor: 'n' },
        { ...page, ...fields },
      ]),
      page,
      ...invalid.map((fields) => ({ ...complete, ...fields })),
    ]
    const session = await open(resourcePeer((msg, link) => link.reply(msg.id, replies.shift())))
    for (const fields of invalid) {
      await expect(session.listResources(), JSON.stringify(fields)).rejects.toMatchObject({
        code: 'protocol',
      })
    }
    await session.listResources()
    for (const fields of invalid) {
      await expect(session.readResource(note.uri), JSON.stringify(fields)).rejects.toMatchObject({
        code: 'protocol',
        outcomeUnknown: false,
      })
    }
  })

  it('rejects malformed descriptors and mixed or invalid content without losing the session', async () => {
    const lists = [
      { resources: {} },
      { resources: [], nextCursor: 0 },
      ...[
        { name: '' },
        { uri: '../note' },
        { uri: 'fixture://shelf/a b' },
        { uri: 'urn:bad%0' },
        { size: -1 },
        { size: 0.5 },
        { mimeType: null },
        { title: 2 },
        { description: [] },
        { _meta: false },
        { annotations: { priority: 3 } },
        { icons: [{ src: 42 }] },
      ].map((patch) => ({ resources: [{ ...note, ...patch }] })),
    ]
    const reads = [
      { contents: {} },
      { resultType: 'input_required', requestState: 'legacy' },
      ...[
        {},
        { text: 'no identifier' },
        { uri: note.uri },
        { ...text, text: 0 },
        { ...text, uri: '' },
        { ...text, blob: 'AQI=' },
        { ...text, mimeType: [] },
        { ...text, _meta: 1 },
        { uri: note.uri, blob: 4 },
        { uri: note.uri, blob: 'A===' },
        { uri: note.uri, blob: '!@#$' },
      ].map((part) => ({ contents: [text, part] })),
    ]
    const replies = [...lists, { resources: [note] }, ...reads, { contents: [text] }]
    const session = await open(
      resourcePeer((msg, link) => link.reply(msg.id, replies.shift())),
      'legacy',
    )
    for (const list of lists) {
      await expect(session.listResources(), JSON.stringify(list)).rejects.toMatchObject({ code: 'protocol' })
    }
    await session.listResources()
    for (const read of reads) {
      await expect(session.readResource(note.uri), JSON.stringify(read)).rejects.toMatchObject({
        code: 'protocol',
      })
    }
    expect(await session.readResource(note.uri)).toEqual({ resultType: 'complete', contents: [text] })
  })

  it('surfaces state only and refuses unadvertised input without follow-up requests', async () => {
    const waiting = { resultType: 'input_required', requestState: 'state/+?=' }
    const replies = [
      page,
      waiting,
      { resultType: 'input_required' },
      { resultType: 'input_required', inputRequests: { query: { method: 'roots/list' } } },
    ]
    const peer = resourcePeer((msg, link) => link.reply(msg.id, replies.shift()))
    const session = await open(peer)
    await session.listResources()
    expect(await session.readResource(note.uri)).toEqual(waiting)
    await expect(session.readResource(note.uri)).rejects.toMatchObject({ code: 'protocol' })
    await expect(session.readResource(note.uri)).rejects.toMatchObject({ code: 'unsupported-capability' })
    expect(peer.sent).toHaveLength(5)
  })

  it('preserves RPC errors and never retries or renegotiates a refused operation', async () => {
    const error = { code: -32602, message: 'Unavailable', data: { reason: 'removed' } }
    const peer = resourcePeer((msg, link) => {
      if (msg.method === 'resources/list' && link.frames(msg.method).length === 1)
        return link.reply(msg.id, page)
      link.deliver({ jsonrpc: '2.0', id: msg.id, error })
    })
    const session = await open(peer)
    await session.listResources()
    const read = session.readResource(note.uri)
    await expect(read).rejects.toBeInstanceOf(McpRequestError)
    await expect(read).rejects.toMatchObject({
      ...error,
      method: 'resources/read',
      requestId: peer.frames('resources/read')[0].id,
    })
    error.code = -32022
    await expect(session.listResources()).rejects.toMatchObject({ ...error, method: 'resources/list' })
    expect(peer.sent).toHaveLength(4)
  })
})

describe('resource request lifetime', () => {
  it.each(['stream', 'notification'])('isolates %s cancellation and ignores late replies', async (mode) => {
    const signals = []
    const peer = resourcePeer((msg, link, signal) => {
      if (msg.method === 'resources/list') return link.reply(msg.id, page)
      signals.push(signal)
    })
    peer.transport.cancellation = mode
    const session = await open(peer)
    const stopped = AbortSignal.abort()
    await expect(session.listResources({ signal: stopped })).rejects.toMatchObject({ code: 'cancelled' })
    await session.listResources()
    await expect(session.readResource(note.uri, { signal: stopped })).rejects.toMatchObject({
      code: 'cancelled',
    })
    const controller = new AbortController()
    const first = session.readResource(note.uri, { signal: controller.signal })
    const other = session.readResource(note.uri)
    const [a, b] = peer.frames('resources/read')
    controller.abort()
    await expect(first).rejects.toMatchObject({ code: 'cancelled', outcomeUnknown: false })
    expect(signals.map((signal) => signal.aborted)).toEqual([true, false])
    expect(peer.frames('notifications/cancelled').map((m) => m.params.requestId)).toEqual(
      mode === 'stream' ? [] : [a.id],
    )
    peer.reply(a.id, { ...cache, contents: [] })
    peer.reply(b.id, complete)
    expect(await other).toEqual(complete)
    expect(peer.frames('resources/list')).toHaveLength(1)
    expect(peer.frames('resources/read')).toHaveLength(2)
  })

  it('shares one deadline over all pages and grants nothing on timeout', async () => {
    vi.useFakeTimers()
    try {
      const peer = resourcePeer(() => {})
      const session = await open(peer)
      const list = session.listResources({ timeoutMs: 10 })
      const failed = expect(list).rejects.toMatchObject({ code: 'timeout', outcomeUnknown: false })
      await vi.advanceTimersByTimeAsync(7)
      peer.reply(peer.frames('resources/list')[0].id, { ...page, nextCursor: 'n' })
      await vi.advanceTimersByTimeAsync(3)
      await failed
      const second = peer.frames('resources/list')[1]
      expect(peer.frames('notifications/cancelled')[0].params.requestId).toBe(second.id)
      peer.reply(second.id, page)
      await expect(session.readResource(note.uri)).rejects.toMatchObject({ code: 'invalid-argument' })
      expect(peer.frames('resources/read')).toHaveLength(0)
      await session.close()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('cancels a refresh and closes outstanding reads and tools independently', async () => {
    const peer = resourcePeer(
      (msg, link) => {
        if (msg.method === 'resources/list' && link.frames(msg.method).length === 1) link.reply(msg.id, page)
      },
      { tools: {}, resources: {} },
    )
    const session = await open(peer)
    await session.listResources()
    const read = session.readResource(note.uri)
    const tool = session.callTool('labels')
    const controller = new AbortController()
    const refresh = session.listResources({ signal: controller.signal })
    controller.abort()
    await expect(refresh).rejects.toMatchObject({ code: 'cancelled' })
    await expect(session.readResource(note.uri)).rejects.toMatchObject({ code: 'invalid-argument' })
    const closing = session.close()
    await Promise.all([
      expect(read).rejects.toMatchObject({ code: 'closed', outcomeUnknown: false }),
      expect(tool).rejects.toMatchObject({ code: 'closed', outcomeUnknown: true }),
      closing,
    ])
    await expect(session.listResources()).rejects.toMatchObject({ code: 'closed' })
    expect([peer.detached, peer.closes]).toEqual([1, 1])
  })
})
