import { Channel } from './channel.ts'
import {
  copyArguments,
  readDiscovery,
  readLegacyServer,
  readResourcePage,
  readResourceResult,
  readToolPage,
  readToolResult,
  sameDefinition,
} from './messages.ts'
import {
  currentVersion,
  MCP_PROTOCOL_VERSIONS,
  McpClientError,
  type JsonObject,
  type McpClientOptions,
  type McpLegacyVersion,
  type McpResourceClient,
  type McpServer,
  type McpSession,
  type McpTransport,
} from './types.ts'

export { MCP_PROTOCOL_VERSIONS, McpClientError, McpHttpError, McpRequestError } from './types.ts'
export { createMcpStreamableHttpTransport, type McpStreamableHttpOptions } from './http.ts'
export type {
  JsonObject,
  JsonValue,
  McpClientErrorCode,
  McpClientOptions,
  McpCompleteResult,
  McpContent,
  McpFrame,
  McpInputRequiredResult,
  McpLegacyVersion,
  McpListOptions,
  McpMessage,
  McpProtocolVersion,
  McpReadResourceResult,
  McpRequestOptions,
  McpResource,
  McpResourceClient,
  McpResourceContents,
  McpSchema,
  McpServer,
  McpSession,
  McpTool,
  McpToolResult,
  McpTransport,
} from './types.ts'

function pageLimit(limit?: number): number {
  const maxPages = limit ?? 256
  if (!Number.isSafeInteger(maxPages) || maxPages < 1) {
    throw new McpClientError('invalid-argument', 'maxPages must be a positive safe integer.')
  }
  return maxPages
}

async function listAll<T extends JsonObject>(
  channel: Channel,
  signal: AbortSignal,
  maxPages: number,
  method: 'tools/list' | 'resources/list',
  decode: (raw: JsonObject) => {
    items: readonly T[]
    nextCursor?: string
    cacheScope?: 'public' | 'private'
  },
  keyOf: (item: T) => string,
): Promise<T[]> {
  const items = new Map<string, T>()
  const cursors = new Set<string>()
  let cursor: string | undefined
  let scope: 'public' | 'private' | undefined
  for (let pageNumber = 0; pageNumber < maxPages; pageNumber++) {
    const page = await channel.request(method, cursor === undefined ? {} : { cursor }, signal, decode)
    if (pageNumber > 0 && scope !== page.cacheScope) {
      throw new McpClientError('protocol', 'Inconsistent cacheScope across MCP ' + method + ' pages.')
    }
    scope = page.cacheScope
    for (const item of page.items) {
      const key = keyOf(item)
      const previous = items.get(key)
      if (!previous) items.set(key, item)
      else if (!sameDefinition(previous, item)) {
        const subject = method === 'tools/list' ? 'tool name' : 'resource URI'
        throw new McpClientError('pagination', 'Conflicting definitions for MCP ' + subject)
      }
    }
    cursor = page.nextCursor
    if (cursor === undefined) return [...items.values()]
    if (cursors.has(cursor)) throw new McpClientError('pagination', 'MCP ' + method + ' cursor cycle.')
    cursors.add(cursor)
  }
  throw new McpClientError('pagination', 'MCP ' + method + ' exceeded maxPages.')
}

function clientSession(
  channel: Channel,
  server: McpServer,
  transport: McpTransport,
): McpSession & McpResourceClient {
  const hasTools = server.capabilities.tools !== undefined
  const hasResources = server.capabilities.resources !== undefined
  const modern = server.protocolVersion === currentVersion
  let taskOnly = new Set<string>()
  let listedUris = new Set<string>()
  channel.onResourceListChanged = () => {
    // Invalidate even an in-flight list without starting another request.
    listedUris = new Set<string>()
  }
  return {
    server,
    get closed() {
      return channel.closed
    },
    listTools(options = {}) {
      return channel.run(options, async (signal) => {
        if (!hasTools) return []
        const tools = await listAll(
          channel,
          signal,
          pageLimit(options.maxPages),
          'tools/list',
          (raw) => readToolPage(raw, modern),
          (tool) => tool.name,
        )
        if (modern) return transport.prepareTools?.(tools) ?? tools
        taskOnly = new Set(tools.filter((t) => t.execution?.taskSupport === 'required').map((t) => t.name))
        return tools
      })
    },
    callTool(name, args = {}, options = {}) {
      return channel.run(options, async (signal) => {
        if (!hasTools) throw new McpClientError('unsupported-capability', 'Server did not advertise tools.')
        if (typeof name !== 'string' || !name.length)
          throw new McpClientError('invalid-argument', 'Expected a tool name.')
        if (taskOnly.has(name))
          throw new McpClientError('unsupported-capability', 'This tool requires task execution.')
        return channel.request('tools/call', { name, arguments: copyArguments(args) }, signal, (raw) =>
          readToolResult(raw, modern),
        )
      })
    },
    listResources(options = {}) {
      return channel.run(options, async (signal) => {
        if (!hasResources) return []
        const maxPages = pageLimit(options.maxPages)
        // Replace admission at the start. A failed, partial or superseded traversal cannot grant reads.
        const admitted = new Set<string>()
        listedUris = admitted
        const resources = await listAll(
          channel,
          signal,
          maxPages,
          'resources/list',
          (raw) => readResourcePage(raw, modern),
          (resource) => resource.uri,
        )
        channel.assertOpen(signal)
        for (const resource of resources) admitted.add(resource.uri)
        return resources
      })
    },
    readResource(uri, options = {}) {
      return channel.run(options, async (signal) => {
        if (!hasResources) {
          throw new McpClientError('unsupported-capability', 'Server did not advertise resources.')
        }
        if (!listedUris.has(uri)) {
          throw new McpClientError('invalid-argument', 'Expected a URI listed by this MCP session.')
        }
        return channel.request('resources/read', { uri }, signal, (raw) => readResourceResult(raw, modern))
      })
    },
    close: () => channel.close(),
  }
}

/** Open a client with current per-request discovery or an explicitly selected legacy handshake. */
export async function connectMcpClient(
  transport: McpTransport,
  options: McpClientOptions = {},
): Promise<McpSession & McpResourceClient> {
  const channel = new Channel(transport, options.timeoutMs ?? 60_000)
  try {
    const server = await channel.run(options, async (signal) => {
      const { name, version } = options.clientInfo ?? { name: 'ih-neo', version: '0.1.0-dev.0' }
      if (typeof name !== 'string' || !name.trim() || typeof version !== 'string' || !version.trim()) {
        throw new McpClientError('invalid-argument', 'Expected MCP clientInfo name and version.')
      }
      if (options.mode === undefined || options.mode === 'modern') {
        if (options.protocolVersions !== undefined)
          throw new McpClientError('invalid-argument', 'Version lists require legacy mode.')
        channel.useModern({ name, version })
        channel.listen()
        return channel.request('server/discover', {}, signal, readDiscovery)
      }
      if (options.mode !== 'legacy') throw new McpClientError('invalid-argument', 'Unknown MCP client mode.')
      const legacy = MCP_PROTOCOL_VERSIONS.filter((v): v is McpLegacyVersion => v !== currentVersion)
      const versions = Array.from(options.protocolVersions ?? legacy)
      const preferred = versions[0]
      if (!preferred || versions.some((v) => !legacy.includes(v))) {
        throw new McpClientError(
          'invalid-argument',
          'Expected supported MCP handshake versions in preference order.',
        )
      }
      channel.listen()
      const negotiated = await channel.request(
        'initialize',
        {
          protocolVersion: preferred,
          capabilities: {},
          clientInfo: { name, version },
        },
        signal,
        (raw) => readLegacyServer(raw, versions),
      )
      channel.version = negotiated.protocolVersion
      await channel.initialized(signal)
      return negotiated
    })
    channel.assertOpen(options.signal)
    return clientSession(channel, server, transport)
  } catch (error) {
    try {
      await channel.close()
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], 'MCP initialization and transport cleanup failed.', {
        cause: error,
      })
    }
    throw error
  }
}
