import { useEffect, useId, useRef, useState } from 'react'
import { uiText, useLanguage } from './ui-language.mjs'

// Live teammates is a human-only opt-in for this ordinary workspace session.
// It is deliberately separate from the legacy read-only TeamPanel batch flow.
export function TeamModeControl({ bridge, sessionId, view }) {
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

  useEffect(() => {
    let active = true
    setLoading(true)
    setReadFailed(false)
    setToggleFailed(false)
    const load = () => {
      if (!sessionId || !bridge?.request)
        return Promise.resolve().then(() => {
          if (!active) return
          setStatus({ enabled: false, eligible: false, busy: false, reasonCode: 'invalid-session' })
          setLoading(false)
        })
      return bridge.request('teammates/mode/read', { sessionId }).then(
        (result) => {
          if (!active) return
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
          if (!active) return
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
  }, [bridge, sessionId, view?.birth, reload])

  const eligible = status?.eligible === true
  const enabled = status?.enabled === true
  const busy =
    eligible &&
    (status?.busy === true ||
      Boolean(view?.live) ||
      Boolean(view?.unconfirmed) ||
      (Array.isArray(view?.pending) && view.pending.length > 0))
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
    if (reason === 'not-found') hint = uiText('送出第一則訊息後即可選擇即時隊友。')
    else if (reason === 'invalid-session') hint = uiText('請先開啟工作區會話。')
    else if (reason === 'mode-invalid') hint = uiText('無法讀取即時隊友設定，請稍後再試。')
    else hint = uiText('只有你工作區中的一般會話可以使用即時隊友。')
  } else hint = uiText('只有你能切換；主代理無法自行開啟。')

  async function toggle() {
    if (!status || loading || saving || lock.current || !eligible || busy) return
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

  const unavailable = !status || loading || saving || !eligible || busy
  return (
    <section className="neo-team-mode" aria-labelledby={headingId}>
      <div className="neo-team-mode-head">
        <div>
          <h3 id={headingId}>{uiText('即時隊友')}</h3>
          <p className="neo-team-mode-desc" id={descriptionId}>
            {uiText('預設關閉。讓主代理在對話中啟動、傳訊及等待子代理，共用這個工作區；與唯讀的「手動分工」批次不同。')}
          </p>
        </div>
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
          <span className="neo-team-mode-track" aria-hidden="true">
            <span />
          </span>
          <span id={stateId}>{buttonLabel}</span>
        </button>
      </div>
      {(toggleFailed || readFailed) && (
        <p className="neo-team-mode-error" role="alert">
          {readFailed
            ? uiText('無法讀取即時隊友設定，請稍後再試。')
            : uiText('無法切換即時隊友模式，請再試一次。')}
        </p>
      )}
      <p className="neo-team-mode-hint" id={hintId} role="status" data-busy={busy ? 'true' : undefined}>
        {hint}
      </p>
    </section>
  )
}
