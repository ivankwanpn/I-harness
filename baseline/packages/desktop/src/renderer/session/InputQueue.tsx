import { useEffect, useMemo, useReducer, useRef, useState } from "react"
import type { InputLifecycleReason, SessionQueueItem } from "@i-harness/sdk"
import { useText, type Message } from "../design/i18n.ts"
import { inputLifecycle } from "./queue-view.ts"

export function PendingInputStatus({ row }: { row: SessionQueueItem }) {
  const t = useText()
  const lifecycle = inputLifecycle(row)
  switch (lifecycle?.state) {
    case "next-step": {
      const { sessionId, turnStartSeq } = lifecycle.target
      const fallback = lifecycle.fallback === "next-turn" ? t("原回合若先結束，將另開回合。")
        : lifecycle.fallback === "reject" ? t("原回合若先結束，這段話不會送出。") : undefined
      return <span className="input-queue-status" title={fallback}>
        <span>{t("待送：等候目標回合的下一步")}</span>{" · "}{t("回合 {sessionId} #{seq}", { sessionId, seq: turnStartSeq })}
      </span>
    }
    case "next-turn": return <span>{t("待送：將在新回合送出")}</span>
    case "fallback-next-turn": return <span>{t("原回合已結束，依入列約定改在新回合送出")}</span>
    default: return null
  }
}

type ConfirmationActions = {
  running: boolean
  onStartNewTurn?(inputId: string): Promise<void>
  onResendNewInput?(inputId: string): Promise<void>
  onCancel?(inputId: string): void
}

export function InputConfirmations({ queue, ...actions }: ConfirmationActions & { queue?: readonly SessionQueueItem[] }) {
  const t = useText()
  const rows = queue?.filter(row => row.intent === "user" && inputLifecycle(row)?.state === "needs-confirmation")
  if (!rows?.length) return null
  return <ul className="task-list input-confirmations" aria-label={t("待確認的訊息")}>
    {rows.map(row => <InputConfirmation key={row.id} row={row} {...actions} />)}
  </ul>
}

function InputConfirmation({ row, running, onStartNewTurn, onResendNewInput, onCancel }: ConfirmationActions & { row: SessionQueueItem }) {
  const t = useText()
  const inFlight = useRef(false)
  const [starting, setStarting] = useState(false)
  const [error, setError] = useState<string>()
  const lifecycle = inputLifecycle(row)
  const spent = lifecycle?.state === 'needs-confirmation' && lifecycle.reason === 'preparation-unconfirmed'
  const act = spent ? onResendNewInput : onStartNewTurn
  const blocked = running && !spent ? t("目前仍有回合在執行，結束後才能另開回合。") : undefined
  async function start() {
    if ((!spent && running) || inFlight.current || !act) return
    inFlight.current = true
    setStarting(true)
    setError(undefined)
    try { await act(row.id) }
    catch (reason) { setError(reason instanceof Error ? reason.message : t("目前無法另開回合。")) }
    finally { inFlight.current = false; setStarting(false) }
  }
  return <li className="task-row input-confirmation">
    <span>{t(spent ? "待確認：準備已開始，但這段話尚未納入回合。" : "待確認：舊版未記錄目標回合，這段話尚未送出。")}</span>
    <div className="input-original">{row.text}</div>
    <div className="input-actions">
      <button type="button" className="link-button" disabled={(!spent && running) || starting || !act} onClick={() => { void start() }}>{t(spent ? "以新 ID 重送" : "另開回合")}</button>
      {onCancel ? <button type="button" className="link-button" disabled={starting && !spent} onClick={() => onCancel(row.id)}>{t("取消")}</button> : null}
    </div>
    {blocked ? <span className="muted">{blocked}</span> : null}
    {error ? <span className="error-text" role="alert">{error}</span> : null}
  </li>
}

const rejectionLabels: Record<Exclude<InputLifecycleReason, 'preparation-unconfirmed'>, Message> = {
  "target-ended": "未送出：目標回合已結束，且未允許另開回合",
  "target-missing": "未送出：找不到目標回合",
  "new-turn-not-allowed": "未送出：未允許另開回合",
  "no-target-recorded": "未送出：未記錄目標回合",
}

function unsentInputs(queue: readonly SessionQueueItem[] | undefined): SessionQueueItem[] {
  return (queue ?? []).filter(row => {
    const state = inputLifecycle(row)?.state
    return state === "cancelled" || state === "rejected"
  })
}

const outcomesCleared = "ih:unsent-outcomes-cleared"
const outcomeKey = (scope: string, row: SessionQueueItem) => scope + JSON.stringify([row.id, row.order])

export function UnsentInputHistory({ workspaceId, sessionId, queue, collapsible }: {
  workspaceId?: string
  sessionId?: string
  queue?: readonly SessionQueueItem[]
  collapsible?: boolean
}) {
  const t = useText()
  const scope = workspaceId && sessionId ? "ih:cleared-unsent:" + JSON.stringify([workspaceId, sessionId]) + ":" : undefined
  const [revision, refresh] = useReducer((n: number) => n + 1, 0)
  const [failedScope, setFailedScope] = useState<string>()

  useEffect(() => {
    if (!scope) return
    const localChange = (event: Event) => { if ((event as CustomEvent<string>).detail === scope) refresh() }
    const otherWindow = (event: StorageEvent) => { if (event.key === null || event.key.startsWith(scope)) refresh() }
    window.addEventListener(outcomesCleared, localChange)
    window.addEventListener("storage", otherWindow)
    refresh()
    return () => {
      window.removeEventListener(outcomesCleared, localChange)
      window.removeEventListener("storage", otherWindow)
    }
  }, [scope])

  const visible = useMemo(() => {
    const rows = unsentInputs(queue)
    if (!scope) return rows
    try { return rows.filter(row => localStorage.getItem(outcomeKey(scope, row)) !== "1") }
    catch { return rows }
  }, [queue, scope, revision])

  function clearVisible() {
    if (!scope) return
    try {
      // Independent markers let two windows clear different receipts without losing either choice.
      for (const row of visible) localStorage.setItem(outcomeKey(scope, row), "1")
      setFailedScope(undefined)
    } catch { setFailedScope(scope) }
    window.dispatchEvent(new CustomEvent(outcomesCleared, { detail: scope }))
  }

  if (!visible.length) return null
  const content = <>
    {scope && <button type="button" className="link-button" onClick={clearVisible}>{t("清除這些紀錄")}</button>}
    {scope && failedScope === scope && <p role="alert" className="error-text">{t("無法儲存清除狀態，請再試一次。")}</p>}
    <InputOutcomeRows rows={visible} />
  </>
  return collapsible ? <details className="input-outcome-disclosure">
    <summary>{t("未送出的訊息（{count}）", { count: visible.length })}</summary>
    {content}
  </details> : content
}

function InputOutcomeRows({ rows }: { rows: readonly SessionQueueItem[] }) {
  const t = useText()
  return <ul className="task-list input-outcomes">
    {rows.map(row => {
      const lifecycle = inputLifecycle(row)
      if (lifecycle?.state === "cancelled") return <li className="task-row" key={row.id}>
        <span>{t("已取消，未送出")}</span><div className="input-original">{row.text}</div>
      </li>
      if (lifecycle?.state !== "rejected") return null
      return <li className="task-row" key={row.id}>
        <span>{t("未送出：輸入已被拒絕")}</span><div className="input-original">{row.text}</div>
        <details open><summary>{t("查看原因")}</summary><span>{t(rejectionLabels[lifecycle.reason] ?? "未送出：輸入已被拒絕")}</span></details>
      </li>
    })}
  </ul>
}
