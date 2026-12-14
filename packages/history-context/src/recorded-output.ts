import { Buffer } from 'node:buffer'
import {
  captureOutputSnapshot,
  isOutputObject,
  outputDigest,
  outputId,
  outputInteger,
  outputOpaqueId,
  outputTool,
  type OutputEntry,
  type OutputSnapshot,
  type RecordedOutputMetadata,
  type RecordedOutputScope,
} from './recorded-output-records.ts'
import {
  recordedOutputFingerprint,
  recordedOutputLineAt,
  recordedOutputMatches,
  recordedOutputSnippet,
  recordedOutputTextPage,
  seekRecordedOutputLine,
  yieldRecordedOutput,
} from './recorded-output-text.ts'
import { readPageUnits, splits } from './text-page.ts'

interface OutputFilter {
  readonly ref?: string
  readonly tool?: string
  readonly inputId?: string
}

interface ListQuery extends OutputFilter {
  readonly kind: 'list'
  readonly cursor?: string
  readonly limit?: number
}

interface FindQuery extends OutputFilter {
  readonly kind: 'find'
  readonly query: string
  readonly cursor?: string
  readonly limit?: number
}

interface ReadQuery extends OutputFilter {
  readonly kind: 'read'
  readonly ref: string
  readonly offset?: number
  readonly line?: number
  readonly limit?: number
}

export type RecordedOutputQuery = ListQuery | FindQuery | ReadQuery

export interface RecordedOutputHit extends RecordedOutputMetadata {
  readonly offset: number
  readonly line: number
  readonly snippet: string
  readonly snippetOffset: number
}

export type RecordedOutputPage =
  | {
      readonly kind: 'list'
      readonly rows: readonly RecordedOutputMetadata[]
      readonly nextCursor: string | null
    }
  | { readonly kind: 'find'; readonly rows: readonly RecordedOutputHit[]; readonly nextCursor: string | null }
  | {
      readonly kind: 'read'
      readonly record: RecordedOutputMetadata
      readonly text: string
      readonly offset: number
      readonly nextOffset: number | null
      readonly offsetUnit: 'utf16'
      readonly totalUnits: number
      readonly pageBytes: number
      readonly fieldBytes: number
      readonly fieldSha256: string
      readonly contentJsonSha256: string
      readonly fingerprintScope: 'original' | 'view'
    }
  | {
      readonly kind: 'unavailable'
      readonly reason: 'invalid-query' | 'invalid-cursor' | 'stale-cursor' | 'unavailable'
    }

export interface RecordedOutputIndex {
  page(query: RecordedOutputQuery, signal?: AbortSignal): Promise<RecordedOutputPage>
  describe(ref: string): RecordedOutputMetadata | undefined
  dispose(): void
}

interface Position {
  readonly index: number
  readonly offset: number
  readonly line: number
}

const unavailable = (reason: Extract<RecordedOutputPage, { kind: 'unavailable' }>['reason']) =>
  ({ kind: 'unavailable', reason }) as const

const digest = (value: string | undefined) => value?.length === 64 && /^[a-f0-9]{64}$/.test(value)
const decimal = (value: string | undefined) =>
  value !== undefined && /^(0|[1-9][0-9]{0,15})$/.test(value) && Number.isSafeInteger(Number(value))

function parseCursor(cursor: unknown) {
  if (typeof cursor !== 'string' || cursor.length > 400) return
  const parts = cursor.split('.')
  const [version, birth, head, anchorDigest, tag, index, offset, line, proof] = parts
  if (
    parts.length !== 9 ||
    version !== 'roc1' ||
    !digest(birth) ||
    !decimal(head) ||
    !digest(anchorDigest) ||
    !digest(tag) ||
    !decimal(index) ||
    !decimal(offset) ||
    !decimal(line) ||
    Number(line) < 1 ||
    Number(line) - 1 > Number(offset) ||
    outputDigest(parts.slice(0, -1).join('.')) !== proof
  )
    return
  return {
    birth: birth!,
    headAnchor: head + '.' + anchorDigest,
    tag,
    position: { index: Number(index), offset: Number(offset), line: Number(line) },
  }
}

/** A passive hint. The host must verify this journal generation and head before reconstructing the scope. */
export function recordedOutputCursorScope(
  cursor: string,
): { readonly birth: string; readonly headAnchor: string } | undefined {
  const parsed = parseCursor(cursor)
  if (parsed) return { birth: parsed.birth, headAnchor: parsed.headAnchor }
}

function nextCursor(snapshot: OutputSnapshot, tag: string, position: Position) {
  const value = [
    'roc1',
    snapshot.birth,
    snapshot.headAnchor,
    tag,
    position.index,
    position.offset,
    position.line,
  ].join('.')
  return value + '.' + outputDigest(value)
}

const listKeys = new Set(['kind', 'ref', 'tool', 'inputId', 'cursor', 'limit'])
const findKeys = new Set([...listKeys, 'query'])
const readKeys = new Set(['kind', 'ref', 'tool', 'inputId', 'offset', 'line', 'limit'])

function parseQuery(value: unknown): RecordedOutputQuery | undefined {
  if (!isOutputObject(value)) return
  const { kind, ref, tool, inputId, limit } = value
  if (
    (ref !== undefined && !outputId(ref)) ||
    (inputId !== undefined && !outputOpaqueId(inputId)) ||
    (tool !== undefined && !outputTool(tool))
  )
    return
  if (kind === 'read') {
    const { offset, line } = value
    if (
      !outputId(ref) ||
      Object.keys(value).some((key) => !readKeys.has(key)) ||
      (offset !== undefined && !outputInteger(offset, 0)) ||
      (line !== undefined && !outputInteger(line, 1)) ||
      (offset !== undefined && line !== undefined) ||
      (limit !== undefined && !outputInteger(limit, 2))
    )
      return
    return { kind, ref, tool, inputId, offset, line, limit }
  }
  if (kind !== 'list' && kind !== 'find') return
  const { cursor, query } = value
  const allowed = kind === 'find' ? findKeys : listKeys
  if (
    Object.keys(value).some((key) => !allowed.has(key)) ||
    (cursor !== undefined && typeof cursor !== 'string') ||
    (limit !== undefined && !outputInteger(limit, 1))
  )
    return
  if (kind === 'list') return { kind, ref, tool, inputId, cursor, limit }
  if (typeof query === 'string' && query.length > 0 && query.length <= 256)
    return { kind, ref, tool, inputId, cursor, limit, query }
}

function matchesFilter(record: RecordedOutputMetadata, { tool, inputId }: OutputFilter) {
  return (tool === undefined || record.tool === tool) && (inputId === undefined || record.inputId === inputId)
}

async function readOutput(
  entry: OutputEntry,
  query: ReadQuery,
  signal: AbortSignal,
): Promise<RecordedOutputPage> {
  const { record, content } = entry
  const offset =
    query.line === undefined ? (query.offset ?? 0) : await seekRecordedOutputLine(content, query.line, signal)
  if (offset === undefined) return unavailable('invalid-query')
  const page = recordedOutputTextPage(content, offset, Math.min(query.limit ?? 2048, readPageUnits))
  if (!page) return unavailable('invalid-query')
  const fingerprint = entry.fingerprint ?? (await recordedOutputFingerprint(content, signal))
  signal.throwIfAborted()
  entry.fingerprint ??= fingerprint
  return {
    kind: 'read',
    record,
    offset,
    offsetUnit: 'utf16',
    totalUnits: record.totalUnits,
    ...page,
    pageBytes: Buffer.byteLength(page.text, 'utf8'),
    fingerprintScope: record.exact ? 'original' : 'view',
    ...fingerprint,
  }
}

async function catalogPage(
  snapshot: OutputSnapshot,
  query: ListQuery | FindQuery,
  selected: OutputEntry | undefined,
  signal: AbortSignal,
): Promise<RecordedOutputPage> {
  const tag = outputDigest(
    JSON.stringify([
      snapshot.digest,
      query.kind,
      query.ref ?? null,
      query.tool ?? null,
      query.inputId ?? null,
      query.kind === 'find' ? query.query : null,
    ]),
  )
  const from = selected?.index ?? 0
  const to = selected ? selected.index + 1 : snapshot.entries.length
  let position: Position = { index: from, offset: 0, line: 1 }
  if (query.cursor !== undefined) {
    const parsed = parseCursor(query.cursor)
    if (!parsed) return unavailable('invalid-cursor')
    if (parsed.birth !== snapshot.birth || parsed.headAnchor !== snapshot.headAnchor || parsed.tag !== tag)
      return unavailable('stale-cursor')
    position = parsed.position
    const at = snapshot.entries[position.index]
    if (!at || position.index < from || position.index >= to || !matchesFilter(at.record, query))
      return unavailable('invalid-cursor')
    if (query.kind === 'list') {
      if (position.offset !== 0) return unavailable('invalid-cursor')
    } else {
      const { offset, line } = position
      if (
        !at.content.startsWith(query.query, offset) ||
        splits(at.content, offset) ||
        splits(at.content, offset + query.query.length)
      )
        return unavailable('invalid-cursor')
      const checked = await recordedOutputLineAt(at.content, offset, at.checkedLine, signal)
      if (checked !== line) return unavailable('invalid-cursor')
      at.checkedLine = { offset, line: checked }
    }
  }
  const limit = Math.min(query.limit ?? 12, 32)
  if (query.kind === 'list') {
    const rows: RecordedOutputMetadata[] = []
    for (let i = position.index; i < to; i++) {
      if ((i & 255) === 0) await yieldRecordedOutput(signal)
      const { record } = snapshot.entries[i]!
      if (!matchesFilter(record, query)) continue
      if (rows.length === limit)
        return { kind: 'list', rows, nextCursor: nextCursor(snapshot, tag, { index: i, offset: 0, line: 1 }) }
      rows.push(record)
    }
    return { kind: 'list', rows, nextCursor: null }
  }

  const rows: RecordedOutputHit[] = []
  for (let i = position.index; i < to; i++) {
    if ((i & 255) === 0) await yieldRecordedOutput(signal)
    const entry = snapshot.entries[i]!
    const { record, content } = entry
    if (!matchesFilter(record, query)) continue
    const start = i === position.index ? position : { offset: 0, line: 1 }
    for await (const match of recordedOutputMatches(content, query.query, start.offset, start.line, signal)) {
      if (rows.length === limit) {
        entry.checkedLine = match
        return { kind: 'find', rows, nextCursor: nextCursor(snapshot, tag, { index: i, ...match }) }
      }
      rows.push({ ...record, ...match, ...recordedOutputSnippet(content, match.offset, query.query.length) })
    }
  }
  return { kind: 'find', rows, nextCursor: null }
}

function openIndex(initial: OutputSnapshot): RecordedOutputIndex {
  let snapshot: OutputSnapshot | undefined = initial
  const disposal = new AbortController()
  return Object.freeze({
    async page(request: RecordedOutputQuery, signal?: AbortSignal): Promise<RecordedOutputPage> {
      signal?.throwIfAborted()
      const current = snapshot
      if (!current) return unavailable('unavailable')
      const query = parseQuery(request)
      if (!query) return unavailable('invalid-query')
      const selected = query.ref !== undefined ? current.byRef.get(query.ref) : undefined
      if (query.ref !== undefined && (!selected || !matchesFilter(selected.record, query)))
        return unavailable('unavailable')
      const active = signal ? AbortSignal.any([signal, disposal.signal]) : disposal.signal
      if (query.kind === 'read') return readOutput(selected!, query, active)
      return catalogPage(current, query, selected, active)
    },
    describe(ref: string) {
      return snapshot?.byRef.get(ref)?.record
    },
    dispose() {
      snapshot = undefined
      disposal.abort()
    },
  })
}

/** Build an index over one host-authorized immutable committed-output snapshot. */
export async function createRecordedOutputIndex(
  scope: RecordedOutputScope,
  signal?: AbortSignal,
): Promise<RecordedOutputIndex> {
  return openIndex(await captureOutputSnapshot(scope, signal))
}
