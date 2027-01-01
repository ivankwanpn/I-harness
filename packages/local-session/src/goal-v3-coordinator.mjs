import { isDeepStrictEqual } from 'node:util'
import { createHash, randomUUID } from 'node:crypto'
import { goalRoundStateV3 } from '@ih-neo/session-goal'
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
  verificationStalled: 'GOAL_VERIFICATION_STALLED',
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
export function goalV3RoundPrompt({ objective, round, maxGoalRounds, goal }) {
  const current = goal?.status === 'active' && goal.openRound === round && goal.roundsStarted === round &&
    goal.objective === objective && isNonEmpty(goal.ref?.id) && isPositiveSafeInteger(goal.ref.revision)
  return [
    maxGoalRounds == null ? `Goal round ${round}` : `Goal round ${round} of ${maxGoalRounds}`,
    `Objective: ${objective}`,
    '',
    'This is an automatic continuation round.',
    current
      ? `Arguments for update_goal at admission: ${JSON.stringify({ goal_id: goal.ref.id, revision: goal.ref.revision })}. ` +
        'Use get_goal only if context is missing or the goal may have changed.'
      : 'Call get_goal for the current objective, id, revision and phase.',
    'Keep the user’s requested outcome as the goal. Use the todo list for concrete work such as diagnosing, fixing and testing. Keep goal controls, readback and the final reply out of the list. Update verified todos before closing the goal.',
    'Before closing, compare each original requirement and later user correction with evidence. Your own edits cannot waive a requirement. Continue until all deliverables are verified.',
    'Verify every requested file, test and deliverable at its final version. Check original results behind teammate reports. Reuse valid evidence.',
    'If work remains, make progress and leave the goal active. Check existing operations before repeating them.',
    'Respect any user-specified limit. Never add or change a limit during automatic continuation.',
    'Use update_goal with the exact goal_id and revision. Use action "blocked" with a concrete blocked_reason only for the same persistent obstacle across repeated rounds.',
    'Use action "complete" only after verifying every requirement. The host checks recorded facts. You must judge whether the result actually meets the request.',
    'Ask for user acceptance only if explicitly required. Report completion only after update_goal succeeds. Reply briefly in the user’s language.',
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
    return command.type === 'create' && command.actor === 'user' &&
      command.commandId === request.goalId && request.revision === 1
  return (
    command.type === 'resume' &&
    command.actor === 'user' &&
    command.expected?.sessionId === request.sessionId &&
    command.expected?.id === request.goalId &&
    isPositiveSafeInteger(command.expected?.revision) &&
    command.expected.revision + 1 === request.revision
  )
}

// Direct tool writes (without a handoff) also need to invalidate the view.
// Bind the observer to the actual coordinator, not a reusable session name,
// without adding a method to the public activation port.
const toolNotices = new WeakMap()
export function noticeGoalV3ToolResult(coordinator, result) {
  toolNotices.get(coordinator)?.(result)
}

/**
 * Create the live host activation/auto-continuation coordinator for one
 * session birth. Armed-ness always starts false: only a verified human arming
 * request can enable dispatch in this process.
 */
export function createGoalV3Coordinator(options) {
  const { sessionId, birth, store, ledger, host, now, prompt } = validateOptions(options)
  const ownedDispatches = new Map()
  const cancelRequested = new Set()
  let closed = false
  let armed = false
  let armedRef = null
  let hint = null
  let lastError = null
  let ledgerCache = null
  let pendingRun = null
  let localRun = null
  let closingRound = null
  let changing = null
  let acceptanceInput = null
  let verification
  let checkTimer, retryAt
  let meterPoll = 1500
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

  function toolApplied(result) {
    const event = result?.event
    if (closed || result?.status !== 'applied' || event?.sessionId !== sessionId) return
    const action = event.command.type
    // Immediate activation already notified the host for this exact revision.
    // A failed or deferred activation still leaves a committed goal to show.
    if (['create', 'resume', 'replace'].includes(action) && armedRef &&
        armedRef.goalId === result.goal?.ref.id && armedRef.revision === result.revision) return
    emit({ type: 'goal-v3/tool-applied', sessionId, action, seq: event.seq })
  }

  function fence() {
    clearTimeout(checkTimer)
    checkTimer = retryAt = undefined
    meterPoll = 1500
    acceptanceInput = null
    verification = undefined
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

  function owns(base) {
    return !closed && armed && !!armedRef && !!base &&
      base.runId === armedRef.runId && base.goalId === armedRef.goalId &&
      base.revision === armedRef.revision
  }

  // Admission identity never changes. Only the live owner of this exact
  // input may use a newer objective revision for control, never for billing.
  const liveRevision = ticket => ticket.activeRevision ?? ticket.revision

  function effectiveOrigin(inputId, origin) {
    const ticket = ledgerCache?.current
    if (closed || origin?.kind !== 'goal' || !ticket?.activeRevision || ticket.inputId !== inputId ||
        !ownedDispatches.has(inputId) || ticket.runId !== ledgerCache.runId ||
        origin.goalId !== ticket.goalId || origin.revision !== ticket.revision || origin.round !== ticket.round)
      return origin
    return { ...origin, revision: ticket.activeRevision }
  }

  // The stop record is a versioned lifecycle change, not a transient flag.
  // Do not wait for the dispatch pump here: it can be waiting on the
  // desktop's session mailbox, which is also used by cancel.
  function hold(expected) {
    // A control may already show its new ref while its ticket is being
    // updated. A failed stop on that ref must also fence this transfer.
    const transfer = changing?.ref && (!expected || isDeepStrictEqual(expected, changing.ref))
    if (transfer) changing.held = true
    const local = pendingRun && ledgerCache?.pendingActivation?.runId === pendingRun
      ? ledgerCache.pendingActivation : armedRef
    if (!local || (!transfer && expected && (expected.id !== local.goalId || expected.revision !== local.revision))) return
    pendingRun = null
    clearTimeout(checkTimer)
    checkTimer = undefined
    fence()
    hint = null
    lastError = { code: GOAL_V3_COORDINATOR_CODES.stopUnconfirmed, goalId: local.goalId,
      reason: 'Dispatch is suspended locally. The durable stop could not be confirmed.' }
    emit({ type: 'goal-v3/halted', ...lastError })
  }

  // Only an explicit sign-off requirement in this exact automatic turn
  // can park its successor. Let the current turn finish its answer first.
  function waitForAcceptance(inputId, ref) {
    const ticket = ledgerCache?.current
    if (owns(ledgerCache) && ticket?.inputId === inputId && ref.sessionId === sessionId &&
        ticket.goalId === ref.id && liveRevision(ticket) === ref.revision)
      acceptanceInput = inputId
  }

  function awaitingAcceptance(inputId) {
    return acceptanceInput === inputId && owns(ledgerCache) && ledgerCache.current?.inputId === inputId
  }

  // A repeated refusal for a missing file receipt cannot become a successful
  // delivery by advancing the automatic round counter. Let the owner answer
  // and settle usage, then disarm only that grant (not the durable goal).
  function missingEvidence(inputId, ref, request, key) {
    const ticket = ledgerCache?.current
    if (!owns(ledgerCache) || ref.sessionId !== sessionId || ref.id !== armedRef.goalId ||
        ref.revision !== armedRef.revision || !Number.isSafeInteger(request) ||
        (ticket ? ticket.inputId !== inputId : ledgerCache.originInputId !== inputId)) return false
    // The final round has no successor to park. Keep the ordinary verification
    // refusal (and its lastVerification diagnostic); the host settles the cap
    // separately, only if the goal is still active after this turn ends.
    if (ticket && ticket.round === armedRef.maxGoalRounds) return false
    if (verification?.park && verification.inputId === inputId && verification.revision === ref.revision) return true
    const park = !!ticket && verification?.key === key && verification.revision === ref.revision &&
      (verification.inputId !== inputId || verification.request !== request)
    verification = { inputId, revision: ref.revision, key, request, park }
    return park
  }

  async function stop(inputId, direction) {
    if (!isNonEmpty(inputId)) return false
    if (changing) await changing.promise
    // A cleared goal has no lifecycle row left to pause. Revoke its local
    // closing answer without ever targeting a successor.
    if (!direction && closingRound?.ticket.inputId === inputId && !closingRound.successor) {
      closingRound.stopped = true
      return true
    }
    // An admitted foreground hold may supersede a pending continuation
    // without a running Goal input. Bind it to the version seen at send.
    if (direction && !armed && !pendingRun) return false
    let base
    try { base = await ledger.read() }
    catch (error) {
      if (direction) hold(direction)
      else if (ledgerCache?.current?.inputId === inputId || ledgerCache?.originInputId === inputId ||
          ledgerCache?.pendingActivation?.originInputId === inputId) hold()
      throw error
    }
    const target = base?.pendingActivation ?? base
    if (!target?.runId) return false
    const expected = { sessionId, id: target.goalId, revision: target.revision }
    if (direction) {
      if (!isDeepStrictEqual(direction, expected) ||
          (pendingRun !== target.runId && (!owns(base) || base.runId !== target.runId))) return false
    } else if (base.current?.inputId !== inputId && target.originInputId !== inputId) return false
    const commandId = hostCommandId('stop', [sessionId, birth, target.runId, inputId])
    const outcome = await store.command(commandId, (view, find) => {
      const existing = find(commandId)
      if (existing) return existing
      const goal = view.goal
      if (!goal || !isDeepStrictEqual(expected, goal.ref) || goal.status !== 'active') return
      return { type: 'pause', commandId, actor: 'host', expected }
    }).catch(error => {
      hold(expected)
      throw error
    })
    if (!outcome) return false
    if (owns(base)) fence()
    if (pendingRun === target.runId) {
      pendingRun = null
      clearTimeout(checkTimer)
      checkTimer = undefined
    }
    emit({ type: 'goal-v3/disarmed', reason: 'stop', goalId: target.goalId })
    return true
  }

  // A ticket is scoped to one durable owner, not just its predictable
  // inputId. Check again after permission waits and before every effect.
  async function authorized(inputId, runId, kind = 'admit') {
    if (closed || !runId) return false
    const barrier = changing
    if (barrier) await barrier.promise
    const snapshot = await ledger.read()
    const ticket = snapshot?.current
    if (snapshot?.runId !== runId || ticket?.inputId !== inputId || ticket.runId !== runId ||
        !['dispatching', 'dispatched'].includes(ticket.phase)) return false
    const view = await store.state()
    if (barrier !== changing) return authorized(inputId, runId, kind)
    if (closingRound?.ticket.inputId === inputId)
      return kind === 'model' && mayFinishClosing(snapshot, view)
    const { goal } = view
    if (closed || goal?.ref.id !== ticket.goalId || goal.openRound !== ticket.round) return false
    if (goal.status === 'active') return owns(snapshot) && goal.ref.revision === liveRevision(ticket)
    // The model's own terminal update disarms future rounds immediately.
    // Only the already-owned turn may finish its final response.
    return kind === 'model' && ownedDispatches.has(inputId) && goal.ref.revision === liveRevision(ticket) + 1 &&
      ((goal.status === 'complete' && goal.completion?.actor === 'model') ||
       (goal.status === 'blocked' && goal.blockedReason?.code === 'model-reported'))
  }

  async function mutateLedger(build, observed = ledgerCache) {
    // Every write, including an error returned by an old owner after it
    // has been fenced, must still belong to the snapshot it came from.
    const saved = await ledger.update((current) => {
      if (current?.goalId !== observed?.goalId || current?.runId !== observed?.runId ||
          current?.current?.inputId !== observed?.current?.inputId ||
          current?.pendingActivation?.runId !== observed?.pendingActivation?.runId) {
        if (armedRef?.runId === observed?.runId) fence()
        return undefined
      }
      const next = build(current)
      if (next === undefined) return undefined
      return { ...next, version: LEDGER_VERSION, sessionId, birth, updatedAt: now() }
    })
    if (saved !== undefined) ledgerCache = saved
    return saved
  }

  async function halt(code, reason, { round = null, goalId = ledgerCache?.goalId ?? null, revision = null } = {}) {
    const wasArmed = fence()
    hint = null
    lastError = { code, reason, ...(round !== null && { round }), ...(goalId !== null && { goalId }) }
    let changed = false
    try {
      const saved = await mutateLedger((current) => {
        const base = current
        if (!base || base.goalId !== goalId || (round !== null &&
            base.current && base.current.round !== round)) return undefined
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

  async function turnOf(inputId, originRequest) {
    try {
      const value = await host.turn(inputId, originRequest)
      return isRecord(value) ? value : { status: 'unknown' }
    } catch {
      return { status: 'unknown' }
    }
  }

  async function humanAhead() {
    let pending = true
    try {
      const ahead = await host.pendingHuman(ledgerCache?.parkedThrough, ledgerCache?.goalId)
      if (ahead === 'prior-goal' && owns(ledgerCache)) {
        hint = 'waiting-for-prior-round'
        scheduleRecheck(2500)
        return true
      }
      pending = ahead !== false
    } catch {
      pending = true
    }
    if (pending) hint = 'user-input'
    return pending
  }

  async function hostIdle() {
    try {
      return (await host.idle(ledgerCache?.parkedThrough)) === true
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
    // A resume may already have authorized a newer revision while the old
    // ticket was waiting for its terminal receipt. Only fence its own grant.
    const redirected = turn.redirected === true
    const interrupted = (status !== 'completed' || redirected) &&
      !(armed && armedRef?.goalId === goalId && armedRef.revision > liveRevision(ticket))
    let recorded = isNonNegativeSafeInteger(turn.usage?.knownTokens) ? turn.usage.knownTokens : null
    let usagePending = recorded === null || turn.usage?.complete === false
    try {
      if (store.accountUsage) {
        const observed = await store.accountUsage(ticket, turn.usage)
        recorded = observed?.knownTokens ?? null
        usagePending = !observed?.complete
      } else if (recorded !== null) {
        // Older, injected host stores have only the original command port.
        const id = hostCommandId('usage', [sessionId, birth, goalId, ticket.round, ticket.inputId])
        const saved = await store.command(id, (view, find) => {
          const existing = find(id)
          if (existing) return existing
          if (view.goal?.ref.id !== goalId) return
          return { type: 'record-usage', commandId: id, actor: 'host', expected: view.goal.ref, tokens: recorded }
        })
        if (!saved) return false
      }
      // Never close the replacement goal's round, even if it has the same number.
      if (!(await closeRound(ticket))) {
        if ((await store.state()).goal?.ref.id !== goalId) return false
        throw new Error('Goal round closure was not confirmed.')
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
            ...(recorded !== null && { tokens: recorded }),
            ...(usagePending && { usagePending: true }),
            closedAt: now(),
          })
        }
        return {
          ...base,
          current: null,
          rounds,
          halted:
            !interrupted
              ? base.halted
              : {
                  code: GOAL_V3_COORDINATOR_CODES.roundInterrupted,
                  reason: redirected ? 'A new user direction superseded this round. Waiting for an explicit continuation.'
                    : `Goal round ${ticket.round} ended as ${status}; no further round will be dispatched until a human resumes the goal.`,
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
      ...(recorded !== null && { tokens: recorded }),
      ...(usagePending && { usagePending: true }),
    })
    if (interrupted) fence()
    if (usagePending && !store.accountUsage) {
      const { goal } = await store.state()
      if (goal?.budgetTokens != null && !goalRoundStateV3(goal).limitReached) {
        await halt(GOAL_V3_COORDINATOR_CODES.usageUnconfirmed, 'Goal usage is incomplete.', { goalId, round: ticket.round })
        return false
      }
    }
    // Reconcile the durable outcome before considering a local continuation
    // hold. Even a fenced run may have just closed its final allowed round.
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
      if (pendingUsage(view)) return false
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
      if (pendingUsage(latest)) return false
      if (latest.budget?.exhausted) return true
      // Durable dispatch intent precedes host.submit. After this point the same
      // ticket is never sent again, even if submit throws or the process dies.
      const intent = await mutateLedger((base) => {
        const c = base?.current
        if (!owns(base) || !c || c.runId !== base.runId || c.inputId !== ticket.inputId ||
            (c.phase !== 'admitting' && c.phase !== 'reserved'))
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
        runId: intent.runId,
        parkedThrough: intent.parkedThrough,
        authorize: kind => authorized(ticket.inputId, intent.runId, kind),
      })
      try {
        if (!await dispatch.authorize('admit')) {
          // No host call was made. This one boundary can be closed with
          // certainty; failures after entering submit remain ambiguous.
          fence()
          if (await closeRound(ticket)) await markTicketClosed(ticket, 'not-submitted')
          return false
        }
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
      ownedDispatches.set(ticket.inputId, ref.id)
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
    const turn = await turnOf(ticket.inputId, ticket.originRequest)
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
      // Do not write a halt into a different process's live ledger.
      fence()
      lastError = { code: GOAL_V3_COORDINATOR_CODES.dispatchUnconfirmed,
        reason: 'Waiting for the original turn receipt.', round: ticket.round, goalId: ref.id }
      return false
    }
    hint = status === 'queued' ? 'queued' : 'running'
    const staleOrigin = goal.status === 'active' && liveRevision(ticket) !== ref.revision
    const shouldCancel =
      !cancelRequested.has(ticket.inputId) &&
      (goal.status === 'paused' ||
        staleOrigin ||
        ((goal.status === 'complete' || goal.status === 'blocked') && status === 'queued'))
    if (shouldCancel) return cancelTurn(ticket.inputId, ref.id, ticket.round)
    // Another window can revoke the goal while this one waits for a human.
    // Recheck the same owned ticket, without polling idle conversations.
    if (turn.waitingForOperator && owns(ledgerCache)) scheduleRecheck(1500)
    // A complete/blocked report may come from the model inside this very round;
    // let that turn end normally so its final response is delivered.
    return false
  }

  // Session cancellation waits for the in-flight tool. Run it outside the
  // coordinator lock so that tool can finish (or reject) its own mutation.
  function cancelTurn(inputId, goalId, round) {
    cancelRequested.add(inputId)
    return async () => {
      try {
        await host.cancel(inputId)
        return true
      } catch (error) {
        await locked(() => {
          if (ownedDispatches.get(inputId) !== goalId) return
          return halt(GOAL_V3_COORDINATOR_CODES.stopUnconfirmed,
            `The active goal round could not be stopped: ${errorText(error, 'cancel failed')}`,
            { round, goalId })
        })
        return false
      }
    }
  }

  // This timer only re-reads durable state for this exact owned intention.
  // It neither owns a network retry nor restores authority on cold open.
  function scheduleRecheck(delayMs) {
    const owner = pendingRun ?? armedRef?.runId
    if (closed || !owner || checkTimer) return
    checkTimer = setTimeout(() => {
      checkTimer = undefined
      if (!closed && owner === (pendingRun ?? armedRef?.runId)) void wake()
    }, Math.min(2147483647, Math.max(1, delayMs)))
    checkTimer.unref?.()
  }

  function pendingUsage(view) {
    if (view?.goal?.budgetTokens == null || !view.usagePending || view.budget?.exhausted) {
      meterPoll = 1500
      return false
    }
    if (hint !== 'usage-pending') {
      hint = 'usage-pending'
      emit({ type:'goal-v3/waiting', hint })
    }
    if (!checkTimer) {
      scheduleRecheck(meterPoll)
      meterPoll = Math.min(30000, meterPoll * 2)
    }
    return true
  }

  async function pendingRetry(goal) {
    if (!host.pendingRetry || !goal.roundsStarted) return false
    const saved = await host.pendingRetry(goal.ref.id)
    if (!saved || !armed || closed) return false
    if (saved.phase === 'attempting' ||
        (saved.phase !== 'failed' && (saved.maxRetries == null || saved.retriesUsed >= saved.maxRetries))) {
      await halt(GOAL_V3_COORDINATOR_CODES.dispatchUnconfirmed,
        'The previous retry was not confirmed as unsent or has no remaining attempts.', {goalId:goal.ref.id})
      return true
    }
    const delay = saved.nextAttemptAt - Date.now()
    if (!(delay > 0)) {
      retryAt = undefined
      return false
    }
    if (hint !== 'retry-wait' || retryAt !== saved.nextAttemptAt) {
      hint = 'retry-wait'
      retryAt = saved.nextAttemptAt
      emit({ type:'goal-v3/waiting', hint })
    }
    scheduleRecheck(delay)
    return true
  }

  // Only a terminal receipt can seal a removed goal's last model request.
  // Retain the predecessor ticket across restarts until the successor's
  // explicit budget can be checked. Never close the successor's round.
  async function settleRemoved(ticket, turn, successor) {
    ownedDispatches.delete(ticket.inputId)
    await store.reconcileUsage?.(ticket.goalId).catch(() => {})
    if (successor) {
      const view = await store.state()
      if (view.goal?.ref.id === successor && pendingUsage(view)) return false
    }
    await markTicketClosed(ticket, turn.status, turn.usage?.knownTokens)
    return !ledgerCache?.current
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
    if (closingRound) {
      const { ticket, request, runId, successor } = closingRound
      const turn = await turnOf(ticket.inputId, request)
      if (TERMINAL_TURN.has(turn.status)) {
        if (pendingRun === runId && (turn.status !== 'completed' || turn.redirected)) pendingRun = null
        closingRound = null
        return settleRemoved(ticket, turn, successor?.id)
      }
      if (mayFinishClosing(ledgerNow, view) || cancelRequested.has(ticket.inputId)) return false
      return cancelTurn(ticket.inputId, ticket.goalId, ticket.round)
    }
    // Another window can clear A and create B before this owner wakes.
    // The current ledger may already be B's. Cancel only our own A input,
    // never a restored ticket, a human turn, or any part of B.
    for (const [inputId, goalId] of ownedDispatches) {
      if (goalId === goal?.ref.id) continue
      if (!cancelRequested.has(inputId)) return cancelTurn(inputId, goalId)
      ownedDispatches.delete(inputId)
      cancelRequested.delete(inputId)
    }
    if (!goal) {
      pendingRun = null
      hint = lastError = null
      if (fence()) emit({ type: 'goal-v3/disarmed', reason: 'no-goal' })
      return false
    }
    const ref = goal.ref
    // A previous coordinator cannot settle or halt a successor's ticket,
    // even on a late wake after its own activation was already revoked.
    if (!pendingRun && localRun && localRun !== ledgerNow?.runId) {
      fence()
      return false
    }
    if (pendingRun) {
      const pending = ledgerNow?.pendingActivation
      if (pending?.runId !== pendingRun || pending.goalId !== ref.id ||
          pending.revision !== ref.revision || goal.status !== 'active') {
        pendingRun = null
        hint = null
      } else if (!ledgerNow.current && goal.openRound === null) {
        return installPending(pending)
      } else if (ledgerNow.current) {
        const prior = ledgerNow.current
        const turn = await turnOf(prior.inputId, prior.originRequest)
        if (TERMINAL_TURN.has(turn.status))
          return prior.goalId === ref.id ? settleTicket(prior, turn, ref.id) : settleRemoved(prior, turn, ref.id)
        hint = 'waiting-for-prior-round'
        // Only the native writer can prove an admission was never committed.
        // A previously accepted, ambiguous or external ticket has no fallback.
        if (prior.goalId === ref.id && turn.status === 'absent' && prior.phase === 'dispatching' && host.confirmUnsent &&
            pending.revision > prior.revision && await host.confirmUnsent(prior, birth)) {
          const current = (await store.state()).goal
          if (closed || current?.status !== 'active' || current.ref.id !== pending.goalId ||
              current.ref.revision !== pending.revision || pendingRun !== pending.runId) return false
          if (!await closeRound(prior)) return false
          await markTicketClosed(prior, 'not-submitted', 0)
          return ledgerCache?.current == null
        }
        if (PENDING_TURN.has(turn.status) ||
            (turn.status === 'absent' && prior.phase === 'dispatching' && host.confirmUnsent))
          scheduleRecheck(2500)
        return false
      }
    }
    if (armed && !owns(ledgerNow)) {
      fence()
      emit({ type: 'goal-v3/disarmed', reason: 'owner-changed' })
      return false
    }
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
      if (goal.openRound === ticket.round) {
        // Synchronous tool refusals need the live revision's limit. Never
        // use this local hint to decide the durable outcome below.
        if (owns(ledgerNow)) armedRef.maxGoalRounds = goal.maxGoalRounds
        return await advanceTicket(ticket, view, goal)
      }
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
    // Closing the last round is bookkeeping, not a request for another
    // dispatch. A cold wake can finish it, but not for a newer revision or
    // pending owner. Never spin on a failed or superseded limit command.
    if (goalRoundStateV3(goal).limitReached) {
      if (ledgerNow.revision === ref.revision && !ledgerNow.pendingActivation) await finalizeRoundLimit(goal)
      return false
    }
    if (!armed) return false
    if (!armedRef || armedRef.goalId !== ref.id || armedRef.revision !== ref.revision) {
      fence()
      return false
    }
    const settled = ledgerNow.rounds?.at(-1)
    if (acceptanceInput && acceptanceInput === settled?.inputId) {
      fence()
      emit({ type: 'goal-v3/disarmed', reason: 'awaiting-acceptance', goalId: ref.id })
      return false
    }
    if (verification?.park && verification.inputId === settled?.inputId && verification.revision === ref.revision) {
      await halt(GOAL_V3_COORDINATOR_CODES.verificationStalled,
        'The same evidence is still missing. Check the missing receipt and explicitly resume to continue.',
        { goalId: ref.id, round: settled.round })
      emit({ type: 'goal-v3/disarmed', reason: 'verification-stalled', goalId: ref.id })
      return false
    }
    if (ledgerNow.originInputId) {
      const author = await turnOf(ledgerNow.originInputId, ledgerNow.originRequest)
      if (PENDING_TURN.has(author.status)) { hint = 'user-input'; return false }
      if (author.status !== 'completed' || author.redirected) {
        await halt(GOAL_V3_COORDINATOR_CODES.roundInterrupted,
          author.redirected
            ? 'A newer instruction superseded the original goal request.'
            : 'The originating turn did not complete. No automatic round was started.', { goalId: ref.id })
        return false
      }
    }
    if (pendingUsage(view)) return false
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
    if (pendingUsage(latest)) return false
    if (latest.budget?.exhausted || goalRoundStateV3(again).limitReached) return true
    if (await pendingRetry(again)) return false
    if (closed || !owns(ledgerNow)) return false
    const round = again.roundsStarted + 1
    const revision = again.ref.revision
    const inputId = goalV3RoundInputId({ sessionId, birth, goalId: ref.id, revision, round })
    const admitCommandId = hostCommandId('admit', [sessionId, birth, ref.id, revision, round, inputId])
    // Persist the reservation ticket before asking the store to admit the round.
    const reserved = await mutateLedger((base) => {
      if (!owns(base) || base.goalId !== ref.id || base.current) return undefined
      return {
        ...base,
        current: {
          round,
          inputId,
          goalId: ref.id,
          revision,
          admitCommandId,
          phase: 'admitting',
          runId: base.runId,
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
        if (goalRoundStateV3(current).limitReached) return undefined
        if (v.budget?.exhausted || (current.budgetTokens != null && v.usagePending)) return undefined
        return {
          type: 'admit-round',
          commandId: admitCommandId,
          actor: 'host',
          expected: { ...current.ref },
        }
      })
    } catch (error) {
      const released = await mutateLedger((base) => {
        const c = base?.current
        if (!c || c.inputId !== inputId || c.phase !== 'admitting') return undefined
        return { ...base, current: null }
      }).catch(() => {})
      // Metering can change while the writer holds its admission lease.
      // A definitive rejection is safe to re-read, never an ambiguous send.
      if (released && error?.code === 'GOAL_V3_COMMAND_REJECTED' &&
          (error.reason === 'usage-pending' || error.reason === 'budget-exhausted')) return true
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
              if (typeof more === 'function') more = await more()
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

  function mayFinishClosing(base, view) {
    const { ticket, seq, successor, runId } = closingRound
    if (closed || closingRound.stopped || cancelRequested.has(ticket.inputId) || !ownedDispatches.has(ticket.inputId) ||
        base?.current?.inputId !== ticket.inputId || base.runId !== ticket.runId) return false
    if (!successor) return view.goal === null && view.seq === seq
    return view.goal?.status === 'active' && isDeepStrictEqual(view.goal.ref, successor) &&
      pendingRun === runId && base.pendingActivation?.runId === runId
  }

  // Serialize the lifecycle write with the dispatch pump. A tool and the
  // panel both supply their existing compare-and-set writer. A duplicate
  // acknowledges the command, never replays an injection or an activation.
  function change(request, commit) {
    return locked(async () => {
      const gate = Promise.withResolvers()
      changing = { promise: gate.promise }
      try {
        const previous = !request.inputId && request.action === 'edit' && ledgerCache?.current
          ? (await store.state()).goal?.objective : undefined
        const result = await commit()
        if (closed || result?.status !== 'applied') return result
        changing.ref = result.goal?.ref ?? request.expected
        try {
          await handoff(request, result, previous)
        } catch (error) {
          // The command is already durable. An unconfirmed transfer must
          // not be retried by reporting the original command as failed.
          fence()
          pendingRun = null
          lastError = { code: GOAL_V3_COORDINATOR_CODES.coordinatorError,
            reason: errorText(error, 'Goal activation could not be transferred.') }
        }
        // A tool always has an inputId, including in a human turn. Panel
        // commands notify separately. Neither a disarmed clear nor a live
        // edit needs to cause a dispatch state transition on the next wake.
        if (request.inputId) toolApplied(result)
        queueMicrotask(() => { if (!closed) void wake() })
        return result
      } finally {
        changing.ref = undefined
        gate.resolve()
      }
    })
  }

  async function handoff(request, result, previous) {
    const { commandId, action, expected, inputId, origin } = request
    const command = result.event?.command
    const human = inputId && origin?.kind === 'human' && Object.keys(origin).length === 1
    const userLimit = human && action === 'edit' && command?.maxGoalRounds !== undefined
    if (!command || command.commandId !== commandId || command.type !== action ||
        expected?.sessionId !== sessionId || !isDeepStrictEqual(expected, command.expected) ||
        command.actor !== (inputId && !userLimit ? 'model' : 'user')) return
    if (inputId && (!isNonEmpty(request.callId) || !isNonNegativeSafeInteger(request.start) ||
        !isNonNegativeSafeInteger(request.request))) return
    const prior = await ledger.read()
    ledgerCache = prior
    const ticket = prior?.current
    const owner = owns(prior) && prior.goalId === expected.id && prior.revision === expected.revision
    const live = owner && ownedDispatches.get(ticket?.inputId) === expected.id &&
      ticket.runId === prior.runId && liveRevision(ticket) === expected.revision
    const self = live && ticket.inputId === inputId && origin?.kind === 'goal' &&
      origin.goalId === expected.id && origin.round === ticket.round &&
      (origin.revision === expected.revision || origin.revision === ticket.revision)
    if (inputId && !self && !human) return
    const { goal } = result
    const view = await store.state()
    if (changing.held || (owner && !owns(prior)) ||
        (goal ? !isDeepStrictEqual(goal.ref, view.goal?.ref) : view.seq !== result.seq)) return

    if (action === 'edit') {
      if (!owner || goal.status !== 'active' || view.budget?.exhausted) return
      const panelChange = !inputId && command.objective !== undefined && command.objective !== previous
      let boundary = ticket?.originRequest ?? null
      if (live) {
        if (self) boundary = request.request
        else if (panelChange) {
          boundary = await host.steerObjective?.(ticket.inputId, goal, commandId)
          // The old plan may not keep running if injection failed.
          if (!isNonEmpty(boundary)) return
        }
      }
      const revision = goal.ref.revision
      const saved = await mutateLedger(base => {
        if (!owns(base)) return
        return { ...base, revision,
          ...(human && { originInputId: inputId, originRequest: request.request }),
          ...(live && { current: { ...ticket, activeRevision: revision, originRequest: boundary } }) }
      }, prior)
      if (saved && owns(prior)) {
        armedRef = { ...armedRef, revision, maxGoalRounds: goal.maxGoalRounds }
        if (panelChange) acceptanceInput = null
      }
      return
    }

    const waiting = self && action === 'replace' && awaitingAcceptance(inputId)
    if (owner) fence()
    if (waiting) return
    if (self && (action === 'clear' || action === 'replace')) {
      // The final answer is still charged to this immutable admission. Its
      // only remaining capability is to ask the model for that answer.
      closingRound = { ticket, seq: result.seq, request: request.request, successor: goal?.ref }
    }
    if (action !== 'replace' || goal.status !== 'active' || (!self && !human)) return
    const anchor = self ? prior.anchor : (await host.captureAnchor({
      ...request, sessionId, goalId: goal.ref.id, revision: goal.ref.revision,
    }))?.anchor
    if (!isRecord(anchor) || !isDeepStrictEqual(goal.ref, (await store.state()).goal?.ref)) return
    const next = {
      goalId: goal.ref.id, revision: goal.ref.revision, runId: randomUUID(), anchor: clone(anchor),
      activationCommandId: commandId, originInputId: human ? inputId : null,
      originRequest: human ? request.request : null, parkedThrough: self ? prior.parkedThrough ?? 0 : 0,
    }
    if (self) {
      const pendingActivation = { ...next, commandId, action }
      const saved = await mutateLedger(base => ({ ...base, pendingActivation }), prior)
      if (saved && !changing.held) {
        closingRound.runId = pendingRun = next.runId
        hint = 'waiting-for-prior-round'
      }
      return
    }
    const saved = await mutateLedger(() => ({
      ...freshLedger(sessionId, birth, next.goalId, next.revision), ...next,
    }), prior)
    if (saved && !changing.held) armedFromLedger(next, action, { inputId })
  }

  // The command is the durable intent. Its activation is a second effect,
  // identified by the same command ID AND the exact post-command revision.
  // A new process may finish a missing effect on an explicit, verified replay;
  // observing a completed effect never confers ownership on that process.
  function arm(request) {
    if (!validArmRequest(request, sessionId)) return Promise.resolve(false)
    return activate(request, false)
  }

  function armFromControl(request) {
    if (!isRecord(request) || request.sessionId !== sessionId ||
        !['create', 'resume'].includes(request.action) || !isNonEmpty(request.goalId) ||
        !isPositiveSafeInteger(request.revision) || !isNonEmpty(request.commandId) ||
        typeof host.captureControlAnchor !== 'function') return Promise.resolve(false)
    return activate(request, true)
  }

  function activate(request, control) {
    const { commandId, goalId, revision } = request
    const valid = goal => goal?.status === 'active' && goal.ref.sessionId === sessionId &&
      goal.ref.id === goalId && goal.ref.revision === revision
    return locked(async () => {
      if (closed) return false
      const command = await store.lookup(commandId)
      if (!armCommandMatches(command, request)) return false
      if (control && command.activationDigest !== request.activationDigest) return false
      if (!control && command.activationDigest !== undefined) return false
      if (!valid((await store.state()).goal)) return false
      const prior = await ledger.read()
      ledgerCache = prior
      if (prior?.activationCommandId === commandId) return prior.goalId === goalId && prior.revision === revision
      if (prior?.pendingActivation?.commandId === commandId && pendingRun === prior.pendingActivation.runId)
        return true
      const captured = control
        ? await host.captureControlAnchor(Object.freeze({ ...request }))
        : await host.captureAnchor(Object.freeze({ ...request }))
      if (!isRecord(captured?.anchor)) return false
      const anchor = clone(captured.anchor)
      if (control && request.expectedAnchor && !isDeepStrictEqual(anchor, request.expectedAnchor)) return false
      if (closed || !valid((await store.state()).goal)) return false
      if (prior?.pendingActivation?.commandId === commandId) {
        const intent = prior.pendingActivation
        if (intent.goalId !== goalId || intent.revision !== revision ||
            !isDeepStrictEqual(intent.anchor, anchor)) return false
        // Reattach only to the exact pending intent. Installation below is
        // conditional on that intent and the prior ticket clearing. A second
        // process cannot mint a replacement identity or install it twice.
        fence()
        pendingRun = intent.runId
        hint = 'waiting-for-prior-round'
        queueMicrotask(() => { if (!closed) void wake() })
        return true
      }

      // Reconcile the old turn before arming a new run. Its closing or
      // accounting must never revoke this newer instruction.
      if (prior?.goalId === goalId && prior.current &&
          !['admitting', 'reserved'].includes(prior.current.phase)) {
        const old = await turnOf(prior.current.inputId, prior.current.originRequest)
        if (TERMINAL_TURN.has(old.status) && !(await settleTicket(prior.current, old, goalId))) return false
      }
      if (closed || !valid((await store.state()).goal)) return false
      let duplicate = false
      // A crash can leave A's final turn in the ledger and B already
      // current. An explicit resume adopts only the wait for A's receipt,
      // never the prior run's grant or its model selection.
      const creation = request.action === 'resume' && prior?.current && prior.goalId !== goalId
        ? await store.lookup(goalId) : null
      const runId = randomUUID()
      const next = {
        goalId, revision, runId, anchor, activationCommandId: commandId,
        originInputId: control ? null : request.inputId,
        // A steer already applied before this tool request can be the
        // instruction that created the goal. Only later directions supersede it.
        originRequest: control ? null : request.request,
        parkedThrough: request.action === 'resume' && isPositiveSafeInteger(captured.parkedThrough)
          ? captured.parkedThrough : 0,
      }
      const saved = await mutateLedger((current) => {
        if (current?.activationCommandId === commandId) {
          duplicate = true
          return
        }
        if (creation?.type === 'replace' && creation.expected.id === current?.goalId &&
            current.current?.goalId === current.goalId && current.current.runId === current.runId &&
            !['reserved', 'admitting'].includes(current.current.phase))
          return { ...current, pendingActivation: { ...next, commandId } }
        const base = current?.goalId === goalId ? current : freshLedger(sessionId, birth, goalId, revision)
        if (base.revision > revision || (base.revision === revision && base.runId)) return
        if (base.current && !['reserved', 'admitting'].includes(base.current.phase))
          return { ...base, pendingActivation: { ...next, commandId } }
        return { ...base, ...next, pendingActivation: null, halted: null }
      })
      if (duplicate) return true
      if (!saved || closed || !valid((await store.state()).goal)) return false
      if (saved.pendingActivation) {
        fence()
        pendingRun = runId
        hint = 'waiting-for-prior-round'
        queueMicrotask(() => { if (!closed) void wake() })
        return true
      }
      armedFromLedger(next, request.action, control ? { control: true } : { inputId: request.inputId })
      queueMicrotask(() => { if (!closed) void wake() })
      return true
    }).catch(() => false)
  }

  async function installPending(pending) {
    const { commandId, action = 'resume', ...next } = pending
    const saved = await mutateLedger(current => {
      if (current.current || current.pendingActivation?.runId !== pending.runId) return
      const base = current.goalId === next.goalId ? current : freshLedger(sessionId, birth, next.goalId, next.revision)
      return { ...base, ...next, pendingActivation: null, halted: null }
    })
    if (pendingRun !== pending.runId) return false
    pendingRun = null
    if (!saved || closed) return false
    armedFromLedger(next, action)
    return true
  }

  function armedFromLedger(next, action, source) {
    pendingRun = null
    clearTimeout(checkTimer)
    checkTimer = retryAt = undefined
    armed = true
    acceptanceInput = null
    verification = undefined
    localRun = next.runId
    armedRef = { goalId: next.goalId, revision: next.revision, runId: next.runId }
    hint = null
    lastError = null
    emit({ type: 'goal-v3/armed', goalId: next.goalId, revision: next.revision, action, ...source })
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
        armedRef.revision === goal.ref.revision &&
        armedRef.runId === persisted?.runId,
    )
    const ticket = persisted?.current ?? null
    const sameGoalLedger = Boolean(persisted && goal && persisted.goalId === goal.ref.id)
    const pendingGoal = goal?.status === 'active' && pendingRun && persisted?.pendingActivation?.runId === pendingRun &&
      persisted.pendingActivation.goalId === goal.ref.id && persisted.pendingActivation.revision === goal.ref.revision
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
      hint: sameGoalLedger ? hint : pendingGoal ? 'waiting-for-prior-round' : null,
      ...(sameGoalLedger && hint === 'retry-wait' && retryAt && { retryAt }),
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
    clearTimeout(checkTimer)
    pendingRun = null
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

  const coordinator = Object.freeze({
    sessionId,
    birth,
    activation,
    canArm,
    arm,
    armFromControl,
    change,
    effectiveOrigin,
    waitForAcceptance,
    awaitingAcceptance,
    missingEvidence,
    hold,
    stop,
    wake,
    inspect,
    close,
    /** Read-only convenience for hosts; never mints activation. */
    isGoalV3RoundInput,
  })
  toolNotices.set(coordinator, toolApplied)
  return coordinator
}
