export const delegationLimits = Object.freeze({
  idBytes: 256,
  briefBytes: 8_192,
  resultBytes: 32_768,
  readRefs: 64,
})

export interface DelegationParent {
  readonly kind: 'conversation' | 'independent-fork'
  readonly sessionId: string
  readonly workspaceId: string
}

export interface DelegationRequest {
  readonly kind: 'delegated-read-only'
  readonly childId: string
  readonly purpose: 'coding' | 'review'
  readonly brief: string
  readonly readRefs: readonly string[]
}

export interface DelegatedTask extends DelegationRequest {
  readonly parent: DelegationParent
}

export type ChildOutcome =
  | { readonly status: 'completed'; readonly result: string }
  | { readonly status: 'failed'; readonly error: string }
  | { readonly status: 'cancelled' }
  | { readonly status: 'lost' }

export interface ChildExecution {
  readonly signal: AbortSignal
  /** Capture the first result before the port exits. Later deliveries return false. */
  readonly report: (outcome: ChildOutcome) => boolean
}

export interface ChildTaskPort {
  /** Fulfil after startup, work, callbacks and cleanup have all stopped. Reject if that is unconfirmed. */
  run(task: DelegatedTask, execution: ChildExecution): Promise<void>
}

interface Envelope {
  readonly task: DelegatedTask
  readonly sequence: number
}

export type JoinedChild = Envelope & ChildOutcome
export type ChildEvent =
  | (Envelope & { readonly status: 'opened' })
  | (Envelope & { readonly status: 'stop-requested' })
  | JoinedChild
  | (Envelope & { readonly status: 'unconfirmed'; readonly reported?: ChildOutcome })

export interface DelegatedSessions {
  open(request: DelegationRequest): ChildEvent
  query(childId: string): ChildEvent | undefined
  stop(childId: string): Promise<JoinedChild>
  join(childId: string): Promise<JoinedChild>
  /** Deliver this child's event history and follow it to the last observation. */
  publish(
    childId: string,
    sink: (event: ChildEvent) => void | Promise<void>,
    afterSequence?: number,
  ): Promise<void>
}

export interface DelegationOptions {
  readonly parent: DelegationParent
  readonly readGrants: readonly string[]
  readonly port: ChildTaskPort
  /** Latest trusted journal event for each previously reserved child of this parent. */
  readonly recovered?: readonly ChildEvent[]
}

export class DelegationError extends Error {
  readonly code: 'UNKNOWN_CHILD' | 'CHILD_ID_CONFLICT' | 'READ_NOT_GRANTED' | 'QUIESCENCE_UNCONFIRMED'

  constructor(code: DelegationError['code'], message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'DelegationError'
    this.code = code
  }
}

function fields(value: unknown, label: string, allowed: readonly string[]): Record<string, unknown> {
  if (
    value === null ||
    typeof value !== 'object' ||
    ![Object.prototype, null].includes(Object.getPrototypeOf(value))
  ) {
    throw new TypeError(`${label} must be a plain object`)
  }
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new TypeError(`Unexpected field on ${label}: ${key}`)
  }
  return value as Record<string, unknown>
}

function boundedText(value: unknown, label: string, bytes: number): string {
  if (
    typeof value !== 'string' ||
    value.length > bytes ||
    !value.trim() ||
    new TextEncoder().encode(value).byteLength > bytes
  ) {
    throw new TypeError(`${label} must contain text within ${bytes} UTF-8 bytes`)
  }
  return value
}

export function id(value: unknown, label: string): string {
  const key = boundedText(value, label, delegationLimits.idBytes)
  if (key !== key.trim() || /[\x00-\x1f\x7f]/u.test(key)) throw new TypeError(`Invalid ${label}`)
  return key
}

export function parentScope(value: unknown): DelegationParent {
  const { kind, sessionId, workspaceId } = fields(value, 'parent', ['kind', 'sessionId', 'workspaceId'])
  if (kind !== 'conversation' && kind !== 'independent-fork') {
    throw new TypeError('A delegation parent must be a caller-owned conversation or independent fork')
  }
  return Object.freeze({
    kind,
    sessionId: id(sessionId, 'parent session ID'),
    workspaceId: id(workspaceId, 'workspace ID'),
  })
}

export function readRefs(value: unknown): readonly string[] {
  if (!Array.isArray(value) || value.length > delegationLimits.readRefs) {
    throw new TypeError(`Expected an array of at most ${delegationLimits.readRefs} read references`)
  }
  const refs = new Set<string>()
  const count = value.length
  for (let index = 0; index < count; index++) {
    const ref = id(value[index], 'read reference')
    if (refs.has(ref)) throw new TypeError('Duplicate read reference')
    refs.add(ref)
  }
  return Object.freeze([...refs].sort())
}

const requestFields = ['kind', 'childId', 'purpose', 'brief', 'readRefs'] as const

export function taskFor(
  value: unknown,
  parent: DelegationParent,
  grants: ReadonlySet<string>,
): DelegatedTask {
  const data = fields(value, 'request', requestFields)
  const { kind, purpose } = data
  if (kind !== 'delegated-read-only') throw new TypeError('Only delegated-read-only tasks can be opened')
  if (purpose !== 'coding' && purpose !== 'review') throw new TypeError('Expected coding or review purpose')
  const childId = id(data.childId, 'child ID')
  if (childId === parent.sessionId) throw new TypeError('Child ID must differ from its parent session ID')
  const brief = boundedText(data.brief, 'brief', delegationLimits.briefBytes)
  const refs = readRefs(data.readRefs)
  if (refs.some((ref) => !grants.has(ref))) {
    throw new DelegationError('READ_NOT_GRANTED', 'A requested reference is outside the parent read grants')
  }
  return Object.freeze({ kind, childId, purpose, brief, readRefs: refs, parent })
}

export function childOutcome(value: unknown): ChildOutcome {
  const data = fields(value, 'outcome', ['status', 'result', 'error'])
  const status = data.status
  switch (status) {
    case 'completed':
      fields(data, 'completed outcome', ['status', 'result'])
      return Object.freeze({
        status: 'completed',
        result: boundedText(data.result, 'result', delegationLimits.resultBytes),
      })
    case 'failed':
      fields(data, 'failed outcome', ['status', 'error'])
      return Object.freeze({
        status: 'failed',
        error: boundedText(data.error, 'error', delegationLimits.resultBytes),
      })
    case 'cancelled':
    case 'lost':
      fields(data, 'outcome', ['status'])
      return Object.freeze({ status })
    default:
      throw new TypeError('Unknown child outcome')
  }
}

export function recoveredEvent(
  value: unknown,
  parent: DelegationParent,
  grants: ReadonlySet<string>,
): ChildEvent {
  const data = fields(value, 'recovered event', ['task', 'sequence', 'status', 'result', 'error', 'reported'])
  const { parent: savedParent, ...request } = fields(data.task, 'recovered task', [
    ...requestFields,
    'parent',
  ])
  const scope = parentScope(savedParent)
  if (
    scope.sessionId !== parent.sessionId ||
    scope.workspaceId !== parent.workspaceId ||
    scope.kind !== parent.kind
  ) {
    throw new TypeError('Recovered task belongs to a different parent scope')
  }
  const task = taskFor(request, parent, grants)
  const { task: _task, sequence, ...state } = data
  if (state.status === 'opened' || state.status === 'stop-requested') {
    fields(state, 'recovered state', ['status'])
    const expected = state.status === 'opened' ? 1 : 2
    if (sequence !== expected) throw new TypeError('Invalid child event sequence')
    return Object.freeze({ task, sequence: expected, status: state.status })
  }
  if (sequence !== 2 && sequence !== 3) throw new TypeError('Invalid final child event sequence')
  if (state.status === 'unconfirmed') {
    fields(state, 'unconfirmed state', ['status', 'reported'])
    const evidence = state.reported === undefined ? {} : { reported: childOutcome(state.reported) }
    return Object.freeze({ task, sequence, status: 'unconfirmed', ...evidence })
  }
  return Object.freeze({ task, sequence, ...childOutcome(state) })
}
