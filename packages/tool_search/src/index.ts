export interface PublicToolMetadata {
  readonly name: string
  readonly description: string
}

export type ToolEffect = 'read' | 'write' | 'execute' | 'unclassified'
export type ToolAvailability = 'available' | 'deferred'

/** Public fields the host opts into exposing for schema inspection. Handlers are never part of a catalog entry. */
export interface ToolCatalogEntry extends PublicToolMetadata {
  readonly inputSchema?: Readonly<Record<string, unknown>>
  readonly effect?: ToolEffect
  readonly availability?: ToolAvailability
}

export interface ToolCatalogOptions {
  readonly tools: readonly ToolCatalogEntry[]
  readonly allowedNames: readonly string[] | ReadonlySet<string>
}

export interface ToolDetails extends PublicToolMetadata {
  readonly inputSchema?: Readonly<Record<string, unknown>>
  readonly effect?: ToolEffect
  readonly availability?: ToolAvailability
}

export const toolSearchNames = Object.freeze({
  search: 'tool_search',
  details: 'get_tool_details',
} as const)

export interface ToolSearchOptions {
  readonly offset?: number
  readonly limit?: number
  /** Rank public metadata by BM25 only when a free-text query has no strict matches. */
  readonly lexicalFallback?: boolean
}

export interface ToolSearchPage {
  readonly items: readonly PublicToolMetadata[]
  readonly total: number
  readonly nextOffset?: number
}

export interface ToolCatalog {
  /** Search public metadata. Use an empty query to browse the eligible tools in name order. */
  search(query: string, options?: ToolSearchOptions): ToolSearchPage

  /** Read by exact, case-sensitive canonical name within this catalog. */
  read(name: string): PublicToolMetadata | undefined

  /**
   * Inspect one allowed tool's sanitized public definition. Unknown and unauthorized names
   * both yield undefined. Never reads a handler, grants access, queues a tool, or executes it.
   */
  inspect(name: string): ToolDetails | undefined
}

interface IndexedTool {
  metadata: PublicToolMetadata
  nameKey: string
  nameTerms: readonly string[]
  descriptionTerms: ReadonlySet<string>
}

function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase()
}

function tokens(text: string): string[] {
  return (
    text
      .normalize('NFKC')
      .replace(/(\p{Ll}|\p{N})(\p{Lu})/gu, '$1 $2')
      .replace(/(\p{Lu})(\p{Lu}\p{Ll})/gu, '$1 $2')
      .toLowerCase()
      .match(/[\p{L}\p{N}\p{M}]+/gu) ?? []
  )
}

function compareNames(a: PublicToolMetadata, b: PublicToolMetadata) {
  if (a.name === b.name) return 0
  return a.name < b.name ? -1 : 1
}

const effects = new Set<ToolEffect>(['read', 'write', 'execute', 'unclassified'])
const availabilities = new Set<ToolAvailability>(['available', 'deferred'])

/** Copy JSON data by whitelist; accessors, prototypes, cycles and non-JSON values are refused. */
function sanitizeJson(value: unknown, ancestors = new Set<object>()): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Public tool schema must contain finite JSON numbers.')
    return value
  }
  if (typeof value !== 'object') throw new TypeError('Public tool schema must contain JSON data only.')
  if (ancestors.has(value)) throw new TypeError('Public tool schema must not contain cycles.')
  ancestors.add(value)
  try {
    if (Array.isArray(value)) {
      const copy: unknown[] = []
      for (let index = 0; index < value.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, index)
        if (!descriptor || !('value' in descriptor))
          throw new TypeError('Public tool schema must contain plain JSON arrays.')
        copy.push(sanitizeJson(descriptor.value, ancestors))
      }
      return Object.freeze(copy)
    }
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null)
      throw new TypeError('Public tool schema must use plain JSON objects.')
    const result: Record<string, unknown> = {}
    for (const key of Object.getOwnPropertyNames(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)!
      if (!descriptor.enumerable) continue
      if (!('value' in descriptor))
        throw new TypeError('Public tool schema must not use accessor properties.')
      Object.defineProperty(result, key, {
        value: sanitizeJson(descriptor.value, ancestors),
        enumerable: true,
        writable: false,
        configurable: false,
      })
    }
    return Object.freeze(result)
  } finally {
    ancestors.delete(value)
  }
}

function publicField(source: ToolCatalogEntry, key: 'inputSchema' | 'effect' | 'availability') {
  const descriptor = Object.getOwnPropertyDescriptor(source, key)
  if (!descriptor) return undefined
  // Inspection is an explicit opt-in; ordinary metadata construction never invokes schema getters.
  return 'value' in descriptor ? descriptor.value : source[key]
}

function makeDetails(
  metadata: PublicToolMetadata,
  inputSchema: unknown,
  effect: unknown,
  availability: unknown,
): ToolDetails {
  if (effect !== undefined && !effects.has(effect as ToolEffect))
    throw new TypeError('Public tool effect is not recognized.')
  if (availability !== undefined && !availabilities.has(availability as ToolAvailability))
    throw new TypeError('Public tool availability is not recognized.')
  let schema: Readonly<Record<string, unknown>> | undefined
  if (inputSchema !== undefined) {
    if (
      inputSchema === null ||
      typeof inputSchema !== 'object' ||
      Array.isArray(inputSchema) ||
      (Object.getPrototypeOf(inputSchema) !== Object.prototype &&
        Object.getPrototypeOf(inputSchema) !== null)
    )
      throw new TypeError('Public tool inputSchema must be a plain JSON object.')
    schema = sanitizeJson(inputSchema) as Readonly<Record<string, unknown>>
  }
  const checkedEffect = effect as ToolEffect | undefined
  const checkedAvailability = availability as ToolAvailability | undefined
  return Object.freeze({
    ...metadata,
    ...(schema !== undefined && { inputSchema: schema }),
    ...(checkedEffect !== undefined && { effect: checkedEffect }),
    ...(checkedAvailability !== undefined && { availability: checkedAvailability }),
  })
}

/** Snapshot plain public data at construction. An accessor-bearing entry stays lazy until inspected. */
function snapshotDetails(metadata: PublicToolMetadata, source: ToolCatalogEntry): ToolDetails | undefined {
  const values: Record<string, unknown> = {}
  for (const key of ['inputSchema', 'effect', 'availability'] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(source, key)
    if (!descriptor) continue
    if (!('value' in descriptor)) return undefined
    values[key] = descriptor.value
  }
  return makeDetails(metadata, values.inputSchema, values.effect, values.availability)
}

/** Priority groups in search order. Equal ranks sort by canonical name. */
function rank(tool: IndexedTool, query: string, key: string, terms: readonly string[]): number | undefined {
  if (tool.metadata.name === query) return 0
  if (tool.nameKey === key) return 1
  if (!terms.length) return

  let nameMatches = 0
  let exactNameMatches = 0
  for (const term of terms) {
    if (tool.nameTerms.includes(term)) {
      exactNameMatches++
      nameMatches++
    } else if (tool.nameTerms.some((part) => part.startsWith(term))) {
      nameMatches++
    } else if (!tool.descriptionTerms.has(term)) {
      return
    }
  }

  if (exactNameMatches === terms.length) return 2
  if (nameMatches === terms.length) return 3
  if (nameMatches > 0) return 4
  return 5
}

const han = /\p{Script=Han}/u
let segmenter: Intl.Segmenter | undefined

function words(text: string) {
  return tokens(text).flatMap(word => {
    if (!han.test(word)) return [word]
    segmenter ??= new Intl.Segmenter('zh', { granularity: 'word' })
    return [...segmenter.segment(word)].filter(s => s.isWordLike).map(s => s.segment)
  })
}

// One lazily built BM25 corpus per authorized snapshot. No schema or handler
// is reachable from the search index. Use document frequency within this scope.
function buildBM25(index: readonly IndexedTool[]) {
  const k1 = 1.2, b = 0.75
  const postings = new Map<string, Map<number, number>>()
  const lengths = index.map(({ metadata }, id) => {
    const terms = words(metadata.name + ' ' + metadata.description)
    for (const term of terms) {
      let hits = postings.get(term)
      if (!hits) postings.set(term, hits = new Map())
      hits.set(id, (hits.get(id) ?? 0) + 1)
    }
    return terms.length
  })
  const average = lengths.reduce((sum, n) => sum + n, 0) / index.length || 1
  const norms = lengths.map(length => k1 * (1 - b + b * length / average))
  return (terms: ReadonlySet<string>) => {
    const matches = new Map<number, { metadata: PublicToolMetadata; score: number; count: number }>()
    for (const term of terms) {
      const hits = postings.get(term)
      if (!hits) continue
      const idf = Math.log1p((index.length - hits.size + 0.5) / (hits.size + 0.5))
      for (const [id, tf] of hits) {
        const match = matches.get(id) ?? { metadata: index[id]!.metadata, score: 0, count: 0 }
        match.score += idf * tf * (k1 + 1) / (tf + norms[id]!)
        match.count++
        matches.set(id, match)
      }
    }
    // A single incidental word in a longer question is insufficient.
    return [...matches.values()].filter(m => m.count >= 2)
      .sort((a, b) => b.score - a.score || compareNames(a.metadata, b.metadata))
      .map(m => m.metadata)
  }
}

function searchIndex(index: readonly IndexedTool[], query: string) {
  if (query === '') return index.map(({ metadata }) => metadata)

  const key = normalize(query)
  const terms = [...new Set(tokens(query))]
  const matches: { metadata: PublicToolMetadata; priority: number }[] = []
  for (const tool of index) {
    const priority = rank(tool, query, key, terms)
    if (priority !== undefined) matches.push({ metadata: tool.metadata, priority })
  }
  return matches
    .sort((a, b) => a.priority - b.priority || compareNames(a.metadata, b.metadata))
    .map(({ metadata }) => metadata)
}

/** Build one immutable view of the tool metadata the host permits for a capability scope. */
export function createToolCatalog({ tools, allowedNames }: ToolCatalogOptions): ToolCatalog {
  if (allowedNames == null || typeof allowedNames === 'string') {
    throw new TypeError('Expected an allowlist of canonical tool names.')
  }
  const allowed = new Set(allowedNames)
  const byName = new Map<string, PublicToolMetadata>()
  const inspectable = new Map<string, ToolCatalogEntry>()
  const inspected = new Map<string, ToolDetails>()
  for (const tool of tools) {
    const { name } = tool
    if (!allowed.has(name)) continue
    const { description } = tool
    if (typeof name !== 'string' || name === '' || name.trim() !== name || typeof description !== 'string') {
      throw new TypeError('Expected an allowed tool with a canonical name and public description.')
    }
    if (byName.has(name)) throw new TypeError('Duplicate allowed tool name: ' + name)
    const metadata = Object.freeze({ name, description })
    byName.set(name, metadata)
    inspectable.set(name, tool)
    const snapshot = snapshotDetails(metadata, tool)
    if (snapshot) inspected.set(name, snapshot)
  }

  const index = [...byName.values()].sort(compareNames).map(
    (metadata): IndexedTool => ({
      metadata,
      nameKey: normalize(metadata.name),
      nameTerms: tokens(metadata.name),
      descriptionTerms: new Set(tokens(metadata.description)),
    }),
  )

  let lexical: ReturnType<typeof buildBM25> | undefined
  return Object.freeze<ToolCatalog>({
    search(query, { offset = 0, limit = 10, lexicalFallback = false } = {}) {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) {
        throw new RangeError('Expected a nonnegative integer offset and a positive integer limit.')
      }
      const text = query.trim()
      let matches = searchIndex(index, text)
      // A missed compact name (namespace, snake_case or camelCase) must
      // never select a neighboring tool through approximate ranking.
      if (!matches.length && lexicalFallback === true && text &&
          !text.normalize('NFKC').split(/[\s,;!?。]+/u).some(part => tokens(part).length > 1)) {
        const terms = new Set(words(text))
        if (terms.size > 1) matches = (lexical ??= buildBM25(index))(terms)
      }
      const items = Object.freeze(matches.slice(offset, offset + limit))
      const end = offset + items.length
      return Object.freeze({ items, total: matches.length, ...(end < matches.length && { nextOffset: end }) })
    },

    read(name) {
      return byName.get(name)
    },

    inspect(name) {
      const cached = inspected.get(name)
      if (cached) return cached
      const metadata = byName.get(name)
      const source = inspectable.get(name)
      if (!metadata || !source) return
      const details = makeDetails(
        metadata,
        publicField(source, 'inputSchema'),
        publicField(source, 'effect'),
        publicField(source, 'availability'),
      )
      inspected.set(name, details)
      return details
    },
  })
}
