import type { Message } from "../design/i18n.ts"

export type SubagentStatus =
  | "queued" | "running" | "waiting" | "completed" | "failed" | "cancelled" | "unavailable"

export const SUBAGENT_STATUS_LABELS: Record<SubagentStatus, Message> = {
  queued: "等候中", running: "執行中", waiting: "等待中", completed: "已完成", failed: "已失敗", cancelled: "已取消", unavailable: "不可用",
}

/** A child that is not live and holds no retained result fact is reported by
 * the gateway as `unavailable`, because a current-format child's result fact —
 * not its transcript — is the authority on its outcome, and reading the whole
 * transcript just to infer a status is a cost the catalog refuses to pay.
 *
 * `live` cannot be trusted as a liveness axis either: a child that is still
 * working under another owner already reads as not live here, so claiming an
 * ending would be a lie. Report what is actually known — that the outcome is
 * unconfirmed — and keep the result-body state on its own axis.
 * whether the run is still live, and whether a result body survived. dsh keeps
 * liveness and outcome on separate axes (`activity` / stop reason) and codex
 * models a finished agent as `Completed(Option<String>)`, so a finished child
 * with no recorded body is still finished. Report both axes instead of
 * collapsing a completed run into "unavailable". */
export function subagentStatusLabel({ status, live, hasResult }: { status: SubagentStatus; live: boolean; hasResult: boolean }): Message {
  if (status !== "unavailable" || live) return SUBAGENT_STATUS_LABELS[status]
  return hasResult ? "狀態未確認，結果不可讀" : "狀態未確認"
}
