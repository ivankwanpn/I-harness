import React, { useEffect, useId, useState } from 'react'
import { ShieldAlert } from 'lucide-react'

const CHOICES = [
  { decision: 'allow', label: '允許此次會話', primary: true },
  { decision: 'allow-always', label: '一律允許此應用' },
  { decision: 'deny', label: '拒絕' },
  { decision: 'deny-always', label: '一律拒絕此應用' },
  { decision: 'dismissed', label: '取消' },
]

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
  const paths = Array.isArray(item.executablePaths) ? item.executablePaths : []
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
            <small>需要你的核準 · 電腦使用（唯讀觀察與截圖）</small>
            <h3 id={titleId}>允許模型讀取「{item.name}」嗎？</h3>
          </div>
        </header>
        <div className="neo-permission-body">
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
          {error && <p role="alert">{error}</p>}
        </div>
        <footer>
          <div>
            {CHOICES.map((choice) => (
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
