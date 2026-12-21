import React, { useEffect, useId, useRef, useState } from 'react'
import { RefreshCw } from 'lucide-react'
import { uiText, useLanguage } from './ui-language.mjs'

// Live teammates is a human-only opt-in for this ordinary workspace session.
// Progress is observed separately in the read-only conversation panel.
export function TeamModeControl({ bridge, sessionId, view, disabled = false }) {
  useLanguage()
  const headingId = useId()
  const descriptionId = useId()
  const stateId = useId()
  const hintId = useId()
  const [status, setStatus] = useState(null)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [readFailed, setReadFailed] = useState(false)
  const [toggleFailed, setToggleFailed] = useState(false)
  const [reload, setReload] = useState(0)
  const lock = useRef(false)
  const currentSession = useRef(sessionId)
  currentSession.current = sessionId
  const turnBusy = Boolean(view?.live || view?.unconfirmed || view?.pending?.length)
  useEffect(() => setToggleFailed(false), [sessionId, view?.birth])

  useEffect(() => {
    let active = true
    let latest = 0
    setLoading(true)
    setReadFailed(false)
    const load = () => {
      const request = ++latest
      if (!sessionId || !bridge?.request)
        return Promise.resolve().then(() => {
          if (!active || request !== latest) return
          setStatus({ enabled: false, eligible: false, busy: false, reasonCode: 'invalid-session' })
          setLoading(false)
        })
      return bridge.request('teammates/mode/read', { sessionId }).then(
        (result) => {
          if (!active || request !== latest) return
          setStatus({
            enabled: result?.enabled === true,
            eligible: result?.eligible === true,
            busy: result?.busy === true,
            ...(result?.reasonCode ? { reasonCode: result.reasonCode } : {}),
          })
          setReadFailed(false)
          setLoading(false)
        },
        () => {
          if (!active || request !== latest) return
          setStatus(null)
          setReadFailed(true)
          setLoading(false)
        },
      )
    }
    void load()
    const off = bridge?.onEvent?.((event) => {
      if (
        event?.type === 'teammates/mode/changed' &&
        event.sessionId === sessionId &&
        (!view?.birth || !event.birth || event.birth === view.birth)
      ) {
        setLoading(true)
        void load()
      }
    })
    return () => {
      active = false
      off?.()
    }
  }, [bridge, sessionId, view?.birth, reload, turnBusy])

  const eligible = status?.eligible === true
  const enabled = status?.enabled === true
  const busy =
    eligible &&
    (status?.busy === true || turnBusy)
  const reason = status?.reasonCode

  let buttonLabel
  if (loading || (!status && !readFailed)) buttonLabel = uiText('正在讀取…')
  else if (!status) buttonLabel = uiText('不可用')
  else if (!eligible)
    buttonLabel = reason === 'not-found' ? uiText('尚未建立') : uiText('不可用')
  else buttonLabel = enabled ? uiText('已開啟') : uiText('預設關閉')

  let hint
  if (saving) hint = uiText('正在儲存…')
  else if (busy) hint = uiText('回合進行中，結束後才能切換。')
  else if (!status) hint = ''
  else if (!eligible) {
    if (reason === 'not-found') hint = uiText('送出第一則訊息後即可啟用 Team。')
    else if (reason === 'invalid-session') hint = uiText('請先開啟工作區會話。')
    else if (reason === 'mode-invalid') hint = uiText('無法讀取 Team 設定，請稍後再試。')
    else hint = uiText('只有一般工作區會話可以啟用 Team。')
  } else hint = uiText('只有你能切換；主代理無法自行開啟。')

  async function toggle() {
    if (disabled || !status || loading || saving || lock.current || !eligible || busy) return
    const here = sessionId
    lock.current = true
    setSaving(true)
    setToggleFailed(false)
    try {
      const result = await bridge.request('teammates/mode', { sessionId: here, enabled: !enabled })
      if (currentSession.current !== here) return
      setStatus((previous) =>
        previous ? { ...previous, enabled: result?.enabled === true, busy: false } : previous,
      )
      setReload((value) => value + 1)
    } catch (error) {
      if (currentSession.current !== here) return
      if (error?.code !== 'TEAMMATES_BUSY') setToggleFailed(true)
      setReload((value) => value + 1)
    } finally {
      lock.current = false
      if (currentSession.current === here) setSaving(false)
    }
  }

  const unavailable = disabled || !status || loading || saving || !eligible || busy
  const description = uiText('讓主代理在本次對話中協調隊友和共享任務。多位隊友會增加模型用量。')
  const error = readFailed ? uiText('無法讀取 Team 設定，請稍後再試。')
    : toggleFailed ? uiText('無法切換 Team，請再試一次。') : ''
  const title = error || (unavailable ? hint || buttonLabel : description)
  return (
    <section className="neo-team-mode" aria-labelledby={headingId} title={title}>
      <h3 id={headingId} hidden>{uiText('Team 團隊協作')}</h3>
      <span id={descriptionId} hidden>{description}</span>
      <button
        type="button"
        role="switch"
        className="neo-team-mode-toggle"
        aria-checked={enabled}
        aria-labelledby={`${headingId} ${stateId}`}
        aria-describedby={`${descriptionId} ${hintId}`}
        aria-busy={loading || saving || undefined}
        disabled={unavailable}
        onClick={() => void toggle()}
      >
        Team
        <span className="neo-team-mode-track" aria-hidden="true"><span /></span>
        <span id={stateId} hidden>{buttonLabel}</span>
      </button>
      <span id={hintId} hidden>{hint}</span>
      {error && (
        <span className="neo-team-mode-error" role="alert">
          <span className="neo-team-error-text">{error}</span>
          <button type="button" className="neo-icon" disabled={disabled || loading}
            aria-label={uiText('重新讀取 Team 設定')} title={uiText('重新讀取 Team 設定')}
            onClick={() => { setToggleFailed(false); setReload((value) => value + 1) }}>
            <RefreshCw size={13} />
          </button>
        </span>
      )}
    </section>
  )
}

/**
 * Human-only operator disposition for durable teammate quarantine.
 * Quarantined (blocked) and abandoned-unknown members are rendered separately.
 * Every abandonment is per-member, explicitly confirmed and requires a reason.
 * Retained for component-level diagnostics/tests, not mounted by the renderer.
 */
export function TeamRecoveryControl({ bridge, sessionId, view }) {
  useLanguage()
  const [state, setState] = useState(null)
  const [reload, setReload] = useState(0)
  const [selected, setSelected] = useState(null)
  const [reason, setReason] = useState('')
  const [confirmed, setConfirmed] = useState(false)
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const [actionError, setActionError] = useState(null)
  const currentSession = useRef(sessionId)
  currentSession.current = sessionId
  useEffect(() => {
    let active = true
    setState(null)
    setFailed(false)
    setActionError(null)
    if (!sessionId || !bridge?.request) return undefined
    const load = () => {
      bridge.request('teammates/quarantine/read', { sessionId }).then(
        (result) => {
          if (!active) return
          setState(result?.supported === true ? result : null)
        },
        () => {
          if (!active) return
          setState(null)
          setFailed(true)
        },
      )
    }
    load()
    const off = bridge.onEvent?.((event) => {
      if (
        (event?.type === 'teammates/quarantine/changed' || event?.type === 'teammates/mode/changed') &&
        event.sessionId === sessionId &&
        (!view?.birth || !event.birth || event.birth === view.birth)
      )
        load()
    })
    return () => {
      active = false
      off?.()
    }
  }, [bridge, sessionId, view?.birth, reload])
  const blocked = (state?.blockedAgents ?? []).filter((agent) => agent.recovery && !agent.disposition)
  const abandoned = (state?.abandonedAgents ?? []).filter((agent) => agent.disposition)
  if (!blocked.length && !abandoned.length) return null

  async function abandon(agent) {
    if (!selected || saving || !confirmed || !reason.trim()) return
    const here = sessionId
    setSaving(true)
    setFailed(false)
    setActionError(null)
    try {
      await bridge.request('teammates/quarantine/abandon', {
        sessionId: here,
        memberId: agent.id,
        turnId: agent.recovery.turnId,
        code: agent.recovery.code,
        reason: reason.trim(),
      })
      if (currentSession.current !== here) return
      setSelected(null)
      setReason('')
      setConfirmed(false)
      setReload((value) => value + 1)
    } catch (error) {
      if (currentSession.current === here) {
        setFailed(true)
        setActionError(typeof error?.message === 'string' && error.message.trim() ? error.message.trim() : null)
      }
    } finally {
      if (currentSession.current === here) setSaving(false)
    }
  }

  return (
    <section className="neo-team-recovery" aria-label={uiText('團隊隔離與未知處置')}>
      {blocked.length > 0 && (
        <div data-recovery-group="blocked">
          <h4>{uiText('已隔離（等待處理）')}</h4>
          {blocked.map((agent) => (
            <div key={agent.id} data-recovery-member={agent.id} data-outcome="blocked">
              <p>
                {agent.name} · {agent.role} · {uiText('已隔離')} · {agent.recovery.code} · {uiText('回合')}{' '}
                {agent.recovery.turnId}
              </p>
              {selected === agent.id ? (
                <div role="group" aria-label={uiText('操作處置確認')}>
                  <p>
                    {uiText(
                      '此操作只記錄操作者判定為 abandoned-unknown，不會執行工具、不會終止已隔離的原始回合，也不會清除 recovery。副作用與 token 成本未知，並非成功回報。',
                    )}
                  </p>
                  <p>
                    {uiText(
                      '此通知可能喚醒閒置中的父代理並觸發一次實際付費回合；系統不會自動重試此處置。',
                    )}
                  </p>
                  <label>
                    {uiText('原因（必填）')}
                    <textarea
                      aria-label={uiText('操作處置原因')}
                      value={reason}
                      maxLength={2000}
                      onChange={(event) => setReason(event.target.value)}
                    />
                  </label>
                  <label>
                    <input
                      type="checkbox"
                      checked={confirmed}
                      onChange={(event) => setConfirmed(event.target.checked)}
                    />
                    {uiText('我確認將此回合標記為 abandoned-unknown，並了解副作用與成本未知')}
                  </label>
                  <button
                    type="button"
                    disabled={saving || !confirmed || !reason.trim()}
                    onClick={() => void abandon(agent)}
                  >
                    {saving ? uiText('正在記錄…') : uiText('確認記錄未知處置')}
                  </button>
                  <button type="button" disabled={saving} onClick={() => setSelected(null)}>
                    {uiText('取消')}
                  </button>
                  {failed && (
                    <p role="alert">
                      {actionError
                        ? uiText('無法記錄操作處置：') + actionError
                        : uiText('無法記錄操作處置；請重新讀取後再試。')}
                    </p>
                  )}
                </div>
              ) : (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => {
                    setSelected(agent.id)
                    setReason('')
                    setConfirmed(false)
                    setFailed(false)
                    setActionError(null)
                  }}
                >
                  {uiText('記錄操作處置…')}
                </button>
              )}
            </div>
          ))}
        </div>
      )}
      {abandoned.length > 0 && (
        <div data-recovery-group="abandoned-unknown">
          <h4>{uiText('已放棄（結果未知）')}</h4>
          {abandoned.map((agent) => (
            <div key={agent.id} data-recovery-member={agent.id} data-outcome="abandoned-unknown">
              <p>
                {agent.name} · {agent.role} · abandoned-unknown
              </p>
              <p>
                {uiText('操作者')}：{agent.disposition.operatorId} · {uiText('代碼')}：
                {agent.disposition.code} · {uiText('回合')}：{agent.disposition.turnId}
              </p>
              <p>{uiText('原因')}：{agent.disposition.reason}</p>
              <p>
                {uiText('副作用與成本未知；這不是成功結果，不可視為未發生副作用而重試。')}
              </p>
              <p>
                {uiText('通知可能已觸發父代理的一次付費回合；系統不會自動重試此處置。')}
              </p>
              {agent.lateTerminalFact && (
                <p data-late-terminal="true">
                  {uiText('晚到的 terminal 事實')}：{agent.lateTerminalFact.status} · {uiText('回合')}：
                  {agent.lateTerminalFact.turnId} · {agent.lateTerminalFact.summary ?? uiText('無摘要')}
                </p>
              )}
            </div>
          ))}
        </div>
      )}
      {failed && !selected && (
        <p role="alert">{uiText('無法讀取或更新隊友隔離狀態。')}</p>
      )}
    </section>
  )
}
