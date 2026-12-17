import React, { useEffect, useId, useState } from 'react'
import { ShieldAlert } from 'lucide-react'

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
  const [error, setError] = useState('')
  const titleId = useId()
  useEffect(() => {
    let active = true
    const off = bridge.onEvent((notice) => {
      if (!active || notice?.type !== 'computer-use/pending') return
      if (notice.item && typeof notice.item.requestId === 'string') {
        const item = notice.item
        setError('')
        setItems((previous) =>
          previous.some((row) => row.requestId === item.requestId)
            ? previous.map((row) => (row.requestId === item.requestId ? item : row))
            : [...previous, item],
        )
      } else if (typeof notice.requestId === 'string') {
        setItems((previous) => previous.filter((row) => row.requestId !== notice.requestId))
      }
    })
    // Replay prompts that arrived while another workspace view was active.
    void bridge.request('computer-use/pending').then(
      (result) => {
        if (!active) return
        setItems(
          Array.isArray(result?.items)
            ? result.items.filter((row) => row && typeof row.requestId === 'string')
            : [],
        )
      },
      () => {},
    )
    return () => {
      active = false
      off()
    }
  }, [bridge])
  const item = items[0]
  if (!item) {
    return error ? (
      <div className="neo-computer-consent-error" role="alert">
        <span>{error}</span>
        <button type="button" onClick={() => setError('')}>
          關閉
        </button>
      </div>
    ) : null
  }
  async function answer(decision) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await bridge.request('computer-use/answer', {
        requestId: item.requestId,
        sessionId: item.sessionId,
        decision,
      })
      setItems((previous) => previous.filter((row) => row.requestId !== item.requestId))
    } catch (cause) {
      setError(cause?.message || '無法送出這個決定，請再試一次。')
      try {
        const current = await bridge.request('computer-use/pending')
        if (Array.isArray(current?.items)) setItems(current.items)
      } catch {
        // The host may be offline; the original error stays visible.
      }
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
        ? `允許模型讀取並控制「${item.name}」嗎？`
        : `允許模型讀取「${item.name}」嗎？`
  return (
    <div className="neo-computer-consent-backdrop">
      <section
        className="neo-computer-consent neo-approval-request"
        role="dialog"
        aria-modal="true"
        aria-label="電腦使用權限核準"
        aria-describedby={titleId}
      >
        <header className="neo-permission-heading">
          <span className="neo-permission-icon">
            <ShieldAlert size={18} aria-hidden="true" />
          </span>
          <div>
            <small>{small}</small>
            <h3 id={titleId}>{heading}</h3>
          </div>
        </header>
        <div className="neo-permission-body">
          {kind === 'system' ? (
            <>
              <p>
                模型將可在這段會話中控制滑鼠和鍵盤：移動、點擊、雙擊、拖曳、捲動、輸入文字與按下按鍵，也可以透過 UI
                Automation 控制項操作前景應用程式。
                <strong>這些操作可以改動前景應用程式，或把資料送出；已不再只是唯讀觀察。</strong>
              </p>
              <p>
                允許只對目前這段會話有效，不會保存；
                <strong>之後每次控制仍會逐次請你確認</strong>
                ，執行前也會等待桌面輸入安靜下來（quiet wait）。
              </p>
              <small>
                「允許此次會話」不會寫入授權檔，且系統輸入不提供可永久記住的選項。切換會話或關閉工作區後即失效。
              </small>
            </>
          ) : kind === 'control' ? (
            <>
              <p>
                模型將可讀取此應用的視窗清單、視窗標題與無障礙文字，也可以擷取此應用的視窗畫面，並將
                <strong>螢幕截圖傳送給模型</strong>（截圖可能包含敏感畫面內容）。
                <strong>
                  模型也可以控制滑鼠、鍵盤與 UI Automation
                  控制項：點擊、拖曳、捲動、輸入文字或按下按鍵，可能改動此應用或其他前景應用程式，或把資料送出；這已不再只是唯讀觀察。
                </strong>
              </p>
              <p>控制滑鼠和鍵盤需要另一個「系統輸入」的會話授權；每次控制仍會逐次請你確認。</p>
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
                「允許此次會話」只在目前這段對話有效；「一律允許」會把這個應用的讀取與控制決定存到此工作區的電腦使用控制授權檔（與唯讀觀察分開保存），之後同一個應用不再詢問。一律拒絕同樣會保存，且優先於允許。系統輸入（滑鼠和鍵盤）仍會另外詢問，不會因這裡的選擇而略過。
              </small>
            </>
          ) : (
            <>
              <p>
                模型將可讀取此應用的視窗清單、視窗標題與無障礙文字（例如按鈕與欄位名稱），也可以擷取此應用的視窗畫面，
                並將<strong>螢幕截圖傳送給模型</strong>。截圖可能包含敏感畫面內容，請只允許你信任的應用。
                <strong>這是唯讀觀察：仍不能點擊、輸入、啟動或切換應用。</strong>
              </p>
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
                「允許此次會話」只在目前這段對話有效；「一律允許」會把這個應用的決定存到此工作區的電腦使用授權檔，之後同一個應用不再詢問。一律拒絕同樣會保存，且優先於允許。
              </small>
            </>
          )}
          {error && <p role="alert">{error}</p>}
        </div>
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
    </div>
  )
}
