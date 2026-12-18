export interface GoalRef {
  readonly sessionId: string
  readonly id: string
  readonly revision: number
}

export type GoalStatus = 'active' | 'paused' | 'budget-exhausted' | 'complete'

export interface GoalCompletion {
  readonly actor: 'user' | 'host'
  readonly evidence: readonly string[]
  readonly revision: number
}

export interface SessionGoal {
  readonly ref: GoalRef
  readonly objective: string
  readonly status: GoalStatus
  readonly budgetTokens: number | null
  readonly usedTokens: number
  readonly completion?: GoalCompletion
}

interface CommandIdentity {
  readonly commandId: string
}

interface UpdateIdentity extends CommandIdentity {
  readonly expected: GoalRef
}

export type GoalCommand =
  | (CommandIdentity & {
      readonly type: 'create'
      readonly actor: 'user'
      readonly expected: GoalRef | null
      readonly objective: string
      readonly budgetTokens?: number
    })
  | (UpdateIdentity & {
      readonly type: 'change'
      readonly actor: 'user'
      readonly objective?: string
      readonly budgetTokens?: number | null
    })
  | (UpdateIdentity & { readonly type: 'pause' | 'resume' | 'clear'; readonly actor: 'user' })
  | (UpdateIdentity & {
      readonly type: 'complete'
      readonly actor: 'user' | 'host'
      readonly evidence: readonly string[]
    })
  | (UpdateIdentity & { readonly type: 'record-usage'; readonly actor: 'host'; readonly tokens: number })

export interface GoalEvent {
  readonly version: 1 | 2
  readonly sessionId: string
  readonly revision: number
  readonly command: GoalCommand
}

type Receipt = { revision: number; signature: string }
const receiptsKey: unique symbol = Symbol('session-goal receipts')

export interface SessionGoalState {
  readonly sessionId: string
  readonly goal: SessionGoal | null
  readonly [receiptsKey]: ReadonlyMap<string, Receipt>
}

export type GoalRejection =
  | 'invalid-command'
  | 'command-conflict'
  | 'stale-ref'
  | 'unfinished-goal'
  | 'goal-complete'
  | 'budget-exhausted'
  | 'overflow'

export type GoalTransition =
  | { readonly kind: 'applied'; readonly state: SessionGoalState; readonly event: GoalEvent }
  | { readonly kind: 'duplicate'; readonly revision: number }
  | { readonly kind: 'rejected'; readonly reason: GoalRejection }

const text = (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const positiveCount = (value: unknown): value is number => count(value) && value > 0
const atLimit = (tokens: number, budget: number | null) => budget !== null && tokens >= budget

function canonicalCommand(value: GoalCommand): GoalCommand | undefined {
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
  if (type === 'create') {
    if (actor !== 'user' || !text(value.objective)) return undefined
    if (value.budgetTokens !== undefined && !positiveCount(value.budgetTokens)) return undefined
    return Object.freeze({
      type,
      commandId,
      actor,
      expected: ref,
      objective: value.objective,
      ...(value.budgetTokens !== undefined && { budgetTokens: value.budgetTokens }),
    })
  }
  if (ref === null) return undefined
  const identity = { commandId, expected: ref }
  switch (type) {
    case 'change': {
      const { objective, budgetTokens } = value
      if (actor !== 'user' || (objective === undefined && budgetTokens === undefined)) return undefined
      if (objective !== undefined && !text(objective)) return undefined
      if (budgetTokens != null && !positiveCount(budgetTokens)) return undefined
      return Object.freeze({
        type,
        ...identity,
        actor,
        ...(objective !== undefined && { objective }),
        ...(budgetTokens !== undefined && { budgetTokens }),
      })
    }
    case 'pause':
    case 'resume':
    case 'clear':
      return actor === 'user' ? Object.freeze({ type, ...identity, actor }) : undefined
    case 'complete': {
      if (actor !== 'user' && actor !== 'host') return undefined
      if (!Array.isArray(value.evidence) || value.evidence.length === 0) return undefined
      const evidence = Array.from(value.evidence)
      if (!evidence.every(text)) return undefined
      return Object.freeze({ type, ...identity, actor, evidence: Object.freeze(evidence) })
    }
    case 'record-usage':
      if (actor !== 'host' || !count(value.tokens)) return undefined
      return Object.freeze({ type, ...identity, actor, tokens: value.tokens })
    default:
      return undefined
  }
}

function advance(
  sessionId: string,
  goal: SessionGoal | null,
  command: GoalCommand,
  revision: number,
): SessionGoal | GoalRejection | null {
  const current = goal?.ref ?? null
  if (
    command.expected?.sessionId !== current?.sessionId ||
    command.expected?.id !== current?.id ||
    command.expected?.revision !== current?.revision
  ) {
    return 'stale-ref'
  }
  if (!Number.isSafeInteger(revision)) return 'overflow'

  if (command.type === 'create') {
    if (goal && goal.status !== 'complete') return 'unfinished-goal'
    return Object.freeze({
      ref: Object.freeze({ sessionId, id: command.commandId, revision }),
      objective: command.objective,
      status: 'active',
      budgetTokens: command.budgetTokens ?? null,
      usedTokens: 0,
    })
  }

  if (!goal) return 'stale-ref'
  if (command.type === 'clear') return null
  if (goal.status === 'complete' && command.type !== 'record-usage') return 'goal-complete'
  const ref = Object.freeze({ ...goal.ref, revision })

  switch (command.type) {
    case 'change': {
      const budgetTokens = command.budgetTokens === undefined ? goal.budgetTokens : command.budgetTokens
      const exhausted = atLimit(goal.usedTokens, budgetTokens)
      let status = goal.status
      if (status === 'active' && exhausted) status = 'budget-exhausted'
      if (status === 'budget-exhausted' && !exhausted) status = 'paused'
      return Object.freeze({
        ...goal,
        ref,
        objective: command.objective ?? goal.objective,
        budgetTokens,
        status,
      })
    }
    case 'pause':
      return Object.freeze({ ...goal, ref, status: 'paused' })
    case 'resume':
      if (atLimit(goal.usedTokens, goal.budgetTokens)) return 'budget-exhausted'
      return Object.freeze({ ...goal, ref, status: 'active' })
    case 'complete':
      return Object.freeze({
        ...goal,
        ref,
        status: 'complete',
        completion: Object.freeze({ actor: command.actor, evidence: command.evidence, revision }),
      })
    case 'record-usage': {
      const usedTokens = goal.usedTokens + command.tokens
      if (!Number.isSafeInteger(usedTokens)) return 'overflow'
      const status =
        goal.status === 'active' && atLimit(usedTokens, goal.budgetTokens) ? 'budget-exhausted' : goal.status
      return Object.freeze({ ...goal, ref, usedTokens, status })
    }
  }
}

function snapshot(
  sessionId: string,
  goal: SessionGoal | null,
  receipts: ReadonlyMap<string, Receipt>,
): SessionGoalState {
  return Object.freeze({ sessionId, goal, [receiptsKey]: receipts })
}

/** Decide one explicit command. Persist the returned event before publishing its state. */
export function transitionSessionGoal(state: SessionGoalState, input: GoalCommand): GoalTransition {
  const command = canonicalCommand(input)
  if (!command) return { kind: 'rejected', reason: 'invalid-command' }
  const signature = JSON.stringify(command)
  const previous = state[receiptsKey].get(command.commandId)
  if (previous) {
    return previous.signature === signature
      ? { kind: 'duplicate', revision: previous.revision }
      : { kind: 'rejected', reason: 'command-conflict' }
  }

  // Clearing removes the current objective but never resets the event sequence.
  const revision = state[receiptsKey].size + 1
  const goal = advance(state.sessionId, state.goal, command, revision)
  if (typeof goal === 'string') return { kind: 'rejected', reason: goal }
  // An explicit removal is a v2 event. Never write an unknown command
  // under v1 or fabricate completion evidence for a removed goal.
  const event: GoalEvent = Object.freeze({
    version: command.type === 'clear' ? 2 : 1, sessionId: state.sessionId, revision, command,
  })
  const receipts = new Map(state[receiptsKey])
  receipts.set(command.commandId, { revision, signature })
  return { kind: 'applied', state: snapshot(state.sessionId, goal, receipts), event }
}

/** Restore a session in journal order. An empty journal creates an empty state. */
export function replaySessionGoal(sessionId: string, events: Iterable<GoalEvent> = []): SessionGoalState {
  if (!text(sessionId)) throw new TypeError('Invalid session goal session ID.')
  let goal: SessionGoal | null = null
  const receipts = new Map<string, Receipt>()
  for (const event of events) {
    if (!event || event.version !== (event.command?.type === 'clear' ? 2 : 1) || event.sessionId !== sessionId || !positiveCount(event.revision)) {
      throw new TypeError('Invalid session goal event envelope.')
    }
    const command = canonicalCommand(event.command)
    if (!command) throw new TypeError('Invalid session goal event command.')
    const signature = JSON.stringify(command)
    const previous = receipts.get(command.commandId)
    if (previous) {
      if (previous.revision !== event.revision || previous.signature !== signature) {
        throw new Error('Conflicting session goal event for command ' + command.commandId + '.')
      }
      continue
    }

    const revision = receipts.size + 1
    const next = advance(sessionId, goal, command, revision)
    if (typeof next === 'string') throw new Error('Invalid session goal history: ' + next + '.')
    if (revision !== event.revision) throw new Error('Out-of-order session goal revision.')
    goal = next
    receipts.set(command.commandId, { revision: event.revision, signature })
  }
  return snapshot(sessionId, goal, receipts)
}

export * from './continuation.ts'
export * from './lifecycle-v3.ts'
