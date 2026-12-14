import { createHash } from 'node:crypto'
import { linkSync, writeSync } from 'node:fs'
import { chmod, lstat, mkdir, mkdtemp, open, realpath, rmdir, unlink } from 'node:fs/promises'
import { join, posix, relative, toNamespacedPath } from 'node:path'
import { readFlags, sameIdentity, sameStat } from './paths.mjs'

const block = 512
const zeros = Buffer.alloc(2 * block)
const maxUstarSize = 0o77777777777

function octal(header, offset, width, value) {
  header.write(value.toString(8).padStart(width - 1, '0'), offset, width - 1, 'ascii')
}

function tarHeader({ name, prefix = '', mode = 0o644, size = 0, type, link = '' }) {
  const header = Buffer.alloc(block)
  header.write(name, 0, 100, 'ascii')
  octal(header, 100, 8, mode)
  octal(header, 108, 8, 0)
  octal(header, 116, 8, 0)
  octal(header, 124, 12, size)
  octal(header, 136, 12, 0)
  header.fill(0x20, 148, 156)
  header.write(type, 156, 1, 'ascii')
  header.write(link, 157, 100, 'ascii')
  header.write('ustar\0' + '00', 257, 8, 'ascii')
  octal(header, 329, 8, 0)
  octal(header, 337, 8, 0)
  header.write(prefix, 345, 155, 'ascii')
  const sum = header.reduce((total, byte) => total + byte, 0)
  octal(header, 148, 7, sum)
  header[155] = 0x20
  return header
}

function ustarName(name) {
  if (/[^\x20-\x7e]/u.test(name)) return undefined
  if (name.length <= 100) return { name }
  for (let split = name.lastIndexOf('/'); split > 0; split = name.lastIndexOf('/', split - 1)) {
    if (split <= 155 && name.length - split - 1 <= 100) {
      return { name: name.slice(split + 1), prefix: name.slice(0, split) }
    }
  }
}

function paxRecord(key, value) {
  const payload = Buffer.from(' ' + key + '=' + value + '\n')
  let length = payload.length + 1
  while (length !== payload.length + String(length).length) {
    length = payload.length + String(length).length
  }
  return Buffer.concat([Buffer.from(String(length)), payload])
}

function tarWriter(fd, signal, maxBytes) {
  const hash = createHash('sha256')
  let bytes = 0
  let entries = 0
  let remaining

  function write(data) {
    signal.throwIfAborted()
    if (maxBytes !== undefined && bytes + data.length > maxBytes)
      throw Object.assign(Error('The uncompressed archive exceeds the caller’s byte budget.'), {
        code: 'TEST_ARCHIVE_TOO_LARGE',
        publicMessage: 'The uncompressed archive exceeds ' + maxBytes + ' bytes.',
      })
    for (let offset = 0; offset < data.length; ) {
      const count = writeSync(fd, data, offset, Math.min(data.length - offset, 64 * 1024))
      if (count === 0) throw Error('Could not write archive')
      offset += count
    }
    bytes += data.length
    hash.update(data)
  }

  function pad(size) {
    write(zeros.subarray(0, (block - (size % block)) % block))
  }

  return {
    begin(path, { type = '0', size = 0, mode, target } = {}) {
      if (remaining !== undefined || !Number.isSafeInteger(size) || size < 0) {
        throw Error('Invalid archive entry: ' + path)
      }
      const fields = ustarName(path)
      const pax = []
      if (!fields) pax.push(paxRecord('path', path))
      if (size > maxUstarSize) pax.push(paxRecord('size', size))
      let link = target ?? ''
      if (link.length > 100 || /[^\x20-\x7e]/u.test(link)) {
        pax.push(paxRecord('linkpath', link))
        link = ''
      }
      const fallback = 'PaxHeaders/' + (entries + 1)
      if (pax.length) {
        const payload = Buffer.concat(pax)
        write(tarHeader({ name: fallback, type: 'x', size: payload.length }))
        write(payload)
        pad(payload.length)
      }
      write(
        tarHeader({
          ...(fields ?? { name: fallback }),
          mode,
          type,
          link,
          size: size > maxUstarSize ? 0 : size,
        }),
      )
      remaining = size
      entries++
    },
    data(chunk) {
      if (!Buffer.isBuffer(chunk) || remaining === undefined || chunk.length > remaining) {
        throw Error('Unexpected archive entry bytes')
      }
      write(chunk)
      remaining -= chunk.length
    },
    end(size) {
      if (remaining !== 0) throw Error('Incomplete archive entry')
      pad(size)
      remaining = undefined
    },
    finish() {
      if (remaining !== undefined) throw Error('Incomplete archive entry')
      write(zeros)
      return { sha256: hash.digest('hex'), bytes, entries }
    },
  }
}

async function verifyExisting(file, { sha256, bytes }, signal) {
  const info = await lstat(file, { bigint: true })
  if (!info.isFile() || info.size !== BigInt(bytes)) throw Error('Invalid cached archive: ' + file)
  const handle = await open(file, readFlags)
  try {
    if (!sameStat(info, await handle.stat({ bigint: true })) || relative(file, await realpath(file))) {
      throw Error('Invalid cached archive: ' + file)
    }
    const hash = createHash('sha256')
    const chunk = Buffer.allocUnsafe(64 * 1024)
    let length = 0
    for (;;) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(chunk)
      if (!bytesRead) break
      length += bytesRead
      if (length > bytes) throw Error('Invalid cached archive: ' + file)
      hash.update(chunk.subarray(0, bytesRead))
    }
    if (
      length !== bytes ||
      hash.digest('hex') !== sha256 ||
      !sameStat(info, await handle.stat({ bigint: true })) ||
      !sameStat(info, await lstat(file, { bigint: true }))
    ) {
      throw Error('Invalid cached archive: ' + file)
    }
    signal.throwIfAborted()
    if ((info.mode & 0o222n) !== 0n) await handle.chmod(0o444)
  } finally {
    await handle.close()
  }
}

/** Publish the completed file atomically with an exclusive same-filesystem link. */
export async function writeArchive(directory, signal, produce, maxBytes) {
  if (maxBytes !== undefined && (!Number.isSafeInteger(maxBytes) || maxBytes <= 0))
    throw new RangeError('Invalid archive byte budget.')
  signal.throwIfAborted()
  await mkdir(directory, { recursive: true })
  const output = await realpath(directory)
  const outputInfo = await lstat(output, { bigint: true })
  // Windows mkdtemp needs an explicit long-path prefix for the staging name.
  const stage = await mkdtemp(toNamespacedPath(join(output, '.test-artifact-')))
  const temporary = join(stage, 'archive')
  let staged = false
  try {
    const handle = await open(temporary, 'wx', 0o600)
    staged = true
    let info, metadata, verify
    try {
      const tar = tarWriter(handle.fd, signal, maxBytes)
      const produced = await produce(tar, output)
      metadata = produced?.metadata
      verify = produced?.verify
      info = tar.finish()
      await handle.sync()
    } finally {
      await handle.close()
    }
    await chmod(temporary, 0o444)
    await verify?.()
    if (
      !sameIdentity(outputInfo, await lstat(output, { bigint: true })) ||
      relative(output, await realpath(output))
    ) {
      throw Error('Archive output directory changed')
    }
    signal.throwIfAborted()
    const file = join(output, info.sha256 + '.tar')
    try {
      linkSync(temporary, file)
    } catch (error) {
      if (error.code !== 'EEXIST') throw error
      await verifyExisting(file, info, signal)
      signal.throwIfAborted()
    }
    return { file, ...info, ...metadata }
  } finally {
    try {
      if (staged) await unlink(temporary)
    } finally {
      await rmdir(stage)
    }
  }
}

export function writeEmptyEntry(tar, name, options) {
  tar.begin(name, options)
  tar.end(0)
}
