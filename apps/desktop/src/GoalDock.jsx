import React, { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { CirclePause, CirclePlay, SquarePen, Target, Trash2, X } from 'lucide-react'
import { GoalEditor, GoalIcon } from './GoalV3Dock.jsx'
import { SessionGoal } from './SessionGoal.jsx'
import { uiText, useLanguage } from './ui-language.mjs'

const GoalContext = createContext(null)
export const useGoal = () => useContext(GoalContext)
const liveRun = (run) => run?.owned && ['ready', 'reserved', 'waiting', 'verifying'].includes(run.phase)

export function GoalProvider({
  bridge,
  sessionId,
  sessionScope,
  sourceRun,
  interruption,
  choice,
  explicitChoice = false,
  writable,
  approval,
  fullAccessActive = false,
  ensureFullAccess,
  offline,
  children,
}) {
  const [goal, setGoal] = useState(null)
  const [latest, setRun] = useState(null)
  const [ready, loaded] = useState(false)
  const [busy, work] = useState(false)
  const [error, issue] = useState('')
  const pending = useRef(null),
    operation = useRef(null),
    refresh = useRef(null)
  const key = JSON.stringify(['goal-run-intent', sessionScope, sessionId])
  const current = goal?.ref.sessionId === sessionId ? goal : null
  const run = current && latest?.goalId === current.ref.id ? latest : null
  // An outstanding round must be reconciled on its original route. A
  // restored composer preference is never a request to switch models.
  const selection = !run?.current && explicitChoice && choice?.model
    ? choice
    : run?.anchor?.selection ?? choice
  const finished = current?.status === 'complete' || run?.phase === 'complete'
  // Late usage can consume a paused goal's remaining budget without changing
  // its phase. Do not offer to resume that run.
  const exhausted = current?.status === 'budget-exhausted' || run?.phase === 'budget-exhausted' ||
    (current?.budgetTokens != null && Math.max(current.usedTokens ?? 0, run?.usage?.knownTokens ?? 0) >= current.budgetTokens)
  const active = Boolean(liveRun(run))

  useEffect(() => {
    setRun(sourceRun ?? null)
  }, [sourceRun, sessionId])

  useLayoutEffect(() => {
    setGoal(null)
    issue('')
    loaded(false)
    work(false)
    operation.current = null
    if (!sessionId) return
    let mounted = true,
      revision = 0,
      knownTokens
    async function read(includeRun = false) {
      const tag = ++revision
      try {
        const [g, r] = await Promise.all([
          bridge.request('goal/read', { sessionId }),
          includeRun ? bridge.request('goal-run/read', { sessionId }) : undefined,
        ])
        if (!mounted || tag !== revision) return
        setGoal(g)
        if (includeRun) setRun(r)
        loaded(true)
      } catch (e) {
        if (mounted && tag === revision) {
          issue(e.message)
          loaded(false)
        }
      }
    }
    refresh.current = read
    const off = bridge.onEvent((event) => {
      if (event.sessionId !== sessionId) return
      if (event.type === 'goal/changed') {
        if (Object.hasOwn(event, 'goal')) {
          revision++
          setGoal(event.goal)
          loaded(true)
        } else void read()
      }
      if (event.type === 'goal-run/changed') {
        setRun(event.run)
        const tokens = event.run?.usage?.knownTokens
        if (!liveRun(event.run) || tokens !== knownTokens) void read()
        knownTokens = tokens
      }
    })
    void read()
    return () => {
      mounted = false
      pending.current = null
      refresh.current = null
      off()
    }
  }, [bridge, key, sessionId])

  async function act(fn) {
    if (pending.current || offline || !sessionId || !ready) return false
    const token = {}
    pending.current = token
    const live = () => pending.current === token
    work(true)
    issue('')
    try {
      const accepted = await fn(live)
      return live() && accepted !== false
    } catch (e) {
      if (live()) {
        issue(e.message)
        await refresh.current?.(true)
      }
      return false
    } finally {
      if (live()) {
        pending.current = null
        work(false)
      }
    }
  }

  async function edit(type, extra = {}) {
    const args = { type, expected: current?.ref ?? null, ...extra }
    const signature = JSON.stringify(args)
    if (operation.current?.signature !== signature) operation.current = { signature, id: crypto.randomUUID() }
    return bridge.request('goal/edit', {
      sessionId,
      command: { ...args, actor: 'user', commandId: operation.current.id },
    })
  }

  async function arm(g, route, live) {
    if (!route?.model) throw Error('請選擇這次持續工作使用的模型。')
    const mode = approval ?? 'scoped'
    if (mode === 'full-access' && !fullAccessActive) {
      // A remembered full-access preference is not an active host grant after
      // a restart. Confirm it natively first; cancelling leaves the Goal saved
      // but does not send a start request the host would reject.
      if (typeof ensureFullAccess !== 'function' || !(await ensureFullAccess()) || !live()) return null
    }
    const request = {
      expected: g.ref,
      selection: {
        profile: route.profile ?? null,
        model: route.model,
        ...(route.reasoningEffort && { reasoningEffort: route.reasoningEffort }),
      },
      mode: writable ? 'proposal' : 'read',
      approval: mode,
      ...(run?.goalId === g.ref.id && { resume: { runId: run.runId, version: run.version } }),
    }
    const signature = JSON.stringify(request)
    let prior
    try {
      prior = JSON.parse(localStorage.getItem(key))
    } catch {
      /* No previous start. */
    }
    const operationId = (prior?.signature === signature && prior.request?.operationId) || crypto.randomUUID()
    const intent = { signature, request: { ...request, operationId } }
    localStorage.setItem(key, JSON.stringify(intent))
    return bridge.request('goal-run/start', { sessionId, request: intent.request,
      ...(request.resume && interruption),
    })
  }

  const update = (type, extra, onCreated) =>
    act(async (live) => {
      const g = await edit(type, extra)
      if (!live()) return
      // A duplicate command returns the current goal, which may already
      // have been replaced. Never arm another goal on this submit.
      if (type === 'create' && (g?.ref?.sessionId !== sessionId || g.ref.id !== operation.current.id ||
          g.objective !== extra.objective)) throw Error(uiText('目標操作失敗。'))
      operation.current = null
      setGoal(g)
      if (type === 'create') onCreated?.(sessionId, g.objective)
      if (g?.status !== 'active' || (type !== 'create' && type !== 'resume')) return
      // A newly created goal never inherits the preceding goal's route.
      const started = await arm(g, type === 'create' ? choice : selection, live)
      if (live() && started) setRun(started)
      if (live() && !started && type === 'create') {
        issue(uiText('操作已保存，但工作尚未開始。請核對模型與授權。'))
        return false
      }
    })
  const pause = () =>
    act(async (live) => {
      const stopped = await bridge.request('goal-run/pause', { sessionId, runId: run.runId })
      if (live()) setRun(stopped)
    })
  const start = () => {
    if (!current || active || finished || exhausted) return
    if (current.status === 'paused') return update('resume')
    return act(async (live) => {
      const started = await arm(current, selection, live)
      if (live() && started) setRun(started)
    })
  }
  return (
    <GoalContext.Provider
      value={{
        goal: current,
        run,
        sessionId,
        writable,
        fullAccess: approval === 'full-access' && fullAccessActive,
        active,
        choice,
        selection,
        finished,
        exhausted,
        label: current && statusOf(current, run, active, finished, exhausted),
        ready,
        busy,
        offline,
        pending,
        error,
        issue,
        pause,
        start,
        update,
        retry: () => {
          issue('')
          void refresh.current?.(true)
        },
      }}
    >
      {children}
    </GoalContext.Provider>
  )
}

function statusOf(goal, run, active, finished, exhausted) {
  if (finished) return '目標已完成'
  if (active) return '進行中的目標'
  if (exhausted) return '預算已用完'
  if (run?.phase === 'blocked') return '受阻的目標'
  if (goal.status === 'paused' || run?.phase === 'paused') return '已暫停的目標'
  return '待繼續的目標'
}

export function GoalBar({
  entryRef, sessionId, onComposeGoal, onStatusOpened, pendingStatus, onCreated, bridge, openSource, openJob,
}) {
  useLanguage()
  const {
    sessionId: owner, goal, run, active, finished, exhausted, label, choice, selection,
    ready, busy, pending, offline, writable, fullAccess, error, issue, retry, pause, start, update,
  } = useGoal()
  const [form, setForm] = useState(null)
  const dock = useRef(null)
  const opener = useRef(null)
  const disabled = busy || offline || !ready
  const canCreate = !goal || goal.status === 'complete'
  const current = form && form.sessionId === owner ? form.kind : null
  const editing = current === 'edit'
  const details = current === 'details' || current === 'conflict'

  function show(kind, statusCommand) {
    if (!current) opener.current = document.activeElement
    if (ready) issue('')
    setForm({ kind, sessionId: owner, expected: goal?.ref ?? null, initial: goal?.objective, statusCommand })
  }

  useLayoutEffect(() => {
    const request = pendingStatus?.current
    if (!request) return
    pendingStatus.current = null
    if (request.sessionId === owner && owner === sessionId) show('details', request.statusCommand)
  }, [pendingStatus, owner, sessionId])

  useLayoutEffect(() => {
    if (!ready || current !== 'details' || !form.statusCommand) return
    setForm({ ...form, statusCommand: null })
    onStatusOpened?.(form.statusCommand)
  }, [current, form, ready, onStatusOpened])

  function dismiss() {
    setForm(null)
    if (ready) issue('')
    if (opener.current?.isConnected) opener.current.focus({ preventScroll: true })
    opener.current = null
  }

  // Keep the expected revision from when the editor opened.
  // A replacement goal cannot be changed by an older draft.
  useLayoutEffect(() => {
    if (form && (form.sessionId !== owner || (editing && (finished || form.expected?.id !== goal?.ref.id))))
      setForm(null)
  }, [form, owner, editing, goal, finished])

  useEffect(() => {
    if (!details && current !== 'wait') return
    const outside = e => { if (!dock.current?.contains(e.target)) setForm(null) }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [details, current])

  useLayoutEffect(() => {
    if (!entryRef || !sessionId || sessionId !== owner) return
    const entry = {
      sessionId,
      get canCompose() {
        return entryRef.current === entry && !disabled && !pending.current && !current && canCreate
      },
      onDraftChange() {
        if (entryRef.current !== entry || editing) return
        opener.current = null
        setForm(null)
        if (ready && canCreate) issue('')
      },
      async open(text = '', statusCommand) {
        if (entryRef.current !== entry || pending.current || busy || offline || editing) return false
        const objective = text.trim()
        // Never retain an objective for automatic submission after a read.
        if (!ready) {
          if (objective) show('wait')
          else show('details', statusCommand)
          return false
        }
        if (!objective) {
          show('details')
          return true
        }
        if (!canCreate) {
          show('conflict')
          return false
        }
        setForm(null)
        if (!choice?.model) {
          issue(uiText('請選擇這次持續工作使用的模型。'))
          return false
        }
        return update('create', { objective }, onCreated)
      },
    }
    entryRef.current = entry
    return () => { if (entryRef.current === entry) entryRef.current = null }
  })

  const visible = goal && !finished
  const notice = current === 'wait' || (!ready && (current || visible))
  if (!visible && !current && !(ready && error)) return null
  const reason = run?.phase === 'blocked' && !exhausted ? run.reason : null
  const toggle = active ? '暫停持續工作' : run?.phase === 'blocked' ? '恢復目標' : '繼續目標'
  const clear = async () => { if (await update('clear')) dismiss() }
  const scope = !active && !finished && !exhausted &&
    (fullAccess ? '完整存取權' : writable ? '會話 Git 提案' : '唯讀工作區')
  return (
    <div ref={dock} className="neo-goal-dock neo-goal-v3"
      role="group" aria-label={uiText('會話目標')}
      onKeyDown={e => {
        if ((current || error) && e.key === 'Escape' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
          e.preventDefault()
          e.stopPropagation()
          if (!busy) dismiss()
        }
      }}>
      {notice && (
        <div className="neo-goal-details" data-empty="true">
          <header>
            <span role={error ? 'alert' : 'status'}>{error || uiText(ready
              ? '目標狀態已更新，請再送出一次。' : '正在讀取目標…')}</span>
            <div className="neo-goal-v3-actions">
              {error && <button type="button" onClick={retry} disabled={offline}>{uiText('重新讀取')}</button>}
              {current && <GoalIcon icon={X} label={uiText('關閉')} onClick={dismiss} />}
            </div>
          </header>
        </div>
      )}
      {ready && error && !notice && (
        <div className="neo-goal-error" role="alert">
          {error}
          {!current && <GoalIcon icon={X} label={uiText('關閉')} onClick={dismiss} />}
        </div>
      )}
      {ready && details && (
        <SessionGoal bridge={bridge} sessionId={owner} goal={goal} run={run} label={label}
          reason={reason} scope={scope} conflict={current === 'conflict' && !canCreate} dismiss={dismiss}
          openSource={openSource} openJob={openJob}>
          {canCreate && (
            <footer>
              {goal && <button type="button" disabled={disabled} onClick={clear}>{uiText('清除目標')}</button>}
              <button type="button" disabled={disabled || !onComposeGoal}
                onClick={() => { dismiss(); onComposeGoal() }}>{uiText('建立新目標')}</button>
            </footer>
          )}
        </SessionGoal>
      )}
      {current === 'edit' && (
        <GoalEditor initial={form.initial} disabled={disabled} busy={busy} dismiss={dismiss}
          save={async objective => {
            // Even a null budget would remove the original limit.
            if (await update('change', { objective, expected: form.expected })) dismiss()
          }} />
      )}
      {visible && !editing && (
        <div className="neo-goal-strip" data-goal-bar="" data-status={goal.status}>
          <div className="neo-goal-overview" title={reason || undefined}>
            <Target size={14} aria-hidden="true" />
            <strong className="neo-goal-v3-status">{uiText(label)}</strong>
            <span className="neo-goal-v3-objective" dir="auto">{goal.objective}</span>
          </div>
          <div className="neo-goal-v3-actions">
            <GoalIcon icon={SquarePen} label={uiText('修改目標')} disabled={disabled} onClick={() => show('edit')} />
            <GoalIcon icon={Trash2} label={uiText('清除目標')} disabled={disabled} onClick={clear} />
            {(active || !exhausted) && (
              <GoalIcon icon={active ? CirclePause : CirclePlay} label={uiText(toggle)}
                disabled={disabled || (!active && !selection?.model)} onClick={active ? pause : start} />
            )}
          </div>
        </div>
      )}
    </div>
  )
}
