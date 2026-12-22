import React, { createContext, useContext, useEffect, useRef, useState } from 'react'
import { CircleCheck, CirclePause, CirclePlay, Pencil, Target, Trash2 } from 'lucide-react'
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
  const matching = current && latest?.goalId === current.ref.id ? latest : null
  // Editing an exhausted budget reopens the objective in a paused state.
  // Its previous run is still the one to resume, but its stop reason is stale.
  const run =
    matching?.phase === 'budget-exhausted' && current.status !== 'budget-exhausted'
      ? { ...matching, phase: 'paused', reason: null }
      : matching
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

  async function arm(g, selection, previous = run) {
    if (!selection?.model) throw Error('請選擇這次持續工作使用的模型。')
    const mode = approval ?? 'scoped'
    if (mode === 'full-access' && !fullAccessActive) {
      // A remembered full-access preference is not an active host grant after
      // a restart. Confirm it natively first; cancelling leaves the Goal saved
      // but does not send a start request the host would reject.
      if (typeof ensureFullAccess !== 'function' || !(await ensureFullAccess())) return null
    }
    const request = {
      expected: g.ref,
      selection: {
        profile: selection.profile ?? null,
        model: selection.model,
        ...(selection.reasoningEffort && { reasoningEffort: selection.reasoningEffort }),
      },
      mode: writable ? 'proposal' : 'read',
      approval: mode,
      ...(previous?.goalId === g.ref.id && { resume: { runId: previous.runId, version: previous.version } }),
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

  const update = (type, extra, selection) =>
    act(async (live) => {
      let g = await edit(type, extra)
      if (!live()) return
      operation.current = null
      setGoal(g)
      if (!selection || !g) return
      // A goal edited during a run has a new stopped-run receipt. Use that
      // receipt only after the user explicitly asks to start again.
      if (g.status === 'paused') {
        const resumed = await bridge.request('goal/edit', {
          sessionId,
          command: {
            type: 'resume',
            expected: g.ref,
            actor: 'user',
            commandId: crypto.randomUUID(),
          },
        })
        if (!live()) return
        g = resumed
        setGoal(g)
      }
      const previous = active ? await bridge.request('goal-run/read', { sessionId }) : run
      if (!live()) return
      const started = await arm(g, selection, previous)
      if (live() && started) setRun(started)
    })
  const pause = () =>
    act(async (live) => {
      const stopped = await bridge.request('goal-run/pause', { sessionId, runId: run.runId })
      if (live()) setRun(stopped)
    })
  const start = (selection) =>
    current.status === 'paused'
      ? update('resume', {}, selection)
      : act(async (live) => {
          const started = await arm(current, selection)
          if (live() && started) setRun(started)
        })
  return (
    <GoalContext.Provider
      value={{
        goal: current,
        run,
        active,
        choice,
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

export function goalElapsed(run, now) {
  const extra = liveRun(run) && Number.isFinite(run.activeSince) ? Math.max(0, now - run.activeSince) : 0
  const s = Math.floor(((run?.elapsedMs ?? 0) + extra) / 1000)
  return [
    s >= 86400 && Math.floor(s / 86400) + 'd',
    s >= 3600 && (Math.floor(s / 3600) % 24) + 'h',
    s >= 60 && (Math.floor(s / 60) % 60) + 'm',
    (s % 60) + 's',
  ]
    .filter(Boolean)
    .join(' ')
}

function Elapsed({ run }) {
  const [, tick] = useState(0)
  const live = Boolean(liveRun(run))
  useEffect(() => {
    if (!live) return
    const id = setInterval(() => tick((n) => n + 1), 1000)
    return () => clearInterval(id)
  }, [live])
  return <time title="累計執行時間">{goalElapsed(run, Date.now())}</time>
}

function statusOf(goal, run, active) {
  if (goal.status === 'complete' || run?.phase === 'complete') return '目標已完成'
  if (goal.status === 'budget-exhausted' || run?.phase === 'budget-exhausted') return '預算已用完'
  if (run?.requiresResume || run?.phase === 'blocked') return '目標待處理'
  if (goal.status === 'paused' || run?.phase === 'paused') return '目標已暫停'
  if (!active) return '目標已儲存'
  if (run.waitingFor === 'user-input') return '優先處理你的訊息'
  if (run.phase === 'waiting') return '等待背景工作'
  if (run.phase === 'verifying') return '核對本輪結果'
  return '進行中的目標'
}

export function GoalBar() {
  const { goal, run, active, choice, ready, busy, error, pause, start, update, openPanel, requestEdit } =
    useGoal()
  const [confirm, setConfirm] = useState(null)
  const remove = useRef(null)
  const cancel = useRef(null)
  useEffect(() => {
    if (confirm) cancel.current?.focus()
  }, [confirm])
  if (!goal) return null
  const label = statusOf(goal, run, active)
  const finished = label === '目標已完成'
  const selection = run?.anchor?.selection ?? choice
  const review =
    !selection || run?.requiresResume || run?.phase === 'blocked' || goal.status === 'budget-exhausted'
  const toggle = active
    ? '暫停持續工作'
    : review
      ? '查看會話目標'
      : run || goal.status === 'paused'
        ? '恢復持續工作'
        : '開始持續工作'
  const disabled = busy || !ready
  const dismiss = () => {
    setConfirm(null)
    requestAnimationFrame(() => remove.current?.focus())
  }
  return (
    <div className="neo-goal-dock" data-completed={finished || undefined}>
      {error && (
        <button className="neo-goal-error" type="button" onClick={openPanel} role="alert">
          {error}
        </button>
      )}
      {confirm === goal.ref.id ? (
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
          <button type="button" ref={cancel} onClick={dismiss}>
            取消
          </button>
          <button type="button" disabled={disabled} onClick={() => update('clear')}>
            移除
          </button>
        </div>
      ) : (
        <div className="neo-goal-strip" role="group" aria-label="會話目標">
          <button type="button" className="neo-goal-overview" title={goal.objective} onClick={openPanel}>
            {finished ? <CircleCheck size={15} /> : <Target size={15} />}
            <strong>{ui(label)}</strong>
            <span dir="auto">{goal.objective}</span>
          </button>
          <Elapsed run={run} />
          <button
            ref={remove}
            type="button"
            aria-label="移除目標"
            title="移除目標"
            disabled={disabled}
            onClick={() => setConfirm(goal.ref.id)}
          >
            <Trash2 size={14} />
          </button>
          {!finished && (
            <>
              <button
                type="button"
                aria-label={ui(toggle)}
                title={ui(toggle)}
                disabled={disabled}
                onClick={() => (active ? pause() : review ? openPanel() : start(selection))}
              >
                {active ? <CirclePause size={15} /> : <CirclePlay size={15} />}
              </button>
              <button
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
            </>
          )}
        </div>
      )}
    </div>
  )
}
