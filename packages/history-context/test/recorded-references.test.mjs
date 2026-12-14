import { describe, expect, it } from 'vitest'
import { decodeRecordedSource, recordedExcerpt } from '@ih-neo/history-context'

const id = 'a'.repeat(64)
const version = 'b'.repeat(64)
const revision = 'c'.repeat(40)
const blob = 'd'.repeat(40)
const cursorAt = (start, digest = id) => 'r1.' + start + '.' + digest
const query = {
  path: 'src/query.ts',
  version,
  line: 1,
  column: 1,
  offset: 0,
  includeDeclaration: false,
}
const hit = {
  path: 'src/hit.ts',
  version,
  line: 3,
  column: 4,
  endLine: 3,
  endColumn: 7,
  lineOffset: 20,
  offset: 26,
  matchBytes: 3,
  previewOffset: 20,
  preview: 'é💡ref\r\n',
}

function decode(page = {}, args = { path: query.path, line: 1, column: 1 }, input = {}) {
  return decodeRecordedSource({
    tool: 'find_references',
    argumentsJson: JSON.stringify(args),
    content: JSON.stringify({
      kind: 'symbol-references',
      schema: 1,
      status: 'completed',
      id,
      source: 'workspace',
      engine: 'lsp',
      query,
      total: 1,
      start: 0,
      cursor: null,
      nextCursor: null,
      matches: [hit],
      ...page,
    }),
    proposal: false,
    platform: 'posix',
    ...input,
  })
}

describe('recorded reference pages', () => {
  it('keeps page metadata and whitelists the observed query and hit fields', () => {
    expect(
      decode({
        total: 2,
        nextCursor: cursorAt(1),
        query: { ...query, currentPath: '/untrusted', extra: 'synthetic' },
        matches: [{ ...hit, source: 'proposal', index: 42 }],
      }),
    ).toStrictEqual({
      kind: 'references',
      source: 'workspace',
      id,
      engine: 'lsp',
      query,
      total: 2,
      start: 0,
      cursor: null,
      nextCursor: cursorAt(1),
      items: [{ ...hit, source: 'workspace', tool: 'find_references', index: 0 }],
      note: { pattern: query.path, empty: false, omitted: false, continued: true },
    })
  })

  it('accepts a proposal offset query and preserves revision and normalized paths', () => {
    const recordedQuery = {
      ...query,
      path: 'src\\query.ts',
      version: blob,
      includeDeclaration: true,
      instanceId: 'instance',
      project: 'project',
    }
    const source = decode(
      {
        source: 'proposal',
        revision,
        engine: 'typescript',
        query: recordedQuery,
        matches: [{ ...hit, path: './src/hit.ts', version: blob }],
      },
      {
        path: recordedQuery.path,
        offset: 0,
        version: blob,
        revision,
        includeDeclaration: true,
        instanceId: 'instance',
        project: 'project',
      },
      { platform: 'win32', proposal: true },
    )
    expect(source?.query).toStrictEqual({ ...recordedQuery, currentPath: 'src/query.ts' })
    expect(source?.items[0]).toMatchObject({
      source: 'proposal',
      revision,
      version: blob,
      path: './src/hit.ts',
      currentPath: 'src/hit.ts',
    })
    expect(source?.revision).toBe(revision)
    expect(source?.engine).toBe('typescript')
    expect(source?.note).toBeUndefined()
  })

  it('binds read requests to both the id and cursor and resets item indices on each page', () => {
    const input = { tool: 'read_references' }
    const page = { start: 3, total: 4, cursor: cursorAt(3) }
    const source = decode(page, { id, cursor: cursorAt(3) }, input)
    expect(source?.items[0]).toMatchObject({ index: 0, tool: 'read_references' })
    expect(source?.nextCursor).toBeNull()
    expect(source?.note).toBeUndefined()
    expect(decode({}, { id }, input)?.cursor).toBeNull()
    expect(decode({}, { id, cursor: null }, input)?.cursor).toBeNull()
    expect(decode(page, { id }, input)).toBeUndefined()
    expect(decode(page, { id, cursor: cursorAt(2) }, input)).toBeUndefined()
    expect(decode(page, { id: version, cursor: page.cursor }, input)).toBeUndefined()
    expect(decode(page)).toBeUndefined()
  })

  it('keeps empty first pages and accepts pages with up to 50 matches', () => {
    expect(decode({ total: 0, matches: [] })?.note).toStrictEqual({
      pattern: query.path,
      empty: true,
      omitted: false,
      continued: false,
    })
    const matches = Array.from({ length: 50 }, () => hit)
    expect(decode({ matches, total: 51, nextCursor: cursorAt(50) })?.items[49]?.index).toBe(49)
    expect(decode({ matches: [...matches, hit], total: 51 })).toBeUndefined()
  })

  it.each([
    { kind: undefined },
    { schema: '1' },
    { status: 'running' },
    { status: undefined },
    { id: 'A'.repeat(64) },
    { id: id + '\n' },
    { source: undefined },
    { source: 'proposal', revision },
    { revision },
    { engine: 'unknown' },
    { total: -1 },
    { total: 1.5 },
    { total: Number.MAX_SAFE_INTEGER + 1 },
    { start: -1 },
    { start: 2 },
    { start: 1 },
    { start: Number.MAX_SAFE_INTEGER, total: Number.MAX_SAFE_INTEGER },
    { total: 0 },
    { total: 2 },
    { total: 2, nextCursor: cursorAt(1, version) },
    { total: 2, nextCursor: cursorAt(2) },
    { total: 2, nextCursor: cursorAt('01') },
    { total: 2, nextCursor: cursorAt(0) },
    { total: 2, matches: [], nextCursor: cursorAt(1) },
    { cursor: undefined },
    { nextCursor: undefined },
    { nextCursor: cursorAt(1) },
    { matches: null },
  ])('rejects an invalid host field in %j', (fields) => {
    expect(decode(fields)).toBeUndefined()
  })

  it('rejects malformed read cursors even when the request repeats them', () => {
    for (const cursor of [null, cursorAt('03'), cursorAt(2), cursorAt(3, version), cursorAt(3) + '\n']) {
      expect(
        decode({ start: 3, total: 4, cursor }, { id, cursor }, { tool: 'read_references' }),
      ).toBeUndefined()
    }
    const start = Number.MAX_SAFE_INTEGER - 1
    expect(
      decode(
        { start, total: Number.MAX_SAFE_INTEGER, cursor: cursorAt(start) },
        { id, cursor: cursorAt(start) },
        { tool: 'read_references' },
      )?.items,
    ).toHaveLength(1)
  })

  it.each([
    {},
    { line: 1 },
    { column: 1 },
    { line: 1, column: 2 },
    { offset: null },
    { offset: 1 },
    { line: 1, column: 1, offset: 1 },
    { offset: 0, path: './src/query.ts' },
    { offset: 0, version: id },
    { offset: 0, revision },
    { offset: 0, includeDeclaration: null },
    { offset: 0, includeDeclaration: true },
    { offset: 0, instanceId: 'other' },
    { offset: 0, project: 'other' },
  ])('rejects unbound find arguments %j', (args) => {
    expect(decode({}, { path: query.path, ...args })).toBeUndefined()
  })

  it('requires an explicit includeDeclaration opt-in and a proposal revision', () => {
    const args = { path: query.path, offset: 0 }
    expect(decode({ query: { ...query, includeDeclaration: true } }, args)).toBeUndefined()
    expect(decode({ source: 'proposal' }, args, { proposal: true })).toBeUndefined()
    expect(decode({ source: 'proposal', revision: 'x' }, args, { proposal: true })).toBeUndefined()
  })

  it.each([
    { path: '../file' },
    { path: 'src/name:stream' },
    { path: 'src/\ud800' },
    { version: blob },
    { line: 0 },
    { column: Number.MAX_SAFE_INTEGER + 1 },
    { offset: -1 },
    { includeDeclaration: 0 },
    { project: 1 },
    { project: '\u0000' },
    { instanceId: null },
  ])('rejects malformed query data %j on read pages too', (fields) => {
    expect(decode({ query: { ...query, ...fields } }, { id }, { tool: 'read_references' })).toBeUndefined()
  })

  it.each([
    { path: 'C:\\file' },
    { path: 'src\\..\\..\\bad' },
    { path: 'src/NUL.txt' },
    { path: 'src/\nfilename' },
    { path: 'src/\ud800' },
    { version: blob },
    { line: 0 },
    { endLine: 2 },
    { endColumn: 0 },
    { endColumn: 3 },
    { endColumn: 4 },
    { column: 2 },
    { endColumn: 6 },
    { lineOffset: 21 },
    { lineOffset: 27 },
    { previewOffset: -1 },
    { previewOffset: 27 },
    { offset: 30 },
    { offset: 24 },
    { matchBytes: -1 },
    { matchBytes: Number.MAX_SAFE_INTEGER },
    { offset: Number.MAX_SAFE_INTEGER, previewOffset: Number.MAX_SAFE_INTEGER },
    { preview: '\udc00' },
    { preview: '💡'.repeat(2049) },
  ])('rejects invalid hits %j without returning a partial page', (fields) => {
    expect(
      decode({ total: 2, matches: [hit, { ...hit, ...fields }] }, undefined, { platform: 'win32' }),
    ).toBeUndefined()
  })

  it('rejects a match end inside a UTF-8 scalar and accepts a match that extends beyond the preview', () => {
    const emoji = { ...hit, offset: 22, column: 2, endColumn: 4, matchBytes: 4 }
    expect(decode({ matches: [emoji] })?.items[0]?.matchBytes).toBe(4)
    expect(decode({ matches: [{ ...emoji, matchBytes: 3 }] })).toBeUndefined()
    expect(decode({ matches: [{ ...hit, previewOffset: 26, preview: 'r' }] })?.items[0]?.preview).toBe('r')
  })

  it('checks the UTF-16 end column of a multiline match when its end is captured', () => {
    const range = { ...hit, preview: hit.preview + '💡', endLine: 4, endColumn: 3, matchBytes: 9 }
    expect(decode({ matches: [range] })?.items[0]).toMatchObject(range)
    expect(decode({ matches: [{ ...range, endColumn: 2 }] })).toBeUndefined()
    expect(decode({ matches: [{ ...range, endLine: 5 }] })).toBeUndefined()
  })

  it('rejects running acknowledgments even when they carry evidence-shaped fields', () => {
    expect(decode({ status: 'running' }, { id }, { tool: 'read_references' })).toBeUndefined()
    expect(
      decodeRecordedSource({
        tool: 'read_file',
        argumentsJson: JSON.stringify({ path: query.path }),
        content: JSON.stringify({
          status: 'running',
          path: query.path,
          version,
          offset: 0,
          totalBytes: 0,
          content: '',
        }),
        proposal: false,
      }),
    ).toBeUndefined()
  })

  it('allows zero-length ranges at a covered scalar boundary, including EOF', () => {
    const zero = {
      ...hit,
      preview: 'é💡',
      offset: 26,
      column: 4,
      endColumn: 4,
      matchBytes: 0,
    }
    expect(decode({ matches: [zero] })?.items[0]?.matchBytes).toBe(0)
    const empty = { ...zero, previewOffset: 26, preview: '' }
    expect(recordedExcerpt(decode({ matches: [empty] }), { index: 0 })).toStrictEqual({
      index: 0,
      offset: 26,
      text: '',
      bytes: 0,
      complete: true,
    })
    expect(decode({ matches: [{ ...zero, offset: 25 }] })).toBeUndefined()
    expect(decode({ matches: [{ ...zero, offset: 27 }] })).toBeUndefined()
  })
})

describe('recorded reference excerpts', () => {
  it('returns the exact preview at its absolute byte offset with a scalar-safe budget', () => {
    const source = decode()
    expect(recordedExcerpt(source, { index: 0 })).toStrictEqual({
      index: 0,
      offset: hit.previewOffset,
      bytes: 11,
      text: hit.preview,
      complete: true,
    })
    expect(recordedExcerpt(source, { index: 0 }, 5)).toStrictEqual({
      index: 0,
      offset: hit.previewOffset,
      bytes: 2,
      text: 'é',
      complete: false,
    })
    expect(recordedExcerpt(source, { index: 0, offset: hit.previewOffset })).toBeUndefined()
    expect(recordedExcerpt(source, { index: 0, bytes: 2 })).toBeUndefined()
    expect(recordedExcerpt(source, { index: 1 })).toBeUndefined()
  })

  it('accepts an exact 8192-byte preview and caps output without splitting scalars', () => {
    const preview = '💡'.repeat(2048)
    const source = decode({
      matches: [{ ...hit, preview, offset: 20, column: 1, endColumn: 3, matchBytes: 4 }],
    })
    expect(recordedExcerpt(source, { index: 0 })?.bytes).toBe(2048)
    expect(recordedExcerpt(source, { index: 0 }, 8191)?.bytes).toBe(8188)
    expect(recordedExcerpt(source, { index: 0 }, 10000)).toMatchObject({ text: preview, complete: true })
  })
})
