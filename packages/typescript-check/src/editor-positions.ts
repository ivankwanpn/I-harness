import type ts from 'typescript'

// LSP/editor lines use CRLF, LF or CR. TypeScript also counts U+2028 and U+2029.
const editorLines = new WeakMap<ts.SourceFile, readonly number[]>()
function lineStarts(file: ts.SourceFile) {
  let starts = editorLines.get(file)
  if (!starts) {
    starts = file
      .getLineStarts()
      .filter((i) => i === 0 || file.text[i - 1] === '\n' || file.text[i - 1] === '\r')
    editorLines.set(file, starts)
  }
  return starts
}

export function editorPosition(file: ts.SourceFile, offset: number) {
  const starts = lineStarts(file)
  let lo = 0,
    hi = starts.length
  while (lo + 1 < hi) {
    const mid = lo + Math.floor((hi - lo) / 2)
    if (starts[mid]! <= offset) lo = mid
    else hi = mid
  }
  return { line: lo, character: offset - starts[lo]! }
}

export function positionInLine(file: ts.SourceFile, line: number, column: number) {
  const starts = lineStarts(file)
  const start = starts[line - 1]
  if (start === undefined) return undefined
  let end = starts[line] ?? file.text.length
  while (end > start && /[\r\n]/.test(file.text.charAt(end - 1))) end--
  return column - 1 <= end - start ? start + column - 1 : undefined
}
