import { Buffer } from 'node:buffer'
import { describe, expect, it } from 'vitest'
import { decodeRecordedSource, recordedExcerpt } from '@ih-neo/history-context'

const version = 'a'.repeat(64)
const blob = 'b'.repeat(40)
const revision = 'c'.repeat(40)
const pattern = 'needle'

function readInput(text = 'first\r\n', result = {}, args = {}, input = {}) {
  const data = {
    path: 'src/file.ts',
    version,
    offset: 0,
    content: text,
    totalBytes: Buffer.byteLength(text),
    ...result,
  }
  return {
    tool: 'read_file',
    argumentsJson: JSON.stringify({ path: data.path, offset: data.offset, ...args }),
    content: JSON.stringify(data),
    proposal: false,
    ...input,
  }
}

function hit(fields = {}) {
  return {
    path: 'src/file.ts',
    version,
    line: 3,
    column: 8,
    lineOffset: 20,
    offset: 27,
    matchBytes: 6,
    preview: 'before needle after',
    ...fields,
  }
}

function searchInput(matches = [hit()], result = {}, args = {}, input = {}) {
  return {
    tool: 'search_text',
    argumentsJson: JSON.stringify({ pattern, ...args }),
    content: JSON.stringify({ source: 'workspace', matches, ...result }),
    proposal: false,
    ...input,
  }
}

describe('decodeRecordedSource', () => {
  it('preserves the native workspace read shape, offsets, original spelling, and CRLF', () => {
    const input = readInput('é\r\n💡', {
      path: './src//scratch/../file.ts',
      offset: 11,
      totalBytes: 30,
      nextOffset: 19,
      receipt: 'caller must inject this',
    })
    expect(decodeRecordedSource(input)).toStrictEqual({
      kind: 'read',
      items: [
        {
          source: 'workspace',
          tool: 'read_file',
          path: './src//scratch/../file.ts',
          currentPath: 'src/file.ts',
          version,
          index: 0,
          offset: 11,
          totalBytes: 30,
          bytes: 8,
        },
      ],
      content: 'é\r\n💡',
      nextOffset: 19,
    })
  })

  it('accepts bound proposal read versions, optional request coordinates, and empty content', () => {
    const input = readInput(
      '',
      { source: 'proposal', revision, version: blob },
      {
        revision,
        version: blob,
        offset: undefined,
      },
      { proposal: true },
    )
    expect(decodeRecordedSource(input)).toStrictEqual({
      kind: 'read',
      items: [
        {
          source: 'proposal',
          revision,
          tool: 'read_file',
          path: 'src/file.ts',
          version: blob,
          index: 0,
          offset: 0,
          totalBytes: 0,
          bytes: 0,
        },
      ],
      content: '',
      nextOffset: undefined,
    })
    expect(decodeRecordedSource(readInput('', { revision }, {}, { proposal: true }))).toBeDefined()
    expect(decodeRecordedSource(readInput('', {}, { offset: null }))).toBeDefined()
  })

  it.each([
    ['win32', 'src\\folder\\..\\file.ts', 'src/file.ts'],
    ['posix', 'src\\folder\\..\\file.ts', null],
    ['posix', '..\\file.ts', null],
    ['posix', './src/name:part.ts', null],
    ['posix', 'src/tab\tfile.ts', null],
    ['win32', 'src/名字.ts', undefined],
  ])('preserves %s path %j and reports currentPath %j', (platform, path, currentPath) => {
    const decoded = decodeRecordedSource(readInput('x', { path }, {}, { platform }))
    expect(decoded?.items[0].path).toBe(path)
    expect(decoded?.items[0].currentPath).toBe(currentPath)
    expect(Object.hasOwn(decoded.items[0], 'currentPath')).toBe(currentPath !== undefined)
  })

  it.each([
    '/etc/file',
    '\\rooted',
    'C:\\file',
    'c:file',
    '\\\\host\\share',
    '../x',
    'src/../..',
    '.',
    '',
    'a\0b',
  ])('rejects invalid relative name %j on both platforms', (path) => {
    for (const platform of ['win32', 'posix']) {
      expect(decodeRecordedSource(readInput('x', { path }, {}, { platform }))).toBeUndefined()
      expect(decodeRecordedSource(searchInput([hit({ path })], {}, {}, { platform }))).toBeUndefined()
    }
  })

  it('rejects mixed-separator traversal on Windows', () => {
    expect(
      decodeRecordedSource(readInput('x', { path: 'src/..\\../file' }, {}, { platform: 'win32' })),
    ).toBeUndefined()
  })

  it('preserves native search items, positions, and omission and continuation flags on matched pages', () => {
    const first = hit({ version: blob, receipt: 'untrusted' })
    const second = hit({ path: 'src\\other.ts', offset: 20, column: 1, matchBytes: 0, preview: '' })
    expect(
      decodeRecordedSource(
        searchInput(
          [first, second],
          {
            source: 'proposal',
            revision,
            skipped: { invalidUtf8: 2 },
            nextCursor: 'synthetic-next',
          },
          {},
          { proposal: true, platform: 'win32' },
        ),
      ),
    ).toStrictEqual({
      kind: 'search',
      items: [
        { ...hit({ version: blob }), source: 'proposal', tool: 'search_text', revision, index: 0 },
        {
          ...second,
          source: 'proposal',
          tool: 'search_text',
          revision,
          index: 1,
          currentPath: 'src/other.ts',
        },
      ],
      note: { pattern, empty: false, omitted: true, continued: true },
    })
    expect(decodeRecordedSource(searchInput([hit({ version: blob })])).items[0].version).toBe(blob)
  })

  it('keeps empty search pages and reports each native note trigger independently', () => {
    expect(decodeRecordedSource(searchInput([], { nextCursor: null }))).toStrictEqual({
      kind: 'search',
      items: [],
      note: { pattern, empty: true, omitted: false, continued: false },
    })
    const decodeNote = (result) => decodeRecordedSource(searchInput([hit()], result)).note
    expect(decodeNote({ nextCursor: 'synthetic-next' })).toStrictEqual({
      pattern,
      empty: false,
      omitted: false,
      continued: true,
    })
    for (const result of [{ skipped: { binary: 1 } }, { skippedNames: 1 }, { unreadableDirectories: 1 }]) {
      expect(decodeNote(result)).toStrictEqual({ pattern, empty: false, omitted: true, continued: false })
    }
    expect(
      decodeNote({ skipped: { binary: 0, negative: -1, fractional: 1.5 }, nextCursor: null }),
    ).toBeUndefined()
  })

  it('rejects malformed JSON, unsupported tools, and invalid read receipts', () => {
    for (const input of [
      { ...readInput(), argumentsJson: '{' },
      { ...readInput(), argumentsJson: 'null' },
      { ...readInput(), content: 'null' },
      { ...readInput(), content: '[]' },
      { ...readInput(), content: 'bad JSON' },
      { ...readInput(), tool: 'list_files' },
      readInput('x', {}, { path: './src/file.ts' }),
      readInput('x', {}, { offset: 1 }),
      readInput('x', {}, { version: 'd'.repeat(64) }),
      readInput('x', {}, { revision }),
      readInput('x', { source: 'proposal' }),
      readInput('x', { revision }),
      readInput('x', { version: blob }),
      readInput('x', { version: 'A'.repeat(64) }),
      readInput('x', { version: version + '\n' }),
      readInput('x', { offset: -1 }),
      readInput('x', { offset: 0.5 }),
      readInput('x', { offset: '0' }),
      readInput('x', { totalBytes: -1 }),
      readInput('x', { totalBytes: Number.MAX_SAFE_INTEGER + 1 }),
      readInput('é', { totalBytes: 1 }),
      readInput('é', { totalBytes: 3 }, {}),
      readInput('é', { totalBytes: 3, nextOffset: 1 }),
      readInput('é', { nextOffset: null }),
      readInput('é', { nextOffset: 2 }),
      readInput('x'.repeat(65537)),
      readInput('\ud800'),
      readInput('x', {}, {}, { proposal: true }),
      readInput('x', { revision }, { revision: blob }, { proposal: true }),
    ])
      expect(decodeRecordedSource(input)).toBeUndefined()
    expect(decodeRecordedSource(readInput('x'.repeat(65536)))?.items[0].bytes).toBe(65536)
  })

  it('rejects invalid search receipts and never returns a partial match list', () => {
    for (const input of [
      searchInput(null),
      searchInput([hit()], { source: undefined }),
      searchInput([hit()], { source: 'proposal', revision }, {}, { proposal: false }),
      searchInput([hit()], { source: 'proposal', revision: 'bogus' }, {}, { proposal: true }),
      searchInput([hit()], {}, { pattern: 42 }),
      searchInput(Array.from({ length: 101 }, () => hit())),
      ...[
        null,
        hit({ version: 'bad' }),
        hit({ line: 0 }),
        hit({ column: 1.5 }),
        hit({ lineOffset: -1 }),
        hit({ offset: 19 }),
        hit({ offset: Number.MAX_SAFE_INTEGER + 1 }),
        hit({ matchBytes: -1 }),
        hit({ preview: null }),
        hit({ preview: '\udc00' }),
      ].map((invalid) => searchInput([hit(), invalid])),
    ])
      expect(decodeRecordedSource(input)).toBeUndefined()
    expect(decodeRecordedSource(searchInput(Array.from({ length: 100 }, () => hit())))?.items).toHaveLength(
      100,
    )
  })
})

describe('recordedExcerpt', () => {
  it('uses absolute UTF-8 byte offsets and preserves supplementary scalars and line endings', () => {
    const source = decodeRecordedSource(
      readInput('Aé💡\r\nZ', { offset: 10, totalBytes: 40, nextOffset: 20 }),
    )
    expect(recordedExcerpt(source, { index: 0 })).toStrictEqual({
      index: 0,
      offset: 10,
      bytes: 10,
      text: 'Aé💡\r\nZ',
      complete: true,
    })
    expect(recordedExcerpt(source, { index: 0, offset: 13, bytes: 6 })).toStrictEqual({
      index: 0,
      offset: 13,
      bytes: 6,
      text: '💡\r\n',
      complete: true,
    })
    expect(recordedExcerpt(source, { index: 0, offset: 18 })).toStrictEqual({
      index: 0,
      offset: 18,
      bytes: 2,
      text: '\nZ',
      complete: true,
    })
    expect(recordedExcerpt(source, { index: 0, offset: 13, bytes: 6 }, 3)).toStrictEqual({
      index: 0,
      offset: 13,
      bytes: 0,
      text: '',
      complete: false,
    })
    expect(recordedExcerpt(source, { index: 0, offset: 13, bytes: 6 }, 5)).toStrictEqual({
      index: 0,
      offset: 13,
      bytes: 5,
      text: '💡\r',
      complete: false,
    })
  })

  it('requires a recorded index and valid explicit endpoints even when the cap lands earlier', () => {
    const source = decodeRecordedSource(readInput('Aé💡', { offset: 10, totalBytes: 17 }))
    for (const selector of [
      {},
      { index: 1 },
      { index: -1 },
      { index: '0' },
      { index: 0, offset: 9 },
      { index: 0, offset: 18 },
      { index: 0, offset: null },
      { index: 0, offset: 12 },
      { index: 0, offset: 14, bytes: 0 },
      { index: 0, bytes: 2 },
      { index: 0, bytes: 4 },
      { index: 0, bytes: 8 },
      { index: 0, bytes: -1 },
      { index: 0, bytes: 1.5 },
    ])
      expect(recordedExcerpt(source, selector, 1)).toBeUndefined()
    expect(recordedExcerpt(undefined, { index: 0 })).toBeUndefined()
    expect(recordedExcerpt(source, { index: 0 }, -1)).toBeUndefined()
    expect(recordedExcerpt(source, { index: 0 }, 1.5)).toBeUndefined()
    expect(recordedExcerpt(source, { index: 0, offset: 17, bytes: 0 }, 0)).toStrictEqual({
      index: 0,
      offset: 17,
      bytes: 0,
      text: '',
      complete: true,
    })
  })

  it('preserves an empty read and a literal UTF-8 BOM', () => {
    const empty = decodeRecordedSource(readInput('', { offset: 7, totalBytes: 7 }))
    expect(recordedExcerpt(empty, { index: 0 })).toStrictEqual({
      index: 0,
      offset: 7,
      bytes: 0,
      text: '',
      complete: true,
    })
    const bom = decodeRecordedSource(readInput('\ufeffabc'))
    expect(recordedExcerpt(bom, { index: 0, bytes: 3 })?.text).toBe('\ufeff')
  })

  it('defaults to 2048 response bytes and clamps a large budget to 8192 at scalar boundaries', () => {
    const text = 'x'.repeat(2047) + '💡'.repeat(2000)
    const source = decodeRecordedSource(readInput(text))
    expect(recordedExcerpt(source, { index: 0 })).toStrictEqual({
      index: 0,
      offset: 0,
      bytes: 2047,
      text: 'x'.repeat(2047),
      complete: false,
    })
    expect(recordedExcerpt(source, { index: 0, bytes: Buffer.byteLength(text) }, 100_000)).toStrictEqual({
      index: 0,
      offset: 0,
      bytes: 8191,
      text: 'x'.repeat(2047) + '💡'.repeat(1536),
      complete: false,
    })
    expect(source.content).toBe(text)
  })

  it('returns a single observed preview with unknown file offset and bounds it by UTF-8 bytes', () => {
    const preview = '…💡needle\r\n'
    const source = decodeRecordedSource(searchInput([hit(), hit({ preview, offset: 110 })]))
    expect(recordedExcerpt(source, { index: 1 })).toStrictEqual({
      index: 1,
      offset: null,
      bytes: 15,
      text: preview,
      complete: true,
    })
    expect(recordedExcerpt(source, { index: 1 }, 6)).toStrictEqual({
      index: 1,
      offset: null,
      bytes: 3,
      text: '…',
      complete: false,
    })
    expect(recordedExcerpt(source, { index: 1, offset: 110 })).toBeUndefined()
    expect(recordedExcerpt(source, { index: 1, bytes: 2 })).toBeUndefined()
    expect(recordedExcerpt(source, { index: 2 })).toBeUndefined()
    expect(recordedExcerpt(decodeRecordedSource(searchInput([])), { index: 0 })).toBeUndefined()
  })
})
