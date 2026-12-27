import { preferenceKey } from './workspace-preferences.mjs'
import { sideParent } from './side-session.mjs'
import { projectRows } from './project-rows.mjs'

const waits = ['approval/pending', 'question/pending', 'computer-use/pending']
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

// Keep just the live indicators and their receipt positions in this window.
// The selected conversation, titles and sort dates are not read receipts.
export function sessionActivity(tree, folderId, sessionId, birth) {
  const row = tree.activity?.get(folderId)?.get(sessionId)
  return birth && row?.birth === birth ? row : { running: false }
}

function activityRow(tree, folder, id, birth, sequence) {
  const all = tree.activity ??= new Map()
  if (!all.has(folder)) all.set(folder, new Map())
  const rows = all.get(folder)
  let row = rows.get(id)
  if (sequence && sequence < row?.sequence) return
  if (row?.birth !== birth) {
    row = { birth, running: false, pending: new Set() }
    rows.set(id, row)
  }
  if (sequence) row.sequence = sequence
  return row
}

function waitingFor(row, event, waiting) {
  if (waiting) row.pending.add(event)
  else row.pending.delete(event)
  row.waiting = waits.find(kind => row.pending.has(kind))
}

export function recordActivity(tree, scope, n) {
  const foreign = n.type === 'navigation/activity'
  const id = n.sessionId
  const target = foreign ? n.folderId : scope
  const event = foreign ? n.event : n.type === 'committed' ? n.record?.fact.type : n.type
  if (!target) return false
  if (event === 'disconnected') {
    for (const row of tree.activity?.get(target)?.values() ?? []) {
      row.sequence = row.waiting = undefined
      row.running = false
      row.pending.clear()
    }
    return true
  }
  const pending = waits.includes(event)
  if (!id || !(pending || changes.has(event) || event === 'turn/start')) return false
  const sequence = foreign ? n.sourceSequence : n.sequence
  if (sequence && sequence <= tree.activity?.get(target)?.get(id)?.sequence) return false
  if (changes.has(event)) lastActivity(tree, target, Date.now())
  if (pending && foreign && typeof n.waiting !== 'boolean') return false
  const waiting = n.waiting ?? Boolean(n.item)
  if (event === 'question/pending') {
    if (!foreign) tree.questions?.sync(target, id, n.item ?? null)
    else if (!waiting) tree.questions?.sync(target, id, null)
  }
  if (!n.birth || event === 'title/changed' || sideParent(id)) return changes.has(event)
  const row = activityRow(tree, target, id, n.birth, sequence)
  if (!row) return false
  if (pending) {
    waitingFor(row, event, waiting)
  } else if (event.startsWith('turn/')) {
    const revision = foreign ? n.revision : n.record?.revision
    if (!Number.isSafeInteger(revision) || revision <= (row.revision ?? 0)) return false
    row.revision = revision
    row.running = event === 'turn/start'
    const silent = foreign ? n.silent : event === 'turn/end' && !n.record.fact.answer &&
      !n.record.changeRevision && !n.record.goalReplyMissing
    if (!row.running && !silent) {
      row.unread = event
      row.unreadRevision = revision
    }
  }
  return true
}

// Opening can establish live state missed during a workspace handover. A
// loaded history never creates an unread notification on its own.
export function syncActivity(tree, scope, view) {
  if (!scope || !view?.birth || view.gap || sideParent(view.sessionId)) return
  const before = tree.activity?.get(scope)?.get(view.sessionId)
  const row = activityRow(tree, scope, view.sessionId, view.birth, view.sequence)
  if (!row || view.headRevision < row.revision) return
  const { running, waiting } = row
  row.running = Boolean(view.live)
  row.revision = view.headRevision
  waitingFor(row, 'approval/pending', !!view.approval)
  waitingFor(row, 'question/pending', !!view.question)
  return before !== row || row.running !== running || row.waiting !== waiting
}

export function activityNavigation(nav, scope, current, needsApproval = [], revealCurrent) {
  const { tree } = nav
  const local = new Map(nav.recordedSessions?.map(s => [s.id, s.birth]))
  function status(folderId, id, birth) {
    const row = sessionActivity(tree, folderId, id, birth)
    if (folderId === scope && birth && local.get(id) === birth && needsApproval.includes(id))
      return { ...row, waiting: 'approval/pending' }
    return row
  }
  const pending = [], unread = [], running = [], totals = new Map()
  for (const project of projectRows(nav.state, tree)) {
    const counts = [0, 0, 0]
    totals.set(project.id, counts)
    for (const folder of project.folders) {
      const entries = tree.activity?.get(folder.id)
      const ids = new Set(entries?.keys())
      if (folder.id === scope) for (const id of needsApproval) ids.add(id)
      for (const id of ids) {
        const birth = (folder.id === scope && local.get(id)) || entries?.get(id)?.birth
        if (!birth || sideParent(id) || folder.archived?.some(s => s.id === id && s.birth === birth)) continue
        const row = status(folder.id, id, birth)
        const target = { folder, id, birth }
        if (row.waiting) { pending.push(target); counts[0]++ }
        else if (row.running) { running.push(target); counts[1]++ }
        if (row.unread) { unread.push(target); counts[2]++ }
      }
    }
  }
  function next(rows) {
    if (!rows.length || nav.opening) return false
    const at = rows.findIndex(row => row.folder.id === scope && row.id === current)
    const { folder, id, birth } = rows[(at + 1) % rows.length]
    const live = status(folder.id, id, birth)
    if (!(rows === pending ? live.waiting : rows === unread ? live.unread : live.running)) return false
    if (rows === unread && folder.id === scope && id === current)
      revealCurrent?.({ folderId: scope, id, birth, revision: live.unreadRevision })
    nav.pickConversation(folder, id)
    return true
  }
  return {
    status, pendingCount: pending.length, runningCount: running.length, unreadCount: unread.length,
    nextPending: () => next(pending), nextRunning: () => next(running), nextUnread: () => next(unread),
    counts: id => totals.get(id) ?? [0, 0, 0],
  }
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
