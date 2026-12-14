import path from 'node:path'
import { eventName, targetParts, validRootTail } from './paths.mjs'
import { createLease } from './lease.mjs'

const windows = process.platform === 'win32'
const overflowCodes = new Set(['ERR_FS_WATCH_QUEUE_OVERFLOW', 'ENOBUFS', 'EOVERFLOW'])

function invalidate(reason, terminal = true) {
  return { type: 'rescan-required', reason, terminal }
}

function ancestors(root) {
  const paths = [root]
  while (path.dirname(paths.at(-1)) !== paths.at(-1)) paths.push(path.dirname(paths.at(-1)))
  return paths.reverse()
}

export async function bindWorkspace(root, { historyLimit = 64 } = {}, { lstat, watch }) {
  if (
    typeof root !== 'string' ||
    root.includes('\0') ||
    !path.isAbsolute(root) ||
    (windows && !/^[a-z]:[/\\]/iu.test(root)) ||
    !validRootTail(root.slice(path.parse(root).root.length), windows)
  ) {
    throw new TypeError('Expected an absolute local workspace directory')
  }
  if (!Number.isInteger(historyLimit) || historyLimit < 1 || historyLimit > 1024) {
    throw new RangeError('historyLimit must be an integer from 1 to 1024')
  }

  async function metadata(absolute) {
    try {
      return await lstat(absolute, { bigint: true })
    } catch (error) {
      if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return undefined
      throw error
    }
  }

  async function directoryId(absolute) {
    const stats = await metadata(absolute)
    return stats?.isDirectory() && !stats.isSymbolicLink() && stats.ino !== 0n
      ? `${stats.dev}:${stats.ino}`
      : undefined
  }

  const rootChain = []
  for (const absolute of ancestors(path.resolve(root))) {
    const id = await directoryId(absolute)
    if (!id) throw new Error('Workspace ancestry must consist of identifiable real directories')
    if (rootChain.some((node) => node.id === id)) throw new Error('Watch path repeats a directory identity')
    rootChain.push({ absolute, id })
  }

  let revision = 0n
  let closed = false
  let rootChanged = false
  const subscriptions = new Set()
  const directories = new Map()

  function drop(entry) {
    if (directories.get(entry.id) !== entry) return
    directories.delete(entry.id)
    entry.handle.close()
  }

  function invalidateRoot() {
    if (rootChanged || closed) return
    rootChanged = true
    for (const sub of subscriptions) sub.stop(invalidate('root-changed'))
  }

  function backendEnded(entry, reason) {
    if (directories.get(entry.id) !== entry) return
    drop(entry)
    for (const sub of entry.routes.keys()) sub.stop(invalidate(reason))
  }

  function dispatch(entry, event, filename) {
    if (directories.get(entry.id) !== entry) return
    const name = eventName(filename, windows)
    const ambiguous = name === null || (event !== 'rename' && event !== 'change')
    for (const [sub, route] of entry.routes) {
      if (ambiguous) {
        sub.queue('ambiguous-event')
      } else if (route.listing || name === route.name) {
        // An ancestry hint only needs an identity check.
        sub.queue(route.guard ? 'guard' : 'change')
      } else if (windows && name.toLowerCase() === route.name.toLowerCase()) {
        sub.queue('ambiguous-event')
      }
    }
  }

  function attach(node, sub, route) {
    let entry = directories.get(node.id)
    if (!entry) {
      entry = { id: node.id, routes: new Map() }
      entry.handle = watch(node.absolute, { encoding: 'buffer', recursive: false }, (event, filename) =>
        dispatch(entry, event, filename),
      )
      entry.handle.on('error', (error) => {
        backendEnded(entry, overflowCodes.has(error.code) ? 'overflow' : 'watcher-error')
      })
      entry.handle.on('close', () => backendEnded(entry, 'watcher-closed'))
      directories.set(node.id, entry)
    }
    entry.routes.set(sub, route)
    return entry
  }

  async function subscribe(target, { signal } = {}) {
    signal?.throwIfAborted()
    if (closed || rootChanged) throw new Error('Workspace watch is no longer available')
    const parts = targetParts(target, windows)
    const file = target.kind === 'file'
    const directoryParts = file ? parts.slice(0, -1) : parts
    const chain = [...rootChain]
    const held = new Set()
    let active = true
    let ready = false
    let failure
    let pending
    let checking = false
    let leaf
    const { lease, publish } = createLease(revision, historyLimit, release, signal)
    const sub = { queue, stop, close: lease.close }
    subscriptions.add(sub)

    function release() {
      active = false
      subscriptions.delete(sub)
      for (const entry of held) {
        entry.routes.delete(sub)
        if (entry.routes.size === 0) drop(entry)
      }
      held.clear()
    }

    function stop(event) {
      if (!active) return
      failure = event.reason
      publish(++revision, event)
    }

    function assertActive() {
      signal?.throwIfAborted()
      if (!active) throw new Error(failure ?? 'Workspace watch closed during subscribe')
    }

    async function matchesChain() {
      for (const [index, node] of chain.entries()) {
        const found = await directoryId(node.absolute)
        if (!active) return false
        if (found === node.id) continue
        if (index < rootChain.length) invalidateRoot()
        else stop(invalidate('directory-changed'))
        return false
      }
      return true
    }

    async function inspectFile(initial) {
      if (!file) return
      const stats = await metadata(leaf)
      if (!active) return
      if (stats?.isFile() && !stats.isSymbolicLink()) return
      if (initial) throw new Error('File watch target must be an existing regular file')
      if (stats) stop(invalidate('target-changed'))
    }

    function queue(hint) {
      if (pending !== 'ambiguous-event' && (hint !== 'guard' || pending === undefined)) pending = hint
      if (ready && !checking) void flush()
    }

    async function flush() {
      checking = true
      try {
        while (active && pending !== undefined) {
          const hint = pending
          pending = undefined
          if (!(await matchesChain())) return
          if (hint === 'guard') continue
          await inspectFile(false)
          if (!active) return
          if (file && !(await matchesChain())) return
          publish(++revision, hint === 'ambiguous-event' ? invalidate(hint, false) : { type: 'change' })
        }
      } catch {
        stop(invalidate('validation-error'))
      } finally {
        checking = false
      }
    }

    try {
      // Check each prefix before resolving the next. Arm its parent before the final verification.
      for (const [index, node] of rootChain.entries()) {
        const id = await directoryId(node.absolute)
        assertActive()
        if (id !== node.id) {
          invalidateRoot()
          assertActive()
        }
        arm(node, rootChain[index + 1] ? path.basename(rootChain[index + 1].absolute) : directoryParts[0])
      }
      for (const [index, part] of directoryParts.entries()) {
        const absolute = path.join(chain.at(-1).absolute, part)
        const id = await directoryId(absolute)
        assertActive()
        if (!id) throw new Error('Watch target ancestry must consist of identifiable real directories')
        if (chain.some((node) => node.id === id)) throw new Error('Watch path repeats a directory identity')
        const node = { absolute, id }
        chain.push(node)
        arm(node, directoryParts[index + 1])
      }
      const parent = chain.at(-1).absolute
      leaf = file ? path.join(parent, parts.at(-1)) : undefined
      await matchesChain()
      assertActive()
      await inspectFile(true)
      assertActive()
      if (file) {
        await matchesChain()
        assertActive()
      }
      ready = true
      if (pending !== undefined) void flush()
      return lease
    } catch (error) {
      lease.close()
      throw error
    }

    function arm(node, nextName) {
      const route =
        nextName !== undefined
          ? { name: nextName, guard: true }
          : file
            ? { name: parts.at(-1) }
            : { listing: true }
      held.add(attach(node, sub, route))
    }
  }

  return Object.freeze({
    subscribe,
    close() {
      if (closed) return
      closed = true
      for (const sub of subscriptions) sub.close()
    },
  })
}
