import { constants, type BigIntStats } from 'node:fs'
import { lstat, mkdir, open, realpath, rm } from 'node:fs/promises'
import path from 'node:path'
import { checked, fail } from './errors.ts'

export function absolutePath(value: unknown, options?: { allowTrailingSeparator: boolean }): value is string {
  if (typeof value !== 'string' || !path.isAbsolute(value) || /[\x00-\x1f]/.test(value)) return false
  if (process.platform === 'win32' && !/^[a-z]:[\\/][^:]+$/i.test(value)) return false
  if (value.split(/[\\/]/).includes('..')) return false
  const normalized = path.normalize(value)
  const resolved = path.resolve(value)
  return (
    normalized === resolved ||
    (options?.allowTrailingSeparator === true && normalized === resolved + path.sep)
  )
}

function sameFile(a: BigIntStats, b: BigIntStats) {
  return a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs
}

export function unchanged(before: BigIntStats, after: BigIntStats) {
  return (
    sameFile(before, after) &&
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs
  )
}

export async function directoryInfo(directory: string) {
  const info = await lstat(directory, { bigint: true })
  if (!info.isDirectory() || path.relative(await realpath(directory), directory) !== '')
    throw new Error('Expected physical directory')
  return info
}

export async function regular(file: string) {
  const info = await lstat(file, { bigint: true })
  if (!info.isFile() || info.nlink !== 1n || path.relative(await realpath(file), file) !== '')
    throw new Error('Expected physical file')
  return info
}

/** Snapshot the selected bytes once. Never pass the original file path to an unpacker. */
export async function readRegular(file: string, limit: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const before = await regular(file)
  if (before.size > limit) fail('TOO_LARGE')
  const handle = await open(
    file,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  )
  try {
    if (!unchanged(before, await handle.stat({ bigint: true }))) throw new Error('File changed')
    const bytes = Buffer.allocUnsafe(Number(before.size))
    let offset = 0
    while (offset < bytes.length) {
      signal.throwIfAborted()
      const length = Math.min(bytes.length - offset, 1024 * 1024)
      const { bytesRead } = await handle.read(bytes, offset, length)
      if (!bytesRead) throw new Error('File truncated')
      offset += bytesRead
    }
    if (!unchanged(before, await regular(file))) throw new Error('File changed')
    signal.throwIfAborted()
    return bytes
  } finally {
    await handle.close()
  }
}

export function destination(directory: string, signal: AbortSignal, expectedParent?: BigIntStats) {
  return checked(signal, 'INVALID_DESTINATION', async () => {
    const parent = await directoryInfo(path.dirname(directory))
    if (expectedParent && !sameFile(expectedParent, parent)) fail('INVALID_DESTINATION')
    const entry = await lstat(directory).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (entry) fail('DESTINATION_EXISTS')
    return parent
  })
}

/** mkdir is the exclusive claim. A rename could silently replace an existing empty directory. */
export async function inNewDirectory<T>(
  directory: string,
  parent: BigIntStats,
  signal: AbortSignal,
  install: () => Promise<T>,
): Promise<T> {
  await destination(directory, signal, parent)
  signal.throwIfAborted()
  await mkdir(directory, { mode: 0o700 }).catch((error) => {
    fail(error.code === 'EEXIST' ? 'DESTINATION_EXISTS' : 'INVALID_DESTINATION')
  })
  const created = await directoryInfo(directory).catch(() => fail('CLEANUP_FAILED'))
  async function assertOwned() {
    if (
      !sameFile(parent, await directoryInfo(path.dirname(directory))) ||
      !sameFile(created, await directoryInfo(directory))
    )
      fail('CLEANUP_FAILED')
  }
  try {
    await assertOwned()
    signal.throwIfAborted()
    const result = await install()
    await assertOwned()
    signal.throwIfAborted()
    return result
  } catch (error) {
    try {
      await assertOwned()
      await rm(directory, { recursive: true, maxRetries: 2 })
    } catch {
      fail('CLEANUP_FAILED')
    }
    signal.throwIfAborted()
    throw error
  }
}
