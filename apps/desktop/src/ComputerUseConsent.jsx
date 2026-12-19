import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { ShieldAlert } from 'lucide-react'
import { bridgeErrorCode } from './bridge-errors.mjs'
import { uiText } from './ui-language.mjs'

const APPLICATION_CHOICES = [
  { decision: 'allow', label: '允許此次會話', primary: true },
  { decision: 'allow-always', label: '一律允許此應用' },
  { decision: 'deny', label: '拒絕' },
  { decision: 'deny-always', label: '一律拒絕此應用' },
  { decision: 'dismissed', label: '取消' },
]
// System mouse/keyboard control is session-only: there is deliberately no
// always-allow option, and every individual control action is confirmed again.
const SYSTEM_CHOICES = [
  { decision: 'granted', label: '允許此次會話', primary: true },
  { decision: 'denied', label: '拒絕' },
  { decision: 'dismissed', label: '取消' },
]

function classify(item) {
  if (item?.kind === 'system-input') return 'system'
  if (item?.mode === 'control' || item?.control === true || item?.readOnly === false) return 'control'
  return 'read'
}

export function ComputerUseConsent({ bridge }) {
  const [items, setItems] = useState([])
  const [busy, setBusy] = useState(false)
  const [failure, setFailure] = useState(null)
  const titleId = useId()
  const dialog = useRef(null)
  const details = useRef(null)
  const replay = useRef(null)
  const item = items[0]
  const requestId = item?.requestId

  async function loadPending(afterAnswer = false) {
    // A slow replay must not drop a new prompt or resurrect a dismissed one.
    const changes = new Map()
    replay.current = changes
    try {
      const result = await bridge.request('computer-use/pending')
      if (replay.current !== changes || !Array.isArray(result?.items)) return
      const pending = new Map()
      for (const row of result.items) {
        if (typeof row?.requestId === 'string') pending.set(row.requestId, row)
      }
      for (const [id, row] of changes) {
        if (row) pending.set(id, row)
        else pending.delete(id)
      }
      setItems([...pending.values()])
    } catch (cause) {
      // Keep the original submission error if the follow-up check also fails.
      if (replay.current === changes && !afterAnswer) setFailure({ loading: true, cause })
    } finally {
      if (replay.current === changes) replay.current = null
    }
  }

  useEffect(() => {
    let active = true
    const off = bridge.onEvent((notice) => {
      if (!active || notice?.type !== 'computer-use/pending') return
      const row = notice.item
      const id = row ? row.requestId : notice.requestId
      if (typeof id !== 'string') return
      replay.current?.set(id, row)
      if (row) {
        setFailure((previous) => (previous?.requestId && previous.requestId !== id ? previous : null))
      }
      setItems((previous) => {
        if (!row) return previous.filter((entry) => entry.requestId !== id)
        return previous.some((entry) => entry.requestId === id)
          ? previous.map((entry) => (entry.requestId === id ? row : entry))
          : [...previous, row]
      })
    })
    void loadPending()
    return () => {
      active = false
      replay.current = null
      off()
    }
  }, [bridge])

  useLayoutEffect(() => {
    const node = dialog.current
    if (!node) return
    const previous = document.activeElement
    if (node.showModal) node.showModal()
    else node.setAttribute('open', '')
    // Start on the scrollable disclosure, never on an approval button.
    details.current.focus({ preventScroll: true })
    return () => {
      node.close?.()
      previous?.focus?.({ preventScroll: true })
    }
  }, [requestId])

  const error = failure?.loading
    ? '無法載入待核準的電腦使用要求。'
    : bridgeErrorCode(failure?.cause) === 'COMPUTER_USE_REQUEST_UNKNOWN'
      ? '這個電腦使用要求已不再等待核準。'
      : failure?.cause?.message || '無法送出這個決定，請再試一次。'
  if (!item) {
    return failure ? (
      <div className="neo-computer-consent-error" role="alert">
        <span>{error}</span>
        {failure.loading && (
          <button
            type="button"
            onClick={() => {
              setFailure(null)
              void loadPending()
            }}
          >
            重新載入
          </button>
        )}
        <button type="button" onClick={() => setFailure(null)}>
          關閉
        </button>
      </div>
    ) : null
  }
  async function answer(decision) {
    if (busy) return
    details.current.focus({ preventScroll: true })
    setBusy(true)
    setFailure(null)
    try {
      await bridge.request('computer-use/answer', {
        requestId: item.requestId,
        sessionId: item.sessionId,
        decision,
      })
      replay.current?.set(item.requestId, null)
      setItems((previous) => previous.filter((row) => row.requestId !== item.requestId))
    } catch (cause) {
      setFailure({ cause, requestId: item.requestId })
      await loadPending(true)
    } finally {
      setBusy(false)
    }
  }
  const kind = classify(item)
  const paths = Array.isArray(item.executablePaths) ? item.executablePaths : []
  const choices = kind === 'system' ? SYSTEM_CHOICES : APPLICATION_CHOICES
  const small =
    kind === 'system'
      ? '需要你的核準 · 電腦使用（系統輸入控制）'
      : kind === 'control'
        ? '需要你的核準 · 電腦使用（截圖與控制）'
        : '需要你的核準 · 電腦使用（唯讀觀察與截圖）'
  const heading =
    kind === 'system'
      ? '允許模型在這段會話中控制滑鼠和鍵盤嗎？'
      : kind === 'control'
        ? uiText('允許模型讀取並控制「{app}」嗎？', { app: item.name })
        : uiText('允許模型讀取「{app}」嗎？', { app: item.name })
  return (
    <dialog
      ref={dialog}
      className="neo-computer-consent-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="電腦使用權限核準"
      aria-describedby={titleId}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.key !== 'Escape') return
        event.preventDefault()
        if (!event.repeat && !event.nativeEvent.isComposing) void answer('dismissed')
      }}
      onCancel={(event) => {
        event.preventDefault()
        void answer('dismissed')
      }}
    >
      <section className="neo-computer-consent neo-approval-request" key={requestId}>
        <div className="neo-permission-body" ref={details} tabIndex={0}>
          <header className="neo-permission-heading">
            <span className="neo-permission-icon">
              <ShieldAlert size={18} aria-hidden="true" />
            </span>
            <div>
              <small>{small}</small>
              <h3 id={titleId}>{heading}</h3>
              <small>
                會話{' · '}<code>{item.sessionId}</code>
              </small>
            </div>
          </header>
          {kind === 'system' ? (
            <>
              <p>
                模型將可在這段會話中控制滑鼠和鍵盤：移動、點擊、雙擊、拖曳、捲動、輸入文字與按下按鍵，也可以透過 UI
                Automation 控制項操作前景應用程式。
              </p>
              <strong>這些操作可以改動前景應用程式，或把資料送出；已不再只是唯讀觀察。</strong>
              <p>允許只對目前這段會話有效，不會保存。</p>
              <strong>之後每次控制仍會逐次請你確認，執行前也會等待桌面輸入安靜下來（quiet wait）。</strong>
              <small>
                「允許此次會話」不會寫入授權檔，且系統輸入不提供可永久記住的選項。切換會話或關閉工作區後即失效。
              </small>
            </>
          ) : (
            <>
              <p>模型將可讀取此應用的視窗清單、視窗標題與無障礙文字（例如按鈕與欄位名稱）。</p>
              <strong>
                系統也可以擷取此應用的視窗畫面，並將螢幕截圖傳送給模型。截圖可能包含敏感畫面內容，請只允許你信任的應用。
              </strong>
              {kind === 'control' ? (
                <>
                  <strong>
                    模型也可以控制滑鼠、鍵盤與 UI Automation
                    控制項：點擊、拖曳、捲動、輸入文字或按下按鍵，可能改動此應用或其他前景應用程式，或把資料送出；這已不再只是唯讀觀察。
                  </strong>
                  <p>控制滑鼠和鍵盤需要另一個「系統輸入」的會話授權；每次控制仍會逐次請你確認。</p>
                </>
              ) : (
                <strong>這是唯讀觀察：仍不能點擊、輸入、啟動或切換應用。</strong>
              )}
              <dl className="neo-approval-source">
                <dt>應用程式</dt>
                <dd>{item.name}</dd>
                <dt>執行檔</dt>
                <dd>
                  {paths.length ? (
                    paths.map((value) => <code key={value}>{value}</code>)
                  ) : (
                    <span>未提供</span>
                  )}
                </dd>
              </dl>
              <small>
                {kind === 'control'
                  ? '「允許此次會話」只在目前這段對話有效；「一律允許」會把這個應用的讀取與控制決定存到此工作區的電腦使用控制授權檔（與唯讀觀察分開保存），之後同一個應用不再詢問。一律拒絕同樣會保存，且優先於允許。系統輸入（滑鼠和鍵盤）仍會另外詢問，不會因這裡的選擇而略過。'
                  : '「允許此次會話」只在目前這段對話有效；「一律允許」會把這個應用的決定存到此工作區的電腦使用授權檔，之後同一個應用不再詢問。一律拒絕同樣會保存，且優先於允許。'}
              </small>
            </>
          )}
        </div>
        {failure?.requestId === requestId && <p role="alert" tabIndex={0}>{error}</p>}
        <footer>
          <div>
            {choices.map((choice) => (
              <button
                key={choice.decision}
                type="button"
                disabled={busy}
                className={choice.primary ? 'neo-permission-allow' : undefined}
                onClick={() => void answer(choice.decision)}
              >
                {choice.label}
              </button>
            ))}
          </div>
        </footer>
      </section>
    </dialog>
  )
}
