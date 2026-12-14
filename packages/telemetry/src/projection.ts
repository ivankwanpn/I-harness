import { isProxy } from 'node:util/types'

// Look up only the fields needed by a projection. Never invoke an input getter,
// proxy trap, iterator, coercion hook or toJSON method.
const invalid = Symbol()
export function field(value: unknown, key: string): unknown {
  if (!value || typeof value !== 'object' || isProxy(value)) return invalid
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  if (!descriptor) return undefined
  return Object.hasOwn(descriptor, 'value') && descriptor.value !== undefined ? descriptor.value : invalid
}

export function literal<const T extends string>(value: unknown, allowed: readonly T[]): T | 'unknown' {
  return allowed.find((item) => item === value) ?? 'unknown'
}

export function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

export function callCount(fact: unknown): number | null {
  const calls = field(fact, 'calls')
  return !isProxy(calls) && Array.isArray(calls) && calls.length > 0 ? calls.length : null
}

export const modelPhases = [
  'requesting',
  'receiving',
  'reasoning',
  'tool-arguments',
  'quiet',
  'retry-wait',
  'retrying',
] as const

const observationFaults = ['host', 'journal', 'observer', 'unclassified'] as const
const faults = [
  ...observationFaults,
  'admission',
  'session',
  'model',
  'tool',
  'tool-timeout',
  'tool-outcome-unconfirmed',
] as const

function unconfirmed(code: unknown) {
  return (
    code === 'TOOL_TIMEOUT_OUTCOME_UNKNOWN' ||
    code === 'TOOL_CANCELLED_OUTCOME_UNKNOWN' ||
    code === 'TOOL_EXECUTION_OUTCOME_UNKNOWN' ||
    code === 'PROCESS_INPUT_UNCONFIRMED'
  )
}

// A tool result can be a recoverable refusal. It does not settle the turn.
export function toolOutcome(fact: unknown) {
  const code = field(fact, 'errorCode')
  if (code === undefined) return 'returned'
  if (unconfirmed(code)) return 'unconfirmed'
  if (code === 'TOOL_APPROVAL_DENIED') return 'denied'
  if (code === 'TOOL_APPROVAL_UNAVAILABLE') return 'approval-unavailable'
  if (code === 'TOOL_UNAVAILABLE') return 'unavailable'
  if (code === 'TOOL_TIMEOUT') return 'timeout'
  return typeof code === 'string' && code.length > 0 ? 'error' : 'unknown'
}

// Core omits the model component from turn/failed. Only match codes defined
// by the core model step and ih-text-model protocol, never a provider prefix.
const modelFailureCodes = [
  'MODEL_FAILED',
  'MODEL_TRUNCATED',
  'MODEL_REFUSED',
  'MODEL_END_MISSING',
  'MODEL_EVENT_AFTER_END',
  'MODEL_UNKNOWN_EVENT',
  'MODEL_INVALID_TEXT',
  'MODEL_INVALID_TOOL_CALL',
  'TEXT_TURN_REQUIRES_TOOL',
  'MODEL_RETRY_AFTER_OUTPUT',
  'MODEL_RETRY_DECLINED',
  'MODEL_RETRY_UNCONFIRMED',
  'MODEL_STEP_ALREADY_USED',
  'MODEL_CONTINUATION_MISMATCH',
  'MODEL_CONTINUATION_CALL_ID_CONFLICT',
  'MODEL_CONTEXT_REJECTED_BEFORE_OUTPUT',
  'MODEL_ACTIVE_CONTEXT_EPOCH_INVALID',
  'MODEL_ACTIVE_CONTEXT_EPOCH_STALE',
  'MODEL_ACTIVE_CONTEXT_WINDOW_INVALID',
  'MODEL_ACTIVE_CONTEXT_RESET_UNSUPPORTED',
  'MODEL_ACTIVE_CONTEXT_RESET_UNVERIFIED',
] as const

export function faultOf(source: unknown) {
  const code = field(source, 'code')
  if (unconfirmed(code)) return 'tool-outcome-unconfirmed'
  if (code === 'TOOL_TIMEOUT') return 'tool-timeout'
  const component = literal(field(source, 'component'), ['journal', 'model', 'tool', 'session', 'observer'])
  if (component !== 'unknown') return component
  if (literal(code, modelFailureCodes) !== 'unknown') return 'model'
  if (code === 'TOOL_FAILED') return 'tool'
  if (code === 'TURN_OUTCOME_UNKNOWN') return 'session'
  if (code === 'APPEND_FAILED' || code === 'INVALID_RECEIPT') return 'journal'
  return 'unknown'
}

function flag(value: unknown) {
  return typeof value === 'boolean' ? value : null
}

const jobPhases = ['accepted', 'preparing', 'running', 'output', 'draining'] as const
const jobStatuses = [
  ...jobPhases,
  'passed',
  'completed',
  'failed',
  'stopped',
  'incomplete',
  'unconfirmed',
] as const

export function projectJob(job: unknown) {
  const status = literal(field(job, 'status'), jobStatuses)
  return {
    status,
    stopRequested: flag(field(job, 'stopRequested')),
    ...(status === 'unconfirmed' && {
      lastObservedStatus: literal(field(job, 'lastObservedStatus'), jobPhases),
    }),
  }
}

export function projectDiagnostics(input: unknown) {
  const observer = literal(field(input, 'observer'), ['live', 'journal-only', 'unavailable'])
  const session = observer === 'live' || observer === 'journal-only' ? input : undefined
  const count = field(session, 'queuedCount')
  const active = literal(field(session, 'active'), [
    'idle',
    'started',
    'tool-result-pending',
    'outcome-unconfirmed',
  ])
  const fault = observer === 'unknown' ? undefined : field(input, 'fault')
  return Object.freeze({
    observer,
    queuedCount:
      typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? Math.min(count, 99) : null,
    queueDormant: flag(field(session, 'queueDormant')),
    active,
    hold: literal(field(session, 'hold'), ['none', 'held', 'approval', 'question']),
    modelStage:
      observer === 'live' && active === 'started'
        ? literal(field(session, 'modelStage'), [...modelPhases, 'answering'])
        : 'unknown',
    fault: literal(fault, observer === 'unavailable' ? observationFaults : faults),
  })
}
