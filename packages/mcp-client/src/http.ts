import { readHttpBody, type HttpLimits } from './http-body.ts'
import { HttpHeaders } from './http-headers.ts'
import { object } from './messages.ts'
import {
  currentVersion,
  McpHttpError,
  type JsonObject,
  type McpFrame,
  type McpProtocolVersion,
  type McpTransport,
} from './types.ts'

export interface McpStreamableHttpOptions {
  readonly endpoint: string
  /** The host restricts network access and must honor redirect, credentials and signal. */
  readonly fetch: (endpoint: string, init: RequestInit) => Promise<Response>
  /** Complete Authorization field for just this POST or DELETE. */
  readonly getAuthorization?: (signal: AbortSignal) => string | undefined | Promise<string | undefined>
  readonly maxResponseBytes?: number
  readonly maxEventBytes?: number
  readonly maxEvents?: number
}

function endpointUrl(endpoint: string): string {
  if (
    typeof endpoint !== 'string' ||
    !/^https:\/\/[^/?#@]+(?:[/?][^#]*)?$/i.test(endpoint) ||
    /[\s\\\x00-\x1f\x7f]/.test(endpoint) ||
    !URL.canParse(endpoint)
  ) {
    throw new McpHttpError('invalid-argument', 'Expected one HTTPS endpoint without credentials or fragment.')
  }
  const url = new URL(endpoint)
  // Do not silently normalize a different path (including encoded dot segments).
  const suffix = endpoint.slice(8).replace(/^[^/?]+/, '')
  const path = suffix.startsWith('/') ? suffix : '/' + suffix
  if (url.username || url.password || url.pathname + url.search !== path) {
    throw new McpHttpError('invalid-argument', 'Expected an unambiguous HTTPS endpoint.')
  }
  return url.href
}

function legacyVersion(version: unknown): version is '2025-03-26' | '2025-06-18' | '2025-11-25' {
  return version === '2025-03-26' || version === '2025-06-18' || version === '2025-11-25'
}

// A short substring such as "1" is ambiguous outside an explicit credential field.
function echoes(text: string, secret: string | null | undefined, label: RegExp): boolean {
  if (!secret || !text.includes(secret)) return false
  if (secret.length >= 8) return true
  for (const match of text.matchAll(label)) {
    if (match[1] === secret) return true
  }
  return false
}

// Compare decoded strings, including object keys, before handing a frame to the host.
function checkCredentialEcho(message: unknown, bearer: string | undefined, sid: string | null): void {
  if (!bearer && !sid) return
  const bearerLabel = /\bBearer +([a-z0-9._~+/-]+=*)/gi
  const sessionLabel = /\bMcp-Session-Id:[ \t]*([!-~]+)/gi
  const pending: unknown[] = []
  function visit(value: unknown, key?: string, exact = true): void {
    if (typeof value !== 'string') {
      if (value && typeof value === 'object') pending.push(value)
      return
    }
    if (
      (exact && value === bearer) ||
      echoes(value, bearer, bearerLabel) ||
      echoes(value, sid, sessionLabel) ||
      (value === sid && key?.toLowerCase() === 'mcp-session-id')
    ) {
      throw new McpHttpError('protocol', 'MCP HTTP response echoed a credential.')
    }
  }
  function fields(item: JsonObject, envelope: boolean): void {
    for (const key of Object.keys(item)) {
      // Short tokens can coincide with a schema key or the locally assigned JSON-RPC ID.
      visit(key, undefined, false)
      const framing = envelope && (key === 'jsonrpc' || key === 'id' || key === 'method')
      visit(item[key], key, !framing)
    }
  }
  for (const frame of Array.isArray(message) ? message : [message]) {
    if (object(frame)) fields(frame, true)
  }
  // Walk iteratively so nesting is bounded by the response budget, not the JS call stack.
  while (pending.length) {
    const item = pending.pop()
    if (Array.isArray(item)) {
      for (const child of item) visit(child)
    } else if (object(item)) fields(item, false)
  }
}

function discard(response: Response): void {
  if (response.body && !response.body.locked) void response.body.cancel().catch(() => {})
}

function checkDestination(response: Response, expected: string): void {
  if (
    response.redirected ||
    response.type === 'opaqueredirect' ||
    (response.status >= 300 && response.status < 400) ||
    (response.url && response.url !== expected)
  ) {
    throw new McpHttpError('disconnected', 'MCP HTTP redirect or unexpected response URL.')
  }
}

// The host may be waiting on credentials. Cancellation must release the write queue even then.
async function bounded<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  const stopped = Promise.withResolvers<never>()
  const cancel = () => stopped.reject(new McpHttpError('cancelled', 'MCP HTTP operation stopped.'))
  signal.addEventListener('abort', cancel, { once: true })
  if (signal.aborted) cancel()
  try {
    return await Promise.race([task, stopped.promise])
  } finally {
    signal.removeEventListener('abort', cancel)
  }
}

// A POST stream can only settle its own request. Legacy peer requests use a separate ID space.
function decodeReply(
  raw: unknown,
  id: string | number,
  version: McpProtocolVersion | undefined,
  sse: boolean,
  ok: boolean,
) {
  const invalid = () => new McpHttpError('protocol', 'Invalid or mismatched MCP HTTP response.')
  const batch = Array.isArray(raw)
  if (batch && (version !== '2025-03-26' || !raw.length)) throw invalid()
  let final = false
  let result: JsonObject | undefined
  const messages: JsonObject[] = []
  for (const item of batch ? raw : [raw]) {
    if (!object(item) || item.jsonrpc !== '2.0' || final) throw invalid()
    if ('method' in item) {
      if (
        !sse ||
        typeof item.method !== 'string' ||
        'result' in item ||
        'error' in item ||
        (version === currentVersion && 'id' in item)
      )
        throw invalid()
      messages.push(item)
      continue
    }
    if (item.id !== id) throw invalid()
    if (ok && object(item.result) && !('error' in item)) {
      result = item.result
      messages.push(item)
    } else if (
      !('result' in item) &&
      object(item.error) &&
      typeof item.error.code === 'number' &&
      Number.isSafeInteger(item.error.code) &&
      typeof item.error.message === 'string'
    ) {
      // Peers can echo Authorization or session IDs in both error.message and error.data.
      messages.push({ jsonrpc: '2.0', id, error: { code: item.error.code, message: 'MCP HTTP peer error.' } })
    } else throw invalid()
    final = true
  }
  return { message: batch ? messages : messages[0], result, final }
}

/** One operator-selected endpoint, one connection, no ambient fetch, retries or discovery of other URLs. */
export function createMcpStreamableHttpTransport(options: McpStreamableHttpOptions): McpTransport {
  const { endpoint, fetch, getAuthorization } = options
  const expected = endpointUrl(endpoint)
  if (
    typeof fetch !== 'function' ||
    (getAuthorization !== undefined && typeof getAuthorization !== 'function')
  ) {
    throw new McpHttpError(
      'invalid-argument',
      'Expected a host fetch and an optional authorization callback.',
    )
  }
  const limits: HttpLimits = {
    maxResponseBytes: options.maxResponseBytes ?? 8 * 1024 * 1024,
    maxEventBytes: options.maxEventBytes ?? 4 * 1024 * 1024,
    maxEvents: options.maxEvents ?? 256,
  }
  if (Object.values(limits).some((n) => !Number.isSafeInteger(n) || n < 1)) {
    throw new McpHttpError('invalid-argument', 'MCP HTTP limits must be positive safe integers.')
  }

  const lifetime = new AbortController()
  const metadata = new HttpHeaders()
  const posted = new Set<string | number>()
  let listener: Parameters<McpTransport['subscribe']>[0] | undefined
  let subscribed = false
  let started = false
  let negotiated: McpProtocolVersion | undefined
  let offeredSession: string | undefined
  let session: string | undefined
  let closing: Promise<void> | undefined
  let writes = Promise.resolve()

  function boundHeaders(version: McpProtocolVersion | undefined): Headers {
    const headers = new Headers()
    if (session) headers.set('Mcp-Session-Id', session)
    if (version && version !== '2025-03-26') headers.set('MCP-Protocol-Version', version)
    return headers
  }

  async function request(
    headers: Headers,
    signal: AbortSignal,
    body?: string,
    dispatch?: () => void,
  ): Promise<Response> {
    // Serialize credential lookup and dispatch only. Responses can complete in any order.
    const previous = writes
    const ready = Promise.withResolvers<void>()
    writes = ready.promise
    try {
      await previous
      signal.throwIfAborted()
      if (getAuthorization) {
        let value: string | undefined
        try {
          value = await bounded(Promise.resolve(getAuthorization(signal)), signal)
        } catch {
          throw new McpHttpError('invalid-argument', 'MCP HTTP authorization unavailable.')
        }
        if (value !== undefined) {
          if (
            typeof value !== 'string' ||
            !/^[\x21-\x7e][\x20-\x7e]*$/.test(value) ||
            value !== value.trim()
          ) {
            throw new McpHttpError('invalid-argument', 'Invalid MCP HTTP authorization.')
          }
          headers.set('Authorization', value)
        }
      }
      signal.throwIfAborted()
      dispatch?.()
      const result = (async () => {
        try {
          const response = await fetch(endpoint, {
            method: body === undefined ? 'DELETE' : 'POST',
            headers,
            ...(body !== undefined && { body }),
            redirect: 'error',
            credentials: 'omit',
            referrerPolicy: 'no-referrer',
            cache: 'no-store',
            signal,
          })
          if (signal.aborted) discard(response)
          return response
        } catch {
          throw new McpHttpError('protocol', 'MCP HTTP fetch failed.')
        }
      })()
      return bounded(result, signal)
    } finally {
      ready.resolve()
    }
  }

  function postHeaders(frame: McpFrame, version: McpProtocolVersion | undefined): Headers {
    if (!started) {
      if ('method' in frame && frame.method === 'initialize' && version === undefined) {
        if (!legacyVersion(frame.params?.protocolVersion)) {
          throw new McpHttpError('unsupported-version', 'Streamable HTTP requires MCP 2025-03-26 or newer.')
        }
      } else if ('method' in frame && frame.method === 'server/discover' && version === currentVersion) {
        negotiated = version
      } else {
        throw new McpHttpError('protocol', 'Expected MCP HTTP discovery or initialization.')
      }
      started = true
    } else if (
      version !== negotiated ||
      ('method' in frame && (frame.method === 'initialize' || frame.method === 'server/discover'))
    ) {
      throw new McpHttpError('unsupported-version', 'MCP HTTP connection version changed.')
    }
    // Only commit a session after the client accepted the full initialize result and its version.
    if ('method' in frame && frame.method === 'notifications/initialized' && offeredSession) {
      session = offeredSession
      offeredSession = undefined
    }
    const headers = boundHeaders(version)
    headers.set('Content-Type', 'application/json')
    headers.set('Accept', 'application/json, text/event-stream')
    if (version === currentVersion) {
      if (
        !('method' in frame) ||
        !object(frame.params?._meta) ||
        frame.params._meta['io.modelcontextprotocol/protocolVersion'] !== version
      ) {
        throw new McpHttpError('protocol', 'Invalid MCP HTTP request metadata.')
      }
      metadata.apply(headers, frame.method, frame.params)
    }
    return headers
  }

  async function terminate(): Promise<void> {
    if (!session) return
    const headers = boundHeaders(negotiated)
    session = undefined
    const signal = AbortSignal.timeout(2000)
    try {
      const response = await request(headers, signal)
      discard(response)
      checkDestination(response, expected)
      if (!response.ok && response.status !== 405 && response.status !== 404) {
        throw new McpHttpError('protocol', 'MCP HTTP cleanup refused.')
      }
    } catch {
      throw new McpHttpError(signal.aborted ? 'timeout' : 'disconnected', 'MCP HTTP cleanup unconfirmed.')
    }
  }

  return {
    cancellation: 'stream',
    prepareTools: (tools) => metadata.prepare(tools),
    subscribe(next) {
      if (subscribed || lifetime.signal.aborted) {
        throw new McpHttpError('closed', 'MCP HTTP transport already used.')
      }
      subscribed = true
      listener = next
      return () => {
        listener = undefined
      }
    },
    async send(frame, version, caller) {
      if (!listener || lifetime.signal.aborted) throw new McpHttpError('closed', 'MCP HTTP transport closed.')
      const method = 'method' in frame ? frame.method : undefined
      const id = 'method' in frame ? frame.id : undefined
      if ('method' in frame && method === 'notifications/cancelled') {
        const target = frame.params?.requestId
        if (
          version === currentVersion ||
          !(typeof target === 'string' || typeof target === 'number') ||
          !posted.has(target)
        )
          return
      }
      const sources = [caller, lifetime.signal]
      if (id === undefined) sources.push(AbortSignal.timeout(10_000))
      const signal = AbortSignal.any(sources)
      let dispatched = false
      let bearer: string | undefined
      let response: Response | undefined
      try {
        const headers = postHeaders(frame, version)
        const sentSession = headers.get('Mcp-Session-Id')
        response = await request(headers, signal, JSON.stringify(frame), () => {
          bearer = /^Bearer +(\S+)$/i.exec(headers.get('Authorization') ?? '')?.[1]
          dispatched = true
          if (id !== undefined) posted.add(id)
        })
        if (signal.aborted) return
        checkDestination(response, expected)
        if (response.status === 404 && sentSession) {
          throw new McpHttpError('disconnected', 'MCP HTTP session expired.')
        }
        if (response.status === 401 || response.status === 403) {
          throw new McpHttpError('protocol', 'MCP HTTP authorization refused.')
        }
        const sid = response.headers.get('Mcp-Session-Id')
        const revision = response.headers.get('MCP-Protocol-Version')
        const initializing = method === 'initialize'
        if (!initializing && revision !== null && revision !== version) {
          throw new McpHttpError('disconnected', 'MCP HTTP protocol version changed.')
        }
        if (
          version !== currentVersion &&
          sid !== null &&
          (!/^[\x21-\x7e]+$/.test(sid) || (!initializing && sid !== session))
        ) {
          throw new McpHttpError('disconnected', 'Unexpected MCP HTTP session identifier.')
        }
        if (id === undefined) {
          if (response.status !== 202)
            throw new McpHttpError('protocol', 'Expected MCP HTTP acknowledgement.')
          return
        }
        const mime = response.headers.get('Content-Type')?.split(';', 1)[0]?.trim().toLowerCase()
        const sse = mime === 'text/event-stream' && response.ok
        if ((!sse && mime !== 'application/json') || response.status === 202 || !response.body) {
          throw new McpHttpError('protocol', 'Missing or unsupported MCP HTTP response.')
        }
        const ok = response.ok
        await readHttpBody(response.body, sse, limits, signal, (raw) => {
          const reply = decodeReply(raw, id, version, sse, ok)
          checkCredentialEcho(reply.message, bearer, sentSession ?? sid)
          if (initializing && reply.result) {
            const selected = reply.result.protocolVersion
            if (!legacyVersion(selected) || (revision !== null && revision !== selected)) {
              throw new McpHttpError('unsupported-version', 'Unsupported MCP HTTP handshake version.')
            }
            negotiated = selected
            offeredSession = sid ?? undefined
          }
          listener?.message(reply.message)
          return reply.final
        })
      } catch (cause) {
        if (signal.aborted && (caller.aborted || lifetime.signal.aborted)) return
        let error =
          cause instanceof McpHttpError
            ? cause
            : new McpHttpError('protocol', 'MCP HTTP request or response failed.')
        // A correlated stateless RPC error (e.g. -32601) was already delivered above.
        // A bare HTTP 404 means the selected endpoint is gone, even without a session ID.
        if (response?.status === 404 && error.code === 'protocol') {
          error = new McpHttpError('disconnected', 'MCP HTTP endpoint unavailable.')
        }
        if (error.code === 'disconnected') {
          session = undefined
          lifetime.abort()
        }
        throw new McpHttpError(
          error.code,
          error.message,
          response?.status,
          dispatched && method === 'tools/call',
        )
      } finally {
        if (id !== undefined) posted.delete(id)
        if (response) discard(response)
      }
    },
    close() {
      if (!closing) {
        offeredSession = undefined
        closing = Promise.resolve().then(terminate)
        lifetime.abort()
        // Session-owned close detaches first. Direct transport close must also stop local waiters.
        listener?.disconnect()
        listener = undefined
      }
      return closing
    },
  }
}
