import { describe, expect, it } from 'vitest'
import { indexSourceText } from '@ih-neo/workspace-tools'

describe('indexSourceText', () => {
  const text = '\uFEFFa😀é\r\nb\r中\n'

  it('round-trips original byte offsets and UTF-16 positions through mixed line endings', () => {
    const index = indexSourceText(text)
    const positions = [
      [0, 1, 1],
      [3, 1, 2],
      [4, 1, 3],
      [8, 1, 5],
      [10, 1, 6],
      [12, 2, 1],
      [13, 2, 2],
      [14, 3, 1],
      [17, 3, 2],
      [18, 4, 1],
    ]
    for (const [byte, line, column] of positions) {
      expect(index.positionAtByte(byte)).toEqual({ line, column })
      expect(index.offsetAt(line, column)).toBe(byte)
    }
  })

  it('treats CRLF, LF and CR as single breaks even on empty lines', () => {
    const index = indexSourceText('\r\n\r\n\n\r')
    expect([0, 2, 4, 5, 6].map((byte) => index.positionAtByte(byte))).toEqual([
      { line: 1, column: 1 },
      { line: 2, column: 1 },
      { line: 3, column: 1 },
      { line: 4, column: 1 },
      { line: 5, column: 1 },
    ])
    expect(index.offsetAt(5, 1)).toBe(6)
  })

  it('reports the full byte span of a multi-line range and previews its first line', () => {
    const index = indexSourceText(text)
    expect(index.range({ line: 1, column: 3, endLine: 3, endColumn: 2 })).toEqual({
      line: 1,
      column: 3,
      endLine: 3,
      endColumn: 2,
      offset: 4,
      lineOffset: 0,
      matchBytes: 13,
      previewOffset: 0,
      preview: '\uFEFFa😀é',
    })
    expect(index.range({ line: 2, column: 1, endLine: 3, endColumn: 1 })).toEqual({
      line: 2,
      column: 1,
      endLine: 3,
      endColumn: 1,
      offset: 12,
      lineOffset: 12,
      matchBytes: 2,
      previewOffset: 12,
      preview: 'b',
    })
    const lineBreak = { line: 1, column: 6, endLine: 2, endColumn: 1 }
    expect(index.range(lineBreak)).toMatchObject({ offset: 10, matchBytes: 2, preview: '\uFEFFa😀é\r\n' })
    expect(index.range(lineBreak, 1)).toMatchObject({ previewOffset: 10, preview: '\r' })
  })

  it('supports zero-width ranges at EOF and in line content', () => {
    const origin = { line: 1, column: 1, endLine: 1, endColumn: 1 }
    const empty = indexSourceText('')
    expect(empty.positionAtByte(0)).toEqual({ line: 1, column: 1 })
    expect(empty.range(origin)).toEqual({
      ...origin,
      offset: 0,
      lineOffset: 0,
      matchBytes: 0,
      previewOffset: 0,
      preview: '',
    })
    const index = indexSourceText(text)
    expect(index.range({ line: 4, column: 1, endLine: 4, endColumn: 1 })).toMatchObject({
      offset: 18,
      lineOffset: 18,
      matchBytes: 0,
      previewOffset: 18,
      preview: '',
    })
    const point = { line: 1, column: 3, endLine: 1, endColumn: 3 }
    expect(index.range(point, 4)).toMatchObject({ offset: 4, matchBytes: 0, previewOffset: 4, preview: '😀' })
    expect(index.range(point, 0)).toMatchObject({ offset: 4, matchBytes: 0, previewOffset: 4, preview: '' })
    const lineEnd = { line: 1, column: 6, endLine: 1, endColumn: 6 }
    expect(index.range(lineEnd, 2)).toMatchObject({
      offset: 10,
      matchBytes: 0,
      previewOffset: 10,
      preview: '\r\n',
    })
  })

  it('preserves exact bytes in a bounded window and keeps the start scalar when it fits', () => {
    const prefix = '\uFEFF' + 'a'.repeat(10_000)
    const source = prefix + '😀é Z\t\0\uFEFF' + 'b'.repeat(10_000)
    const bytes = Buffer.from(source, 'utf8')
    const column = prefix.length + 1
    const coordinates = { line: 1, column, endLine: 1, endColumn: column + 7 }
    const index = indexSourceText(source)
    const offset = Buffer.byteLength(prefix)
    expect(index.range(coordinates, 7)).toMatchObject({ offset, previewOffset: offset - 1, preview: 'a😀é' })
    expect(index.range(coordinates, 4)).toMatchObject({ previewOffset: offset, preview: '😀' })
    expect(index.range(coordinates, 3)).toMatchObject({ previewOffset: offset - 1, preview: 'a' })
    for (const budget of [0, 1, 2, 3, 4, 5, 6, 7, 22, 384, 8192]) {
      const result = index.range(coordinates, budget)
      const preview = Buffer.from(result.preview, 'utf8')
      expect(result.previewOffset).toBeLessThanOrEqual(offset)
      expect(result.previewOffset + preview.length).toBeGreaterThanOrEqual(offset + (budget >= 4 ? 4 : 0))
      expect(preview.length).toBeLessThanOrEqual(budget)
      expect(
        preview.equals(bytes.subarray(result.previewOffset, result.previewOffset + preview.length)),
      ).toBe(true)
      expect(result.matchBytes).toBe(10)
    }
    expect(index.range(coordinates)).toEqual(index.range(coordinates, 384))
    expect(index.range(coordinates, 22).preview).toContain('😀é Z\t\0\uFEFF')
  })

  it('rounds both preview boundaries to whole scalars and shifts the window near line ends', () => {
    const wide = indexSourceText('é'.repeat(300) + '😀' + '中'.repeat(300))
    expect(wide.range({ line: 1, column: 301, endLine: 1, endColumn: 303 }, 8)).toMatchObject({
      previewOffset: 598,
      preview: 'é😀',
    })
    expect(wide.range({ line: 1, column: 301, endLine: 1, endColumn: 303 }, 7)).toMatchObject({
      previewOffset: 600,
      preview: '😀中',
    })
    const ascii = indexSourceText('0123456789'.repeat(100))
    const pointAt = (column) => ascii.range({ line: 1, column, endLine: 1, endColumn: column }, 5)
    expect(pointAt(1)).toMatchObject({ previewOffset: 0, preview: '01234' })
    expect(pointAt(1001)).toMatchObject({ previewOffset: 995, preview: '56789' })
  })

  it('rejects invalid input with stable error types and messages', () => {
    const index = indexSourceText(text)
    const point = { line: 1, column: 1, endLine: 1, endColumn: 1 }
    expect(() => indexSourceText(null)).toThrow(new TypeError('Source text must be a string.'))
    for (const malformed of ['\ud800', 'a\udc00', '\ud800\ud800\udc00', '😀\udfff', '\ud800\n']) {
      expect(() => indexSourceText(malformed)).toThrow(
        new RangeError('Source text contains an unpaired surrogate.'),
      )
    }
    for (const offset of [-1, 19, 1.5, NaN, Infinity, '3', null]) {
      expect(() => index.positionAtByte(offset)).toThrow(
        new RangeError('Byte offset is out of bounds or is not an integer.'),
      )
    }
    for (const offset of [1, 2, 5, 6, 7, 9, 15, 16]) {
      expect(() => index.positionAtByte(offset)).toThrow(new RangeError('Byte offset splits a UTF-8 scalar.'))
    }
    expect(() => index.positionAtByte(11)).toThrow(new RangeError('Byte offset splits a CRLF line break.'))
    for (const value of [0, -1, 1.5, NaN, Infinity, '1', null]) {
      expect(() => index.offsetAt(value, 1)).toThrow(
        new RangeError('Line is out of bounds or is not an integer.'),
      )
      expect(() => index.offsetAt(1, value)).toThrow(
        new RangeError('Column is out of bounds or is not an integer.'),
      )
    }
    expect(() => index.offsetAt(5, 1)).toThrow(new RangeError('Line is out of bounds or is not an integer.'))
    expect(() => index.offsetAt(1, 7)).toThrow(
      new RangeError('Column is out of bounds or is not an integer.'),
    )
    expect(() => index.offsetAt(1, 4)).toThrow(new RangeError('Column splits a UTF-16 scalar.'))
    expect(() => index.range(undefined)).toThrow(new TypeError('Range coordinates must be an object.'))
    expect(() => index.range({ ...point, endColumn: 4 })).toThrow(
      new RangeError('Column splits a UTF-16 scalar.'),
    )
    expect(() => index.range({ ...point, line: 2 })).toThrow(new RangeError('Range end precedes its start.'))
    expect(() => index.range({ ...point, column: 2 })).toThrow(
      new RangeError('Range end precedes its start.'),
    )
    for (const budget of [-1, 8193, 1.5, NaN, Infinity, '4', null]) {
      expect(() => index.range(point, budget)).toThrow(
        new RangeError('Preview budget must be an integer from 0 to 8192.'),
      )
    }
  })

  it('leaves input coordinates and other calls unchanged', () => {
    const index = indexSourceText(text)
    const original = { line: 1, column: 3, endLine: 1, endColumn: 5 }
    const coordinates = Object.freeze({ ...original })
    const first = index.range(coordinates)
    first.offset = -1
    first.preview = ''
    expect(index.range(coordinates)).toMatchObject({ ...original, offset: 4, preview: '\uFEFFa😀é' })
    expect(coordinates).toEqual(original)
    expect(indexSourceText('😀').offsetAt(1, 1)).toBe(0)
    expect(index.offsetAt(1, 3)).toBe(4)
  })

  it('reuses one index for thousands of matches spread across a long single line', () => {
    const groups = 500_000
    const index = indexSourceText('xé😀'.repeat(groups))
    for (let group = 0; group < groups; group += 31) {
      const column = group * 4 + 3
      const offset = group * 7 + 3
      const result = index.range({ line: 1, column, endLine: 1, endColumn: column + 2 }, 4)
      if (
        result.offset !== offset ||
        result.matchBytes !== 4 ||
        result.preview !== '😀' ||
        result.previewOffset !== offset
      )
        throw Error('Unexpected evidence for group ' + group)
      const position = index.positionAtByte(offset)
      if (position.line !== 1 || position.column !== column)
        throw Error('Unexpected position for group ' + group)
    }
    expect(index.offsetAt(1, groups * 4 + 1)).toBe(groups * 7)
  })
})
