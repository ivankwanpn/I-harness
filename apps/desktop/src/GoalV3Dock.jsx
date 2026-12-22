import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Check, CircleAlert, CircleCheck, CirclePause, CirclePlay, SquarePen, Target, Trash2, X } from 'lucide-react'
import { uiText, useLanguage } from './ui-language.mjs'

function verificationReason(last) {
  if (!last) return ''
  const labels = {
    'missing-read': '缺少可核對的讀取紀錄',
    'missing-baseline': '缺少先前回合的完整讀取紀錄',
    'missing-current-read': '本回合尚未讀取完整檔案',
    'missing-write': '缺少可核對的寫入紀錄',
    'incomplete-read': '尚未完整讀取同一版本的檔案',
    'version-mismatch': '檔案版本不符',
    'readback-failed': '無法讀回原版本',
    'content-mismatch': '檔案內容與原紀錄不符',
  }
  const reason = uiText(labels[last.reason] ?? '完成依據不足')
  return last.path ? last.path + ' · ' + reason : reason
}

function GoalIcon({ label, icon: Icon, ...props }) {
  return (
    <button type="button" className="neo-goal-icon" aria-label={label} title={label} {...props}>
      <Icon size={14} aria-hidden="true" />
    </button>
  )
}

function GoalDetails({ view, onEditLimits, onComplete, onBlock, onCreate, onClose, disabled }) {
  const { goal, coordinator, usage, lastVerification } = view
  const metering = view.usagePending && usage?.goalId === goal.id
  const known = metering ? usage.knownTokens : goal.usedTokens
  const tokens = known == null ? uiText('用量待核對')
    : metering ? uiText('已有 {used} tokens，部分用量待核對', { used: known.toLocaleString() })
      : uiText('自動續輪已計 {used} tokens', { used: known.toLocaleString() })
  const limited = goal.budgetTokens != null
  const over = limited && known != null ? known - goal.budgetTokens : 0
  const pending = coordinator?.hint === 'waiting-for-prior-round'
  const cap = goal.blockedReason?.code === 'round-limit'
  const active = goal.status === 'active'
  const status = goal.status === 'complete'
    ? uiText(goal.completion?.actor === 'user' ? '依使用者決定結案' : '目標已完成')
    : goal.status === 'paused' ? uiText('目標已暫停')
      : !active ? uiText(cap ? '已達輪數上限' : '已受阻')
        : pending ? uiText('等待上一輪結果')
          : view.budget?.exhausted ? uiText('已達 Token 停止門檻')
            : metering && limited ? uiText('用量待核對，暫不開新輪')
              : view.activation === 'armed' ? uiText('目標進行中') : uiText('等待你繼續')
  const hint = active && pending ? uiText('已收到繼續要求。核對原工作後會自動接續。')
    : active && coordinator?.hint === 'retry-wait' && coordinator.retryAt
      ? uiText('最早可重試時間 {time}', { time: new Date(coordinator.retryAt).toLocaleTimeString() })
      : active && view.activation === 'armed' && coordinator?.hint === 'user-input' ? uiText('優先處理你的訊息')
        : active && ['GOAL_ROUND_UNCONFIRMED', 'GOAL_DISPATCH_UNCONFIRMED'].includes(coordinator?.halted?.code)
          ? uiText('尚無法核對先前派工，沒有重送。') : ''
  return (
    <section className="neo-goal-details" aria-label={uiText('目標詳情')}>
      <header>
        <strong>{status}</strong>
        <GoalIcon icon={X} label={uiText('關閉')} onClick={onClose} autoFocus />
      </header>
      <div className="neo-goal-v3-progress">
        <span>{uiText('已啟動 {round} 輪，上限 {max} 輪', { round: goal.roundsStarted, max: goal.maxGoalRounds })}</span>
        <span>{tokens}{limited ? ' / ' + goal.budgetTokens.toLocaleString() : ''}</span>
        {over > 0 && <span>{uiText('已超出 {amount} tokens', { amount: over.toLocaleString() })}</span>}
      </div>
      {hint && <p>{hint}</p>}
      {goal.status === 'blocked' && (
        <div className="neo-goal-v3-reason">
          {cap ? uiText('已用完 {count} 輪。調高上限後可以繼續。', { count: goal.maxGoalRounds })
            : <span dir="auto">{goal.blockedReason?.message}</span>}
          {lastVerification && <p><strong>{uiText('上次未能結案')}</strong> · <bdi>{verificationReason(lastVerification)}</bdi></p>}
        </div>
      )}
      <p dir="auto">{goal.objective}</p>
      <footer>
        {goal.status === 'complete'
          ? <button type="button" disabled={disabled} onClick={onCreate}>{uiText('建立新目標')}</button>
          : <>
            <button type="button" disabled={disabled} onClick={onEditLimits}>{uiText('調整限制')}</button>
            <button type="button" disabled={disabled} onClick={onComplete}>
              <CircleCheck size={13} />{uiText('標記完成')}
            </button>
            <button type="button" disabled={disabled} onClick={onBlock}>
              <CircleAlert size={13} />{uiText('標記受阻')}
            </button>
          </>}
      </footer>
    </section>
  )
}

export function GoalV3Dock({
  bridge, sessionId, sessionBirth, entryRef, controlRef, interruption, choice, approval, onCreated,
  fullAccessActive = false, ensureFullAccess, offline = false,
}) {
  useLanguage()
  const [view, setView] = useState(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [form, setForm] = useState(null)
  const [objective, setObjective] = useState('')
  const [maxRounds, setMaxRounds] = useState('')
  const [budget, setBudget] = useState('')
  const [evidence, setEvidence] = useState('')
  const [blockedReason, setBlockedReason] = useState('')
  const refresh = useRef(null)
  const operation = useRef(null)
  const pending = useRef(null)
  const generation = useRef(0)
  const formVersion = useRef(null)
  const panel = useRef(null)
  const overview = useRef(null)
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
    const target = opener.current?.isConnected ? opener.current : overview.current
    opener.current = null
    target?.focus({ preventScroll: true })
  }
  function createForm(text = '') {
    setObjective(text)
    setMaxRounds('')
    setBudget('')
    openForm('create')
  }
  function editLimits() {
    setMaxRounds(String(goal.maxGoalRounds))
    setBudget(goal.budgetTokens == null ? '' : String(goal.budgetTokens))
    openForm('limits')
  }

  useLayoutEffect(() => {
    if (!entryRef || !enabled) return
    entryRef.current = {
      sessionId,
      open(text = '') {
        if (pending.current || disabled || (form && form !== 'details')) return false
        if (goal && (!finished || !text.trim())) {
          openForm('details')
          return !text.trim()
        }
        createForm(text)
        return true
      },
    }
    return () => { entryRef.current = null }
  }, [entryRef, sessionId, enabled, view, disabled, form])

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
    const sent = form ? formVersion.current : view
    const command = { ...body, expected: sent.ref ?? null }
    const generationAtSend = generation.current
    try {
      let spec
      let birth = sent.birth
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

  function saveLimits(start) {
    const create = form === 'create'
    const cap = maxRounds.trim() ? Number(maxRounds) : undefined
    const tokens = budget.trim() ? Number(budget) : null
    if (create && !objective.trim()) return setError(uiText('目標內容不能空白。'))
    if ((!create || cap !== undefined) && (!Number.isSafeInteger(cap) || cap < 1))
      return setError(uiText('輪數上限必須是正整數。'))
    if (!create && cap < goal.roundsStarted) return setError(uiText('輪數上限不能低於已開始的輪數。'))
    if (tokens !== null && (!Number.isSafeInteger(tokens) || tokens < 1))
      return setError(uiText('Token 停止門檻必須是正整數。'))
    void send({
      type: create ? 'create' : 'edit',
      ...(create && { objective: objective.trim() }),
      ...(cap !== undefined && { maxGoalRounds: cap }),
      ...((!create || tokens !== null) && { budgetTokens: tokens }),
    }, start)
  }

  const current = form && formVersion.current?.goal?.id === goal?.id &&
    (bindDraft || formVersion.current?.birth === view?.birth) ? form : null
  if (!enabled || ((!goal || finished) && !current)) return null
  const waiting = view.coordinator?.hint === 'waiting-for-prior-round'
  const running = goal?.status === 'active' && (view.activation === 'armed' || waiting)
  const limitReached = goal && (goal.roundsStarted >= goal.maxGoalRounds || view.budget?.exhausted)
  const phase = goal?.status === 'paused' ? uiText('已暫停的目標')
    : goal?.status === 'blocked' ? uiText('受阻的目標')
      : running ? uiText('進行中的目標') : uiText('待繼續的目標')
  const toggle = () => {
    if (running) void send({ type: 'pause' })
    else if (limitReached) editLimits()
    else void send({ type: 'resume' }, true)
  }
  const resumeLabel = limitReached ? uiText('調整限制') : uiText('繼續目標')
  const reason = goal?.status === 'blocked'
    ? (goal.blockedReason?.code === 'round-limit'
      ? uiText('已用完 {count} 輪。調高上限後可以繼續。', { count: goal.maxGoalRounds })
      : goal.blockedReason?.message)
    : ''
  const warning = view.coordinator?.halted?.code === 'GOAL_STOP_UNCONFIRMED'
    ? uiText('無法確認停止是否已保存。此視窗已暫停後續派工。') : ''
  const title = [goal?.objective, reason, verificationReason(view.lastVerification)].filter(Boolean).join('\n')
  const actions = (label, submit) => (
    <footer>
      <button type="button" onClick={dismiss} disabled={busy}>{uiText('取消')}</button>
      {submit && <button type="button" disabled={disabled} onClick={submit}>{uiText('僅儲存目標')}</button>}
      <button type="submit" className="neo-goal-primary" disabled={disabled}>{label}</button>
    </footer>
  )
  const limits = (
    <div className="neo-goal-limits">
      <label>
        {uiText('輪數上限')}
        <input autoFocus={form === 'limits'} type="number" min="1" step="1" required={form === 'limits'}
          placeholder="256" value={maxRounds} onChange={e => setMaxRounds(e.target.value)} />
      </label>
      <label>
        {uiText('Token 停止門檻（選填）')}
        <input type="number" min="1" step="1" placeholder={uiText('不設上限')} value={budget} onChange={e => setBudget(e.target.value)} />
      </label>
      <small>{uiText('留空即可持續工作。達額後不再自動開新輪，當前輪次可能超額。')}</small>
    </div>
  )
  return (
    <div className="neo-goal-dock neo-goal-v3" role="group" aria-label={uiText('會話目標')} ref={panel}
      onKeyDown={e => {
        if (current && e.key === 'Escape' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
          e.preventDefault()
          e.stopPropagation()
          if (!busy) dismiss()
        }
      }}>
      {(error || warning) && <div className="neo-goal-error" role="alert">{error || warning}</div>}
      {current === 'details' && goal && (
        <GoalDetails view={view} onEditLimits={editLimits} onClose={dismiss} disabled={disabled}
          onCreate={() => createForm()}
          onComplete={() => { setEvidence(''); openForm('complete') }}
          onBlock={() => { setBlockedReason(''); openForm('blocked') }} />
      )}
      {(!current || current === 'details') && goal && !finished && (
        <div className="neo-goal-strip" data-goal-bar="" data-status={goal.status}>
          <button type="button" ref={overview} className="neo-goal-overview" title={title}
            aria-label={uiText('目標詳情')} aria-expanded={current === 'details'}
            onClick={() => current === 'details' ? dismiss() : openForm('details')}>
            <Target size={14} aria-hidden="true" />
            <strong className="neo-goal-v3-status">{phase}</strong>
            <span className="neo-goal-v3-objective" dir="auto">{goal.objective}</span>
          </button>
          <div className="neo-goal-v3-actions">
            <GoalIcon icon={SquarePen} label={uiText('修改目標')} disabled={disabled}
              onClick={() => { setObjective(goal.objective); openForm('edit') }} />
            <GoalIcon icon={Trash2} label={uiText('清除目標')} disabled={disabled}
              onClick={() => void send({ type: 'clear' })} />
            <GoalIcon icon={running ? CirclePause : CirclePlay} label={running ? uiText('暫停持續工作') : resumeLabel}
              disabled={disabled || (!running && goal.status === 'active' && view.activation == null)} onClick={toggle} />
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
      {(current === 'create' || current === 'limits') && (
        <form className="neo-goal-v3-form" onSubmit={e => { e.preventDefault(); saveLimits(current === 'create') }}>
          {current === 'create' ?
            <>
              <label>{uiText('目標內容')}
                <textarea autoFocus required dir="auto" rows={2} value={objective}
                  placeholder={uiText('輸入目標，代理會持續執行')} onChange={e => setObjective(e.target.value)} />
              </label>
              <details><summary>{uiText('調整限制')}</summary>{limits}</details>
            </>
            : <>
              <strong>{uiText('調整限制')}</strong>
              {reason && <p className="neo-goal-v3-reason">{reason}</p>}
              {limits}
            </>}
          {actions(current === 'create' ? uiText('建立並開始') : uiText('儲存修改'),
            current === 'create' ? () => saveLimits(false) : null)}
        </form>
      )}
      {current === 'complete' && (
        <form className="neo-goal-v3-form" onSubmit={e => {
          e.preventDefault()
          const lines = evidence.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
          void send({ type: 'complete', ...(lines.length && { evidence: lines }) })
        }}>
          <label>{uiText('完成依據（選填）')}
            <small>{uiText('結案不代表尚未執行的檢查已通過。')}</small>
            <textarea autoFocus rows={2} value={evidence} onChange={e => setEvidence(e.target.value)} />
          </label>
          {actions(uiText('確認完成'))}
        </form>
      )}
      {current === 'blocked' && (
        <form className="neo-goal-v3-form" onSubmit={e => {
          e.preventDefault()
          if (blockedReason.trim()) void send({ type: 'blocked', blockedReason: blockedReason.trim() })
        }}>
          <label>{uiText('受阻原因')}
            <textarea autoFocus required rows={2} value={blockedReason} onChange={e => setBlockedReason(e.target.value)} />
          </label>
          {actions(uiText('確認受阻'))}
        </form>
      )}
    </div>
  )
}
