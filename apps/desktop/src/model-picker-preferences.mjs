// Shared by the local pickers. Store only public catalog coordinates, never
// a directory entry, a session selection, an effort or a search string.
export const pickerStorageKey = 'neo-model-picker-v1'
export const routeKey = ({ profile, protocol, model }) => JSON.stringify([profile ?? null, protocol ?? null, model])

function keys(rows) {
  if (!Array.isArray(rows)) return []
  const result = new Set()
  for (const tuple of rows) {
    if (!Array.isArray(tuple) || tuple.length !== 3) continue
    const [profile, protocol, model] = tuple
    if ((profile === null || typeof profile === 'string') && (protocol === null || typeof protocol === 'string') &&
        typeof model === 'string' && model) result.add(routeKey({ profile, protocol, model }))
  }
  return [...result]
}

export function pickerPreferences() {
  let value
  try { value = JSON.parse(localStorage.getItem(pickerStorageKey)) } catch { /* Storage may be unavailable. */ }
  return { favorites: keys(value?.favorites), recent: keys(value?.recent).slice(0, 5) }
}

export function updatePickerPreferences(key, favorite) {
  const current = pickerPreferences()
  if (favorite === undefined) {
    current.recent = [key, ...current.recent.filter(k => k !== key)].slice(0, 5)
  } else {
    current.favorites = current.favorites.filter(k => k !== key)
    if (favorite) current.favorites.unshift(key)
  }
  try {
    localStorage.setItem(pickerStorageKey, JSON.stringify({
      favorites: current.favorites.map(k => JSON.parse(k)),
      recent: current.recent.map(k => JSON.parse(k)),
    }))
    return current
  } catch { /* A preference write must never block a model choice. */ }
}

// A saved key can only move an existing route. Missing or changed connections
// cannot become selectable through preferences. Searching keeps provider order.
export function pickerGroups(choices, preferences, searching) {
  const remaining = new Map(choices.map(item => [routeKey(item), item]))
  const groups = []
  if (!searching) {
    for (const kind of ['favorites', 'recent']) {
      const items = []
      for (const key of preferences[kind]) {
        const item = remaining.get(key)
        if (item) items.push(item)
        remaining.delete(key)
      }
      if (items.length) groups.push({ kind, items })
    }
  }
  const providers = new Map()
  for (const item of remaining.values()) {
    if (!providers.has(item.profile)) providers.set(item.profile, [])
    providers.get(item.profile).push(item)
  }
  for (const [profile, items] of providers) groups.push({ kind: 'provider', profile, items })
  return groups
}
