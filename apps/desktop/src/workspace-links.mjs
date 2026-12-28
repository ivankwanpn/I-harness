// Preserve a Windows drive or an explicit local file: target across the
// Markdown URL transform. It remains a path, never a navigable file: URL.
export function localLinkSpelling(raw) {
  if (typeof raw !== 'string') return raw
  const name = raw.replaceAll('\\', '/')
  if (/^[a-z]:\//i.test(name)) return '/' + name
  if (/^file:\/\/\/(?!\/)/i.test(name)) return name.slice(7)
  return raw
}

// A Markdown file link is a request for the existing workspace reader.
// Never resolve it against the Electron page URL or infer a different root.
export function workspaceLink(href) {
  if (!href || typeof href !== 'string' || href.length > 4096 || href.includes('?')) return
  const [encoded, fragment, extra] = href.split('#')
  if (extra !== undefined || !encoded) return
  let path
  try {
    path = decodeURIComponent(encoded).replaceAll('\\', '/').replace(/^\.\//, '')
  } catch {
    return
  }
  if (!path || /[\u0000-\u001f\u007f]/u.test(path)) return
  const suffix = /:(\d+)(?:-(\d+)|:(\d+))?$/.exec(path)
  const lines = fragment === undefined ? suffix : /^L(\d+)(?:-L?(\d+))?$/i.exec(fragment)
  if (fragment !== undefined && (!lines || suffix)) return
  if (suffix) {
    path = path.slice(0, suffix.index)
    // In particular, do not convert a scheme or drive prefix into a filename.
    if (!path.includes('/') && !path.includes('.')) return
  }
  if (path.includes(':') || path.includes('?') || path.split('/').some(part =>
    !part || part === '.' || part === '..' || /[. ]$/u.test(part))) return
  if (!lines) return { path }
  const [, start, end, col] = lines
  if ([start, end, col].some(n => n !== undefined && (!Number.isSafeInteger(+n) || +n < 1))) return
  if (end && +end < +start) return
  return { path, location: { line: +start, ...(end && { endLine: +end }), ...(col && { column: +col }) } }
}
