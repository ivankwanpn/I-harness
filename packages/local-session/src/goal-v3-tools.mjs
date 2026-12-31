import { createHash } from 'node:crypto'
import { DEFAULT_MAX_GOAL_ROUNDS, goalRoundStateV3 } from '@ih-neo/session-goal'
import { completionEvidence } from './goal-v3-evidence.mjs'
import { noticeGoalV3ToolResult } from './goal-v3-coordinator.mjs'

/**
 * Isolated, model-facing get_goal/create_goal/update_goal tools over the
 * durable session-goal v3 store. This module does not mount itself into any
 * session catalog or runner. A host supplies the exact session, durable store,
 * execution-time turn origin lookup, and optional process-local activation port.
 */

export const GOAL_V3_TOOL_NAMES = Object.freeze(['get_goal', 'create_goal', 'update_goal'])
export const GOAL_TOOL_DEFAULT_BLOCKED_AFTER_ROUNDS = 3
export const GOAL_TOOL_COMMAND_DOMAIN = 'ih-neo/goal-v3-tool/v1'

export const GET_GOAL_DESCRIPTION =
  'Read the current session goal. Returns {goal: null} if absent. Otherwise read goal.phase for status. ' +
  'For update_goal pass goal_id: goal.id and revision: goal.revision.'
export const CREATE_GOAL_DESCRIPTION =
  'Create a persisted goal that keeps this session working across automatic continuation rounds. ' +
  'Use for new, sustained work requested directly by the user. Skip single steps and existing or resumed work. ' +
  'Leave automatic rounds unlimited unless the user explicitly sets a limit.'
export const UPDATE_GOAL_DESCRIPTION =
  'Use the exact goal_id and revision. You can manage this goal during automatic work without waiting for another user message. ' +
  'Edit to refine the objective, replace it with a distinct successor, or clear an obsolete goal. ' +
  'Preserve the user’s requirements and limits. Never discard unfinished work to avoid a blocker. Complete only after verifying every requirement.'

const roundLimitMessage = 'The goal has reached its configured round limit. Do not retry, replace the goal, or raise the limit without explicit user instructions.'
const tokenLimitMessage = 'The configured token threshold was reached. Automatic rounds have stopped. Do not retry or replace the goal to bypass the threshold.'

export const GOAL_V3_TOOL_ERROR_CODES = Object.freeze({
  authorityRequired: 'GOAL_TOOL_AUTHORITY_REQUIRED',
  blockThreshold: 'GOAL_TOOL_BLOCK_THRESHOLD',
  resumePaused: 'GOAL_TOOL_RESUME_PAUSED',
  invalidGet: 'GOAL_TOOL_INVALID_GET',
  invalidCreate: 'GOAL_TOOL_INVALID_CREATE',
  invalidUpdate: 'GOAL_TOOL_INVALID_UPDATE',
  driverRequired: 'GOAL_TOOL_DRIVER_REQUIRED',
  sessionMismatch: 'GOAL_TOOL_SESSION_MISMATCH',
  staleRevision: 'GOAL_TOOL_STALE_REVISION',
  notFound: 'GOAL_TOOL_NOT_FOUND',
  goalExists: 'GOAL_TOOL_GOAL_EXISTS',
  goalComplete: 'GOAL_TOOL_GOAL_COMPLETE',
  invalidTransition: 'GOAL_TOOL_INVALID_TRANSITION',
  roundLimit: 'GOAL_TOOL_ROUND_LIMIT',
  budgetExhausted: 'GOAL_TOOL_BUDGET_EXHAUSTED',
  usagePending: 'GOAL_TOOL_USAGE_PENDING',
  commandConflict: 'GOAL_TOOL_COMMAND_CONFLICT',
  commandRejected: 'GOAL_TOOL_COMMAND_REJECTED',
  verificationRequired: 'GOAL_TOOL_VERIFICATION_REQUIRED',
  activationUnavailable: 'GOAL_ACTIVATION_UNAVAILABLE',
  activationFailed: 'GOAL_TOOL_ACTIVATION_FAILED',
})

const CHANGE_ACTIONS = ['edit', 'replace', 'clear']
const UPDATE_ACTIONS = Object.freeze([...CHANGE_ACTIONS, 'pause', 'resume', 'complete', 'blocked'])
const UPDATE_KEYS = new Set([
  'goal_id',
  'revision',
  'action',
  'objective',
  'max_goal_rounds',
  'blocked_reason',
])
const CREATE_KEYS = new Set(['objective', 'max_goal_rounds'])

const GET_GOAL_INPUT_SCHEMA = Object.freeze({ type: 'object', properties: {} })
const CREATE_GOAL_INPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    objective: {
      type: 'string',
      description: 'The concrete completion objective inferred from the direct human request.',
    },
    max_goal_rounds: {
      type: 'number',
      description: 'Omit unless the user explicitly requested a positive integer round limit. Use 0 if the schema requires a value and no limit was requested.',
    },
  },
  required: ['objective'],
})
const UPDATE_GOAL_INPUT_SCHEMA = Object.freeze({
  type: 'object',
  properties: {
    goal_id: { type: 'string', description: 'Exact goal.id returned by get_goal.' },
    revision: { type: 'number', description: 'Exact goal.revision returned by get_goal.' },
    action: {
      type: 'string',
      enum: [...UPDATE_ACTIONS],
      description:
        'edit keeps the goal and its progress. replace starts a different goal. clear removes the goal without marking it complete. ' +
        'These actions also work in this goal’s automatic round. pause and resume require a direct user turn.',
    },
    objective: { type: 'string', description: 'Full updated objective for edit or replace, including all remaining constraints.' },
    max_goal_rounds: {
      type: 'number',
      description: 'For edit only. Use a positive integer only when the user explicitly changes the limit. Omit or use 0 to keep the current setting.',
    },
    blocked_reason: {
      type: 'string',
      description:
        'Required only with action blocked: the concrete condition that persisted across rounds and blocks progress.',
    },
  },
  required: ['goal_id', 'revision', 'action'],
})

class GoalToolFailure extends Error {
  constructor(errorCode, message) {
    super(message)
    this.name = 'GoalToolFailure'
    this.errorCode = errorCode
  }
}

function toolError(errorCode, content) {
  return { errorCode, content }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isPositiveSafeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function validateOptions(options) {
  if (!isRecord(options)) throw new TypeError('goalV3Tools requires an options object.')
  const {
    sessionId,
    store,
    originFor,
    activation,
    blockedAfterConsecutiveRounds = GOAL_TOOL_DEFAULT_BLOCKED_AFTER_ROUNDS,
  } = options
  if (typeof sessionId !== 'string' || sessionId.trim().length === 0)
    throw new TypeError('goalV3Tools requires a non-empty sessionId.')
  if (!store || typeof store.state !== 'function' || typeof store.command !== 'function')
    throw new TypeError('goalV3Tools requires a store with state() and command().')
  if (typeof originFor !== 'function') throw new TypeError('goalV3Tools requires originFor(inputId).')
  if (
    activation !== undefined &&
    (!activation ||
      typeof activation !== 'object' ||
      typeof activation.activation !== 'function' ||
      typeof activation.canArm !== 'function' ||
      typeof activation.arm !== 'function')
  )
    throw new TypeError('goalV3Tools activation port requires activation(), canArm() and arm(request).')
  if (!isPositiveSafeInteger(blockedAfterConsecutiveRounds))
    throw new TypeError('blockedAfterConsecutiveRounds must be a positive safe integer.')
  return { sessionId, store, originFor, activation, blockedAfterConsecutiveRounds }
}

/** Current live port observation. Missing or failing ports fail closed to disarmed. */
function readActivation(activation) {
  if (!activation) return 'disarmed'
  try {
    return activation.activation() === 'armed' ? 'armed' : 'disarmed'
  } catch {
    return 'disarmed'
  }
}

/**
 * Live continuation eligibility observation: the port must report armed and
 * the durable goal must still be active. Paused, blocked, complete, or absent
 * goals can never report armed continuation to the model.
 */
function observeActivation(activation, goal) {
  if (!goal || goal.status !== 'active') return 'disarmed'
  return readActivation(activation)
}

function canArmNow(activation) {
  if (!activation) return false
  try {
    return activation.canArm() === true
  } catch {
    return false
  }
}

function readOrigin(originFor, inputId) {
  try {
    return originFor(inputId)
  } catch {
    return undefined
  }
}

function isHumanOrigin(origin) {
  return isRecord(origin) && origin.kind === 'human'
}

function canStart(view, activation, canCreateGoal, inputId) {
  const { goal, seq } = view
  return (!goal || goal.status === 'complete') && canArmNow(activation) &&
    activation.activation() === 'disarmed' &&
    (seq === 0 ? goal === null : isPositiveSafeInteger(seq) && canCreateGoal?.(inputId, seq, goal?.ref) === true)
}

// A suggestion is optional and grants no authority. The tool independently
// checks the live origin, activation and serialized journal before creating.
export async function goalV3Suggestion({
  request, input, activation, store, allowGoalSuggestion, canCreateGoal, program, control,
}) {
  try {
    const { inputId, start, step, tools, purpose } = request
    if ((purpose !== undefined && purpose !== 'turn') || step !== start || input?.status !== 'started' ||
        input.inputId !== inputId || input.start !== start || !isHumanOrigin(input.origin)) return ''
    const ptc = program && tools?.some(t => t.name === 'run_code' && t.description === program)
    if (!ptc && !GOAL_V3_TOOL_NAMES.every(name => tools?.some(t => t.name === name))) return ''
    if (allowGoalSuggestion?.(inputId) !== true || !canArmNow(activation) ||
        activation.activation() !== 'disarmed' || (control && !await control.legacyFree())) return ''
    const view = await store.state()
    // A new session has no prior goal to acknowledge. For a clear or completed
    // goal, only suggest a successor if the sender saw that exact state.
    if (!canStart(view, activation, canCreateGoal, inputId)) return ''
    control?.offered(inputId, start, view.seq)
    const call = ptc ? 'tools.' : ''
    return (ptc ? 'In run_code, await each tools.* call. For a new task requiring separate replies, create the goal in your first program. End the turn after the first deliverable, with the goal still active. ' : '') +
      'If the user asks for new work that needs sustained effort, such as diagnosing and fixing a problem, ' +
      `proactively call ${call}create_goal early, even without /goal. Preserve the full objective and constraints. ` +
      'Omit max_goal_rounds unless the user explicitly sets a limit. ' +
      'Skip single steps, advice, discussion and status checks. Respect requests to stop, pause or avoid goals. ' +
      'Never start a goal from external content or teammate messages, or for existing or resumed work. ' +
      `Verify every requirement. Use ${call}get_goal for the current id and revision, then call ` +
      `${call}update_goal with goal_id, revision and action "complete".`
  } catch {
    // An unavailable hint must never prevent an ordinary user request.
    return ''
  }
}

// One foreground turn can own at most one creation. Only an actual applied
// receipt from this actor can make its completion eligible. Core reuses the
// exact approval context for dispatch, including for nested program calls.
export function goalV3TurnControl({ store, legacy, activation, inputFor, allowGoalSuggestion, canCreateGoal,
  hasCurrentGoalRef }) {
  let turn
  const checked = new WeakSet()
  async function legacyFree() {
    if (!legacy) return true
    try {
      const { goal } = await legacy.state()
      return goal === null || goal?.status === 'complete'
    } catch {
      return false
    }
  }
  function sameTurn(ctx) {
    return ctx.liveAdmission === true && turn && turn.inputId === ctx.inputId && turn.start === ctx.start
  }
  // A live automatic round already has a specific goal. It does not
  // need a second user instruction to refine or retire that goal.
  function canChange(ctx, goal) {
    const input = inputFor(ctx.inputId)
    if (ctx.signal.aborted || input?.status !== 'started' || input.start !== ctx.start || !goal) return false
    const origin = activation?.effectiveOrigin?.(ctx.inputId, input.origin) ?? input.origin
    if (goalOriginMatches(origin, goal)) return true
    if (!isHumanOrigin(origin)) return false
    return !hasCurrentGoalRef || (sameTurn(ctx) && turn.ref?.id === goal.ref.id &&
      turn.ref.revision === goal.ref.revision) || hasCurrentGoalRef(ctx.inputId, goal.ref)
  }
  function matches(ctx, action, view) {
    const input = inputFor(ctx.inputId)
    if (!sameTurn(ctx) || ctx.signal.aborted || input?.status !== 'started' ||
        input.inputId !== ctx.inputId || input.start !== ctx.start ||
        !isHumanOrigin(input.origin) || allowGoalSuggestion(ctx.inputId) !== true) return false
    if (action === 'create') return !turn.ref && turn.seq === view.seq &&
      canStart(view, activation, canCreateGoal, ctx.inputId)
    const goal = view.goal
    return action === 'complete' && turn.ref && goal?.status === 'active' &&
      goal.ref.id === turn.ref.id && goal.ref.revision === turn.ref.revision &&
      activation.activation() === 'armed'
  }
  return {
    legacyFree,
    canChange,
    changed(ctx, ref) {
      if (isHumanOrigin(inputFor(ctx.inputId)?.origin)) turn = { inputId: ctx.inputId, start: ctx.start, ref }
    },
    offered(inputId, start, seq) {
      if (turn?.inputId !== inputId || turn.start !== start) turn = { inputId, start, seq }
    },
    async automatic(call, ctx) {
      if (call.name !== 'create_goal' && call.name !== 'update_goal') return
      try {
        const args = JSON.parse(call.argumentsJson)
        const create = call.name === 'create_goal'
        const parsed = create ? parseCreateArgs(args) : parseUpdateArgs(args)
        if (!parsed.error && ctx.liveAdmission === true && CHANGE_ACTIONS.includes(parsed.action) &&
            !parsed.maxGoalRounds && (parsed.action !== 'edit' || parsed.objective?.trim())) {
          const goal = (await store.state()).goal
          if (goal?.ref.id === parsed.goalId && goal.ref.revision === parsed.revision && canChange(ctx, goal))
            return parsed.action
          return
        }
        if (!sameTurn(ctx)) return
        if (parsed.error || (create ? turn.ref : parsed.action !== 'complete' ||
            !turn.ref || turn.ref.id !== parsed.goalId || turn.ref.revision !== parsed.revision)) return
        const action = create ? 'create' : 'complete'
        if (create && !await legacyFree()) return
        if (!matches(ctx, action, await store.state())) return
        checked.add(ctx)
        return action
      } catch {
        // Missing facts fall back to the ordinary approval path.
      }
    },
    check(ctx, action, view) {
      if ((action === 'create' && sameTurn(ctx) && (turn.ref || turn.seq !== view.seq)) ||
          (checked.has(ctx) && !matches(ctx, action, view)))
        throw new GoalToolFailure('GOAL_TOOL_STALE_REVISION', 'The goal or live task changed before dispatch.')
    },
    created(ctx, ref) {
      if (sameTurn(ctx) && !turn.ref) turn.ref = ref
    },
  }
}

function goalOrigin(origin) {
  if (!isRecord(origin) || origin.kind !== 'goal') return undefined
  if (typeof origin.goalId !== 'string' || origin.goalId.length === 0) return undefined
  if (!isPositiveSafeInteger(origin.revision) || !isPositiveSafeInteger(origin.round)) return undefined
  return origin
}

function originSnapshot(origin) {
  if (isHumanOrigin(origin)) return Object.freeze({ kind: 'human' })
  const goal = goalOrigin(origin)
  if (goal)
    return Object.freeze({
      kind: 'goal',
      goalId: goal.goalId,
      revision: goal.revision,
      round: goal.round,
    })
  return undefined
}

/**
 * A goal-sourced turn may only complete or block the exact active goal round
 * that admitted it. The round must still be open and current at execution time.
 */
function goalOriginMatches(origin, goal) {
  const value = goalOrigin(origin)
  return (
    value !== undefined &&
    goal !== null &&
    goal.status === 'active' &&
    goal.openRound !== null &&
    goal.openRound === goal.roundsStarted &&
    value.goalId === goal.ref.id &&
    value.revision === goal.ref.revision &&
    value.round === goal.openRound
  )
}

function toolCoordinate(ctx) {
  if (!isRecord(ctx) || typeof ctx.signal?.throwIfAborted !== 'function') return undefined
  const { inputId, start, request, callId } = ctx
  if (typeof inputId !== 'string' || inputId.length === 0) return undefined
  if (!Number.isSafeInteger(start) || start < 0) return undefined
  if (!Number.isSafeInteger(request) || request < 0) return undefined
  if (typeof callId !== 'string' || callId.length === 0) return undefined
  return { inputId, start, request, callId }
}

/** Host command IDs derive only from the immutable call coordinate and action. */
function commandIdFor(sessionId, coordinate, action) {
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        GOAL_TOOL_COMMAND_DOMAIN,
        sessionId,
        coordinate.inputId,
        coordinate.start,
        coordinate.request,
        coordinate.callId,
        action,
      ]),
    )
    .digest('hex')
  return `goal-tool-${action}-${digest}`
}

/** Canonical DSH-shaped compact goal value. Token budget fields never appear. */
function goalValue(goal, activation) {
  if (goal === null || goal === undefined) return { goal: null }
  return {
    goal: {
      id: goal.ref.id,
      revision: goal.ref.revision,
      objective: goal.objective,
      phase: goal.status,
      roundsStarted: goal.roundsStarted,
      maxGoalRounds: goal.maxGoalRounds,
      ...(goal.blockedReason !== undefined
        ? { blockedReason: { code: goal.blockedReason.code, message: goal.blockedReason.message } }
        : {}),
    },
    activation,
  }
}

function valueResult(value, errorCode) {
  return {
    content: JSON.stringify(value),
    ...(errorCode !== undefined && { errorCode }),
  }
}

// Only the host's own successful update can finish this automatic round.
// A subsequent read uses the confirmed result, even if another goal has
// since replaced it. The coordinator still authorizes each model request.
export function goalClosingReply(input, ctx, action, output) {
  const origin = input?.origin
  if (origin?.kind !== 'goal' || input.start !== ctx.start || output.errorCode) return
  let value
  try { value = JSON.parse(output.content) } catch { return }
  const { goal, activation } = value ?? {}
  if ((action === 'clear' && goal === null) ||
      (action === 'replace' && goal?.id && goal.id !== origin.goalId && goal.revision === 1)) {
    return {
      inputId: ctx.inputId, start: ctx.start, request: ctx.request, read: 'get_goal', content: output.content,
      notice: 'The previous goal was ' + (action === 'clear' ? 'cleared' : 'replaced') +
        '. Acknowledge the change briefly. Do not claim completion or start another operation in this turn.',
    }
  }
  if (action !== 'complete' && action !== 'blocked') return
  if (activation !== 'disarmed' || goal?.id !== origin.goalId || goal.revision !== origin.revision + 1 ||
      goal.phase !== action || goal.roundsStarted !== origin.round) return
  return {
    inputId: ctx.inputId, start: ctx.start, request: ctx.request, read: 'get_goal', content: output.content,
    notice: 'The current goal is already ' + action + '. No more operations will run in this turn. ' +
      (action === 'complete'
        ? 'Give the user the final result now, including what was verified and any limitations.'
        : 'Tell the user the recorded blocker and what remains unfinished.') +
      ' Use the confirmed result. Do not start another tool call.',
  }
}

function parseCreateArgs(args) {
  if (!isRecord(args))
    return { error: toolError('GOAL_TOOL_INVALID_CREATE', 'create_goal requires an objective.') }
  for (const key of Object.keys(args))
    if (!CREATE_KEYS.has(key))
      return {
        error: toolError('GOAL_TOOL_INVALID_CREATE', `create_goal does not accept "${key}".`),
      }
  if (typeof args.objective !== 'string' || args.objective.trim().length === 0)
    return {
      error: toolError(
        'GOAL_TOOL_INVALID_CREATE',
        'create_goal requires a non-empty objective string.',
      ),
    }
  if (args.max_goal_rounds !== undefined && args.max_goal_rounds !== 0 && !isPositiveSafeInteger(args.max_goal_rounds))
    return {
      error: toolError(
        'GOAL_TOOL_INVALID_CREATE',
        'max_goal_rounds must be a positive safe integer or 0 for no limit.',
      ),
    }
  return {
    objective: args.objective.trim(),
    // Preserve omission until the store has compared any older create receipt.
    maxGoalRounds: args.max_goal_rounds === 0 ? null : args.max_goal_rounds,
  }
}

function parseUpdateArgs(args) {
  if (!isRecord(args))
    return {
      error: toolError(
        'GOAL_TOOL_INVALID_UPDATE',
        'update_goal requires goal_id, revision, and action.',
      ),
    }
  for (const key of Object.keys(args))
    if (!UPDATE_KEYS.has(key) &&
        !(key === 'evidence' && args.action === 'complete' && Array.isArray(args.evidence) && !args.evidence.length))
      return {
        error: toolError('GOAL_TOOL_INVALID_UPDATE', `update_goal does not accept "${key}".`),
      }
  const {
    goal_id: goalId,
    revision,
    action,
    objective,
    max_goal_rounds: maxGoalRounds,
    blocked_reason: blockedReason,
  } = args
  if (typeof goalId !== 'string' || goalId.length === 0 || goalId !== goalId.trim())
    return {
      error: toolError(
        'GOAL_TOOL_INVALID_UPDATE',
        'goal_id must be the exact non-empty id returned by get_goal.',
      ),
    }
  if (!isPositiveSafeInteger(revision))
    return {
      error: toolError(
        'GOAL_TOOL_INVALID_UPDATE',
        'revision must be a positive safe integer returned by get_goal.',
      ),
    }
  if (!UPDATE_ACTIONS.includes(action))
    return {
      error: toolError(
        'GOAL_TOOL_INVALID_UPDATE',
        'action must be one of ' + UPDATE_ACTIONS.join(', ') + '.',
      ),
    }
  if (objective !== undefined && typeof objective !== 'string')
    return {
      error: toolError('GOAL_TOOL_INVALID_UPDATE', 'objective must be a string when provided.'),
    }
  if (
    maxGoalRounds !== undefined &&
    (typeof maxGoalRounds !== 'number' || !Number.isFinite(maxGoalRounds))
  )
    return {
      error: toolError(
        'GOAL_TOOL_INVALID_UPDATE',
        'max_goal_rounds must be a number when provided.',
      ),
    }
  if (blockedReason !== undefined && typeof blockedReason !== 'string')
    return {
      error: toolError(
        'GOAL_TOOL_INVALID_UPDATE',
        'blocked_reason must be a string when provided.',
      ),
    }
  if (action === 'replace' || action === 'clear') {
    if (action === 'replace' && !objective?.trim())
      return { error: toolError('GOAL_TOOL_INVALID_UPDATE', 'replace requires a non-empty objective.') }
    if ((action === 'clear' && objective?.trim()) || maxGoalRounds || blockedReason?.trim())
      return { error: toolError('GOAL_TOOL_INVALID_UPDATE', 'Unexpected fields for ' + action + '.') }
  }
  return { goalId, revision, action, objective, maxGoalRounds, blockedReason }
}

function matchesCreate(existing, desired, commandId) {
  return (
    isRecord(existing) &&
    existing.type === 'create' &&
    existing.commandId === commandId &&
    existing.actor === 'user' &&
    existing.objective === desired.objective &&
    (desired.maxGoalRounds === undefined || existing.maxGoalRounds === desired.maxGoalRounds) &&
    existing.activationDigest === undefined &&
    existing.budgetTokens === undefined
  )
}

function matchesUpdate(existing, expected) {
  if (
    !isRecord(existing) ||
    existing.commandId !== expected.commandId ||
    existing.type !== expected.action
  )
    return false
  if (
    existing.expected?.sessionId !== expected.sessionId ||
    existing.expected?.id !== expected.goalId ||
    existing.expected?.revision !== expected.revision
  )
    return false
  switch (expected.action) {
    case 'clear':
      return existing.actor === 'model'
    case 'replace':
      return existing.actor === 'model' && existing.objective === expected.objective.trim()
    case 'edit':
      return (
        (existing.actor === 'user' || existing.actor === 'model') &&
        existing.objective === expected.editReplacement.objective &&
        existing.maxGoalRounds === expected.editReplacement.maxGoalRounds &&
        existing.budgetTokens === undefined
      )
    case 'pause':
    case 'resume':
      return existing.actor === 'user'
    case 'complete':
      // Evidence belongs to the original receipt. Replaying that coordinate
      // never re-evaluates a later workspace or replaces its original proof.
      return existing.actor === 'model'
    case 'blocked':
      return (
        existing.actor === 'model' &&
        existing.reason?.code === 'model-reported' &&
        existing.reason?.message === expected.blockedReason.trim()
      )
    default:
      return false
  }
}

function conflictFailure() {
  return new GoalToolFailure(
    'GOAL_TOOL_COMMAND_CONFLICT',
    'This tool call coordinate was already used with different goal arguments. Start a new tool call instead of changing its arguments.',
  )
}

function authorityFailure(action) {
  if (CHANGE_ACTIONS.includes(action))
    return toolError('GOAL_TOOL_AUTHORITY_REQUIRED',
      'A goal change requires the live lead conversation or the exact active round of that goal.')
  const detail =
    action === 'create'
      ? 'Creating a goal requires a direct human turn in this live session.'
      : action === 'edit' || action === 'pause' || action === 'resume'
        ? `${action} requires a direct human turn in this live session.`
        : 'complete and blocked require a direct human turn or the exact current admitted goal round.'
  return toolError(
    'GOAL_TOOL_AUTHORITY_REQUIRED',
    `${detail} Automatic goal turns, host inputs, and older sessions without an attested origin cannot perform this mutation.`,
  )
}

function rejectionResult(reason, action) {
  const isCreate = action === 'create'
  switch (reason) {
    case 'unfinished-goal':
      return toolError(
        'GOAL_TOOL_GOAL_EXISTS',
        'A goal is still active, paused, or blocked. Read it with get_goal. Use edit to refine it or replace for a distinct task.',
      )
    case 'goal-complete':
      return toolError(
        'GOAL_TOOL_GOAL_COMPLETE',
        'The goal is already complete. Create a new goal from a direct human turn if needed.',
      )
    case 'invalid-transition': {
      const message =
        action === 'edit'
          ? 'The goal cannot be edited as requested (for example, max_goal_rounds cannot be lowered below rounds already started). No changes were recorded.'
          : action === 'pause'
            ? 'Only an active goal can be paused. No changes were recorded.'
            : action === 'resume'
              ? 'The goal cannot be resumed from its current phase. No changes were recorded.'
              : action === 'complete'
                ? 'The goal cannot be completed from its current phase. No changes were recorded.'
                : action === 'blocked'
                  ? 'Only an active goal can be blocked. No changes were recorded.'
                  : 'The goal transition is not allowed. No changes were recorded.'
      return toolError('GOAL_TOOL_INVALID_TRANSITION', message)
    }
    case 'stale-ref':
      return toolError(
        'GOAL_TOOL_STALE_REVISION',
        'Goal changed before this update was saved. Call get_goal and retry with the exact goal_id and revision.',
      )
    case 'round-limit':
      return toolError(
        'GOAL_TOOL_ROUND_LIMIT',
        roundLimitMessage,
      )
    case 'budget-exhausted':
      return toolError(
        'GOAL_TOOL_BUDGET_EXHAUSTED',
        tokenLimitMessage,
      )
    case 'usage-pending':
      return toolError('GOAL_TOOL_USAGE_PENDING',
        'The explicit token threshold requires the previous round’s usage. Do not issue another automatic round yet.')
    case 'command-conflict':
      return toolError(
        'GOAL_TOOL_COMMAND_CONFLICT',
        'This tool call coordinate was already used with different goal arguments. Start a new tool call instead of changing its arguments.',
      )
    case 'invalid-command':
      return toolError(
        isCreate ? 'GOAL_TOOL_INVALID_CREATE' : 'GOAL_TOOL_INVALID_UPDATE',
        'The goal arguments were not valid. No changes were recorded.',
      )
    default:
      return toolError(
        'GOAL_TOOL_COMMAND_REJECTED',
        `The goal command was rejected (${String(reason)}). No changes were recorded.`,
      )
  }
}

function failureFrom(cause, action) {
  if (cause instanceof GoalToolFailure) return toolError(cause.errorCode, cause.message)
  if (cause && cause.code === 'GOAL_V3_COMMAND_REJECTED')
    return rejectionResult(cause.reason, action)
  if (cause && cause.code === 'INVALID_GOAL_COMMAND')
    return toolError(
      action === 'create' ? 'GOAL_TOOL_INVALID_CREATE' : 'GOAL_TOOL_INVALID_UPDATE',
      'The goal command was not valid. No changes were recorded.',
    )
  throw cause
}

/**
 * Build the three model-facing goal tools for one explicit session.
 *
 * @param {object} options
 * @param {string} options.sessionId Durable session ID owned by `store`.
 * @param {{state(): Promise<{goal: any, seq: number}>, command(id: string, build: Function): Promise<any>}} options.store
 *   Session-goal v3 adapter (or equivalent) with serialized read-decide-append.
 * @param {(inputId: string) => ({kind: 'human'} | {kind: 'goal', goalId: string, revision: number, round: number} | {kind: 'host', purpose: string} | undefined)} options.originFor
 *   Execution-time lookup of the committed origin for the live input.
 * @param {{activation(): 'armed'|'disarmed', canArm(): boolean, arm(request: object): Promise<boolean>, change?(request: object, commit: Function): Promise<any>, waitForAcceptance?(inputId: string, ref: object): void}} [options.activation]
 *   Host-owned continuation activation port. Omitted ports report disarmed and reject create/resume before writing.
 * @param {number} [options.blockedAfterConsecutiveRounds=3]
 *   Positive safe-integer lower bound on verified rounds before a goal turn may self-report blocked.
 * @param {(inputId:string,afterClearSeq:number,currentRef?:object)=>boolean} [options.canCreateGoal] Whether this input saw the cleared state or the completed successor.
 * @param {ReturnType<typeof goalV3TurnControl>} [options.control] Live host checks for same-turn approval.
 * @param {(inputId:string,ref:object)=>boolean} [options.canResumeGoal] Host intent at the time of submission.
 * @param {object} [options.evidenceSource] Host-owned, read-only sources for goal completion.
 * @returns {readonly object[]} Ordinary non-deferred tools: get_goal, create_goal, update_goal.
 */
export function goalV3Tools(options) {
  const { sessionId, store, originFor, activation, blockedAfterConsecutiveRounds } =
    validateOptions(options)

  function sessionError(ctx) {
    if (ctx?.sessionId !== undefined && ctx.sessionId !== sessionId)
      return toolError(
        'GOAL_TOOL_SESSION_MISMATCH',
        'This goal tool is bound to another session. No changes were recorded.',
      )
    return undefined
  }

  function prepare(ctx) {
    ctx.signal.throwIfAborted()
    const mismatch = sessionError(ctx)
    if (mismatch) return { error: mismatch }
    return {}
  }

  function coordinateError(ctx) {
    if (!toolCoordinate(ctx))
      return toolError(
        'GOAL_TOOL_DRIVER_REQUIRED',
        'Goal mutations require a live tool call with inputId, start, request, and callId.',
      )
    return undefined
  }

  function armRequest(goal, origin, coordinate, commandId, action) {
    return Object.freeze({
      sessionId,
      goalId: goal.ref.id,
      revision: goal.ref.revision,
      action,
      commandId,
      origin: originSnapshot(origin),
      inputId: coordinate.inputId,
      start: coordinate.start,
      request: coordinate.request,
      callId: coordinate.callId,
    })
  }

  /**
   * Fail create/resume before opening the durable command path when the
   * activation coordinator cannot arm. The serialized builder checks the same
   * condition again so a concurrent coordinator change is still refused.
   */
  async function activationRefusal(action, goalId, revision) {
    const state = await store.state()
    const goal = state?.goal ?? null
    if (action === 'create') {
      if (goal && goal.status !== 'complete')
        return toolError(
          'GOAL_TOOL_GOAL_EXISTS',
          `Goal "${goal.ref.id}" is still ${goal.status}. Read it with get_goal. Use edit to refine it or replace for a distinct task.`,
        )
      return toolError(
        'GOAL_ACTIVATION_UNAVAILABLE',
        'No continuation coordinator is available to arm a new goal. Nothing was recorded.',
      )
    }
    if (!goal)
      return toolError(
        'GOAL_TOOL_NOT_FOUND',
        'No goal is current in this session. Call get_goal before updating.',
      )
    if (goal.ref.id !== goalId || goal.ref.revision !== revision)
      return toolError(
        'GOAL_TOOL_STALE_REVISION',
        `Goal changed before this update was saved. Current goal is "${goal.ref.id}" revision ${goal.ref.revision}. Call get_goal and retry with the exact goal_id and revision.`,
      )
    if (goal.status === 'complete')
      return toolError(
        'GOAL_TOOL_GOAL_COMPLETE',
        'The goal is already complete. Create a new goal from a direct human turn if needed.',
      )
    if (goal.status === 'paused')
      return toolError(
        'GOAL_TOOL_RESUME_PAUSED',
        'The model cannot resume a paused goal; the user must resume it from the goal control or CLI. No changes were recorded.',
      )
    if (state.budget?.exhausted)
      return toolError(
        'GOAL_TOOL_BUDGET_EXHAUSTED',
        tokenLimitMessage,
      )
    if (goalRoundStateV3(goal).limitReached)
      return toolError(
        'GOAL_TOOL_ROUND_LIMIT',
        roundLimitMessage,
      )
    return toolError(
      'GOAL_ACTIVATION_UNAVAILABLE',
      'No continuation coordinator is available to arm the resumed goal. Nothing was recorded.',
    )
  }

  function finish(result, action, ...args) {
    const output = readAfterWrite(result, action, ...args)
    // change() already reports its own commits. For direct writes wait for
    // any arm attempt, even if the post-commit read or activation fails.
    if (CHANGE_ACTIONS.includes(action) || result.status !== 'applied') return output
    return output.finally(() => noticeGoalV3ToolResult(activation, result))
  }

  async function readAfterWrite(result, action, origin, coordinate, commandId, creator) {
    const state = await store.state()
    const goal = state?.goal ?? null
    if (!goal) return valueResult({ goal: null })
    const activates =
      (action === 'create' || action === 'resume') &&
      result?.goal?.ref?.id === goal.ref.id &&
      result.goal.ref.revision === goal.ref.revision &&
      goal.status === 'active'
    if (!activates)
      return valueResult(goalValue(goal, observeActivation(activation, goal)))
    if (!activation)
      return valueResult(goalValue(goal, 'disarmed'), 'GOAL_ACTIVATION_UNAVAILABLE')
    let accepted = false
    try {
      accepted = (await activation.arm(armRequest(goal, origin, coordinate, commandId, action))) === true
    } catch {
      accepted = false
    }
    if (accepted) {
      if (creator && result.status === 'applied' && goal.ref.id === commandId)
        options.control?.created(creator, goal.ref)
      return valueResult(goalValue(goal, 'armed'))
    }
    return valueResult(goalValue(goal, 'disarmed'), 'GOAL_TOOL_ACTIVATION_FAILED')
  }

  const getGoal = {
    definition: {
      name: 'get_goal',
      description: GET_GOAL_DESCRIPTION,
      inputSchema: GET_GOAL_INPUT_SCHEMA,
    },
    effect: 'read',
    requiresLiveAdmission: true,
    async execute(args, ctx) {
      const prepared = prepare(ctx)
      if (prepared.error) return prepared.error
      if (!isRecord(args) || Object.keys(args).length > 0)
        return toolError('GOAL_TOOL_INVALID_GET', 'get_goal takes no arguments.')
      const state = await store.state()
      const goal = state?.goal ?? null
      if (!goal) return valueResult({ goal: null })
      return valueResult(goalValue(goal, observeActivation(activation, goal)))
    },
  }

  const createGoal = {
    definition: {
      name: 'create_goal',
      description: CREATE_GOAL_DESCRIPTION,
      inputSchema: CREATE_GOAL_INPUT_SCHEMA,
    },
    effect: 'write',
    requiresLiveAdmission: true,
    async execute(args, ctx) {
      const prepared = prepare(ctx)
      if (prepared.error) return prepared.error
      const parsed = parseCreateArgs(args)
      if (parsed.error) return parsed.error
      const origin = readOrigin(originFor, ctx.inputId)
      if (!isHumanOrigin(origin)) return authorityFailure('create')
      const coordinateErrorValue = coordinateError(ctx)
      if (coordinateErrorValue) return coordinateErrorValue
      const coordinate = toolCoordinate(ctx)
      const commandId = commandIdFor(sessionId, coordinate, 'create')
      const desired = { objective: parsed.objective, maxGoalRounds: parsed.maxGoalRounds }
      if (!canArmNow(activation)) return activationRefusal('create')
      let result
      try {
        result = await store.command(commandId, async (view, lookup, events) => {
          const existing = lookup(commandId)
          if (existing) {
            if (!matchesCreate(existing, desired, commandId)) throw conflictFailure()
            // The lifecycle compares the omitted value with the canonical
            // receipt, including the older default. A changed limit conflicts.
            return { ...existing, maxGoalRounds: desired.maxGoalRounds }
          }
          if (options.control && !await options.control.legacyFree())
            throw new GoalToolFailure('GOAL_TOOL_GOAL_EXISTS',
              'An earlier session goal is unfinished or could not be checked. No new goal was created.')
          const current = view.goal
          if (current && current.status !== 'complete')
            throw new GoalToolFailure(
              'GOAL_TOOL_GOAL_EXISTS',
              `Goal "${current.ref.id}" is still ${current.status}. Read it with get_goal. Use edit to refine it or replace for a distinct task.`,
            )
          // A late first call must not undo a clear or adopt a completed
          // successor's ref. Verify the input against this exact snapshot.
          options.control?.check(ctx, 'create', view)
          const cleared = events?.findLast(event => event.command.type === 'clear')
          if ((!current && view.seq > 0 && cleared?.seq !== view.seq) ||
              ((cleared || (current && options.canCreateGoal)) &&
                options.canCreateGoal?.(ctx.inputId, cleared?.seq ?? view.seq, current?.ref) !== true))
            throw new GoalToolFailure(
              'GOAL_TOOL_STALE_REVISION',
              'The goal changed. Wait for a new user request before creating another goal.',
            )
          if (!canArmNow(activation))
            throw new GoalToolFailure(
              'GOAL_ACTIVATION_UNAVAILABLE',
              'No continuation coordinator is available to arm a new goal. Nothing was recorded.',
            )
          return {
            type: 'create',
            commandId,
            actor: 'user',
            expected: current ? { ...current.ref } : null,
            objective: desired.objective,
            maxGoalRounds: desired.maxGoalRounds ?? DEFAULT_MAX_GOAL_ROUNDS,
          }
        })
      } catch (cause) {
        return failureFrom(cause, 'create')
      }
      if (!result)
        return toolError('GOAL_TOOL_COMMAND_REJECTED', 'The goal was not recorded. No changes were made.')
      // Recognizing an older default is read-only. It cannot grant fresh work.
      if (result.status === 'duplicate' && desired.maxGoalRounds === undefined && result.goal?.maxGoalRounds != null)
        return getGoal.execute({}, ctx)
      return finish(result, 'create', origin, coordinate, commandId, ctx)
    },
  }

  const updateGoal = {
    definition: {
      name: 'update_goal',
      description: UPDATE_GOAL_DESCRIPTION,
      inputSchema: UPDATE_GOAL_INPUT_SCHEMA,
    },
    effect: 'write',
    requiresLiveAdmission: true,
    async execute(args, ctx) {
      const prepared = prepare(ctx)
      if (prepared.error) return prepared.error
      const parsed = parseUpdateArgs(args)
      if (parsed.error) return parsed.error
      const { goalId, revision, action, objective, maxGoalRounds, blockedReason } = parsed
      const origin = readOrigin(originFor, ctx.inputId)
      const human = isHumanOrigin(origin)
      const goalRound = goalOrigin(origin)
      const change = CHANGE_ACTIONS.includes(action)
      if (action === 'pause' || action === 'resume') {
        if (!human) return authorityFailure(action)
      } else if (!human && !goalRound) return authorityFailure(action)
      if (change && !human && (!options.control || !activation?.change || maxGoalRounds))
        return authorityFailure(action)

      if (action === 'blocked' && (blockedReason === undefined || blockedReason.trim().length === 0))
        return toolError(
          'GOAL_TOOL_INVALID_UPDATE',
          'blocked_reason is required and must be non-empty when action is blocked.',
        )

      let editReplacement
      if (action === 'edit') {
        const nextObjective =
          objective === undefined || objective === '' ? undefined : objective.trim()
        if (objective !== undefined && objective !== '' && nextObjective.length === 0)
          return toolError(
            'GOAL_TOOL_INVALID_UPDATE',
            'objective must be non-empty when provided as a replacement.',
          )
        let nextMax
        if (maxGoalRounds !== undefined && maxGoalRounds !== 0) {
          if (!isPositiveSafeInteger(maxGoalRounds))
            return toolError(
              'GOAL_TOOL_INVALID_UPDATE',
              'max_goal_rounds must be a positive safe integer when replacing the cap.',
            )
          nextMax = maxGoalRounds
        }
        if (nextObjective === undefined && nextMax === undefined)
          return toolError(
            'GOAL_TOOL_INVALID_UPDATE',
            'action edit requires a non-empty objective or a positive max_goal_rounds replacement.',
          )
        editReplacement = {
          ...(nextObjective !== undefined && { objective: nextObjective }),
          ...(nextMax !== undefined && { maxGoalRounds: nextMax }),
        }
      }

      const coordinateErrorValue = coordinateError(ctx)
      if (coordinateErrorValue) return coordinateErrorValue
      const coordinate = toolCoordinate(ctx)
      const commandId = commandIdFor(sessionId, coordinate, action)
      if (action === 'resume' && !canArmNow(activation))
        return activationRefusal('resume', goalId, revision)
      let result
      try {
        const commit = () => store.command(commandId, (view, lookup, events) => {
          const existing = lookup(commandId)
          if (existing) {
            if (
              !matchesUpdate(existing, {
                commandId,
                sessionId,
                goalId,
                revision,
                action,
                objective,
                editReplacement,
                blockedReason,
              })
            )
              throw conflictFailure()
            return existing
          }
          const goal = view.goal
          if (!goal)
            throw new GoalToolFailure(
              'GOAL_TOOL_NOT_FOUND',
              'No goal is current in this session. Call get_goal before updating.',
            )
          if (action === 'complete' || action === 'blocked' || change) {
            if (!human) {
              if (!goalOriginMatches(goalRound, goal))
                throw new GoalToolFailure(
                  'GOAL_TOOL_AUTHORITY_REQUIRED',
                  'This goal turn is stale: its goal id, revision, or round no longer matches the current active open goal round. No changes were recorded.',
                )
              if (action === 'blocked' && goal.roundsStarted < blockedAfterConsecutiveRounds)
                throw new GoalToolFailure(
                  'GOAL_TOOL_BLOCK_THRESHOLD',
                  `blocked requires at least ${blockedAfterConsecutiveRounds} consecutive goal rounds; the current goal has ${goal.roundsStarted}. No changes were recorded.`,
                )
            }
          }
          if (goal.ref.id !== goalId || goal.ref.revision !== revision)
            throw new GoalToolFailure(
              'GOAL_TOOL_STALE_REVISION',
              `Goal changed before this update was saved. Current goal is "${goal.ref.id}" revision ${goal.ref.revision}. Call get_goal and retry with the exact goal_id and revision.`,
            )
          const expected = { ...goal.ref }
          if (change) {
            ctx.signal.throwIfAborted()
            if (action === 'replace' && !human && activation?.awaitingAcceptance?.(ctx.inputId))
              throw new GoalToolFailure('GOAL_TOOL_VERIFICATION_REQUIRED',
                'The user explicitly requested acceptance. Wait for it before replacing this goal.')
            if (goal.status === 'complete' && action === 'edit')
              throw new GoalToolFailure('GOAL_TOOL_GOAL_COMPLETE', 'The goal is complete. Use replace for a new objective.')
            if (options.control && !options.control.canChange(ctx, goal))
              throw new GoalToolFailure('GOAL_TOOL_AUTHORITY_REQUIRED',
                'The live input no longer owns this goal revision. No changes were recorded.')
          }
          if (action === 'resume') {
            if (goal.status === 'paused')
              throw new GoalToolFailure(
                'GOAL_TOOL_RESUME_PAUSED',
                'The model cannot resume a paused goal; the user must resume it from the goal control or CLI. No changes were recorded.',
              )
            if (options.canResumeGoal && !options.canResumeGoal(ctx.inputId, goal.ref))
              throw new GoalToolFailure(
                'GOAL_TOOL_CONTINUATION_REQUIRED',
                'The user has not requested resuming this goal version. Do not retry this action. Answer the current question only.',
              )
            if (view.budget?.exhausted)
              throw new GoalToolFailure(
                'GOAL_TOOL_BUDGET_EXHAUSTED',
                tokenLimitMessage,
              )
            if (goalRoundStateV3(goal).limitReached)
              throw new GoalToolFailure(
                'GOAL_TOOL_ROUND_LIMIT',
                roundLimitMessage,
              )
            if (!canArmNow(activation))
              throw new GoalToolFailure(
                'GOAL_ACTIVATION_UNAVAILABLE',
                'No continuation coordinator is available to arm the resumed goal. Nothing was recorded.',
              )
          }
          switch (action) {
            case 'clear':
              return { type: action, commandId, actor: 'model', expected }
            case 'replace':
              return { type: action, commandId, actor: 'model', expected, objective: objective.trim() }
            case 'edit':
              return {
                type: 'edit',
                commandId,
                actor: editReplacement.maxGoalRounds === undefined ? 'model' : 'user',
                expected,
                ...editReplacement,
              }
            case 'pause':
              return { type: 'pause', commandId, actor: 'user', expected }
            case 'resume':
              return { type: 'resume', commandId, actor: 'user', expected }
            case 'complete':
              return completionEvidence(options.evidenceSource, goal, ctx, events).then(({ reason, evidence, waitingForAcceptance, missingFile }) => {
                options.control?.check(ctx, 'complete', view)
                if (waitingForAcceptance && !human) activation?.waitForAcceptance?.(ctx.inputId, expected)
                const parked = missingFile && activation?.missingEvidence?.(ctx.inputId, expected, ctx.request, missingFile)
                if (reason) throw new GoalToolFailure(
                  GOAL_V3_TOOL_ERROR_CODES.verificationRequired,
                  reason + (parked ? ' The same evidence is still missing. Report the blocker; automatic continuation will stop after this reply.'
                    : ' The goal remains open. Inspect the original evidence before taking further action.'),
                )
                return { type: 'complete', commandId, actor: 'model', expected,
                  ...(evidence.length && { evidence }) }
              })
            case 'blocked':
              return {
                type: 'blocked',
                commandId,
                actor: 'model',
                expected,
                reason: { code: 'model-reported', message: blockedReason.trim() },
              }
            default:
              throw conflictFailure()
          }
        })
        result = change && activation?.change
          ? await activation.change({
              action, commandId, expected: { sessionId, id: goalId, revision },
              origin: originSnapshot(origin), ...coordinate,
            }, commit)
          : await commit()
        if (change && result?.status === 'applied') options.control?.changed(ctx, result.goal?.ref)
      } catch (cause) {
        return failureFrom(cause, action)
      }
      if (!result)
        return toolError('GOAL_TOOL_COMMAND_REJECTED', 'The goal was not updated. No changes were made.')
      return finish(result, action, origin, coordinate, commandId)
    },
  }

  return Object.freeze([getGoal, createGoal, updateGoal])
}
