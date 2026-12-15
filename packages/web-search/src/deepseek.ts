// Request formats and response mapping adapted from deepseek-ai/deepseek-harness
// 841f76d3 (MIT, Copyright (c) 2026 DeepSeek). See README.md and LICENSE-DeepSeek.
import { Buffer } from 'node:buffer'
import { isProxy } from 'node:util/types'
import { fail, parseJson, publicWebUrl, queryText, record, requestJson, type WebSearchFetch } from './shared.ts'

const SEARCH = 'https://api.deepseek.com/v1/tools/search'
const FETCH = 'https://api.deepseek.com/v1/tools/fetch'
const MESSAGES = 'https://api.deepseek.com/anthropic/v1/messages'
const TRUST = 'untrusted-web-content'
const MAX_URL_BYTES = 8_192
const MAX_CONTENT_CHARS = 200_000
const TIMEOUT_MS = 30_000

export interface DeepSeekSearchRequest {
  readonly provider: 'deepseek' | 'messages'
  readonly query: string
  readonly count?: number
  readonly maxUses?: number
  readonly apiKey: string
}

export interface DeepSeekSearchResult {
  readonly title: string
  readonly url: string
  readonly snippet: string
  readonly summary?: string
  readonly publishedAt?: string
  readonly trust: typeof TRUST
}

export interface DeepSeekSearchPage {
  readonly results: readonly DeepSeekSearchResult[]
  readonly truncated: boolean
  readonly trust: typeof TRUST
}

export interface DeepSeekFetchRequest {
  readonly url: string
  readonly apiKey: string
}

export interface DeepSeekFetchResult {
  readonly url: string
  readonly content: string
  readonly truncated: boolean
  readonly trust: typeof TRUST
}

// Read only the host's own data properties, without running getters during dispatch.
function fields(input: unknown, allowed: string[]): Record<string, unknown> {
  if (isProxy(input) || !record(input)) fail('INVALID_REQUEST')
  const values: Record<string, unknown> = Object.create(null)
  for (const key of Reflect.ownKeys(input)) {
    const field = Object.getOwnPropertyDescriptor(input, key)
    if (typeof key !== 'string' || !allowed.includes(key) || !field || !('value' in field)) fail('INVALID_REQUEST')
    values[key] = field.value
  }
  return values
}

function limit(value: unknown, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) fail('INVALID_REQUEST')
  return value
}

async function post(
  endpoint: typeof SEARCH | typeof FETCH | typeof MESSAGES,
  body: object,
  apiKey: unknown,
  signal: AbortSignal,
  transport: WebSearchFetch,
): Promise<Record<string, unknown>> {
  if (typeof apiKey !== 'string' || !/^[\x21-\x7e]{1,4096}$/u.test(apiKey) || !(signal instanceof AbortSignal)) {
    fail('INVALID_REQUEST')
  }
  const deadline = new AbortController()
  const live = AbortSignal.any([signal, deadline.signal])
  const timer = setTimeout(() => deadline.abort(), TIMEOUT_MS)
  try {
    // The host checks its credential revision just before entry. No await before transport starts.
    const json = await requestJson(transport, endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: {
        authorization: `Bearer ${apiKey}`,
        ...(endpoint === MESSAGES ? { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01' } : {}),
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(body),
    }, live)
    return parseJson(json)
  } finally {
    clearTimeout(timer)
  }
}

function mapSearchResponse(response: Record<string, unknown>): DeepSeekSearchResult[] {
  if (!Array.isArray(response.results)) fail('INVALID_RESPONSE')
  const results: DeepSeekSearchResult[] = []
  for (const item of response.results) {
    if (
      !record(item) || typeof item.url !== 'string' || !item.url ||
      typeof item.title !== 'string' || typeof item.snippet !== 'string' ||
      (item.summary !== undefined && typeof item.summary !== 'string') ||
      (item.date != null && typeof item.date !== 'string')
    ) fail('INVALID_RESPONSE')
    if (!publicWebUrl(item.url)) continue
    results.push({
      url: item.url,
      title: item.title,
      snippet: item.snippet,
      ...(item.summary ? { summary: item.summary } : {}),
      ...(item.date ? { publishedAt: item.date } : {}),
      trust: TRUST,
    })
  }
  return results
}

// Citations may arrive after the tool results. Keep the first excerpt for each URL.
function citationSnippets(blocks: readonly unknown[]): Map<string, string> {
  const snippets = new Map<string, string>()
  for (const block of blocks) {
    if (!record(block) || block.type !== 'text' || !Array.isArray(block.citations)) continue
    for (const cite of block.citations) {
      if (
        record(cite) && typeof cite.url === 'string' && cite.url &&
        typeof cite.cited_text === 'string' && cite.cited_text && !snippets.has(cite.url)
      ) snippets.set(cite.url, cite.cited_text)
    }
  }
  return snippets
}

function mapMessagesResponse(response: Record<string, unknown>): DeepSeekSearchResult[] {
  if (!Array.isArray(response.content)) fail('INVALID_RESPONSE')
  const snippets = citationSnippets(response.content)
  const seen = new Set<string>()
  const results: DeepSeekSearchResult[] = []
  let found = false
  for (const block of response.content) {
    if (!record(block) || block.type !== 'web_search_tool_result') continue
    if (!Array.isArray(block.content)) fail('INVALID_RESPONSE')
    found = true
    for (const item of block.content) {
      if (!record(item) || item.type !== 'web_search_result') continue
      if (
        typeof item.url !== 'string' ||
        (item.title != null && typeof item.title !== 'string') ||
        (item.snippet != null && typeof item.snippet !== 'string') ||
        (item.page_age != null && typeof item.page_age !== 'string')
      ) fail('INVALID_RESPONSE')
      if (seen.has(item.url) || !publicWebUrl(item.url)) continue
      seen.add(item.url)
      results.push({
        url: item.url,
        title: item.title ?? '',
        snippet: item.snippet || snippets.get(item.url) || '',
        ...(item.page_age ? { publishedAt: item.page_age } : {}),
        trust: TRUST,
      })
    }
  }
  if (!found) fail('INVALID_RESPONSE')
  return results
}

export async function deepSeekSearch(
  input: DeepSeekSearchRequest,
  signal: AbortSignal,
  transport: WebSearchFetch = fetch,
): Promise<DeepSeekSearchPage> {
  const values = fields(input, ['provider', 'query', 'count', 'maxUses', 'apiKey'])
  const { provider, apiKey, count = 10, maxUses = 5 } = values
  if (provider !== 'deepseek' && provider !== 'messages') fail('INVALID_REQUEST')
  const query = queryText(values.query)
  const size = limit(count, 50)
  const uses = limit(maxUses, 10)
  const results = provider === 'deepseek'
    ? mapSearchResponse(await post(SEARCH, { query, count: size, need_content: false }, apiKey, signal, transport))
    : mapMessagesResponse(await post(MESSAGES, {
        model: 'deepseek-v4-flash',
        max_tokens: 4096,
        messages: [{
          role: 'user',
          content: [{ type: 'text', text: `Perform a web search for the query: ${query}` }],
        }],
        tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: uses }],
        thinking: { type: 'disabled' },
      }, apiKey, signal, transport))
  return { results: results.slice(0, size), truncated: results.length > size, trust: TRUST }
}

export async function deepSeekFetch(
  input: DeepSeekFetchRequest,
  signal: AbortSignal,
  transport: WebSearchFetch = fetch,
): Promise<DeepSeekFetchResult> {
  const { url, apiKey } = fields(input, ['url', 'apiKey'])
  if (typeof url !== 'string' || Buffer.byteLength(url) > MAX_URL_BYTES || !publicWebUrl(url)) fail('INVALID_REQUEST')
  const { content } = await post(FETCH, { url }, apiKey, signal, transport)
  if (typeof content !== 'string' || !content.isWellFormed()) fail('INVALID_RESPONSE')
  const truncated = content.length > MAX_CONTENT_CHARS
  const text = truncated ? content.slice(0, MAX_CONTENT_CHARS).replace(/[\uD800-\uDBFF]$/u, '') : content
  return { url, content: text, truncated, trust: TRUST }
}
