import { McpHttpError } from './types.ts'

export type HttpLimits = {
  maxResponseBytes: number
  maxEventBytes: number
  maxEvents: number
}

const oversized = () => new McpHttpError('protocol', 'MCP HTTP response exceeded a configured limit.')
const incomplete = () => new McpHttpError('protocol', 'Missing final MCP HTTP response.')

// Scan bytes once. Newlines cannot split UTF-8 codepoints, even when the chunks do.
// Count every field (including comments) and cap a line before it is terminated.
function sseParser(limits: HttpLimits, receive: (message: unknown) => boolean) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let line = new Uint8Array(Math.min(limits.maxEventBytes, 4096))
  let length = 0
  let first = true
  let skipLf = false
  let eventBytes = 0
  let events = 0
  let event = ''
  let data: string[] = []

  function endLine(): boolean {
    let text = decoder.decode(line.subarray(0, length))
    length = 0
    if (first) text = text.replace(/^\uFEFF/, '')
    first = false
    if (!text) {
      if (eventBytes && ++events > limits.maxEvents) throw oversized()
      const payload = event === '' || event === 'message' ? data.join('\n') : ''
      eventBytes = 0
      event = ''
      data = []
      return !!payload.trim() && receive(JSON.parse(payload))
    }
    const colon = text.indexOf(':')
    const field = colon < 0 ? text : text.slice(0, colon)
    const value = colon < 0 ? '' : text.slice(colon + 1).replace(/^ /, '')
    if (field === 'data') data.push(value)
    if (field === 'event') event = value
    return false
  }

  return (chunk: Uint8Array): boolean => {
    for (const byte of chunk) {
      if (skipLf) {
        skipLf = false
        if (byte === 10) continue
      }
      if (byte === 13 || byte === 10) {
        skipLf = byte === 13
        if (endLine()) return true
        continue
      }
      if (++eventBytes > limits.maxEventBytes) throw oversized()
      if (length === line.length) {
        const next = new Uint8Array(Math.min(length * 2, limits.maxEventBytes))
        next.set(line)
        line = next
      }
      line[length++] = byte
    }
    return false
  }
}

/** Consume one bounded response, stopping an open SSE stream as soon as the matching reply arrives. */
export async function readHttpBody(
  body: ReadableStream<Uint8Array>,
  sse: boolean,
  limits: HttpLimits,
  signal: AbortSignal,
  receive: (message: unknown) => boolean,
): Promise<void> {
  const decoder = new TextDecoder('utf-8', { fatal: true })
  const feed = sse ? sseParser(limits, receive) : undefined
  const reader = body.getReader()
  const cancel = () => void reader.cancel().catch(() => {})
  let bytes = 0
  let json = ''
  signal.addEventListener('abort', cancel, { once: true })
  try {
    while (!signal.aborted) {
      const { value, done } = await reader.read().catch(() => {
        throw new McpHttpError('protocol', 'MCP HTTP response stream failed.')
      })
      if (signal.aborted) return
      if (done) {
        // SSE requires a blank line. An unterminated final event must never complete a call.
        if (sse || !receive(JSON.parse(json + decoder.decode()))) throw incomplete()
        return
      }
      bytes += value.byteLength
      if (bytes > limits.maxResponseBytes) throw oversized()
      if (feed) {
        if (feed(value)) return
      } else {
        json += decoder.decode(value, { stream: true })
      }
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    cancel()
    reader.releaseLock()
  }
}
