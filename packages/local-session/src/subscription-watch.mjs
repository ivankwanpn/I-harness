import path from 'node:path'
import { watch } from 'node:fs'
import { lstat } from 'node:fs/promises'

// The gateway replaces the state file atomically. Reading it also reapplies
// owner permissions on Windows. That metadata-only event must not trigger
// another read. Never inspect the contents or use ctime for invalidation.
export async function subscriptionRevision(directory) {
  try {
    const stat = await lstat(path.join(directory, 'management.json'), { bigint: true })
    if (stat.isFile()) return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join('.')
  } catch (error) {
    if (error.code === 'ENOENT') return 'absent'
  }
  return undefined
}

export function watchSubscription(directory, initial, changed, lost) {
  let observed = initial
  let closed = false
  let dirty = false
  let reading = false
  let source

  function close() {
    if (closed) return
    closed = true
    source?.close()
  }
  function unavailable() {
    if (closed) return
    close()
    lost()
  }
  async function reconcile() {
    if (closed) return
    dirty = true
    if (reading) return
    reading = true
    try {
      while (dirty && !closed) {
        dirty = false
        const current = await subscriptionRevision(directory)
        if (closed) return
        if (current === undefined) return unavailable()
        if (current === observed) continue
        observed = current
        changed()
      }
    } finally {
      reading = false
    }
  }
  function hint() {
    void reconcile().catch(unavailable)
  }
  source = watch(directory, { persistent: false }, (_event, filename) => {
    if (filename == null || String(filename).toLowerCase() === 'management.json') hint()
  })
  source.on('error', unavailable)
  // A browser can finish between the first status read and our subscription.
  hint()
  return { close }
}
