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

export function openWorkspaceLink(event, rows, open) {
  if (!open || event.defaultPrevented || event.button !== 0 || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey)
    return
  const link = event.target.closest?.('.timeline-assistant a[href]')
  const id = link?.closest('[data-row-id]')?.dataset.rowId
  if (!id || !rows.some(row => row.id === id && row.kind === 'message' && row.role === 'assistant' && !row.transient)) return
  const target = workspaceLink(link.getAttribute('href'))
  if (!target) return
  event.preventDefault()
  open(target.path, target.location)
}
