export interface SourceRange {
  line: number
  column: number
  endLine: number
  endColumn: number
}
export interface SourceTextIndex {
  positionAtByte(offset: number): { line: number; column: number }
  offsetAt(line: number, column: number): number
  range(position: SourceRange, previewBytes?: number): SourceRange & {
    offset: number
    lineOffset: number
    matchBytes: number
    previewOffset: number
    preview: string
  }
}

const CHECKPOINT_INTERVAL = 128
const DEFAULT_PREVIEW_BYTES = 384
const MAX_PREVIEW_BYTES = 8192

function scalarBytes(codePoint: number): number {
  if (codePoint <= 0x7f) return 1
  if (codePoint <= 0x7ff) return 2
  return codePoint <= 0xffff ? 3 : 4
}

// All index tables start at zero, and callers pass a nonnegative target.
function floorIndex(values: readonly number[], target: number): number {
  let low = 0
  let high = values.length
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2)
    if (values[middle]! <= target) low = middle
    else high = middle
  }
  return low
}

export function indexSourceText(text: string): SourceTextIndex {
  if (typeof text !== 'string') throw new TypeError('Source text must be a string.')

  const lineStarts = [0]
  const checkpointIndices = [0]
  const checkpointBytes = [0]
  let totalBytes = 0
  let nextCheckpoint = CHECKPOINT_INTERVAL
  for (let index = 0; index < text.length; ) {
    const codePoint = text.codePointAt(index)!
    if (codePoint >= 0xd800 && codePoint <= 0xdfff)
      throw new RangeError('Source text contains an unpaired surrogate.')

    index += codePoint > 0xffff ? 2 : 1
    totalBytes += scalarBytes(codePoint)
    if (codePoint === 0x0a || (codePoint === 0x0d && text.charCodeAt(index) !== 0x0a)) lineStarts.push(index)
    if (index >= nextCheckpoint) {
      checkpointIndices.push(index)
      checkpointBytes.push(totalBytes)
      nextCheckpoint = index + CHECKPOINT_INTERVAL
    }
  }

  function lineEnd(lineIndex: number): number {
    const next = lineStarts[lineIndex + 1]
    if (next === undefined) return text.length
    const crlf = text.charCodeAt(next - 1) === 0x0a && text.charCodeAt(next - 2) === 0x0d
    return next - (crlf ? 2 : 1)
  }

  function byteAtIndex(target: number): number {
    const checkpoint = floorIndex(checkpointIndices, target)
    let index = checkpointIndices[checkpoint]!
    let byte = checkpointBytes[checkpoint]!
    while (index < target) {
      const codePoint = text.codePointAt(index)!
      index += codePoint > 0xffff ? 2 : 1
      byte += scalarBytes(codePoint)
    }
    return byte
  }

  function boundaryAtByte(target: number) {
    const checkpoint = floorIndex(checkpointBytes, target)
    let index = checkpointIndices[checkpoint]!
    let byte = checkpointBytes[checkpoint]!
    while (byte < target) {
      const codePoint = text.codePointAt(index)!
      const next = byte + scalarBytes(codePoint)
      if (next > target) break
      index += codePoint > 0xffff ? 2 : 1
      byte = next
    }
    return { index, byte }
  }

  function positionAtByte(offset: number) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > totalBytes)
      throw new RangeError('Byte offset is out of bounds or is not an integer.')
    const { index, byte } = boundaryAtByte(offset)
    if (byte !== offset) throw new RangeError('Byte offset splits a UTF-8 scalar.')
    const lineIndex = floorIndex(lineStarts, index)
    if (index > lineEnd(lineIndex)) throw new RangeError('Byte offset splits a CRLF line break.')
    return { line: lineIndex + 1, column: index - lineStarts[lineIndex]! + 1 }
  }

  function indexAt(line: number, column: number): number {
    if (!Number.isSafeInteger(line) || line < 1 || line > lineStarts.length)
      throw new RangeError('Line is out of bounds or is not an integer.')
    const start = lineStarts[line - 1]!
    if (!Number.isSafeInteger(column) || column < 1 || column > lineEnd(line - 1) - start + 1)
      throw new RangeError('Column is out of bounds or is not an integer.')
    const index = start + column - 1
    // Source validation guarantees that any low surrogate is preceded by its high surrogate.
    const codeUnit = text.charCodeAt(index)
    if (codeUnit >= 0xdc00 && codeUnit <= 0xdfff) throw new RangeError('Column splits a UTF-16 scalar.')
    return index
  }

  function offsetAt(line: number, column: number): number {
    return byteAtIndex(indexAt(line, column))
  }

  function previewAt(lineIndex: number, start: number, offset: number, lineOffset: number, budget: number) {
    let last = lineEnd(lineIndex)
    let lastByte = byteAtIndex(last)
    // At end of line the terminator is the text immediately after the anchor.
    if (start === last && start < text.length && budget > 0) {
      const breakBytes = Math.min(lineStarts[lineIndex + 1]! - last, budget)
      last += breakBytes
      lastByte += breakBytes
    }
    if (lastByte - lineOffset <= budget)
      return { previewOffset: lineOffset, preview: text.slice(lineStarts[lineIndex]!, last) }

    const firstBytes = start < last ? scalarBytes(text.codePointAt(start)!) : 0
    const reserved = firstBytes <= budget ? firstBytes : 0
    const before = Math.floor((budget - reserved) / 2)
    const left = Math.min(Math.max(lineOffset, offset - before), lastByte - budget)
    const first = boundaryAtByte(left)
    // Round up so the preview starts with a complete scalar.
    if (first.byte < left) {
      const codePoint = text.codePointAt(first.index)!
      first.index += codePoint > 0xffff ? 2 : 1
      first.byte += scalarBytes(codePoint)
    }
    const final = boundaryAtByte(Math.min(lastByte, first.byte + budget))
    return { previewOffset: first.byte, preview: text.slice(first.index, final.index) }
  }

  function range(coordinates: Readonly<SourceRange>, previewBytes = DEFAULT_PREVIEW_BYTES) {
    if (coordinates === null || typeof coordinates !== 'object')
      throw new TypeError('Range coordinates must be an object.')
    const { line, column, endLine, endColumn } = coordinates
    const start = indexAt(line, column)
    const end = indexAt(endLine, endColumn)
    if (end < start) throw new RangeError('Range end precedes its start.')
    if (!Number.isSafeInteger(previewBytes) || previewBytes < 0 || previewBytes > MAX_PREVIEW_BYTES)
      throw new RangeError('Preview budget must be an integer from 0 to 8192.')

    const offset = byteAtIndex(start)
    const lineOffset = byteAtIndex(lineStarts[line - 1]!)
    const matchBytes = byteAtIndex(end) - offset
    return {
      line,
      column,
      endLine,
      endColumn,
      offset,
      lineOffset,
      matchBytes,
      ...previewAt(line - 1, start, offset, lineOffset, previewBytes),
    }
  }

  return { positionAtByte, range, offsetAt }
}
