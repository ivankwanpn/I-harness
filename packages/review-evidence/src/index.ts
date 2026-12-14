import { Buffer } from 'node:buffer'
import { addAbortListener } from 'node:events'
import { isProxy } from 'node:util/types'

const DEFAULT_READ_BYTES = 16_384
const MAX_READ_BYTES = 65_536
const MAX_QUERY_BYTES = 1_024
const DEFAULT_MATCHES = 16
const MAX_MATCHES = 32

export interface ReviewSelection {
  readonly id: string
  readonly source: {
    readonly path: string
    readonly version: string
    readonly offset: number
    readonly bytes: number
    readonly totalBytes: number
  }
}

export interface ReviewExcerpt extends ReviewSelection {
  readonly content: string
}

export interface ReviewSlice extends ReviewExcerpt {
  /** Absolute UTF-8 byte position in the original file. */
  readonly offset: number
  readonly bytes: number
}

export interface ReviewCursor {
  readonly id: string
  readonly offset: number
}

export interface ReviewEvidence {
  list(): readonly ReviewSelection[]
  read(request: { id: string; offset?: number; maxBytes?: number }): ReviewSlice & {
    readonly nextOffset?: number
  }
  search(request: { query: string; id?: string; cursor?: ReviewCursor; limit?: number }): {
    readonly matches: readonly ReviewSlice[]
    readonly nextCursor?: ReviewCursor
  }
  dispose(): void
}

type ErrorCode =
  | 'INVALID_EVIDENCE'
  | 'INVALID_REQUEST'
  | 'UNKNOWN_SOURCE'
  | 'INVALID_RANGE'
  | 'CANCELLED'
  | 'DISPOSED'

export class ReviewEvidenceError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode) {
    super(code)
    this.name = 'ReviewEvidenceError'
    this.code = code
  }
}

function fail(code: ErrorCode): never {
  throw new ReviewEvidenceError(code)
}

function ownValue(value: object, key: string, code: ErrorCode): unknown {
  const field = Object.getOwnPropertyDescriptor(value, key)
  if (!field?.enumerable || !Object.hasOwn(field, 'value') || field.value === undefined) fail(code)
  return field.value
}

// Accept only JSON data. Never invoke getters or use inherited defaults for optional selectors.
function fields(value: unknown, keys: string[], code: ErrorCode = 'INVALID_REQUEST') {
  if (!value || typeof value !== 'object' || isProxy(value) || Array.isArray(value)) fail(code)
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) fail(code)
  const copy: Record<string, unknown> = Object.create(null)
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !keys.includes(key)) fail(code)
    copy[key] = ownValue(value, key, code)
  }
  return copy
}

function coordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function label(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && !!value.trim() && !/[\x00-\x1f\x7f]/u.test(value)
}

interface Entry {
  readonly selection: ReviewSelection
  readonly data: Buffer
}

function snapshot(files: readonly ReviewExcerpt[]): Entry[] {
  const invalid = 'INVALID_EVIDENCE'
  if (
    isProxy(files) ||
    !Array.isArray(files) ||
    Object.getPrototypeOf(files) !== Array.prototype ||
    Reflect.ownKeys(files).length !== files.length + 1
  )
    fail(invalid)

  const entries: Entry[] = []
  const ids = new Set<string>()
  for (let i = 0; i < files.length; i++) {
    const file = ownValue(files, String(i), invalid)
    const { id, source, content } = fields(file, ['id', 'source', 'content'], invalid)
    const { path, version, offset, bytes, totalBytes } = fields(
      source,
      ['path', 'version', 'offset', 'bytes', 'totalBytes'],
      invalid,
    )
    if (
      !label(id) ||
      id !== id.trim() ||
      ids.has(id) ||
      !label(path) ||
      /[\\:]/u.test(path) ||
      path.split('/').some((p) => !p || p === '.' || p === '..' || p.toLowerCase() === '.git') ||
      !label(version) ||
      !coordinate(offset) ||
      !coordinate(bytes) ||
      !coordinate(totalBytes) ||
      bytes > totalBytes - offset ||
      typeof content !== 'string' ||
      !content.isWellFormed() ||
      Buffer.byteLength(content) !== bytes
    )
      fail(invalid)
    ids.add(id)
    const range = Object.freeze({ path, version, offset, bytes, totalBytes })
    entries.push({ selection: Object.freeze({ id, source: range }), data: Buffer.from(content) })
  }
  return entries
}

function locate(entries: Entry[], id: unknown): number {
  if (!label(id)) fail('INVALID_REQUEST')
  const index = entries.findIndex((entry) => entry.selection.id === id)
  if (index < 0) fail('UNKNOWN_SOURCE')
  return index
}

function continuation(data: Buffer, index: number) {
  return index < data.length && (data[index]! & 0xc0) === 0x80
}

function position({ selection, data }: Entry, offset: unknown): number {
  if (!coordinate(offset)) fail('INVALID_RANGE')
  const start = offset - selection.source.offset
  if (start < 0 || (start !== 0 && start >= data.length) || continuation(data, start)) fail('INVALID_RANGE')
  return start
}

function slice({ selection, data }: Entry, start: number, end: number): ReviewSlice {
  return {
    ...selection,
    offset: selection.source.offset + start,
    bytes: end - start,
    content: data.toString('utf8', start, end),
  }
}

export function createReviewEvidence(files: readonly ReviewExcerpt[], signal?: AbortSignal): ReviewEvidence {
  if (signal !== undefined && (isProxy(signal) || !(signal instanceof AbortSignal))) fail('INVALID_REQUEST')
  if (signal?.aborted) fail('CANCELLED')
  const entries = snapshot(files)
  let closed: 'CANCELLED' | 'DISPOSED' | undefined
  const subscription = signal && addAbortListener(signal, () => close('CANCELLED'))

  function close(reason: 'CANCELLED' | 'DISPOSED') {
    if (closed) return
    closed = reason
    entries.length = 0
    subscription?.[Symbol.dispose]()
  }

  function check() {
    if (closed) fail(closed)
    if (signal?.aborted) fail('CANCELLED')
  }

  const evidence: ReviewEvidence = {
    list() {
      check()
      if (arguments.length) fail('INVALID_REQUEST')
      return Object.freeze(entries.map((entry) => entry.selection))
    },
    read(request) {
      check()
      const { id, offset, maxBytes = DEFAULT_READ_BYTES } = fields(request, ['id', 'offset', 'maxBytes'])
      if (!coordinate(maxBytes) || maxBytes < 1 || maxBytes > MAX_READ_BYTES) fail('INVALID_REQUEST')
      const entry = entries[locate(entries, id)]!
      const start = position(entry, offset === undefined ? entry.selection.source.offset : offset)
      let end = Math.min(start + maxBytes, entry.data.length)
      while (continuation(entry.data, end)) end--
      if (end === start && start < entry.data.length) fail('INVALID_RANGE')
      const page = slice(entry, start, end)
      return Object.freeze({
        ...page,
        ...(end < entry.data.length && { nextOffset: page.offset + page.bytes }),
      })
    },
    search(request) {
      check()
      const { query, id, cursor, limit = DEFAULT_MATCHES } = fields(request, ['query', 'id', 'cursor', 'limit'])
      if (
        typeof query !== 'string' ||
        !query ||
        query.length > MAX_QUERY_BYTES ||
        !query.isWellFormed() ||
        Buffer.byteLength(query) > MAX_QUERY_BYTES ||
        !coordinate(limit) ||
        limit < 1 ||
        limit > MAX_MATCHES
      )
        fail('INVALID_REQUEST')
      const selected = id === undefined ? entries : [entries[locate(entries, id)]!]
      let first = 0
      let start = 0
      if (cursor !== undefined) {
        const from = fields(cursor, ['id', 'offset'])
        first = locate(selected, from.id)
        start = position(selected[first]!, from.offset)
      }

      const matches: ReviewSlice[] = []
      const needle = Buffer.from(query)
      for (let i = first; i < selected.length; i++) {
        const entry = selected[i]!
        let at = entry.data.indexOf(needle, i === first ? start : 0)
        while (at !== -1) {
          if (matches.length === limit) {
            const { id, source } = entry.selection
            const nextCursor = Object.freeze({ id, offset: source.offset + at })
            return Object.freeze({ matches: Object.freeze(matches), nextCursor })
          }
          const end = at + needle.length
          matches.push(Object.freeze(slice(entry, at, end)))
          at = entry.data.indexOf(needle, end)
        }
      }
      return Object.freeze({ matches: Object.freeze(matches) })
    },
    dispose() {
      close('DISPOSED')
    },
  }
  return Object.freeze(evidence)
}

function objectSchema(properties: Record<string, object>, required: string[]) {
  for (const property of Object.values(properties)) Object.freeze(property)
  return Object.freeze({
    type: 'object',
    properties: Object.freeze(properties),
    required: Object.freeze(required),
    additionalProperties: false,
  })
}

const locationFields = {
  id: { type: 'string', minLength: 1 },
  offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
}

const readTool = Object.freeze({
  name: 'review_read',
  description:
    'Read one authorized excerpt by id. Use a zero-based UTF-8 byte offset in the original file at a character boundary. ' +
    `By default read from the excerpt start with maxBytes=${DEFAULT_READ_BYTES}. Pass nextOffset as offset to continue.`,
  inputSchema: objectSchema(
    { ...locationFields, maxBytes: { type: 'integer', minimum: 1, maximum: MAX_READ_BYTES } },
    ['id'],
  ),
})

const searchTool = Object.freeze({
  name: 'review_search',
  description:
    `Find literal, case-sensitive text (1–${MAX_QUERY_BYTES} UTF-8 bytes) in authorized excerpts, optionally by id. ` +
    `Returns non-overlapping matches (default limit ${DEFAULT_MATCHES}). ` +
    'To read a hit, pass id, absolute byte offset and bytes as maxBytes to review_read. ' +
    'Repeat the query and any id filter with nextCursor as cursor to continue.',
  inputSchema: objectSchema(
    {
      query: { type: 'string', minLength: 1, maxLength: MAX_QUERY_BYTES },
      id: locationFields.id,
      cursor: objectSchema(locationFields, ['id', 'offset']),
      limit: { type: 'integer', minimum: 1, maximum: MAX_MATCHES },
    },
    ['query'],
  ),
})

/** Bind model tools to the same grants and revocation checks as the host's review view. */
export function createReviewTools(evidence: ReviewEvidence): {
  readonly definitions: readonly {
    readonly name: string
    readonly description: string
    readonly inputSchema: Readonly<Record<string, unknown>>
  }[]
  execute(name: string, args: unknown): string
} {
  return Object.freeze({
    definitions: Object.freeze([readTool, searchTool]),
    execute(name: string, args: unknown) {
      // The view validates the original object, including extra keys, descriptors and the nested cursor.
      if (name === readTool.name) {
        const { id, offset, bytes, content, nextOffset } = evidence.read(
          args as Parameters<ReviewEvidence['read']>[0],
        )
        return JSON.stringify({ id, offset, bytes, content, nextOffset })
      }
      if (name === searchTool.name) {
        const { matches, nextCursor } = evidence.search(args as Parameters<ReviewEvidence['search']>[0])
        return JSON.stringify({
          matches: matches.map(({ id, offset, bytes }) => ({ id, offset, bytes })),
          nextCursor: nextCursor && { id: nextCursor.id, offset: nextCursor.offset },
        })
      }
      fail('INVALID_REQUEST')
    },
  })
}
