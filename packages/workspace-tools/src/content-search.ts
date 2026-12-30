import { createHash } from 'node:crypto'
import { RE2JS } from 're2js'
import type { SessionTool } from '@ih-neo/contracts'
import type { FileNames } from './file-search.ts'

export interface ContentSink {
  /** Returning false skips file bytes; end still follows successful version verification. */
  begin(path: string, version: string, size: number): void | false
  data(bytes: Buffer): boolean
  end(): void
  skip(path: string, reason: 'changed' | 'unreadable'): void
  done(): boolean
}
type SearchSource = FileNames & {
  visit(paths: string[], sink: ContentSink, signal: AbortSignal): Promise<void>
}
type Args = Readonly<Record<string, unknown>>
type Position = { file: number; line: number; version: string }
type Hit = {
  path: string
  version: string
  line: number
  column: number
  offset: number
  lineOffset: number
  matchBytes: number
  preview: string
}
const fail = (code: string, message: string) =>
  Object.assign(new Error(message), { code, publicMessage: message })
const stale = () =>
  fail(
    'STALE_SEARCH_CURSOR',
    'The search source, query or partially scanned file changed. Start a new search.',
  )
const maxLineBytes = 2 * 1024 * 1024
const scanBytes = 64 * 1024 * 1024
const scanFiles = 2048
function options(args: Args) {
  if (!args || typeof args !== 'object' || Array.isArray(args))
    throw fail('INVALID_SEARCH_QUERY', 'Supply a text search query.')
  const { pattern, regex = false, caseSensitive = true, glob = '', limit = 30, cursor } = args
  if (
    Object.keys(args).some(
      (k) => !['pattern', 'regex', 'caseSensitive', 'glob', 'limit', 'cursor'].includes(k),
    ) ||
    typeof pattern !== 'string' ||
    !pattern.length ||
    pattern.length > 2048 ||
    /[\0\r\n]/u.test(pattern) ||
    typeof regex !== 'boolean' ||
    typeof caseSensitive !== 'boolean' ||
    typeof glob !== 'string' ||
    glob.length > 1024 ||
    /[\0\r\n\\]/u.test(glob) ||
    /^(?:\/|[a-z]:)/iu.test(glob) ||
    glob.split('/').includes('..') ||
    typeof limit !== 'number' ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > 100 ||
    (cursor !== undefined && (typeof cursor !== 'string' || cursor.length > 256))
  )
    throw fail(
      'INVALID_SEARCH_QUERY',
      'Supply a single-line pattern, an optional relative glob and a page size from 1 to 100.',
    )
  return { pattern, regex, caseSensitive, glob, limit, cursor }
}
function fileGlob(glob: string) {
  if (!glob) return
  const parts = glob.match(/\*\*\/|\*\*|\*|\?|[^*?]+/gu) ?? []
  const expression = parts
    .map((p) =>
      p === '**/'
        ? '(?:.*/)?'
        : p === '**'
          ? '.*'
          : p === '*'
            ? '[^/]*'
            : p === '?'
              ? '[^/]'
              : RE2JS.quote(p),
    )
    .join('')
  return RE2JS.compile('^(?:' + expression + ')$')
}
function position(cursor: string | undefined, digest: string, count: number): Position {
  if (cursor === undefined) return { file: 0, line: 0, version: '' }
  const parts = /^([0-9a-f]{64})\.(\d+)\.(\d+)\.([0-9a-f]*)$/.exec(cursor)
  if (!parts || parts[1] !== digest) throw stale()
  const file = Number(parts[2]),
    line = Number(parts[3]),
    version = parts[4]!
  if (
    !Number.isSafeInteger(file) ||
    file >= count ||
    !Number.isSafeInteger(line) ||
    (line === 0 ? version !== '' : !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(version))
  )
    throw stale()
  return { file, line, version }
}
function matcher(pattern: string, regex: boolean, sensitive: boolean) {
  if (!regex && sensitive)
    return (text: string) => {
      const at = text.indexOf(pattern)
      return at < 0 ? null : ([at, at + pattern.length] as const)
    }
  try {
    const re = RE2JS.compile(regex ? pattern : RE2JS.quote(pattern), sensitive ? 0 : RE2JS.CASE_INSENSITIVE)
    return (text: string) => {
      const m = re.matcher(text)
      return m.find() ? ([m.start(), m.end()] as const) : null
    }
  } catch {
    throw fail('INVALID_SEARCH_PATTERN', 'Invalid or unsupported RE2 regular expression.')
  }
}
function excerpt(text: string, at: number) {
  let left = Math.max(0, at - 80),
    right = Math.min(text.length, at + 176)
  if (left && /[\uDC00-\uDFFF]/u.test(text[left]!)) left--
  if (right < text.length && /[\uDC00-\uDFFF]/u.test(text[right]!)) right++
  return (left ? '…' : '') + text.slice(left, right) + (right < text.length ? '…' : '')
}
/** A file's provisional matches are published only after complete UTF-8 and source validation. */
function codePoints(text: string) {
  let count = 0
  for (const _ of text) count++
  return count
}
/** Literal needles consume a fixed number of code points, even under Unicode simple case-folding. */
function longLiteral(find: ReturnType<typeof matcher>, width: number) {
  let tail = '',
    precedingBytes = 0,
    precedingColumns = 0
  let hit: Pick<Hit, 'offset' | 'column' | 'matchBytes' | 'preview'> | undefined
  return {
    feed(part: string) {
      if (hit) return
      const text = tail + part,
        span = find(text)
      if (span) {
        const before = text.slice(0, span[0])
        hit = {
          offset: precedingBytes + Buffer.byteLength(before),
          column: precedingColumns + codePoints(before) + 1,
          matchBytes: Buffer.byteLength(text.slice(span[0], span[1])),
          preview: excerpt(text, span[0]),
        }
        return
      }
      let cut = Math.max(0, text.length - width * 2 - 80)
      if (cut && /[\uDC00-\uDFFF]/u.test(text[cut]!)) cut--
      const old = text.slice(0, cut)
      precedingBytes += Buffer.byteLength(old)
      precedingColumns += codePoints(old)
      tail = text.slice(cut)
    },
    result: () => hit,
  }
}
function scanFile(
  path: string,
  version: string,
  after: number,
  capacity: number,
  find: ReturnType<typeof matcher>,
  literalWidth: number,
  check: () => void,
) {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
  const hits: Hit[] = []
  let fragment = '',
    lineBytes = 0,
    lineOffset = 0,
    number = 1,
    longLines = 0,
    resumeAfter: number | undefined
  let long: ReturnType<typeof longLiteral> | undefined
  let skipped: 'binary' | 'invalidUtf8' | undefined
  function append(s: string) {
    lineBytes += Buffer.byteLength(s)
    if (number <= after || resumeAfter !== undefined) return
    if (lineBytes <= maxLineBytes) fragment += s
    else {
      if (literalWidth) {
        if (!long) {
          long = longLiteral(find, literalWidth)
          long.feed(fragment)
        }
        long.feed(s)
      }
      fragment = ''
    }
  }
  function line(terminated: boolean) {
    if ((number & 255) === 0) check()
    if (number > after && resumeAfter === undefined) {
      let hit: Pick<Hit, 'column' | 'offset' | 'matchBytes' | 'preview'> | undefined
      if (long) hit = long.result()
      else if (lineBytes > maxLineBytes) longLines++
      else {
        const text = terminated && fragment.endsWith('\r') ? fragment.slice(0, -1) : fragment
        const span = find(text)
        if (span) {
          const before = text.slice(0, span[0])
          hit = {
            column: 1 + codePoints(before),
            offset: Buffer.byteLength(before),
            matchBytes: Buffer.byteLength(text.slice(span[0], span[1])),
            preview: excerpt(text, span[0]),
          }
        }
      }
      if (hit) {
        if (hits.length === capacity) resumeAfter = number - 1
        else hits.push({ ...hit, path, version, line: number, lineOffset, offset: lineOffset + hit.offset })
      }
    }
    lineOffset += lineBytes + (terminated ? 1 : 0)
    number++
    lineBytes = 0
    fragment = ''
    long = undefined
  }
  function consume(s: string) {
    let start = 0,
      lf
    while ((lf = s.indexOf('\n', start)) >= 0) {
      append(s.slice(start, lf))
      line(true)
      start = lf + 1
    }
    if (start < s.length) append(s.slice(start))
  }
  return {
    data(bytes: Buffer) {
      check()
      if (skipped) return false
      if (bytes.includes(0)) {
        skipped = 'binary'
        return false
      }
      let text
      try {
        text = decoder.decode(bytes, { stream: true })
      } catch {
        skipped = 'invalidUtf8'
        return false
      }
      consume(text)
      return true
    },
    finish() {
      if (!skipped) {
        try {
          decoder.decode()
        } catch {
          skipped = 'invalidUtf8'
        }
        if (!skipped && lineBytes) line(false)
      }
      return { hits, resumeAfter, longLines, skipped }
    },
  }
}
export async function searchContent(
  load: (signal: AbortSignal) => Promise<SearchSource>,
  args: Args,
  signal: AbortSignal,
  check = () => signal.throwIfAborted(),
  onProgress?: (progress: { filesScanned: number; bytesScanned: number; totalFiles: number }) => void,
) {
  const { pattern, regex, caseSensitive, glob, limit, cursor } = options(args)
  const find = matcher(pattern, regex, caseSensitive),
    filter = fileGlob(glob)
  check()
  const source = await load(signal)
  const paths: string[] = []
  let enumerated = 0
  for (const p of source.files) {
    if ((enumerated++ & 1023) === 0) check()
    if (!filter || filter.test(p)) paths.push(p)
  }
  paths.sort()
  const hash = createHash('sha256').update(
    JSON.stringify([source.source, source.origin, source.revision, pattern, regex, caseSensitive, glob]),
  )
  for (const p of paths) hash.update('\0').update(p)
  const digest = hash.digest('hex'),
    from = position(cursor, digest, paths.length)
  const matches: Hit[] = [],
    skipped = { binary: 0, invalidUtf8: 0, unreadable: 0, changed: 0, longLines: 0 }
  const examples: { path: string; reason: string }[] = []
  const note = (path: string, reason: keyof typeof skipped, n = 1) => {
    skipped[reason] += n
    if (examples.length < 5) examples.push({ path, reason })
  }
  let index = from.file,
    bytesScanned = 0,
    filesScanned = 0,
    next: Position | undefined,
    lastProgress = -Infinity
  function progress() {
    if (onProgress && performance.now() - lastProgress >= 150) {
      lastProgress = performance.now()
      onProgress({ filesScanned, bytesScanned, totalFiles: paths.length })
    }
  }
  let scanner: ReturnType<typeof scanFile> | undefined
  const done = () => {
    check()
    return !!next || matches.length === limit || filesScanned >= scanFiles || bytesScanned >= scanBytes
  }
  const sink: ContentSink = {
    done,
    begin(path, version) {
      if (path !== paths[index]) throw Error('Unexpected source file order')
      if (index === from.file && from.version && from.version !== version) throw stale()
      scanner = scanFile(
        path,
        version,
        index === from.file ? from.line : 0,
        limit - matches.length,
        find,
        regex ? 0 : pattern.length,
        check,
      )
    },
    data(bytes) {
      const needsData = scanner!.data(bytes)
      bytesScanned += bytes.length
      progress()
      return needsData
    },
    end() {
      const { hits, resumeAfter, longLines, skipped: reason } = scanner!.finish()
      scanner = undefined
      if (reason) note(paths[index]!, reason)
      else {
        matches.push(...hits)
        if (longLines) note(paths[index]!, 'longLines', longLines)
        if (resumeAfter !== undefined)
          next = { file: index, line: resumeAfter, version: hits.at(-1)!.version }
      }
      index++
      filesScanned++
    },
    skip(path, reason) {
      if (path !== paths[index]) throw Error('Unexpected source file order')
      if (index === from.file && from.version) throw stale()
      scanner = undefined
      note(path, reason)
      index++
      filesScanned++
    },
  }
  while (index < paths.length && !done()) {
    const first = index
    await source.visit(paths.slice(index, index + 64), sink, signal)
    if (index === first) throw Error('Source search returned without consuming a file')
  }
  check()
  if (!next && index < paths.length) next = { file: index, line: 0, version: '' }
  return {
    source: source.source,
    ...(source.revision && { revision: source.revision }),
    matches,
    filesScanned,
    bytesScanned,
    skipped,
    ...(examples.length && { examples }),
    ...(source.skippedNames && { skippedNames: source.skippedNames }),
    ...(source.nestedRepositories && { nestedRepositories: source.nestedRepositories }),
    ...(source.unreadableDirectories && { unreadableDirectories: source.unreadableDirectories }),
    nextCursor: next ? [digest, next.file, next.line, next.version].join('.') : null,
  }
}
/** Trusted public definition for the pure read-only workspace search_text tool. */
export const searchTextDefinition = Object.freeze({
  name: 'search_text',
  description:
    'Search UTF-8 lines (literal or RE2 regex). glob accepts *, ** and ?. One hit per line. offset is the first matched byte. lineOffset is the first byte of its line. For read_file pass path, version, chosen offset and proposal revision. Line/column start at 1. Continue with nextCursor. Check skipped counts and nestedRepositories for coverage.',
  inputSchema: {
    type: 'object',
    properties: {
      pattern: { type: 'string' },
      regex: { type: 'boolean' },
      caseSensitive: { type: 'boolean' },
      glob: { type: 'string' },
      limit: { type: 'integer', minimum: 1, maximum: 100 },
      cursor: { type: 'string' },
    },
    required: ['pattern'],
    additionalProperties: false,
  },
} as const)

export function searchTextTool(run: (args: Args, signal: AbortSignal) => Promise<unknown>): SessionTool {
  return {
    requiresLiveAdmission: false,
    effect: 'read',
    // Audited: each call runs its supplied runner with fresh temporary state
    // (local-session spawns an isolated search worker and cancels it on abort);
    // the factory retains no per-call results or cursors.
    concurrencySafe: true,
    definition: searchTextDefinition,
    async execute(args, { signal }) {
      try {
        return { content: JSON.stringify(await run(args, signal)) }
      } catch (cause) {
        signal.throwIfAborted()
        const e = cause as { code?: string; publicMessage?: string }
        if (!e.code || !e.publicMessage) throw cause
        return { errorCode: e.code, content: e.publicMessage }
      }
    },
  }
}
