import { Buffer } from 'node:buffer'
import { addAbortListener } from 'node:events'
import { isIPv4 } from 'node:net'

const MAX_QUERY_BYTES = 1_024
const MAX_RESPONSE_BYTES = 2 * 1_024 * 1_024

export type WebSearchFetch = (url: string, init: RequestInit) => Promise<Response>

export type WebSearchErrorCode =
  | 'INVALID_ENDPOINT'
  | 'INVALID_REQUEST'
  | 'INVALID_QUERY'
  | 'INVALID_PAGE'
  | 'CANCELLED'
  | 'NETWORK_ERROR'
  | 'HTTP_ERROR'
  | 'RESPONSE_TOO_LARGE'
  | 'INVALID_RESPONSE'

export class WebSearchError extends Error {
  readonly code: WebSearchErrorCode
  readonly status?: number

  constructor(code: WebSearchErrorCode, status?: number) {
    super(code)
    this.name = 'WebSearchError'
    this.code = code
    if (status !== undefined) this.status = status
  }
}

export function fail(code: WebSearchErrorCode): never {
  throw new WebSearchError(code)
}

export function queryText(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value.isWellFormed() ||
    /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value)
  ) {
    fail('INVALID_QUERY')
  }
  const query = value.trim()
  if (
    Buffer.byteLength(query) > MAX_QUERY_BYTES ||
    !/[^\s\p{Default_Ignorable_Code_Point}]/u.test(query)
  )
    fail('INVALID_QUERY')
  return query
}

export function webUrl(value: unknown): URL | null {
  if (
    typeof value !== 'string' ||
    !value.isWellFormed() ||
    /[\s\\\p{Cc}]/u.test(value) ||
    !/^https?:\/\/[^/]/iu.test(value) ||
    /^https?:\/\/[^/?#]*@/iu.test(value)
  )
    return null
  return URL.parse(value)
}

export function publicWebUrl(value: unknown): URL | null {
  const url = webUrl(value)
  if (!url) return null
  const host = url.hostname.replace(/\.$/u, '')
  if (
    !host.includes('.') ||
    host.length > 253 ||
    isIPv4(host) ||
    /\.(?:localhost|local|internal|arpa|onion)$/u.test(host) ||
    !host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  )
    return null
  return url
}

export function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function parseJson(json: string): Record<string, unknown> {
  if (typeof json !== 'string') fail('INVALID_RESPONSE')
  if (Buffer.byteLength(json) > MAX_RESPONSE_BYTES) fail('RESPONSE_TOO_LARGE')
  let body: unknown
  try {
    body = JSON.parse(json.startsWith('\uFEFF') ? json.slice(1) : json)
  } catch {
    fail('INVALID_RESPONSE')
  }
  if (!record(body) || 'error' in body) fail('INVALID_RESPONSE')
  return body
}

export async function requestJson(
  fetch: WebSearchFetch,
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<string> {
  if (typeof fetch !== 'function' || (signal !== undefined && !(signal instanceof AbortSignal))) {
    fail('INVALID_REQUEST')
  }
  if (signal?.aborted) fail('CANCELLED')
  const response = await dispatch(fetch, url, init, signal)
  const json = await readJson(response, signal)
  if (signal?.aborted) fail('CANCELLED')
  return json
}

async function dispatch(
  fetch: WebSearchFetch,
  url: string,
  init: RequestInit,
  signal?: AbortSignal,
): Promise<Response> {
  async function send() {
    const response = await fetch(url, {
      ...init,
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      cache: 'no-store',
      ...(signal ? { signal } : {}),
    })
    // A transport can finish after ignoring cancellation. Release its unread body.
    if (signal?.aborted) void response.body?.cancel().catch(() => {})
    return response
  }

  const cancelled = Promise.withResolvers<never>()
  const listener = signal && addAbortListener(signal, () => cancelled.reject())
  try {
    return await Promise.race([send(), cancelled.promise])
  } catch {
    throw new WebSearchError(signal?.aborted ? 'CANCELLED' : 'NETWORK_ERROR')
  } finally {
    listener?.[Symbol.dispose]()
  }
}

async function readJson(response: Response, signal?: AbortSignal): Promise<string> {
  if (!(response instanceof Response) || response.bodyUsed || response.body?.locked) fail('INVALID_RESPONSE')
  const reader = response.body?.getReader()
  const cancel = () => {
    void reader?.cancel().catch(() => {})
  }
  const listener = signal && addAbortListener(signal, cancel)
  try {
    if (signal?.aborted) fail('CANCELLED')
    if (!response.ok) throw new WebSearchError('HTTP_ERROR', response.status)
    const type = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
    if (response.redirected || !reader || type !== 'application/json') fail('INVALID_RESPONSE')

    // Preserve the BOM so parseJson handles it exactly once on both paths.
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    let json = ''
    let bytes = 0
    for (;;) {
      const { done, value } = await reader.read().catch(() => fail('NETWORK_ERROR'))
      if (signal?.aborted) fail('CANCELLED')
      if (!done) {
        if (!(value instanceof Uint8Array)) fail('INVALID_RESPONSE')
        bytes += value.byteLength
        if (bytes > MAX_RESPONSE_BYTES) fail('RESPONSE_TOO_LARGE')
      }
      try {
        json += decoder.decode(value, { stream: !done })
      } catch {
        fail('INVALID_RESPONSE')
      }
      if (done) return json
    }
  } catch (error) {
    cancel()
    if (signal?.aborted) fail('CANCELLED')
    throw error
  } finally {
    listener?.[Symbol.dispose]()
    reader?.releaseLock()
  }
}
