import { preferenceKey } from './workspace-preferences.mjs'

// Match sessionName in workspace-settings.mjs before using a cached preference.
function validId(id) {
  return (
    typeof id === 'string' &&
    id.length <= 200 &&
    id.trim() &&
    !/[\\/<>:"|?*\u0000-\u001f]/u.test(id) &&
    !/[. ]$/.test(id) &&
    !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(id)
  )
}

// One identity per delivery, including steer and aside. A view may have unsaved
// text of its own. That text must never be treated as a durable submission.
export function composerDrafts(storage, locks = globalThis.navigator?.locks) {
  const unsaved = new Map()
  const observed = new Map()
  const remembered = new Map()
  const listeners = new Map()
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
  function preference(scope, kind) {
    try {
      return JSON.parse(storage.getItem(preferenceKey(scope, kind)))
    } catch {}
  }
  function indexed(scope) {
    const ids = preference(scope, 'draft-ids')
    return new Set([...(Array.isArray(ids) ? ids.filter(validId) : []), ...(remembered.get(scope) ?? [])])
  }
  // Only an unwritten starting conversation needs to outlive the saved selection.
  // The index contains IDs only. It is never proof that a draft exists.
  function rememberSession(scope, current, recorded) {
    const ids = indexed(scope)
    const before = [...ids]
    // A direct New chat from another project can replace a pre-index selection
    // without ever mounting its composer.
    for (const id of [current, preference(scope, 'selected')]) {
      if (id !== 'main' && validId(id)) ids.add(id)
    }
    for (const { id } of recorded) ids.delete(id)
    if (!remembered.has(scope) && same(before, [...ids])) return
    try {
      storage.setItem(preferenceKey(scope, 'draft-ids'), JSON.stringify([...ids]))
      remembered.delete(scope)
    } catch {
      remembered.set(scope, ids)
    }
  }
  function draftIds(scope, initial) {
    return new Set(['main', initial, preference(scope, 'selected'), ...indexed(scope)].filter(validId))
  }
  // Never advance the editor's conflict baseline. Only a verified empty
  // composer can be a candidate for a separate, image-only draft.
  function draftStatus(key) {
    try {
      const row = unsaved.has(key) ? unsaved.get(key) : persisted(key)
      if (!hasAttempt(row)) return row.text.trim() ? 'text' : 'empty'
    } catch {}
  }
  function watch(key, listener) {
    if (!listeners.has(key)) listeners.set(key, new Set())
    const group = listeners.get(key)
    group.add(listener)
    return () => {
      group.delete(listener)
      if (!group.size) listeners.delete(key)
    }
  }
  function changed(key) {
    listeners.get(key)?.forEach((notify) => notify())
  }
  function save(key, value) {
    const raw = JSON.stringify(value)
    storage.setItem(key, raw)
    if (storage.getItem(key) !== raw) throw Error('本機草稿已改變。')
    observed.set(key, raw)
    unsaved.delete(key)
    changed(key)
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
      changed(key)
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
  return {
    read,
    write,
    acknowledge,
    begin,
    settle,
    rememberSession,
    draftIds,
    draftStatus,
    watch,
    hasUnsentText: (key) => draftStatus(key) === 'text',
    isUnsaved: (key) => unsaved.has(key),
  }
}

export function hasAttempt(value) {
  return Boolean(value?.inputId || value?.steerId || value?.asideId)
}
export function sameAttempt(current, attempt) {
  return hasAttempt(attempt) && (current === attempt || JSON.stringify(current) === JSON.stringify(attempt))
}
