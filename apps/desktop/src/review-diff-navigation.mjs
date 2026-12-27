// Index the original patch, including file metadata. Never treat hunk-like
// text on an added, deleted or context line as a real section.
export function diffSections(text) {
  const hunks = [], files = []
  let from = 0
  for (let row = 0; from < text.length; row++) {
    const end = text.indexOf('\n', from)
    if (text.startsWith('diff --git ', from)) {
      files.push({ row, name: text.slice(from + 11, end < 0 ? text.length : end).replace(/\r$/, '') })
    } else if (text.startsWith('@@ ', from) &&
        /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/.test(text.slice(from, end < 0 ? text.length : end))) {
      hunks.push(row)
    }
    if (end < 0) break
    from = end + 1
  }
  return { hunks, files }
}

// Cumulative counts bound the index to one integer per row even for a
// single-character query against a very long line. Match offsets always
// come from the original text, including after Unicode case folding.
export function diffMatches(rows, query) {
  if (!query) return
  const literal = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu')
  const through = new Uint32Array(rows.length)
  let count = 0
  for (let i = 0; i < rows.length; i++) {
    while (literal.test(rows[i].line)) count++
    through[i] = count
  }
  return {
    count,
    at(index) {
      if (index < 0 || index >= count) return
      let low = 0, high = through.length - 1
      while (low < high) {
        const mid = (low + high) >>> 1
        if (through[mid] <= index) low = mid + 1
        else high = mid
      }
      literal.lastIndex = 0
      for (let i = through[low - 1] ?? 0; i <= index; i++) literal.test(rows[low].line)
      return { row: low, start: literal.lastIndex - query.length, end: literal.lastIndex }
    },
  }
}
