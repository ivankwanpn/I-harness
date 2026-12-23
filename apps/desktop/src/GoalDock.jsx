import React, { createContext, useContext, useEffect, useRef, useState } from 'react'
import { CirclePause, CirclePlay, Pencil, Target, Trash2 } from 'lucide-react'
import { ui } from './ui-language.mjs'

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
  openPanel,
  children,
}) {
  const [goal, setGoal] = useState(null)
  const [latest, setRun] = useState(null)
  const [ready, loaded] = useState(false)
  const [busy, work] = useState(false)
  const [error, issue] = useState('')
  const [editRequest, requestEdit] = useState(null)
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
  // its phase. Neither surface should offer to resume that run.
  const exhausted = current?.status === 'budget-exhausted' || run?.phase === 'budget-exhausted' ||
    (current?.budgetTokens != null && Math.max(current.usedTokens ?? 0, run?.usage?.knownTokens ?? 0) >= current.budgetTokens)
  const active = Boolean(liveRun(run))

  useEffect(() => {
    setRun(sourceRun ?? null)
  }, [sourceRun, sessionId])

  useEffect(() => {
    setGoal(null)
    requestEdit(null)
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
      await fn(live)
      return live()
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

  const update = (type, extra) =>
    act(async (live) => {
      const g = await edit(type, extra)
      if (!live()) return
      operation.current = null
      setGoal(g)
      if (g?.status !== 'active' || (type !== 'create' && type !== 'resume')) return
      // A newly created goal never inherits the preceding goal's route.
      const started = await arm(g, type === 'create' ? choice : selection, live)
      if (live() && started) setRun(started)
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
        active,
        choice,
        selection,
        finished,
        exhausted,
        label: current && statusOf(current, run, active, finished, exhausted),
        ready,
        busy: busy || offline,
        error,
        issue,
        pause,
        start,
        update,
        openPanel,
        requestEdit,
        editRequest,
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

export function GoalRemoval({ dismiss }) {
  const { busy, ready, update } = useGoal()
  return (
    <div
      role="group"
      aria-label="移除目標"
      className="neo-goal-strip neo-goal-confirm"
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          dismiss()
        }
      }}
    >
      <span>移除目標並停止後續工作？對話會保留。</span>
      <button type="button" autoFocus onClick={dismiss}>取消</button>
      <button type="button" disabled={busy || !ready} onClick={() => update('clear')}>移除</button>
    </div>
  )
}

export function GoalBar() {
  const { goal, run, active, selection, finished, exhausted, label, ready, busy, error, pause, start, openPanel, requestEdit } = useGoal()
  const [confirm, setConfirm] = useState(null)
  const remove = useRef(null)
  if (!goal || finished) return null
  const reason = run?.phase === 'blocked' && !exhausted ? run.reason : null
  const toggle = active ? '暫停持續工作' : run || goal.status === 'paused' ? '恢復持續工作' : '開始持續工作'
  const disabled = busy || !ready
  const dismiss = () => {
    setConfirm(null)
    requestAnimationFrame(() => remove.current?.focus())
  }
  return (
    <div className="neo-goal-dock">
      {error && (
        <button className="neo-goal-error" type="button" onClick={openPanel} role="alert">
          {error}
        </button>
      )}
      {confirm === goal.ref.id ? (
        <GoalRemoval dismiss={dismiss} />
      ) : (
        <div className="neo-goal-strip" role="group" aria-label="會話目標">
          <div className="neo-goal-overview" title={reason || undefined}>
            <Target size={14} aria-hidden="true" />
            <strong>{ui(label)}</strong>
            <span dir="auto">{goal.objective}</span>
          </div>
          <button
            className="neo-goal-icon"
            type="button"
            aria-label="修改目標"
            title="修改目標"
            disabled={disabled}
            onClick={() => {
              requestEdit(goal.ref.id)
              openPanel()
            }}
          >
            <Pencil size={14} />
          </button>
          <button
            ref={remove}
            className="neo-goal-icon"
            type="button"
            aria-label="移除目標"
            title="移除目標"
            disabled={disabled}
            onClick={() => setConfirm(goal.ref.id)}
          >
            <Trash2 size={14} />
          </button>
          {(active || !exhausted) && (
            <button
              className="neo-goal-icon"
              type="button"
              aria-label={ui(toggle)}
              title={ui(toggle)}
              disabled={disabled || (!active && !selection?.model)}
              onClick={active ? pause : start}
            >
              {active ? <CirclePause size={15} /> : <CirclePlay size={15} />}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
