import type { SessionInputLifecycle, SessionQueueItem } from "@i-harness/sdk"
import type { WireEvent } from "./history-events.ts"

export function inputLifecycle(row: SessionQueueItem): SessionInputLifecycle | undefined {
  if (row.intent !== "user") return undefined
  if (row.lifecycle) return row.lifecycle
  // Without lifecycle metadata only the v1 semantics are known. Never
  // infer a target for steer from the turn currently on screen.
  if (row.state !== "queued") return undefined
  if (row.delivery === "queue") return { state: "next-turn" }
  if (row.delivery === "steer") return { state: "needs-confirmation" }
}

type InputSettlement = { state: 'needs-confirmation'; reason: 'preparation-unconfirmed'; admittedSeq: number } | { state: "claimed" | "cancelled" } | Extract<SessionInputLifecycle, { state: "rejected" }>
export type InputSettlements = ReadonlyMap<string, InputSettlement>
const EMPTY_SETTLEMENTS: InputSettlements = new Map()

/** Remember irreversible preparation starts and terminal facts for the selected session even if history pages are
 * replaced or a late queue snapshot omits them. Never retain any queue rows. */
export function observeInputSettlements(
  events: readonly WireEvent[], queue?: readonly SessionQueueItem[], previous = EMPTY_SETTLEMENTS,
): InputSettlements {
  let updated: Map<string, InputSettlement> | undefined
  function record(id: string, lifecycle: InputSettlement) {
    const prior = (updated ?? previous).get(id)
    if (!prior || prior.state === 'needs-confirmation' && (lifecycle.state !== 'needs-confirmation' || prior.admittedSeq < lifecycle.admittedSeq))
      (updated ??= new Map(previous)).set(id, lifecycle)
  }
  const legacy = new Map<string, number>()
  for (const row of queue ?? []) if (row.intent === 'user' && row.lifecycle?.state === 'needs-confirmation') legacy.set(row.id, row.order)
  for (const event of events) {
    if (event.seq === undefined) continue
    if (event.type === 'agent/input/admitted' && event.version === 1 && event.intent === 'user' && event.delivery === 'steer') legacy.set(event.inputId, event.seq)
    if (event.type === 'agent/input/preparation' && event.op === 'started' && legacy.get(event.inputId) === event.admissionSeq)
      record(event.inputId, {state:'needs-confirmation', reason:'preparation-unconfirmed', admittedSeq:event.admissionSeq})
    else if (event.type === "agent/input/promoted") record(event.inputId, { state: "claimed" })
    else if (event.type === "user/message" && !event.internal && event.input) record(event.input.inputId, { state: "claimed" })
    else if (event.type === "agent/input/cancelled") record(event.inputId, { state: "cancelled" })
  }
  for (const row of queue ?? []) {
    if (row.intent !== "user") continue
    const lifecycle = row.lifecycle
    if (lifecycle?.state === "claimed" || lifecycle?.state === "cancelled") record(row.id, { state: lifecycle.state })
    else if (lifecycle?.state === "rejected") record(row.id, lifecycle)
    else if (lifecycle?.state === 'needs-confirmation' && lifecycle.reason === 'preparation-unconfirmed') record(row.id, {...lifecycle, reason:lifecycle.reason, admittedSeq:row.order})
  }
  return updated ?? previous
}

/** Terminal receipts suppress older observations, never fill the inbox. */
export function reconcileInputQueue(queue: SessionQueueItem[] | undefined, settlements: InputSettlements): SessionQueueItem[] | undefined {
  if (!queue?.length || !settlements.size) return queue
  const seenTerminal = new Set<string>()
  return queue.flatMap(row => {
    const lifecycle = settlements.get(row.id)
    if (!lifecycle || row.intent !== "user") return [row]
    if (lifecycle.state === 'needs-confirmation') {
      if (row.order !== lifecycle.admittedSeq || inputLifecycle(row)?.state !== 'needs-confirmation') return [row]
      return [{ ...row, lifecycle: { state:'needs-confirmation', reason:'preparation-unconfirmed' } }]
    }
    if (row.state !== "running") {
      if (seenTerminal.has(row.id)) return []
      seenTerminal.add(row.id)
    }
    return [row.lifecycle === lifecycle ? row : { ...row, lifecycle }]
  })
}

export function resumableInputIds(queue: readonly SessionQueueItem[] | undefined): string[] {
  return (queue ?? []).filter(row => {
    const state = inputLifecycle(row)?.state
    return row.state === "queued" && (state === "next-turn" || state === "fallback-next-turn")
  }).map(row => row.id)
}

/** The composer's queued-message list is a human affordance: it counts what
 * the user has asked to send next and offers a cancel button per row. Runtime
 * receipts — exec results, child reports, schedule notices — are admitted with
 * `intent: "system"` so the model can read them, but they are neither the
 * user's message nor theirs to cancel. Keep them out of that list; the durable
 * inbox still delivers them. */
/** A queued row means "waiting behind the turn that is running". With nothing
 * running there is no queue to wait behind: the row is the turn that is
 * starting, and the composer has already cleared, so listing it told the user
 * their own first prompt had gone into a queue. */
export function pendingUserQueue(queue: readonly SessionQueueItem[] | undefined, running: boolean): SessionQueueItem[] {
  if (!running) return []
  // Allowlist, not a denylist: a row belongs in the human queue only when it
  // says it is the user's. An absent or unrecognised intent is an anomaly in
  // the projection, and showing it would put runtime traffic back in front of
  // the user under a cancel button.
  return (queue ?? []).filter((row) => {
    if (row.state !== "queued" || row.intent !== "user") return false
    const state = inputLifecycle(row)?.state
    return state === "next-step" || state === "next-turn" || state === "fallback-next-turn"
  })
}
