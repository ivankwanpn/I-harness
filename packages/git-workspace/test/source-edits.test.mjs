import { Buffer } from 'node:buffer'
import { expect, it } from 'vitest'
import { applySourceTextChanges } from '../src/patch/source-edits.ts'

const bytes = (text) => Buffer.from(text, 'utf8')
const read = (value) => Buffer.from(value).toString('utf8')
const change = (line, column, endLine, endColumn, oldText, newText) => ({
  line,
  column,
  endLine,
  endColumn,
  oldText,
  newText,
})
const onLine = (column, oldText, newText) => change(1, column, 1, column + oldText.length, oldText, newText)

it('copies untouched bytes and reports offsets in the original view across mixed line endings', () => {
  const original = '\uFEFFα😀old\r\nβ\rkeep\nlast'
  const source = bytes(`!${original}?`).subarray(1, -1)
  const word = onLine(4, 'old', '新')
  const terminator = change(2, 2, 3, 1, '\r', '\r\n+')
  const end = change(4, 5, 4, 5, '', 'é')
  const input = Object.freeze([Object.freeze(end), Object.freeze(terminator), Object.freeze(word)])
  const result = applySourceTextChanges(source, input)

  expect(result.bytes).toEqual(new Uint8Array(bytes('\uFEFFα😀新\r\nβ\r\n+keep\nlasté')))
  expect(result.edits.map(({ offset, length }) => [offset, length])).toEqual([
    [9, 3],
    [16, 1],
    [26, 0],
  ])
  expect(result.edits[0]).toEqual({
    ...word,
    offset: 9,
    length: 3,
    before: 'α😀old\r\nβ\rkeep\nlast',
    after: 'α😀新\r\nβ\rkeep\nlast',
    clipped: false,
  })
  expect(read(source)).toBe(original)
  expect(input).toEqual([end, terminator, word])
})

it('ignores exactly one leading BOM and treats Unicode separators and combining marks as column content', () => {
  const source = bytes('\uFEFF\uFEFFa\u2028e\u0301\u2029z\n')
  const result = applySourceTextChanges(source, [
    change(2, 1, 2, 1, '', '!'),
    onLine(7, 'z', 'Z'),
    onLine(4, 'e\u0301', 'é'),
    onLine(1, '\uFEFF', ''),
  ])
  expect(read(result.bytes)).toBe('\uFEFFa\u2028é\u2029Z\n!')
  expect(result.edits.map(({ offset, length }) => [offset, length])).toEqual([
    [3, 3],
    [10, 3],
    [16, 1],
    [18, 0],
  ])
})

it('allows the first position in empty and BOM-only input and copies a source with no edits', () => {
  expect(read(applySourceTextChanges(new Uint8Array(), [onLine(1, '', '😀')]).bytes)).toBe('😀')
  const bom = bytes('\uFEFF')
  const inserted = applySourceTextChanges(bom, [onLine(1, '', 'text')])
  expect(read(inserted.bytes)).toBe('\uFEFFtext')
  expect(inserted.edits[0]).toMatchObject({ offset: 3, length: 0, before: '', after: 'text', clipped: false })

  const source = bytes('\r\n')
  const unchanged = applySourceTextChanges(source, [])
  expect(unchanged).toEqual({ bytes: new Uint8Array(source), edits: [] })
  unchanged.bytes[0] = 0
  expect(read(source)).toBe('\r\n')
})

it('sorts adjacent edits and boundary insertions and canonicalizes identical ranges', () => {
  const first = onLine(1, 'same', 'A')
  const second = onLine(5, 'same', 'B')
  const boundary = onLine(5, '', ':')
  const result = applySourceTextChanges(bytes('samesame'), [
    second,
    boundary,
    first,
    { ...first },
    { ...boundary },
  ])
  expect(read(result.bytes)).toBe('A:B')
  expect(result.edits.map(({ offset, length, after }) => [offset, length, after])).toEqual([
    [0, 4, 'Asame'],
    [4, 0, 'same:same'],
    [4, 4, 'sameB'],
  ])
})

it('matches a multi-line range including complete terminators and can replace it with an empty string', () => {
  const result = applySourceTextChanges(bytes('one\rtwo\r\nthree\nfour'), [
    change(1, 4, 4, 1, '\rtwo\r\nthree\n', ''),
  ])
  expect(read(result.bytes)).toBe('onefour')
  expect(result.edits[0]).toMatchObject({
    offset: 3,
    length: 12,
    before: 'one\rtwo\r\nthree\nfour',
    after: 'onefour',
    clipped: false,
  })
})

it('clips context without splitting a surrogate pair or CRLF and keeps large edits whole', () => {
  const left = 'x'.repeat(63)
  const right = 'y'.repeat(63)
  const oldText = 'old'.repeat(200)
  const newText = '🦊\r\n'.repeat(170)
  const source = bytes(`😀${left}${oldText}${right}\r\ntail`)
  const result = applySourceTextChanges(source, [onLine(3 + left.length, oldText, newText)])

  expect(read(result.bytes)).toBe(`😀${left}${newText}${right}\r\ntail`)
  expect(result.edits[0]).toMatchObject({
    offset: 4 + left.length,
    length: oldText.length,
    before: left + oldText + right,
    after: left + newText + right,
    clipped: true,
  })
})

it.each(
  [
    [0xe2, 0x82], // truncated sequence
    [0xc0, 0xaf], // overlong encoding
    [0xed, 0xa0, 0x80], // encoded surrogate
    [0xf4, 0x90, 0x80, 0x80], // beyond Unicode
    [0x61, 0, 0x62], // embedded NUL
    [0xff, 0xfe], // UTF-16 BOM
  ].map((data) => [data]),
)('rejects invalid source bytes %j even with no changes', (data) => {
  expect(() => applySourceTextChanges(Uint8Array.from(data), [])).toThrow(TypeError)
})

it.each([
  [onLine(0, '', 'x'), /positive safe integers/],
  [onLine(1.5, '', 'x'), /positive safe integers/],
  [onLine(2 ** 53, '', 'x'), /positive safe integers/],
  [change(1, 2, 1, 1, '', 'x'), /end precedes/],
  [change(3, 1, 3, 1, '', 'x'), /line is outside/],
  [onLine(5, '', 'x'), /column is outside/],
  [onLine(2, '', 'x'), /splits a surrogate pair/],
  [change(1, 1, 1, 2, '', 'x'), /splits a surrogate pair/],
  [onLine(3, 'b', '\ud800'), /well-formed Unicode/],
  [onLine(3, '\udc00', 'x'), /well-formed Unicode/],
  [onLine(3, 'b', 'x\0'), /without NUL/],
  [onLine(3, 'b', 7), /well-formed Unicode/],
  [onLine(3, 'z', 'x'), /oldText does not match/],
  [change(1, 3, 2, 1, 'b', 'x'), /oldText does not match/],
  [change(1, 3, 2, 1, 'b\n', 'x'), /oldText does not match/],
])('rejects invalid or stale range %j', (edit, error) => {
  expect(() => applySourceTextChanges(bytes('😀b\r\nnext'), [edit])).toThrow(error)
})

it('rejects overlaps, contradictory duplicates, and a late stale edit without touching the source', () => {
  const source = bytes('abcdef')
  const first = onLine(1, 'abc', 'ABC')
  for (const [edits, error] of [
    [[first, onLine(3, 'cd', 'CD')], /overlap/],
    [[first, onLine(2, '', '!')], /overlap/],
    [[first, onLine(1, 'a', 'A')], /overlap/],
    [[first, onLine(1, 'abc', 'xyz')], /contradictory/i],
    [[first, onLine(1, 'abd', 'ABC')], /contradictory/i],
    [[onLine(4, '', '!'), onLine(4, '', '?')], /contradictory/i],
    [[first, onLine(5, 'z', '!')], /oldText does not match/],
  ]) {
    expect(() => applySourceTextChanges(source, edits)).toThrow(error)
    expect(read(source)).toBe('abcdef')
  }
})

it('maps many unsorted edits on one long line while leaving gaps byte-identical', () => {
  const count = 6000
  const gap = 'é'.repeat(127) + '😀'
  const block = gap + 'b'
  const source = bytes(block.repeat(count))
  const edits = Array.from({ length: count }, (_, i) =>
    onLine(i * block.length + gap.length + 1, 'b', '新'),
  ).reverse()
  const result = applySourceTextChanges(source, edits)
  expect(read(result.bytes)).toBe((gap + '新').repeat(count))
  expect(result.edits).toHaveLength(count)
  expect(result.edits[0].offset).toBe(Buffer.byteLength(gap))
  expect(result.edits.at(-1).offset).toBe(source.length - 1)
})
