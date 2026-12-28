import { localLinkSpelling, workspaceLink } from './workspace-links.mjs'
import actions from './document-actions.cjs'

const controls = /[\x00-\x1f\x7f]/u
const volume = /^[a-z]:\//i

export function displayPath(workspace, path) {
  if (!workspace) return path
  const separator = workspace.includes('\\') ? '\\' : '/'
  return workspace.replace(/[\\/]+$/u, '') + separator + path.replaceAll('/', separator)
}

function relativeToRoot(path, root) {
  if (!root) return
  const base = root.replaceAll('\\', '/').replace(/\/+$/u, '') + '/'
  if (base.startsWith('//')) return
  const from = path.replace(/^\/(?=[a-z]:\/)/i, '')
  const prefix = from.slice(0, base.length)
  if (volume.test(base) ? prefix.toLowerCase() !== base.toLowerCase() : prefix !== base) return
  return from.slice(base.length)
}

function nameFromFolder(path, parent) {
  const parts = parent.split('/').slice(0, -1)
  for (const part of path.split('/')) {
    if (part === '.') continue
    if (part === '..') {
      if (!parts.length) return
      parts.pop()
    } else if (!part) return
    else parts.push(part)
  }
  return parts.join('/')
}

// Do not try other projects or the current directory if a target is outside
// the source document's workspace. The host independently verifies each read.
export function documentLink(raw, workspace, parent) {
  if (!raw || typeof raw !== 'string' || raw.length > 8192 || controls.test(raw)) return
  const url = actions.webAddress(raw)
  if (url) return { url }
  const [encoded, fragment, extra] = localLinkSpelling(raw).split('#')
  if (extra !== undefined || encoded.includes('?')) return
  let path, heading
  try {
    path = decodeURIComponent(encoded).replaceAll('\\', '/')
    if (fragment) heading = decodeURIComponent(fragment)
  } catch { return }
  if (controls.test(path) || (heading && controls.test(heading)) || path.startsWith('//')) return
  if (heading && !path && parent) return { fragment: heading }
  if (!path || /\/$|(?:^|\/)\.{1,2}$/.test(path)) return
  if (path.startsWith('/') || volume.test(path)) {
    path = relativeToRoot(path, workspace)
    if (!path) return
  } else if (parent) path = nameFromFolder(path, parent)
  if (!path) return
  const line = heading && /^L\d+(?:-L?\d+)?$/i.test(heading)
  const result = workspaceLink(path.replaceAll('%', '%25').replaceAll('#', '%23') + (line ? '#' + heading : ''))
  if (!result || !heading || line) return result
  if (!result.location && /\.pdf$/i.test(result.path) && /^page=[1-9]\d{0,6}$/i.test(heading))
    return { path: result.path, location: { page: Number(heading.slice(5)) } }
  if (!result.location && /\.(?:md|markdown|html?)$/i.test(result.path)) return { path: result.path, location: { heading } }
}

// Inline path hints are intentionally narrower than explicit Markdown links.
// Never convert examples in fenced code, or expressions such as a/b into actions.
export function inlineFile(text, workspace) {
  if (typeof text !== 'string' || text.length > 1024 || text.trim() !== text ||
      !/^(?:[^?*<>"|;{}]+[\\/])?[^\\/?*<>"|;{}]+\.[a-z0-9]{1,12}(?::\d+(?:[-:]\d+)?|#L\d+(?:-L?\d+)?)?$/i.test(text)) return
  if (!/[\\/]/.test(text) && !/\.(?:html?|md|markdown|pdf|webp|gif|png|jpe?g|csv|txt|json|log)(?:[:#]|$)/i.test(text)) return
  const target = documentLink(text, workspace)
  if (target?.path) return target
}
