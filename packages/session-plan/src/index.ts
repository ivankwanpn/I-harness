export type PlanActor = 'operator' | 'model'

export interface PlanContent {
  readonly steps: readonly string[]
  readonly goal?: string
  readonly notes?: string
}

export interface PlanRevision {
  readonly revision: string
  readonly proposedBy: PlanActor
  readonly content: PlanContent
}

interface PlanCommandContext {
  readonly sessionId: string
  readonly operationId: string
  readonly expectedVersion: number
  readonly actor: PlanActor
}

export type PlanCommand = PlanCommandContext &
  (
    | { readonly type: 'begin' | 'abandon' | 'end' }
    | { readonly type: 'propose'; readonly content: PlanContent }
    | { readonly type: 'approve'; readonly revision: string }
    | { readonly type: 'reject'; readonly revision: string; readonly feedback?: string }
  )

export interface PlanEvent {
  readonly schemaVersion: 1
  readonly version: number
  readonly command: PlanCommand
}

type PlanLifecycle =
  | { readonly phase: 'idle' | 'planning'; readonly plan: null }
  | { readonly phase: 'review' | 'approved' | 'ended'; readonly plan: PlanRevision }
  | { readonly phase: 'rejected'; readonly plan: PlanRevision; readonly feedback?: string }
  | { readonly phase: 'abandoned'; readonly plan: PlanRevision | null }

export type SessionPlanState = PlanLifecycle & {
  readonly sessionId: string
  readonly version: number
}

export type PlanRejection =
  | 'invalid-command'
  | 'session-mismatch'
  | 'operation-conflict'
  | 'operator-required'
  | 'stale-version'
  | 'stale-revision'
  | 'invalid-phase'
  | 'version-exhausted'

export type PlanTransition =
  | { readonly kind: 'applied'; readonly state: SessionPlanState; readonly event: PlanEvent }
  | { readonly kind: 'duplicate'; readonly version: number }
  | { readonly kind: 'rejected'; readonly reason: PlanRejection }

interface RecordedOperation {
  readonly input: string
  readonly version: number
}

const operationsByState = new WeakMap<SessionPlanState, ReadonlyMap<string, RecordedOperation>>()
const commandKeys = ['type', 'sessionId', 'operationId', 'expectedVersion', 'actor']

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input)
}

function hasKeys(
  input: Record<string, unknown>,
  required: readonly string[],
  optional: readonly string[] = [],
): boolean {
  const keys = Object.keys(input)
  return (
    required.every((key) => keys.includes(key)) &&
    keys.every((key) => required.includes(key) || optional.includes(key))
  )
}

function isText(input: unknown): input is string {
  return typeof input === 'string' && input.trim().length > 0
}

function isVersion(input: unknown): input is number {
  return typeof input === 'number' && Number.isSafeInteger(input) && input >= 0
}

function readContent(input: unknown): PlanContent | undefined {
  if (!isRecord(input) || !hasKeys(input, ['steps'], ['goal', 'notes'])) return
  if (!Array.isArray(input.steps) || input.steps.length === 0) return

  const steps: unknown[] = Array.from(input.steps)
  if (!steps.every(isText)) return

  const goal = Object.hasOwn(input, 'goal') ? input.goal : undefined
  const notes = Object.hasOwn(input, 'notes') ? input.notes : undefined
  if (Object.hasOwn(input, 'goal') && !isText(goal)) return
  if (Object.hasOwn(input, 'notes') && !isText(notes)) return

  return Object.freeze({
    steps: Object.freeze(steps),
    ...(isText(goal) ? { goal } : {}),
    ...(isText(notes) ? { notes } : {}),
  })
}

// Rebuild inputs in a fixed key order so retries compare by value after a JSON round trip.
function readCommand(input: unknown): PlanCommand | undefined {
  if (!isRecord(input)) return
  const { type, sessionId, operationId, expectedVersion, actor } = input
  if (!isText(sessionId) || !isText(operationId) || !isVersion(expectedVersion)) return
  if (actor !== 'operator' && actor !== 'model') return

  const context: PlanCommandContext = { sessionId, operationId, expectedVersion, actor }
  switch (type) {
    case 'begin':
    case 'abandon':
    case 'end':
      if (hasKeys(input, commandKeys)) return Object.freeze({ ...context, type })
      return
    case 'propose': {
      if (!hasKeys(input, [...commandKeys, 'content'])) return
      const content = readContent(input.content)
      if (content) return Object.freeze({ ...context, type, content })
      return
    }
    case 'approve': {
      const { revision } = input
      if (hasKeys(input, [...commandKeys, 'revision']) && isText(revision)) {
        return Object.freeze({ ...context, type, revision })
      }
      return
    }
    case 'reject': {
      const { revision } = input
      const feedback = Object.hasOwn(input, 'feedback') ? input.feedback : undefined
      if (!hasKeys(input, [...commandKeys, 'revision'], ['feedback']) || !isText(revision)) return
      if (Object.hasOwn(input, 'feedback') && !isText(feedback)) return
      return Object.freeze({ ...context, type, revision, ...(isText(feedback) ? { feedback } : {}) })
    }
  }
}

function changeLifecycle(state: SessionPlanState, command: PlanCommand): PlanLifecycle | PlanRejection {
  switch (command.type) {
    case 'begin':
      if (state.phase === 'idle' || state.phase === 'ended' || state.phase === 'abandoned') {
        return { phase: 'planning', plan: null }
      }
      return 'invalid-phase'
    case 'propose':
      return {
        phase: 'review',
        plan: Object.freeze({
          revision: command.operationId,
          proposedBy: command.actor,
          content: command.content,
        }),
      }
    case 'approve':
    case 'reject':
      if (state.plan?.revision !== command.revision) return 'stale-revision'
      if (state.phase !== 'review') return 'invalid-phase'
      if (command.type === 'approve') return { phase: 'approved', plan: state.plan }
      return {
        phase: 'rejected',
        plan: state.plan,
        ...(command.feedback !== undefined ? { feedback: command.feedback } : {}),
      }
    case 'abandon':
      if (state.phase === 'idle' || state.phase === 'ended' || state.phase === 'abandoned') {
        return 'invalid-phase'
      }
      return { phase: 'abandoned', plan: state.plan }
    case 'end':
      if (state.phase !== 'approved') return 'invalid-phase'
      return { phase: 'ended', plan: state.plan }
  }
}

function decide(
  state: SessionPlanState,
  command: PlanCommand,
  operations: ReadonlyMap<string, RecordedOperation>,
  input: string,
): PlanTransition {
  if (command.sessionId !== state.sessionId) return { kind: 'rejected', reason: 'session-mismatch' }

  const previous = operations.get(command.operationId)
  if (previous) {
    if (previous.input === input) return { kind: 'duplicate', version: previous.version }
    return { kind: 'rejected', reason: 'operation-conflict' }
  }

  if (command.actor !== 'operator' && command.type !== 'begin' && command.type !== 'propose') {
    return { kind: 'rejected', reason: 'operator-required' }
  }
  if (command.expectedVersion !== state.version) return { kind: 'rejected', reason: 'stale-version' }
  if (state.version === Number.MAX_SAFE_INTEGER) return { kind: 'rejected', reason: 'version-exhausted' }

  const next = changeLifecycle(state, command)
  if (typeof next === 'string') return { kind: 'rejected', reason: next }

  const version = state.version + 1
  return {
    kind: 'applied',
    state: Object.freeze({ sessionId: state.sessionId, version, ...next }),
    event: Object.freeze({ schemaVersion: 1, version, command }),
  }
}

/** Propose the next journal record from a state returned by this package. */
export function transitionSessionPlan(state: SessionPlanState, input: PlanCommand): PlanTransition {
  const operations = operationsByState.get(state)
  if (!operations) throw new TypeError('Expected a session plan state returned by this package')

  const command = readCommand(input)
  if (!command) return { kind: 'rejected', reason: 'invalid-command' }

  const signature = JSON.stringify(command)
  const result = decide(state, command, operations, signature)
  if (result.kind === 'applied') {
    const next = new Map(operations)
    next.set(command.operationId, { input: signature, version: result.event.version })
    operationsByState.set(result.state, next)
  }
  return result
}

/** Restore a session from its ordered JSON records, or initialize an empty session. */
export function replaySessionPlan(sessionId: string, events: Iterable<unknown> = []): SessionPlanState {
  if (!isText(sessionId)) throw new TypeError('Expected a nonblank session ID')

  let state: SessionPlanState = Object.freeze({ sessionId, version: 0, phase: 'idle', plan: null })
  const operations = new Map<string, RecordedOperation>()
  let index = 0
  for (const record of events) {
    index += 1
    if (
      !isRecord(record) ||
      !hasKeys(record, ['schemaVersion', 'version', 'command']) ||
      record.schemaVersion !== 1 ||
      !isVersion(record.version) ||
      record.version === 0
    ) {
      throw new Error(`Invalid session plan event at record ${index}: invalid event envelope`)
    }

    const command = readCommand(record.command)
    if (!command) throw new Error(`Invalid session plan event at record ${index}: invalid command`)

    const input = JSON.stringify(command)
    const result = decide(state, command, operations, input)
    if (result.kind === 'rejected') {
      throw new Error(`Invalid session plan event at record ${index}: ${result.reason}`)
    }

    const version = result.kind === 'applied' ? result.event.version : result.version
    if (record.version !== version) {
      throw new Error(`Invalid session plan event at record ${index}: expected version ${version}`)
    }

    if (result.kind === 'applied') {
      state = result.state
      operations.set(command.operationId, { input, version })
    }
  }

  operationsByState.set(state, operations)
  return state
}

/** Whether the current plan phase calls for read-only turns. */
export function isSessionPlanReadOnly(state: SessionPlanState): boolean {
  return state.phase === 'planning' || state.phase === 'review' || state.phase === 'rejected'
}
