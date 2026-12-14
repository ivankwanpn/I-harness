/** A canonical UTC instant, in YYYY-MM-DDTHH:mm:ss.sssZ form. */
export type Instant = string

export interface ScheduleScope {
  readonly workspaceId: string
  readonly sessionId: string
}

export interface ScheduledInput {
  readonly kind: 'reminder' | 'coding-request'
  readonly text: string
}

export type ScheduleTiming =
  | { readonly kind: 'once'; readonly dueAt: Instant }
  | { readonly kind: 'interval'; readonly firstDueAt: Instant; readonly intervalMs: number }

export interface ScheduleSpec {
  readonly id: string
  readonly scope: ScheduleScope
  readonly input: ScheduledInput
  readonly timing: ScheduleTiming
}

export interface Occurrence {
  readonly operationKey: string
  readonly scheduleId: string
  readonly scheduleRevision: number
  readonly slot: Instant
  readonly scope: ScheduleScope
  readonly input: ScheduledInput
}

export type Delivery = Occurrence &
  (
    | { readonly status: 'planned' | 'cancelled'; readonly attempt: 0 }
    | { readonly status: 'claimed'; readonly attempt: number }
    | {
        readonly status: 'uncertain' | 'retry-authorized' | 'abandoned'
        readonly attempt: number
        readonly reason: string
      }
    | { readonly status: 'acknowledged'; readonly attempt: number; readonly inputId: string }
  )

export interface ScheduleState extends ScheduleSpec {
  readonly schemaVersion: 1
  /** Compare-and-swap version. Every applied command advances it. */
  readonly version: number
  /** Schedule revision captured in new occurrences. Operator lifecycle changes advance it. */
  readonly revision: number
  readonly status: 'active' | 'paused' | 'finished' | 'deleted'
  /** Earliest unconsumed slot, even if paused or blocked by a delivery. */
  readonly nextSlot: Instant | null
  readonly delivery: Delivery | null
}

type AttemptRef = Pick<Delivery, 'operationKey' | 'attempt'>

export type ScheduleCommand = { readonly expectedVersion: number } & (
  | { readonly type: 'pause' | 'delete' }
  | { readonly type: 'resume' | 'plan'; readonly now: Instant }
  | { readonly type: 'claim'; readonly operationKey: string }
  | ({ readonly type: 'acknowledge'; readonly inputId: string } & AttemptRef)
  | ({ readonly type: 'mark-uncertain' | 'abandon'; readonly reason: string } & AttemptRef)
  | ({ readonly type: 'authorize-retry' } & AttemptRef)
)

export type ScheduleTransition =
  | { readonly kind: 'applied'; readonly state: ScheduleState }
  | { readonly kind: 'rejected'; readonly reason: ScheduleRejection }

export type ScheduleRejection =
  | 'stale-version'
  | 'invalid-state'
  | 'not-due'
  | 'delivery-mismatch'
  | 'counter-exhausted'
  | 'invalid-command'

const LAST_INSTANT = Date.parse('9999-12-31T23:59:59.999Z')

function epoch(instant: Instant): number {
  const value = typeof instant === 'string' ? Date.parse(instant) : NaN
  if (
    !Number.isFinite(value) ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(instant) ||
    new Date(value).toISOString() !== instant
  ) {
    throw new TypeError('Expected a canonical UTC instant (YYYY-MM-DDTHH:mm:ss.sssZ).')
  }
  return value
}

function nonblank(value: string, field: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new TypeError(`${field} must be a nonblank string.`)
  }
  return value
}

/** Construct a new snapshot. The caller reserves its ID when committing the insert. */
export function createSchedule(spec: ScheduleSpec): ScheduleState {
  const { id, scope, input, timing } = spec
  if (input.kind !== 'reminder' && input.kind !== 'coding-request') {
    throw new TypeError('Expected a reminder or coding request.')
  }
  switch (timing.kind) {
    case 'once':
      epoch(timing.dueAt)
      break
    case 'interval':
      epoch(timing.firstDueAt)
      if (!Number.isSafeInteger(timing.intervalMs) || timing.intervalMs <= 0) {
        throw new TypeError('intervalMs must be a positive safe integer.')
      }
      break
    default:
      throw new TypeError('Expected one-shot or fixed-interval timing.')
  }
  return {
    schemaVersion: 1,
    id: nonblank(id, 'id'),
    scope: {
      workspaceId: nonblank(scope.workspaceId, 'workspaceId'),
      sessionId: nonblank(scope.sessionId, 'sessionId'),
    },
    input: { kind: input.kind, text: nonblank(input.text, 'text') },
    timing:
      timing.kind === 'once'
        ? { kind: 'once', dueAt: timing.dueAt }
        : { kind: 'interval', firstDueAt: timing.firstDueAt, intervalMs: timing.intervalMs },
    version: 1,
    revision: 1,
    status: 'active',
    nextSlot: timing.kind === 'once' ? timing.dueAt : timing.firstDueAt,
    delivery: null,
  }
}

function unresolved(delivery: Delivery | null): boolean {
  return (
    delivery !== null &&
    (delivery.status === 'planned' ||
      delivery.status === 'claimed' ||
      delivery.status === 'uncertain' ||
      delivery.status === 'retry-authorized')
  )
}

function deadline(state: ScheduleState): Instant | null {
  if (state.status !== 'active' || unresolved(state.delivery)) return null
  return state.nextSlot
}

/** Earliest deadline for planning a new occurrence. Null means the scheduler can disarm its timer. */
export function nextDeadline(states: Iterable<ScheduleState>): Instant | null {
  let earliest: Instant | null = null
  for (const state of states) {
    const due = deadline(state)
    if (due !== null && (earliest === null || due < earliest)) earliest = due
  }
  return earliest
}

function followingSlot(slot: number, interval: number): Instant | null {
  if (interval > LAST_INSTANT - slot) return null
  return new Date(slot + interval).toISOString()
}

function latestSlot(first: number, now: number, interval: number): number {
  return now - ((now - first) % interval)
}

/** Inspect the due occurrence without recording or claiming it. */
export function previewOccurrence(state: ScheduleState, now: Instant): Occurrence | null {
  const nowMs = epoch(now)
  const due = deadline(state)
  if (due === null || due > now) return null
  const slot =
    state.timing.kind === 'once'
      ? due
      : new Date(latestSlot(epoch(due), nowMs, state.timing.intervalMs)).toISOString()
  return {
    operationKey: 'automation-schedule/v1:' + JSON.stringify([state.id, state.revision, slot]),
    scheduleId: state.id,
    scheduleRevision: state.revision,
    slot,
    scope: state.scope,
    input: state.input,
  }
}

function reject(reason: ScheduleRejection): ScheduleTransition {
  return { kind: 'rejected', reason }
}

function apply(state: ScheduleState, patch: Partial<ScheduleState>): ScheduleTransition {
  return { kind: 'applied', state: { ...state, ...patch, version: state.version + 1 } }
}

function settle(state: ScheduleState, delivery: Delivery): ScheduleTransition {
  const status = state.nextSlot === null && state.status !== 'deleted' ? 'finished' : state.status
  return apply(state, { delivery, status })
}

function resumedSlot(state: ScheduleState, now: Instant): Instant | null {
  const nowMs = epoch(now)
  const due = state.nextSlot
  if (due === null || state.timing.kind === 'once' || due > now) return due
  const interval = state.timing.intervalMs
  return followingSlot(latestSlot(epoch(due), nowMs, interval), interval)
}

function transitionDelivery(
  state: ScheduleState,
  command: Extract<ScheduleCommand, { operationKey: string }>,
): ScheduleTransition {
  const delivery = state.delivery
  if (!delivery || delivery.operationKey !== command.operationKey) return reject('delivery-mismatch')
  if (command.type !== 'claim' && command.attempt !== delivery.attempt) return reject('delivery-mismatch')

  // Keep only the occurrence fields when changing phase.
  const occurrence: Occurrence = {
    operationKey: delivery.operationKey,
    scheduleId: delivery.scheduleId,
    scheduleRevision: delivery.scheduleRevision,
    slot: delivery.slot,
    scope: delivery.scope,
    input: delivery.input,
  }
  const { attempt, status } = delivery
  switch (command.type) {
    case 'claim':
      if (state.status !== 'active' || (status !== 'planned' && status !== 'retry-authorized')) {
        return reject('invalid-state')
      }
      if (attempt === Number.MAX_SAFE_INTEGER) return reject('counter-exhausted')
      return apply(state, { delivery: { ...occurrence, status: 'claimed', attempt: attempt + 1 } })
    case 'mark-uncertain':
      if (status !== 'claimed') return reject('invalid-state')
      return apply(state, {
        delivery: { ...occurrence, status: 'uncertain', attempt, reason: nonblank(command.reason, 'reason') },
      })
    case 'acknowledge':
      if (status !== 'claimed' && status !== 'uncertain' && status !== 'retry-authorized') {
        return reject('invalid-state')
      }
      return settle(state, {
        ...occurrence,
        status: 'acknowledged',
        attempt,
        inputId: nonblank(command.inputId, 'inputId'),
      })
    case 'authorize-retry':
      if (status !== 'uncertain' || state.status === 'deleted') return reject('invalid-state')
      return apply(state, { delivery: { ...delivery, status: 'retry-authorized' } })
    case 'abandon':
      if (status !== 'uncertain' && status !== 'retry-authorized') return reject('invalid-state')
      return settle(state, {
        ...occurrence,
        status: 'abandoned',
        attempt,
        reason: nonblank(command.reason, 'reason'),
      })
  }
}

/** Propose a new snapshot. The host authorizes commands and commits the version change. */
export function transitionSchedule(state: ScheduleState, command: ScheduleCommand): ScheduleTransition {
  if (command.expectedVersion !== state.version) return reject('stale-version')
  if (state.version === Number.MAX_SAFE_INTEGER) return reject('counter-exhausted')

  switch (command.type) {
    case 'pause':
      if (state.status !== 'active') return reject('invalid-state')
      return apply(state, { status: 'paused', revision: state.revision + 1 })
    case 'resume': {
      if (state.status !== 'paused') return reject('invalid-state')
      const nextSlot = resumedSlot(state, command.now)
      const status = nextSlot === null && !unresolved(state.delivery) ? 'finished' : 'active'
      return apply(state, { status, nextSlot, revision: state.revision + 1 })
    }
    case 'delete': {
      if (state.status === 'deleted') return reject('invalid-state')
      let { delivery } = state
      if (delivery?.status === 'planned') delivery = { ...delivery, status: 'cancelled' }
      if (delivery?.status === 'retry-authorized') {
        delivery = { ...delivery, status: 'uncertain' }
      }
      return apply(state, { status: 'deleted', nextSlot: null, delivery, revision: state.revision + 1 })
    }
    case 'plan': {
      const occurrence = previewOccurrence(state, command.now)
      if (!occurrence) return reject('not-due')
      const nextSlot =
        state.timing.kind === 'once' ? null : followingSlot(epoch(occurrence.slot), state.timing.intervalMs)
      return apply(state, { nextSlot, delivery: { ...occurrence, status: 'planned', attempt: 0 } })
    }
    case 'claim':
    case 'acknowledge':
    case 'mark-uncertain':
    case 'authorize-retry':
    case 'abandon':
      return transitionDelivery(state, command)
    default:
      return reject('invalid-command')
  }
}
