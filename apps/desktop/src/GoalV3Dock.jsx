import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Check, CirclePause, CirclePlay, SquarePen, Target, Trash2, X } from 'lucide-react'
import { uiText, useLanguage } from './ui-language.mjs'

function GoalIcon({ label, icon: Icon, ...props }) {
  return (
    <button type="button" className="neo-goal-icon" aria-label={label} title={label} {...props}>
      <Icon size={14} aria-hidden="true" />
    </button>
  )
}

function reachedLimit({ goal, budget }) {
  if (goal.maxGoalRounds != null && goal.roundsStarted >= goal.maxGoalRounds) return uiText('已達輪數上限')
  return budget?.exhausted ? uiText('已達 Token 停止門檻') : ''
}

// The strip is an indicator. Only an explicit request for the current
// goal opens its read-only status, as in the /goal command.
function GoalDetails({ goal, running, reason, onCreate, onClose, disabled }) {
  const status = goal.status === 'complete' ? '目標已完成'
    : goal.status === 'paused' ? '目標已暫停'
      : goal.status === 'blocked' || reason ? '已受阻'
        : running ? '目標進行中' : '等待你繼續'
  return (
    <section className="neo-goal-details" aria-label={uiText('目標詳情')}>
      <header>
        <strong>{uiText(status)}</strong>
        <GoalIcon icon={X} label={uiText('關閉')} onClick={onClose} autoFocus />
      </header>
      {reason && <p className="neo-goal-v3-reason" dir="auto">{reason}</p>}
      <p dir="auto">{goal.objective}</p>
      <span className="neo-goal-v3-progress">
        {goal.maxGoalRounds == null
          ? uiText('已啟動 {round} 輪', { round: goal.roundsStarted })
          : uiText('已啟動 {round} 輪，上限 {max} 輪', { round: goal.roundsStarted, max: goal.maxGoalRounds })}
      </span>
      {goal.status === 'complete' && (
        <footer>
          <button type="button" disabled={disabled} onClick={onCreate}>{uiText('建立新目標')}</button>
        </footer>
      )}
    </section>
  )
}

export function GoalV3Dock({
  bridge, sessionId, sessionBirth, entryRef, controlRef, interruption, choice, approval, onCreated, openLegacyGoal,
  fullAccessActive = false, ensureFullAccess, offline = false,
}) {
  useLanguage()
  const [view, setView] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [form, setForm] = useState(null)
  const [objective, setObjective] = useState('')
  const refresh = useRef(null)
  const operation = useRef(null)
  const pending = useRef(null)
  const generation = useRef(0)
  const formVersion = useRef(null)
  const panel = useRef(null)
  const opener = useRef(null)
  const goal = view?.supported && view.sessionId === sessionId ? view.goal : null
  const enabled = view?.supported && view.sessionId === sessionId
  const bindingChanged = enabled && !!sessionBirth && sessionBirth !== view.birth
  const disabled = busy || offline || bindingChanged
  const finished = goal?.status === 'complete'

  useLayoutEffect(() => {
    if (!controlRef) return
    controlRef.current = enabled && !bindingChanged && view.birth
      ? { birth: view.birth, sessionId, ref: view.ref, seq: view.seq } : null
    return () => { controlRef.current = null }
  }, [view, enabled, bindingChanged, controlRef, sessionId])

  function openForm(kind) {
    if (!form) opener.current = document.activeElement
    formVersion.current = view
    setError('')
    setForm(kind)
  }
  function dismiss() {
    setForm(null)
    setError('')
    const target = opener.current?.isConnected ? opener.current : null
    opener.current = null
    target?.focus({ preventScroll: true })
  }
  function createForm(text = '') {
    setObjective(text)
    openForm('create')
  }

  useLayoutEffect(() => {
    if (!entryRef || !enabled) return
    entryRef.current = {
      sessionId,
      open(text = '') {
        if (pending.current || disabled || (form && form !== 'details')) return false
        if (!goal && !text.trim() && openLegacyGoal) {
          openLegacyGoal()
          return true
        }
        if (goal && (!finished || !text.trim())) {
          openForm('details')
          return !text.trim()
        }
        createForm(text)
        return true
      },
    }
    return () => { entryRef.current = null }
  }, [entryRef, sessionId, enabled, view, disabled, form, openLegacyGoal])

  useEffect(() => {
    setView(null)
    setForm(null)
    setError('')
    setBusy(false)
    operation.current = null
    if (!sessionId) return
    let revision = 0
    async function read(clearError = true) {
      const tag = ++revision
      try {
        const next = await bridge.request('goal-v3/read', { sessionId })
        if (tag !== revision) return
        setView(next)
        if (clearError) setError('')
        return next
      } catch (e) {
        if (tag === revision) setError(e?.message ?? uiText('目標讀取失敗。'))
      }
    }
    refresh.current = read
    const off = bridge.onEvent(event => {
      if (event?.sessionId === sessionId && event.type === 'goal-v3/changed') {
        generation.current++
        void read()
      }
    })
    void read()
    return () => {
      revision++
      generation.current++
      pending.current = null
      refresh.current = null
      off?.()
    }
  }, [bridge, sessionId])

  // Sending the first message or enabling a mode can create the journal
  // without a Goal event. Only carry a draft into the same fresh, empty session.
  useEffect(() => {
    if (bindingChanged) void refresh.current?.(false)
  }, [bindingChanged, sessionBirth])
  const bindDraft = form === 'create' && formVersion.current?.preparable &&
    formVersion.current.sessionId === sessionId && formVersion.current.birth === null &&
    sessionBirth && sessionBirth === view?.birth && !goal && view.seq === 0

  // A replacement, completion or clear invalidates the original editor.
  useLayoutEffect(() => {
    const previous = formVersion.current
    if (!form || !previous || !view) return
    if (bindDraft) formVersion.current = view
    else if (previous.goal?.id !== goal?.id || previous.birth !== view.birth ||
        (!goal && previous.seq !== view.seq) || (finished && previous.goal?.status !== 'complete')) setForm(null)
  }, [view, form, goal, finished, bindDraft])

  useEffect(() => {
    if (form !== 'details') return
    const outside = e => { if (!panel.current?.contains(e.target)) setForm(null) }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [form])

  async function send(body, start = false) {
    if (pending.current || disabled || !enabled) return
    const lock = {}
    pending.current = lock
    setBusy(true)
    setError('')
    // Text edits are tied to the version the user started editing.
    // Read-only status follows live updates, including a newly blocked round.
    const sent = form === 'edit' || form === 'create' ? formVersion.current : view
    const command = { ...body, expected: sent.ref ?? null }
    const generationAtSend = generation.current
    try {
      let spec
      let birth = sent.birth
      if (body.type === 'resume' && (goal?.status === 'blocked' || limit)) {
        // A second window may have changed the obstacle. Never adopt a
        // replacement Goal, renew a grant or change a limit on this click.
        const next = await refresh.current?.()
        if (pending.current !== lock || !next?.goal || next.sessionId !== sessionId ||
            next.birth !== sent.birth || !next.ref || !sent.ref || next.ref.sessionId !== sessionId ||
            next.ref.id !== sent.ref.id || next.ref.revision !== sent.ref.revision || next.activation === 'armed') return
        const stop = reachedLimit(next)
        if (stop) return setError(stop)
      }
      if (start) {
        if (!choice?.model) return setError(uiText('請選擇這次持續工作使用的模型。'))
        const mode = approval ?? 'scoped'
        if (mode === 'full-access' && !fullAccessActive) {
          const granted = await ensureFullAccess?.()
          if (!granted) return
          if (sent.preparable && typeof granted === 'string') birth = granted
        }
        if (pending.current !== lock) return
        spec = {
          selection: { profile: choice.profile ?? null, model: choice.model,
            ...(choice.reasoningEffort && { reasoningEffort: choice.reasoningEffort }) },
          mode: 'workspace', approval: mode,
        }
      }
      const expectedSeq = body.type === 'create' && !sent.ref ? sent.seq ?? 0 : undefined
      const signature = JSON.stringify([sessionId, birth, expectedSeq, command, spec])
      if (operation.current?.signature !== signature)
        operation.current = { signature, id: crypto.randomUUID() }
      const next = await bridge.request('goal-v3/control', {
        sessionId,
        ...(birth !== undefined && { birth }),
        ...(expectedSeq !== undefined && { expectedSeq }),
        ...(command.type === 'resume' && interruption?.birth === sent.birth && interruption),
        command: { ...command, commandId: operation.current.id },
        ...(spec && { start: spec }),
      })
      if (pending.current !== lock) return
      if (body.type === 'create' && next?.goal?.id === operation.current.id)
        onCreated?.(sessionId, next.goal.objective)
      operation.current = null
      setForm(null)
      if (generationAtSend === generation.current && next) setView(next)
      if (next?.activationFailed && next.goal?.status === 'active')
        setError(uiText('操作已保存，但工作尚未開始。請核對模型與授權。'))
    } catch (e) {
      if (pending.current !== lock) return
      setError(e?.message ?? uiText('目標操作失敗。'))
      if (e?.code === 'GOAL_V3_STALE_GOAL') setForm(null)
      await refresh.current?.(false)
    } finally {
      if (pending.current === lock) {
        pending.current = null
        setBusy(false)
      }
    }
  }

  const current = form && formVersion.current?.goal?.id === goal?.id &&
    (bindDraft || formVersion.current?.birth === view?.birth) ? form : null
  if (!enabled || ((!goal || finished) && !current)) return null
  const waiting = view.coordinator?.hint === 'waiting-for-prior-round'
  const running = goal?.status === 'active' && (view.activation === 'armed' || waiting)
  // The current round may still be active at the limit. Allow a pause
  // but never turn Resume into authority to raise or reset a threshold.
  const limit = !running && !finished && goal ? reachedLimit(view) : ''
  const blocked = goal?.status === 'blocked' || !!limit
  const limitAlert = !!limit && error === limit
  const phase = goal?.status === 'paused' ? uiText('已暫停的目標')
    : blocked ? uiText('受阻的目標')
      : running ? uiText('進行中的目標') : uiText('待繼續的目標')
  const reason = goal?.status === 'blocked' && goal.blockedReason?.code !== 'round-limit'
    ? goal.blockedReason?.message || limit : limit
  const warning = view.coordinator?.halted?.code === 'GOAL_STOP_UNCONFIRMED'
    ? uiText('無法確認停止是否已保存。此視窗已暫停後續派工。') : ''
  return (
    <div className="neo-goal-dock neo-goal-v3" role="group" aria-label={uiText('會話目標')} ref={panel}
      onKeyDown={e => {
        if (current && e.key === 'Escape' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
          e.preventDefault()
          e.stopPropagation()
          if (!busy) dismiss()
        }
      }}>
      {((error && !limitAlert) || warning) && <div className="neo-goal-error" role="alert">{warning || error}</div>}
      {current === 'details' && goal && (
        <GoalDetails goal={goal} running={running} reason={reason} onClose={dismiss} disabled={disabled} onCreate={() => createForm()} />
      )}
      {(!current || current === 'details') && goal && !finished && (
        <div className="neo-goal-strip" data-goal-bar="" data-status={goal.status}>
          <div className="neo-goal-overview" title={reason || undefined}>
            <Target size={14} aria-hidden="true" />
            <strong className="neo-goal-v3-status">{phase}</strong>
            <span className="neo-goal-v3-objective" dir="auto">{goal.objective}</span>
          </div>
          {limitAlert && <span className="neo-goal-limit-alert" role="alert">{limit}</span>}
          <div className="neo-goal-v3-actions">
            <GoalIcon icon={SquarePen} label={uiText('修改目標')} disabled={disabled}
              onClick={() => { setObjective(goal.objective); openForm('edit') }} />
            <GoalIcon icon={Trash2} label={uiText('清除目標')} disabled={disabled}
              onClick={() => void send({ type: 'clear' })} />
            <GoalIcon icon={running ? CirclePause : CirclePlay}
              label={running ? uiText('暫停持續工作') : uiText(blocked ? '恢復目標' : '繼續目標')}
              disabled={disabled || (!running && goal.status === 'active' && view.activation == null)}
              onClick={() => running ? void send({ type: 'pause' }) : void send({ type: 'resume' }, true)} />
          </div>
        </div>
      )}
      {current === 'edit' && (
        <form className="neo-goal-v3-form neo-goal-editor" onSubmit={e => {
          e.preventDefault()
          if (objective.trim()) void send({ type: 'edit', objective: objective.trim() })
        }}>
          <textarea autoFocus aria-label={uiText('目標內容')} rows={1} required dir="auto"
            readOnly={busy} value={objective} onChange={e => setObjective(e.target.value)}
            onKeyDown={e => {
              if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return
              e.preventDefault()
              e.stopPropagation()
              e.currentTarget.form.requestSubmit()
            }} />
          <div className="neo-goal-v3-actions">
            <GoalIcon type="submit" icon={Check} label={uiText('儲存修改')} disabled={disabled || !objective.trim()} />
            <GoalIcon icon={X} label={uiText('取消')} disabled={busy} onClick={dismiss} />
          </div>
        </form>
      )}
      {current === 'create' && (
        <form className="neo-goal-v3-form" onSubmit={e => {
          e.preventDefault()
          if (objective.trim()) void send({ type: 'create', objective: objective.trim() }, true)
        }}>
          <label>{uiText('目標內容')}
            <textarea autoFocus required dir="auto" rows={2} readOnly={busy} value={objective}
              placeholder={uiText('輸入目標，代理會持續執行')} onChange={e => setObjective(e.target.value)} />
          </label>
          <footer>
            <button type="button" onClick={dismiss} disabled={busy}>{uiText('取消')}</button>
            <button type="submit" className="neo-goal-primary" disabled={disabled || !objective.trim()}>
              {uiText('建立並開始')}
            </button>
          </footer>
        </form>
      )}
    </div>
  )
}
