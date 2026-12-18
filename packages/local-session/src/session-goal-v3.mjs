import { isDeepStrictEqual } from 'node:util'
import {
  goalBudgetStateV3,
  goalRoundLimitBlockV3,
  goalRoundStateV3,
  replaySessionGoalV3,
  transitionSessionGoalV3,
} from '@ih-neo/session-goal'
import { featureJournal } from './feature-journal.mjs'
import { boundFeatureJournal } from './bound-journal.mjs'
import { localFailure } from './resource.mjs'

export const SESSION_GOAL_V3_JOURNAL_KIND = 'ih-neo/session-goal-v3'

const invalidJournal = () => localFailure('GOAL_V3_JOURNAL_INVALID', '無法核對目標 v3 日誌。')

/**
 * Fold persisted rows into a v3 state. Every row must be the exact canonical
 * event produced by applying its command to the preceding state. Pure replay
 * first rejects wrong versions/sessions, malformed commands, gaps, conflicts,
 * stale refs and illegal transitions; the second pass rejects duplicate rows,
 * extra fields and any non-canonical representation that replay would tolerate.
 */
function restore(sessionId, events) {
  let replayed
  try {
    replayed = replaySessionGoalV3(sessionId, events)
  } catch {
    throw invalidJournal()
  }
  let state = replaySessionGoalV3(sessionId)
  for (let index = 0; index < events.length; index++) {
    const event = events[index]
    if (!event || typeof event !== 'object' || Array.isArray(event)) throw invalidJournal()
    const next = transitionSessionGoalV3(state, event.command)
    if (
      next.kind !== 'applied' ||
      next.event.seq !== index + 1 ||
      !isDeepStrictEqual(next.event, event)
    )
      throw invalidJournal()
    state = next.state
  }
  if (!isDeepStrictEqual(state.goal, replayed.goal)) throw invalidJournal()
  return state
}

function goalView(sessionId, goal, seq) {
  return Object.freeze({
    sessionId,
    goal,
    seq,
    budget: goal === null ? null : goalBudgetStateV3(goal),
    rounds: goal === null ? null : goalRoundStateV3(goal),
  })
}

function commandResult(status, commandId, seq, revision, event, goal) {
  return Object.freeze({
    status,
    commandId,
    seq,
    revision,
    event,
    goal,
    budget: goal === null ? null : goalBudgetStateV3(goal),
    rounds: goal === null ? null : goalRoundStateV3(goal),
  })
}

/**
 * Durable v3 session goal adapter over a feature journal in its own root.
 * The header binds kind, schema, sessionId and the session birth digest.
 * All authority is supplied by the caller in each domain command; this store
 * never chooses an actor, command ID or expected ref.
 */
export function sessionGoalV3(storage, root, sessionId, birth, assertWorkspace, options) {
  const header = {
    kind: SESSION_GOAL_V3_JOURNAL_KIND,
    schema: 1,
    sessionId,
    birth,
  }
  const journal = options?.stateRoot
    ? boundFeatureJournal(storage, root, birth, header, { stateRoot: options.stateRoot })
    : featureJournal(storage, root, birth, header)
  const commands = (rows, decode) => rows.map(decode)
  const lookupIn = (events, commandId) =>
    events.find((event) => event.command.commandId === commandId)?.command ?? null
  const restored = (rows, decode) => {
    const events = commands(rows, decode)
    return { events, state: restore(sessionId, events) }
  }

  async function read() {
    await assertWorkspace()
    return journal.read((rows, decode) => restored(rows, decode).state.goal)
  }

  async function state() {
    await assertWorkspace()
    return journal.read((rows, decode) => {
      const { events, state: current } = restored(rows, decode)
      return goalView(sessionId, current.goal, events.length)
    })
  }

  async function lookup(commandId) {
    await assertWorkspace()
    return journal.read((rows, decode) => {
      const { events } = restored(rows, decode)
      return lookupIn(events, commandId)
    })
  }

  /**
   * Serialized read-decide-append. `build(view, lookup)` receives the restored
   * goal snapshot and a lookup of canonical stored commands, and returns a
   * complete command carrying `commandId`, or undefined for a no-op (null).
   * An exact duplicate returns its original applied result without appending.
   */
  async function command(commandId, build) {
    if (typeof commandId !== 'string' || commandId.trim().length === 0)
      throw localFailure('INVALID_GOAL_COMMAND', '請指定有效的目標命令 ID。')
    if (typeof build !== 'function')
      throw localFailure('INVALID_GOAL_COMMAND', '請提供目標命令建構函式。')
    let result = null
    await journal.change(async (rows, decode) => {
      const { events, state: before } = restored(rows, decode)
      const input = await build(goalView(sessionId, before.goal, events.length), (id) =>
        lookupIn(events, id),
      )
      if (input === undefined) return undefined
      if (!input || typeof input !== 'object' || input.commandId !== commandId)
        throw localFailure('INVALID_GOAL_COMMAND', '目標命令 ID 必須與本次命令一致。')
      const next = transitionSessionGoalV3(before, input)
      if (next.kind === 'rejected') {
        const rejected = localFailure('GOAL_V3_COMMAND_REJECTED', `目標命令被拒絕：${next.reason}`)
        rejected.reason = next.reason
        throw rejected
      }
      if (next.kind === 'duplicate') {
        const event = events[next.seq - 1]
        const after = replaySessionGoalV3(sessionId, events.slice(0, next.seq))
        if (
          !event ||
          event.seq !== next.seq ||
          after.goal === null ||
          after.goal.ref.revision !== next.revision
        )
          throw invalidJournal()
        result = commandResult('duplicate', commandId, next.seq, next.revision, event, after.goal)
        return undefined
      }
      const goal = next.state.goal
      result = commandResult(
        'applied',
        commandId,
        next.event.seq,
        goal.ref.revision,
        next.event,
        goal,
      )
      return next.event
    }, assertWorkspace)
    return result
  }

  /** Apply one complete caller-supplied command. Duplicate content is idempotent. */
  async function apply(input) {
    if (
      !input ||
      typeof input !== 'object' ||
      Array.isArray(input) ||
      typeof input.commandId !== 'string' ||
      input.commandId.trim().length === 0
    )
      throw localFailure('INVALID_GOAL_COMMAND', '請指定有效的目標命令。')
    return command(input.commandId, () => input)
  }

  /**
   * Explicit host helper for the pure round-limit block command. The caller
   * must allocate the host-attested command ID; nothing runs on reads. Returns
   * null when no block is due, or the applied/duplicate result when due or
   * retried after its own round-limit block was already stored.
   */
  async function finalizeRoundLimit(commandId) {
    return command(commandId, (view, find) => {
      const due = view.goal === null ? undefined : goalRoundLimitBlockV3(view.goal, commandId)
      if (due !== undefined) return due
      const original = find(commandId)
      return original?.type === 'blocked' &&
        original.actor === 'host' &&
        original.reason?.code === 'round-limit'
        ? original
        : undefined
    })
  }

  return { read, state, lookup, command, apply, finalizeRoundLimit }
}
