import { constants } from 'node:fs'
import { createHash } from 'node:crypto'
import { isAbsolute, relative, sep } from 'node:path'

export const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)

export function pathParts(name) {
  if (
    typeof name !== 'string' ||
    Buffer.from(name).toString('utf8') !== name ||
    /[\\:\x00-\x1f\x7f]/u.test(name)
  ) {
    throw Error('Invalid archive path: ' + JSON.stringify(name))
  }
  const parts = name.split('/')
  if (
    parts.some(
      (part) =>
        !part || Buffer.byteLength(part) > 255 || part === '.' || part === '..' || /^\.git$/i.test(part),
    )
  ) {
    throw Error('Invalid archive path: ' + JSON.stringify(name))
  }
  return parts
}

export function relativeInside(root, file) {
  const name = relative(root, file)
  if (isAbsolute(name) || name === '..' || name.startsWith('..' + sep)) {
    throw Error('Path escapes the prepared directory')
  }
  return name.split(sep).join('/')
}

export function sameIdentity(a, b) {
  return a.dev === b.dev && a.ino === b.ino && a.mode === b.mode
}

export function sameStat(a, b) {
  return sameIdentity(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

export function validOid(oid) {
  return typeof oid === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(oid)
}

export function gitBlobHash(oid, size) {
  return createHash(oid.length === 64 ? 'sha256' : 'sha1').update('blob ' + size + '\0')
}
