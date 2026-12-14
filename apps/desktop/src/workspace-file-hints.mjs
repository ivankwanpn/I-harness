import { createWorkspaceWatch } from '@ih-neo/workspace-watch'
import { localFailure } from '@ih-neo/local-session'

/** A renderer owns each subscription by session and tab. Notifications never carry file contents. */
export function workspaceFileHints(root, post, bind = createWorkspaceWatch) {
  const entries = new Map()
  let binding,
    closed = false
  async function watcher() {
    if (!binding) {
      const request = bind(root)
      binding = request
      void request.catch(() => {
        if (binding === request) binding = undefined
      })
    }
    return binding
  }
  const keyOf = (sessionId, id) => JSON.stringify([sessionId, id])
  function release(sessionId, id) {
    const key = keyOf(sessionId, id),
      entry = entries.get(key)
    if (!entry) return
    entries.delete(key)
    entry.stop.abort()
    entry.lease?.close()
  }
  async function launch(entry, target, authorize, signal) {
    const live = AbortSignal.any([entry.stop.signal, signal])
    const retire = () => {
      if (entries.get(keyOf(entry.sessionId, entry.id)) === entry) release(entry.sessionId, entry.id)
      else entry.lease?.close()
    }
    live.addEventListener('abort', retire, { once: true })
    try {
      live.throwIfAborted()
      if (!(await authorize())) return { available: false, reason: 'immutable' }
      live.throwIfAborted()
      const hub = await watcher()
      live.throwIfAborted()
      entry.lease = await hub.subscribe(target, { signal: live })
      live.throwIfAborted()
      const lease = entry.lease
      entry.drain = (async () => {
        let cursor = lease.cursor
        try {
          for (;;) {
            const hint = await lease.next(cursor)
            if (!hint || live.aborted || closed) break
            cursor = hint.cursor
            post(entry.sessionId, {
              type: 'workspace/file-hint',
              watchId: entry.id,
              revision: String(hint.revision),
              reason: hint.type === 'change' ? 'change' : hint.reason,
              terminal: hint.type === 'rescan-required' && hint.terminal,
            })
            if (hint.terminal) break
          }
        } catch {
          if (!live.aborted && !closed)
            post(entry.sessionId, {
              type: 'workspace/file-hint',
              watchId: entry.id,
              reason: 'watcher-error',
              terminal: true,
            })
        } finally {
          live.removeEventListener('abort', retire)
          retire()
        }
      })()
      return { available: true }
    } catch {
      return { available: false, reason: live.aborted ? 'closed' : 'unavailable' }
    } finally {
      if (!entry.drain) {
        live.removeEventListener('abort', retire)
        retire()
      }
    }
  }
  function start(sessionId, p, authorize, signal) {
    if (
      closed ||
      typeof p.watchId !== 'string' ||
      !/^[0-9a-f-]{36}$/i.test(p.watchId) ||
      !['file', 'directory'].includes(p.kind) ||
      typeof p.path !== 'string' ||
      Object.keys(p).some((k) => !['sessionId', 'watchId', 'path', 'kind'].includes(k))
    )
      throw localFailure('INVALID_FILE_WATCH', '無法核對檔案監看的對象。')
    const key = keyOf(sessionId, p.watchId),
      old = entries.get(key)
    if (old) {
      if (old.kind !== p.kind || old.path !== p.path)
        throw localFailure('FILE_WATCH_CONFLICT', '此監看身分已用於其他位置。')
      return old.ready
    }
    const entry = { sessionId, id: p.watchId, path: p.path, kind: p.kind, stop: new AbortController() }
    entries.set(key, entry)
    entry.ready = launch(entry, { kind: p.kind, path: p.path }, authorize, signal)
    return entry.ready
  }
  async function close() {
    closed = true
    const current = [...entries.values()]
    for (const e of current) release(e.sessionId, e.id)
    try {
      ;(await binding)?.close()
    } catch {}
    await Promise.allSettled(
      current.map(async (e) => {
        await e.ready
        await e.drain
      }),
    )
  }
  return { start, release, close }
}
