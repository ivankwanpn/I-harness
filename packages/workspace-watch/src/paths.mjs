import { win32 } from 'node:path'
import { isUtf8 } from 'node:buffer'

const windowsDevice = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?: *\.|$)/i

function component(name, windows) {
  return (
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    name.isWellFormed() &&
    !name.includes('\0') &&
    (!windows || (!/[<>:"|?*\u0000-\u001f]|[. ]$/u.test(name) && !windowsDevice.test(name)))
  )
}

export function validRootTail(tail, windows) {
  return tail.split(windows ? /[/\\]/u : '/').every((part) => part === '' || component(part, windows))
}

export function targetParts(target, windows) {
  const { kind, path } = target ?? {}
  if (kind !== 'file' && kind !== 'directory') throw new TypeError('Invalid watch target kind')
  if (kind === 'directory' && path === '.') return []
  if (typeof path !== 'string' || path.startsWith('/') || win32.isAbsolute(path) || /^[a-z]:/i.test(path)) {
    throw new TypeError('Expected a workspace-relative watch path')
  }
  const parts = path.split(windows ? /[/\\]/u : '/')
  if (!parts.every((part) => component(part, windows))) throw new TypeError('Invalid watch path component')
  return parts
}

export function eventName(filename, windows) {
  if (Buffer.isBuffer(filename)) {
    if (!isUtf8(filename)) return null
    filename = filename.toString('utf8')
  }
  if (typeof filename !== 'string' || filename.includes('/') || (windows && filename.includes('\\')))
    return null
  return component(filename, windows) ? filename : null
}
