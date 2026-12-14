import type { InputContract, PendingInput } from '../inbox.ts'
import type { SessionEventView } from '../managed/types.ts'
import { isStrictFactData } from '../managed/capture.ts'
import { INPUT_CONTRACT_FORMAT_VERSION } from './types.ts'
import { conversationFormatError, conversationId, conversationSeq } from './conversation.ts'

export type InputAdmission = Extract<SessionEventView, { type: 'agent/input/admitted' }>
const closed = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value) && Reflect.ownKeys(value).every(key => typeof key === 'string' && keys.includes(key))

/** The v1 event has no target. Do not accept partial v2 semantics under it. */
export function validateInputContract(event: InputAdmission, formatVersion: number): void {
  if (event.version === 1) {
    if (['requestedRoute', 'route', 'fallback', 'reason'].some(key => Object.hasOwn(event, key))) conversationFormatError('v1 input admission has v2 contract fields')
    return
  }
  if (event.version !== 2 || formatVersion < INPUT_CONTRACT_FORMAT_VERSION || !isStrictFactData(event) || !closed(event, [
    'type', 'seq', 'version', 'inputId', 'text', 'intent', 'preparationPolicy', 'supplementalContext', 'provenance', 'clientToken', 'synthetic', 'images',
    'requestedRoute', 'route', 'fallback', 'reason',
  ]) || !conversationId(event.inputId) || typeof event.text !== 'string' || event.text.length === 0
    || (event.intent !== 'user' && event.intent !== 'system')
    || (event.clientToken !== undefined && (typeof event.clientToken !== 'string' || event.clientToken.length < 8 || event.clientToken.length > 128))
    || (event.requestedRoute !== 'queue' && event.requestedRoute !== 'steer') || (event.fallback !== 'next-turn' && event.fallback !== 'reject')
    || typeof event.reason !== 'string' || !event.reason.trim()) conversationFormatError('invalid v2 input admission')
  const route = event.route
  if (route?.kind === 'next-turn' && closed(route, ['kind']) && (event.requestedRoute === 'queue' || event.fallback === 'next-turn')) return
  if (event.requestedRoute === 'steer' && route?.kind === 'next-step' && closed(route, ['kind', 'target'])
    && closed(route.target, ['sessionId', 'turnStartSeq']) && conversationId(route.target.sessionId) && conversationSeq(route.target.turnStartSeq)) return
  conversationFormatError('invalid v2 input route')
}

export function contractOf(event: InputAdmission): Readonly<import('../managed/types.ts').DeepReadonly<InputContract>> | undefined {
  if (event.version === 1) return undefined
  const { requestedRoute, route, fallback, reason } = event
  return { requestedRoute, route, fallback, reason }
}

/** Compatibility label for the original admitted route, not the effective route after a turn ends. */
export function inputAdmissionDelivery(event: InputAdmission): 'queue' | 'steer' {
  return event.version === 1 ? event.delivery : event.route.kind === 'next-step' ? 'steer' : 'queue'
}

/** Adapt the payload to old internal preparation callers without recording a second route. */
export function pendingPayload(event: InputAdmission): import('../managed/types.ts').DeepReadonly<PendingInput> {
  if (event.version === 1) {
    const { type: _type, version: _version, seq, ignorable: _ignorable, ...input } = event
    return { ...input, admittedSeq: seq ?? 0 }
  }
  const { type: _type, version: _version, seq, ignorable: _ignorable, requestedRoute: _requested, route: _route, fallback: _fallback, reason: _reason, ...payload } = event
  return { ...payload, delivery: inputAdmissionDelivery(event), contract: contractOf(event)!, admittedSeq: seq ?? 0 }
}
