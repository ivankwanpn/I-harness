import { isProxy } from 'node:util/types'
import { fail, parseJson, publicWebUrl, queryText, record, requestJson, webUrl, type WebSearchFetch } from './shared.ts'

export { WebSearchError, type WebSearchErrorCode, type WebSearchFetch } from './shared.ts'
export {
  deepSeekSearch, deepSeekFetch,
  type DeepSeekSearchRequest, type DeepSeekSearchPage, type DeepSeekSearchResult,
  type DeepSeekFetchRequest, type DeepSeekFetchResult,
} from './deepseek.ts'

export interface WebSearchRequest {
  readonly query: string
  readonly page?: number
}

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

export function validateSearchQuery(value: unknown): string {
  const query = queryText(value)
  // A bang token can override categories=general or request an external redirect.
  if (/(?:^|\s)!/u.test(query)) fail('INVALID_QUERY')
  return query
}

function validatePage(page: unknown): number {
  if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1) fail('INVALID_PAGE')
  return page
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
      const json = await requestJson(fetch, url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        redirect: 'manual',
      }, signal)
      return decodeWebSearch(json, page)
    },
  })
}

function text(value: unknown): string {
  return typeof value === 'string' && value.isWellFormed() ? value.replace(/[\s\p{Cc}]+/gu, ' ').trim() : ''
}

function citation(item: unknown, seen: Set<string>): WebSearchResult | undefined {
  if (!record(item)) return
  if (item.category !== undefined && item.category !== '' && item.category !== 'general') return
  if (item.template !== undefined && item.template !== '' && item.template !== 'default.html') return
  const url = publicWebUrl(item.url)
  const title = text(item.title)
  if (!url || !title) return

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
  const body = parseJson(json)
  if (!Array.isArray(body.results)) fail('INVALID_RESPONSE')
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
