/// <reference lib="es2024.promise" />
import { object } from './messages.ts'
import {
  currentVersion,
  McpClientError,
  McpHttpError,
  McpRequestError,
  type JsonObject,
  type McpFrame,
  type McpMessage,
  type McpProtocolVersion,
  type McpRequestOptions,
  type McpTransport,
} from './types.ts'

type Pending = {
  method: string
  resolve(result: JsonObject): void
  reject(error: Error): void
}

const validTimeout = (ms: number) => Number.isInteger(ms) && ms >= 1 && ms <= 2_147_483_647

function interruption(signal: AbortSignal): McpClientError {
  if (signal.reason instanceof McpClientError) return signal.reason
  const timedOut = signal.reason?.name === 'TimeoutError'
  return new McpClientError(
    timedOut ? 'timeout' : 'cancelled',
    timedOut ? 'MCP operation timed out.' : 'MCP operation was cancelled.',
    { cause: signal.reason },
  )
}

function checkSignal(signal: AbortSignal): void {
  if (signal.aborted) throw interruption(signal)
}

export class Channel {
  version?: McpProtocolVersion
  onResourceListChanged?: () => void
  private requestMeta?: JsonObject
  private readonly transport: McpTransport
  private readonly defaultTimeoutMs: number
  private readonly lifetime = new AbortController()
  private readonly pending = new Map<string, Pending>()
  private sequence = 0n
  private detach?: () => void
  private closing?: Promise<void>

  constructor(transport: McpTransport, defaultTimeoutMs: number) {
    this.transport = transport
    // run() rejects an invalid caller option. Failed setup still gets a bounded cleanup.
    this.defaultTimeoutMs = validTimeout(defaultTimeoutMs) ? defaultTimeoutMs : 60_000
  }

  get closed(): boolean {
    return this.lifetime.signal.aborted
  }

  assertOpen(signal?: AbortSignal): void {
    checkSignal(this.lifetime.signal)
    if (signal) checkSignal(signal)
  }

  useModern(clientInfo: { name: string; version: string }): void {
    this.version = currentVersion
    this.requestMeta = Object.freeze({
      'io.modelcontextprotocol/protocolVersion': currentVersion,
      'io.modelcontextprotocol/clientInfo': Object.freeze({ ...clientInfo }),
      'io.modelcontextprotocol/clientCapabilities': Object.freeze({}),
    })
  }

  listen(): void {
    try {
      this.detach = this.transport.subscribe({
        message: (frame) => this.receive(frame),
        disconnect: (cause) =>
          this.stop(new McpClientError('disconnected', 'MCP transport disconnected.', { cause })),
      })
    } catch (cause) {
      throw new McpClientError('disconnected', 'Cannot subscribe to MCP transport.', { cause })
    }
  }

  async run<T>(options: McpRequestOptions, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs
    if (!validTimeout(timeoutMs)) {
      throw new McpClientError('invalid-argument', 'timeoutMs must be a positive 32-bit integer.')
    }
    const deadline = new AbortController()
    const sources = [this.lifetime.signal, deadline.signal]
    if (options.signal) sources.push(options.signal)
    const signal = AbortSignal.any(sources)
    checkSignal(signal)
    const timer = setTimeout(
      () => deadline.abort(new McpClientError('timeout', 'MCP operation timed out.')),
      timeoutMs,
    )
    try {
      return await action(signal)
    } finally {
      clearTimeout(timer)
    }
  }

  async request<T>(
    method: string,
    params: JsonObject,
    signal: AbortSignal,
    decode: (raw: JsonObject) => T,
  ): Promise<T> {
    checkSignal(signal)
    const id = String(++this.sequence)
    const waiting = Promise.withResolvers<JsonObject>()
    this.pending.set(id, { method, resolve: waiting.resolve, reject: waiting.reject })
    const interrupt = () => {
      if (!this.pending.delete(id)) return
      waiting.reject(interruption(signal))
      const cancelByStream = this.version === currentVersion && this.transport.cancellation === 'stream'
      if (method !== 'initialize' && !this.closed && !cancelByStream) {
        this.post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id } })
      }
    }
    signal.addEventListener('abort', interrupt, { once: true })
    try {
      const fields = this.requestMeta ? { ...params, _meta: this.requestMeta } : params
      this.post({ jsonrpc: '2.0', id, method, params: fields }, signal)
      return decode(await waiting.promise)
    } catch (cause) {
      if (cause instanceof McpHttpError && cause.code === 'disconnected') {
        throw new McpHttpError(cause.code, cause.message, cause.status, method === 'tools/call')
      }
      if (method === 'tools/call' && cause instanceof McpClientError && !(cause instanceof McpHttpError)) {
        throw new McpClientError(cause.code, cause.message, { cause, outcomeUnknown: true })
      }
      throw cause
    } finally {
      signal.removeEventListener('abort', interrupt)
      this.pending.delete(id)
    }
  }

  async initialized(signal: AbortSignal): Promise<void> {
    checkSignal(signal)
    const stopped = Promise.withResolvers<never>()
    const interrupt = () => stopped.reject(interruption(signal))
    signal.addEventListener('abort', interrupt, { once: true })
    try {
      await Promise.race([
        stopped.promise,
        this.write({ jsonrpc: '2.0', method: 'notifications/initialized' }, signal),
      ])
      checkSignal(signal)
    } finally {
      signal.removeEventListener('abort', interrupt)
    }
  }

  close(reason = new McpClientError('closed', 'MCP session is closed.')): Promise<void> {
    if (!this.closing) {
      // Defer disposal until subscribe has returned its disposer, even on a synchronous disconnect.
      this.closing = Promise.resolve().then(() => this.dispose())
      this.lifetime.abort(reason)
    }
    return this.closing
  }

  private async dispose(): Promise<void> {
    const deadline = Promise.withResolvers<never>()
    const timer = setTimeout(
      () => deadline.reject(new McpClientError('timeout', 'MCP transport close timed out.')),
      this.defaultTimeoutMs,
    )
    try {
      try {
        this.detach?.()
      } finally {
        this.detach = undefined
        await Promise.race([deadline.promise, this.transport.close()])
      }
    } finally {
      clearTimeout(timer)
    }
  }

  private stop(reason: McpClientError): void {
    void this.close(reason).catch(() => {
      /* close() retains the transport cleanup failure. */
    })
  }

  private async write(frame: McpFrame, signal: AbortSignal): Promise<void> {
    try {
      await this.transport.send(frame, this.version, signal)
    } catch (cause) {
      // Terminal loss belongs to the connection, even if abort won the race for this request.
      if (cause instanceof McpHttpError && cause.code === 'disconnected') {
        this.stop(new McpHttpError(cause.code, cause.message, cause.status))
        throw cause
      }
      if (signal.aborted) throw interruption(signal)
      if (cause instanceof McpHttpError) {
        // A failed POST has its own response stream.
        if ('method' in frame && typeof frame.id === 'string') {
          const pending = this.pending.get(frame.id)
          this.pending.delete(frame.id)
          pending?.reject(cause)
        }
        throw cause
      }
      const error = new McpClientError('disconnected', 'MCP transport send failed.', { cause })
      this.stop(error)
      throw error
    }
  }

  private post(frame: McpFrame, signal = this.lifetime.signal): void {
    void this.write(frame, signal).catch(() => {
      /* request abort or session closure settles local waiters. */
    })
  }

  private receive(frame: unknown): void {
    if (this.closed) return
    try {
      if (Array.isArray(frame)) {
        if (this.version !== '2025-03-26' || !frame.length)
          throw new McpClientError('protocol', 'Unexpected MCP batch.')
        const replies: McpMessage[] = []
        for (const message of frame) {
          const reply = this.handle(message)
          if (reply) replies.push(reply)
        }
        if (replies.length) this.post(replies)
      } else {
        const reply = this.handle(frame)
        if (reply) this.post(reply)
      }
    } catch (cause) {
      this.stop(
        cause instanceof McpClientError
          ? cause
          : new McpClientError('protocol', 'Invalid MCP frame.', { cause }),
      )
    }
  }

  private handle(message: unknown): McpMessage | undefined {
    if (!object(message) || message.jsonrpc !== '2.0')
      throw new McpClientError('protocol', 'Invalid MCP envelope.')
    const { id, method } = message
    if (method !== undefined) {
      if (typeof method !== 'string' || 'result' in message || 'error' in message) {
        throw new McpClientError('protocol', 'Invalid MCP method envelope.')
      }
      if (id === undefined) {
        if (method === 'notifications/resources/list_changed') this.onResourceListChanged?.()
        return // Notifications never receive replies.
      }
      if (this.version === currentVersion) {
        throw new McpClientError('protocol', 'Unexpected server request on a modern MCP connection.')
      }
      if (typeof id !== 'string' && !(typeof id === 'number' && Number.isSafeInteger(id))) {
        throw new McpClientError('protocol', 'Invalid server request ID.')
      }
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }
    }

    if (typeof id !== 'string' && !(typeof id === 'number' && Number.isSafeInteger(id))) {
      throw new McpClientError('protocol', 'MCP response has no correlatable ID.')
    }
    // Peer requests have their own ID space. Late and unknown response IDs settle nothing.
    if (typeof id !== 'string') return
    const pending = this.pending.get(id)
    if (!pending) return
    this.pending.delete(id)
    const { result, error } = message
    if (error === undefined && object(result)) pending.resolve(result)
    else if (
      result === undefined &&
      object(error) &&
      typeof error.code === 'number' &&
      Number.isInteger(error.code) &&
      typeof error.message === 'string'
    ) {
      pending.reject(new McpRequestError(pending.method, id, error.code, error.message, error.data))
    } else {
      pending.reject(new McpClientError('protocol', 'Expected one MCP result object or JSON-RPC error.'))
    }
  }
}
