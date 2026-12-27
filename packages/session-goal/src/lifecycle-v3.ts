/**
 * Additive goal lifecycle v3.
 *
 * Create and replace start a new goal at revision 1. Edit, pause, resume,
 * complete, blocked, and clear advance the revision. A journal sequence orders every
 * accepted command, including token metering and round bookkeeping. Token
 * budgets and round counters therefore never invalidate a lifecycle `GoalRef`.
 *
 * This module is pure: it performs no I/O and records host-attested actor
 * labels without authenticating them.
 */

/** Automatic rounds have no default ceiling. A finite limit is explicit. */
export const DEFAULT_MAX_GOAL_ROUNDS = null

export type GoalActorV3 = 'user' | 'host' | 'model'

export type GoalStatusV3 = 'active' | 'paused' | 'blocked' | 'complete'

export interface GoalRefV3 {
  readonly sessionId: string
  readonly id: string
  readonly revision: number
}

export interface GoalBlockReasonV3 {
  /** Lower-kebab-case policy code, for example `model-reported` or `round-limit`. */
  readonly code: string
  readonly message: string
}

export interface GoalCompletionV3 {
  readonly actor: GoalActorV3
  readonly evidence: readonly string[]
  readonly revision: number
}

export interface SessionGoalV3 {
  readonly ref: GoalRefV3
  readonly objective: string
  readonly status: GoalStatusV3
  /** Number of rounds admitted for this goal; equal to the highest round number. */
  readonly roundsStarted: number
  /** Number of admitted rounds that have been closed. */
  readonly roundsClosed: number
  /** The one admitted but not yet closed round, or null. */
  readonly openRound: number | null
  readonly maxGoalRounds: number | null
  /** Present exactly while status is `blocked`. */
  readonly blockedReason?: GoalBlockReasonV3
  /** Present after `complete` and retained by later accounting on this goal. */
  readonly completion?: GoalCompletionV3
  readonly budgetTokens: number | null
  readonly usedTokens: number
}

export interface GoalBlockInputV3 {
  readonly code: string
  /** Required except for the host-only `round-limit` code, which has a canonical message. */
  readonly message?: string
}

interface CommandIdentityV3 {
  readonly commandId: string
}

interface UpdateIdentityV3 extends CommandIdentityV3 {
  readonly expected: GoalRefV3
}

export type GoalCommandV3 =
  | (CommandIdentityV3 & {
      readonly type: 'create'
      readonly actor: 'user'
      readonly expected: GoalRefV3 | null
      readonly objective: string
      /** Identity of optional host control effects. This digest grants no capabilities. */
      readonly activationDigest?: string
      readonly maxGoalRounds?: number | null
      readonly budgetTokens?: number
    })
  | (UpdateIdentityV3 & {
      readonly type: 'edit'
      readonly actor: 'user'
      readonly objective?: string
      /** Omit to keep the current limit. Null removes it. */
      readonly maxGoalRounds?: number | null
      readonly budgetTokens?: number | null
    })
  | (UpdateIdentityV3 & {
      readonly type: 'edit'
      readonly actor: 'model'
      readonly objective: string
      readonly maxGoalRounds?: never
      readonly budgetTokens?: never
    })
  | (UpdateIdentityV3 & { readonly type: 'replace'; readonly actor: 'model'; readonly objective: string })
  | (UpdateIdentityV3 & { readonly type: 'pause'; readonly actor: 'user' | 'host' })
  | (UpdateIdentityV3 & { readonly type: 'clear'; readonly actor: 'user' | 'model' })
  | (UpdateIdentityV3 & { readonly type: 'resume'; readonly actor: 'user'; readonly activationDigest?: string })
  | (UpdateIdentityV3 & {
      readonly type: 'complete'
      readonly actor: GoalActorV3
      readonly evidence?: readonly string[]
    })
  | (UpdateIdentityV3 & {
      readonly type: 'blocked'
      readonly actor: GoalActorV3
      readonly reason: GoalBlockInputV3
    })
  | (UpdateIdentityV3 & {
      readonly type: 'record-usage'
      readonly actor: 'host'
      readonly tokens: number
    })
  | (UpdateIdentityV3 & { readonly type: 'admit-round'; readonly actor: 'host' })
  | (UpdateIdentityV3 & { readonly type: 'close-round'; readonly actor: 'host' })

export interface GoalEventV3 {
  readonly version: 3
  readonly sessionId: string
  readonly seq: number
  readonly command: GoalCommandV3
}

type ReceiptV3 = { readonly seq: number; readonly revision: number; readonly signature: string }
const receiptsKeyV3: unique symbol = Symbol('session-goal-v3 receipts')

export interface SessionGoalStateV3 {
  readonly sessionId: string
  readonly goal: SessionGoalV3 | null
  readonly [receiptsKeyV3]: ReadonlyMap<string, ReceiptV3>
}

export type GoalRejectionV3 =
  | 'invalid-command'
  | 'command-conflict'
  | 'stale-ref'
  | 'unfinished-goal'
  | 'goal-complete'
  | 'invalid-transition'
  | 'round-limit'
  | 'round-in-progress'
  | 'no-open-round'
  | 'budget-exhausted'
  | 'overflow'

export type GoalTransitionV3 =
  | { readonly kind: 'applied'; readonly state: SessionGoalStateV3; readonly event: GoalEventV3 }
  | { readonly kind: 'duplicate'; readonly revision: number; readonly seq: number }
  | { readonly kind: 'rejected'; readonly reason: GoalRejectionV3 }

const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const positiveCount = (value: unknown): value is number => count(value) && value > 0
const atLimit = (used: number, limit: number | null): boolean => limit !== null && used >= limit
const blockCode = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u.test(value)

function canonicalBlockInput(value: unknown): GoalBlockInputV3 | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { code, message } = value as { readonly code?: unknown; readonly message?: unknown }
  if (!blockCode(code)) return undefined
  if (code === 'round-limit') {
    if (message !== undefined && !text(message)) return undefined
    return Object.freeze({ code, ...(message !== undefined && { message: message.trim() }) })
  }
  if (!text(message)) return undefined
  return Object.freeze({ code, message: message.trim() })
}

function canonicalCommand(value: GoalCommandV3): GoalCommandV3 | undefined {
  if (!value || !text(value.commandId)) return undefined
  const { commandId, actor, type, expected } = value
  if (
    expected !== null &&
    (!expected || !text(expected.sessionId) || !text(expected.id) || !positiveCount(expected.revision))
  ) {
    return undefined
  }
  const ref =
    expected === null
      ? null
      : Object.freeze({
          sessionId: expected.sessionId,
          id: expected.id,
          revision: expected.revision,
        })
  const digest = type === 'create' || type === 'resume' ? value.activationDigest : undefined
  if (digest !== undefined && (typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest))) return undefined
  const activation = digest === undefined ? {} : { activationDigest: digest }
  if (type === 'create') {
    if (actor !== 'user' || !text(value.objective)) return undefined
    const maxGoalRounds = value.maxGoalRounds ?? DEFAULT_MAX_GOAL_ROUNDS
    if (maxGoalRounds !== null && !positiveCount(maxGoalRounds)) return undefined
    if (value.budgetTokens !== undefined && !positiveCount(value.budgetTokens)) return undefined
    return Object.freeze({
      type,
      commandId,
      actor,
      expected: ref,
      objective: value.objective.trim(),
      maxGoalRounds,
      ...activation,
      ...(value.budgetTokens !== undefined && { budgetTokens: value.budgetTokens }),
    })
  }
  if (ref === null) return undefined
  const identity = { commandId, expected: ref }
  if (type === 'replace' || (type === 'edit' && actor === 'model')) {
    if (
      actor !== 'model' || !text(value.objective) ||
      Object.keys(value).some(key => !['type', 'commandId', 'actor', 'expected', 'objective'].includes(key))
    ) return undefined
    return Object.freeze({ type, ...identity, actor, objective: value.objective.trim() })
  }
  switch (type) {
    case 'edit': {
      const { objective, maxGoalRounds, budgetTokens } = value
      if (actor !== 'user') return undefined
      if (objective === undefined && maxGoalRounds === undefined && budgetTokens === undefined) return undefined
      if (objective !== undefined && !text(objective)) return undefined
      if (maxGoalRounds !== undefined && maxGoalRounds !== null && !positiveCount(maxGoalRounds)) return undefined
      if (budgetTokens !== undefined && budgetTokens !== null && !positiveCount(budgetTokens)) return undefined
      return Object.freeze({
        type,
        ...identity,
        actor,
        ...(objective !== undefined && { objective: objective.trim() }),
        ...(maxGoalRounds !== undefined && { maxGoalRounds }),
        ...(budgetTokens !== undefined && { budgetTokens }),
      })
    }
    case 'pause':
      if (actor !== 'user' && actor !== 'host') return undefined
      return Object.freeze({ type, ...identity, actor })
    case 'clear':
      if ((actor !== 'user' && actor !== 'model') ||
          Object.keys(value).some(key => !['type', 'commandId', 'actor', 'expected'].includes(key)))
        return undefined
      return Object.freeze({ type, ...identity, actor })
    case 'resume':
      return actor === 'user' ? Object.freeze({ type, ...identity, actor, ...activation }) : undefined
    case 'complete': {
      if (actor !== 'user' && actor !== 'host' && actor !== 'model') return undefined
      let evidence: readonly string[] | undefined
      if (value.evidence !== undefined) {
        if (!Array.isArray(value.evidence)) return undefined
        const copy = Array.from(value.evidence)
        if (!copy.every(text)) return undefined
        evidence = Object.freeze(copy)
      }
      return Object.freeze({
        type,
        ...identity,
        actor,
        ...(evidence !== undefined && { evidence }),
      })
    }
    case 'blocked': {
      if (actor !== 'user' && actor !== 'host' && actor !== 'model') return undefined
      const reason = canonicalBlockInput(value.reason)
      if (!reason) return undefined
      // A model may only report its own blockage. Host-only policy codes such
      // as round-limit cannot be claimed by the model or by a user command.
      if (actor === 'model' && reason.code !== 'model-reported') return undefined
      if (reason.code === 'round-limit' && actor !== 'host') return undefined
      return Object.freeze({ type, ...identity, actor, reason })
    }
    case 'record-usage':
      if (actor !== 'host' || !count(value.tokens)) return undefined
      return Object.freeze({ type, ...identity, actor, tokens: value.tokens })
    case 'admit-round':
    case 'close-round':
      return actor === 'host' ? Object.freeze({ type, ...identity, actor }) : undefined
    default:
      return undefined
  }
}

function revisionAfter(goal: SessionGoalV3): number | undefined {
  const revision = goal.ref.revision + 1
  return Number.isSafeInteger(revision) ? revision : undefined
}

function advance(
  sessionId: string,
  goal: SessionGoalV3 | null,
  command: GoalCommandV3,
  seq: number,
): SessionGoalV3 | { readonly cleared: true; readonly ref: GoalRefV3 } | GoalRejectionV3 {
  const current = goal?.ref ?? null
  if (
    command.expected?.sessionId !== current?.sessionId ||
    command.expected?.id !== current?.id ||
    command.expected?.revision !== current?.revision
  ) {
    return 'stale-ref'
  }
  if (!positiveCount(seq)) return 'overflow'

  if (command.type === 'create' || command.type === 'replace') {
    const unfinished = goal?.status === 'complete' ? null : goal
    if (command.type === 'create' && unfinished) return 'unfinished-goal'
    // Count every admission, including the round requesting the replacement.
    // Each successor owns fresh counters under the remaining shared limits.
    if (unfinished && atLimit(unfinished.roundsStarted, unfinished.maxGoalRounds)) return 'round-limit'
    if (unfinished && atLimit(unfinished.usedTokens, unfinished.budgetTokens)) return 'budget-exhausted'
    const maxGoalRounds = unfinished?.maxGoalRounds != null
      ? unfinished.maxGoalRounds - unfinished.roundsStarted
      : command.type === 'create' ? command.maxGoalRounds ?? DEFAULT_MAX_GOAL_ROUNDS : null
    const budgetTokens = unfinished?.budgetTokens != null
      ? unfinished.budgetTokens - unfinished.usedTokens
      : command.type === 'create' ? command.budgetTokens ?? null : null
    return Object.freeze({
      ref: Object.freeze({ sessionId, id: command.commandId, revision: 1 }),
      objective: command.objective,
      status: unfinished?.status === 'paused' ? 'paused' : 'active',
      roundsStarted: 0,
      roundsClosed: 0,
      openRound: null,
      maxGoalRounds,
      budgetTokens,
      usedTokens: 0,
    })
  }

  if (!goal) return 'stale-ref'
  if (goal.status === 'complete') {
    if (
      (command.type === 'edit' && command.actor === 'model') ||
      command.type === 'pause' ||
      command.type === 'resume' ||
      command.type === 'complete' ||
      command.type === 'blocked' ||
      command.type === 'admit-round'
    ) {
      return 'goal-complete'
    }
  }

  switch (command.type) {
    case 'clear': {
      // Keep the last revision in the command receipt. An in-flight round
      // retains its original admission and accounting history.
      const revision = revisionAfter(goal)
      if (revision === undefined) return 'overflow'
      return { cleared: true, ref: { ...goal.ref, revision } }
    }
    case 'edit': {
      const revision = revisionAfter(goal)
      if (revision === undefined) return 'overflow'
      const maxGoalRounds = command.maxGoalRounds === undefined ? goal.maxGoalRounds : command.maxGoalRounds
      if (maxGoalRounds !== null && maxGoalRounds < goal.roundsStarted) return 'invalid-transition'
      return Object.freeze({
        ...goal,
        ref: Object.freeze({ ...goal.ref, revision }),
        objective: command.objective ?? goal.objective,
        maxGoalRounds,
        budgetTokens: command.budgetTokens === undefined ? goal.budgetTokens : command.budgetTokens,
      })
    }
    case 'pause': {
      if (goal.status !== 'active') return 'invalid-transition'
      const revision = revisionAfter(goal)
      if (revision === undefined) return 'overflow'
      return Object.freeze({
        ...goal,
        ref: Object.freeze({ ...goal.ref, revision }),
        status: 'paused',
      })
    }
    case 'resume': {
      if (goal.status !== 'active' && goal.status !== 'paused' && goal.status !== 'blocked') {
        return 'invalid-transition'
      }
      if (atLimit(goal.roundsStarted, goal.maxGoalRounds)) return 'round-limit'
      if (atLimit(goal.usedTokens, goal.budgetTokens)) return 'budget-exhausted'
      const revision = revisionAfter(goal)
      if (revision === undefined) return 'overflow'
      // Resume clears a former blocker and never carries stale completion data.
      return Object.freeze({
        ref: Object.freeze({ ...goal.ref, revision }),
        objective: goal.objective,
        status: 'active',
        roundsStarted: goal.roundsStarted,
        roundsClosed: goal.roundsClosed,
        openRound: goal.openRound,
        maxGoalRounds: goal.maxGoalRounds,
        budgetTokens: goal.budgetTokens,
        usedTokens: goal.usedTokens,
      })
    }
    case 'complete': {
      if (goal.status === 'complete') return 'goal-complete'
      const revision = revisionAfter(goal)
      if (revision === undefined) return 'overflow'
      const evidence: readonly string[] = Object.freeze(
        command.evidence === undefined ? [] : [...command.evidence],
      )
      return Object.freeze({
        ref: Object.freeze({ ...goal.ref, revision }),
        objective: goal.objective,
        status: 'complete',
        roundsStarted: goal.roundsStarted,
        roundsClosed: goal.roundsClosed,
        openRound: goal.openRound,
        maxGoalRounds: goal.maxGoalRounds,
        completion: Object.freeze({ actor: command.actor, evidence, revision }),
        budgetTokens: goal.budgetTokens,
        usedTokens: goal.usedTokens,
      })
    }
    case 'blocked': {
      if (goal.status !== 'active') return 'invalid-transition'
      const { code } = command.reason
      if (code === 'round-limit' && !atLimit(goal.roundsStarted, goal.maxGoalRounds)) return 'invalid-transition'
      const revision = revisionAfter(goal)
      if (revision === undefined) return 'overflow'
      const message =
        code === 'round-limit'
          ? (command.reason.message ?? `Goal reached its configured limit of ${goal.maxGoalRounds} rounds.`)
          : (command.reason.message as string)
      return Object.freeze({
        ref: Object.freeze({ ...goal.ref, revision }),
        objective: goal.objective,
        status: 'blocked',
        roundsStarted: goal.roundsStarted,
        roundsClosed: goal.roundsClosed,
        openRound: goal.openRound,
        maxGoalRounds: goal.maxGoalRounds,
        blockedReason: Object.freeze({ code, message }),
        budgetTokens: goal.budgetTokens,
        usedTokens: goal.usedTokens,
      })
    }
    case 'record-usage': {
      const usedTokens = goal.usedTokens + command.tokens
      if (!Number.isSafeInteger(usedTokens)) return 'overflow'
      // Metering only: status, lifecycle revision, counters, and completion stay put.
      return Object.freeze({ ...goal, usedTokens })
    }
    case 'admit-round': {
      if (goal.status !== 'active') return 'invalid-transition'
      if (goal.openRound !== null) return 'round-in-progress'
      if (atLimit(goal.roundsStarted, goal.maxGoalRounds)) return 'round-limit'
      if (atLimit(goal.usedTokens, goal.budgetTokens)) return 'budget-exhausted'
      const round = goal.roundsStarted + 1
      if (!Number.isSafeInteger(round)) return 'overflow'
      return Object.freeze({ ...goal, roundsStarted: round, openRound: round })
    }
    case 'close-round': {
      if (goal.openRound === null) return 'no-open-round'
      const roundsClosed = goal.roundsClosed + 1
      if (!Number.isSafeInteger(roundsClosed)) return 'overflow'
      return Object.freeze({ ...goal, roundsClosed, openRound: null })
    }
  }
}

function snapshot(
  sessionId: string,
  goal: SessionGoalV3 | null,
  receipts: ReadonlyMap<string, ReceiptV3>,
): SessionGoalStateV3 {
  return Object.freeze({ sessionId, goal, [receiptsKeyV3]: receipts })
}

/** Decide one explicit v3 command. Persist the returned event before publishing its state. */
export function transitionSessionGoalV3(state: SessionGoalStateV3, input: GoalCommandV3): GoalTransitionV3 {
  const command = canonicalCommand(input)
  if (!command) return { kind: 'rejected', reason: 'invalid-command' }
  const signature = JSON.stringify(command)
  const receipts = state[receiptsKeyV3]
  const previous = receipts.get(command.commandId)
  if (previous) {
    // Earlier v3 writers expanded an omitted cap to 256 in the receipt.
    // Recognize that original request only on retry. Never change its cap,
    // infer a cap for new work or accept an explicit null as a replay of 256.
    const legacyRetry = command.type === 'create' && input.type === 'create' && input.maxGoalRounds === undefined &&
      previous.signature === JSON.stringify({ ...command, maxGoalRounds: 256 })
    return previous.signature === signature || legacyRetry
      ? { kind: 'duplicate', revision: previous.revision, seq: previous.seq }
      : { kind: 'rejected', reason: 'command-conflict' }
  }

  const seq = receipts.size + 1
  if (!Number.isSafeInteger(seq)) return { kind: 'rejected', reason: 'overflow' }
  const goal = advance(state.sessionId, state.goal, command, seq)
  if (typeof goal === 'string') return { kind: 'rejected', reason: goal }
  const event: GoalEventV3 = Object.freeze({ version: 3, sessionId: state.sessionId, seq, command })
  const nextReceipts = new Map(receipts)
  nextReceipts.set(command.commandId, { seq, revision: goal.ref.revision, signature })
  return { kind: 'applied', state: snapshot(state.sessionId, 'cleared' in goal ? null : goal, nextReceipts), event }
}

/** Restore a session in journal order. An empty journal creates an empty state. */
export function replaySessionGoalV3(sessionId: string, events: Iterable<GoalEventV3> = []): SessionGoalStateV3 {
  if (!text(sessionId)) throw new TypeError('Invalid session goal v3 session ID.')
  let goal: SessionGoalV3 | null = null
  const receipts = new Map<string, ReceiptV3>()
  for (const event of events) {
    if (!event || event.version !== 3 || event.sessionId !== sessionId || !positiveCount(event.seq)) {
      throw new TypeError('Invalid session goal v3 event envelope.')
    }
    const command = canonicalCommand(event.command)
    if (!command) throw new TypeError('Invalid session goal v3 event command.')
    const signature = JSON.stringify(command)
    const previous = receipts.get(command.commandId)
    if (previous) {
      if (previous.seq !== event.seq || previous.signature !== signature) {
        throw new Error('Conflicting session goal v3 event for command ' + command.commandId + '.')
      }
      continue
    }
    const seq = receipts.size + 1
    if (event.seq !== seq) throw new Error('Out-of-order session goal v3 event sequence.')
    const next = advance(sessionId, goal, command, seq)
    if (typeof next === 'string') throw new Error('Invalid session goal v3 history: ' + next + '.')
    goal = 'cleared' in next ? null : next
    receipts.set(command.commandId, { seq, revision: next.ref.revision, signature })
  }
  return snapshot(sessionId, goal, receipts)
}

export interface GoalRoundStateV3 {
  readonly roundsStarted: number
  readonly roundsClosed: number
  readonly openRound: number | null
  readonly maxGoalRounds: number | null
  /** Remaining rounds, or null when there is no limit. */
  readonly remaining: number | null
  readonly limitReached: boolean
  /** Whether the next host `admit-round` would be accepted. */
  readonly canAdmit: boolean
}

/** Read round counts and admission capacity without mutating the goal. */
export function goalRoundStateV3(goal: SessionGoalV3): GoalRoundStateV3 {
  const limitReached = atLimit(goal.roundsStarted, goal.maxGoalRounds)
  return Object.freeze({
    roundsStarted: goal.roundsStarted,
    roundsClosed: goal.roundsClosed,
    openRound: goal.openRound,
    maxGoalRounds: goal.maxGoalRounds,
    remaining: goal.maxGoalRounds === null ? null : Math.max(0, goal.maxGoalRounds - goal.roundsStarted),
    limitReached,
    canAdmit:
      goal.status === 'active' &&
      goal.openRound === null &&
      !limitReached &&
      !atLimit(goal.usedTokens, goal.budgetTokens),
  })
}

export interface GoalBudgetStateV3 {
  readonly budgetTokens: number | null
  readonly usedTokens: number
  /** Remaining tokens, or null when no budget was set; never negative. */
  readonly remainingTokens: number | null
  readonly exhausted: boolean
  /** Recorded overshoot past an explicit limit, or zero. */
  readonly overBy: number
}

/** Read token metering separately from lifecycle state. */
export function goalBudgetStateV3(goal: SessionGoalV3): GoalBudgetStateV3 {
  const exhausted = atLimit(goal.usedTokens, goal.budgetTokens)
  const overBy =
    goal.budgetTokens !== null && goal.usedTokens > goal.budgetTokens ? goal.usedTokens - goal.budgetTokens : 0
  return Object.freeze({
    budgetTokens: goal.budgetTokens,
    usedTokens: goal.usedTokens,
    remainingTokens: goal.budgetTokens === null ? null : Math.max(0, goal.budgetTokens - goal.usedTokens),
    exhausted,
    overBy,
  })
}

/**
 * Build the canonical host round-limit block once an active goal has closed
 * its final allowed round. Returns undefined while blocking is not due.
 */
export function goalRoundLimitBlockV3(goal: SessionGoalV3, commandId: string): GoalCommandV3 | undefined {
  if (!text(commandId)) return undefined
  if (goal.status !== 'active' || goal.openRound !== null || !atLimit(goal.roundsStarted, goal.maxGoalRounds)) {
    return undefined
  }
  return Object.freeze({
    type: 'blocked',
    commandId,
    actor: 'host',
    expected: Object.freeze({ ...goal.ref }),
    reason: Object.freeze({
      code: 'round-limit',
      message: `Goal reached its configured limit of ${goal.maxGoalRounds} rounds.`,
    }),
  })
}
