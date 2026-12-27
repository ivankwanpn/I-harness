// A deletion advances only the old side, an addition only the new one.
// A gap on either side makes that side's location ambiguous.
function lineSpan(rows, first, last, side) {
  let start, end
  for (let index = first; index <= last; index++) {
    const line = rows[index][side + 'Line']
    if (line === undefined) continue
    if (!Number.isSafeInteger(line) || line < 1 || (end !== undefined && line !== end + 1)) return
    start ??= line
    end = line
  }
  if (start !== undefined) return { [side + 'Start']: start, [side + 'End']: end }
}

function excerpt(rows, first, last, text) {
  if (!text?.trim() || !text.isWellFormed() || text.includes('\0')) return
  return { text, first, last, ...lineSpan(rows, first, last, 'old'), ...lineSpan(rows, first, last, 'new') }
}

export function diffLineRange(rows, row) {
  if (!Array.isArray(rows) || !Number.isSafeInteger(row) || row < 0 || typeof rows[row]?.line !== 'string') return
  const selected = excerpt(rows, row, row, rows[row].line)
  if (selected?.oldStart || selected?.newStart) return selected
}

// A search mark can split a code cell into several text nodes. Measure
// each endpoint from the start of its cell, never from the line gutter.
function endpoint(node, offset) {
  const code = (node.nodeType === 1 ? node : node.parentElement)?.closest('code')
  const row = code?.parentElement
  if (!row?.matches('div[data-diff-row]')) return
  const prefix = code.ownerDocument.createRange()
  prefix.selectNodeContents(code)
  prefix.setEnd(node, offset)
  return { row, code, index: Number(row.dataset.diffRow), offset: prefix.toString().length }
}

export function selectedDiffRange(root, rows, selection) {
  if (!root || !Array.isArray(rows) || selection?.rangeCount !== 1 || selection.isCollapsed) return
  const range = selection.getRangeAt(0)
  const a = endpoint(range.startContainer, range.startOffset)
  const b = endpoint(range.endContainer, range.endOffset)
  if (!a || !b || a.row.parentElement !== b.row.parentElement ||
      !Number.isSafeInteger(a.index) || !Number.isSafeInteger(b.index) ||
      a.index < 0 || b.index < a.index || b.index >= rows.length) return
  const grid = root.querySelector('.zc-diff')
  if (!grid || a.row.closest('.zc-diff') !== grid) return

  const parts = []
  let element = a.row
  for (let i = a.index; i <= b.index; i++, element = element.nextElementSibling) {
    const row = rows[i]
    if (typeof row?.line !== 'string' || element?.dataset.diffRow !== String(i) ||
        element.hidden || element.getAttribute('aria-hidden') === 'true') return
    const gutter = element.querySelector(':scope > .zc-diff-gutter')
    const code = element.querySelector(':scope > code')
    if (!gutter || !code || code.hidden || (i === a.index && code !== a.code) || (i === b.index && code !== b.code)) return
    // Repeated lines can have the same text at different source positions.
    const [old, next] = gutter.children
    if (old?.matches('span') && next?.matches('span') &&
        (old.textContent !== String(row.oldLine ?? '') || next.textContent !== String(row.newLine ?? ''))) return
    // The compact preview paints a space in an empty row to keep its height.
    if (code.textContent !== row.line && !(row.line === '' && code.textContent === ' ')) return
    if (a.index !== b.index && row.kind === 'context' && /^(?:diff --git|---|\+\+\+)[ \t]/.test(row.line)) return
    parts.push(row.line.slice(i === a.index ? a.offset : 0, i === b.index ? b.offset : undefined))
  }
  // A selection that ends at column zero includes the preceding newline
  // but no text or line number from the following row.
  const first = a.index + (parts[0] === '' ? 1 : 0)
  const last = b.index - (parts.at(-1) === '' ? 1 : 0)
  return excerpt(rows, first, last, parts.join('\n'))
}
