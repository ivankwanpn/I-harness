import React, { useEffect, useRef, useState } from 'react'
import { CircleAlert, CircleCheck, CirclePause, CirclePlay, Pencil, Plus, Target } from 'lucide-react'
import { uiText } from './ui-language.mjs'

/**
 * Compact human control for the durable session-goal v3 store. It is additive:
 * nothing is rendered unless a v3 goal exists for the active session. Legacy
 * goal state and the legacy Goal dock are never read or migrated here.
 */
export function GoalV3Dock({
  bridge,
  sessionId,
  choice,
  approval,
  fullAccessActive = false,
  ensureFullAccess,
  offline = false,
}) {
  const [view, setView] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [form, setForm] = useState(null)
  const [objective, setObjective] = useState('')
  const [maxRounds, setMaxRounds] = useState('')
  const [budget, setBudget] = useState('')
  const [evidence, setEvidence] = useState('')
  const [blockedReason, setBlockedReason] = useState('')
  const mounted = useRef(true)
  const refresh = useRef(null)
  const operation = useRef(null)
  const generation = useRef(0)

  useEffect(() => {
    mounted.current = true
    setView(null)
    setError('')
    setForm(null)
    operation.current = null
    if (!sessionId) return () => { mounted.current = false }
    let revision = 0
    async function read(clearError = true) {
      const tag = ++revision
      try {
        const next = await bridge.request('goal-v3/read', { sessionId })
        if (!mounted.current || tag !== revision) return
        setView(next)
        if (clearError) setError('')
      } catch (e) {
        if (mounted.current && tag === revision) setError(e?.message ?? uiText('目標讀取失敗。'))
      }
    }
    refresh.current = read
    const off = bridge.onEvent((event) => {
      if (event?.sessionId !== sessionId) return
      if (event.type === 'goal-v3/changed') {
        generation.current++
        void read()
      }
    })
    void read()
    return () => {
      mounted.current = false
      refresh.current = null
      off?.()
    }
  }, [bridge, sessionId])

  const goal = view?.supported && view.goal ? view.goal : null
  if (!goal) return null
  const armed = view.activation === 'armed' && goal.status === 'active'
  const disabled = busy || offline

  async function send(command, start) {
    if (busy || offline || !sessionId || !goal) return null
    setBusy(true)
    setError('')
    const signature = JSON.stringify(['goal-v3-control', sessionId, command, start ?? null])
    if (operation.current?.signature !== signature)
      operation.current = { signature, id: crypto.randomUUID() }
    const commandId = operation.current.id
    if (start !== undefined && start !== null) {
      if (start.mode === 'full-access' && !fullAccessActive) {
        if (typeof ensureFullAccess !== 'function' || !(await ensureFullAccess())) {
          setBusy(false)
          return null
        }
      }
    }
    try {
      const next = await bridge.request('goal-v3/control', {
        sessionId,
        command: { ...command, commandId },
        ...(start ? { start } : {}),
      })
      operation.current = null
      if (mounted.current && next) setView(next)
      return next
    } catch (e) {
      operation.current = null
      if (mounted.current) {
        setError(e?.message ?? uiText('目標操作失敗。'))
        await refresh.current?.(false)
      }
      return null
    } finally {
      if (mounted.current) setBusy(false)
    }
  }

  async function startSpec() {
    const selected = choice
    if (!selected?.model) {
      setError(uiText('請選擇這次持續工作使用的模型。'))
      return null
    }
    const mode = approval ?? 'scoped'
    if (mode === 'full-access' && !fullAccessActive) {
      if (typeof ensureFullAccess !== 'function' || !(await ensureFullAccess())) return null
    }
    return {
      selection: {
        profile: selected.profile ?? null,
        model: selected.model,
        ...(selected.reasoningEffort && { reasoningEffort: selected.reasoningEffort }),
      },
      mode: 'workspace',
      approval: mode,
    }
  }

  async function resume() {
    const start = await startSpec()
    if (!start) return
    await send({ type: 'resume', expected: view.ref }, start)
  }
  async function pause() {
    await send({ type: 'pause', expected: view.ref })
  }
  function editForm() {
    setObjective(goal.objective)
    setMaxRounds(String(goal.maxGoalRounds))
    setBudget(goal.budgetTokens == null ? '' : String(goal.budgetTokens))
    setError('')
    setForm('edit')
  }
  async function saveEdit(event) {
    event?.preventDefault?.()
    const cap = Number(maxRounds),
      tokens = budget.trim() === '' ? null : Number(budget)
    if (!objective.trim()) return setError(uiText('目標內容不能空白。'))
    if (!Number.isSafeInteger(cap) || cap < 1) return setError(uiText('輪數上限必須是正整數。'))
    if (tokens !== null && (!Number.isSafeInteger(tokens) || tokens < 1))
      return setError(uiText('token 預算必須是正整數。'))
    const next = await send({
      type: 'edit',
      expected: view.ref,
      objective: objective.trim(),
      maxGoalRounds: cap,
      budgetTokens: tokens,
    })
    if (next) setForm(null)
  }
  async function complete(event) {
    event?.preventDefault?.()
    const lines = evidence
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    const next = await send({
      type: 'complete',
      expected: view.ref,
      ...(lines.length ? { evidence: lines } : {}),
    })
    if (next) setForm(null)
  }
  async function block(event) {
    event?.preventDefault?.()
    if (!blockedReason.trim()) return setError(uiText('請填寫受阻原因。'))
    const next = await send({ type: 'blocked', expected: view.ref, blockedReason: blockedReason.trim() })
    if (next) setForm(null)
  }
  async function saveCreate(start) {
    if (!objective.trim()) return setError(uiText('目標內容不能空白。'))
    const cap = maxRounds.trim() === '' ? undefined : Number(maxRounds)
    const tokens = budget.trim() === '' ? undefined : Number(budget)
    if (cap !== undefined && (!Number.isSafeInteger(cap) || cap < 1))
      return setError(uiText('輪數上限必須是正整數。'))
    if (tokens !== undefined && (!Number.isSafeInteger(tokens) || tokens < 1))
      return setError(uiText('token 預算必須是正整數。'))
    let startSpecValue
    if (start) {
      startSpecValue = await startSpec()
      if (!startSpecValue) return
    }
    const next = await send(
      {
        type: 'create',
        expected: goal.status === 'complete' ? view.ref : null,
        objective: objective.trim(),
        ...(cap !== undefined && { maxGoalRounds: cap }),
        ...(tokens !== undefined && { budgetTokens: tokens }),
      },
      startSpecValue,
    )
    if (next) setForm(null)
  }

  const status =
    goal.status === 'complete'
      ? uiText('目標已完成')
      : goal.status === 'paused'
        ? uiText('目標已暫停')
        : goal.status === 'blocked'
          ? goal.blockedReason?.code === 'round-limit'
            ? uiText('已達輪數上限')
            : uiText('已受阻')
          : armed
            ? uiText('目標進行中')
            : uiText('等待你繼續')
  const hint = view.coordinator?.hint === 'user-input' ? uiText('優先處理你的訊息') : ''
  const tokens = Number(goal.usedTokens ?? 0).toLocaleString()
  return (
    <div className="neo-goal-dock neo-goal-v3" role="group" aria-label={uiText('會話目標')}>
      {error && (
        <div className="neo-goal-error" role="alert">
          {error}
        </div>
      )}
      <div className="neo-goal-strip">
        {goal.status === 'complete' ? <CircleCheck size={15} /> : <Target size={15} />}
        <strong className="neo-goal-v3-status">{status}</strong>
        <span className="neo-goal-v3-objective" dir="auto" title={goal.objective}>
          {goal.objective}
        </span>
        <small className="neo-goal-v3-progress">
          {goal.roundsStarted > 0 &&
            uiText('第 {round} 輪，共 {max} 輪', { round: goal.roundsStarted, max: goal.maxGoalRounds }) + ' · '}
          {uiText('自動續輪已計 {used} tokens', { used: tokens })}
          {goal.budgetTokens != null ? ' / ' + goal.budgetTokens.toLocaleString() : ''}
        </small>
      </div>
      {hint && <small className="neo-goal-v3-hint">{hint}</small>}
      {goal.status === 'blocked' && goal.blockedReason && (
        <p className="neo-goal-v3-reason">{goal.blockedReason.message}</p>
      )}
      {form === null && (
        <div className="neo-goal-v3-actions">
          {goal.status === 'complete' ? (
            <button type="button" disabled={disabled} onClick={() => {
              setObjective('')
              setMaxRounds('')
              setBudget('')
              setError('')
              setForm('create')
            }}>
              <Plus size={13} />
              {uiText('建立新目標')}
            </button>
          ) : (
            <>
              {armed ? (
                <button type="button" disabled={disabled} onClick={() => void pause()}>
                  <CirclePause size={14} />
                  {uiText('暫停持續工作')}
                </button>
              ) : (
                <button type="button" disabled={disabled} onClick={() => void resume()}>
                  <CirclePlay size={14} />
                  {uiText('繼續目標')}
                </button>
              )}
              <button type="button" disabled={disabled} onClick={editForm}>
                <Pencil size={13} />
                {uiText('修改目標')}
              </button>
              <button type="button" disabled={disabled} onClick={() => {
                setEvidence('')
                setError('')
                setForm('complete')
              }}>
                <CircleCheck size={13} />
                {uiText('標記完成')}
              </button>
              <button type="button" disabled={disabled} onClick={() => {
                setBlockedReason('')
                setError('')
                setForm('blocked')
              }}>
                <CircleAlert size={13} />
                {uiText('標記受阻')}
              </button>
            </>
          )}
        </div>
      )}
      {form === 'edit' && (
        <form className="neo-goal-v3-form" onSubmit={(e) => void saveEdit(e)}>
          <label>
            {uiText('目標內容')}
            <textarea required rows={3} value={objective} onChange={(e) => setObjective(e.target.value)} />
          </label>
          <label>
            {uiText('輪數上限')}
            <input type="number" min="1" step="1" required value={maxRounds} onChange={(e) => setMaxRounds(e.target.value)} />
          </label>
          <label>
            {uiText('模型 token 預算（選填）')}
            <input type="number" min="1" step="1" placeholder="不設上限" value={budget} onChange={(e) => setBudget(e.target.value)} />
          </label>
          <div className="neo-price-actions">
            <button type="submit" disabled={disabled}>{uiText('儲存修改')}</button>
            <button type="button" disabled={disabled} onClick={() => setForm(null)}>{uiText('取消')}</button>
          </div>
        </form>
      )}
      {form === 'complete' && (
        <form className="neo-goal-v3-form" onSubmit={(e) => void complete(e)}>
          <label>
            {uiText('完成依據（選填）')}
            <textarea rows={3} value={evidence} onChange={(e) => setEvidence(e.target.value)} />
          </label>
          <div className="neo-price-actions">
            <button type="submit" disabled={disabled}>{uiText('確認完成')}</button>
            <button type="button" disabled={disabled} onClick={() => setForm(null)}>{uiText('取消')}</button>
          </div>
        </form>
      )}
      {form === 'blocked' && (
        <form className="neo-goal-v3-form" onSubmit={(e) => void block(e)}>
          <label>
            {uiText('受阻原因')}
            <textarea required rows={2} value={blockedReason} onChange={(e) => setBlockedReason(e.target.value)} />
          </label>
          <div className="neo-price-actions">
            <button type="submit" disabled={disabled}>{uiText('確認受阻')}</button>
            <button type="button" disabled={disabled} onClick={() => setForm(null)}>{uiText('取消')}</button>
          </div>
        </form>
      )}
      {form === 'create' && (
        <form className="neo-goal-v3-form" onSubmit={(e) => { e.preventDefault(); void saveCreate(false) }}>
          <label>
            {uiText('目標內容')}
            <textarea required rows={3} value={objective} onChange={(e) => setObjective(e.target.value)} />
          </label>
          <label>
            {uiText('輪數上限')}
            <input type="number" min="1" step="1" placeholder="256" value={maxRounds} onChange={(e) => setMaxRounds(e.target.value)} />
          </label>
          <label>
            {uiText('模型 token 預算（選填）')}
            <input type="number" min="1" step="1" placeholder="不設上限" value={budget} onChange={(e) => setBudget(e.target.value)} />
          </label>
          <div className="neo-price-actions">
            <button type="submit" disabled={disabled}>{uiText('僅儲存目標')}</button>
            <button type="button" disabled={disabled} onClick={() => void saveCreate(true)}>{uiText('建立並開始')}</button>
            <button type="button" disabled={disabled} onClick={() => setForm(null)}>{uiText('取消')}</button>
          </div>
        </form>
      )}
    </div>
  )
}
