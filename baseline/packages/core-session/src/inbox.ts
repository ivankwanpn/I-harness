import { readInbox } from "./inbox-view.ts"
import { copyConversationData } from "./conversation/render.ts"
import type { InputProvenance } from "./events/conversation.ts"
import { append } from "./events/append.ts"
import type { Session } from "./events/types.ts"
import type { ImageInput } from "./images.ts"
import { validateInputContract } from "./events/input-contract.ts"

export type InputDelivery = "queue" | "steer"
export type InputIntent = "user" | "system"
/** Producer-owned presentation metadata. It never changes model text or authority. */
export interface InputDisplay {
  kind: "task" | "team-message" | "team-result" | "schedule"
  title: string
  body: string
}
export interface InputSynthetic { description: string; scope: "turn" | "session"; display?: InputDisplay }

/** Durable admission provenance for display; the provider still receives user role. */
export interface UserMessageInput {
  provenance?: InputProvenance
  inputId: string
  intent: InputIntent
  synthetic?: InputSynthetic
}

export interface AdmittedInput {
  /** Explicit new human-ingress opt-in. Absence is literal, including old logs. */
  preparationPolicy?: 'human-host'
  supplementalContext?: string
  provenance?: InputProvenance
  inputId: string
  text: string
  delivery: InputDelivery
  intent: InputIntent
  clientToken?: string
  synthetic?: InputSynthetic
  images?: ImageInput[]
}

export interface InputTurnTarget { sessionId: string; turnStartSeq: number }
export type InputRoute = { kind: 'next-turn' } | { kind: 'next-step'; target: InputTurnTarget }
export type InputFallback = 'next-turn' | 'reject'
export interface InputContract {
  requestedRoute: InputDelivery
  route: InputRoute
  fallback: InputFallback
  reason: string
}
export type ContractInput = Omit<AdmittedInput, 'delivery'> & InputContract
export type InputPendingState = 'next-turn' | 'next-step' | 'fallback-next-turn' | 'needs-confirmation'
export interface PendingInput extends AdmittedInput { admittedSeq: number; contract?: InputContract; state?: InputPendingState; reason?: 'preparation-unconfirmed' }
export const isLegacyHumanSteer = (input: Pick<PendingInput, 'intent' | 'delivery' | 'contract'>) =>
  input.intent === 'user' && input.delivery === 'steer' && !input.contract
export const isNextTurnInput = (input: Pick<PendingInput, 'state'>) => input.state === 'next-turn' || input.state === 'fallback-next-turn'
export const canClaimInputAtStep = (input: Pick<PendingInput, 'state' | 'contract' | 'intent' | 'delivery'>, turn?: InputTurnTarget) => {
  // Internal notification delivery keeps its existing generation fence.
  if (input.intent === 'system' && !input.contract) return input.delivery === 'steer'
  const route = input.contract?.route
  return input.state === 'next-step' && route?.kind === 'next-step' && !!turn
    && route.target.sessionId === turn.sessionId && route.target.turnStartSeq === turn.turnStartSeq
}

/** Source marker on promoted system-intent user/messages. */
export const SYSTEM_INPUT_PLUGIN = "i-harness/system-input"

// R-A1 durable input mailbox: a replay-once projection over
// `agent/input/admitted|promoted|cancelled` (dsh Inbox / opencode
// admit→promote→cancel ladder, re-implemented). All mutation goes through
// session-log appends, so persistence is the log's own (coordinator mirror
// onAppend hook) and a cold resume rebuilds pending from the log alone.
export class Inbox {
  private readonly fromSeq: number

  constructor(private readonly session: Session, fromSeq = 0) {
    this.fromSeq = fromSeq
  }

  /**
   * Durably enqueue an input. Throws on a duplicate currently-pending id or a
   * malformed admission (fail-closed — a bad input can never sit silently in
   * the queue). Returns the admitted event's seq.
   */
  admit(input: AdmittedInput | ContractInput): number {
    const contract = 'requestedRoute' in input
    if (contract) validateInputContract({ type: "agent/input/admitted", version: 2, ...input }, this.session.formatVersion)
    else validateAdmitted(input)
    if (this.isPending(input.inputId)) {
      throw new Error(`agent/input admitted: input already pending (duplicate id: ${input.inputId})`)
    }
    if (contract) {
      append(this.session, {
        type: "agent/input/admitted",
        version: 2,
        inputId: input.inputId,
        text: input.text,
        requestedRoute: input.requestedRoute,
        route: input.route,
        fallback: input.fallback,
        reason: input.reason,
        intent: input.intent,
        ...(input.preparationPolicy ? { preparationPolicy: input.preparationPolicy } : {}),
        ...(input.supplementalContext !== undefined ? { supplementalContext: input.supplementalContext } : {}),
        ...(input.provenance ? { provenance: input.provenance } : {}),
        ...(input.synthetic !== undefined ? { synthetic: input.synthetic } : {}),
        ...(input.images?.length ? { images: input.images } : {}),
        ...(input.clientToken !== undefined ? { clientToken: input.clientToken } : {}),
      })
      return this.session.events.at(-1)!.seq!
    }
    append(this.session, {
      type: "agent/input/admitted",
      version: 1,
      inputId: input.inputId,
      text: input.text,
      ...(input.preparationPolicy ? { preparationPolicy: input.preparationPolicy } : {}),
      ...(input.supplementalContext !== undefined ? { supplementalContext: input.supplementalContext } : {}),
      ...(input.provenance ? { provenance: input.provenance } : {}),
      delivery: input.delivery,
      intent: input.intent,
      ...(input.synthetic !== undefined ? { synthetic: input.synthetic } : {}),
      ...(input.images?.length ? { images: input.images } : {}),
      ...(input.clientToken !== undefined ? { clientToken: input.clientToken } : {}),
    })
    return this.session.events.at(-1)!.seq!
  }

  /** Mark an admitted input consumed (append-only marker; the turn's user/
   *  message follows in the log). Returns false when not pending. */
  promote(inputId: string): boolean {
    const p = this.pending().find(input => input.inputId === inputId)
    if (!p || p.reason === 'preparation-unconfirmed') return false
    append(this.session, { type: "agent/input/promoted", version: 1, inputId })
    return true
  }

  /** Retract a never-promoted input. Returns false when not pending. */
  cancel(inputId: string, reason?: string): boolean {
    if (!this.isPending(inputId)) return false
    append(this.session, {
      type: "agent/input/cancelled", version: 1, inputId,
      ...(reason !== undefined ? { reason } : {}),
    })
    return true
  }

  /** Pending inputs in admission order (all deliveries, both intents). */
  pending(): PendingInput[] {
    return copyConversationData(readInbox(this.session, this.fromSeq).pending())
  }

  isPending(inputId: string): boolean {
    return this.pending().some((p) => p.inputId === inputId)
  }

  /**
   * Agent-loop step-boundary seam (provider boundary): promote every pending
   * STEER in admission order, appending its model-visible user/message. Called
   * at the start of each step so mid-turn steering reaches the model before
   * the next provider call.
   */
  claimAtStepBoundary(): void {
    for (const p of this.pending().filter((i) => i.delivery === "steer" && i.reason !== "preparation-unconfirmed")) {
      append(this.session, { type: "agent/input/promoted", version: 1, inputId: p.inputId })
      append(this.session, {
        type: "user/message",
        text: p.text,
        ...(p.provenance ? { provenance: p.provenance } : {}),
        input: { inputId: p.inputId, intent: p.intent, ...(p.provenance ? { provenance: p.provenance } : {}), ...(p.synthetic !== undefined ? { synthetic: p.synthetic } : {}) },
        ...(p.images?.length ? { imageInputId: p.inputId } : {}),
        ...(p.intent === "system"
          ? { source: { kind: "plugin" as const, plugin: SYSTEM_INPUT_PLUGIN } }
          : {}),
      })
    }
  }
}

export function validateAdmitted(input: AdmittedInput): void {
  if (typeof input.inputId !== "string" || input.inputId.length === 0) throw new Error("agent/input admitted: inputId must be a non-empty string")
  if (input.clientToken !== undefined && (typeof input.clientToken !== "string" || input.clientToken.length < 8 || input.clientToken.length > 128)) throw new Error("agent/input admitted: invalid clientToken")
  if (typeof input.text !== "string" || input.text.length === 0) throw new Error("agent/input admitted: text must be a non-empty string")
  if (input.delivery !== "queue" && input.delivery !== "steer") throw new Error(`agent/input admitted: invalid delivery '${String(input.delivery)}'`)
  if (input.intent !== "user" && input.intent !== "system") throw new Error(`agent/input admitted: invalid intent '${String(input.intent)}'`)
  if (input.synthetic !== undefined) {
    if (typeof input.synthetic.description !== "string" || input.synthetic.description.length === 0) {
      throw new Error("agent/input admitted: synthetic.description must be a non-empty string")
    }
    if (input.synthetic.scope !== "turn" && input.synthetic.scope !== "session") {
      throw new Error(`agent/input admitted: invalid synthetic.scope '${String(input.synthetic.scope)}'`)
    }
    const display = input.synthetic.display
    if (display !== undefined && (
      typeof display !== "object" || display === null || Array.isArray(display) ||
      !["task", "team-message", "team-result", "schedule"].includes(display.kind) ||
      typeof display.title !== "string" || display.title.length === 0 || typeof display.body !== "string" ||
      Object.keys(display).some((key) => key !== "kind" && key !== "title" && key !== "body")
    )) throw new Error("agent/input admitted: invalid synthetic.display")
  }
}
