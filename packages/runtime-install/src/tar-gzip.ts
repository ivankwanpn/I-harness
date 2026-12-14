import { mkdir, open, readdir, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { addAbortSignal } from 'node:stream'
import { createGunzip } from 'node:zlib'
import { Parser, type EntryData } from 'tar'
import { checked, fail } from './errors.ts'
import { absolutePath, directoryInfo } from './files.ts'
import type { NodeInstallHost } from './types.ts'

const MiB = 1024 * 1024
const maxTarBytes = 512 * MiB
const npmRoot = 'lib/node_modules/npm'
const aliases = new Map([
  ['bin/npm', '../lib/node_modules/npm/bin/npm-cli.js'],
  ['bin/npx', '../lib/node_modules/npm/bin/npx-cli.js'],
  ['bin/corepack', '../lib/node_modules/corepack/dist/corepack.js'],
])
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|clock\$|(?:com|lpt)[0-9¹²³]) *(?:\.|$)/i

function pathKey(name: string) {
  return name.normalize('NFC').toUpperCase()
}

// Use POSIX names even on Windows so that a backslash cannot become a separator.
function target(entry: EntryData, root: string, seen: Set<string>) {
  const folder = entry.type === 'Directory'
  const name = folder && entry.path.endsWith('/') ? entry.path.slice(0, -1) : entry.path
  if (Buffer.byteLength(name) > 1024 || seen.size >= 40_000) fail('TOO_LARGE')
  const parts = name.split('/')
  if (parts.length > 64) fail('TOO_LARGE')
  for (const part of parts) {
    if (Buffer.byteLength(part) > 255) fail('TOO_LARGE')
    if (!part || /[\\:*?"<>|\x00-\x1f\x7f-\x9f\ufffd]|[. ]$/.test(part) || device.test(part))
      fail('UNPACK_FAILED')
  }
  const key = pathKey(name)
  if (parts[0] !== root || seen.has(key)) fail('UNPACK_FAILED')
  seen.add(key)

  const relative = parts.slice(1).join('/')
  if (entry.type === 'SymbolicLink' && entry.linkpath && aliases.get(relative) === entry.linkpath) return
  if (!folder && entry.type !== 'File' && entry.type !== 'OldFile') fail('UNPACK_FAILED')
  if (!folder && ['', 'bin', 'lib', 'lib/node_modules', npmRoot].includes(relative)) fail('UNPACK_FAILED')
  if (relative === 'bin/node') {
    if (folder || !entry.size) fail('UNPACK_FAILED')
    if (entry.size > 256 * MiB) fail('TOO_LARGE')
    return ['bin', 'node']
  }
  if (relative === npmRoot || relative.startsWith(npmRoot + '/')) return parts.slice(3)
}

// Count all inflated bytes, including metadata and skipped files. Drain gzip
// through its checksum even when the tar parser has already reached the end.
async function* archiveEvents(archive: Uint8Array, signal: AbortSignal) {
  const parser = new Parser({ strict: true, platform: 'posix', maxMetaEntrySize: 64 * 1024 })
  const gzip = addAbortSignal(signal, createGunzip({ chunkSize: 64 * 1024 }))
  gzip.end(archive)
  let inflated = 0
  let ended = false
  for await (const chunk of gzip) {
    signal.throwIfAborted()
    const start = inflated
    inflated += chunk.byteLength
    if (inflated > maxTarBytes) fail('TOO_LARGE')
    parser.push(chunk)
    for (let event = parser.next(); event; event = parser.next()) {
      if (event.type === 'end') {
        ended = true
        break
      }
      if (event.type === 'entry' && event.entry.size > maxTarBytes - parser.offset) fail('TOO_LARGE')
      yield event
    }
    if (ended && chunk.subarray(Math.max(0, parser.offset - start)).some(Boolean)) fail('UNPACK_FAILED')
  }
  if (!ended) fail('UNPACK_FAILED')
}

/** Only for the verified snapshot and fresh directory supplied by createNodeInstaller. */
export const unpackNodeTarGzip: NodeInstallHost['unpack'] = ({ archive, release, directory }, signal) =>
  checked(signal, 'UNPACK_FAILED', async () => {
    if (release.format !== 'tar.gz' || !absolutePath(directory)) fail('UNPACK_FAILED')
    if (archive.byteLength > 128 * MiB) fail('TOO_LARGE')
    await directoryInfo(directory)
    if ((await readdir(directory)).length) fail('INVALID_DESTINATION')
    signal.throwIfAborted()

    const seen = new Set<string>()
    // Record the original spelling of each directory. A file (null) can
    // never serve as a parent, even through a case-insensitive alias.
    const created = new Map<string, string | null>()
    let npmBytes = 128 * MiB
    let npmEntries = 20_000
    let hasNode = false
    let hasNpm = false

    async function openEntry(entry: EntryData) {
      const parts = target(entry, release.root, seen)
      if (!parts) return
      const node = parts[0] === 'bin'
      if (!node) {
        npmBytes -= entry.size
        if (npmBytes < 0) fail('TOO_LARGE')
      }
      let path = directory
      for (const [index, part] of parts.entries()) {
        path = join(path, part)
        const file = index === parts.length - 1 && entry.type !== 'Directory'
        const key = pathKey(path)
        const previous = created.get(key)
        if (previous !== undefined) {
          if (file || previous !== path) fail('UNPACK_FAILED')
          continue
        }
        // The npm budget includes implied parents but excludes npm/ itself.
        if (!node && index > 0 && --npmEntries < 0) fail('TOO_LARGE')
        signal.throwIfAborted()
        created.set(key, file ? null : path)
        if (file) {
          if (node) hasNode = true
          else hasNpm = true
          return open(path, 'wx', node ? 0o700 : 0o600)
        }
        await mkdir(path, { mode: 0o700 })
      }
    }

    let output: FileHandle | undefined
    try {
      for await (const event of archiveEvents(archive, signal)) {
        signal.throwIfAborted()
        if (event.type === 'entry') {
          output = await openEntry(event.entry)
        } else if (event.type === 'body') {
          await output?.writeFile(event.data)
        } else {
          await output?.close()
          output = undefined
        }
      }
    } finally {
      await output?.close()
    }
    if (!hasNode || !hasNpm) fail('UNPACK_FAILED')
  })
