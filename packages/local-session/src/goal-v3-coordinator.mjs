import { createHash, randomUUID } from 'node:crypto'
import { featureJournal } from './feature-journal.mjs'
import { boundFeatureJournal } from './bound-journal.mjs'

/**
 * Host activation / auto-continuation coordinator for session-goal v3.
 *
 * The durable v3 goal store is the lifecycle authority (status, lifecycle
 * revision, rounds, token usage). This module keeps process-local activation
 * armed-ness only in memory and persists a separate ticket ledger so a
 * restart never re-dispatches an unconfirmed round and never arms itself.
 * Legacy v1/v2 goal storage, tickets and prompts are untouched.
 */

export const GOAL_V3_RUN_JOURNAL_KIND = 'ih-neo/goal-v3-run'
export const GOAL_V3_ROUND_INPUT_PREFIX = 'goal-v3-round:'
const ROUND_INPUT_DOMAIN = 'ih-neo/goal-v3-round/v1'
const HOST_COMMAND_DOMAIN = 'ih-neo/goal-v3-host/v1'
const LEDGER_VERSION = 1

const TERMINAL_TURN = new Set(['completed', 'cancelled', 'failed', 'interrupted', 'stopped'])
const PENDING_TURN = new Set(['queued', 'started'])

export const GOAL_V3_COORDINATOR_CODES = Object.freeze({
  complete: 'GOAL_COMPLETE',
  blocked: 'GOAL_BLOCKED',
  paused: 'GOAL_PAUSED',
  roundLimit: 'GOAL_ROUND_LIMIT',
  roundLimitFailed: 'GOAL_ROUND_LIMIT_FAILED',
  budgetExhausted: 'GOAL_BUDGET_EXHAUSTED',
  roundInterrupted: 'GOAL_ROUND_INTERRUPTED',
  dispatchUnconfirmed: 'GOAL_DISPATCH_UNCONFIRMED',
  roundUnconfirmed: 'GOAL_ROUND_UNCONFIRMED',
  stopUnconfirmed: 'GOAL_STOP_UNCONFIRMED',
  usageUnconfirmed: 'GOAL_USAGE_UNCONFIRMED',
  stateUnavailable: 'GOAL_STATE_UNAVAILABLE',
  coordinatorError: 'GOAL_COORDINATOR_ERROR',
})

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)))
const isNonEmpty = (value) => typeof value === 'string' && value.length > 0
const isPositiveSafeInteger = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const isNonNegativeSafeInteger = (value) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const errorText = (error, fallback) =>
  typeof error?.publicMessage === 'string'
    ? error.publicMessage
    : typeof error?.message === 'string' && error.message
      ? error.message
      : fallback

/**
 * Stable input ID for one host-admitted v3 goal round. Distinct from the
 * legacy `goal-round:<hash>` prefix so legacy guards and cost paths never
 * mistake a v3 turn for a v1/v2 goal turn.
 */
export function goalV3RoundInputId({ sessionId, birth, goalId, revision, round }) {
  if (!isNonEmpty(sessionId) || !isNonEmpty(birth) || !isNonEmpty(goalId))
    throw new TypeError('goalV3RoundInputId requires sessionId, birth, and goalId strings.')
  if (!isPositiveSafeInteger(revision)) throw new TypeError('goalV3RoundInputId requires a positive revision.')
  if (!isPositiveSafeInteger(round)) throw new TypeError('goalV3RoundInputId requires a positive round.')
  const digest = createHash('sha256')
    .update(ROUND_INPUT_DOMAIN)
    .update('\0')
    .update(JSON.stringify([sessionId, birth, goalId, revision, round]))
    .digest('hex')
  return GOAL_V3_ROUND_INPUT_PREFIX + digest
}

export const isGoalV3RoundInput = (inputId) =>
  typeof inputId === 'string' && /^goal-v3-round:[0-9a-f]{64}$/.test(inputId)

function hostCommandId(kind, parts) {
  const digest = createHash('sha256')
    .update(HOST_COMMAND_DOMAIN)
    .update('\0')
    .update(JSON.stringify([kind, ...parts]))
    .digest('hex')
  return `goal-v3-host-${kind}-${digest}`
}

/**
 * Durable ticket/reservation ledger for one session birth. The header binds
 * kind, schema, sessionId and birth; rows are full ledger snapshots appended
 * through the same serialized commit-log storage as the v3 goal store.
 */
export function goalV3RunJournal(storage, root, sessionId, birth, assertWorkspace, options) {
  const header = {
    kind: GOAL_V3_RUN_JOURNAL_KIND,
    schema: 1,
    sessionId,
    birth,
  }
  const journal = options?.stateRoot
    ? boundFeatureJournal(storage, root, birth, header, { stateRoot: options.stateRoot })
    : featureJournal(storage, root, birth, header)
  return Object.freeze({
    read: () => journal.read((rows, decode) => (rows.length ? decode(rows.at(-1)) : null)),
    async update(build) {
      if (typeof build !== 'function') throw new TypeError('goalV3RunJournal.update requires a builder.')
      let saved
      let applied = false
      await journal.change(async (rows, decode) => {
        const current = rows.length ? decode(rows.at(-1)) : null
        const next = await build(current)
        if (next === undefined) return undefined
        saved = next
        applied = true
        return next
      }, assertWorkspace)
      return applied ? saved : undefined
    },
  })
}

/** DSH-style continuation prompt for a v3 goal round. No legacy reporting protocol. */
export function goalV3RoundPrompt({ objective, round, maxGoalRounds }) {
  return [
    `Goal round ${round} of ${maxGoalRounds}`,
    `Objective: ${objective}`,
    '',
    'This is an automatic continuation round of the active session goal created by the user. Work toward the objective and verify your progress before reporting.',
    'Call get_goal to read the current goal id, revision and phase. Use update_goal with that exact goal_id and revision:',
    '- action "complete" only when current verified evidence proves every requirement is met, then give a brief final answer to the user;',
    '- action "blocked" with a concrete blocked_reason only after repeated rounds show the same blocking condition; otherwise leave the goal active so the next round can continue.',
    'Do not claim completion you cannot verify. Reply briefly in the user’s language.',
  ].join('\n')
}

function freshLedger(sessionId, birth, goalId, revision) {
  return {
    version: LEDGER_VERSION,
    sessionId,
    birth,
    goalId,
    revision: revision ?? null,
    runId: null,
    anchor: null,
    originInputId: null,
    current: null,
    rounds: [],
    halted: null,
    updatedAt: 0,
  }
}

function validateOptions(options) {
  if (!isRecord(options)) throw new TypeError('createGoalV3Coordinator requires an options object.')
  const { sessionId, birth, store, ledger, host, now = () => Date.now(), prompt = goalV3RoundPrompt } = options
  if (!isNonEmpty(sessionId)) throw new TypeError('goal v3 coordinator requires a non-empty sessionId.')
  if (!isNonEmpty(birth)) throw new TypeError('goal v3 coordinator requires a non-empty birth digest.')
  if (
    !store ||
    typeof store.state !== 'function' ||
    typeof store.command !== 'function' ||
    typeof store.lookup !== 'function' ||
    typeof store.finalizeRoundLimit !== 'function'
  )
    throw new TypeError(
      'goal v3 coordinator requires a v3 store with state(), command(), lookup() and finalizeRoundLimit().',
    )
  if (!ledger || typeof ledger.read !== 'function' || typeof ledger.update !== 'function')
    throw new TypeError('goal v3 coordinator requires a durable ledger with read() and update().')
  for (const name of ['captureAnchor', 'submit', 'cancel', 'turn', 'pendingHuman', 'idle'])
    if (typeof host?.[name] !== 'function')
      throw new TypeError(`goal v3 coordinator host requires ${name}().`)
  if (host.captureControlAnchor !== undefined && typeof host.captureControlAnchor !== 'function')
    throw new TypeError('goal v3 coordinator host.captureControlAnchor must be a function when provided.')
  if (typeof now !== 'function') throw new TypeError('goal v3 coordinator now must be a function.')
  if (typeof prompt !== 'function') throw new TypeError('goal v3 coordinator prompt must be a function.')
  return { sessionId, birth, store, ledger, host, now, prompt }
}

function validArmRequest(request, sessionId) {
  if (!isRecord(request)) return false
  if (request.sessionId !== sessionId) return false
  if (request.action !== 'create' && request.action !== 'resume') return false
  if (!isNonEmpty(request.goalId) || !isPositiveSafeInteger(request.revision)) return false
  if (!isNonEmpty(request.commandId)) return false
  if (!isRecord(request.origin) || request.origin.kind !== 'human' || Object.keys(request.origin).length !== 1)
    return false
  if (!isNonEmpty(request.inputId)) return false
  if (!isNonNegativeSafeInteger(request.start) || !isNonNegativeSafeInteger(request.request)) return false
  if (!isNonEmpty(request.callId)) return false
  return true
}

function armCommandMatches(command, request) {
  if (!isRecord(command) || command.commandId !== request.commandId) return false
  if (request.action === 'create')
    return command.type === 'create' && command.actor === 'user' && command.commandId === request.goalId
  return (
    command.type === 'resume' &&
    command.actor === 'user' &&
    command.expected?.sessionId === request.sessionId &&
    command.expected?.id === request.goalId &&
    isPositiveSafeInteger(command.expected?.revision) &&
    command.expected.revision < request.revision
  )
}

/**
 * Create the live host activation/auto-continuation coordinator for one
 * session birth. Armed-ness always starts false: only a verified human arming
 * request can enable dispatch in this process.
 */
export function createGoalV3Coordinator(options) {
  const { sessionId, birth, store, ledger, host, now, prompt } = validateOptions(options)
  const ownedDispatches = new Set()
  const cancelRequested = new Set()
  let closed = false
  let armed = false
  let armedRef = null
  let hint = null
  let lastError = null
  let ledgerCache = null
  let dirty = false
  let pumping = null
  let lockTail = Promise.resolve()

  function locked(fn) {
    const run = lockTail.catch(() => {}).then(fn)
    lockTail = run.catch(() => {})
    return run
  }

  function emit(event) {
    try {
      host.notice?.(event)
    } catch {
      /* Notices are best-effort observations; never change durable state. */
    }
  }

  function fence() {
    const was = armed || armedRef !== null
    armed = false
    armedRef = null
    return was
  }

  function activation() {
    if (closed || !armed || !armedRef) return 'disarmed'
    return 'armed'
  }

  function canArm() {
    return !closed
  }

  async function mutateLedger(build) {
    const saved = await ledger.update((current) => {
      const next = build(current)
      if (next === undefined) return undefined
      return { ...next, version: LEDGER_VERSION, sessionId, birth, updatedAt: now() }
    })
    if (saved !== undefined) ledgerCache = saved
    return saved
  }

  async function halt(code, reason, { round = null, goalId = ledgerCache?.goalId ?? null, revision = null } = {}) {
    const wasArmed = fence()
    lastError = { code, reason, ...(round !== null && { round }), ...(goalId !== null && { goalId }) }
    let changed = false
    try {
      const saved = await mutateLedger((current) => {
        const base =
          current && current.goalId === goalId && goalId !== null
            ? current
            : goalId !== null
              ? freshLedger(sessionId, birth, goalId, revision)
              : null
        if (!base) return undefined
        const prior = base.halted
        if (prior && prior.code === code && prior.reason === reason && (prior.round ?? null) === round)
          return undefined
        changed = true
        return {
          ...base,
          halted: { code, reason, at: now(), ...(round !== null && { round }) },
        }
      })
      if (saved !== undefined) changed = true
    } catch {
      /* Keep the runtime fence even when bookkeeping could not be written. */
    }
    if (wasArmed || changed) emit({ type: 'goal-v3/halted', code, reason, ...(round !== null && { round }) })
    return wasArmed || changed
  }

  async function turnOf(inputId) {
    try {
      const value = await host.turn(inputId)
      return isRecord(value) ? value : { status: 'unknown' }
    } catch {
      return { status: 'unknown' }
    }
  }

  async function humanAhead() {
    let pending = true
    try {
      pending = (await host.pendingHuman()) !== false
    } catch {
      pending = true
    }
    if (pending) hint = 'user-input'
    return pending
  }

  async function hostIdle() {
    try {
      return (await host.idle()) === true
    } catch {
      return false
    }
  }

  async function recordStatusHalt(goal) {
    const code =
      goal.status === 'complete'
        ? GOAL_V3_COORDINATOR_CODES.complete
        : goal.status === 'blocked'
          ? goal.blockedReason?.code === 'round-limit'
            ? GOAL_V3_COORDINATOR_CODES.roundLimit
            : GOAL_V3_COORDINATOR_CODES.blocked
          : goal.status === 'paused'
            ? GOAL_V3_COORDINATOR_CODES.paused
            : GOAL_V3_COORDINATOR_CODES.blocked
    const reason =
      goal.status === 'complete'
        ? 'The goal is complete; no further round will be dispatched.'
        : goal.status === 'blocked'
          ? `The goal is blocked (${goal.blockedReason?.code ?? 'blocked'}); no further round will be dispatched.`
          : 'The goal is paused; no further round will be dispatched until a human resumes it.'
    await halt(code, reason, { goalId: goal.ref.id, revision: goal.ref.revision })
  }

  async function closeRound(ticket) {
    const closeId = hostCommandId('close', [sessionId, birth, ticket.goalId, ticket.round, ticket.inputId])
    try {
      if (await store.lookup(closeId)) return true
      const result = await store.command(closeId, (view, find) => {
        const existing = find(closeId)
        if (existing) return existing
        const goal = view.goal
        if (!goal || goal.ref.id !== ticket.goalId || goal.ref.sessionId !== sessionId) return undefined
        if (goal.openRound !== ticket.round) return undefined
        return { type: 'close-round', commandId: closeId, actor: 'host', expected: { ...goal.ref } }
      })
      if (result) return true
      const after = await store.state()
      return after?.goal?.ref.id === ticket.goalId && after.goal.openRound !== ticket.round
    } catch {
      return false
    }
  }

  async function markTicketClosed(ticket, status, tokens) {
    await mutateLedger((base) => {
      if (!base || base.goalId !== ticket.goalId) return undefined
      const current = base.current
      if (!current || current.inputId !== ticket.inputId) return undefined
      const rounds = Array.isArray(base.rounds) ? [...base.rounds] : []
      if (!rounds.some((row) => row.round === ticket.round && row.inputId === ticket.inputId)) {
        rounds.push({
          round: ticket.round,
          inputId: ticket.inputId,
          status,
          revision: ticket.revision,
          ...(tokens !== undefined && tokens !== null && { tokens }),
          closedAt: now(),
        })
      }
      return { ...base, current: null, rounds }
    }).catch(() => {})
    ownedDispatches.delete(ticket.inputId)
    cancelRequested.delete(ticket.inputId)
    hint = null
    emit({
      type: 'goal-v3/round-closed',
      round: ticket.round,
      inputId: ticket.inputId,
      status,
      ...(tokens !== undefined && tokens !== null && { tokens }),
    })
  }

  /**
   * Account usage and close the round only after its turn is terminal.
   * Both commands use deterministic host-only IDs and never bump the
   * lifecycle revision. Non-completed terminal turns close the round and
   * fence further dispatch until a human explicitly resumes the goal.
   */
  async function settleTicket(ticket, turn, goalId) {
    const status = typeof turn.status === 'string' ? turn.status : 'unknown'
    if (!TERMINAL_TURN.has(status)) {
      await halt(
        GOAL_V3_COORDINATOR_CODES.dispatchUnconfirmed,
        'The goal round turn is not confirmed terminal; it will not be sent again automatically.',
        { round: ticket.round, goalId },
      )
      return false
    }
    const knownTokens = isRecord(turn.usage) ? turn.usage.knownTokens : undefined
    if (!isNonNegativeSafeInteger(knownTokens)) {
      await halt(
        GOAL_V3_COORDINATOR_CODES.usageUnconfirmed,
        'The terminal goal round has no verified token usage; it was not closed and no further round will be dispatched.',
        { round: ticket.round, goalId },
      )
      return false
    }
    let recorded = knownTokens
    try {
      const usageId = hostCommandId('usage', [sessionId, birth, goalId, ticket.round, ticket.inputId])
      const existingUsage = await store.lookup(usageId)
      if (existingUsage) {
        if (existingUsage.type !== 'record-usage' || existingUsage.actor !== 'host') {
          await halt(
            GOAL_V3_COORDINATOR_CODES.usageUnconfirmed,
            'The stored usage receipt does not match this goal round.',
            { round: ticket.round, goalId },
          )
          return false
        }
        recorded = existingUsage.tokens
      } else {
        const usageResult = await store.command(usageId, (view, find) => {
          const existing = find(usageId)
          if (existing) return existing
          const goal = view.goal
          if (!goal || goal.ref.id !== goalId || goal.ref.sessionId !== sessionId) return undefined
          return { type: 'record-usage', commandId: usageId, actor: 'host', expected: { ...goal.ref }, tokens: knownTokens }
        })
        if (!usageResult) {
          await halt(
            GOAL_V3_COORDINATOR_CODES.usageUnconfirmed,
            'Goal usage could not be recorded; the round was not settled.',
            { round: ticket.round, goalId },
          )
          return false
        }
      }
      const closeId = hostCommandId('close', [sessionId, birth, goalId, ticket.round, ticket.inputId])
      const existingClose = await store.lookup(closeId)
      if (!existingClose) {
        const closeResult = await store.command(closeId, (view, find) => {
          const existing = find(closeId)
          if (existing) return existing
          const goal = view.goal
          if (!goal || goal.ref.id !== goalId || goal.ref.sessionId !== sessionId) return undefined
          if (goal.openRound !== ticket.round) return undefined
          return { type: 'close-round', commandId: closeId, actor: 'host', expected: { ...goal.ref } }
        })
        if (!closeResult) {
          const after = await store.state()
          if (after?.goal?.ref.id === goalId && after.goal.openRound === ticket.round) {
            await halt(
              GOAL_V3_COORDINATOR_CODES.roundUnconfirmed,
              'The goal round could not be closed in the goal record.',
              { round: ticket.round, goalId },
            )
            return false
          }
        }
      }
    } catch (error) {
      await halt(
        GOAL_V3_COORDINATOR_CODES.roundUnconfirmed,
        `The goal round could not be settled: ${errorText(error, 'storage failure')}`,
        { round: ticket.round, goalId },
      )
      return false
    }
    try {
      await mutateLedger((base) => {
        if (!base || base.goalId !== goalId) return undefined
        const current = base.current
        if (current && current.inputId !== ticket.inputId) return undefined
        const rounds = Array.isArray(base.rounds) ? [...base.rounds] : []
        if (!rounds.some((row) => row.round === ticket.round && row.inputId === ticket.inputId)) {
          rounds.push({
            round: ticket.round,
            inputId: ticket.inputId,
            status,
            revision: ticket.revision,
            tokens: recorded,
            closedAt: now(),
          })
        }
        return {
          ...base,
          current: null,
          rounds,
          halted:
            status === 'completed'
              ? base.halted
              : {
                  code: GOAL_V3_COORDINATOR_CODES.roundInterrupted,
                  reason: `Goal round ${ticket.round} ended as ${status}; no further round will be dispatched until a human resumes the goal.`,
                  round: ticket.round,
                  at: now(),
                },
        }
      })
    } catch {
      /* The round is already settled in the lifecycle store; keep runtime state fenced. */
    }
    ownedDispatches.delete(ticket.inputId)
    cancelRequested.delete(ticket.inputId)
    hint = null
    emit({
      type: 'goal-v3/round-closed',
      round: ticket.round,
      inputId: ticket.inputId,
      status,
      tokens: recorded,
    })
    if (status !== 'completed') {
      fence()
      // Let the next step record the status-derived halt (paused/blocked/...)
      // or stop when the goal is still active but this run is now disarmed.
      return true
    }
    return true
  }

  async function finalizeRoundLimit(goal) {
    const commandId = hostCommandId('round-limit', [sessionId, birth, goal.ref.id, goal.maxGoalRounds])
    let result
    try {
      result = await store.finalizeRoundLimit(commandId)
    } catch (error) {
      await halt(
        GOAL_V3_COORDINATOR_CODES.roundLimitFailed,
        `The round-limit block could not be recorded: ${errorText(error, 'storage failure')}`,
        { goalId: goal.ref.id, revision: goal.ref.revision },
      )
      return
    }
    if (!result) return
    await halt(
      GOAL_V3_COORDINATOR_CODES.roundLimit,
      `Goal reached its configured limit of ${goal.maxGoalRounds} rounds; no further round will be dispatched.`,
      { goalId: goal.ref.id, revision: result.goal?.ref?.revision ?? goal.ref.revision },
    )
    emit({ type: 'goal-v3/round-limit', goalId: goal.ref.id, maxGoalRounds: goal.maxGoalRounds })
  }

  /** Reconcile a persisted ticket that matches the goal's open round. */
  async function advanceTicket(ticket, view, goal) {
    const ref = goal.ref
    if (ticket.phase === 'admitting' || ticket.phase === 'reserved') {
      // No dispatch intent was persisted, so this round has provably never been handed to the host.
      if (goal.status !== 'active') {
        if (!(await closeRound(ticket))) {
          await halt(
            GOAL_V3_COORDINATOR_CODES.roundUnconfirmed,
            'An unstarted reserved goal round could not be closed after the goal stopped.',
            { round: ticket.round, goalId: ref.id },
          )
          return false
        }
        await markTicketClosed(ticket, 'abandoned')
        return true
      }
      if (!armed || !armedRef || armedRef.goalId !== ref.id || armedRef.revision !== ref.revision) return false
      if (ticket.goalId !== ref.id || ticket.revision !== ref.revision) {
        // Stale ticket: never dispatch an origin derived from an old lifecycle revision.
        if (!(await closeRound(ticket))) {
          await halt(
            GOAL_V3_COORDINATOR_CODES.roundUnconfirmed,
            'A stale reserved goal round could not be closed.',
            { round: ticket.round, goalId: ref.id },
          )
          return false
        }
        await markTicketClosed(ticket, 'stale')
        emit({ type: 'goal-v3/ticket-stale', round: ticket.round, inputId: ticket.inputId, revision: ticket.revision })
        return true
      }
      if (view.budget?.exhausted) {
        await halt(
          GOAL_V3_COORDINATOR_CODES.budgetExhausted,
          'Goal token budget is exhausted; no further round will be dispatched.',
          { round: ticket.round, goalId: ref.id },
        )
        return false
      }
      if (await humanAhead()) return false
      if (!(await hostIdle())) return false
      if (closed || !armed || !armedRef || armedRef.goalId !== ref.id || armedRef.revision !== ref.revision)
        return false
      let latest
      try {
        latest = await store.state()
      } catch (error) {
        await halt(
          GOAL_V3_COORDINATOR_CODES.stateUnavailable,
          `Goal state could not be verified before dispatch: ${errorText(error, 'storage failure')}`,
          { round: ticket.round, goalId: ref.id },
        )
        return false
      }
      const current = latest?.goal
      if (
        !current ||
        current.ref.id !== ref.id ||
        current.ref.revision !== ref.revision ||
        current.status !== 'active' ||
        current.openRound !== ticket.round
      )
        return true
      if (latest.budget?.exhausted) return true
      // Durable dispatch intent precedes host.submit. After this point the same
      // ticket is never sent again, even if submit throws or the process dies.
      const intent = await mutateLedger((base) => {
        const c = base?.current
        if (!c || c.inputId !== ticket.inputId || (c.phase !== 'admitting' && c.phase !== 'reserved'))
          return undefined
        return { ...base, current: { ...c, phase: 'dispatching', dispatchedAt: now() } }
      })
      if (!intent) return true
      const dispatch = Object.freeze({
        sessionId,
        goalId: ref.id,
        revision: ticket.revision,
        round: ticket.round,
        inputId: ticket.inputId,
        text: prompt({
          objective: current.objective,
          round: ticket.round,
          maxGoalRounds: current.maxGoalRounds,
          goal: current,
        }),
        origin: Object.freeze({ kind: 'goal', goalId: ref.id, revision: ticket.revision, round: ticket.round }),
        anchor: clone(intent.anchor),
      })
      try {
        await host.submit(dispatch)
      } catch (error) {
        await mutateLedger((base) => {
          const c = base?.current
          if (!c || c.inputId !== ticket.inputId) return undefined
          return {
            ...base,
            current: {
              ...c,
              phase: 'ambiguous',
              error: { code: error?.code ?? 'GOAL_DISPATCH_UNCONFIRMED', message: errorText(error, 'dispatch failed') },
            },
          }
        }).catch(() => {})
        await halt(
          GOAL_V3_COORDINATOR_CODES.dispatchUnconfirmed,
          'The goal round dispatch was not confirmed; it will not be sent again automatically.',
          { round: ticket.round, goalId: ref.id },
        )
        return false
      }
      ownedDispatches.add(ticket.inputId)
      await mutateLedger((base) => {
        const c = base?.current
        if (!c || c.inputId !== ticket.inputId || c.phase !== 'dispatching') return undefined
        return { ...base, current: { ...c, phase: 'dispatched' } }
      }).catch(() => {})
      hint = 'running'
      emit({
        type: 'goal-v3/round-dispatched',
        round: ticket.round,
        inputId: ticket.inputId,
        goalId: ref.id,
        revision: ticket.revision,
        origin: dispatch.origin,
      })
      return false
    }

    // Dispatch was attempted (dispatching, dispatched, or ambiguous after a throw).
    const owned = ownedDispatches.has(ticket.inputId)
    const turn = await turnOf(ticket.inputId)
    const status = typeof turn.status === 'string' ? turn.status : 'unknown'
    if (TERMINAL_TURN.has(status)) return await settleTicket(ticket, turn, ref.id)
    if (!PENDING_TURN.has(status)) {
      // absent / unknown: cannot prove the turn will not run or already ran.
      await halt(
        GOAL_V3_COORDINATOR_CODES.dispatchUnconfirmed,
        'The dispatched goal round has no verifiable live turn record; it will not be sent again automatically.',
        { round: ticket.round, goalId: ref.id },
      )
      return false
    }
    if (!owned) {
      // A ticket from a previous coordinator/process, or a submit that threw:
      // never resend or reinterpret it. An explicit human resume may only
      // settle it after the original turn is verifiably terminal.
      await halt(
        GOAL_V3_COORDINATOR_CODES.dispatchUnconfirmed,
        'The goal round was dispatched without a confirmed terminal receipt; it will not be sent again automatically.',
        { round: ticket.round, goalId: ref.id },
      )
      return false
    }
    hint = status === 'queued' ? 'queued' : 'running'
    const staleOrigin = goal.status === 'active' && ticket.revision !== ref.revision
    const shouldCancel =
      !cancelRequested.has(ticket.inputId) &&
      (goal.status === 'paused' ||
        staleOrigin ||
        ((goal.status === 'complete' || goal.status === 'blocked') && status === 'queued'))
    if (shouldCancel) {
      cancelRequested.add(ticket.inputId)
      try {
        await host.cancel(ticket.inputId)
      } catch (error) {
        await halt(
          GOAL_V3_COORDINATOR_CODES.stopUnconfirmed,
          `The active goal round could not be stopped: ${errorText(error, 'cancel failed')}`,
          { round: ticket.round, goalId: ref.id },
        )
        return false
      }
      const after = await turnOf(ticket.inputId)
      if (TERMINAL_TURN.has(after?.status)) return await settleTicket(ticket, after, ref.id)
      return false
    }
    // A complete/blocked report may come from the model inside this very round;
    // let that turn end normally so its final response is delivered.
    return false
  }

  async function step() {
    if (closed) return false
    let ledgerNow
    try {
      ledgerNow = await ledger.read()
    } catch (error) {
      await halt(
        GOAL_V3_COORDINATOR_CODES.coordinatorError,
        `Goal bookkeeping could not be read: ${errorText(error, 'storage failure')}`,
      )
      return false
    }
    ledgerCache = ledgerNow
    let view
    try {
      view = await store.state()
    } catch (error) {
      await halt(
        GOAL_V3_COORDINATOR_CODES.stateUnavailable,
        `Goal state could not be read: ${errorText(error, 'storage failure')}`,
        { goalId: ledgerNow?.goalId ?? null },
      )
      return false
    }
    const goal = view?.goal ?? null
    if (!goal) {
      if (fence()) emit({ type: 'goal-v3/disarmed', reason: 'no-goal' })
      return false
    }
    const ref = goal.ref
    if (!ledgerNow || ledgerNow.goalId !== ref.id) {
      if (fence()) emit({ type: 'goal-v3/disarmed', reason: 'goal-changed' })
      if (goal.openRound !== null) {
        // An admitted round with no local ticket can never be proven un-dispatched.
        await halt(
          GOAL_V3_COORDINATOR_CODES.roundUnconfirmed,
          'An admitted goal round has no local reservation ticket; it will not be dispatched.',
          { round: goal.openRound, goalId: ref.id, revision: ref.revision },
        )
      }
      return false
    }
    if (armed && (!armedRef || armedRef.goalId !== ref.id || armedRef.revision !== ref.revision)) {
      fence()
      emit({ type: 'goal-v3/disarmed', reason: 'revision-changed', goalId: ref.id, revision: ref.revision })
    }
    const ticket = ledgerCache?.current ?? null
    if (ticket) {
      if (goal.openRound === ticket.round) return await advanceTicket(ticket, view, goal)
      if (goal.openRound === null && goal.roundsClosed >= ticket.round) {
        // The v3 store already closed this round (for example after a crash
        // between the store command and the ledger update). Settle the ticket.
        await markTicketClosed(ticket, 'external')
        return true
      }
      await halt(
        GOAL_V3_COORDINATOR_CODES.roundUnconfirmed,
        'The durable round reservation does not match the current goal record; nothing was dispatched.',
        { round: ticket.round, goalId: ref.id },
      )
      return false
    }
    if (goal.openRound !== null) {
      await halt(
        GOAL_V3_COORDINATOR_CODES.roundUnconfirmed,
        'An admitted goal round has no local reservation ticket; it will not be dispatched.',
        { round: goal.openRound, goalId: ref.id, revision: ref.revision },
      )
      return false
    }
    if (goal.status !== 'active') {
      fence()
      await recordStatusHalt(goal)
      return false
    }
    if (!armed) return false
    if (!armedRef || armedRef.goalId !== ref.id || armedRef.revision !== ref.revision) {
      fence()
      return false
    }
    if (goal.roundsStarted >= goal.maxGoalRounds) {
      await finalizeRoundLimit(goal)
      return true
    }
    if (view.budget?.exhausted) {
      await halt(
        GOAL_V3_COORDINATOR_CODES.budgetExhausted,
        'Goal token budget is exhausted; no further round will be dispatched.',
        { goalId: ref.id, revision: ref.revision },
      )
      return false
    }
    if (await humanAhead()) return false
    if (!(await hostIdle())) return false
    if (closed || !armed || !armedRef || armedRef.goalId !== ref.id || armedRef.revision !== ref.revision)
      return false
    // Re-verify after yielding to the host: human input, pause, edits and
    // budget changes win before a paid goal round is admitted.
    let latest
    try {
      latest = await store.state()
    } catch (error) {
      await halt(
        GOAL_V3_COORDINATOR_CODES.stateUnavailable,
        `Goal state could not be verified before admission: ${errorText(error, 'storage failure')}`,
        { goalId: ref.id, revision: ref.revision },
      )
      return false
    }
    const again = latest?.goal
    if (
      !again ||
      again.ref.id !== ref.id ||
      again.ref.revision !== ref.revision ||
      again.status !== 'active' ||
      again.openRound !== null ||
      again.roundsStarted !== goal.roundsStarted
    )
      return true
    if (latest.budget?.exhausted || again.roundsStarted >= again.maxGoalRounds) return true
    const round = again.roundsStarted + 1
    const revision = again.ref.revision
    const inputId = goalV3RoundInputId({ sessionId, birth, goalId: ref.id, revision, round })
    const admitCommandId = hostCommandId('admit', [sessionId, birth, ref.id, revision, round, inputId])
    // Persist the reservation ticket before asking the store to admit the round.
    const reserved = await mutateLedger((base) => {
      if (!base || base.goalId !== ref.id || base.current) return undefined
      return {
        ...base,
        current: {
          round,
          inputId,
          goalId: ref.id,
          revision,
          admitCommandId,
          phase: 'admitting',
          admittedAt: now(),
        },
      }
    })
    if (!reserved) return true
    let admitted
    try {
      admitted = await store.command(admitCommandId, (v, find) => {
        const existing = find(admitCommandId)
        if (existing) return existing
        const current = v.goal
        if (!current || current.ref.id !== ref.id || current.ref.revision !== revision) return undefined
        if (current.status !== 'active' || current.openRound !== null || current.roundsStarted !== round - 1)
          return undefined
        if (current.roundsStarted >= current.maxGoalRounds) return undefined
        if (v.budget?.exhausted) return undefined
        return {
          type: 'admit-round',
          commandId: admitCommandId,
          actor: 'host',
          expected: { ...current.ref },
        }
      })
    } catch (error) {
      await mutateLedger((base) => {
        const c = base?.current
        if (!c || c.inputId !== inputId || c.phase !== 'admitting') return undefined
        return { ...base, current: null }
      }).catch(() => {})
      await halt(
        GOAL_V3_COORDINATOR_CODES.roundUnconfirmed,
        `The goal round could not be admitted: ${errorText(error, 'storage failure')}`,
        { round, goalId: ref.id },
      )
      return false
    }
    if (!admitted) {
      // No command was appended (state changed under the serialized builder).
      // The ticket never reached dispatch, so removing it is safe.
      await mutateLedger((base) => {
        const c = base?.current
        if (!c || c.round !== round || c.inputId !== inputId || c.phase !== 'admitting') return undefined
        return { ...base, current: null }
      })
      return true
    }
    await mutateLedger((base) => {
      const c = base?.current
      if (!c || c.inputId !== inputId || c.phase !== 'admitting') return undefined
      return { ...base, current: { ...c, phase: 'reserved' } }
    })
    hint = 'reserved'
    emit({
      type: 'goal-v3/round-admitted',
      round,
      inputId,
      goalId: ref.id,
      revision,
      admitCommandId,
    })
    return true
  }

  function wake() {
    dirty = true
    if (pumping) return pumping
    pumping = (async () => {
      try {
        while (!closed && dirty) {
          dirty = false
          while (!closed) {
            let more = false
            try {
              more = await locked(() => step())
            } catch (error) {
              await locked(() =>
                halt(
                  GOAL_V3_COORDINATOR_CODES.coordinatorError,
                  `Goal continuation failed: ${errorText(error, 'unexpected error')}`,
                  { goalId: ledgerCache?.goalId ?? null },
                ),
              ).catch(() => {})
              more = false
            }
            if (!more) break
          }
        }
      } finally {
        pumping = null
        if (dirty && !closed) queueMicrotask(() => void wake())
      }
    })()
    return pumping
  }

  async function arm(request) {
    if (closed || !validArmRequest(request, sessionId)) return false
    return await locked(async () => {
      if (closed) return false
      let view, command
      try {
        view = await store.state()
        command = await store.lookup(request.commandId)
      } catch {
        return false
      }
      const goal = view?.goal
      if (!goal || goal.status !== 'active') return false
      if (goal.ref.sessionId !== sessionId || goal.ref.id !== request.goalId || goal.ref.revision !== request.revision)
        return false
      if (!armCommandMatches(command, request)) return false
      let captured
      try {
        captured = await host.captureAnchor(Object.freeze({ ...request }))
      } catch {
        captured = null
      }
      if (!captured || !isRecord(captured.anchor)) return false
      let latest
      try {
        latest = await store.state()
      } catch {
        return false
      }
      if (
        !latest?.goal ||
        latest.goal.status !== 'active' ||
        latest.goal.ref.sessionId !== sessionId ||
        latest.goal.ref.id !== request.goalId ||
        latest.goal.ref.revision !== request.revision
      )
        return false
      let anchor
      try {
        anchor = clone(captured.anchor)
      } catch {
        return false
      }
      let saved
      try {
        saved = await mutateLedger((current) => {
          const keep =
            current &&
            current.goalId === request.goalId &&
            current.sessionId === sessionId &&
            current.birth === birth
              ? current
              : null
          const base = keep ?? freshLedger(sessionId, birth, request.goalId, request.revision)
          return {
            ...base,
            revision: request.revision,
            runId: randomUUID(),
            anchor,
            originInputId: request.inputId,
            current: keep?.current ?? null,
            rounds: Array.isArray(keep?.rounds) ? keep.rounds : [],
            halted: null,
          }
        })
      } catch {
        return false
      }
      if (!saved) return false
      // Re-check closure: close() may have been queued behind this lock.
      if (closed) return false
      armed = true
      armedRef = { goalId: request.goalId, revision: request.revision }
      hint = null
      lastError = null
      emit({
        type: 'goal-v3/armed',
        goalId: request.goalId,
        revision: request.revision,
        action: request.action,
        inputId: request.inputId,
      })
      // Explicit human arming is the only path that schedules continuation.
      queueMicrotask(() => {
        if (!closed) void wake()
      })
      return true
    })
  }

  /**
   * Host-only arming path for an authenticated human UI control (for example
   * the Desktop goal-v3 Resume button) that is not a model tool call. Durable
   * command/revision checks are identical to arm(); the host must provide
   * captureControlAnchor(request) and verify the human window's selected
   * route, mode and approval before returning {anchor}. Never called on read
   * or reopen.
   */
  async function armFromControl(request) {
    if (
      closed ||
      !isRecord(request) ||
      request.sessionId !== sessionId ||
      (request.action !== 'create' && request.action !== 'resume') ||
      !isNonEmpty(request.goalId) ||
      !isPositiveSafeInteger(request.revision) ||
      !isNonEmpty(request.commandId) ||
      typeof host.captureControlAnchor !== 'function'
    )
      return false
    return await locked(async () => {
      if (closed) return false
      let view, command
      try {
        view = await store.state()
        command = await store.lookup(request.commandId)
      } catch {
        return false
      }
      const goal = view?.goal
      if (!goal || goal.status !== 'active') return false
      if (goal.ref.sessionId !== sessionId || goal.ref.id !== request.goalId || goal.ref.revision !== request.revision)
        return false
      if (!armCommandMatches(command, request)) return false
      let captured
      try {
        captured = await host.captureControlAnchor(Object.freeze({ ...request }))
      } catch {
        captured = null
      }
      if (!captured || !isRecord(captured.anchor)) return false
      let latest
      try {
        latest = await store.state()
      } catch {
        return false
      }
      if (
        !latest?.goal ||
        latest.goal.status !== 'active' ||
        latest.goal.ref.sessionId !== sessionId ||
        latest.goal.ref.id !== request.goalId ||
        latest.goal.ref.revision !== request.revision
      )
        return false
      let anchor
      try {
        anchor = clone(captured.anchor)
      } catch {
        return false
      }
      let saved
      try {
        saved = await mutateLedger((current) => {
          const keep =
            current &&
            current.goalId === request.goalId &&
            current.sessionId === sessionId &&
            current.birth === birth
              ? current
              : null
          const base = keep ?? freshLedger(sessionId, birth, request.goalId, request.revision)
          return {
            ...base,
            revision: request.revision,
            runId: randomUUID(),
            anchor,
            originInputId: null,
            current: keep?.current ?? null,
            rounds: Array.isArray(keep?.rounds) ? keep.rounds : [],
            halted: null,
          }
        })
      } catch {
        return false
      }
      if (!saved || closed) return false
      armed = true
      armedRef = { goalId: request.goalId, revision: request.revision }
      hint = null
      lastError = null
      emit({
        type: 'goal-v3/armed',
        goalId: request.goalId,
        revision: request.revision,
        action: request.action,
        control: true,
      })
      queueMicrotask(() => {
        if (!closed) void wake()
      })
      return true
    })
  }

  async function inspect() {
    let view = null
    let viewError = null
    try {
      view = await store.state()
    } catch (error) {
      viewError = errorText(error, 'storage failure')
    }
    let persisted = null
    try {
      persisted = await ledger.read()
    } catch {
      persisted = ledgerCache
    }
    const goal = view?.goal ?? null
    const live = Boolean(
      !closed &&
        armed &&
        armedRef &&
        goal &&
        goal.status === 'active' &&
        armedRef.goalId === goal.ref.id &&
        armedRef.revision === goal.ref.revision,
    )
    const ticket = persisted?.current ?? null
    const sameGoalLedger = Boolean(persisted && goal && persisted.goalId === goal.ref.id)
    const error =
      lastError && (lastError.goalId ?? goal?.ref.id ?? null) === (goal?.ref.id ?? null) ? lastError : null
    const state = closed
      ? 'closed'
      : !goal
        ? 'no-goal'
        : goal.status === 'active'
          ? live
            ? 'armed'
            : 'active-disarmed'
          : goal.status
    return Object.freeze({
      sessionId,
      birth,
      state,
      activation: live ? 'armed' : 'disarmed',
      armed: live,
      canArm: canArm(),
      closed,
      goalId: goal?.ref.id ?? null,
      revision: goal?.ref.revision ?? null,
      goalStatus: goal?.status ?? null,
      objective: goal?.objective ?? null,
      roundsStarted: goal?.roundsStarted ?? null,
      roundsClosed: goal?.roundsClosed ?? null,
      maxGoalRounds: goal?.maxGoalRounds ?? null,
      openRound: goal?.openRound ?? null,
      usedTokens: goal?.usedTokens ?? null,
      budgetTokens: goal?.budgetTokens ?? null,
      budget: view?.budget ?? null,
      hint,
      phase: sameGoalLedger ? (ticket?.phase ?? null) : null,
      round: sameGoalLedger ? (ticket?.round ?? null) : null,
      inputId: sameGoalLedger ? (ticket?.inputId ?? null) : null,
      runId: live ? (persisted?.runId ?? null) : null,
      originInputId: sameGoalLedger ? (persisted?.originInputId ?? null) : null,
      rounds: sameGoalLedger ? (persisted?.rounds ?? []) : [],
      halted: live ? null : (error ?? (sameGoalLedger ? (persisted?.halted ?? null) : null)),
      ...(viewError !== null && { viewError }),
    })
  }

  async function close() {
    dirty = false
    await locked(async () => {
      closed = true
      fence()
    })
    const pending = pumping
    if (pending) {
      try {
        await pending
      } catch {
        /* Pump errors are fenced inside wake(). */
      }
    }
    await lockTail.catch(() => {})
    emit({ type: 'goal-v3/closed', sessionId })
  }

  return Object.freeze({
    sessionId,
    birth,
    activation,
    canArm,
    arm,
    armFromControl,
    wake,
    inspect,
    close,
    /** Read-only convenience for hosts; never mints activation. */
    isGoalV3RoundInput,
  })
}
