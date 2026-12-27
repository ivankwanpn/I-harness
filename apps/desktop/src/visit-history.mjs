import { useCallback, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { sideParent } from './side-session.mjs'

const sameChat = (a, b) => !!a && !!b && a.folderId === b.folderId && a.sessionId === b.sessionId
const same = (a, b) => sameChat(a, b) && a.birth === b.birth

// A window keeps only destinations and display labels. The composer and
// timeline already own drafts and reading positions for each generation.
export function createVisitHistory() {
  const listeners = new Set()
  let state = { entries: [], index: -1, recent: [], pending: null }
  function publish(next) {
    state = next
    for (const notify of listeners) notify()
  }
  function onOpen({ folderId, sessionId, birth, title }) {
    if (!folderId || !sessionId || sideParent(sessionId) || (birth != null && !/^[a-f0-9]{64}$/.test(birth))) return
    const { pending, recent } = state
    let { entries, index } = state
    const previous = entries[index]
    const entry = { folderId, sessionId, birth: birth ?? undefined, ...(typeof title === 'string' && title && { title }) }
    if (pending && same(pending.entry, entry) && pending.index !== undefined) {
      // A traversal is committed by the actual open, never by a click.
      index = pending.index
    } else if (same(previous, entry)) {
      if (!pending && (!title || title === previous.title)) return
      entries = entries.with(index, entry)
    } else if (sameChat(previous, entry) && !previous.birth && birth) {
      // The first write promotes the draft in place, including older visits.
      entries = entries.map(item => same(item, previous) ? entry : item)
    } else {
      entries = [...entries.slice(0, index + 1), entry].slice(-50)
      index = entries.length - 1
    }
    publish({ entries, index, pending: null,
      recent: [entry, ...recent.filter(item => !sameChat(item, entry))].slice(0, 12) })
  }
  function begin(entry, index) {
    if (state.pending || same(state.entries[state.index], entry)) return
    const pending = { entry, index }
    publish({ ...state, pending })
    return pending
  }
  function failed(pending, code) {
    if (!pending || pending !== state.pending) return
    if (code !== 'VISIT_UNAVAILABLE') return publish({ ...state, pending: null })
    // Only a verified missing/replaced destination can be retired. An
    // unavailable host or an incomplete list must remain retryable.
    const keep = item => !same(item, pending.entry)
    const index = state.entries.slice(0, state.index + 1).filter(keep).length - 1
    publish({ entries: state.entries.filter(keep), index, recent: state.recent.filter(keep), pending: null })
  }
  return {
    snapshot: () => state,
    subscribe(notify) {
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
    onOpen, begin, failed,
  }
}

export function useVisitHistory({ navigation, scope, current, embedded, openLocal }) {
  const history = navigation.tree.visits
  const state = useSyncExternalStore(history.subscribe, history.snapshot)
  const selection = useMemo(() => ({ scope, current }), [scope, current])
  const owner = useRef()
  useLayoutEffect(() => {
    owner.current = selection
    return () => { owner.current = null }
  }, [selection])
  const onOpen = useCallback(view => {
    if (owner.current !== selection || embedded || !scope || !current || view?.sessionId !== current || view.gap) return
    // open() and the first-birth effect may report the same selection.
    const stamp = JSON.stringify([scope, current, view.birth, view.selectionVersion])
    if (selection.confirmed === stamp) return
    selection.confirmed = stamp
    history.onOpen({ folderId: scope, sessionId: current, birth: view.birth, title: view.title })
  }, [history, scope, current, embedded, selection])
  function failed(id, error) {
    const ticket = history.snapshot().pending
    if (owner.current === selection && !embedded && ticket && ticket.entry.folderId === scope && ticket.entry.sessionId === id)
      history.failed(ticket, error?.code)
  }
  const pending = !!state.pending || !!navigation.opening
  const here = entry => entry.folderId === scope && entry.sessionId === current
  const enabled = !embedded && !pending && state.index >= 0 && here(state.entries[state.index])
  const folders = useMemo(() => new Map(navigation.state?.folders.map(f => [f.id, f])), [navigation.state])
  const sessions = useMemo(() => new Map(navigation.recordedSessions?.map(s => [s.id, s])), [navigation.recordedSessions])
  function available(entry) {
    const folder = folders.get(entry.folderId)
    if (!folder || folder.archived?.some(s => s.id === entry.sessionId && s.birth === entry.birth)) return
    const known = entry.folderId === scope && sessions.get(entry.sessionId)
    if (known && known.birth !== entry.birth) return
    return folder
  }
  function find(direction) {
    if (!enabled) return
    for (let i = state.index + direction; state.entries[i]; i += direction) {
      const entry = state.entries[i]
      if (!here(entry) && available(entry)) return i
    }
  }
  const back = find(-1), forward = find(1)
  const recent = embedded ? [] : state.recent.filter(entry => !here(entry) && available(entry))
  function visit(entry, index) {
    if (!enabled || !entry || owner.current !== selection || state !== history.snapshot()) return false
    const folder = available(entry)
    if (!folder) return false
    const ticket = history.begin(entry, index)
    if (!ticket) return false
    const local = entry.folderId === scope
    try {
      const opening = local ? openLocal(entry) : navigation.open(folder, {
        sessionId: entry.sessionId, expectedBirth: entry.birth ?? null, ...(!entry.birth && { draft: true }),
      })
      // A workspace switch settles only after its new Workbench opens the chat.
      void Promise.resolve(opening).then(result => {
        if (result === false || (!local && !result?.opened)) history.failed(ticket, result?.code)
      }, error => history.failed(ticket, error?.code))
    } catch (error) {
      history.failed(ticket, error?.code)
      return false
    }
    return true
  }
  return {
    onOpen, failed, pending, recent,
    canBack: back !== undefined, canForward: forward !== undefined,
    back: () => visit(state.entries[back], back),
    forward: () => visit(state.entries[forward], forward),
    go: target => visit(recent.find(entry => same(entry, target))),
  }
}
