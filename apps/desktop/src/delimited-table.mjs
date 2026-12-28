// Rendering and Find share the complete decoded table. Bound the rectangle
// as well as each dimension so one wide row cannot make a ragged file huge.
const maxBytes = 1024 * 1024
const limit = Object.freeze({ error: 'limit' })
const invalid = Object.freeze({ error: 'invalid' })

export function delimitedTable(file) {
  const text = file?.content
  const separator = /\.csv$/i.test(file?.path) ? ',' : /\.tsv$/i.test(file?.path) ? '\t' : undefined
  if (!separator || typeof text !== 'string') return invalid
  if (file.offset || file.nextOffset != null || file.truncated || text.length > maxBytes) return limit
  const bytes = new TextEncoder().encode(text).length
  if (bytes > maxBytes || (file.totalBytes != null && file.totalBytes !== bytes)) return limit
  if (!text.isWellFormed() || text.includes('\0')) return invalid

  let i = text[0] === '\uFEFF' ? 1 : 0
  if (i === text.length) return { error: 'empty' }
  const rows = []
  let width = 0, lines = 0, rowLines = 1, row = []
  for (;;) {
    const quoted = text[i] === '"'
    if (quoted) i++
    const start = i
    let length = 0, fieldLines = 1
    while (i < text.length) {
      const ch = text[i]
      if (ch === '"') {
        if (!quoted) return invalid
        if (text[i + 1] !== '"') break
        i++
      } else if (!quoted && (ch === separator || ch === '\r' || ch === '\n')) break
      if (ch === '\r' || (ch === '\n' && text[i - 1] !== '\r')) fieldLines++
      if (++length > 8192) return limit
      i++
    }
    const raw = text.slice(start, i)
    if (quoted) {
      if (text[i] !== '"') return invalid
      i++
    }
    row.push(quoted ? raw.replaceAll('""', '"') : raw)
    rowLines = Math.max(rowLines, fieldLines)
    if (row.length > 128) return limit
    if (text[i] === separator) {
      i++
      continue
    }
    if (i < text.length && text[i] !== '\r' && text[i] !== '\n') return invalid
    width = Math.max(width, row.length)
    lines += rowLines
    rows.push(row)
    if (rows.length > 1000 || rows.length * width > 10000 || lines > 4096) return limit
    if (i === text.length) break
    // A final line break ends the record. Additional blank lines are records.
    i += text[i] === '\r' && text[i + 1] === '\n' ? 2 : 1
    if (i === text.length) break
    row = []
    rowLines = 1
  }
  return { rows }
}
