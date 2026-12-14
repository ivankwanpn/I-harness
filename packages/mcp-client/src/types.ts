export type JsonValue = null | string | number | boolean | JsonObject | readonly JsonValue[]
export type JsonObject = { readonly [key: string]: JsonValue }

export const MCP_PROTOCOL_VERSIONS = Object.freeze([
  '2026-07-28',
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
] as const)
export type McpProtocolVersion = (typeof MCP_PROTOCOL_VERSIONS)[number]
export const currentVersion = MCP_PROTOCOL_VERSIONS[0]
export type McpLegacyVersion = Exclude<McpProtocolVersion, typeof currentVersion>

export type McpMessage = { readonly jsonrpc: '2.0' } & (
  | { readonly method: string; readonly id?: string | number; readonly params?: JsonObject }
  | { readonly id: string | number; readonly result: JsonObject }
  | { readonly id: string | number; readonly error: { readonly code: number; readonly message: string } }
)
export type McpFrame = McpMessage | readonly McpMessage[]

/** An already-open, exclusive connection. Deliver decoded JSON and terminal disconnects. */
export interface McpTransport {
  /** Modern HTTP cancels by aborting the response stream. Shared message transports send a notification. */
  readonly cancellation?: 'notification' | 'stream'
  /** Inspect the complete modern catalogue for transport-specific bindings before exposing tools. */
  prepareTools?(tools: readonly McpTool[]): readonly McpTool[]
  subscribe(listener: { message(frame: unknown): void; disconnect(cause?: unknown): void }): () => void
  send(
    frame: McpFrame,
    negotiatedVersion: McpProtocolVersion | undefined,
    signal: AbortSignal,
  ): void | Promise<void>
  close(): void | Promise<void>
}

export interface McpRequestOptions {
  readonly signal?: AbortSignal
  readonly timeoutMs?: number
}
export type McpClientOptions = McpRequestOptions & {
  readonly clientInfo?: { readonly name: string; readonly version: string }
} & (
    | { readonly mode?: 'modern'; readonly protocolVersions?: never }
    | { readonly mode: 'legacy'; readonly protocolVersions?: readonly McpLegacyVersion[] }
  )
export interface McpListOptions extends McpRequestOptions {
  readonly maxPages?: number
}

type Implementation = JsonObject & { readonly name: string; readonly version: string }
export type McpServer = JsonObject & {
  readonly capabilities: JsonObject & {
    readonly tools?: JsonObject & { readonly listChanged?: boolean }
    readonly resources?: JsonObject & { readonly listChanged?: boolean; readonly subscribe?: boolean }
  }
  readonly instructions?: string
} & (
    | { readonly protocolVersion: McpLegacyVersion; readonly serverInfo: Implementation }
    | {
        readonly protocolVersion: typeof currentVersion
        readonly serverInfo?: Implementation
        readonly supportedVersions: readonly string[]
        readonly cacheScope: 'public' | 'private'
        readonly ttlMs: number
      }
  )
export type McpSchema = JsonObject & { readonly type: 'object' }
export type McpTool = JsonObject & {
  readonly name: string
  readonly title?: string
  readonly description?: string
  readonly inputSchema: McpSchema
  readonly outputSchema?: JsonObject
  readonly annotations?: JsonObject
  readonly execution?: JsonObject & { readonly taskSupport?: 'forbidden' | 'optional' | 'required' }
}

export type McpContent = JsonObject &
  (
    | { readonly type: 'text'; readonly text: string }
    | { readonly type: 'image' | 'audio'; readonly mimeType: string; readonly data: string }
    | { readonly type: 'resource_link'; readonly uri: string; readonly name: string }
    | {
        readonly type: 'resource'
        readonly resource: JsonObject & { readonly uri: string } & (
            | { readonly text: string }
            | { readonly blob: string }
          )
      }
  )
export type McpCompleteResult = JsonObject & {
  readonly resultType: 'complete'
  readonly isError: boolean
  readonly content: readonly McpContent[]
  readonly structuredContent?: JsonValue
  readonly _meta?: JsonObject
}
export type McpInputRequiredResult = JsonObject & {
  readonly resultType: 'input_required'
  readonly requestState?: string
  readonly inputRequests?: JsonObject
}
export type McpToolResult = McpCompleteResult | McpInputRequiredResult

export type McpResource = JsonObject & {
  readonly uri: string
  readonly name: string
  readonly title?: string
  readonly description?: string
  readonly mimeType?: string
  readonly size?: number
  readonly annotations?: JsonObject
  readonly icons?: readonly (JsonObject & { readonly src: string })[]
  readonly _meta?: JsonObject
}
export type McpResourceContents = JsonObject & {
  readonly uri: string
  readonly mimeType?: string
  readonly _meta?: JsonObject
} & ({ readonly text: string; readonly blob?: never } | { readonly blob: string; readonly text?: never })
export type McpReadResourceResult =
  | (JsonObject & {
      readonly resultType: 'complete'
      readonly contents: readonly McpResourceContents[]
      readonly ttlMs?: number
      readonly cacheScope?: 'public' | 'private'
      readonly _meta?: JsonObject
    })
  | McpInputRequiredResult

/** A host can expose just these operations without handing over tool calls or connection ownership. */
export interface McpResourceClient {
  listResources(options?: McpListOptions): Promise<readonly McpResource[]>
  /** Send one read for an exact URI from the latest complete list on this connection. */
  readResource(uri: string, options?: McpRequestOptions): Promise<McpReadResourceResult>
}

export interface McpSession {
  readonly server: McpServer
  readonly closed: boolean
  listTools(options?: McpListOptions): Promise<readonly McpTool[]>
  callTool(name: string, args?: JsonObject, options?: McpRequestOptions): Promise<McpToolResult>
  close(): Promise<void>
}

export type McpClientErrorCode =
  | 'invalid-argument'
  | 'unsupported-version'
  | 'unsupported-capability'
  | 'protocol'
  | 'pagination'
  | 'cancelled'
  | 'timeout'
  | 'disconnected'
  | 'closed'

/** Local session failure. A dispatched call with no usable reply has an unknown outcome. */
export class McpClientError extends Error {
  readonly code: McpClientErrorCode
  readonly outcomeUnknown: boolean

  constructor(
    code: McpClientErrorCode,
    message: string,
    options?: ErrorOptions & { outcomeUnknown?: boolean },
  ) {
    super(message, options)
    this.name = 'McpClientError'
    this.code = code
    this.outcomeUnknown = options?.outcomeUnknown ?? false
  }
}

/** Redacted HTTP failure. No endpoint, raw status text, response body or upstream cause. */
export class McpHttpError extends McpClientError {
  readonly status?: number

  constructor(code: McpClientErrorCode, message: string, status?: number, outcomeUnknown = false) {
    super(code, message, { outcomeUnknown })
    this.name = 'McpHttpError'
    this.status = status
  }
}

/** A JSON-RPC error response from the peer. Preserve its code and optional error data. */
export class McpRequestError extends Error {
  readonly method: string
  readonly requestId: string
  readonly code: number
  readonly data?: JsonValue

  constructor(method: string, requestId: string, code: number, message: string, data?: JsonValue) {
    super(message)
    this.name = 'McpRequestError'
    this.method = method
    this.requestId = requestId
    this.code = code
    this.data = data
  }
}
