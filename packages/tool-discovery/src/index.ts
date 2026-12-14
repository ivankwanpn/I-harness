export interface PublicToolMetadata {
  readonly name: string
  readonly description: string
}

export interface ToolCatalogOptions {
  readonly tools: readonly PublicToolMetadata[]
  readonly allowedNames: readonly string[] | ReadonlySet<string>
}

export interface ToolSearchOptions {
  readonly offset?: number
  readonly limit?: number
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
  for (const tool of tools) {
    const { name } = tool
    if (!allowed.has(name)) continue
    const { description } = tool
    if (typeof name !== 'string' || name === '' || name.trim() !== name || typeof description !== 'string') {
      throw new TypeError('Expected an allowed tool with a canonical name and public description.')
    }
    if (byName.has(name)) throw new TypeError('Duplicate allowed tool name: ' + name)
    byName.set(name, Object.freeze({ name, description }))
  }

  const index = [...byName.values()].sort(compareNames).map(
    (metadata): IndexedTool => ({
      metadata,
      nameKey: normalize(metadata.name),
      nameTerms: tokens(metadata.name),
      descriptionTerms: new Set(tokens(metadata.description)),
    }),
  )

  return Object.freeze<ToolCatalog>({
    search(query, { offset = 0, limit = 10 } = {}) {
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) {
        throw new RangeError('Expected a nonnegative integer offset and a positive integer limit.')
      }
      const matches = searchIndex(index, query.trim())
      const items = Object.freeze(matches.slice(offset, offset + limit))
      const end = offset + items.length
      return Object.freeze({ items, total: matches.length, ...(end < matches.length && { nextOffset: end }) })
    },

    read(name) {
      return byName.get(name)
    },
  })
}
