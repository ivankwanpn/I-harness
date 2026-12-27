import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { backgroundWork } from './agent-list.mjs'
import { isTeammateNotice } from './team-results.mjs'
import { belongsToLatestTurn, useTodoSnapshot } from './SessionTodos.jsx'

// Both buttons share the same transient surface. Modal dialogs, menus and
// an active IME composition handle their own dismissal before the panel.
export function usePanelDismiss(panel, trigger, close, enabled) {
  useEffect(() => {
    if (!enabled || !close) return
    const otherSurface = (event) =>
      event.target?.closest?.('dialog, [role="dialog"], [role="menu"]') &&
      !panel.current?.contains(event.target)
    const outside = (event) => {
      if (!panel.current?.contains(event.target) && !trigger?.current?.contains(event.target) &&
          !otherSurface(event)) close()
    }
    const escape = (event) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing || event.keyCode === 229)
        return
      if (otherSurface(event) || event.target?.closest?.('[role="menu"]')) return
      event.preventDefault()
      close(Boolean(panel.current?.contains(event.target) || panel.current?.contains(document.activeElement)))
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [panel, trigger, close, enabled])
}

// Width governs automatic visibility and dismissal only. Both panels
// float over the thread at every width.
export function useProgressDisplay(bridge, view, scope, blocked, agents, commands) {
  const thread = useRef(null)
  const trigger = useRef(null)
  const [docked, dock] = useState(false)
  const [intent, choose] = useState(null)
  const current = Boolean(view?.live || view?.headRevision || view?.branch)
  const snapshot = useTodoSnapshot(bridge, current && view?.sessionId, view?.birth)
  useLayoutEffect(() => {
    const element = thread.current
    if (!element || typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) dock(entry.contentRect.width >= 1260)
    })
    observer.observe(element)
    return () => observer.disconnect()
  }, [scope, current])
  useEffect(() => { choose(null) }, [scope])
  useEffect(() => {
    // A temporary view can dismiss a narrow overlay. Keep an explicit
    // dismissal across resizes so automatic progress cannot reopen it.
    if (blocked && !docked) choose(last => last?.open ? null : last)
  }, [blocked, docked])
  const close = useCallback((focus) => {
    choose({ scope, open: false })
    if (focus) trigger.current?.focus({ preventScroll: true })
  }, [scope])
  const { list } = snapshot
  const tasks = view && list?.items.length && belongsToLatestTurn(list, view) ? list.items : []
  const done = tasks.filter((t) => t.status === 'completed').length
  const total = tasks.length
  const work = useMemo(() => backgroundWork(view, agents, commands),
    [view?.birth, view?.jobs, view?.localCommands, agents, commands])
  // An independent agent changes the indicator, not the user's choice
  // to keep the progress overlay closed while reading.
  const automatic = work.shellCount > 0 || work.hasOwnedJob || Boolean(view?.live && total > done)
  // Keep an already visible wide panel available for review. Reopening
  // history alone never opens it. A new human turn starts a fresh auto view.
  const [shown, remember] = useState(null)
  const notice = view?.live && view.pending?.find(i => i.inputId === view.live.inputId)
  const retain = docked && current && shown === scope &&
    (!view.live || total > 0 || isTeammateNotice(notice))
  useEffect(() => {
    if (docked && automatic && !blocked) remember(scope)
    else if (!retain) remember(null)
  }, [scope, automatic, docked, blocked, retain])
  const opened = intent?.scope === scope ? intent.open : retain || (docked && Boolean(automatic))
  return {
    thread, trigger, snapshot, done, total, docked, close, ...work, running: Boolean(automatic || work.agentCount),
    visible: !blocked && opened,
    toggle: () => choose({ scope, open: blocked || !opened }),
  }
}
