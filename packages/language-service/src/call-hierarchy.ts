import {
  CallHierarchyIncomingCallsRequest,
  CallHierarchyOutgoingCallsRequest,
  CallHierarchyPrepareRequest,
  ErrorCodes,
  LSPErrorCodes,
  Range,
  ResponseError,
  SymbolKind,
  SymbolTag,
  type CallHierarchyItem as WireItem,
  type CallHierarchyPrepareParams,
  type Position,
  type ProtocolConnection,
} from 'vscode-languageserver-protocol'
import { interruptible, request } from './requests.ts'
import { position, range, type DocumentText } from './text.ts'
import {
  CallHierarchyDocumentsRequired,
  LanguageServiceError,
  type CallHierarchyItem,
  type LanguageService,
} from './types.ts'

interface Snapshot {
  readonly version: number
  readonly buffer: DocumentText
  readonly lifetime: AbortController
}

interface HierarchyHost {
  transport: ProtocolConnection
  lifetime: AbortSignal
  documents: ReadonlyMap<string, Snapshot>
  current(uri: string, version: number): Snapshot
  documentUri(uri: string): string | undefined
  permitted(uri: string, signal: AbortSignal): Promise<boolean>
  begin(signal?: AbortSignal): { operation: AbortSignal; writes: Promise<void> }
}

type Query =
  | { kind: 'prepare'; params: CallHierarchyPrepareParams }
  | { kind: 'incoming' | 'outgoing'; item: WireItem }

// Each signal belongs to exactly one incarnation of one editor buffer.
type Sources = ReadonlyMap<string, AbortSignal>
type Selection = { item: WireItem; sources: Sources }
type Hierarchy = Pick<LanguageService, 'prepareCallHierarchy' | 'incomingCalls' | 'outgoingCalls'>

const invalid = () => new LanguageServiceError('LSP_INVALID_RESPONSE', 'Invalid LSP call hierarchy result.')
const denied = () => new LanguageServiceError('LSP_SCOPE_DENIED', 'Unauthorized call hierarchy selection.')
const stale = () => new LanguageServiceError('LSP_DOCUMENT_VERSION', 'A call hierarchy document changed.')

function span(value: unknown): Range {
  if (!Range.is(value)) throw invalid()
  try {
    return range(value)
  } catch {
    throw invalid()
  }
}

function readItem(value: WireItem): WireItem {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid()
  const { name, kind, tags, detail, uri, data } = value
  if (
    typeof name !== 'string' ||
    !Number.isInteger(kind) ||
    kind < SymbolKind.File ||
    kind > SymbolKind.TypeParameter ||
    (tags !== undefined && (!Array.isArray(tags) || tags.some((tag) => tag !== SymbolTag.Deprecated))) ||
    (detail !== undefined && typeof detail !== 'string') ||
    typeof uri !== 'string'
  )
    throw invalid()
  return {
    name,
    kind,
    uri,
    range: span(value.range),
    selectionRange: span(value.selectionRange),
    ...(tags !== undefined && { tags: [...tags] }),
    ...(detail !== undefined && { detail }),
    ...(data !== undefined && { data }),
  }
}

function candidates(kind: Query['kind'], result: unknown) {
  if (result === null) return []
  if (!Array.isArray(result)) throw invalid()
  return result.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalid()
    const item = readItem(kind === 'prepare' ? entry : kind === 'incoming' ? entry.from : entry.to)
    const ranges = kind === 'prepare' ? [] : entry.fromRanges
    if (!Array.isArray(ranges)) throw invalid()
    return { item, fromRanges: Object.freeze(ranges.map(span)) }
  })
}

function offset(buffer: DocumentText, at: Position) {
  const index = buffer.offset(at)
  if (index > 0 && buffer.text.codePointAt(index - 1)! > 0xffff)
    throw new RangeError('Position splits a UTF-16 surrogate pair.')
  return index
}

function validateLocations(
  item: WireItem,
  target: DocumentText,
  caller: DocumentText,
  sites: readonly Range[],
) {
  try {
    if (
      offset(target, item.range.start) > offset(target, item.selectionRange.start) ||
      offset(target, item.range.end) < offset(target, item.selectionRange.end)
    )
      throw invalid()
    for (const site of sites) {
      offset(caller, site.start)
      offset(caller, site.end)
    }
  } catch {
    throw invalid()
  }
}

async function send(host: HierarchyHost, query: Query, signal: AbortSignal) {
  const { transport } = host
  try {
    return await request<unknown>(signal, host.lifetime, (token) => {
      switch (query.kind) {
        case 'prepare':
          return transport.sendRequest(CallHierarchyPrepareRequest.type, query.params, token)
        case 'incoming':
          return transport.sendRequest(CallHierarchyIncomingCallsRequest.type, { item: query.item }, token)
        case 'outgoing':
          return transport.sendRequest(CallHierarchyOutgoingCallsRequest.type, { item: query.item }, token)
      }
    })
  } catch (error) {
    signal.throwIfAborted()
    if (!(error instanceof ResponseError)) throw error
    // Do not surface arbitrary server error data alongside a hierarchy result.
    if (error.code === ErrorCodes.MethodNotFound)
      throw new LanguageServiceError('LSP_UNSUPPORTED', 'Call hierarchy is unavailable.')
    if (error.code === LSPErrorCodes.ContentModified) throw stale()
    if (error.code === LSPErrorCodes.RequestCancelled || error.code === LSPErrorCodes.ServerCancelled)
      throw new DOMException('The server cancelled the call hierarchy request.', 'AbortError')
    throw new ResponseError(error.code, 'The call hierarchy request failed.')
  }
}

export function createCallHierarchy(host: HierarchyHost): Hierarchy {
  const { documents, documentUri, permitted } = host
  // Object identity is the authority to expand a result. A copy or a result from another connection
  // never selects private protocol data, even if every visible field is identical.
  let selections = new WeakMap<CallHierarchyItem, Selection>()
  host.lifetime.addEventListener(
    'abort',
    () => {
      selections = new WeakMap()
    },
    { once: true },
  )

  async function authorizeSources(sources: Sources, signal: AbortSignal) {
    for (const uri of sources.keys()) {
      if (!(await permitted(uri, signal))) throw denied()
    }
    signal.throwIfAborted()
  }

  async function lookup<T>(
    query: Query,
    sources: Sources,
    active: AbortSignal,
    present: (item: CallHierarchyItem, fromRanges: readonly Range[]) => T,
  ): Promise<readonly T[]> {
    await authorizeSources(sources, active)
    // Target URIs are unknown until the reply. Pin their pre-request lifetimes without retaining text.
    const before = new Map<string, AbortSignal>()
    for (const [uri, document] of documents) before.set(uri, document.lifetime.signal)
    const response = await send(host, query, active)
    active.throwIfAborted()
    const targets = new Set<string>()
    const entries = candidates(query.kind, response).filter(({ item }) => {
      const uri = documentUri(item.uri)
      if (!uri) return false
      item.uri = uri
      if (!sources.has(uri)) targets.add(uri)
      return true
    })

    const signals = [active]
    for (const uri of targets) {
      const snapshot = before.get(uri)
      if (snapshot) signals.push(snapshot)
    }
    const checking = AbortSignal.any(signals)
    const allowed = new Set(sources.keys())
    const missing: string[] = []
    for (const uri of targets) {
      if (!(await permitted(uri, checking))) continue
      allowed.add(uri)
      if (!before.has(uri)) missing.push(uri)
    }
    await authorizeSources(sources, checking)
    checking.throwIfAborted()
    if (missing.some((uri) => documents.has(uri))) throw stale()
    if (missing.length) throw new CallHierarchyDocumentsRequired(missing)

    const results: T[] = []
    for (const { item, fromRanges } of entries) {
      if (!allowed.has(item.uri)) continue
      const target = documents.get(item.uri)!
      // LSP sites are in the caller's document, even when the callee lives elsewhere.
      const caller = query.kind === 'outgoing' ? documents.get(query.item.uri)! : target
      validateLocations(item, target.buffer, caller.buffer, fromRanges)
      const { data, tags, ...fields } = item
      const view = Object.freeze({
        ...fields,
        version: target.version,
        ...(tags && { tags: Object.freeze([...tags]) }),
      })
      const path = new Map(sources)
      path.set(item.uri, target.lifetime.signal)
      selections.set(view, { item, sources: path })
      results.push(present(view, fromRanges))
    }
    return Object.freeze(results)
  }

  async function expand<T>(
    kind: 'incoming' | 'outgoing',
    item: CallHierarchyItem,
    signal: AbortSignal | undefined,
    present: (item: CallHierarchyItem, fromRanges: readonly Range[]) => T,
  ) {
    const { operation, writes } = host.begin(signal)
    const selection = selections.get(item)
    if (!selection) throw denied()
    const active = AbortSignal.any([operation, ...selection.sources.values()])
    await interruptible(active, () => writes)
    return lookup({ kind, item: selection.item }, selection.sources, active, present)
  }

  return {
    async prepareCallHierarchy({ uri: input, version }, at, signal) {
      const { operation, writes } = host.begin(signal)
      const uri = documentUri(input)
      if (!uri) throw denied()
      const cursor = position(at)
      await interruptible(operation, () => writes)
      operation.throwIfAborted()
      const document = host.current(uri, version)
      offset(document.buffer, cursor)
      const sources = new Map([[uri, document.lifetime.signal]])
      const active = AbortSignal.any([operation, document.lifetime.signal])
      const params = { textDocument: { uri }, position: cursor }
      return lookup({ kind: 'prepare', params }, sources, active, (item) => item)
    },
    incomingCalls(item, signal) {
      return expand('incoming', item, signal, (from, fromRanges) => Object.freeze({ from, fromRanges }))
    },
    outgoingCalls(item, signal) {
      return expand('outgoing', item, signal, (to, fromRanges) => Object.freeze({ to, fromRanges }))
    },
  }
}
