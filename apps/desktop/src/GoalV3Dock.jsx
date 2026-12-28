import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Check, CirclePause, CirclePlay, SquarePen, Target, Trash2, X } from 'lucide-react'
import { uiText, useLanguage } from './ui-language.mjs'

export function GoalIcon({ label, icon: Icon, ...props }) {
  return (
    <button type="button" className="neo-goal-icon" aria-label={label} title={label} {...props}>
      <Icon size={14} aria-hidden="true" />
    </button>
  )
}

// The parent owns the goal revision and the pending save. Keep the draft
// local until the parent accepts the save or explicitly leaves edit mode.
export function GoalEditor({ initial, disabled = false, busy = false, save, dismiss }) {
  useLanguage()
  const [objective, setObjective] = useState(initial)
  const text = objective.trim()
  const canSave = !disabled && !busy && !!text
  return (
    <form className="neo-goal-v3-form neo-goal-editor"
      onSubmit={e => {
        e.preventDefault()
        if (canSave) void save(text)
      }}
      onKeyDown={e => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return
        if (e.key === 'Escape') {
          e.preventDefault()
          e.stopPropagation()
          if (!busy) dismiss()
        } else if (e.key === 'Enter' && !e.shiftKey && e.target.tagName === 'TEXTAREA') {
          e.preventDefault()
          e.stopPropagation()
          if (canSave) e.currentTarget.requestSubmit()
        }
      }}>
      <textarea autoFocus aria-label={uiText('目標內容')} rows={1} required dir="auto"
        readOnly={busy} value={objective} onChange={e => setObjective(e.target.value)} />
      <div className="neo-goal-v3-actions">
        <GoalIcon type="submit" icon={Check} label={uiText('儲存修改')} disabled={!canSave} />
        <GoalIcon icon={X} label={uiText('取消')} disabled={busy} onClick={dismiss} />
      </div>
    </form>
  )
}

function reachedLimit({ goal, budget }) {
  if (goal.maxGoalRounds != null && goal.roundsStarted >= goal.maxGoalRounds) return uiText('已達輪數上限')
  return budget?.exhausted ? uiText('已達 Token 停止門檻') : ''
}

// The create command ID is also the durable goal ID. Text alone cannot
// identify a submitted goal, even when the previous one has already finished.
function matchesCreation(request, state) {
  return request?.createId && state?.supported && state.sessionId === request.sessionId &&
    state.goal?.id === request.createId &&
    (request.birth ? state.birth === request.birth : request.preparable && !!state.birth)
}

// The strip is an indicator. Only an explicit request for the current
// goal opens its read-only status, as in the /goal command.
function GoalDetails({ goal, running, reason, conflict, onCreate, onClose, disabled }) {
  const status = !goal ? '尚未設定目標'
    : goal.status === 'complete' ? '目標已完成'
      : goal.status === 'paused' ? '目標已暫停'
        : goal.status === 'blocked' || reason ? '已受阻'
          : running ? '目標進行中' : '等待你繼續'
  return (
    <section className="neo-goal-details" aria-label={uiText('目標詳情')} data-empty={!goal || undefined}>
      <header>
        <strong>{uiText(status)}</strong>
        <GoalIcon icon={X} label={uiText('關閉')} onClick={onClose} autoFocus />
      </header>
      {conflict && <p role="alert">{uiText('已有未完成的目標。請先修改或清除目前的目標。')}</p>}
      {goal ? (
        <>
          {reason && <p className="neo-goal-v3-reason" dir="auto">{reason}</p>}
          <p dir="auto">{goal.objective}</p>
          <span className="neo-goal-v3-progress">
            {goal.status === 'complete' && goal.roundsStarted === 0
              ? uiText('未另開自動回合')
              : goal.maxGoalRounds == null
                ? uiText('已啟動 {round} 個自動回合', { round: goal.roundsStarted })
                : uiText('已啟動 {round} 個自動回合，上限 {max} 個', { round: goal.roundsStarted, max: goal.maxGoalRounds })}
          </span>
        </>
      ) : <p className="neo-goal-v3-reason">{uiText('在輸入框輸入 /goal 和目標內容，送出後就會開始。')}</p>}
      {(!goal || goal.status === 'complete') && (
        <footer>
          <button type="button" disabled={disabled || !onCreate} onClick={onCreate}>{uiText('建立新目標')}</button>
        </footer>
      )}
    </section>
  )
}

export function GoalV3Dock({
  bridge, sessionId, sessionBirth, entryRef, controlRef, interruption, choice, approval, onCreated,
  fullAccessActive = false, ensureFullAccess, offline = false, onComposeGoal, onStatusOpened,
  legacyReady = true, legacyError, retryLegacy, pendingStatus,
}) {
  useLanguage()
  const [view, setView] = useState(null)
  const [readState, setReadState] = useState('pending')
  const [requested, setRequested] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [form, setForm] = useState(null)
  const refresh = useRef(null)
  const operation = useRef(null)
  const pending = useRef(null)
  const generation = useRef(0)
  const draftRevision = useRef(0)
  const formVersion = useRef(null)
  const panel = useRef(null)
  const opener = useRef(null)
  const goal = view?.supported && view.sessionId === sessionId ? view.goal : null
  const enabled = view?.supported && view.sessionId === sessionId
  const unsupported = view?.supported === false && view.sessionId === sessionId
  const bindingChanged = enabled && !!sessionBirth && sessionBirth !== view.birth
  const readFailed = readState === 'failed' || (bindingChanged && readState === 'ready') ||
    (!legacyReady && !!legacyError)
  const resolving = !enabled || !legacyReady || bindingChanged || readState !== 'ready'
  const disabled = busy || offline || resolving
  const showRead = requested?.sessionId === sessionId && !!entryRef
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
    setRequested(null)
    setError('')
    setForm(kind)
  }
  function dismiss() {
    setRequested(null)
    setForm(null)
    setError('')
    const target = opener.current?.isConnected ? opener.current : null
    opener.current = null
    target?.focus({ preventScroll: true })
  }

  function composeGoal() {
    dismiss()
    onComposeGoal?.()
  }

  function acceptRecordedGoal(state) {
    operation.current = null
    setForm(null)
    const disarmed = state.goal.status === 'active' && state.activation === 'disarmed' &&
      state.coordinator?.hint !== 'waiting-for-prior-round'
    setError(disarmed ? uiText('操作已保存，但工作尚未開始。請核對模型與授權。') : '')
    onCreated?.(sessionId, state.goal.objective)
    return true
  }

  // Only retry reads. A delayed lookup never retains or submits an objective.
  function retryRead() {
    if (!legacyReady && legacyError) retryLegacy?.()
    if (readState === 'failed' || bindingChanged) void refresh.current?.(true, true)
  }

  useLayoutEffect(() => {
    if (!entryRef || !sessionId) return
    const entry = {
      sessionId,
      get canCompose() {
        return entryRef.current === entry && !disabled && !pending.current && !form && (!goal || finished)
      },
      onDraftChange() {
        if (entryRef.current !== entry) return
        draftRevision.current++
        setRequested(null)
        // A new composer draft supersedes the lookup, not an inline edit or
        // an active goal. Never move focus back to the previous opener.
        if (form === 'details' || form === 'conflict') {
          opener.current = null
          setForm(null)
        }
        if (!goal || finished) setError('')
      },
      async open(text = '', statusCommand) {
        if (entryRef.current !== entry || pending.current || busy || offline || form === 'edit') return false
        const objective = text.trim()
        if (resolving) {
          setRequested({ sessionId, hasText: Boolean(objective), statusCommand: objective ? null : statusCommand })
          return false
        }
        setRequested(null)
        if (!objective) {
          openForm('details')
          return true
        }
        // If the first recovery read also failed, a later explicit read may
        // have located the original receipt before the user tries again.
        const prior = operation.current?.create
        if (prior?.objective === objective && matchesCreation(prior, view)) return acceptRecordedGoal(view)
        if (goal && !finished) {
          openForm('conflict')
          return false
        }
        return send({ type: 'create', objective }, true)
      },
    }
    entryRef.current = entry
    return () => { entryRef.current = null }
  }, [entryRef, sessionId, view, busy, offline, resolving, form, choice, approval,
    fullAccessActive, ensureFullAccess, onCreated, bridge])

  useLayoutEffect(() => {
    if (pendingStatus)
      pendingStatus.current = !legacyReady && showRead && !requested.hasText ? requested : null
  }, [pendingStatus, legacyReady, showRead, requested])

  useLayoutEffect(() => {
    if (!requested) return
    if (!showRead) setRequested(null)
    else if (!disabled && !requested.hasText) {
      openForm('details')
      if (requested.statusCommand) onStatusOpened?.(requested.statusCommand)
    }
  }, [requested, showRead, disabled, onStatusOpened])

  useEffect(() => {
    setView(null)
    setReadState('pending')
    setRequested(null)
    setForm(null)
    setError('')
    setBusy(false)
    operation.current = null
    if (!sessionId) return
    let revision = 0, reading
    function read(clearError = true, retry = false) {
      // Closing a round and stopping its dispatcher can each notify the
      // dock during a resume check. All overlapping callers need the newest
      // snapshot, even when the first request finishes last or fails.
      const latest = reading ??= Promise.withResolvers()
      const tag = ++revision
      void load(tag, clearError, retry).then(next => {
        if (tag !== revision) return
        reading = undefined
        latest.resolve(next)
      })
      return latest.promise
    }
    async function load(tag, clearError, retry) {
      setReadState(retry ? 'retrying' : 'pending')
      try {
        const next = await bridge.request('goal-v3/read', { sessionId })
        if (tag !== revision) return
        if (typeof next?.supported !== 'boolean' ||
            (next.sessionId !== sessionId && (next.supported || next.sessionId !== undefined))) {
          setReadState('failed')
          return
        }
        setView(next.supported ? next : { ...next, sessionId })
        setReadState('ready')
        if (clearError) setError('')
        return next
      } catch {
        if (tag === revision) setReadState('failed')
      }
    }
    refresh.current = read
    const off = bridge.onEvent(event => {
      if (event?.sessionId === sessionId && event.type === 'goal-v3/changed') {
        generation.current++
        void read(!pending.current)
      }
    })
    void read()
    return () => {
      revision++
      generation.current++
      reading?.resolve()
      pending.current = null
      refresh.current = null
      off?.()
    }
  }, [bridge, sessionId])

  // Sending the first message or enabling a mode can create the journal
  // without a Goal event. The composer owns its draft throughout.
  useEffect(() => {
    if (bindingChanged) void refresh.current?.(false)
  }, [bindingChanged, sessionBirth])

  useLayoutEffect(() => {
    const request = pending.current
    if (!request) return
    if (request.sessionId !== sessionId || (sessionBirth && request.birth && sessionBirth !== request.birth)) {
      pending.current = null
      setBusy(false)
    } else if (sessionBirth) request.birth = sessionBirth
  }, [sessionId, sessionBirth])

  // A replacement, completion or clear invalidates the original editor.
  useLayoutEffect(() => {
    const previous = formVersion.current
    if (!form || !previous || !view) return
    if (previous.goal?.id !== goal?.id || previous.birth !== view.birth ||
        (!goal && previous.seq !== view.seq) || (finished && previous.goal?.status !== 'complete')) setForm(null)
  }, [view, form, goal, finished])

  useEffect(() => {
    if (form !== 'details' && form !== 'conflict') return
    const outside = e => { if (!panel.current?.contains(e.target)) setForm(null) }
    document.addEventListener('pointerdown', outside)
    return () => document.removeEventListener('pointerdown', outside)
  }, [form])

  async function send(body, start = false) {
    if (pending.current || disabled || !enabled) return false
    // Only the inline edit is bound to the earlier version that opened it.
    const sent = form === 'edit' ? formVersion.current : view
    const lock = { sessionId, birth: sent.birth, draft: draftRevision.current }
    pending.current = lock
    setBusy(true)
    setError('')
    const command = { ...body, expected: sent.ref ?? null }
    const checkResume = body.type === 'resume' && (goal?.status === 'blocked' || limit)
    let generationAtSend = generation.current
    function stillCurrent(next) {
      // Only resume the original revision. A new phase, another writer or
      // a late limit receipt can stop the operation, never change its scope.
      if (pending.current !== lock || !next?.supported || !next.goal || next.sessionId !== sessionId ||
          next.birth !== sent.birth || !next.ref || !sent.ref || next.ref.sessionId !== sessionId ||
          next.ref.id !== sent.ref.id || next.ref.revision !== sent.ref.revision ||
          next.goal.status !== sent.goal.status || next.activation !== 'disarmed') return false
      const stop = reachedLimit(next)
      if (stop) {
        setError(stop)
        return false
      }
      generationAtSend = generation.current
      return true
    }
    try {
      let spec
      let birth = sent.birth
      if (checkResume && !stillCurrent(await refresh.current?.())) return false
      if (start) {
        if (!choice?.model) {
          setError(uiText('請選擇這次持續工作使用的模型。'))
          return false
        }
        const mode = approval ?? 'scoped'
        if (mode === 'full-access' && !fullAccessActive) {
          const granted = await ensureFullAccess?.()
          if (!granted || pending.current !== lock) return false
          if (sent.birth && typeof granted === 'string' && granted !== sent.birth) return false
          if (generationAtSend !== generation.current) {
            // A final settlement notice can also arrive while the native
            // dialog is open. Recheck only an explicitly confirmed birth,
            // without opening another prompt or substituting another Goal.
            if (!checkResume || goal.status !== 'blocked' || granted !== sent.birth ||
                !stillCurrent(await refresh.current?.())) return false
          }
          if (sent.preparable && typeof granted === 'string') birth = granted
        }
        if (pending.current !== lock || (lock.birth && birth !== lock.birth)) return false
        lock.birth = birth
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
      if (body.type === 'create') {
        lock.createId = operation.current.id
        lock.objective = body.objective
        lock.preparable = sent.preparable
        operation.current.create = lock
      }
      const next = await bridge.request('goal-v3/control', {
        sessionId,
        ...(birth !== undefined && { birth }),
        ...(expectedSeq !== undefined && { expectedSeq }),
        ...(command.type === 'resume' && interruption?.birth === sent.birth && interruption),
        command: { ...command, commandId: operation.current.id },
        ...(spec && { start: spec }),
      })
      if (pending.current !== lock) return false
      if (body.type === 'create') {
        if (!matchesCreation(lock, next)) throw Error(uiText('目標操作失敗。'))
        onCreated?.(sessionId, next.goal.objective)
      }
      operation.current = null
      setForm(null)
      if (generationAtSend === generation.current && next) setView(next)
      if (next?.activationFailed && next.goal?.status === 'active') {
        setError(uiText('操作已保存，但工作尚未開始。請核對模型與授權。'))
        return false
      }
      return true
    } catch (e) {
      if (pending.current !== lock) return false
      if (body.type !== 'create' || lock.draft === draftRevision.current)
        setError(e?.message ?? uiText('目標操作失敗。'))
      if (e?.code === 'GOAL_V3_STALE_GOAL') setForm(null)
      const current = await refresh.current?.(false)
      if (pending.current !== lock) return false
      if (matchesCreation(lock, current)) return acceptRecordedGoal(current)
      if (body.type === 'create' && lock.draft !== draftRevision.current) return false
      if (!current && lock.createId) {
        setRequested({ sessionId, hasText: true })
        setError('')
      }
      if (e?.code === 'GOAL_V3_GOAL_EXISTS' && current?.goal && current.goal.status !== 'complete') {
        formVersion.current = current
        setForm('conflict')
        setError('')
      }
      return false
    } finally {
      if (pending.current === lock) {
        pending.current = null
        setBusy(false)
      }
    }
  }

  const current = form && formVersion.current?.goal?.id === goal?.id &&
    formVersion.current?.birth === view?.birth ? form : null
  // An existing strip must always offer recovery when a failed refresh
  // disables its controls. A first lookup stays quiet until explicitly used.
  const needsRecovery = (!!current || (!!goal && !finished)) &&
    (readFailed || readState === 'retrying' || !legacyReady)
  const notice = showRead || needsRecovery
  const unavailable = unsupported && legacyReady && readState === 'ready'
  if (!notice && (!enabled || ((!goal || finished) && !current && !error))) return null
  const waiting = view?.coordinator?.hint === 'waiting-for-prior-round'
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
  const warning = view?.coordinator?.halted?.code === 'GOAL_STOP_UNCONFIRMED'
    ? uiText('無法確認停止是否已保存。此視窗已暫停後續派工。') : ''
  return (
    <div className="neo-goal-dock neo-goal-v3" role="group" aria-label={uiText('會話目標')} ref={panel}
      onKeyDown={e => {
        if ((current || error || showRead) && e.key === 'Escape' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
          e.preventDefault()
          e.stopPropagation()
          if (!busy) dismiss()
        }
      }}>
      {notice && (
        <div className="neo-goal-details" data-empty="true">
          <header>
            <span role={readFailed || unavailable ? 'alert' : 'status'}>
              {readFailed ? uiText('目標讀取失敗。')
                : unavailable ? uiText('此會話不支援目標。')
                  : resolving ? uiText('正在讀取目標…') : uiText('目標狀態已更新，請再送出一次。')}
            </span>
            <div className="neo-goal-v3-actions">
              {readFailed && <button type="button" onClick={retryRead} disabled={offline}>{uiText('重新讀取')}</button>}
              {!current && !needsRecovery && <GoalIcon icon={X} label={uiText('關閉')} onClick={dismiss} />}
            </div>
          </header>
        </div>
      )}
      {((error && !limitAlert) || warning) && (
        <div className="neo-goal-error" role="alert">
          {warning || error}
          {!current && !warning && <GoalIcon icon={X} label={uiText('關閉')} onClick={dismiss} />}
        </div>
      )}
      {(current === 'details' || current === 'conflict') && (
        <GoalDetails goal={goal} running={running} reason={reason} onClose={dismiss} disabled={disabled}
          conflict={current === 'conflict'} onCreate={onComposeGoal && composeGoal} />
      )}
      {current !== 'edit' && goal && !finished && (
        <div className="neo-goal-strip" data-goal-bar="" data-status={goal.status}>
          <div className="neo-goal-overview" title={reason || undefined}>
            <Target size={14} aria-hidden="true" />
            <strong className="neo-goal-v3-status">{phase}</strong>
            <span className="neo-goal-v3-objective" dir="auto">{goal.objective}</span>
          </div>
          {limitAlert && <span className="neo-goal-limit-alert" role="alert">{limit}</span>}
          <div className="neo-goal-v3-actions">
            <GoalIcon icon={SquarePen} label={uiText('修改目標')} disabled={disabled} onClick={() => openForm('edit')} />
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
        <GoalEditor initial={formVersion.current.goal.objective} disabled={disabled} busy={busy}
          save={objective => send({ type: 'edit', objective })} dismiss={dismiss} />
      )}
    </div>
  )
}
