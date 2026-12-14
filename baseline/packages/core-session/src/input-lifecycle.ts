import { validateBootstrapReadiness } from './conversation/bootstrap-validation.ts'
import { contractOf, pendingPayload, type InputAdmission } from './events/input-contract.ts'
import type { InputContract, InputDelivery, InputFallback, InputIntent, InputPendingState, InputTurnTarget, PendingInput } from './inbox.ts'
import type { DeepReadonly, SessionView } from './managed/types.ts'
import { managedViewSessionId } from './managed/view.ts'

export type InputLifecycleState = InputPendingState | 'claimed' | 'cancelled' | 'rejected'
export type InputLifecycleAction = 'start-new-turn' | 'resend-new-input' | 'cancel' | 'resume'
export interface InputLifecycleRow {
  inputId: string
  text: string
  intent: InputIntent
  delivery: InputDelivery
  admittedSeq: number
  contract?: DeepReadonly<InputContract>
  state: InputLifecycleState
  actions: readonly InputLifecycleAction[]
  reason?: 'preparation-unconfirmed'
  rejection?: 'target-ended' | 'target-unavailable'
  messageSeq?: number
}

export function currentInputTurn(session: SessionView, sessionId = managedViewSessionId(session) ?? session.header?.sessionId): InputTurnTarget | undefined {
  if (!sessionId) return undefined
  const boundary = session.events.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
  if (boundary?.type !== 'turn/start' || boundary.seq === undefined || boundary.seq < (session.header?.seedLength ?? 0)) return undefined
  return { sessionId, turnStartSeq: boundary.seq }
}

const actionsFor = (intent: InputIntent, state: InputLifecycleState, reason?: PendingInput['reason']): readonly InputLifecycleAction[] => {
  if (intent !== 'user') return []
  if (state === 'next-step') return ['cancel']
  if (state === 'next-turn' || state === 'fallback-next-turn') return ['cancel', 'resume']
  if (state === 'needs-confirmation') return reason === 'preparation-unconfirmed' ? ['cancel', 'resend-new-input'] : ['start-new-turn', 'cancel']
  return []
}

/** Admission-time reasons only: preparation-unconfirmed is projected later.
 * Desktop localizes the stable protocol reasons; no caller parses
 * the prose. */
export type InputRouteReason = 'requested-queue' | 'target-open' | 'target-missing' | 'new-turn-not-allowed' | 'no-target-recorded'
export type HumanInputRouteDecision = { contract: InputContract } | { rejection: 'new-turn-not-allowed' }

/**
 * The one routing decision every official human input entry shares, so the
 * producer, the scheduler and the writer agree on what a `pending` row means.
 * `target` is this writer's own committed `turn/start.seq` pair — never a
 * provider request id, a timestamp or a guess from the neighbours of an old
 * admission. A steer with no target is degraded only as far as `fallback`
 * allows, and the reason records which case applied instead of leaving the
 * input targetless.
 */
export function decideHumanInputRoute(decision: {
  requestedRoute: InputDelivery
  target: InputTurnTarget | undefined
  fallback?: InputFallback
  /** The writer also saw no running turn, so a missing target is expected. */
  idle?: boolean
}): HumanInputRouteDecision {
  const fallback = decision.fallback ?? 'next-turn'
  if (decision.requestedRoute === 'queue') return { contract: { requestedRoute: 'queue', route: { kind: 'next-turn' }, fallback, reason: 'requested-queue' } }
  if (decision.target) return { contract: { requestedRoute: 'steer', route: { kind: 'next-step', target: decision.target }, fallback, reason: 'target-open' } }
  if (fallback === 'reject') return { rejection: 'new-turn-not-allowed' }
  return { contract: { requestedRoute: 'steer', route: { kind: 'next-turn' }, fallback, reason: decision.idle ? 'no-target-recorded' : 'target-missing' } }
}

type EffectiveRouting = { state: InputPendingState } | { state: 'rejected'; rejection: 'target-ended' | 'target-unavailable' }
export function effectiveInputRoute(contract: DeepReadonly<InputContract> | undefined, delivery: 'steer' | 'queue' | undefined,
  sessionId: string | undefined, open: number | undefined, ended: (seq: number) => boolean): EffectiveRouting {
  if (!contract) return { state: delivery === 'queue' ? 'next-turn' : 'needs-confirmation' }
  if (contract.route.kind === 'next-turn') return { state: 'next-turn' }
  if (contract.route.target.sessionId !== sessionId) return { state: 'rejected', rejection: 'target-unavailable' }
  const targetSeq = contract.route.target.turnStartSeq
  if (targetSeq === open) return { state: 'next-step' }
  if (!ended(targetSeq)) return { state: 'rejected', rejection: 'target-unavailable' }
  if (contract.fallback === 'next-turn') return { state: 'fallback-next-turn' }
  return { state: 'rejected', rejection: 'target-ended' }
}

function readInputRecords(session: SessionView, sessionId: string | undefined, fromSeq: number) {
  validateBootstrapReadiness(session.events, session.formatVersion, session.header ?? {})
  const records = new Map<string, { admission: InputAdmission; prepared?: boolean; terminal?: 'claimed' | 'cancelled'; messageSeq?: number }>()
  const ended = new Set<number>()
  let open: number | undefined
  for (const event of session.events) {
    if ((event.seq ?? 0) < fromSeq) continue
    switch (event.type) {
      case 'turn/start': open = event.seq; break
      case 'turn/end':
        if (open !== undefined) ended.add(open)
        open = undefined
        break
      case 'agent/input/admitted':
        records.set(event.inputId, { admission: event })
        break
      case 'agent/input/preparation': {
        const record = records.get(event.inputId)
        if (event.op === 'started' && record?.admission.seq === event.admissionSeq && record.admission.version === 1 && record.admission.intent === 'user' && record.admission.delivery === 'steer') record.prepared = true
        break
      }
      case 'agent/input/promoted':
      case 'agent/input/cancelled': {
        const record = records.get(event.inputId)
        if (record && !record.terminal) record.terminal = event.type === 'agent/input/promoted' ? 'claimed' : 'cancelled'
        break
      }
      case 'user/message': {
        if (!event.input || event.internal) break
        const record = records.get(event.input.inputId)
        if (record?.terminal === 'claimed') record.messageSeq ??= event.seq
        break
      }
    }
  }
  return [...records.values()].map(({ admission, terminal, messageSeq, prepared }) => {
    const contract = contractOf(admission)
    const routing = terminal ? { state: terminal } as const : effectiveInputRoute(contract, admission.delivery, sessionId, open, seq => ended.has(seq))
    return { admission, contract, routing, messageSeq, reason: prepared && routing.state === 'needs-confirmation' ? 'preparation-unconfirmed' as const : undefined }
  })
}

/** Both the committed history fold and the original writer's indexed view use this shape. */
export function inputLifecycleRow(input: DeepReadonly<PendingInput>, routing: EffectiveRouting | { state: 'claimed' | 'cancelled' }, messageSeq?: number): InputLifecycleRow {
  const { inputId, text, intent, delivery, admittedSeq, contract } = input
  return { inputId, text, intent, delivery, admittedSeq, ...(contract ? { contract } : {}), ...routing,
    ...(routing.state === 'needs-confirmation' && input.reason ? { reason: input.reason } : {}),
    actions: actionsFor(intent, routing.state, input.reason), ...(messageSeq === undefined ? {} : { messageSeq }) }
}

/** Committed input history only. The original contract is never rebound. */
export function readInputLifecycle(session: SessionView, sessionId = managedViewSessionId(session) ?? session.header?.sessionId, fromSeq = session.header?.seedLength ?? 0): readonly InputLifecycleRow[] {
  return readInputRecords(session, sessionId, fromSeq).map(({ admission, routing, messageSeq, reason }) => inputLifecycleRow({ ...pendingPayload(admission), reason }, routing, messageSeq))
}

export function readPendingInputs(session: SessionView, sessionId: string | undefined, fromSeq: number): readonly DeepReadonly<PendingInput>[] {
  return readInputRecords(session, sessionId, fromSeq).flatMap(({ admission, routing, reason }) =>
    routing.state === 'claimed' || routing.state === 'cancelled' || routing.state === 'rejected'
      ? [] : [{ ...pendingPayload(admission), ...(reason ? { reason } : {}), state: routing.state }])
}
