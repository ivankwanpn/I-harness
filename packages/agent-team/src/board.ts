import { isDeepStrictEqual } from 'node:util'
import { isProxy } from 'node:util/types'

/** Default maximum number of non-deleted tasks on one live team board. */
export const TEAM_BOARD_DEFAULT_MAX_TASKS = 256
/** Maximum trimmed title length in UTF-16 code units. */
export const TEAM_BOARD_TITLE_MAX_LENGTH = 200
/** Maximum trimmed details length in UTF-16 code units. */
export const TEAM_BOARD_DETAILS_MAX_LENGTH = 16_384

export type TeamBoardStatus = 'pending' | 'in_progress' | 'completed' | 'deleted'

/**
 * Host-authenticated identity supplied on every mutating command. The host
 * derives this object from the live agent tree; the pure board only enforces
 * structural authority (owner, lead, and assignee identity shape).
 */
export interface TeamBoardActor {
  readonly id: string
  readonly name?: string
  readonly lead?: boolean
}

export interface TeamBoardOptions {
  /** Positive safe integer; defaults to 256 and counts only non-deleted tasks. */
  readonly maxTasks?: number
}

/** Immutable durable task snapshot. Deleted tasks remain as tombstones here. */
export interface TeamBoardTask {
  readonly id: string
  /** Monotonic per-task revision; starts at 1. */
  readonly revision: number
  readonly title: string
  readonly details?: string
  readonly status: TeamBoardStatus
  readonly blockedBy: readonly string[]
  readonly writeScopes: readonly string[]
  readonly ownerId?: string
  /** Display metadata captured at claim or reassignment; never edited separately. */
  readonly ownerName?: string
}

/** Derived task view; never grants write access or blocks a command. */
export interface TeamBoardTaskView extends TeamBoardTask {
  /** True only for a pending task whose dependencies are all completed. */
  readonly ready: boolean
  readonly writeScopeWarnings: readonly string[]
}

/** Immutable shared-board projection. `tasks` is in creation order and includes tombstones. */
export interface TeamBoardState {
  readonly version: 1
  /** Monotonic board revision; equals the number of applied events. */
  readonly revision: number
  readonly nextTaskNumber: number
  readonly maxTasks: number
  readonly tasks: readonly TeamBoardTask[]
}

interface TeamBoardCommandBase {
  readonly actor: TeamBoardActor
  /** Compare-and-set precondition for the board. */
  readonly expectedRevision: number
}

interface TeamBoardTaskCommandBase extends TeamBoardCommandBase {
  readonly taskId: string
  /** Compare-and-set precondition for the target task. */
  readonly expectedTaskRevision: number
}

export interface CreateTeamBoardCommand extends TeamBoardCommandBase {
  readonly type: 'create'
  readonly title: string
  readonly details?: string
  readonly blockedBy?: readonly string[]
  readonly writeScopes?: readonly string[]
}

export interface ClaimTeamBoardCommand extends TeamBoardTaskCommandBase {
  readonly type: 'claim'
}

export interface ReleaseTeamBoardCommand extends TeamBoardTaskCommandBase {
  readonly type: 'release'
}

export interface EditTeamBoardCommand extends TeamBoardTaskCommandBase {
  readonly type: 'edit'
  readonly title?: string
  readonly details?: string | null
  readonly writeScopes?: readonly string[]
}

export interface SetTeamBoardDependenciesCommand extends TeamBoardTaskCommandBase {
  readonly type: 'setDependencies'
  readonly blockedBy: readonly string[]
}

export interface CompleteTeamBoardCommand extends TeamBoardTaskCommandBase {
  readonly type: 'complete'
}

export interface ReopenTeamBoardCommand extends TeamBoardTaskCommandBase {
  readonly type: 'reopen'
}

export interface ReassignTeamBoardCommand extends TeamBoardTaskCommandBase {
  readonly type: 'reassign'
  /** Host-resolved live member identity; only the lead actor may issue this command. */
  readonly assignee: TeamBoardActor
}

export interface DeleteTeamBoardCommand extends TeamBoardTaskCommandBase {
  readonly type: 'delete'
}

export type TeamBoardCommand =
  | CreateTeamBoardCommand
  | ClaimTeamBoardCommand
  | ReleaseTeamBoardCommand
  | EditTeamBoardCommand
  | SetTeamBoardDependenciesCommand
  | CompleteTeamBoardCommand
  | ReopenTeamBoardCommand
  | ReassignTeamBoardCommand
  | DeleteTeamBoardCommand

/** Canonical immutable event; `revision` is the resulting board revision. */
export interface TeamBoardEvent {
  readonly version: 1
  readonly revision: number
  readonly command: TeamBoardCommand
}

export type TeamBoardRejectionCode =
  | 'invalid-command'
  | 'invalid-actor'
  | 'invalid-assignee'
  | 'invalid-title'
  | 'invalid-details'
  | 'invalid-write-scope'
  | 'invalid-dependency'
  | 'task-not-found'
  | 'stale-revision'
  | 'stale-task-revision'
  | 'task-deleted'
  | 'task-limit'
  | 'task-id-exhausted'
  | 'unauthorized'
  | 'lead-required'
  | 'already-claimed'
  | 'invalid-transition'
  | 'not-ready'
  | 'has-dependents'
  | 'missing-dependency'
  | 'deleted-dependency'
  | 'duplicate-dependency'
  | 'self-dependency'
  | 'dependency-cycle'

export interface TeamBoardRejected {
  readonly kind: 'rejected'
  readonly code: TeamBoardRejectionCode
  readonly reason: string
}

export interface TeamBoardApplied {
  readonly kind: 'applied'
  readonly event: TeamBoardEvent
  readonly state: TeamBoardState
  /** Derived view of the task created or changed by this command. */
  readonly task: TeamBoardTaskView
}

export type TeamBoardTransition = TeamBoardApplied | TeamBoardRejected

const boards = new WeakSet<TeamBoardState>()

// Read only plain JSON fields. Never invoke a getter while validating or replaying.
function data(object: object, key: string) {
  const field = Object.getOwnPropertyDescriptor(object, key)
  return field?.enumerable === true && Object.hasOwn(field, 'value') && field.value !== undefined
}

function record(value: unknown, keys?: readonly string[]): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || isProxy(value)) return false
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return false
  return Reflect.ownKeys(value).every(
    (key) => typeof key === 'string' && (!keys || keys.includes(key)) && data(value, key),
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
  for (let index = 0; index < value.length; index++) {
    if (!data(value, String(index))) return false
  }
  return true
}

function nonnegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function positiveSafeInteger(value: unknown): value is number {
  return nonnegativeSafeInteger(value) && value > 0
}

function identityText(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    value.trim() === value &&
    value.length > 0 &&
    !/[\x00-\x1f\x7f]/.test(value)
  )
}

function normalizedText(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string' || !value.isWellFormed()) return undefined
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > maxLength) return undefined
  return trimmed
}

function readActor(value: unknown): TeamBoardActor | undefined {
  if (!record(value, ['id', 'name', 'lead']) || !identityText(value.id)) return undefined
  if (value.name !== undefined && !identityText(value.name)) return undefined
  if (value.lead !== undefined && typeof value.lead !== 'boolean') return undefined
  return Object.freeze({
    id: value.id,
    ...(value.name !== undefined ? { name: value.name } : {}),
    ...(value.lead !== undefined ? { lead: value.lead } : {}),
  })
}

/**
 * Normalize one advisory workspace-relative path or prefix. Backslashes become
 * forward slashes; leading `./` segments and trailing slashes are removed.
 * Absolute paths, drive prefixes, empty/interior-empty, `.` or `..` segments,
 * controls, and non-strings are invalid. Paths are case-sensitive and Unicode
 * normalization is not applied.
 */
function normalizeWriteScope(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.isWellFormed() || /[\x00-\x1f\x7f]/.test(value)) return undefined
  let normalized = value.replaceAll('\\', '/')
  while (normalized.startsWith('./')) normalized = normalized.slice(2)
  normalized = normalized.replace(/\/+$/u, '')
  if (!normalized || normalized.startsWith('/') || /^[a-z]:/iu.test(normalized)) return undefined
  const segments = normalized.split('/')
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) return undefined
  return normalized
}

function readScopes(value: unknown): readonly string[] | undefined {
  if (!list(value)) return undefined
  const unique = new Set<string>()
  for (const item of value) {
    const scope = normalizeWriteScope(item)
    if (scope === undefined) return undefined
    unique.add(scope)
  }
  return Object.freeze([...unique])
}

function readIds(value: unknown): readonly string[] | undefined {
  if (!list(value) || !value.every(identityText)) return undefined
  return Object.freeze([...value])
}

function maxTasksOption(options: unknown): number {
  if (!record(options, ['maxTasks'])) throw new TypeError('Invalid team board options')
  const maxTasks = options.maxTasks ?? TEAM_BOARD_DEFAULT_MAX_TASKS
  if (!positiveSafeInteger(maxTasks)) throw new TypeError('Team board maxTasks must be a positive safe integer')
  return maxTasks
}

function snapshot(state: TeamBoardState): TeamBoardState {
  const frozen = Object.freeze(state)
  boards.add(frozen)
  return frozen
}

function rejected(code: TeamBoardRejectionCode, reason: string): TeamBoardRejected {
  return Object.freeze({ kind: 'rejected', code, reason })
}

type ParsedCommand =
  | { readonly ok: true; readonly command: TeamBoardCommand }
  | { readonly ok: false; readonly rejection: TeamBoardRejected }

function invalid(code: TeamBoardRejectionCode, reason: string): ParsedCommand {
  return { ok: false, rejection: rejected(code, reason) }
}

const taskKeys = ['type', 'actor', 'expectedRevision', 'taskId', 'expectedTaskRevision'] as const

function readCommand(input: unknown): ParsedCommand {
  if (!record(input) || typeof input.type !== 'string') return invalid('invalid-command', 'Malformed team board command')
  const type = input.type

  let keys: readonly string[]
  if (type === 'create')
    keys = ['type', 'actor', 'expectedRevision', 'title', 'details', 'blockedBy', 'writeScopes']
  else if (type === 'edit')
    keys = [...taskKeys, 'title', 'details', 'writeScopes']
  else if (type === 'setDependencies') keys = [...taskKeys, 'blockedBy']
  else if (type === 'reassign') keys = [...taskKeys, 'assignee']
  else if (type === 'claim' || type === 'release' || type === 'complete' || type === 'reopen' || type === 'delete')
    keys = taskKeys
  else return invalid('invalid-command', 'Unknown team board command type')

  if (!record(input, keys)) return invalid('invalid-command', `Malformed ${type} command`)
  const actor = readActor(input.actor)
  if (!actor) return invalid('invalid-actor', 'Command actor must be a valid host-authenticated identity')
  if (!nonnegativeSafeInteger(input.expectedRevision))
    return invalid('invalid-command', 'expectedRevision must be a non-negative safe integer')

  if (type === 'create') {
    const title = normalizedText(input.title, TEAM_BOARD_TITLE_MAX_LENGTH)
    if (title === undefined)
      return invalid('invalid-title', `title must be nonblank and at most ${TEAM_BOARD_TITLE_MAX_LENGTH} characters`)
    let details: string | undefined
    if (input.details !== undefined) {
      details = normalizedText(input.details, TEAM_BOARD_DETAILS_MAX_LENGTH)
      if (details === undefined)
        return invalid('invalid-details', `details must be nonblank and at most ${TEAM_BOARD_DETAILS_MAX_LENGTH} characters`)
    }
    let blockedBy: readonly string[]
    if (input.blockedBy === undefined) blockedBy = Object.freeze([])
    else {
      const ids = readIds(input.blockedBy)
      if (!ids) return invalid('invalid-dependency', 'blockedBy must be an array of task ids')
      blockedBy = ids
    }
    let writeScopes: readonly string[]
    if (input.writeScopes === undefined) writeScopes = Object.freeze([])
    else {
      const scopes = readScopes(input.writeScopes)
      if (!scopes) return invalid('invalid-write-scope', 'writeScopes must contain valid workspace-relative paths')
      writeScopes = scopes
    }
    const command: CreateTeamBoardCommand = Object.freeze({
      type: 'create',
      actor,
      expectedRevision: input.expectedRevision,
      title,
      ...(details !== undefined ? { details } : {}),
      blockedBy,
      writeScopes,
    })
    return { ok: true, command }
  }

  if (!identityText(input.taskId)) return invalid('invalid-command', 'taskId must be a nonblank task id')
  if (!positiveSafeInteger(input.expectedTaskRevision))
    return invalid('invalid-command', 'expectedTaskRevision must be a positive safe integer')
  const base = {
    actor,
    expectedRevision: input.expectedRevision,
    taskId: input.taskId,
    expectedTaskRevision: input.expectedTaskRevision,
  } as const

  if (type === 'claim') return { ok: true, command: Object.freeze({ ...base, type }) }
  if (type === 'release') return { ok: true, command: Object.freeze({ ...base, type }) }
  if (type === 'complete') return { ok: true, command: Object.freeze({ ...base, type }) }
  if (type === 'reopen') return { ok: true, command: Object.freeze({ ...base, type }) }
  if (type === 'delete') return { ok: true, command: Object.freeze({ ...base, type }) }

  if (type === 'edit') {
    if (input.title === undefined && input.details === undefined && input.writeScopes === undefined)
      return invalid('invalid-command', 'edit requires title, details, or writeScopes')
    let title: string | undefined
    if (input.title !== undefined) {
      title = normalizedText(input.title, TEAM_BOARD_TITLE_MAX_LENGTH)
      if (title === undefined)
        return invalid('invalid-title', `title must be nonblank and at most ${TEAM_BOARD_TITLE_MAX_LENGTH} characters`)
    }
    let details: string | null | undefined
    if (input.details !== undefined) {
      if (input.details === null) details = null
      else {
        details = normalizedText(input.details, TEAM_BOARD_DETAILS_MAX_LENGTH)
        if (details === undefined)
          return invalid('invalid-details', `details must be nonblank, null, or at most ${TEAM_BOARD_DETAILS_MAX_LENGTH} characters`)
      }
    }
    let writeScopes: readonly string[] | undefined
    if (input.writeScopes !== undefined) {
      writeScopes = readScopes(input.writeScopes)
      if (!writeScopes) return invalid('invalid-write-scope', 'writeScopes must contain valid workspace-relative paths')
    }
    const command: EditTeamBoardCommand = Object.freeze({
      ...base,
      type: 'edit',
      ...(title !== undefined ? { title } : {}),
      ...(details !== undefined ? { details } : {}),
      ...(writeScopes !== undefined ? { writeScopes } : {}),
    })
    return { ok: true, command }
  }

  if (type === 'setDependencies') {
    if (input.blockedBy === undefined)
      return invalid('invalid-command', 'setDependencies requires blockedBy')
    const blockedBy = readIds(input.blockedBy)
    if (!blockedBy) return invalid('invalid-dependency', 'blockedBy must be an array of task ids')
    const command: SetTeamBoardDependenciesCommand = Object.freeze({
      ...base,
      type: 'setDependencies',
      blockedBy,
    })
    return { ok: true, command }
  }

  const assignee = readActor(input.assignee)
  if (!assignee)
    return invalid('invalid-assignee', 'assignee must be a host-resolved member identity object, not an owner string')
  const command: ReassignTeamBoardCommand = Object.freeze({ ...base, type: 'reassign', assignee })
  return { ok: true, command }
}

function dependenciesComplete(tasks: readonly TeamBoardTask[], task: TeamBoardTask): boolean {
  return task.blockedBy.every((id) => tasks.find((candidate) => candidate.id === id)?.status === 'completed')
}

function dependsOnTask(tasks: readonly TeamBoardTask[], start: string, target: string): boolean {
  const byId = new Map(tasks.map((task) => [task.id, task]))
  const stack = [start]
  const seen = new Set<string>()
  while (stack.length) {
    const id = stack.pop()!
    if (seen.has(id)) continue
    seen.add(id)
    const task = byId.get(id)
    if (!task || task.status === 'deleted') continue
    for (const dependency of task.blockedBy) {
      if (dependency === target) return true
      if (!seen.has(dependency)) stack.push(dependency)
    }
  }
  return false
}

function dependencyProblem(
  state: TeamBoardState,
  self: string | undefined,
  blockedBy: readonly string[],
): TeamBoardRejected | undefined {
  const seen = new Set<string>()
  for (const dependency of blockedBy) {
    if (dependency === self)
      return rejected('self-dependency', `task "${self}" cannot depend on itself`)
    if (seen.has(dependency))
      return rejected('duplicate-dependency', `blockedBy repeats "${dependency}"`)
    seen.add(dependency)
    const target = state.tasks.find((task) => task.id === dependency)
    if (!target) return rejected('missing-dependency', `dependency "${dependency}" does not exist`)
    if (target.status === 'deleted')
      return rejected('deleted-dependency', `dependency "${dependency}" is deleted`)
  }
  if (self !== undefined) {
    for (const dependency of blockedBy) {
      if (dependsOnTask(state.tasks, dependency, self))
        return rejected('dependency-cycle', `adding "${dependency}" to "${self}" would create a dependency cycle`)
    }
  }
  return undefined
}

function scopesOverlap(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
}

function projectTask(tasks: readonly TeamBoardTask[], task: TeamBoardTask): TeamBoardTaskView {
  const warnings: string[] = []
  if (task.status === 'pending' || task.status === 'in_progress') {
    for (const other of tasks) {
      if (other.id === task.id || other.status !== 'in_progress') continue
      if (task.writeScopes.some((left) => other.writeScopes.some((right) => scopesOverlap(left, right))))
        warnings.push(`write scopes overlap with ${other.id}`)
    }
  }
  return Object.freeze({
    ...task,
    blockedBy: Object.freeze([...task.blockedBy]),
    writeScopes: Object.freeze([...task.writeScopes]),
    ready: task.status === 'pending' && dependenciesComplete(tasks, task),
    writeScopeWarnings: Object.freeze(warnings),
  })
}

function withoutOwner(task: TeamBoardTask): TeamBoardTask {
  const { ownerId: _ownerId, ownerName: _ownerName, ...rest } = task
  return rest
}

function ownerFields(identity: TeamBoardActor): { readonly ownerId: string; readonly ownerName?: string } {
  return {
    ownerId: identity.id,
    ...(identity.name !== undefined ? { ownerName: identity.name } : {}),
  }
}

function applied(
  state: TeamBoardState,
  command: TeamBoardCommand,
  tasks: readonly TeamBoardTask[],
  nextTaskNumber: number,
  changedId: string,
): TeamBoardApplied {
  const revision = state.revision + 1
  const event: TeamBoardEvent = Object.freeze({ version: 1, revision, command })
  const next = snapshot({
    version: 1,
    revision,
    nextTaskNumber,
    maxTasks: state.maxTasks,
    tasks: Object.freeze([...tasks]),
  })
  const changed = next.tasks.find((task) => task.id === changedId)!
  return Object.freeze({
    kind: 'applied',
    event,
    state: next,
    task: projectTask(next.tasks, changed),
  })
}

function nextRevision(task: TeamBoardTask): TeamBoardTask {
  return Object.freeze({ ...task, revision: task.revision + 1 })
}

function decide(state: TeamBoardState, command: TeamBoardCommand): TeamBoardTransition {
  if (command.expectedRevision !== state.revision)
    return rejected(
      'stale-revision',
      `stale board revision ${command.expectedRevision}; current revision is ${state.revision}`,
    )

  if (command.type === 'create') {
    const active = state.tasks.filter((task) => task.status !== 'deleted').length
    if (active >= state.maxTasks)
      return rejected('task-limit', `Team task limit ${state.maxTasks} reached`)
    const id = `task-${state.nextTaskNumber}`
    if (!positiveSafeInteger(state.nextTaskNumber) || state.tasks.some((task) => task.id === id))
      return rejected('task-id-exhausted', 'Team task id space exhausted')
    const blockedBy = command.blockedBy ?? []
    const writeScopes = command.writeScopes ?? []
    const problem = dependencyProblem(state, undefined, blockedBy)
    if (problem) return problem
    const task: TeamBoardTask = Object.freeze({
      id,
      revision: 1,
      title: command.title,
      ...(command.details !== undefined ? { details: command.details } : {}),
      status: 'pending',
      blockedBy: Object.freeze([...blockedBy]),
      writeScopes: Object.freeze([...writeScopes]),
    })
    const nextNumber =
      state.nextTaskNumber === Number.MAX_SAFE_INTEGER ? state.nextTaskNumber : state.nextTaskNumber + 1
    return applied(state, command, [...state.tasks, task], nextNumber, id)
  }

  const current = state.tasks.find((task) => task.id === command.taskId)
  if (!current) return rejected('task-not-found', `team task "${command.taskId}" not found`)
  if (current.revision !== command.expectedTaskRevision)
    return rejected(
      'stale-task-revision',
      `stale team task "${current.id}" revision ${command.expectedTaskRevision}; current revision is ${current.revision}`,
    )
  if (current.status === 'deleted')
    return rejected('task-deleted', `team task "${current.id}" is deleted`)

  const lead = command.actor.lead === true
  const owner = current.ownerId === command.actor.id
  const authorizeOwner = (): TeamBoardRejected | undefined => {
    if (!lead && !owner)
      return rejected('unauthorized', 'task mutation requires its owner or Team Lead')
    return undefined
  }
  const commit = (next: TeamBoardTask): TeamBoardApplied =>
    applied(
      state,
      command,
      state.tasks.map((task) => (task.id === current.id ? nextRevision(next) : task)),
      state.nextTaskNumber,
      current.id,
    )

  switch (command.type) {
    case 'claim': {
      if (current.ownerId !== undefined && current.ownerId !== command.actor.id)
        return rejected('already-claimed', `team task "${current.id}" is owned by another member`)
      if (current.status !== 'pending')
        return rejected('invalid-transition', `team task "${current.id}" is ${current.status}; claim requires pending`)
      if (!dependenciesComplete(state.tasks, current))
        return rejected('not-ready', `team task "${current.id}" has unfinished dependencies`)
      return commit({
        ...withoutOwner(current),
        status: 'in_progress',
        ...ownerFields(command.actor),
      })
    }
    case 'release': {
      const unauthorized = authorizeOwner()
      if (unauthorized) return unauthorized
      if (current.status !== 'in_progress')
        return rejected('invalid-transition', 'only an in-progress task can be released')
      return commit(withoutOwner({ ...current, status: 'pending' }))
    }
    case 'edit': {
      const unauthorized = authorizeOwner()
      if (unauthorized) return unauthorized
      let next: TeamBoardTask = current
      if (command.title !== undefined) next = { ...next, title: command.title }
      if (command.details === null) {
        const { details: _details, ...withoutDetails } = next
        next = withoutDetails
      } else if (command.details !== undefined) next = { ...next, details: command.details }
      if (command.writeScopes !== undefined)
        next = { ...next, writeScopes: Object.freeze([...command.writeScopes]) }
      return commit(next)
    }
    case 'setDependencies': {
      const unauthorized = authorizeOwner()
      if (unauthorized) return unauthorized
      const problem = dependencyProblem(state, current.id, command.blockedBy)
      if (problem) return problem
      return commit({ ...current, blockedBy: Object.freeze([...command.blockedBy]) })
    }
    case 'complete': {
      const unauthorized = authorizeOwner()
      if (unauthorized) return unauthorized
      if (current.status !== 'in_progress')
        return rejected('invalid-transition', 'only an in-progress task can be completed')
      if (!dependenciesComplete(state.tasks, current))
        return rejected('not-ready', `team task "${current.id}" has unfinished dependencies`)
      return commit({ ...current, status: 'completed' })
    }
    case 'reopen': {
      const unauthorized = authorizeOwner()
      if (unauthorized) return unauthorized
      if (current.status !== 'completed')
        return rejected('invalid-transition', 'only a completed task can be reopened')
      return commit(withoutOwner({ ...current, status: 'pending' }))
    }
    case 'reassign': {
      if (!lead) return rejected('lead-required', 'only the Team Lead can reassign tasks')
      if (current.status !== 'pending' && current.status !== 'in_progress')
        return rejected('invalid-transition', 'only a pending or in-progress task can be reassigned')
      if (!dependenciesComplete(state.tasks, current))
        return rejected('not-ready', `team task "${current.id}" is blocked by unfinished dependencies`)
      return commit({
        ...withoutOwner(current),
        status: 'in_progress',
        ...ownerFields(command.assignee),
      })
    }
    case 'delete': {
      const unauthorized = authorizeOwner()
      if (unauthorized) return unauthorized
      const dependent = state.tasks.find(
        (task) =>
          task.status !== 'deleted' &&
          task.id !== current.id &&
          task.blockedBy.includes(current.id),
      )
      if (dependent)
        return rejected('has-dependents', `team task "${current.id}" still blocks "${dependent.id}"`)
      return commit({ ...current, status: 'deleted' })
    }
  }
}

/** Create an empty immutable board projection. */
export function createTeamBoard(options: TeamBoardOptions = {}): TeamBoardState {
  const maxTasks = maxTasksOption(options)
  return snapshot({
    version: 1,
    revision: 0,
    nextTaskNumber: 1,
    maxTasks,
    tasks: Object.freeze([]),
  })
}

/**
 * Validate an ordered board journal and rebuild its projection. Exact duplicate
 * events at an already-applied revision are ignored; gaps, conflicts, invalid
 * commands or commands inconsistent with their revision throw TypeError.
 */
export function replayTeamBoard(events: readonly unknown[] = [], options: TeamBoardOptions = {}): TeamBoardState {
  const maxTasks = maxTasksOption(options)
  if (!list(events)) throw new TypeError('Invalid team board journal')
  let state = snapshot({
    version: 1,
    revision: 0,
    nextTaskNumber: 1,
    maxTasks,
    tasks: Object.freeze([]),
  })
  const appliedCommands: TeamBoardCommand[] = []
  for (const event of events) {
    if (
      !record(event, ['version', 'revision', 'command']) ||
      event.version !== 1 ||
      !positiveSafeInteger(event.revision) ||
      event.revision > state.revision + 1
    )
      throw new TypeError('Invalid team board event')
    const parsed = readCommand(event.command)
    if (
      parsed.ok &&
      isDeepStrictEqual(parsed.command, appliedCommands[event.revision - 1])
    )
      continue
    if (!parsed.ok) throw new TypeError('Invalid team board command')
    const result = decide(state, parsed.command)
    if (result.kind !== 'applied' || result.event.revision !== event.revision)
      throw new TypeError('Inconsistent team board history')
    appliedCommands.push(result.event.command)
    state = result.state
  }
  return state
}

/**
 * Pure compare-and-set transition. Malformed commands return a typed rejection;
 * a state that was not produced by this package throws TypeError. Rejected
 * transitions never change state or emit events.
 */
export function transitionTeamBoard(state: TeamBoardState, command: unknown): TeamBoardTransition {
  if (!boards.has(state)) throw new TypeError('Expected a team board projection')
  const parsed = readCommand(command)
  if (!parsed.ok) return parsed.rejection
  return decide(state, parsed.command)
}

/** Return one task view, including a deleted tombstone, or undefined when absent. */
export function getTeamBoardTask(state: TeamBoardState, taskId: string): TeamBoardTaskView | undefined {
  if (!boards.has(state)) throw new TypeError('Expected a team board projection')
  const task = state.tasks.find((candidate) => candidate.id === taskId)
  return task ? projectTask(state.tasks, task) : undefined
}

/** Return non-deleted task views in deterministic creation order. */
export function listTeamBoardTasks(state: TeamBoardState): readonly TeamBoardTaskView[] {
  if (!boards.has(state)) throw new TypeError('Expected a team board projection')
  return Object.freeze(
    state.tasks
      .filter((task) => task.status !== 'deleted')
      .map((task) => projectTask(state.tasks, task)),
  )
}
