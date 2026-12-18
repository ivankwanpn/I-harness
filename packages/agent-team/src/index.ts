import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { fileKey, id, list, paths, readPlan, record, text } from './plan.ts'
import type { TeamPermission, TeamPlan, TeamPolicy, TeamTask } from './plan.ts'

export { buildTeamHandoff, parseTeamVerdict } from './handoff.ts'
export type { TeamPermission, TeamPlan, TeamPolicy, TeamTask } from './plan.ts'
export {
  createTeamBoard,
  getTeamBoardTask,
  listTeamBoardTasks,
  replayTeamBoard,
  TEAM_BOARD_DEFAULT_MAX_TASKS,
  TEAM_BOARD_DETAILS_MAX_LENGTH,
  TEAM_BOARD_TITLE_MAX_LENGTH,
  transitionTeamBoard,
} from './board.ts'
export type {
  ClaimTeamBoardCommand,
  CompleteTeamBoardCommand,
  CreateTeamBoardCommand,
  DeleteTeamBoardCommand,
  EditTeamBoardCommand,
  ReassignTeamBoardCommand,
  ReleaseTeamBoardCommand,
  ReopenTeamBoardCommand,
  SetTeamBoardDependenciesCommand,
  TeamBoardActor,
  TeamBoardApplied,
  TeamBoardCommand,
  TeamBoardEvent,
  TeamBoardOptions,
  TeamBoardRejected,
  TeamBoardRejectionCode,
  TeamBoardState,
  TeamBoardStatus,
  TeamBoardTask,
  TeamBoardTaskView,
  TeamBoardTransition,
} from './board.ts'

const outcomes = ['completed', 'failed', 'partial', 'stopped', 'cancelled', 'unknown', 'rejected'] as const
export interface TeamReceipt {
  readonly type: 'receipt'
  readonly operationId: string
  readonly status: (typeof outcomes)[number]
  /** Host reference to the Job receipt, proposal or review. */
  readonly evidence?: string
  readonly proposedFiles?: readonly string[]
  readonly approved?: true
}

export type TeamCommand =
  | TeamPlan
  | { readonly type: 'claim'; readonly operationId: string; readonly workerId: string }
  | TeamReceipt
  | { readonly type: 'retry'; readonly operationId: string; readonly diagnosis?: string }
  | {
      readonly type: 'retarget'
      readonly role: string
      readonly operationIds: readonly string[]
      readonly fingerprint: string
      readonly diagnosis?: string
    }
  | { readonly type: 'cancel' }

export interface TeamEvent {
  readonly version: 1
  readonly teamId: string
  readonly revision: number
  readonly command: TeamCommand
}

export interface TeamTaskState extends Required<TeamTask> {
  readonly permission: TeamPermission
  readonly attempt: number
  readonly operationId: string
  readonly status: 'pending' | 'claimed' | TeamReceipt['status']
  /** One authenticated worker per claim, in attempt order. */
  readonly workers: readonly string[]
  readonly receipt: TeamReceipt | null
  readonly failures: number
  readonly needsDiagnosis: boolean
  readonly diagnosis: string | null
}

export interface TeamState {
  readonly teamId: string
  readonly revision: number
  readonly phase: 'idle' | 'active' | 'blocked' | 'completed' | 'cancelled'
  readonly policy: TeamPolicy | null
  readonly tasks: readonly TeamTaskState[]
}

export type TeamTransition =
  | {
      readonly kind: 'applied'
      readonly event: TeamEvent
      readonly state: TeamState
      readonly claim: TeamTaskState | null
    }
  | { readonly kind: 'ignored'; readonly reason: 'stale-receipt' | 'already-cancelled' }
  | {
      readonly kind: 'rejected'
      readonly reason:
        | 'invalid-command'
        | 'invalid-plan'
        | 'invalid-phase'
        | 'not-ready'
        | 'not-independent'
        | 'invalid-result'
        | 'diagnosis-required'
    }

function readCommand(input: unknown): TeamCommand | undefined {
  if (!record(input)) return
  const { type, operationId } = input
  if (type === 'start') return readPlan(input)
  if (type === 'cancel' && record(input, ['type'])) return Object.freeze({ type })
  if (type === 'retarget') {
    const { role, operationIds, fingerprint, diagnosis } = input
    if (
      !record(input, ['type', 'role', 'operationIds', 'fingerprint', 'diagnosis']) ||
      !id(role) ||
      !id(fingerprint) ||
      !list(operationIds) ||
      !operationIds.length ||
      !operationIds.every(id) ||
      new Set(operationIds).size !== operationIds.length ||
      (diagnosis !== undefined && !text(diagnosis))
    )
      return
    return Object.freeze({
      type,
      role,
      operationIds: Object.freeze([...operationIds]),
      fingerprint,
      ...(diagnosis !== undefined && { diagnosis }),
    })
  }
  if (!id(operationId)) return
  if (type === 'claim' && record(input, ['type', 'operationId', 'workerId']) && id(input.workerId))
    return Object.freeze({ type, operationId, workerId: input.workerId })
  if (
    type === 'retry' &&
    record(input, ['type', 'operationId', 'diagnosis']) &&
    (input.diagnosis === undefined || text(input.diagnosis))
  )
    return Object.freeze({
      type,
      operationId,
      ...(input.diagnosis !== undefined && { diagnosis: input.diagnosis }),
    })
  if (
    type !== 'receipt' ||
    !record(input, ['type', 'operationId', 'status', 'evidence', 'proposedFiles', 'approved'])
  )
    return
  const { evidence, proposedFiles, approved } = input
  const status = outcomes.find((value) => value === input.status)
  if (
    !status ||
    (evidence !== undefined && !text(evidence)) ||
    (approved !== undefined && approved !== true) ||
    (proposedFiles !== undefined && !paths(proposedFiles))
  )
    return
  return Object.freeze({
    type,
    operationId,
    status,
    ...(evidence !== undefined && { evidence }),
    ...(approved && { approved: true as const }),
    ...(proposedFiles && { proposedFiles: Object.freeze([...proposedFiles]) }),
  })
}

function operation(teamId: string, task: Required<TeamTask>, attempt: number) {
  const identity = ['agent-team/v1', teamId, task.scope, task.fingerprint, task.id, attempt]
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex')
}

function initialTasks(teamId: string, plan: TeamPlan): TeamTaskState[] {
  return plan.tasks.map((task) => {
    const bound = {
      ...task,
      scope: task.scope ?? plan.scope!,
      fingerprint: task.fingerprint ?? plan.fingerprint!,
    }
    return Object.freeze({
      ...bound,
      permission: plan.roles[task.role]!,
      attempt: 1,
      operationId: operation(teamId, bound, 1),
      status: 'pending',
      workers: Object.freeze([]),
      receipt: null,
      failures: 0,
      needsDiagnosis: false,
      diagnosis: null,
    })
  })
}

// Unknown work retains its seat and proposed paths until the host reconciles the same Job.
function batch(tasks: readonly TeamTaskState[], limit: number): TeamTaskState[] {
  const done = new Set<string>()
  const busy = new Set<string>()
  const reserve = (task: TeamTaskState) => {
    limit--
    if (task.permission === 'propose') for (const file of task.files) busy.add(fileKey(file))
  }
  for (const task of tasks) {
    if (task.status === 'completed') done.add(task.id)
    if (task.status === 'claimed' || task.status === 'unknown') reserve(task)
  }
  const ready: TeamTaskState[] = []
  for (const task of tasks) {
    if (limit <= 0) break
    if (task.status !== 'pending' || !task.dependsOn.every((key) => done.has(key))) continue
    if (task.permission === 'propose' && task.files.some((file) => busy.has(fileKey(file)))) continue
    reserve(task)
    ready.push(task)
  }
  return ready
}

/** Pure preview. Only a newly committed claim may start a Job. */
export function readyTasks(state: TeamState): readonly TeamTaskState[] {
  return Object.freeze(state.phase === 'active' ? batch(state.tasks, state.policy!.concurrency) : [])
}

function validResult(task: TeamTaskState, result: TeamReceipt): boolean {
  const complete = result.status === 'completed'
  const output = complete || result.status === 'partial'
  const review = task.permission === 'review'
  if ((output || (review && result.status === 'rejected')) && !result.evidence) return false
  if ((result.approved === true) !== (complete && review)) return false
  const files = result.proposedFiles
  if (output && task.permission === 'propose')
    return files !== undefined && files.length > 0 && files.every((file) => task.files.includes(file))
  return files === undefined
}

const projections = new WeakSet<TeamState>()

function snapshot(state: TeamState): TeamState {
  projections.add(state)
  return Object.freeze(state)
}

function apply(
  state: TeamState,
  command: TeamCommand,
  tasks: TeamTaskState[],
  claim: TeamTaskState | null = null,
): TeamTransition {
  const policy = command.type === 'start' ? command.policy : state.policy!
  const revision = state.revision + 1
  const event = Object.freeze({ version: 1, teamId: state.teamId, revision, command })
  const phase =
    command.type === 'cancel'
      ? 'cancelled'
      : tasks.every((task) => task.status === 'completed')
        ? 'completed'
        : tasks.some((task) => task.status === 'claimed') || batch(tasks, policy.concurrency).length
          ? 'active'
          : 'blocked'
  const next = snapshot({ teamId: state.teamId, revision, phase, policy, tasks: Object.freeze(tasks) })
  return { kind: 'applied', event, state: next, claim }
}

// Only pending bindings can change within an attempt. Replay rebuilds this history per
// immutable task, so branching from an earlier projection cannot invalidate its IDs.
const superseded = new WeakMap<TeamTaskState, readonly string[]>()

function prepareAttempts(
  state: TeamState,
  command: Extract<TeamCommand, { type: 'retry' | 'retarget' }>,
): TeamTransition {
  const retarget = command.type === 'retarget'
  const remaining = new Set(retarget ? command.operationIds : [command.operationId])
  const tasks = state.tasks.slice()
  for (const [index, task] of state.tasks.entries()) {
    if (!remaining.delete(task.operationId)) continue
    if (retarget && (task.role !== command.role || task.fingerprint === command.fingerprint))
      return { kind: 'rejected', reason: 'invalid-phase' }
    const bound = retarget ? { ...task, fingerprint: command.fingerprint } : task
    if (retarget && task.status === 'pending') {
      const operationId = operation(state.teamId, bound, task.attempt)
      const prior = superseded.get(task) ?? []
      if (prior.includes(operationId)) return { kind: 'rejected', reason: 'invalid-phase' }
      const next = Object.freeze({ ...bound, operationId })
      superseded.set(next, [...prior, task.operationId])
      tasks[index] = next
      continue
    }

    if (task.status !== 'failed' && task.status !== 'partial' && task.status !== 'stopped')
      return { kind: 'rejected', reason: 'invalid-phase' }
    if (task.needsDiagnosis && !command.diagnosis) return { kind: 'rejected', reason: 'diagnosis-required' }
    const attempt = task.attempt + 1
    tasks[index] = Object.freeze({
      ...bound,
      attempt,
      operationId: operation(state.teamId, bound, attempt),
      status: 'pending',
      receipt: null,
      failures: command.diagnosis ? 0 : task.failures,
      needsDiagnosis: false,
      diagnosis: command.diagnosis ?? (retarget ? task.diagnosis : null),
    })
  }
  if (remaining.size) return { kind: 'rejected', reason: 'invalid-phase' }
  return apply(state, command, tasks)
}

function decide(state: TeamState, command: TeamCommand): TeamTransition {
  const { teamId, phase, tasks, policy } = state
  const closed = phase === 'completed' || phase === 'cancelled' || phase === 'idle'
  if (command.type === 'start') {
    if (phase !== 'idle') return { kind: 'rejected', reason: 'invalid-phase' }
    return apply(state, command, initialTasks(teamId, command))
  }
  if (command.type === 'cancel') {
    if (phase === 'cancelled') return { kind: 'ignored', reason: 'already-cancelled' }
    if (closed) return { kind: 'rejected', reason: 'invalid-phase' }
    return apply(
      state,
      command,
      tasks.map((task) =>
        task.status === 'pending' || task.status === 'claimed'
          ? Object.freeze({ ...task, status: 'cancelled' })
          : task,
      ),
    )
  }
  if (command.type === 'retry' || command.type === 'retarget') {
    if (closed) return { kind: 'rejected', reason: 'invalid-phase' }
    return prepareAttempts(state, command)
  }

  const task = tasks.find((item) => item.operationId === command.operationId)
  function update(next: TeamTaskState) {
    Object.freeze(next)
    return apply(
      state,
      command,
      tasks.map((item) => (item === task ? next : item)),
      command.type === 'claim' ? next : null,
    )
  }

  if (command.type === 'receipt') {
    if (
      closed ||
      !task ||
      (task.status !== 'claimed' && task.status !== 'unknown') ||
      (task.status === 'unknown' && command.status === 'unknown')
    )
      return { kind: 'ignored', reason: 'stale-receipt' }
    if (!validResult(task, command)) return { kind: 'rejected', reason: 'invalid-result' }
    const failed = command.status === 'failed' || command.status === 'partial'
    const failures = failed ? task.failures + 1 : task.failures
    const threshold = policy!.diagnosisAfter
    return update({
      ...task,
      receipt: command,
      status: command.status,
      failures,
      needsDiagnosis: failed && threshold !== undefined && failures >= threshold,
    })
  }

  if (closed || !task) return { kind: 'rejected', reason: 'invalid-phase' }
  if (!readyTasks(state).includes(task)) return { kind: 'rejected', reason: 'not-ready' }
  // Reassigning an attempt must not turn an earlier contributor into an independent reviewer.
  const review = task.permission === 'review'
  const conflict = tasks.some(
    (other) =>
      other.workers.includes(command.workerId) &&
      (review !== (other.permission === 'review') || (review && task.dependsOn.includes(other.id))),
  )
  if (conflict) return { kind: 'rejected', reason: 'not-independent' }
  return update({ ...task, status: 'claimed', workers: Object.freeze([...task.workers, command.workerId]) })
}

/** Append only an applied event, conditionally on the prior revision, before using its claim. */
export function transitionTeam(state: TeamState, command: TeamCommand): TeamTransition
export function transitionTeam(state: TeamState, input: unknown): TeamTransition {
  if (!projections.has(state)) throw new TypeError('Expected a team projection')
  const command = readCommand(input)
  if (!command)
    return {
      kind: 'rejected',
      reason: record(input) && input.type === 'start' ? 'invalid-plan' : 'invalid-command',
    }
  return decide(state, command)
}

/** Validate ordered host events and rebuild data only. Never returns a dispatch. */
export function replayTeam(teamId: string, events: readonly unknown[] = []): TeamState {
  if (!id(teamId) || !list(events)) throw new TypeError('Invalid team journal')
  let state = snapshot({ teamId, revision: 0, phase: 'idle', policy: null, tasks: Object.freeze([]) })
  const applied: TeamCommand[] = []
  for (const event of events) {
    if (
      !record(event, ['version', 'teamId', 'revision', 'command']) ||
      event.version !== 1 ||
      event.teamId !== teamId ||
      typeof event.revision !== 'number' ||
      !Number.isSafeInteger(event.revision) ||
      event.revision < 1 ||
      event.revision > state.revision + 1
    )
      throw new TypeError('Invalid team event')
    const command = readCommand(event.command)
    if (command && isDeepStrictEqual(command, applied[event.revision - 1])) continue
    const result = command && decide(state, command)
    if (result?.kind !== 'applied' || result.event.revision !== event.revision)
      throw new TypeError('Inconsistent team history')
    applied.push(result.event.command)
    state = result.state
  }
  return state
}
