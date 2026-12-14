import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { LanguageServiceError, type AuthorizedWorkspace } from './types.ts'

/** Validate before URL parsing, which would otherwise silently normalize traversal or backslashes. */
function localPath(uri: string): string | undefined {
  if (typeof uri !== 'string' || /[\\?#\x00-\x20\x7f]|%2f|%5c/i.test(uri)) return
  const raw = /^file:\/\/(?:localhost)?(\/.*)$/i.exec(uri)?.[1]
  if (!raw || raw.startsWith('//')) return
  try {
    const decoded = decodeURIComponent(raw)
    const parts = decoded.split('/')
    if (/[\x00-\x1f\x7f]/.test(decoded) || parts.some((part) => part === '..' || part === '.')) return
    if (process.platform === 'win32') {
      if (
        !/^\/[a-z]:\//i.test(decoded) ||
        parts
          .slice(2)
          .some(
            (part) =>
              /[<>:"|?*]|[ .]$/.test(part) ||
              /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part),
          )
      )
        return
    }
    const absolute = path.normalize(fileURLToPath(uri))
    return process.platform === 'win32' ? absolute[0]!.toUpperCase() + absolute.slice(1) : absolute
  } catch {
    return
  }
}

export function scopeWorkspace(workspace: AuthorizedWorkspace) {
  const root = localPath(workspace.rootUri)
  if (!root || typeof workspace.authorizeDocument !== 'function') {
    throw new LanguageServiceError(
      'LSP_SCOPE_DENIED',
      'Expected an authorized local workspace and document checker.',
    )
  }

  function documentUri(uri: string) {
    const absolute = localPath(uri)
    if (!absolute || absolute.endsWith(path.sep)) return
    const relative = path.relative(root!, absolute)
    if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
      return
    return pathToFileURL(absolute).href
  }

  return {
    rootUri: pathToFileURL(root).href,
    documentUri,
    authorize: workspace.authorizeDocument.bind(workspace),
  }
}
