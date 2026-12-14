import { Buffer } from 'node:buffer'
import { addAbortListener } from 'node:events'
import { isIPv4 } from 'node:net'
import { isProxy } from 'node:util/types'

const MAX_QUERY_BYTES = 1_024
const MAX_RESPONSE_BYTES = 2 * 1_024 * 1_024

export interface WebSearchRequest {
  readonly query: string
  readonly page?: number
}

export type WebSearchFetch = (url: string, init: RequestInit) => Promise<Response>

export interface PreparedWebSearch {
  readonly method: 'GET'
  readonly url: string
  readonly query: string
  readonly page: number
  execute(fetch: WebSearchFetch, signal?: AbortSignal): Promise<WebSearchPage>
}

export interface WebSearchResult {
  readonly trust: 'untrusted-web-content'
  readonly title: string
  readonly url: string
  readonly snippet: string
  /** Host of the cited link, independent of the engine labels. */
  readonly source: string
  readonly engines: readonly string[]
}

export interface WebSearchPage {
  readonly page: number
  /** An optional page to try. SearXNG JSON does not guarantee another page. */
  readonly nextPage?: number
  readonly results: readonly WebSearchResult[]
  readonly skipped: number
  readonly unresponsiveEngineCount: number
}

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

function fail(code: WebSearchErrorCode): never {
  throw new WebSearchError(code)
}

export function validateSearchQuery(value: unknown): string {
  if (
    typeof value !== 'string' ||
    !value.isWellFormed() ||
    /[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]/u.test(value)
  ) {
    fail('INVALID_QUERY')
  }
  const query = value.trim()
  // A bang token can override categories=general or request an external redirect.
  if (
    Buffer.byteLength(query) > MAX_QUERY_BYTES ||
    !/[^\s\p{Default_Ignorable_Code_Point}]/u.test(query) ||
    /(?:^|\s)!/u.test(query)
  )
    fail('INVALID_QUERY')
  return query
}

function validatePage(page: unknown): number {
  if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1) fail('INVALID_PAGE')
  return page
}

function webUrl(value: unknown): URL | null {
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

function searchEndpoint(value: string): URL {
  const url = webUrl(value)
  if (!url || /[?#]/u.test(value) || !url.pathname.endsWith('/search')) fail('INVALID_ENDPOINT')
  if (url.protocol !== 'https:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    fail('INVALID_ENDPOINT')
  }
  return url
}

export function prepareWebSearch(endpoint: string, request: WebSearchRequest): PreparedWebSearch {
  const target = searchEndpoint(endpoint)
  if (
    !request ||
    typeof request !== 'object' ||
    isProxy(request) ||
    Array.isArray(request) ||
    Reflect.ownKeys(request).some((key) => key !== 'query' && key !== 'page')
  )
    fail('INVALID_REQUEST')
  const query = validateSearchQuery(Object.getOwnPropertyDescriptor(request, 'query')?.value)
  const field = Object.getOwnPropertyDescriptor(request, 'page')
  const page = field ? validatePage(field.value) : 1
  target.searchParams.set('format', 'json')
  target.searchParams.set('categories', 'general')
  target.searchParams.set('q', query)
  target.searchParams.set('pageno', String(page))
  const url = target.href
  return Object.freeze({
    method: 'GET',
    url,
    query,
    page,
    async execute(fetch: WebSearchFetch, signal?: AbortSignal) {
      if (typeof fetch !== 'function' || (signal !== undefined && !(signal instanceof AbortSignal))) {
        fail('INVALID_REQUEST')
      }
      if (signal?.aborted) fail('CANCELLED')
      const response = await dispatch(fetch, url, signal)
      const json = await readJson(response, signal)
      if (signal?.aborted) fail('CANCELLED')
      return decodeWebSearch(json, page)
    },
  })
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown): string {
  return typeof value === 'string' && value.isWellFormed() ? value.replace(/[\s\p{Cc}]+/gu, ' ').trim() : ''
}

function citation(item: unknown, seen: Set<string>): WebSearchResult | undefined {
  if (!record(item)) return
  if (item.category !== undefined && item.category !== '' && item.category !== 'general') return
  if (item.template !== undefined && item.template !== '' && item.template !== 'default.html') return
  const url = webUrl(item.url)
  const title = text(item.title)
  if (!url || !title) return
  const host = url.hostname.replace(/\.$/u, '')
  if (
    !host.includes('.') ||
    host.length > 253 ||
    isIPv4(host) ||
    /\.(?:localhost|local|internal|arpa|onion)$/u.test(host) ||
    !host.split('.').every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  )
    return

  // Keep the first link's exact anchor for citations, but count the document once.
  const href = url.href
  url.hash = ''
  if (seen.has(url.href)) return
  seen.add(url.href)
  const engines = [item.engine, ...(Array.isArray(item.engines) ? item.engines : [])]
  return Object.freeze({
    trust: 'untrusted-web-content',
    title,
    url: href,
    snippet: text(item.content),
    source: url.host,
    engines: Object.freeze([...new Set(engines.map(text).filter(Boolean))]),
  })
}

/** Decode one UTF-8 JSON response body. The page number comes from the request. */
export function decodeWebSearch(json: string, page = 1): WebSearchPage {
  validatePage(page)
  if (typeof json !== 'string') fail('INVALID_RESPONSE')
  if (Buffer.byteLength(json) > MAX_RESPONSE_BYTES) fail('RESPONSE_TOO_LARGE')
  let body: unknown
  try {
    body = JSON.parse(json.startsWith('\uFEFF') ? json.slice(1) : json)
  } catch {
    fail('INVALID_RESPONSE')
  }
  if (!record(body) || 'error' in body || !Array.isArray(body.results)) fail('INVALID_RESPONSE')
  const failures = body.unresponsive_engines
  if (failures !== undefined && !Array.isArray(failures)) fail('INVALID_RESPONSE')
  const seen = new Set<string>()
  const results: WebSearchResult[] = []
  for (const item of body.results) {
    const result = citation(item, seen)
    if (result) results.push(result)
  }
  return Object.freeze({
    page,
    ...(results.length && page < Number.MAX_SAFE_INTEGER ? { nextPage: page + 1 } : {}),
    results: Object.freeze(results),
    skipped: body.results.length - results.length,
    unresponsiveEngineCount: failures?.length ?? 0,
  })
}

async function dispatch(fetch: WebSearchFetch, url: string, signal?: AbortSignal): Promise<Response> {
  async function send() {
    const response = await fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      credentials: 'omit',
      redirect: 'manual',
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

    // Preserve the BOM so decodeWebSearch handles it exactly once on both paths.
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
