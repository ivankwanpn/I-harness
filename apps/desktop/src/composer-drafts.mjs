// One identity per delivery, including steer and aside. A view may have unsaved
// text of its own. That text must never be treated as a durable submission.
export function composerDrafts(storage, locks = globalThis.navigator?.locks) {
  const unsaved = new Map()
  const observed = new Map()
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b)
  const exclusive = (key, task) =>
    locks ? locks.request('neo-draft:' + key, task) : Promise.resolve().then(task)
  function persisted(key) {
    const raw = storage.getItem(key)
    if (raw === null) return { text: '' }
    const row = JSON.parse(raw)
    if (typeof row?.text !== 'string') throw Error('無法核對本機草稿。')
    return row
  }
  function read(key) {
    if (unsaved.has(key)) return unsaved.get(key)
    try {
      const row = persisted(key)
      observed.set(key, JSON.stringify(row))
      return row
    } catch {
      return { text: '' }
    }
  }
  // A sidebar lookup must not advance the editor's conflict baseline.
  function hasUnsentText(key) {
    try {
      const row = unsaved.has(key) ? unsaved.get(key) : persisted(key)
      return !hasAttempt(row) && Boolean(row.text.trim())
    } catch {
      return false
    }
  }
  function save(key, value) {
    const raw = JSON.stringify(value)
    storage.setItem(key, raw)
    if (storage.getItem(key) !== raw) throw Error('本機草稿已改變。')
    observed.set(key, raw)
    unsaved.delete(key)
  }
  function write(key, value) {
    try {
      const before = JSON.stringify(persisted(key))
      if (observed.has(key) && observed.get(key) !== before) throw Error('其他視窗已更新這份草稿。')
      observed.set(key, before)
      save(key, value)
      return true
    } catch {
      unsaved.set(key, value)
      return false
    }
  }
  function acknowledge(key, attempt) {
    if (!sameAttempt(read(key), attempt)) return false
    try {
      if (!sameAttempt(persisted(key), attempt)) return false
      return write(key, { text: '' })
    } catch {
      return false
    }
  }
  async function begin(key, original, pending, stillCurrent = () => true) {
    return exclusive(key, () => {
      if (!stillCurrent() || hasAttempt(original) || !hasAttempt(pending)) return false
      if (unsaved.has(key) && !same(unsaved.get(key), original)) return false
      try {
        const saved = persisted(key)
        if (!same(saved, original)) {
          // A quota failure can be retried with the same in-memory text, but
          // never over a newer draft from a different window.
          if (!same(unsaved.get(key), original) || observed.get(key) !== JSON.stringify(saved)) return false
        }
        save(key, pending)
        return true
      } catch {
        unsaved.set(key, original)
        return false
      }
    })
  }
  async function settle(key, attempt, next = { text: '' }, cleanup) {
    return exclusive(key, async () => {
      const matches = () => !unsaved.has(key) && sameAttempt(persisted(key), attempt)
      if (!matches()) return false
      // Delete only image IDs of this exact admitted attempt. An IndexedDB
      // error leaves the same identity available for a later receipt check.
      if (cleanup) await cleanup()
      if (!matches()) return false
      try {
        save(key, next)
        return true
      } catch {
        return false
      }
    })
  }
  return { read, write, acknowledge, begin, settle, hasUnsentText, isUnsaved: (key) => unsaved.has(key) }
}

export function hasAttempt(value) {
  return Boolean(value?.inputId || value?.steerId || value?.asideId)
}
export function sameAttempt(current, attempt) {
  return hasAttempt(attempt) && (current === attempt || JSON.stringify(current) === JSON.stringify(attempt))
}
