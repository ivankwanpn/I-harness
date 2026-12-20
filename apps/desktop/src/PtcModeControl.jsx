import React, { useEffect, useId, useRef, useState } from 'react'
import { uiText, useLanguage } from './ui-language.mjs'

// This switch changes how the model invokes the current chat's tools.
// Tool availability is calculated by the host for each model step.
export function PtcModeControl({ bridge, sessionId, view }) {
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

  useEffect(() => {
    let active = true
    let latest = 0
    setLoading(true)
    setReadFailed(false)
    setToggleFailed(false)
    const load = () => {
      const request = ++latest
      if (!sessionId || !bridge?.request)
        return Promise.resolve().then(() => {
          if (!active || request !== latest) return
          setStatus({ enabled: false, eligible: false, busy: false, reasonCode: 'invalid-session' })
          setLoading(false)
        })
      return bridge.request('ptc/mode/read', { sessionId }).then(
        (result) => {
          if (!active || request !== latest) return
          setStatus({
            enabled: result?.enabled === true,
            eligible: result?.eligible === true,
            busy: result?.busy === true,
            inheritsTools: result?.inheritsTools === true,
            readOnly: result?.readOnly !== false,
            guardedWriteTools: result?.guardedWriteTools === true,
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
        event?.type === 'ptc/mode/changed' &&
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
  const inherits = status?.inheritsTools === true
  const guardedWrites = status?.readOnly === false && status?.guardedWriteTools === true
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
    if (reason === 'not-found') hint = uiText('送出第一則訊息後即可選擇程式化工具。')
    else if (reason === 'invalid-session') hint = uiText('請先開啟工作區會話。')
    else if (reason === 'mode-invalid') hint = uiText('無法讀取程式化工具設定，請稍後再試。')
    else hint = uiText('只有你工作區中的一般會話可以使用程式化工具。')
  } else hint = uiText('只有你能切換；主代理無法自行開啟。')

  async function toggle() {
    if (!status || loading || saving || lock.current || !eligible || busy) return
    const here = sessionId
    lock.current = true
    setSaving(true)
    setToggleFailed(false)
    try {
      const result = await bridge.request('ptc/mode', { sessionId: here, enabled: !enabled })
      if (currentSession.current !== here) return
      setStatus((previous) =>
        previous ? { ...previous, enabled: result?.enabled === true, busy: false } : previous,
      )
      setReload((value) => value + 1)
    } catch (error) {
      if (currentSession.current !== here) return
      if (error?.code !== 'PTC_MODE_BUSY') setToggleFailed(true)
      setReload((value) => value + 1)
    } finally {
      lock.current = false
      if (currentSession.current === here) setSaving(false)
    }
  }

  const unavailable = !status || loading || saving || !eligible || busy
  return (
    <section className="neo-ptc-mode" aria-labelledby={headingId}>
      <div className="neo-ptc-mode-head">
        <div>
          <h3 id={headingId}>PTC · {uiText('程式化工具')}</h3>
          <p className="neo-ptc-mode-desc" id={descriptionId}>
            {inherits
              ? uiText('讓模型用一段程式串連目前對話可用的工具。編輯檔案和執行指令沿用對話的權限。')
              : guardedWrites
              ? uiText('用一段程式串連搜尋、讀檔和編輯。每次寫入都會單獨核准。')
              : uiText('用一段程式串連搜尋、讀檔和整理結果。目前只開放讀取，不影響一般對話的編輯權限。')}
          </p>
          <details className="neo-mode-details">
            <summary>{inherits ? uiText('運作方式') : uiText('工具限制')}</summary>
            <p>
              {uiText(
                inherits
                ? '模型可以一併查找、修改和驗證檔案，只帶回需要的結果。每次工具呼叫都會檢查權限。關閉後，模型會直接呼叫工具。'
                : guardedWrites
                ? '預設關閉。允許主代理在受限沙箱中執行程式化呼叫；除唯讀工具外，操作者已啟用受控寫入工具，每個巢狀寫入呼叫都須個別核准；不能執行任意 shell 指令或存取網路。'
                : '預設關閉。允許主代理在受限沙箱中執行程式化呼叫；預設只提供唯讀工具，不能寫入、執行指令或存取網路。',
              )}
            </p>
          </details>
        </div>
        <button
          type="button"
          role="switch"
          className="neo-ptc-mode-toggle"
          aria-checked={enabled}
          aria-labelledby={`${headingId} ${stateId}`}
          aria-describedby={`${descriptionId} ${hintId}`}
          aria-busy={loading || saving || undefined}
          disabled={unavailable}
          onClick={() => void toggle()}
        >
          <span className="neo-ptc-mode-track" aria-hidden="true">
            <span />
          </span>
          <span id={stateId} className="neo-ptc-mode-state">{buttonLabel}</span>
        </button>
      </div>
      {(toggleFailed || readFailed) && (
        <p className="neo-ptc-mode-error" role="alert">
          {readFailed
            ? uiText('無法讀取程式化工具設定，請稍後再試。')
            : uiText('無法切換程式化工具模式，請再試一次。')}
        </p>
      )}
      <p className="neo-ptc-mode-hint" hidden={eligible && !busy && !saving} id={hintId} role="status" data-busy={busy ? 'true' : undefined}>
        {hint}
      </p>
    </section>
  )
}
