import { lstat, open, readdir, readlink, realpath } from 'node:fs/promises'
import path from 'node:path'
import { pathParts, readFlags, sameStat } from './paths.mjs'

const windows = process.platform === 'win32'
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const statOptions = { bigint: true }

function changed(name) {
  return Error('Prepared dependency path changed: ' + (name || '.'))
}

async function fsAt(name, operation, action) {
  try {
    return await action()
  } catch (error) {
    if (typeof error.code !== 'string') throw error
    const message =
      'Could not ' + operation + ' prepared path ' + JSON.stringify(name || '.') + ' (' + error.code + ')'
    throw Object.assign(Error(message), { code: error.code })
  }
}

/** Records refer only to physical paths reached through observed, real directories. */
export async function preparedTree(installRoot, signal) {
  signal.throwIfAborted()
  const absolute = await fsAt('', 'resolve', () => realpath(installRoot))
  const info = await fsAt('', 'inspect', () => lstat(absolute, statOptions))
  if (!info.isDirectory()) throw Error('The prepared install root must be a directory')
  const root = { name: '', absolute, info }
  const records = new Map([['', root]])
  const key = (name) => (windows ? name.toLowerCase() : name)

  async function assertPath(record, canonical = false) {
    signal.throwIfAborted()
    if (
      !sameStat(record.info, await fsAt(record.name, 'inspect', () => lstat(record.absolute, statOptions))) ||
      (canonical &&
        path.relative(record.absolute, await fsAt(record.name, 'resolve', () => realpath(record.absolute))))
    ) {
      throw changed(record.name)
    }
  }

  async function child(parent, part, optional = false) {
    if (!parent.info.isDirectory()) throw Error('Expected a real prepared directory: ' + parent.name)
    const name = parent.name ? parent.name + '/' + part : part
    pathParts(name)
    if (
      windows &&
      (/[<>*?"|]|[. ]$/u.test(part) || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))
    ) {
      throw Error('Invalid Windows checkout path: ' + name)
    }
    const existing = records.get(key(name))
    if (existing) {
      if (existing.name !== name) throw Error('Ambiguous prepared path: ' + name)
      return existing
    }
    await assertPath(parent, true)
    const absolute = path.join(parent.absolute, part)
    let info
    try {
      info = await fsAt(name, 'inspect', () => lstat(absolute, statOptions))
    } catch (error) {
      if (optional && error.code === 'ENOENT') {
        await assertPath(parent, true)
        return undefined
      }
      throw error
    }
    const record = { name, absolute, info, parent }
    records.set(key(name), record)
    return record
  }

  return {
    root,
    child,
    lookup: (name) => records.get(key(name)),
    async names(record) {
      await assertPath(record, true)
      const names = (
        await fsAt(record.name, 'list', () => readdir(record.absolute, { encoding: 'buffer' }))
      ).map((name) => utf8.decode(name))
      await assertPath(record, true)
      return names.sort()
    },
    async link(record) {
      await assertPath(record.parent, true)
      const raw = utf8.decode(
        await fsAt(record.name, 'read link at', () => readlink(record.absolute, { encoding: 'buffer' })),
      )
      await assertPath(record)
      return raw
    },
    async read(record, consume) {
      if (!record.info.isFile()) throw Error('Expected a regular prepared file: ' + record.name)
      if (record.info.size > BigInt(Number.MAX_SAFE_INTEGER))
        throw Error('Prepared file is too large: ' + record.name)
      await assertPath(record.parent, true)
      await assertPath(record, true)
      const handle = await fsAt(record.name, 'open', () => open(record.absolute, readFlags))
      try {
        const checkHandle = async () => {
          if (
            !sameStat(
              record.info,
              await fsAt(record.name, 'inspect open file at', () => handle.stat(statOptions)),
            )
          )
            throw changed(record.name)
          await assertPath(record, true)
        }
        await checkHandle()
        // Fill each chunk even when the underlying filesystem returns a short read.
        // The first chunk is also used to infer executable mode.
        const buffer = Buffer.allocUnsafe(64 * 1024)
        let remaining = Number(record.info.size)
        if (!remaining) consume(buffer.subarray(0, 0))
        while (remaining) {
          const length = Math.min(buffer.length, remaining)
          let filled = 0
          while (filled < length) {
            signal.throwIfAborted()
            const { bytesRead } = await fsAt(record.name, 'read', () =>
              handle.read(buffer, filled, length - filled),
            )
            if (!bytesRead) throw changed(record.name)
            filled += bytesRead
          }
          consume(buffer.subarray(0, length))
          remaining -= length
        }
        await checkHandle()
      } finally {
        await fsAt(record.name, 'close', () => handle.close())
      }
    },
    async verify() {
      for (const record of records.values()) await assertPath(record, record.info.isDirectory())
    },
  }
}
