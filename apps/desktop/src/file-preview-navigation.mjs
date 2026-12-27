// previewFile defaults to 16 KiB. A distant location gets at most eight
// pages per explicit navigation or continuation, independent of its number.
export const locationPages = 8

const positive = n => Number.isSafeInteger(n) && n > 0

// Link coordinates use one-based UTF-16 columns just like source-text.ts.
// Keep the original string intact for copying, attaching and symbol lookup.
export function locateText(text, location, more) {
  if (!location) return
  const { line, endLine = line, column } = location
  if (!positive(line) || !positive(endLine) || endLine < line) return { error: 'line' }
  if (column !== undefined && !positive(column)) return { error: 'column' }
  let row = 1, from = 0, start
  for (let i = 0; i <= text.length; i++) {
    const cr = text[i] === '\r'
    if (i < text.length && !cr && text[i] !== '\n') continue
    // The next page can still complete this line or its CRLF. A column
    // already inside this page needs no further read, even on a long line.
    if (more && (i === text.length || (cr && i + 1 === text.length)) &&
        !(row === line && endLine === line && column <= i - from)) break
    if (row === line) {
      start = from
      if (column !== undefined) {
        if (column > i - from + 1) return { error: 'column' }
        start += column - 1
        const unit = text.charCodeAt(start)
        if (unit >= 0xdc00 && unit <= 0xdfff) return { error: 'column' }
        if (line === endLine)
          return { start, end: start === i ? i : start + (text.codePointAt(start) > 0xffff ? 2 : 1) }
      }
    }
    if (row === endLine) return { start, end: i }
    if (cr && text[i + 1] === '\n') i++
    from = i + 1
    row++
  }
  return more ? { pending: true } : { error: 'line' }
}

export function continuesFile(file, next) {
  return next?.path === file.path && next.source === file.source &&
    next.version === file.version && next.revision === file.revision &&
    next.totalBytes === file.totalBytes && next.offset === file.nextOffset &&
    typeof next.content === 'string' &&
    (next.nextOffset === undefined || (Number.isSafeInteger(next.nextOffset) &&
      next.nextOffset > next.offset && next.nextOffset <= next.totalBytes))
}

// Store a sparse index instead of one object per match. Unicode folding
// runs on the source itself, so the returned offsets stay exact.
export function fileMatches(text, query) {
  if (!text || !query) return
  const literal = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
  const checkpoints = []
  let count = 0, hit
  while ((hit = literal.exec(text))) {
    if (count % 128 === 0) checkpoints.push(hit.index)
    count++
  }
  return {
    count,
    at(index) {
      if (!Number.isSafeInteger(index) || index < 0 || index >= count) return
      literal.lastIndex = checkpoints[Math.floor(index / 128)]
      let match
      for (let i = 0; i <= index % 128; i++) match = literal.exec(text)
      return { start: match.index, end: literal.lastIndex }
    },
  }
}
