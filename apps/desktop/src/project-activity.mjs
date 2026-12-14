import { preferenceKey } from './workspace-preferences.mjs'

const waits = new Set(['approval/pending', 'question/pending'])
const changes = new Set([
  'input/admitted',
  'title/changed',
  'turn/end',
  'turn/stopped',
  'turn/failed',
  'turn/interrupted',
])

// Dates are for sorting only. This cache never changes the project revision or
// grants an application permission to open a folder in the background.
export function lastActivity(tree, id, at = 0) {
  if (!tree?.dates || !id) return
  if (!tree.dates.has(id)) {
    let saved
    try {
      saved = Number(localStorage.getItem(preferenceKey(id, 'last-activity')))
    } catch {}
    tree.dates.set(id, Number.isSafeInteger(saved) && saved > 0 ? saved : 0)
  }
  if (Number.isSafeInteger(at) && at > tree.dates.get(id)) {
    tree.dates.set(id, at)
    try {
      localStorage.setItem(preferenceKey(id, 'last-activity'), String(at))
    } catch {}
  }
  return tree.dates.get(id) || undefined
}

export function recordActivity(tree, scope, n) {
  const foreign = n.type === 'navigation/activity'
  const id = n.sessionId
  const target = foreign ? n.folderId : scope
  const event = foreign ? n.event : n.type === 'committed' ? n.record?.fact.type : n.type
  if (!target || !id) return false
  if (waits.has(event)) {
    // A secondary attention notification carries no authoritative waiting state.
    if (foreign && typeof n.waiting !== 'boolean') return false
    const waiting = foreign ? n.waiting : Boolean(n.item)
    if (event === 'question/pending') {
      if (!foreign) tree.questions?.sync(target, id, n.item ?? null)
      else if (!waiting) tree.questions?.sync(target, id, null)
    }
    const pending = (tree.waiting ??= new Map())
    if (waiting) {
      if (!pending.has(target)) pending.set(target, new Map())
      pending.get(target).set(id, event)
    } else if (pending.get(target)?.get(id) === event) {
      pending.get(target).delete(id)
      if (!pending.get(target).size) pending.delete(target)
    }
    return true
  }
  if (!changes.has(event)) return false
  lastActivity(tree, target, Date.now())
  if (foreign && event.startsWith('turn/')) {
    if (!tree.activity.has(target)) tree.activity.set(target, new Map())
    tree.activity.get(target).set(id, event)
  }
  return true
}

export function projectChangeCounts(value) {
  const result = { source: value.source, statistics: value.statistics }
  if (!value.sources?.length) return result
  const rows = [value, ...value.sources].filter((r) => r.statistics?.files)
  if (!rows.length) return result
  result.sourceId = rows[0].id ?? ''
  result.statistics = Object.fromEntries(
    ['files', 'insertions', 'deletions', 'binary'].map((key) => [
      key,
      rows.reduce((total, r) => total + (r.statistics[key] ?? 0), 0),
    ]),
  )
  return result
}
