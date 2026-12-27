import { conversationPattern } from './conversation-match.mjs'

// The renderer can split a phrase across emphasis and code nodes. Retain
// the occurrence number only when markup has not added or hidden a match.
function visibleSpan(source, rendered, query, hit) {
  if (!query?.trim() || !source || !Number.isSafeInteger(hit.offset) || !hit.length) return
  const pattern = conversationPattern(query)
  if (source === rendered) {
    pattern.lastIndex = hit.offset
    const found = pattern.exec(source)
    if (found?.index === hit.offset && found[0].length === hit.length) return hit
    return
  }
  let index, count = 0
  for (const match of source.matchAll(pattern)) {
    if (match.index === hit.offset && match[0].length === hit.length) index = count
    count++
  }
  if (index === undefined) return
  let span, seen = 0
  for (const match of rendered.matchAll(pattern)) {
    if (seen === index) span = { offset: match.index, length: match[0].length }
    if (++seen > count) return
  }
  if (seen === count) return span
}

export function conversationRange(row, source, query, hit) {
  const doc = row.ownerDocument
  const walk = doc.createTreeWalker(row.querySelector('.timeline-message') ?? row, 4 /* SHOW_TEXT */)
  const nodes = []
  let text = ''
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    if (!node.length || node.parentElement.closest('button,svg,[hidden],[aria-hidden="true"]')) continue
    nodes.push({ node, start: text.length })
    text += node.data
  }
  const span = visibleSpan(source, text, query, hit)
  if (!span) return
  const end = span.offset + span.length
  const first = nodes.findLast(entry => entry.start <= span.offset)
  const last = nodes.findLast(entry => entry.start < end)
  const range = doc.createRange()
  range.setStart(first.node, span.offset - first.start)
  range.setEnd(last.node, end - last.start)
  return range
}

// Keep React's Markdown and the user's selection intact. The virtualizer
// can mount a target after scrollToIndex, or unmount it while reading.
export function highlightConversation(root, source, query, hit) {
  const win = root.ownerDocument.defaultView
  const highlights = win.CSS?.highlights
  if (!source || !win.requestAnimationFrame || !win.MutationObserver) return
  const name = 'neo-conversation-match'
  let frame, marked, range, centered = false
  function clear() {
    if (marked && highlights.get(name) === marked) highlights.delete(name)
    marked = range = undefined
  }
  function paint() {
    frame = undefined
    const row = root.querySelector('[data-search-target="true"]')
    if (range && !range.collapsed && row?.contains(range.startContainer) && row.contains(range.endContainer)) return
    clear()
    if (!row) return
    range = conversationRange(row, source, query, hit)
    if (!range) return
    if (win.Highlight && highlights) {
      marked = new win.Highlight(range)
      highlights.set(name, marked)
    }
    const viewport = row.closest('.timeline')
    if (!centered && viewport && range.getBoundingClientRect) {
      const box = viewport.getBoundingClientRect()
      const rect = range.getBoundingClientRect()
      if (box.height && rect.height) {
        viewport.scrollTop += rect.top - box.top - Math.max(0, (box.height - rect.height) / 2)
        centered = true
      }
    }
  }
  const update = () => { frame ??= win.requestAnimationFrame(paint) }
  const observer = new win.MutationObserver(update)
  observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['data-search-target'] })
  update()
  return () => {
    observer.disconnect()
    if (frame !== undefined) win.cancelAnimationFrame(frame)
    clear()
  }
}
