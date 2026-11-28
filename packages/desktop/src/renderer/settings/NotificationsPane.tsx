import { useEffect, useRef, useState } from "react"
import { Bell, CheckCheck, RefreshCw, Trash2 } from "lucide-react"
import type { NotificationHistoryRequest, NotificationHistoryView } from "../../main/notification-history.ts"
import type { NotificationOpenTarget } from "../../shared/bridge.ts"
import { notificationLabels, useNotificationText } from "./notification-text.ts"
import "./notifications.css"

export function NotificationsPane({ request, onOpenTarget, subscribe }: {
  request(input: NotificationHistoryRequest): Promise<NotificationHistoryView>
  onOpenTarget?(target: NotificationOpenTarget, signal: AbortSignal): Promise<void>
  subscribe?(listener: () => void): () => void
}) {
  const t = useNotificationText()
  const [view, setView] = useState<NotificationHistoryView>()
  const [loadError, setLoadError] = useState<string>()
  const [actionError, setActionError] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [confirmClear, setConfirmClear] = useState(false)
  const locked = useRef(false)
  const mounted = useRef(false)
  const navigation = useRef<AbortController | undefined>(undefined)
  const generation = useRef(0)
  async function load() {
    const own = ++generation.current
    try {
      const next = await request({ kind: "desktop/notifications/list" })
      if (mounted.current && own === generation.current) { setView(next); setLoadError(undefined) }
    } catch (reason) { if (mounted.current && own === generation.current) setLoadError(reason instanceof Error ? reason.message : String(reason)) }
  }
  useEffect(() => {
    mounted.current = true
    const scope = new AbortController()
    navigation.current = scope
    void load()
    const unsubscribe = subscribe?.(() => { void load() })
    return () => {
      scope.abort()
      mounted.current = false
      generation.current++
      unsubscribe?.()
    }
  }, [request, subscribe])
  async function act(input: NotificationHistoryRequest) {
    if (locked.current) return
    locked.current = true; setBusy(true); setActionError(undefined)
    const own = ++generation.current
    try {
      const next = await request(input)
      if (!mounted.current) return
      if (own === generation.current) { setView(next); setLoadError(undefined) }
      if (input.kind === "desktop/notifications/clear") setConfirmClear(false)
    } catch (reason) { if (mounted.current) setActionError(reason instanceof Error ? reason.message : String(reason)) }
    finally { locked.current = false; if (mounted.current) setBusy(false) }
  }
  function openTarget({ id, workspaceId, sessionId }: NotificationOpenTarget) {
    const signal = navigation.current?.signal
    if (!signal || signal.aborted) return
    setActionError(undefined)
    void onOpenTarget?.({ id, workspaceId, sessionId }, signal).catch(reason => {
      if (!signal.aborted) setActionError(reason instanceof Error ? reason.message : String(reason))
    })
  }
  const error = actionError ?? loadError
  return <section className="notifications-pane" aria-label={t("通知記錄")}>
    <header className="notifications-heading"><div><h2><Bell size={18} />{t("通知記錄")}</h2><p className="muted">{view ? `${view.unread} ${t("未讀")}` : t("正在讀取…")}</p></div>
      <div className="provider-actions"><button type="button" className="icon-button" aria-label={t("重新整理通知")} disabled={busy} onClick={() => { void load() }}><RefreshCw size={16} /></button>
      <button type="button" className="secondary-button" disabled={busy || !view?.unread} onClick={() => { void act({ kind: "desktop/notifications/read" }) }}><CheckCheck size={15} />{t("全部標為已讀")}</button>
      <button type="button" className="icon-button" aria-label={t("清除通知記錄")} disabled={busy} onClick={() => setConfirmClear(true)}><Trash2 size={16} /></button></div>
    </header>
    {error ? <p role="alert" className="notice">{error}</p> : null}
    {confirmClear ? <div className="notifications-confirm" role="alertdialog" aria-label={t("清除所有通知記錄？")}><p>{t("清除所有通知記錄？")}</p><div className="provider-actions"><button type="button" className="secondary-button" disabled={busy} onClick={() => setConfirmClear(false)}>{t("取消")}</button><button type="button" className="danger-button" disabled={busy} onClick={() => { void act({ kind: "desktop/notifications/clear", confirmed: true }) }}>{t("確認清除")}</button></div></div> : null}
    {view?.items.length === 0 ? <div className="notifications-empty ih-empty-state"><Bell size={22} aria-hidden="true" /><strong>{t("尚無通知記錄")}</strong></div> : null}
    <ul className="notifications-list">{view?.items.map(row => <li key={row.id} className={row.read ? "notification-read" : "notification-unread"}>
      <div className="notification-copy"><span className="notification-kind">{t(notificationLabels[row.kind])}</span><p>{row.summary}</p><time dateTime={row.createdAt}>{new Date(row.createdAt).toLocaleString()}</time></div>
      <div className="notification-actions"><button type="button" className="secondary-button" disabled={busy || !onOpenTarget} onClick={() => openTarget(row)}>{t("開啟會話")}</button>
        {!row.read ? <button type="button" className="link-button" disabled={busy} onClick={() => { void act({ kind: "desktop/notifications/read", id: row.id }) }}>{t("標為已讀")}</button> : null}</div>
    </li>)}</ul>
  </section>
}
