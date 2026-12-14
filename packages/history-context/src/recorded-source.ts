import { Buffer } from 'node:buffer'
import path from 'node:path'

export interface RecordedSourceInput {
  readonly tool: string
  readonly argumentsJson: string
  readonly content: string
  readonly proposal: boolean
  /** Path rules of the recording host. Defaults to the current host's rules. */
  readonly platform?: 'win32' | 'posix'
}

interface RecordedSourceItem {
  readonly source: 'workspace' | 'proposal'
  readonly revision?: string
  readonly path: string
  readonly currentPath?: string | null
  readonly version: string
  readonly index: number
  readonly offset: number
}

export interface RecordedReadItem extends RecordedSourceItem {
  readonly tool: 'read_file'
  readonly index: 0
  readonly totalBytes: number
  readonly bytes: number
}

export interface RecordedSearchItem extends RecordedSourceItem {
  readonly tool: 'search_text'
  readonly line: number
  readonly column: number
  readonly lineOffset: number
  readonly matchBytes: number
  readonly preview: string
}

export interface RecordedReferenceItem extends RecordedSourceItem {
  readonly tool: 'find_references' | 'read_references'
  readonly line: number
  readonly column: number
  readonly endLine: number
  readonly endColumn: number
  readonly lineOffset: number
  readonly matchBytes: number
  /** Absolute UTF-8 byte offset of the first byte of the captured preview. */
  readonly previewOffset: number
  readonly preview: string
}

export interface RecordedReferenceQuery {
  readonly path: string
  readonly currentPath?: string
  readonly version: string
  readonly line: number
  readonly column: number
  readonly offset: number
  readonly includeDeclaration: boolean
  readonly instanceId?: string
  readonly project?: string
}

/** The selected TypeScript project graph in the recorded proposal snapshot. */
export interface RecordedReferenceCoverage {
  readonly kind: 'tsconfig'
  readonly config: string
  readonly projects: number
  readonly programs: number
  readonly files: number
  readonly digest: string
}

export interface RecordedSearchNote {
  readonly pattern: string
  readonly empty: boolean
  readonly omitted: boolean
  readonly continued: boolean
}

export type RecordedSource =
  | {
      readonly kind: 'read'
      readonly items: readonly [RecordedReadItem]
      readonly content: string
      readonly nextOffset?: number
      readonly note?: undefined
    }
  | {
      readonly kind: 'search'
      readonly items: readonly RecordedSearchItem[]
      readonly note?: RecordedSearchNote
      readonly content?: undefined
      readonly nextOffset?: undefined
    }
  | {
      readonly kind: 'references'
      readonly items: readonly RecordedReferenceItem[]
      readonly source: 'workspace' | 'proposal'
      readonly revision?: string
      readonly id: string
      readonly engine: 'lsp' | 'typescript'
      readonly query: RecordedReferenceQuery
      readonly coverage?: RecordedReferenceCoverage
      readonly total: number
      readonly start: number
      readonly cursor: string | null
      readonly nextCursor: string | null
      readonly note?: RecordedSearchNote
      readonly content?: undefined
      readonly nextOffset?: undefined
    }

export interface RecordedExcerptSelector {
  readonly index: number
  /** Absolute file byte offset for a read. Defaults to the start of the recorded page. */
  readonly offset?: number
  /** Requested byte count for a read. Defaults to the remainder of the recorded page. */
  readonly bytes?: number
}

export interface RecordedExcerpt {
  readonly index: number
  /** Absolute file byte offset for a read or reference preview, null for a search preview. */
  readonly offset: number | null
  readonly bytes: number
  readonly text: string
  /** Whether the entire selected slice or recorded preview fit the response budget. */
  readonly complete: boolean
}

const natural = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const positive = (value: unknown): value is number => natural(value) && value > 0
const oid = (value: unknown): value is string =>
  typeof value === 'string' && (value.length === 40 || value.length === 64) && !/[^a-f0-9]/.test(value)
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const unicodeText = (value: unknown): value is string =>
  typeof value === 'string' && !/[\uD800-\uDFFF]/u.test(value)
const digest = (value: unknown): value is string => oid(value) && value.length === 64
const referenceVersion = (value: unknown, source: RecordedSourceItem['source']): value is string =>
  source === 'proposal' ? oid(value) : digest(value)
const controlCharacters = /[\x00-\x1f\x7f]/u
const safeText = (value: unknown): value is string => unicodeText(value) && !controlCharacters.test(value)
const windowsDeviceName = /^(?:con|prn|aux|nul|(?:com|lpt)[1-9¹²³])(?:\.|$)/iu
const lineBreak = /\r\n|[\r\n]/u

function recordedPath(name: unknown, platform: 'win32' | 'posix') {
  if (
    typeof name !== 'string' ||
    !name ||
    name.includes('\0') ||
    path.win32.isAbsolute(name) ||
    /^[a-z]:/i.test(name)
  )
    return
  const relative = path.posix.normalize(platform === 'win32' ? name.replaceAll('\\', '/') : name)
  if (relative === '.' || relative === '..' || relative.startsWith('../')) return
  if (/[\\:\x00-\x1f\x7f]/u.test(relative)) return { path: name, currentPath: null }
  return name === relative ? { path: name } : { path: name, currentPath: relative }
}

function referencePath(name: unknown, platform: 'win32' | 'posix') {
  if (!safeText(name) || name.includes(':')) return
  if (platform === 'posix' && name.includes('\\')) return
  if (
    platform === 'win32' &&
    name
      .split(/[/\\]/u)
      .some(
        (segment) =>
          segment !== '.' &&
          segment !== '..' &&
          (/[<>"|?*]|[. ]$/u.test(segment) || windowsDeviceName.test(segment)),
      )
  )
    return
  const recorded = recordedPath(name, platform)
  if (!recorded || recorded.currentPath === null) return
  const { path: original, currentPath } = recorded
  return { path: original, ...(currentPath !== undefined && { currentPath }) }
}

type ReferencePage = Extract<RecordedSource, { kind: 'references' }>
type ReferenceOrigin = Pick<ReferencePage, 'source' | 'revision'>
type JsonObject = Record<string, unknown>

function referenceQuery(
  value: unknown,
  source: ReferenceOrigin['source'],
  platform: 'win32' | 'posix',
): RecordedReferenceQuery | undefined {
  if (!object(value)) return
  const { version, line, column, offset, includeDeclaration, instanceId, project } = value
  const name = referencePath(value.path, platform)
  if (
    !name ||
    !referenceVersion(version, source) ||
    !positive(line) ||
    !positive(column) ||
    !natural(offset) ||
    typeof includeDeclaration !== 'boolean' ||
    (instanceId !== undefined && !safeText(instanceId)) ||
    (project !== undefined && !safeText(project))
  )
    return
  return {
    ...name,
    version,
    line,
    column,
    offset,
    includeDeclaration,
    ...(instanceId !== undefined && { instanceId }),
    ...(project !== undefined && { project }),
  }
}

function referenceCoverage(
  value: unknown,
  project: RecordedReferenceQuery['project'],
  platform: 'win32' | 'posix',
): RecordedReferenceCoverage | undefined {
  if (!object(value) || Object.keys(value).length !== 6 || !project || path.win32.isAbsolute(project)) return
  const { kind, projects, programs, files, digest: graphDigest } = value
  const config = referencePath(value.config, platform)
  if (
    kind !== 'tsconfig' ||
    !config ||
    config.currentPath !== undefined ||
    config.path.endsWith('/') ||
    config.path.split('/').some((part) => part.toLowerCase() === '.git') ||
    !positive(projects) ||
    !positive(programs) ||
    !positive(files) ||
    projects < programs ||
    !digest(graphDigest)
  )
    return

  // The snapshot analyzer accepts either a config file or a directory containing tsconfig.json.
  const normalized = project.replaceAll('\\', '/').replace(/^(?:\.\/)+|\/$/gu, '')
  const selected = normalized === '' || normalized === '.' ? 'tsconfig.json' : normalized
  if (config.path !== selected && config.path !== `${selected}/tsconfig.json`) return
  return Object.freeze({ kind, config: config.path, projects, programs, files, digest: graphDigest })
}

function matchesFindRequest(args: JsonObject, query: RecordedReferenceQuery, revision?: string) {
  const hasPosition = args.line !== undefined || args.column !== undefined
  return (
    args.path === query.path &&
    (hasPosition || args.offset !== undefined) &&
    (!hasPosition || (args.line === query.line && args.column === query.column)) &&
    (args.offset === undefined || args.offset === query.offset) &&
    (args.version === undefined || args.version === query.version) &&
    (args.revision === undefined || args.revision === revision) &&
    (args.includeDeclaration === undefined ? false : args.includeDeclaration) === query.includeDeclaration &&
    (args.instanceId === undefined || args.instanceId === query.instanceId) &&
    (args.project === undefined || args.project === query.project)
  )
}

function referenceItem(
  hit: unknown,
  index: number,
  tool: RecordedReferenceItem['tool'],
  origin: ReferenceOrigin,
  platform: 'win32' | 'posix',
): RecordedReferenceItem | undefined {
  if (!object(hit)) return
  const {
    version,
    line,
    column,
    endLine,
    endColumn,
    lineOffset,
    offset,
    matchBytes,
    previewOffset,
    preview,
  } = hit
  const name = referencePath(hit.path, platform)
  if (
    !name ||
    !referenceVersion(version, origin.source) ||
    !positive(line) ||
    !positive(column) ||
    !positive(endLine) ||
    !positive(endColumn) ||
    endLine < line ||
    (endLine === line && endColumn < column) ||
    !natural(lineOffset) ||
    !natural(offset) ||
    offset < lineOffset ||
    !natural(matchBytes) ||
    !natural(offset + matchBytes) ||
    !natural(previewOffset) ||
    previewOffset > offset ||
    !unicodeText(preview) ||
    (matchBytes === 0) !== (line === endLine && column === endColumn)
  )
    return

  const previewBytes = Buffer.byteLength(preview)
  const start = offset - previewOffset
  const end = start + matchBytes
  if (
    previewBytes > 8192 ||
    !natural(previewOffset + previewBytes) ||
    start > previewBytes ||
    (start === previewBytes && matchBytes > 0)
  )
    return
  const buffer = Buffer.from(preview, 'utf8')
  const lineStart = lineOffset - previewOffset
  if (
    !scalarBoundary(buffer, start) ||
    (end <= previewBytes && !scalarBoundary(buffer, end)) ||
    (lineStart >= 0 && !scalarBoundary(buffer, lineStart))
  )
    return

  // The byte coordinates must agree with the UTF-16 columns where the preview covers them.
  if (lineStart >= 0) {
    const prefix = buffer.toString('utf8', lineStart, start)
    if (prefix.length !== column - 1 || lineBreak.test(prefix)) return
  }
  if (end <= previewBytes) {
    const lines = buffer.toString('utf8', start, end).split(lineBreak)
    const lastLineUnits = lines.at(-1)!.length
    if (
      endLine - line !== lines.length - 1 ||
      endColumn - (lines.length === 1 ? column : 1) !== lastLineUnits
    )
      return
  }

  return {
    ...origin,
    tool,
    ...name,
    version,
    index,
    line,
    column,
    endLine,
    endColumn,
    lineOffset,
    offset,
    matchBytes,
    previewOffset,
    preview,
  }
}

function decodeReferences(
  tool: RecordedReferenceItem['tool'],
  data: JsonObject,
  args: JsonObject,
  origin: ReferenceOrigin,
  platform: 'win32' | 'posix',
): ReferencePage | undefined {
  const { id, engine, total, start, matches } = data
  if (
    data.kind !== 'symbol-references' ||
    data.schema !== 1 ||
    data.status !== 'completed' ||
    data.source !== origin.source ||
    !digest(id) ||
    (engine !== 'lsp' && engine !== 'typescript') ||
    !natural(total) ||
    !natural(start) ||
    start > total ||
    !Array.isArray(matches) ||
    matches.length > 50 ||
    matches.length > total - start ||
    (matches.length === 0 && total !== 0)
  )
    return

  const end = start + matches.length
  const cursor = start === 0 ? null : `r1.${start}.${id}`
  const nextCursor = end === total ? null : `r1.${end}.${id}`
  if (data.cursor !== cursor || data.nextCursor !== nextCursor) return
  const query = referenceQuery(data.query, origin.source, platform)
  if (
    !query ||
    (tool === 'find_references'
      ? start !== 0 || !matchesFindRequest(args, query, origin.revision)
      : (args.view !== undefined && args.view !== 'matches') ||
        args.id !== id ||
        (args.cursor ?? null) !== cursor)
  )
    return

  let coverage: RecordedReferenceCoverage | undefined
  if (data.coverage !== undefined) {
    if (engine !== 'typescript' || origin.source !== 'proposal') return
    coverage = referenceCoverage(data.coverage, query.project, platform)
    if (!coverage) return
  }

  const items: RecordedReferenceItem[] = []
  for (const [index, hit] of matches.entries()) {
    const item = referenceItem(hit, index, tool, origin, platform)
    if (!item) return
    items.push(item)
  }
  const empty = items.length === 0
  const continued = nextCursor !== null
  const note = empty || continued ? { pattern: query.path, empty, omitted: false, continued } : undefined
  return {
    kind: 'references',
    ...origin,
    id,
    engine,
    query,
    ...(coverage && { coverage }),
    total,
    start,
    cursor,
    nextCursor,
    items,
    note,
  }
}

/** Decode the original tool result without resolving a receipt or opening a file. */
export function decodeRecordedSource(input: RecordedSourceInput): RecordedSource | undefined {
  if (!input) return
  const {
    tool,
    argumentsJson,
    content,
    proposal,
    platform = process.platform === 'win32' ? 'win32' : 'posix',
  } = input
  if (
    (tool !== 'read_file' &&
      tool !== 'search_text' &&
      tool !== 'find_references' &&
      tool !== 'read_references') ||
    (platform !== 'win32' && platform !== 'posix') ||
    typeof proposal !== 'boolean' ||
    typeof argumentsJson !== 'string' ||
    typeof content !== 'string'
  )
    return
  let data: unknown, args: unknown
  try {
    data = JSON.parse(content)
    args = JSON.parse(argumentsJson)
  } catch {
    return
  }
  if (!object(data) || !object(args) || data.status === 'running') return
  const source = proposal ? 'proposal' : 'workspace'
  if (data.source !== undefined && data.source !== source) return
  const revision = data.revision
  if (proposal ? !oid(revision) : revision !== undefined) return
  const common = { source, ...(typeof revision === 'string' && { revision }) } as const

  if (tool === 'find_references' || tool === 'read_references')
    return decodeReferences(tool, data, args, common, platform)

  if (tool === 'read_file') {
    const { path: file, version, offset, content: text, totalBytes, nextOffset } = data
    const name = recordedPath(file, platform)
    if (
      !name ||
      !oid(version) ||
      (!proposal && version.length !== 64) ||
      file !== args.path ||
      !natural(offset) ||
      !natural(totalBytes) ||
      !unicodeText(text) ||
      (args.version !== undefined && args.version !== version) ||
      (args.revision !== undefined && args.revision !== revision) ||
      offset !== (args.offset ?? 0)
    )
      return
    const bytes = Buffer.byteLength(text)
    const end = offset + bytes
    if (
      bytes > 65536 ||
      end > totalBytes ||
      (end < totalBytes ? nextOffset !== end : nextOffset !== undefined)
    )
      return
    return {
      kind: 'read',
      items: [{ ...common, tool, ...name, version, index: 0, offset, totalBytes, bytes }],
      content: text,
      nextOffset: end < totalBytes ? end : undefined,
    }
  }

  const { matches, skipped, skippedNames, unreadableDirectories, nextCursor } = data
  const { pattern } = args
  if (
    data.source !== source ||
    typeof pattern !== 'string' ||
    !Array.isArray(matches) ||
    matches.length > 100
  )
    return
  const items: RecordedSearchItem[] = []
  for (const [index, hit] of matches.entries()) {
    if (!object(hit)) return
    const { version, line, column, lineOffset, offset, matchBytes, preview } = hit
    const name = recordedPath(hit.path, platform)
    if (
      !name ||
      !oid(version) ||
      !positive(line) ||
      !positive(column) ||
      !natural(lineOffset) ||
      !natural(offset) ||
      offset < lineOffset ||
      !natural(matchBytes) ||
      !unicodeText(preview)
    )
      return
    items.push({
      ...common,
      tool,
      ...name,
      index,
      version,
      line,
      column,
      lineOffset,
      offset,
      matchBytes,
      preview,
    })
  }
  const empty = items.length === 0
  const omitted =
    Object.values(skipped ?? {}).some(positive) || positive(skippedNames) || positive(unreadableDirectories)
  const continued = Boolean(nextCursor)
  const note = empty || omitted || continued ? { pattern, empty, omitted, continued } : undefined
  return { kind: 'search', items, note }
}

function scalarBoundary(buffer: Buffer, offset: number) {
  const byte = buffer[offset]
  return byte === undefined || (byte & 0xc0) !== 0x80
}

/**
 * Return a UTF-8 slice of an accepted read or a prefix of one recorded preview.
 * The response budget defaults to 2048 bytes and is capped at 8192 bytes.
 */
export function recordedExcerpt(
  source: RecordedSource | undefined,
  selector: RecordedExcerptSelector,
  maxBytes = 2048,
): RecordedExcerpt | undefined {
  if (!source || !natural(selector?.index) || !natural(maxBytes)) return
  const { index, offset, bytes } = selector
  const limit = Math.min(maxBytes, 8192)
  if (source.kind !== 'read') {
    const item = source.items[index]
    if (!item || offset !== undefined || bytes !== undefined) return
    const { read, written } = new TextEncoder().encodeInto(item.preview, new Uint8Array(limit))
    return {
      index,
      offset: 'previewOffset' in item ? item.previewOffset : null,
      bytes: written,
      text: item.preview.slice(0, read),
      complete: read === item.preview.length,
    }
  }

  if (index !== 0 || (offset !== undefined && !natural(offset))) return
  const [item] = source.items
  const start = offset === undefined ? 0 : offset - item.offset
  if (start < 0 || start > item.bytes) return
  const count = bytes === undefined ? item.bytes - start : bytes
  if (!natural(count) || count > item.bytes - start) return
  const buffer = Buffer.from(source.content, 'utf8')
  const requestedEnd = start + count
  if (!scalarBoundary(buffer, start) || !scalarBoundary(buffer, requestedEnd)) return
  let end = Math.min(requestedEnd, start + limit)
  while (!scalarBoundary(buffer, end)) end--
  return {
    index,
    offset: item.offset + start,
    bytes: end - start,
    text: buffer.toString('utf8', start, end),
    complete: end === requestedEnd,
  }
}
