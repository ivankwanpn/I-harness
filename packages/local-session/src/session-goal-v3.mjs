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
import { goalV3Meter, usageCommandId } from './goal-v3-usage.mjs'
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

function resultRevision(event, goal) {
  if (event.command.type === 'clear' && goal === null) return event.command.expected.revision + 1
  if (!goal) throw invalidJournal()
  return goal.ref.revision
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
  const meter = goalV3Meter(storage, root, sessionId, birth, assertWorkspace, options)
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
    return journal.read(async (rows, decode) => {
      const { events, state: current } = restored(rows, decode)
      const view = goalView(sessionId, current.goal, events.length)
      if (!current.goal?.roundsStarted) return view
      const usage = await projection(current.goal, events)
      return usage.complete && !(usage.knownTokens > current.goal.usedTokens)
        ? view : Object.freeze({ ...view, usagePending: true, usage })
    })
  }

  // Clear and replacement both end the current projection. Keep the prior
  // prefix available for its own receipts even while a last round is open.
  async function history(goalId) {
    await assertWorkspace()
    return journal.read((rows, decode) => {
      const { events } = restored(rows, decode)
      const start = events.findIndex(e => e.command.type === 'create' && e.command.commandId === goalId)
      if (start < 0) return null
      const end = events.findIndex((e, i) => i > start && ['create', 'clear'].includes(e.command.type))
      const prefix = end < 0 ? events : events.slice(0, end)
      return {
        goal: replaySessionGoalV3(sessionId, prefix).goal,
        events: prefix.slice(start),
        cleared: events[end]?.command.type === 'clear',
      }
    })
  }

  function charged(events, id) {
    let tokens = 0
    for (const { command: c } of events)
      if (c.type === 'record-usage' && (c.commandId === id || c.commandId.startsWith(id + ':')))
        tokens += c.tokens
    return tokens
  }

  // A tool call's paid receipt may precede both approval and the final turn
  // event. Clearing during this interval leaves no current round to settle.
  async function clearedReceipt(turn) {
    if (!options?.readUsage || turn.conflict || turn.usage?.complete) return null
    const total = await options.readUsage(turn.inputId)
    return total?.receipts > 0 && Number.isSafeInteger(total.knownTokens) && total.knownTokens >= 0 ? total : null
  }

  async function projection(goal, events, cleared = false) {
    let knownTokens = goal.usedTokens, pending = 0, conflicts = 0
    for (const turn of (await meter.read()).values()) {
      if (turn.goalId !== goal.ref.id) continue
      const accounted = charged(events, usageCommandId(sessionId, birth, turn))
      let measurement = turn.usage, conflict = !!turn.conflict
      if (cleared && turn.round === goal.openRound) {
        // A lost clear acknowledgement or a failed secondary write must
        // still allow a passive projection. Reads never append or arm work.
        const original = await clearedReceipt(turn).catch(() => null)
        if (original) {
          if (original.conflict || original.knownTokens < (measurement?.knownTokens ?? 0)) conflict = true
          else measurement = original
        }
      }
      const observed = measurement?.knownTokens
      if (observed != null) knownTokens += Math.max(0, observed - accounted)
      if (conflict) conflicts++
      if (conflict || !measurement?.complete) pending++
    }
    if (!Number.isSafeInteger(knownTokens)) throw invalidJournal()
    return { goalId: goal.ref.id, knownTokens: !knownTokens && pending ? null : knownTokens,
      complete: !pending, pending, conflicts, budget: goalBudgetStateV3({ ...goal, usedTokens: knownTokens }) }
  }

  async function usage(goalId) {
    const saved = await history(goalId)
    return saved && projection(saved.goal, saved.events, saved.cleared)
  }

  // This is an explicit, host-only accounting operation. In particular it
  // does not acquire a run, amend its state or schedule a coordinator wake.
  async function reconcileUsage(goalId) {
    if (!options?.readUsage) throw localFailure('GOAL_USAGE_UNAVAILABLE', '無法讀取原始用量。')
    const saved = await history(goalId)
    if (!saved) return null
    for (const turn of (await meter.read()).values()) {
      if (turn.goalId !== goalId || turn.conflict) continue
      if (!turn.usage && turn.round > saved.goal.roundsClosed && saved.goal.status !== 'complete' && !saved.cleared)
        continue
      const current = saved.cleared ? await clearedReceipt(turn) : await options.readUsage(turn.inputId)
      if (current) await accountUsage(turn, current, saved.cleared ? turn : undefined)
    }
    return usage(goalId)
  }

  // An authenticated host observation is cumulative for one immutable round.
  // Commit only its positive difference while this goal is current. Once
  // replaced, the same observation remains available from usage(goalId).
  async function accountUsage(ticket, total, snapshot) {
    const saved = await history(ticket.goalId)
    const admission = saved?.events.filter(e => e.command.type === 'admit-round')[ticket.round - 1]
    if (!admission || admission.command.expected.revision !== ticket.revision)
      throw localFailure('GOAL_USAGE_INVALID', '無法核對原目標回合。')
    const observation = await meter.observe(ticket, total, snapshot)
    if (saved.cleared || observation?.knownTokens == null) return observation
    const id = usageCommandId(sessionId, birth, ticket)
    await journal.change((rows, decode) => {
      const { events, state: current } = restored(rows, decode)
      if (current.goal?.ref.id !== ticket.goalId) return
      const prior = charged(events, id)
      if (prior >= observation.knownTokens) return
      const next = transitionSessionGoalV3(current, {
        type: 'record-usage', commandId: prior ? id + ':' + observation.knownTokens : id,
        actor: 'host', expected: current.goal.ref, tokens: observation.knownTokens - prior,
      })
      if (next.kind !== 'applied') throw invalidJournal()
      return next.event
    }, assertWorkspace)
    return observation
  }

  async function lookup(commandId) {
    await assertWorkspace()
    return journal.read((rows, decode) => {
      const { events } = restored(rows, decode)
      return lookupIn(events, commandId)
    })
  }

  /**
   * Serialized read-decide-append. `build(view, lookup, events)` receives the restored
   * goal, command lookup and verified history under the same lease, and returns a
   * complete command carrying `commandId`, or undefined for a no-op (null).
   * An exact duplicate returns its original applied result without appending.
   */
  async function command(commandId, build) {
    if (typeof commandId !== 'string' || commandId.trim().length === 0)
      throw localFailure('INVALID_GOAL_COMMAND', '請指定有效的目標命令 ID。')
    if (typeof build !== 'function')
      throw localFailure('INVALID_GOAL_COMMAND', '請提供目標命令建構函式。')
    let result = null, clearedRound
    await journal.change(async (rows, decode) => {
      const { events, state: before } = restored(rows, decode)
      const input = await build(
        goalView(sessionId, before.goal, events.length),
        (id) => lookupIn(events, id),
        Object.freeze([...events]),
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
          resultRevision(event, after.goal) !== next.revision
        )
          throw invalidJournal()
        result = commandResult('duplicate', commandId, next.seq, next.revision, event, after.goal)
        return undefined
      }
      const goal = next.state.goal
      if (next.event.command.type === 'clear' && before.goal.openRound !== null) clearedRound = before.goal
      result = commandResult(
        'applied',
        commandId,
        next.event.seq,
        resultRevision(next.event, goal),
        next.event,
        goal,
      )
      return next.event
    }, assertWorkspace)
    if (clearedRound && options?.readUsage) {
      // The clear is already committed. Only settle its own former open
      // round outside the lifecycle writer, never a successor or a replay.
      try {
        for (const turn of (await meter.read()).values()) {
          if (turn.goalId !== clearedRound.ref.id || turn.round !== clearedRound.openRound) continue
          const total = await clearedReceipt(turn)
          if (total) await accountUsage(turn, total, turn)
        }
      } catch { /* Preserve the successful clear. Historical reads can still verify the original receipt. */ }
    }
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

  return { read, state, lookup, command, apply, finalizeRoundLimit, usage, accountUsage, reconcileUsage }
}
