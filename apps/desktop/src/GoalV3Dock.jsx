import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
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
  controlRef,
  interruption,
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
  const formVersion = useRef(null)
  useLayoutEffect(() => {
    if (!controlRef) return
    controlRef.current = view?.sessionId === sessionId && view.birth && view.ref
      ? { birth: view.birth, ref: view.ref } : null
    return () => { controlRef.current = null }
  }, [view, sessionId, controlRef])

  function beginForm(name) {
    formVersion.current = view
    setForm(name)
  }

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
      revision++
      generation.current++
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
    const sent = form && formVersion.current ? formVersion.current : view
    if (form) command = { ...command, expected: sent.ref }
    const generationAtSend = generation.current
    const signature = JSON.stringify(['goal-v3-control', sessionId, sent.birth, command, start ?? null])
    if (operation.current?.signature !== signature)
      operation.current = { signature, id: crypto.randomUUID() }
    const commandId = operation.current.id
    try {
      const next = await bridge.request('goal-v3/control', {
        sessionId,
        ...(sent.birth && { birth: sent.birth }),
        ...(command.type === 'resume' && interruption?.birth === sent.birth && interruption),
        command: { ...command, commandId },
        ...(start ? { start } : {}),
      })
      operation.current = null
      if (mounted.current && generationAtSend === generation.current && next) setView(next)
      if (mounted.current && next?.activationFailed && next.goal?.status === 'active')
        setError(uiText('操作已保存，但工作尚未開始。請核對模型與授權。'))
      return next
    } catch (e) {
      // A lost response may follow a durable command. Keep its identity unless the user changes the request.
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
    beginForm('edit')
  }
  async function saveEdit(event) {
    event?.preventDefault?.()
    const cap = Number(maxRounds),
      tokens = budget.trim() === '' ? null : Number(budget)
    if (!objective.trim()) return setError(uiText('目標內容不能空白。'))
    if (!Number.isSafeInteger(cap) || cap < 1) return setError(uiText('輪數上限必須是正整數。'))
    if (tokens !== null && (!Number.isSafeInteger(tokens) || tokens < 1))
      return setError(uiText('Token 停止門檻必須是正整數。'))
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
      return setError(uiText('Token 停止門檻必須是正整數。'))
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

  const pending = view.coordinator?.hint === 'waiting-for-prior-round' && goal.status === 'active'
  const endedByUser = goal.status === 'complete' && goal.completion?.actor === 'user'
  const metering = view.usagePending && view.usage?.goalId === goal.id
  const limited = goal.budgetTokens != null
  const known = metering ? view.usage.knownTokens : goal.usedTokens
  const overBy = limited && known != null ? known - goal.budgetTokens : 0
  const uncertainStop = view.coordinator?.halted?.code === 'GOAL_STOP_UNCONFIRMED'
  const waitingForUsage = goal.status === 'active' && metering && limited && !view.budget?.exhausted
  const status =
    goal.status === 'complete'
      ? endedByUser ? uiText('依使用者決定結案') : uiText('目標已完成')
      : goal.status === 'paused'
        ? uiText('目標已暫停')
        : goal.status === 'blocked'
          ? goal.blockedReason?.code === 'round-limit'
            ? uiText('已達輪數上限')
            : uiText('已受阻')
          : pending ? uiText('等待上一輪結果')
            : view.budget?.exhausted ? uiText('已達 Token 停止門檻')
              : waitingForUsage ? uiText('用量待核對，暫不開新輪')
                : armed ? uiText('目標進行中') : uiText('等待你繼續')
  const hint = uncertainStop ? uiText('無法確認停止是否已保存。此視窗已暫停後續派工。')
    : armed && view.coordinator?.hint === 'retry-wait' && view.coordinator.retryAt
      ? uiText('最早可重試時間 {time}', {time: new Date(view.coordinator.retryAt).toLocaleTimeString()})
      : pending ? uiText('已收到繼續要求。核對原工作後會自動接續。')
      : view.coordinator?.hint === 'user-input' ? uiText('優先處理你的訊息')
        : ['GOAL_ROUND_UNCONFIRMED', 'GOAL_DISPATCH_UNCONFIRMED'].includes(view.coordinator?.halted?.code)
          ? uiText('尚無法核對先前派工，沒有重送。') : ''
  const tokens = known == null ? uiText('用量待核對')
    : metering ? uiText('已有 {used} tokens，部分用量待核對', { used: known.toLocaleString() })
      : uiText('自動續輪已計 {used} tokens', { used: known.toLocaleString() })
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
          {tokens}
          {limited ? ' / ' + goal.budgetTokens.toLocaleString() : ''}
          {overBy > 0 && ' · ' + uiText('已超出 {amount} tokens', { amount: overBy.toLocaleString() })}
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
              beginForm('create')
            }}>
              <Plus size={13} />
              {uiText('建立新目標')}
            </button>
          ) : (
            <>
              {armed || pending ? (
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
                beginForm('complete')
              }}>
                <CircleCheck size={13} />
                {uiText('標記完成')}
              </button>
              <button type="button" disabled={disabled} onClick={() => {
                setBlockedReason('')
                setError('')
                beginForm('blocked')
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
            {uiText('Token 停止門檻（選填）')}
            <small>{uiText('留空即可持續工作。達額後不再自動開新輪，當前輪次可能超額。')}</small>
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
            <small>{uiText('結案不代表尚未執行的檢查已通過。')}</small>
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
            {uiText('Token 停止門檻（選填）')}
            <small>{uiText('留空即可持續工作。達額後不再自動開新輪，當前輪次可能超額。')}</small>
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
