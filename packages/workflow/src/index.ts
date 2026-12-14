import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { isProxy } from 'node:util/types'

export interface WorkflowStep {
  readonly name: string
  readonly text: string
}

export interface WorkflowDefinition {
  readonly name: string
  readonly steps: readonly WorkflowStep[]
}

export interface WorkflowScope {
  readonly sessionId: string
  readonly birth: string
  readonly runId: string
}

export interface WorkflowRef extends WorkflowScope {
  readonly revision: number
}

export interface WorkflowInput extends WorkflowStep {
  readonly inputId: string
  readonly stepIndex: number
  readonly attempt: number
}

const outcomes = ['completed', 'interrupted', 'failed', 'stopped', 'cancelled', 'rejected'] as const
export type WorkflowOutcome = (typeof outcomes)[number]

export type WorkflowCommand = { readonly expected: WorkflowRef } & (
  | { readonly type: 'start'; readonly definition: WorkflowDefinition }
  | { readonly type: 'continue' | 'retry' | 'cancel' }
  | {
      readonly type: 'receipt'
      readonly inputId: string
      readonly text: string
      readonly status: WorkflowOutcome | 'queued' | 'started'
    }
)

export interface WorkflowEvent {
  readonly version: 1
  readonly revision: number
  readonly command: WorkflowCommand
}

export type WorkflowState = {
  readonly ref: WorkflowRef
  readonly completed: number
} & (
  | { readonly phase: 'idle'; readonly definition: null; readonly latest: null }
  | {
      readonly phase: 'waiting' | 'ready' | 'blocked' | 'completed' | 'cancelled'
      readonly definition: WorkflowDefinition
      /** Last reservation and known outcome. Reading it never authorizes admission. */
      readonly latest: WorkflowInput & { readonly status: 'pending' | WorkflowOutcome }
    }
)

export type WorkflowTransition =
  | {
      readonly kind: 'applied'
      readonly event: WorkflowEvent
      readonly state: WorkflowState
      readonly input: WorkflowInput | null
    }
  | { readonly kind: 'ignored'; readonly reason: 'unmatched-receipt' | 'not-terminal' }
  | {
      readonly kind: 'rejected'
      readonly reason: 'invalid-command' | 'stale-ref' | 'invalid-phase' | 'text-mismatch'
    }

const states = new WeakSet<WorkflowState>()
const scopeKeys = ['sessionId', 'birth', 'runId']

function outcome(value: unknown): value is WorkflowOutcome {
  return outcomes.some((item) => item === value)
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && value.trim().length > 0
}

function revision(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

// Check descriptors before reading any caller-owned field, including array elements.
function dataField(value: object, key: string) {
  const field = Object.getOwnPropertyDescriptor(value, key)
  return field?.enumerable && Object.hasOwn(field, 'value')
}

function record(value: unknown, ...keys: string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || isProxy(value)) return false
  const proto = Object.getPrototypeOf(value)
  return (
    (proto === Object.prototype || proto === null) &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every((key) => dataField(value, key))
  )
}

function list(value: unknown): value is readonly unknown[] {
  if (
    isProxy(value) ||
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    Reflect.ownKeys(value).length !== value.length + 1
  )
    return false
  for (let i = 0; i < value.length; i++) if (!dataField(value, String(i))) return false
  return true
}

function definition(value: unknown): WorkflowDefinition | undefined {
  if (!record(value, 'name', 'steps') || !text(value.name) || !list(value.steps) || !value.steps.length)
    return
  const steps: WorkflowStep[] = []
  for (const step of value.steps) {
    if (!record(step, 'name', 'text') || !text(step.name) || !text(step.text)) return
    steps.push(Object.freeze({ name: step.name, text: step.text }))
  }
  return Object.freeze({ name: value.name, steps: Object.freeze(steps) })
}

function readCommand(value: unknown): WorkflowCommand | undefined {
  if (!value || typeof value !== 'object' || isProxy(value)) return
  const type: unknown = Object.getOwnPropertyDescriptor(value, 'type')?.value
  const extra = type === 'start' ? ['definition'] : type === 'receipt' ? ['inputId', 'text', 'status'] : []
  if (!record(value, 'type', 'expected', ...extra) || !record(value.expected, ...scopeKeys, 'revision'))
    return
  const { sessionId, birth, runId, revision: rev } = value.expected
  if (!text(sessionId) || !text(birth) || !text(runId) || !revision(rev)) return
  const expected = Object.freeze({ sessionId, birth, runId, revision: rev })
  if (type === 'start') {
    const plan = definition(value.definition)
    if (plan) return Object.freeze({ type, expected, definition: plan })
  } else if (type === 'continue' || type === 'retry' || type === 'cancel') {
    return Object.freeze({ type, expected })
  } else if (type === 'receipt') {
    const { inputId, text: body, status } = value
    if (!text(inputId) || !text(body)) return
    if (status === 'queued' || status === 'started' || outcome(status)) {
      return Object.freeze({ type, expected, inputId, text: body, status })
    }
  }
}

function snapshot(state: WorkflowState): WorkflowState {
  states.add(state)
  return Object.freeze(state)
}

function reserve(ref: WorkflowRef, step: WorkflowStep, stepIndex: number, attempt: number): WorkflowInput {
  const key = JSON.stringify([ref.sessionId, ref.birth, ref.runId, stepIndex, attempt])
  const inputId = 'workflow:' + createHash('sha256').update('ih-neo/workflow/v1\0').update(key).digest('hex')
  return Object.freeze({ ...step, stepIndex, attempt, inputId })
}

function decide(state: WorkflowState, command: WorkflowCommand): WorkflowTransition {
  const { ref, phase, latest } = state
  const { expected, type } = command
  if (expected.sessionId !== ref.sessionId || expected.birth !== ref.birth || expected.runId !== ref.runId)
    return { kind: 'rejected', reason: 'stale-ref' }
  if (expected.revision !== ref.revision) {
    if (type === 'receipt' && expected.revision < ref.revision)
      return { kind: 'ignored', reason: 'unmatched-receipt' }
    return { kind: 'rejected', reason: 'stale-ref' }
  }

  const next = Object.freeze({ ...ref, revision: ref.revision + 1 })
  const event: WorkflowEvent = Object.freeze({ version: 1, revision: next.revision, command })
  if (type === 'receipt') {
    if (phase !== 'waiting' || latest.inputId !== command.inputId)
      return { kind: 'ignored', reason: 'unmatched-receipt' }
    if (command.text !== latest.text) return { kind: 'rejected', reason: 'text-mismatch' }
    const { status } = command
    if (status === 'queued' || status === 'started') return { kind: 'ignored', reason: 'not-terminal' }
    const completed = state.completed + (status === 'completed' ? 1 : 0)
    const finished = completed === state.definition.steps.length
    const settled = snapshot({
      ref: next,
      phase: status !== 'completed' ? 'blocked' : finished ? 'completed' : 'ready',
      definition: state.definition,
      completed,
      latest: Object.freeze({ ...latest, status }),
    })
    return { kind: 'applied', event, state: settled, input: null }
  }

  if (type === 'cancel' && (phase === 'waiting' || phase === 'ready' || phase === 'blocked')) {
    const cancelled = snapshot({ ...state, ref: next, phase: 'cancelled' })
    return { kind: 'applied', event, state: cancelled, input: null }
  }

  let plan: WorkflowDefinition
  let attempt = 1
  if (type === 'start' && phase === 'idle') plan = command.definition
  else if (type === 'continue' && phase === 'ready') plan = state.definition
  else if (type === 'retry' && phase === 'blocked') {
    plan = state.definition
    attempt = latest.attempt + 1
  } else return { kind: 'rejected', reason: 'invalid-phase' }

  const input = reserve(ref, plan.steps[state.completed]!, state.completed, attempt)
  const waiting = snapshot({
    ref: next,
    phase: 'waiting',
    definition: plan,
    completed: state.completed,
    latest: Object.freeze({ ...input, status: 'pending' }),
  })
  return { kind: 'applied', event, state: waiting, input }
}

/** Commit the event against state.ref before using a proposed input. */
export function transitionWorkflow(state: WorkflowState, input: WorkflowCommand): WorkflowTransition {
  if (!states.has(state)) throw new TypeError('Expected a workflow projection')
  const command = readCommand(input)
  return command ? decide(state, command) : { kind: 'rejected', reason: 'invalid-command' }
}

/** Restore one run from ordered JSON events. Overlapping delivery of identical records is safe. */
export function replayWorkflow(scope: WorkflowScope, events: readonly unknown[] = []): WorkflowState {
  if (!record(scope, ...scopeKeys) || !text(scope.sessionId) || !text(scope.birth) || !text(scope.runId))
    throw new TypeError('Invalid workflow scope')
  if (!list(events)) throw new TypeError('Invalid workflow journal')
  let state = snapshot({
    ref: Object.freeze({ ...scope, revision: 0 }),
    phase: 'idle',
    definition: null,
    completed: 0,
    latest: null,
  })
  const applied: WorkflowCommand[] = []
  for (const [index, event] of events.entries()) {
    if (!record(event, 'version', 'revision', 'command') || event.version !== 1 || !revision(event.revision))
      throw new TypeError(`Invalid workflow event at record ${index + 1}`)
    const command = readCommand(event.command)
    if (
      command &&
      event.revision <= applied.length &&
      isDeepStrictEqual(command, applied[event.revision - 1])
    )
      continue
    const result = command && decide(state, command)
    if (result?.kind !== 'applied' || result.event.revision !== event.revision)
      throw new TypeError(`Inconsistent workflow history at record ${index + 1}`)
    applied.push(result.event.command)
    state = result.state
  }
  return state
}
