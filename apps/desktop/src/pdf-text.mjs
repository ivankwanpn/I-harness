import { indexReading } from './report-document.mjs'

// The document never supplies HTML. PDF.js positions text spans from the
// same viewport as the canvas. The page rotation applies to the layer as a
// whole, while individual runs can also have their own writing direction.
export async function renderPdfText(TextLayer, page, viewport, host, signal) {
  if (!TextLayer || !page.streamTextContent) return null
  const root = host.ownerDocument.createElement('div')
  const layer = new TextLayer({
    textContentSource: page.streamTextContent({ includeMarkedContent: false }),
    container: root,
    viewport,
  })
  const cancel = () => {
    layer.cancel()
    root.remove()
  }
  signal.addEventListener('abort', cancel, { once: true })
  const sideways = viewport.rotation === 90 || viewport.rotation === 270
  root.className = 'neo-pdf-text'
  root.style.width = (sideways ? viewport.height : viewport.width) + 'px'
  root.style.height = (sideways ? viewport.width : viewport.height) + 'px'
  // Match the canvas's CSS pixel rounding independently of its raster DPI.
  root.style.scale = Math.max(1, Math.round(viewport.width)) / viewport.width + ' ' +
    Math.max(1, Math.round(viewport.height)) / viewport.height
  root.style.setProperty('--neo-pdf-scale', String(viewport.scale * viewport.userUnit))
  await layer.render()
  signal.throwIfAborted()
  const index = indexReading(root)
  if (!index.text.trim()) return null
  host.replaceChildren(root)
  return { root, index }
}

// A highlight is not a user selection. Keep the find field's focus and
// scroll only this PDF pane, without moving the surrounding workbench.
export function revealPdfMatch(pane, index, match) {
  if (!index || !match) return
  const range = index.range(match.start, match.end)
  if (!range) return
  const rect = range.getBoundingClientRect?.()
  if (rect) {
    const box = pane.getBoundingClientRect()
    pane.scrollTop += rect.top - box.top - (pane.clientHeight - rect.height) / 2
    pane.scrollLeft += rect.left - box.left - (pane.clientWidth - rect.width) / 2
  }
  const win = pane.ownerDocument.defaultView
  if (!win.CSS?.highlights || !win.Highlight) return
  const registry = win.CSS.highlights
  const highlight = registry.get('neo-pdf-match') ?? new win.Highlight()
  highlight.add(range)
  registry.set('neo-pdf-match', highlight)
  return () => {
    highlight.delete(range)
    if (!highlight.size && registry.get('neo-pdf-match') === highlight) registry.delete('neo-pdf-match')
  }
}

export function pdfSelection(root) {
  const selection = root.ownerDocument.getSelection()
  if (!root.isConnected || !selection || selection.isCollapsed || selection.rangeCount !== 1) return
  const range = selection.getRangeAt(0)
  if (!root.contains(range.commonAncestorContainer)) return
  // Rendered spans are absolutely positioned. Only PDF line breaks should
  // split the copied text, not changes in font or individual glyph runs.
  const fragment = range.cloneContents()
  for (const br of fragment.querySelectorAll('br')) br.replaceWith('\n')
  const text = fragment.textContent
  if (!text.trim() || !text.isWellFormed()) return
  const { startContainer, startOffset, endContainer, endOffset } = range
  return { startContainer, startOffset, endContainer, endOffset, text }
}
