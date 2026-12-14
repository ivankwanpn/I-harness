import { addAbortListener } from 'node:events'
import { record, VideoError } from './contract.ts'

type CompletedResponse = Record<string, unknown> & { status: 'completed'; output: unknown[] }
type DecodeCode = 'INVALID_RESPONSE' | 'INCOMPLETE_RESPONSE' | 'LIMIT_EXCEEDED' | 'CANCELLED'

// An arbitrary upstream string (even a short identifier) can contain private data.
const providerCodes = new Set([
  'server_error',
  'rate_limit_exceeded',
  'invalid_prompt',
  'data_residency_mismatch',
  'bio_policy',
  'misalignment_policy_violation',
  'vector_store_timeout',
  'invalid_image',
  'invalid_image_format',
  'invalid_base64_image',
  'invalid_image_url',
  'image_too_large',
  'image_too_small',
  'image_parse_error',
  'image_content_policy_violation',
  'invalid_image_mode',
  'image_file_too_large',
  'unsupported_image_media_type',
  'empty_image_file',
  'failed_to_download_image',
  'image_file_not_found',
  'audio_too_large',
  'context_length_exceeded',
  'context_window_exceeded',
  'invalid_request_error',
  'invalid_api_key',
  'insufficient_quota',
  'model_not_found',
  'unsupported_parameter',
  'unsupported_value',
  'invalid_value',
  'invalid_type',
  'max_output_tokens',
  'max_messages',
  'content_filter',
  'steered',
  'reasoning_deadline_exceeded',
])

function usageField(source: unknown, key: string): unknown {
  if (record(source)) return Object.getOwnPropertyDescriptor(source, key)?.value
}

// Keep evidence of rejected fields separate from the allowlisted counters.
function reportedUsage(value: unknown) {
  let invalid = false
  function tokenCounts<K extends string>(source: unknown, ...keys: K[]) {
    if (source === undefined) return
    if (!record(source)) {
      invalid = true
      return
    }
    const counts: Partial<Record<K, number>> = {}
    for (const key of keys) {
      const count = usageField(source, key)
      if (count === undefined) continue
      if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) counts[key] = count
      else invalid = true
    }
    if (Object.keys(counts).length) return counts
  }

  // Only a top-level null usage means no report. Null counters or details are invalid.
  const totals = tokenCounts(value ?? undefined, 'input_tokens', 'output_tokens', 'total_tokens')
  const input = usageField(value, 'input_tokens_details')
  const cache = tokenCounts(input, 'cached_tokens', 'cache_write_tokens')
  const writes = tokenCounts(
    usageField(input, 'cache_write_tokens_details'),
    'ttl_30m_tokens',
    'ttl_12h_tokens',
  )
  const output = tokenCounts(usageField(value, 'output_tokens_details'), 'reasoning_tokens')
  const usage = {
    ...totals,
    ...((cache || writes) && {
      input_tokens_details: { ...cache, ...(writes && { cache_write_tokens_details: writes }) },
    }),
    ...(output && { output_tokens_details: output }),
  }
  return { usage: invalid || Object.keys(usage).length ? usage : undefined, invalid }
}

export class VideoResponseError extends VideoError {
  readonly httpStatus: number
  readonly usageSeen: boolean
  readonly providerCode?: string
  readonly usage?: ReturnType<typeof reportedUsage>['usage']
  declare readonly invalidUsage?: true

  constructor(
    code: DecodeCode,
    httpStatus: number,
    usageSeen: boolean,
    providerCode?: unknown,
    usage?: unknown,
  ) {
    super(code)
    this.name = 'VideoResponseError'
    this.httpStatus = httpStatus
    this.usageSeen = usageSeen || usage != null
    const report = reportedUsage(usage)
    this.usage = report.usage
    if (report.invalid) Object.defineProperty(this, 'invalidUsage', { value: true, enumerable: true })
    if (typeof providerCode === 'string' && providerCodes.has(providerCode)) this.providerCode = providerCode
  }
}

const maxBytes = 8 * 1024 * 1024
type Fail = (code: DecodeCode, providerCode?: unknown, usage?: unknown) => never

// A line break cannot split a UTF-8 code point. Decode only whole lines (or the
// whole JSON document) and bound the bytes even before a delimiter arrives.
async function* messages(response: Response, signal: AbortSignal | undefined, fail: Fail) {
  const sse =
    response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() === 'text/event-stream'
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  let buffer = new Uint8Array(4096)
  let length = 0
  let eventBytes = 0
  let first = true

  function append(bytes: Uint8Array) {
    eventBytes += bytes.length
    if (eventBytes > maxBytes) fail('LIMIT_EXCEEDED')
    const end = length + bytes.length
    if (end > buffer.length) {
      const next = new Uint8Array(Math.min(maxBytes, Math.max(end, buffer.length * 2)))
      next.set(buffer.subarray(0, length))
      buffer = next
    }
    buffer.set(bytes, length)
    length = end
  }

  function takeLine() {
    const line = decoder.decode(buffer.subarray(0, length))
    length = 0
    if (!first) return line
    first = false
    return line.replace(/^\uFEFF/, '')
  }

  if (!response.body || response.bodyUsed) fail('INVALID_RESPONSE')
  const reader = response.body.getReader()
  const cancel = () => void reader.cancel().catch(() => {})
  const listener = signal && addAbortListener(signal, cancel)
  let skipLF = false
  let event = ''
  let data: string[] = []
  try {
    while (!signal?.aborted) {
      const { value, done } = await reader.read().catch(() => fail('INVALID_RESPONSE'))
      if (signal?.aborted) break
      if (done) {
        // SSE dispatches only at a blank line, never at EOF.
        if (!sse && length) yield { data: takeLine() }
        return
      }
      if (!(value instanceof Uint8Array)) fail('INVALID_RESPONSE')
      if (!sse) {
        append(value)
        continue
      }
      let start = 0
      for (let i = 0; i < value.length; i++) {
        const byte = value[i]
        if (skipLF) {
          skipLF = false
          if (byte === 10) {
            start = i + 1
            continue
          }
        }
        if (byte !== 10 && byte !== 13) continue
        skipLF = byte === 13
        append(value.subarray(start, i))
        start = i + 1
        const line = takeLine()
        if (!line) {
          if (data.length) yield { event, data: data.join('\n') }
          eventBytes = 0
          event = ''
          data = []
        } else {
          const colon = line.indexOf(':')
          const field = colon < 0 ? line : line.slice(0, colon)
          const content = colon < 0 ? '' : line.slice(colon + 1).replace(/^ /, '')
          if (field === 'event') event = content
          if (field === 'data') data.push(content)
        }
      }
      if (start < value.length) append(value.subarray(start))
    }
  } finally {
    listener?.[Symbol.dispose]()
    cancel()
    reader.releaseLock()
  }
}

/** Consume one fetch body and return only the completed, unmodified Responses API object. */
export async function decodeVideoResponse(
  response: Response,
  signal?: AbortSignal,
): Promise<CompletedResponse> {
  let usageSeen = false
  const fail: Fail = (code, providerCode, usage) => {
    throw new VideoResponseError(code, response.status, usageSeen, providerCode, usage)
  }
  try {
    const incompleteCode = response.ok ? 'INCOMPLETE_RESPONSE' : 'INVALID_RESPONSE'
    for await (const { data, event } of messages(response, signal, fail)) {
      if (signal?.aborted) fail('CANCELLED')
      if (event !== undefined && data.trim() === '[DONE]') fail(incompleteCode)
      const value: unknown = JSON.parse(data)
      if (!record(value)) fail('INVALID_RESPONSE')
      const type = value.type ?? event
      const failed = type === 'error' || type === 'response.failed'
      const incomplete = type === 'response.incomplete' || type === 'response.cancelled'
      const nested = record(value.response) ? value.response : undefined
      const result = event === undefined && !failed && !incomplete ? value : nested
      usageSeen ||= record(value.usage) || record(result?.usage)

      if (event && event !== 'message' && type !== event) fail('INVALID_RESPONSE')
      // Only the terminal report can supply counters. Never accumulate progress or replayed events.
      const usage = result?.usage ?? value.usage
      const error = result?.error ?? value.error
      if (failed || result?.status === 'failed' || error != null) {
        fail('INVALID_RESPONSE', record(error) ? error.code : value.code, usage)
      }
      const details = result?.incomplete_details ?? value.incomplete_details
      if (
        incomplete ||
        result?.status === 'incomplete' ||
        result?.status === 'cancelled' ||
        details != null
      ) {
        fail(incompleteCode, record(details) ? details.reason : undefined, usage)
      }
      // Ignore all deltas and item-level completions, including refusals and video calls.
      if (
        event !== undefined &&
        type !== 'response.completed' &&
        (response.ok || (typeof type === 'string' && type.startsWith('response.')))
      )
        continue
      if (!response.ok) fail('INVALID_RESPONSE', value.code, usage)
      if (!result || !Array.isArray(result.output)) fail('INVALID_RESPONSE')
      if (result.status !== 'completed') fail('INCOMPLETE_RESPONSE')
      return result as CompletedResponse
    }
    fail(incompleteCode)
  } catch (error) {
    if (signal?.aborted) fail('CANCELLED')
    if (error instanceof VideoResponseError) throw error
    // Never expose parser excerpts, transport errors, or an abort reason as a cause.
    fail('INVALID_RESPONSE')
  }
}
