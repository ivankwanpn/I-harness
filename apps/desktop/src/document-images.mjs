import { documentLink } from './document-links.mjs'
import { readReport } from './file-presentation.mjs'

function relativeAsset(name, path) {
  if (!name || /^(?:[a-z]+:|[/\\])/i.test(name)) return
  const target = documentLink(name, undefined, path)
  return target?.location ? undefined : target?.path
}

// Fill style slots in document order. A stylesheet is UTF-8 data read by
// Neo, not a URL handled by the web view. No imports are followed.
export async function loadDocumentStyles(styles, { file, sessionId, bridge, active, onLayout }) {
  let count = 0
  for (const { href, style } of styles) {
    if (!active() || count >= 6) return
    const path = relativeAsset(href, file.path)
    if (!path || !/\.css$/i.test(path)) continue
    count++
    try {
      const first = await bridge.request('previewFile', {
        sessionId, path, ...(file.revision && { revision: file.revision }),
      })
      if (!active()) return
      if (first?.path !== path || first.offset !== 0 || !first.version || first.source !== file.source ||
          first.revision !== file.revision || first.totalBytes > 128 * 1024) continue
      const css = await readReport(bridge, sessionId, first, active)
      if (active() && css && css.nextOffset === undefined) {
        style.textContent = css.content
        onLayout?.()
      }
    } catch { /* An unavailable style must not hide the report. */ }
  }
}

// Only the current workspace or proposal reader can supply pictures. A missing or large
// picture remains a caption link. Never fetch a web image or follow a link
// while parsing a report. Limit both bytes and decoded pixels per view.
export async function loadDocumentImages(root, { file, sessionId, bridge, active, hrefOf, onLayout }) {
  const seen = new Map()
  let bytes = 0, pixels = 0
  for (const link of root.querySelectorAll('[data-inline-image]')) {
    if (!active()) return
    const path = relativeAsset(hrefOf(link), file.path)
    if (!path || !/\.(?:png|jpe?g|gif|webp)$/i.test(path)) continue
    if (!seen.has(path)) {
      if (seen.size >= 12 || bytes >= 16 * 1024 * 1024 || pixels >= 32_000_000) continue
      seen.set(path, null)
      let item
      try {
        item = await bridge.request('previewFileBytes', {
          sessionId, path, ...(file.revision && { revision: file.revision }),
        })
      } catch { continue }
      if (!active()) return
      if (item?.path !== path || item.source !== file.source || item.revision !== file.revision ||
          !/^image\/(?:png|jpeg|gif|webp)$/.test(item.mediaType) || !item.width || !item.height ||
          !item.totalBytes || !item.dataBase64) continue
      bytes += item.totalBytes
      pixels += item.width * item.height
      if (bytes > 16 * 1024 * 1024 || pixels > 32_000_000) continue
      seen.set(path, 'data:' + item.mediaType + ';base64,' + item.dataBase64)
    }
    const src = seen.get(path)
    const image = link.querySelector('img')
    if (image && src) {
      image.onload = () => {
        if (!active()) return
        image.hidden = false
        if (image.nextElementSibling) image.nextElementSibling.hidden = true
        onLayout?.()
      }
      image.src = src
    }
  }
}
