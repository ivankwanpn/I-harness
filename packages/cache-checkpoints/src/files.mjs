import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import * as fs from 'node:fs/promises'
import path from 'node:path'

const windows = process.platform === 'win32'
const uid = typeof process.getuid === 'function' ? BigInt(process.getuid()) : undefined
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
const statOptions = { bigint: true }

export function requireValid(condition) {
  if (!condition) throw new Error()
}

export function vaultLocation(directory) {
  requireValid(windows || uid !== undefined)
  requireValid(typeof directory === 'string' && directory.length > 0 && !directory.includes('\0'))
  const absolute = path.resolve(directory)
  const { root } = path.parse(absolute)
  const parts = absolute.slice(root.length).split(path.sep)
  requireValid(absolute !== root)
  if (windows) {
    requireValid(/^[a-z]:\\$/i.test(root))
    requireValid(parts.every(part => !/[<>:"|?*]|[ .]$/.test(part)
      && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part)))
  }
  return { root, parts }
}

function sameIdentity(a, b) {
  return !!a && !!b && a.ino !== 0n && a.ino === b.ino && a.dev === b.dev
}

export function sameFile(a, b) {
  if (!a || !b) return a === b
  // Reads can change atime without changing either the file or its contents.
  return sameIdentity(a, b) && a.mode === b.mode && a.uid === b.uid && a.gid === b.gid && a.nlink === b.nlink
    && a.size === b.size && a.birthtimeNs === b.birthtimeNs && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

async function lookup(filename) {
  try {
    return await fs.lstat(filename, statOptions)
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function checkDirectory(stat, managed) {
  requireValid(stat?.isDirectory() && stat.ino !== 0n)
  if (windows) return
  if (managed) {
    requireValid(stat.uid === uid && (stat.mode & 0o7777n) === 0o700n)
  } else {
    // A sticky ancestor such as /tmp also protects each trusted child from unlink.
    requireValid(stat.uid === uid || stat.uid === 0n)
    requireValid(!(stat.mode & 0o022n) || !!(stat.mode & 0o1000n))
  }
}

export async function generationTree(location, scope, generation, create = false) {
  const { root, parts } = location
  const tree = []
  let name = root
  let created = false
  const components = ['', ...parts, scope, generation]
  for (const [index, part] of components.entries()) {
    if (part) name = path.join(name, part)
    const managed = index >= parts.length
    let stat = await lookup(name)
    if (!stat && create && part) {
      await assertTree(tree)
      try {
        await fs.mkdir(name, { mode: 0o700 })
        created = index === components.length - 1
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
      stat = await lookup(name)
    }
    checkDirectory(stat, managed)
    tree.push({ name, stat, managed })
  }
  await assertTree(tree)
  return { tree, directory: name, created }
}

export async function assertTree(tree) {
  for (const { name, stat, managed } of tree) {
    const current = await lookup(name)
    checkDirectory(current, managed)
    requireValid(sameIdentity(stat, current))
  }
  if (windows && tree.length) {
    const { name } = tree.at(-1)
    const canonical = await fs.realpath(name)
    requireValid(canonical.toLowerCase() === name.toLowerCase())
  }
}

export async function fileIdentity(filename) {
  const stat = await lookup(filename)
  if (stat) {
    requireValid(stat.isFile() && stat.ino !== 0n && stat.nlink === 1n)
    requireValid(windows || (stat.uid === uid && (stat.mode & 0o7777n) === 0o600n))
  }
  return stat
}

export async function assertFile(filename, expected) {
  requireValid(sameFile(await fileIdentity(filename), expected))
}

export async function readFile(tree, filename, limit) {
  await assertTree(tree)
  const identity = await fileIdentity(filename)
  if (!identity) return
  const handle = await fs.open(filename, readFlags)
  let bytes
  try {
    requireValid(sameFile(identity, await handle.stat(statOptions)))
    if (limit === undefined) {
      bytes = await handle.readFile()
    } else {
      requireValid(identity.size <= BigInt(limit))
      bytes = Buffer.alloc(Number(identity.size))
      let offset = 0
      while (offset < bytes.length) {
        const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset)
        requireValid(bytesRead > 0)
        offset += bytesRead
      }
    }
    requireValid(sameFile(identity, await handle.stat(statOptions)))
    await assertTree(tree)
    await assertFile(filename, identity)
    return { bytes, identity }
  } catch (error) {
    bytes?.fill(0)
    throw error
  } finally {
    await handle.close()
  }
}

export async function writeAtomic(location, target, bytes, expected, beforePublish) {
  const { tree, directory } = location
  await assertTree(tree)
  const temporary = path.join(directory, '.' + randomBytes(16).toString('hex') + '.tmp')
  const handle = await fs.open(temporary, 'wx', 0o600)
  try {
    requireValid(sameIdentity(await fileIdentity(temporary), await handle.stat(statOptions)))
    await handle.writeFile(bytes)
    await handle.sync()
    await beforePublish()
    const source = await fileIdentity(temporary)
    requireValid(sameFile(source, await handle.stat(statOptions)))
    await assertFile(target, expected)
    if (expected) {
      await fs.rename(temporary, target)
    } else {
      // link publishes complete bytes and atomically refuses an existing name.
      await fs.link(temporary, target)
    }
  } finally {
    try {
      // A moved or substituted name belongs to someone else, even if the name
      // looks like ours. Keep the original handle live to prevent inode reuse.
      await assertTree(tree)
      const stat = await lookup(temporary)
      if (sameIdentity(stat, await handle.stat(statOptions))) await fs.unlink(temporary)
    } finally {
      await handle.close()
    }
  }
}
