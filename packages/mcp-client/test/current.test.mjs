import { describe, expect, it } from 'vitest'
import { connectMcpClient, McpRequestError } from '../src/index.ts'
import { memoryPeer, readings, specimen } from './memory-peer.mjs'

const version = '2026-07-28'
const cacheFields = { resultType: 'complete', ttlMs: 0, cacheScope: 'private' }
const discovery = {
  ...cacheFields,
  supportedVersions: [version, '2025-11-25'],
  capabilities: { tools: {} },
  _meta: { 'io.modelcontextprotocol/serverInfo': { name: 'label-archive', version: '4' } },
}

function modernPeer(serve, discover = discovery) {
  return memoryPeer((msg, link, signal) => {
    if (msg.method === 'server/discover') return link.reply(msg.id, discover)
    return serve(msg, link, signal)
  })
}

describe('current MCP tools', () => {
  it('discovers, follows cursors and calls with complete metadata on every independent request', async () => {
    const clientInfo = { name: 'offline-review', version: '2' }
    const meta = {
      'io.modelcontextprotocol/protocolVersion': version,
      'io.modelcontextprotocol/clientInfo': clientInfo,
      'io.modelcontextprotocol/clientCapabilities': {},
    }
    const tool = { ...specimen, outputSchema: { type: 'array', items: { type: 'string' } } }
    const peer = modernPeer((msg, link) => {
      if (msg.method === 'tools/list') {
        link.reply(
          msg.id,
          msg.params.cursor === undefined
            ? { ...cacheFields, tools: [], nextCursor: 'shelf/#7' }
            : { ...cacheFields, tools: [tool] },
        )
      } else {
        link.reply(msg.id, {
          resultType: 'complete',
          content: readings,
          structuredContent: ['blue'],
          _meta: { shelf: 7 },
        })
      }
    })
    const session = await connectMcpClient(peer.transport, { clientInfo })
    try {
      expect(session.server).toMatchObject({
        protocolVersion: version,
        supportedVersions: [version, '2025-11-25'],
        serverInfo: { name: 'label-archive', version: '4' },
        capabilities: { tools: {} },
      })
      expect(await session.listTools()).toEqual([tool])
      const called = await session.callTool(tool.name, { label: 'blue' })
      expect(called).toEqual({
        resultType: 'complete',
        isError: false,
        content: readings,
        structuredContent: ['blue'],
        _meta: { shelf: 7 },
      })
      const expected = [
        ['server/discover', { _meta: meta }],
        ['tools/list', { _meta: meta }],
        ['tools/list', { cursor: 'shelf/#7', _meta: meta }],
        ['tools/call', { name: tool.name, arguments: { label: 'blue' }, _meta: meta }],
      ]
      expect(peer.sent.map(({ frame }) => [frame.method, frame.params])).toEqual(expected)
      expect(peer.sent.map((write) => write.version)).toEqual(Array(4).fill(version))
      expect(new Set(peer.sent.map(({ frame }) => frame.id)).size).toBe(4)
    } finally {
      await session.close()
    }
  })

  it('accepts optional server identity and gates a server offering only resources', async () => {
    const peer = modernPeer(() => {}, {
      ...cacheFields,
      supportedVersions: [version],
      capabilities: { resources: {} },
    })
    const session = await connectMcpClient(peer.transport)
    expect(session.server.serverInfo).toBeUndefined()
    expect(await session.listTools()).toEqual([])
    await expect(session.callTool('read')).rejects.toMatchObject({
      code: 'unsupported-capability',
      outcomeUnknown: false,
    })
    expect(peer.sent.map(({ frame }) => frame.method)).toEqual(['server/discover'])
    await session.close()
  })

  it('rejects a disconnect during discovery and closes on an unsolicited modern server request', async () => {
    const closing = memoryPeer((msg, link) => {
      link.reply(msg.id, discovery)
      link.disconnect()
    })
    await expect(connectMcpClient(closing.transport)).rejects.toMatchObject({ code: 'disconnected' })
    expect([closing.detached, closing.closes]).toEqual([1, 1])

    const peer = modernPeer(() => {})
    const session = await connectMcpClient(peer.transport)
    const reading = session.listTools()
    peer.deliver({ jsonrpc: '2.0', id: 'peer-1', method: 'ping' })
    await expect(reading).rejects.toMatchObject({ code: 'protocol' })
    expect(peer.sent.map(({ frame }) => frame.method)).toEqual(['server/discover', 'tools/list'])
    await session.close()
  })

  it('distinguishes tool failure, incomplete input and invalid result tags without resubmission', async () => {
    const outcomes = [
      { resultType: 'complete', isError: true, content: readings.slice(0, 1), structuredContent: false },
      { resultType: 'input_required', requestState: 'opaque/%?=' },
      { resultType: 'input_required', inputRequests: { ui: { method: 'elicitation/create', params: {} } } },
      { resultType: 'new-extension', content: [] },
      { content: [] },
    ]
    const peer = modernPeer((msg, link) => link.reply(msg.id, outcomes.shift()))
    const session = await connectMcpClient(peer.transport)
    expect(await session.callTool('inspect_label')).toMatchObject({
      resultType: 'complete',
      isError: true,
      structuredContent: false,
    })
    expect(await session.callTool('inspect_label')).toEqual({
      resultType: 'input_required',
      requestState: 'opaque/%?=',
    })
    await expect(session.callTool('inspect_label')).rejects.toMatchObject({ code: 'unsupported-capability' })
    await expect(session.callTool('inspect_label')).rejects.toMatchObject({ code: 'protocol' })
    await expect(session.callTool('inspect_label')).rejects.toMatchObject({ code: 'protocol' })
    expect(peer.frames('tools/call')).toHaveLength(5)
    await session.close()
  })

  it('never changes eras on discovery refusal or a version error for an issued tool call', async () => {
    const older = modernPeer(() => {}, { ...discovery, supportedVersions: ['2025-11-25'] })
    await expect(connectMcpClient(older.transport)).rejects.toMatchObject({ code: 'unsupported-version' })
    expect(older.sent.map(({ frame }) => frame.method)).toEqual(['server/discover'])
    expect(older.closes).toBe(1)

    const data = { requested: version, supported: ['2025-11-25'] }
    const refuse = (msg, link) =>
      link.deliver({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32022, message: 'Unsupported protocol version', data },
      })
    const rejectedProbe = memoryPeer(refuse)
    await expect(connectMcpClient(rejectedProbe.transport)).rejects.toMatchObject({ code: -32022, data })
    expect(rejectedProbe.sent.map(({ frame }) => frame.method)).toEqual(['server/discover'])

    const peer = modernPeer(refuse)
    const session = await connectMcpClient(peer.transport)
    const call = session.callTool('stamp')
    await expect(call).rejects.toBeInstanceOf(McpRequestError)
    await expect(call).rejects.toMatchObject({ code: -32022, data, method: 'tools/call' })
    expect(peer.sent.map(({ frame }) => frame.method)).toEqual(['server/discover', 'tools/call'])
    await session.close()
  })

  it('uses the binding cancellation mode and leaves a disconnected call outcome unknown', async () => {
    for (const cancellation of ['notification', 'stream']) {
      let writeSignal
      const peer = modernPeer((msg, _link, signal) => {
        if (msg.method === 'tools/call') writeSignal = signal
      })
      peer.transport.cancellation = cancellation
      const session = await connectMcpClient(peer.transport)
      const controller = new AbortController()
      const first = session.callTool('stamp', {}, { signal: controller.signal })
      controller.abort()
      await expect(first).rejects.toMatchObject({ code: 'cancelled', outcomeUnknown: true })
      expect(writeSignal.aborted).toBe(true)
      expect(peer.frames('notifications/cancelled').map((m) => m.params.requestId)).toEqual(
        cancellation === 'stream' ? [] : [peer.frames('tools/call')[0].id],
      )
      const second = session.callTool('stamp')
      peer.disconnect()
      await expect(second).rejects.toMatchObject({ code: 'disconnected', outcomeUnknown: true })
      expect(peer.frames('tools/call')).toHaveLength(2)
      await session.close()
    }
  })
})
