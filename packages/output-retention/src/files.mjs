import { createHash, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath, unlink } from 'node:fs/promises'
import path from 'node:path'

const stats = { bigint: true }
const readFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)
const hash = (...fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex')
const windows = process.platform === 'win32'

function requireSafe(condition) {
  if (!condition) throw new Error('Unsafe output location')
}

// Never expose filesystem paths (including those in native errors) to the caller.
async function checked(operation) {
  try {
    return await operation()
  } catch {
    throw Object.assign(new Error('Retained output unavailable'), { code: 'OUTPUT_UNAVAILABLE' })
  }
}

function directoryName(root) {
  requireSafe(typeof root === 'string' && root.isWellFormed() && path.isAbsolute(root))
  const name = windows ? root.replaceAll('/', '\\') : root
  const base = path.parse(name).root
  requireSafe(!windows || /^[a-z]:\\$/i.test(base))
  const parts = name.slice(base.length).split(path.sep)
  if (parts.at(-1) === '') parts.pop()
  requireSafe(parts.length > 0)
  for (const part of parts) {
    requireSafe(part && part !== '.' && part !== '..' && !/[\x00-\x1f\x7f]/.test(part))
    if (windows) {
      requireSafe(!/[<>:"|?*]|[ .]$/.test(part))
      requireSafe(!/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))
    }
  }
  return path.join(base, ...parts)
}

function sameFile(a, b) {
  return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev && a.birthtimeNs === b.birthtimeNs
}

function privateFile(stat) {
  requireSafe(stat.isFile() && stat.nlink === 1n && stat.ino !== 0n)
  requireSafe(windows || (stat.uid === BigInt(process.getuid()) && !(stat.mode & 0o077n)))
  return stat
}

async function lookup(file) {
  try {
    return privateFile(await lstat(file, stats))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

export async function openFiles(root, workspaceId, sessionId) {
  const directory = await checked(() => directoryName(root))
  const identity = await checked(() => lstat(directory, stats))
  async function checkRoot() {
    const current = await lstat(directory, stats)
    requireSafe(current.isDirectory() && sameFile(current, identity))
    requireSafe(windows || (current.uid === BigInt(process.getuid()) && !(current.mode & 0o022n)))
    requireSafe(path.relative(directory, await realpath(directory)) === '')
  }
  await checked(checkRoot)

  // The random token exists only in the writer and the completed receipt. A directory
  // entry reveals neither the token nor a usable ref. No rename can clobber a peer.
  const scope = hash('ih-neo/output/v1', workspaceId, sessionId, String(identity.dev), String(identity.ino))
  const fileFor = (token) => path.join(directory, hash(scope, token) + '.out')
  function reference(token, stat) {
    const version = [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size]
    return 'or1.' + token + '.' + hash(scope, token, version.map(String))
  }

  function draft() {
    const token = randomBytes(16).toString('hex')
    const file = fileFor(token)
    let handle, owned

    async function verify() {
      await checkRoot()
      const current = await lookup(file)
      requireSafe(current && sameFile(current, owned))
      return current
    }

    async function start() {
      await checkRoot()
      handle = await open(file, 'wx', 0o600)
      owned = privateFile(await handle.stat(stats))
      await verify()
    }

    return {
      write(chunk) {
        return checked(async () => {
          if (!handle) await start()
          else await verify()
          await handle.writeFile(chunk)
        })
      },
      publish(bytes) {
        return checked(async () => {
          if (!handle) await start()
          await handle.sync()
          await handle.close()
          handle = undefined
          // Windows can finalize modification times when the last writer closes.
          const current = await verify()
          requireSafe(current.size === BigInt(bytes))
          return reference(token, current)
        })
      },
      discard() {
        return checked(async () => {
          try {
            if (!owned && !handle) return
            owned ??= privateFile(await handle.stat(stats))
            await checkRoot()
            const current = await lookup(file)
            if (current && sameFile(current, owned)) await unlink(file)
          } finally {
            await handle?.close()
          }
        })
      },
    }
  }

  async function access(ref, read) {
    return checked(async () => {
      requireSafe(typeof ref === 'string' && /^or1\.[a-f0-9]{32}\.[a-f0-9]{64}$/.test(ref))
      const token = ref.split('.')[1]
      const file = fileFor(token)
      await checkRoot()
      const stat = await lookup(file)
      if (!stat && !read) return false
      requireSafe(stat && reference(token, stat) === ref)
      const handle = await open(file, readFlags)
      try {
        requireSafe(reference(token, privateFile(await handle.stat(stats))) === ref)
        const result = read && (await read(handle, Number(stat.size)))
        await checkRoot()
        const current = await lookup(file)
        requireSafe(current && reference(token, current) === ref)
        if (read) return result
        await unlink(file)
        return true
      } finally {
        await handle.close()
      }
    })
  }

  return { draft, access }
}
