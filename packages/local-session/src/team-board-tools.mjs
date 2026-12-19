/** Model-facing adapters for the durable shared task board. */
export const TEAM_BOARD_READ_TOOL_NAMES = Object.freeze(['team_task_list', 'team_task_get'])
export const TEAM_BOARD_MUTATE_TOOL_NAMES = Object.freeze(['team_task_create', 'team_task_update'])
export const TEAM_BOARD_TOOL_NAMES = Object.freeze([
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
])

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isNonEmpty = (value) => typeof value === 'string' && value.length > 0
const fail = (errorCode, content) => ({ errorCode, content })

function exactly(value, required, optional = []) {
  if (!isRecord(value)) return false
  const allowed = new Set([...required, ...optional])
  return (
    Object.keys(value).every((key) => allowed.has(key)) &&
    required.every((key) => Object.hasOwn(value, key))
  )
}

const isStringArray = (value) =>
  Array.isArray(value) && value.every((item) => typeof item === 'string')

const ACTIONS = Object.freeze({
  claim: 'claim',
  release: 'release',
  edit: 'edit',
  set_dependencies: 'setDependencies',
  complete: 'complete',
  reopen: 'reopen',
  reassign: 'reassign',
  delete: 'delete',
})

/**
 * Create the four model-facing team_task tools bound to a fixed, host-derived
 * actor and session. Model arguments never choose actor, owner, Lead status or
 * grants; only the optional reassign target name/id is resolved by the host.
 */
export function createTeamBoardTools(service, options = {}) {
  if (
    !service ||
    typeof service.state !== 'function' ||
    typeof service.transition !== 'function' ||
    typeof service.list !== 'function' ||
    typeof service.get !== 'function' ||
    !service.rootActor
  )
    throw new TypeError('createTeamBoardTools requires a shared task-board service.')
  if (!isRecord(options)) throw new TypeError('createTeamBoardTools options must be an object.')
  const actor = options.actor ?? service.rootActor
  const sessionId = options.sessionId ?? service.sessionId
  const resolveAssignee = options.resolveAssignee
  const onChanged = options.onChanged
  if (typeof resolveAssignee !== 'undefined' && typeof resolveAssignee !== 'function')
    throw new TypeError('resolveAssignee must be a function when supplied.')
  if (typeof onChanged !== 'undefined' && typeof onChanged !== 'function')
    throw new TypeError('onChanged must be a function when supplied.')

  async function notify(result) {
    if (result.kind !== 'applied' || onChanged === undefined) return
    try {
      await onChanged(
        Object.freeze({
          sessionId,
          revision: result.state.revision,
          event: result.event,
        }),
      )
    } catch {
      // Tool results reflect the durable journal; observer failures never undo it.
    }
  }

  function contextError(ctx) {
    if (!isRecord(ctx) || ctx.sessionId !== sessionId)
      return fail('TEAM_BOARD_SESSION_MISMATCH', 'This team task tool can only be used by its bound session.')
    if (ctx.signal?.aborted) return fail('TEAM_BOARD_ABORTED', 'The team task tool call was cancelled.')
    return undefined
  }

  async function guarded(ctx, run) {
    const invalid = contextError(ctx)
    if (invalid) return invalid
    try {
      return await run()
    } catch (error) {
      if (typeof error?.code === 'string' && error.code.startsWith('TEAM_BOARD_'))
        return fail(error.code, typeof error.publicMessage === 'string' ? error.publicMessage : String(error.message ?? error))
      throw error
    }
  }

  function applied(result) {
    return {
      content: JSON.stringify({
        kind: 'applied',
        task: result.task,
        revision: result.state.revision,
        eventRevision: result.event.revision,
      }),
    }
  }

  function transitionResult(result) {
    if (result.kind === 'applied') return applied(result)
    return fail(
      'TEAM_BOARD_REJECTED',
      JSON.stringify({ kind: 'rejected', code: result.code, reason: result.reason }),
    )
  }

  const create = {
    // Like todo_write, this only appends session bookkeeping. It never launches a worker.
    effect: 'write',
    sessionLocalWrite: true,
    requiresLiveAdmission: true,
    definition: {
      name: 'team_task_create',
      description:
        'Create one unowned pending task on the shared team board. Dependencies must complete before it can be claimed. Write scopes are advisory warnings only, not locks or write grants.',
      inputSchema: {
        type: 'object',
        properties: {
          title: { type: 'string', description: 'Concise nonblank task title.' },
          details: { type: 'string', description: 'Optional task details and acceptance criteria.' },
          dependsOn: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional task ids that must complete before this task is ready.',
          },
          writeScopes: {
            type: 'array',
            items: { type: 'string' },
            description: 'Optional advisory workspace-relative file or directory prefixes.',
          },
        },
        required: ['title'],
        additionalProperties: false,
      },
    },
    execute(args, ctx) {
      return guarded(ctx, async () => {
        if (
          !exactly(args, ['title'], ['details', 'dependsOn', 'writeScopes']) ||
          typeof args.title !== 'string' ||
          (args.details !== undefined && typeof args.details !== 'string') ||
          (args.dependsOn !== undefined && !isStringArray(args.dependsOn)) ||
          (args.writeScopes !== undefined && !isStringArray(args.writeScopes))
        )
          return fail(
            'INVALID_TEAM_TASK_ARGUMENT',
            'team_task_create requires title and optional string details, string[] dependsOn and string[] writeScopes.',
          )
        const state = await service.state()
        const result = await service.transition(actor, {
          type: 'create',
          expectedRevision: state.revision,
          title: args.title,
          ...(args.details !== undefined ? { details: args.details } : {}),
          blockedBy: args.dependsOn ?? [],
          writeScopes: args.writeScopes ?? [],
        })
        await notify(result)
        return transitionResult(result)
      })
    },
  }

  const list = {
    effect: 'read',
    requiresLiveAdmission: false,
    definition: {
      name: 'team_task_list',
      description:
        'List current non-deleted shared tasks in creation order with owner, revision, readiness and advisory write-scope warnings.',
      inputSchema: {
        type: 'object',
        properties: {
          status: {
            type: 'string',
            enum: ['pending', 'in_progress', 'completed'],
            description: 'Optional exact status filter.',
          },
        },
        additionalProperties: false,
      },
    },
    execute(args, ctx) {
      return guarded(ctx, async () => {
        if (
          !exactly(args, [], ['status']) ||
          (args.status !== undefined && !['pending', 'in_progress', 'completed'].includes(args.status))
        )
          return fail('INVALID_TEAM_TASK_ARGUMENT', 'team_task_list accepts only optional status pending|in_progress|completed.')
        const state = await service.state()
        const tasks = (await service.list()).filter(
          (task) => args.status === undefined || task.status === args.status,
        )
        return { content: JSON.stringify({ tasks, revision: state.revision }) }
      })
    },
  }

  const get = {
    effect: 'read',
    requiresLiveAdmission: false,
    definition: {
      name: 'team_task_get',
      description:
        'Read the latest value of one shared task by id, including a deleted tombstone. Use its revision for updates.',
      inputSchema: {
        type: 'object',
        properties: { taskId: { type: 'string', description: 'Shared task id such as task-1.' } },
        required: ['taskId'],
        additionalProperties: false,
      },
    },
    execute(args, ctx) {
      return guarded(ctx, async () => {
        if (!exactly(args, ['taskId']) || !isNonEmpty(args.taskId))
          return fail('INVALID_TEAM_TASK_ARGUMENT', 'team_task_get requires a nonblank taskId string.')
        const state = await service.state()
        const task = await service.get(args.taskId)
        if (!task)
          return fail(
            'TEAM_BOARD_TASK_NOT_FOUND',
            JSON.stringify({ kind: 'rejected', code: 'task-not-found', reason: `team task "${args.taskId}" not found` }),
          )
        return { content: JSON.stringify({ task, revision: state.revision }) }
      })
    },
  }

  const update = {
    // Like todo_write, this only appends session bookkeeping. It never launches a worker.
    effect: 'write',
    sessionLocalWrite: true,
    requiresLiveAdmission: true,
    definition: {
      name: 'team_task_update',
      description:
        'Compare-and-set one shared task using its current revision. Actions: claim (self only), release, edit, set_dependencies, complete, reopen, delete; reassign is Lead-only. For claim, release, complete, reopen or delete send only taskId, expectedRevision and action. Unauthorized or stale updates are rejected.',
      inputSchema: {
        type: 'object',
        properties: {
          taskId: { type: 'string', description: 'Shared task id.' },
          expectedRevision: {
            type: 'integer',
            minimum: 1,
            description: 'Current task revision from team_task_get or team_task_list.',
          },
          action: { type: 'string', enum: Object.keys(ACTIONS) },
          title: { type: 'string', description: 'Replacement title for edit.' },
          details: {
            anyOf: [{ type: 'string' }, { type: 'null' }],
            description: 'Replacement details for edit; null clears them.',
          },
          writeScopes: {
            type: 'array',
            items: { type: 'string' },
            description: 'Replacement advisory write scopes for edit.',
          },
          dependsOn: {
            type: 'array',
            items: { type: 'string' },
            description: 'Complete blocker list for set_dependencies.',
          },
          assignee: {
            type: 'string',
            description: 'Lead-only reassignment target: live member name or id resolved by the host.',
          },
        },
        required: ['taskId', 'expectedRevision', 'action'],
        additionalProperties: false,
      },
    },
    execute(args, ctx) {
      return guarded(ctx, async () => {
        if (
          !isRecord(args) ||
          typeof args.taskId !== 'string' ||
          !isNonEmpty(args.taskId) ||
          !Number.isSafeInteger(args.expectedRevision) ||
          args.expectedRevision < 1 ||
          typeof args.action !== 'string' ||
          !Object.hasOwn(ACTIONS, args.action)
        )
          return fail(
            'INVALID_TEAM_TASK_ARGUMENT',
            'team_task_update requires taskId, positive integer expectedRevision and a supported action.',
          )
        const action = args.action
        // Some structured-output adapters fill the optional nullable slot
        // even for claim/complete. Only edit can use null to clear details.
        if (action !== 'edit' && args.details === null) {
          args = { ...args }
          delete args.details
        }
        const extras =
          action === 'edit'
            ? ['title', 'details', 'writeScopes']
            : action === 'set_dependencies'
              ? ['dependsOn']
              : action === 'reassign'
                ? ['assignee']
                : []
        if (!exactly(args, ['taskId', 'expectedRevision', 'action'], extras))
          return fail('INVALID_TEAM_TASK_ARGUMENT', `team_task_update action ${action} received unsupported fields. Allowed: ${['taskId', 'expectedRevision', 'action', ...extras].join(', ')}.`)
        if (action === 'edit') {
          if (args.title === undefined && args.details === undefined && args.writeScopes === undefined)
            return fail('INVALID_TEAM_TASK_ARGUMENT', 'edit requires title, details or writeScopes.')
          if (
            (args.title !== undefined && typeof args.title !== 'string') ||
            (args.details !== undefined && args.details !== null && typeof args.details !== 'string') ||
            (args.writeScopes !== undefined && !isStringArray(args.writeScopes))
          )
            return fail('INVALID_TEAM_TASK_ARGUMENT', 'edit fields have invalid types.')
        }
        if (action === 'set_dependencies' && !isStringArray(args.dependsOn))
          return fail('INVALID_TEAM_TASK_ARGUMENT', 'set_dependencies requires a dependsOn string array.')
        if (action === 'reassign') {
          if (typeof args.assignee !== 'string' || !isNonEmpty(args.assignee))
            return fail('INVALID_TEAM_TASK_ARGUMENT', 'reassign requires a nonblank assignee member name or id.')
          if (actor.lead !== true)
            return fail(
              'TEAM_BOARD_REJECTED',
              JSON.stringify({ kind: 'rejected', code: 'lead-required', reason: 'only the Team Lead can reassign tasks' }),
            )
          if (typeof resolveAssignee !== 'function')
            return fail('TEAM_BOARD_ASSIGNEE_UNRESOLVED', 'This host has no live member resolver for reassignment.')
        }
        let assignee
        if (action === 'reassign') {
          assignee = await resolveAssignee(args.assignee, ctx)
          if (!isRecord(assignee) || typeof assignee.id !== 'string' || (assignee.name !== undefined && typeof assignee.name !== 'string'))
            return fail('TEAM_BOARD_ASSIGNEE_NOT_FOUND', `No live assignable member matches ${JSON.stringify(args.assignee)}.`)
        }
        const state = await service.state()
        const base = {
          type: ACTIONS[action],
          expectedRevision: state.revision,
          taskId: args.taskId,
          expectedTaskRevision: args.expectedRevision,
        }
        const command =
          action === 'edit'
            ? {
                ...base,
                ...(args.title !== undefined ? { title: args.title } : {}),
                ...(args.details !== undefined ? { details: args.details } : {}),
                ...(args.writeScopes !== undefined ? { writeScopes: args.writeScopes } : {}),
              }
            : action === 'set_dependencies'
              ? { ...base, blockedBy: args.dependsOn }
              : action === 'reassign'
                ? { ...base, assignee: { id: assignee.id, ...(assignee.name !== undefined ? { name: assignee.name } : {}) } }
                : base
        const result = await service.transition(actor, command)
        await notify(result)
        return transitionResult(result)
      })
    },
  }

  return Object.freeze([create, list, get, update])
}
