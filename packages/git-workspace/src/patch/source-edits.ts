import { Buffer } from 'node:buffer'
import { TextDecoder, TextEncoder, types } from 'node:util'

/** A half-open range in the original source, using one-based UTF-16 editor coordinates. */
export type SourceTextChange = {
  readonly line: number
  column: number
  endLine: number
  endColumn: number
  oldText: string
  newText: string
}

export interface SourceEditEvidence extends SourceTextChange {
  /** Zero-based offset and length in the original UTF-8 bytes, including any leading BOM in the offset. */
  offset: number
  length: number
  before: string
  after: string
  /** True when either side omits source context. The full old and new text is always included. */
  clipped: boolean
}

const contextLimit = 64
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const encoder = new TextEncoder()

function comparePosition(aLine: number, aColumn: number, bLine: number, bColumn: number) {
  return aLine - bLine || aColumn - bColumn
}

function readChange(change: SourceTextChange): SourceTextChange {
  if (!change || typeof change !== 'object') throw new TypeError('Expected a source text change.')
  const { line, column, endLine, endColumn, oldText, newText } = change
  if ([line, column, endLine, endColumn].some((value) => !Number.isSafeInteger(value) || value < 1))
    throw new RangeError('Source positions must be positive safe integers.')
  if (comparePosition(line, column, endLine, endColumn) > 0)
    throw new RangeError('Source edit end precedes its start.')

  // In Unicode mode the surrogate range matches lone surrogates only.
  const invalidText = /[\0\uD800-\uDFFF]/u
  if (
    typeof oldText !== 'string' ||
    typeof newText !== 'string' ||
    invalidText.test(oldText) ||
    invalidText.test(newText)
  )
    throw new TypeError('Source edit text must be well-formed Unicode without NUL.')
  return { line, column, endLine, endColumn, oldText, newText }
}

function splitsSurrogate(text: string, offset: number) {
  const next = text.charCodeAt(offset)
  return next >= 0xdc00 && next <= 0xdfff
}

function splitsTextUnit(text: string, offset: number) {
  return (
    splitsSurrogate(text, offset) || (text.charCodeAt(offset - 1) === 13 && text.charCodeAt(offset) === 10)
  )
}

/** Resolve positions in ascending order with one pass over the line endings. */
function positionReader(text: string) {
  const endings = /\r\n|[\r\n]/g
  let ending = endings.exec(text)
  let line = 1
  let start = 0
  return (targetLine: number, column: number) => {
    while (line < targetLine && ending) {
      start = endings.lastIndex
      ending = endings.exec(text)
      line++
    }
    if (line !== targetLine) throw new RangeError('Source edit line is outside the file.')
    const end = ending?.index ?? text.length
    if (column - 1 > end - start) throw new RangeError('Source edit column is outside the line.')
    const offset = start + (column - 1)
    if (splitsSurrogate(text, offset)) throw new RangeError('Source edit position splits a surrogate pair.')
    return offset
  }
}

function preview(text: string, start: number, end: number, change: SourceTextChange) {
  let from = Math.max(0, start - contextLimit)
  let to = Math.min(text.length, end + contextLimit)
  if (splitsTextUnit(text, from)) from++
  if (splitsTextUnit(text, to)) to--
  const prefix = text.slice(from, start)
  const suffix = text.slice(end, to)
  return {
    before: prefix + change.oldText + suffix,
    after: prefix + change.newText + suffix,
    clipped: from > 0 || to < text.length,
  }
}

/**
 * Apply exact edits to strict UTF-8 text without NUL. A leading UTF-8 BOM is preserved and
 * skipped for editor positions. Only CRLF, LF and CR terminate lines. Evidence is ordered by
 * source position, with identical edits included once. A boundary insertion is allowed and
 * sorts before a nonempty range starting there. Conflicting edits throw before output is returned.
 *
 * Previews use up to 64 UTF-16 code units of original context on each side, including across
 * lines. Each preview shows only its own replacement, even when other edits share the context.
 * The function copies untouched bytes verbatim and leaves both inputs intact.
 */
export function applySourceTextChanges(
  bytes: Uint8Array,
  changes: readonly SourceTextChange[],
): { bytes: Uint8Array; edits: SourceEditEvidence[] } {
  if (!types.isUint8Array(bytes) || !Array.isArray(changes))
    throw new TypeError('Expected source bytes and an array of text changes.')
  const sorted = Array.from(changes, readChange).sort(
    (a, b) =>
      comparePosition(a.line, a.column, b.line, b.column) ||
      comparePosition(a.endLine, a.endColumn, b.endLine, b.endColumn),
  )
  // Use the same snapshot for validation and copying when a worker can mutate the input.
  const source = types.isSharedArrayBuffer(bytes.buffer) ? new Uint8Array(bytes) : bytes
  const decoded = decoder.decode(source)
  if (decoded.includes('\0')) throw new TypeError('Source text contains NUL.')
  const hasBOM = decoded.startsWith('\uFEFF')
  const text = hasBOM ? decoded.slice(1) : decoded
  const position = positionReader(text)
  const edits: SourceEditEvidence[] = []
  let previousEnd = 0
  let previousByteEnd = hasBOM ? 3 : 0
  let outputLength = source.length

  for (const change of sorted) {
    const previous = edits.at(-1)
    if (previous) {
      if (
        change.line === previous.line &&
        change.column === previous.column &&
        change.endLine === previous.endLine &&
        change.endColumn === previous.endColumn
      ) {
        if (change.oldText !== previous.oldText || change.newText !== previous.newText)
          throw new RangeError('Contradictory source edits share a range.')
        continue
      }
      if (comparePosition(change.line, change.column, previous.endLine, previous.endColumn) < 0)
        throw new RangeError('Source edits overlap.')
    }
    const start = position(change.line, change.column)
    const end = position(change.endLine, change.endColumn)
    if (end - start !== change.oldText.length || !text.startsWith(change.oldText, start))
      throw new Error(`Source edit oldText does not match at ${change.line}:${change.column}.`)

    // Each source segment contributes to the byte count at most once.
    const offset = previousByteEnd + Buffer.byteLength(text.slice(previousEnd, start))
    const length = Buffer.byteLength(change.oldText)
    edits.push({ ...change, offset, length, ...preview(text, start, end, change) })
    previousEnd = end
    previousByteEnd = offset + length
    outputLength += Buffer.byteLength(change.newText) - length
  }

  const output = new Uint8Array(outputLength)
  let from = 0
  let to = 0
  for (const edit of edits) {
    output.set(source.subarray(from, edit.offset), to)
    to += edit.offset - from
    to += encoder.encodeInto(edit.newText, output.subarray(to)).written
    from = edit.offset + edit.length
  }
  output.set(source.subarray(from), to)
  return { bytes: output, edits }
}
