import { Position, Range, type TextDocumentContentChangeEvent } from 'vscode-languageserver-protocol'

const maxInteger = 2_147_483_647

export function checkVersion(version: number) {
  if (!Number.isInteger(version) || version < -maxInteger - 1 || version > maxInteger) {
    throw new RangeError('Expected an LSP integer document version.')
  }
}

export function position(value: Position): Position {
  if (
    !Position.is(value) ||
    !Number.isInteger(value.line) ||
    !Number.isInteger(value.character) ||
    value.line < 0 ||
    value.character < 0 ||
    value.line > maxInteger ||
    value.character > maxInteger
  ) {
    throw new RangeError('Expected a zero-based UTF-16 position.')
  }
  return Object.freeze({ line: value.line, character: value.character })
}

export function range(value: Range): Range {
  if (!Range.is(value)) throw new RangeError('Expected an LSP range.')
  const start = position(value.start)
  const end = position(value.end)
  if (start.line > end.line || (start.line === end.line && start.character > end.character)) {
    throw new RangeError('Range ends before it starts.')
  }
  return Object.freeze({ start, end })
}

export class DocumentText {
  readonly text: string
  readonly starts = [0]
  readonly lengths: number[] = []

  constructor(text: string) {
    if (typeof text !== 'string') throw new TypeError('Expected document text.')
    this.text = text
    let start = 0
    for (const newline of text.matchAll(/\r\n|\r|\n/g)) {
      this.lengths.push(newline.index - start)
      start = newline.index + newline[0].length
      this.starts.push(start)
    }
    this.lengths.push(text.length - start)
  }

  end(): Position {
    return { line: this.starts.length - 1, character: this.lengths.at(-1)! }
  }

  /** Editor edits and query positions must refer to actual code units in the selected snapshot. */
  offset(at: Position): number {
    const length = this.lengths[at.line]
    if (length === undefined || at.character > length)
      throw new RangeError('Position is outside the document.')
    return this.starts[at.line]! + at.character
  }

  /** LSP server positions beyond a line or document resolve to its end. */
  clamp(at: Position): Position {
    const length = this.lengths[at.line]
    if (length === undefined) return Object.freeze(this.end())
    return Object.freeze({ line: at.line, character: Math.min(at.character, length) })
  }

  apply(changes: readonly TextDocumentContentChangeEvent[], incremental: boolean) {
    if (!Array.isArray(changes) || !changes.length)
      throw new TypeError('Expected at least one document change.')
    let buffer: DocumentText = this
    const contentChanges: TextDocumentContentChangeEvent[] = []
    for (const change of changes) {
      if (!change || typeof change.text !== 'string') throw new TypeError('Expected changed text.')
      if ('range' in change) {
        const span = range(change.range)
        const start = buffer.offset(span.start)
        const end = buffer.offset(span.end)
        if (change.rangeLength !== undefined && change.rangeLength !== end - start) {
          throw new RangeError('rangeLength differs from the UTF-16 span.')
        }
        buffer = new DocumentText(buffer.text.slice(0, start) + change.text + buffer.text.slice(end))
        if (incremental) contentChanges.push({ range: span, text: change.text })
      } else {
        if (incremental)
          contentChanges.push({
            range: { start: { line: 0, character: 0 }, end: buffer.end() },
            text: change.text,
          })
        buffer = new DocumentText(change.text)
      }
    }
    if (!incremental) contentChanges.push({ text: buffer.text })
    return { buffer, contentChanges }
  }
}
