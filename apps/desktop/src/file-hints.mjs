/** Subscribe before the initial read so an atomic save during setup can be observed. */
export function fileHints(bridge, sessionId, target, onHint) {
  const watchId = crypto.randomUUID()
  let active = true
  const stop = bridge.onEvent((event) => {
    if (
      active &&
      event.type === 'workspace/file-hint' &&
      event.sessionId === sessionId &&
      event.watchId === watchId
    )
      onHint(event)
  })
  const release = () => bridge.request('files/unwatch', { sessionId, watchId }).catch(() => {})
  const ready = bridge.request('files/watch', { sessionId, watchId, ...target }).then(
    (result) => {
      if (!active && result?.available) void release()
      return result
    },
    () => ({ available: false, reason: 'unavailable' }),
  )
  return {
    ready,
    close() {
      if (!active) return
      active = false
      stop()
      void release()
    },
  }
}

// One tree index per visible picker. A burst received during enumeration needs one
// follow-up read, never an abort/rebuild cycle for every low-level notification.
export function treeRefresh(reload) {
  let dirty = false,
    listed = false,
    timer
  const reading = new Set()
  function schedule() {
    if (!dirty || timer || reading.size) return
    timer = setTimeout(() => {
      timer = undefined
      if (reading.size || !dirty) return
      dirty = false
      reload()
    }, 60)
  }
  return {
    hasListing: () => listed || reading.size > 0,
    changed() {
      dirty = true
      schedule()
    },
    begin() {
      const key = Symbol()
      reading.add(key)
      return (finished = true) => {
        if (!reading.delete(key)) return
        if (finished) listed = true
        schedule()
      }
    },
    reset() {
      clearTimeout(timer)
      timer = undefined
      reading.clear()
      dirty = false
      listed = false
    },
  }
}

export function treeSubscriptions(bridge, sessionId, refresh, publish) {
  const watched = new Map()
  function updateStatus() {
    const entries = [...watched.values()]
    const issue = entries.some((s) => s.terminal)
      ? '此目錄的即時監看已中斷，可手動重新整理。'
      : entries.some((s) => s.available === false)
        ? '部分目錄無法即時監看，可手動重新整理。'
        : ''
    publish(issue, watched.get('.')?.available !== undefined)
  }
  function add(path) {
    const item = { terminal: false }
    watched.set(path, item)
    const subscription = fileHints(bridge, sessionId, { kind: 'directory', path }, (hint) => {
      if (watched.get(path) !== item) return
      if (hint.terminal) {
        item.terminal = true
        updateStatus()
      }
      refresh.changed()
    })
    item.stop = subscription.close
    void subscription.ready.then((result) => {
      if (watched.get(path) !== item) return
      item.available = !!result?.available
      updateStatus()
      // The initial listing is independent of the native watch. Reconcile after
      // a late subscription and newly expanded folders without discarding an active read.
      if (path !== '.' || (result?.available && refresh.hasListing())) refresh.changed()
    })
  }
  function remove(path) {
    const item = watched.get(path)
    watched.delete(path)
    item.stop()
  }
  return {
    sync(expanded) {
      const paths = new Set(['.', ...Array.from(expanded, (p) => p.replace(/\/$/, ''))])
      for (const path of watched.keys()) if (!paths.has(path)) remove(path)
      for (const path of paths) if (!watched.has(path)) add(path)
      updateStatus()
    },
    close() {
      for (const path of watched.keys()) remove(path)
    },
  }
}
