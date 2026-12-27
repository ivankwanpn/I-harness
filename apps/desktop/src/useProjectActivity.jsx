import { useLayoutEffect, useMemo, useReducer, useState } from 'react'
import { activityNavigation, sessionActivity, syncActivity } from './project-activity.mjs'

// The virtual timeline can mount rows above/below its viewport. A selection,
// an old passage, or a hidden window is not evidence the reply was displayed.
export function useProjectActivity({ navigation, scope, current, view, needsApproval, embedded, visible, thread, readingNavigation }) {
  const { tree } = navigation
  const [version, refresh] = useReducer(n => n + 1, 0)
  useLayoutEffect(() => {
    if (!embedded && view?.sessionId === current && syncActivity(tree, scope, view)) refresh()
  }, [tree, scope, current, embedded, view?.sessionId, view?.selectionVersion, view?.birth, view?.live?.start,
    view?.approval, view?.question, view?.gap])

  const { birth, unreadRevision, unread } = sessionActivity(tree, scope, current, view?.birth)
  const rowId = useMemo(() => {
    const receipt = unread && view?.records?.find(r => r.revision === unreadRevision && r.fact.type === unread)
    if (!receipt) return
    const kind = unread !== 'turn/end' || receipt.goalReplyMissing ? 'outcome'
      : receipt.fact.answer ? 'message' : 'change'
    return kind + ':' + unreadRevision
  }, [unread, unreadRevision, view?.records])
  const [target, reveal] = useState(null)
  // Re-selecting the open chat does not remount its virtual list. An
  // explicit jump must move the reader, without acknowledging on click.
  useLayoutEffect(() => {
    if (!target) return
    reveal(null)
    if (embedded || !visible || view?.gap || view?.sessionId !== current ||
        scope !== target.folderId || current !== target.id || birth !== target.birth || unreadRevision !== target.revision) return
    const reader = readingNavigation?.current
    if (reader && (!rowId || !reader.jump(rowId))) reader.latest()
  }, [target, embedded, visible, view?.gap, view?.sessionId, scope, current, birth, unreadRevision, readingNavigation, rowId])

  useLayoutEffect(() => {
    if (embedded || !visible || !rowId || view?.gap || view?.sessionId !== current) return
    const container = thread?.current
    if (!container) return
    let frame
    function check() {
      frame = undefined
      if (document.visibilityState !== 'visible' || !document.hasFocus() || document.querySelector('dialog[open]')) return
      const row = container.querySelector(`:scope > .neo-timeline-area .timeline [data-row-id="${rowId}"]`)
      if (!row) return
      const bounds = row.getBoundingClientRect(), area = row.closest('.timeline').getBoundingClientRect()
      if (!bounds.height || !area.height || bounds.bottom <= area.top || bounds.top >= area.bottom) return
      const item = sessionActivity(tree, scope, current, birth)
      if (item.unreadRevision !== unreadRevision) return
      delete item.unread
      delete item.unreadRevision
      refresh()
    }
    const schedule = () => {
      if (frame === undefined) frame = window.requestAnimationFrame(check)
    }
    const observer = new window.MutationObserver(schedule)
    observer.observe(container, { subtree: true, childList: true, attributes: true, attributeFilter: ['data-row-id'] })
    container.addEventListener('scroll', schedule, true)
    window.addEventListener('focus', schedule)
    window.addEventListener('resize', schedule)
    document.addEventListener('visibilitychange', schedule)
    document.addEventListener('close', schedule, true)
    schedule()
    return () => {
      observer.disconnect()
      container.removeEventListener('scroll', schedule, true)
      window.removeEventListener('focus', schedule)
      window.removeEventListener('resize', schedule)
      document.removeEventListener('visibilitychange', schedule)
      document.removeEventListener('close', schedule, true)
      if (frame !== undefined) window.cancelAnimationFrame(frame)
    }
  }, [tree, scope, current, embedded, visible, thread, birth, unreadRevision, rowId, view?.sessionId, view?.gap])

  return useMemo(() => activityNavigation(navigation, scope, current, needsApproval, reveal),
    [tree, scope, current, needsApproval, navigation.state, navigation.opening, navigation.recordedSessions,
      navigation.activityVersion, version])
}
