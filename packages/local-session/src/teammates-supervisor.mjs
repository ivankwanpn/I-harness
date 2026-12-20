import { isDeepStrictEqual } from 'node:util'
import { planTeammates, replayTeammates, waitMessages } from '@ih-neo/teammates'
import {
  createTeammatesLedger,
  normalizeTeammatesReceipt,
  teammatesDispatchId,
} from './teammates-ledger.mjs'
import { localFailure } from './resource.mjs'

const STALE_INTENT_REASON =
  'Unconfirmed dispatch intent recovered after restart; it will not be retried automatically.'
const PORTS = Object.freeze({
  'launch-member': 'launchMember',
  'deliver-message': 'deliverMessage',
  'start-turn': 'startTurn',
  'interrupt-turn': 'interruptTurn',
})
const HOST_ONLY_COMMANDS = new Set([
  'member-launched',
  'message-acked',
  'turn-started',
  'turn-completed',
  'turn-failed',
  'turn-stopped',
  'turn-interrupted',
  'member-offline',
  'interrupt-result',
  'dispose',
  'recover-quarantine',
  'operator-abandon-quarantine',
])

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isNonEmpty = (value) => typeof value === 'string' && value.length > 0

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const key of Reflect.ownKeys(value)) {
      const field = Object.getOwnPropertyDescriptor(value, key)
      if (field && Object.hasOwn(field, 'value')) deepFreeze(field.value)
    }
    Object.freeze(value)
  }
  return value
}

function errorText(error, fallback = 'Host port did not confirm the effect.') {
  const raw =
    typeof error?.publicMessage === 'string'
      ? error.publicMessage
      : typeof error?.message === 'string' && error.message.length > 0
        ? error.message
        : fallback
  const text = raw.toWellFormed().trim().slice(0, 512)
  return text.length > 0 ? text : fallback
}

function factForEffect(effect, receipt) {
  switch (effect.type) {
    case 'launch-member':
      return {
        type: 'member-launched',
        operationId: effect.operationId,
        memberId: effect.memberId,
        sessionId: receipt.sessionId,
      }
    case 'deliver-message':
      return {
        type: 'message-acked',
        messageId: effect.messageId,
        memberId: effect.toMemberId,
        inputId: receipt.inputId,
        ...(receipt.turnId !== undefined ? { turnId: receipt.turnId } : {}),
        ...(receipt.reportOnly && { reportOnly: true }),
      }
    case 'start-turn':
      return { type: 'turn-started', memberId: effect.memberId, turnId: receipt.turnId }
    case 'interrupt-turn':
      return {
        type: 'interrupt-result',
        requestId: effect.requestId,
        outcome: receipt.outcome,
        ...(receipt.summary !== undefined ? { summary: receipt.summary } : {}),
      }
    default:
      return undefined
  }
}

function receiptFactApplied(state, effect, receipt) {
  switch (effect.type) {
    case 'launch-member': {
      const member = state.members.find((item) => item.id === effect.memberId)
      return member?.sessionId === receipt.sessionId
    }
    case 'deliver-message': {
      const message = state.messages.find((item) => item.id === effect.messageId)
      return (
        message?.delivery?.inputId === receipt.inputId &&
        message.delivery.reportOnly === receipt.reportOnly &&
        (receipt.turnId === undefined || message.delivery.turnId === receipt.turnId)
      )
    }
    case 'start-turn': {
      const member = state.members.find((item) => item.id === effect.memberId)
      return (
        member?.activeTurnId === receipt.turnId ||
        state.receipts.some(
          (item) => item.memberId === effect.memberId && item.turnId === receipt.turnId,
        )
      )
    }
    case 'interrupt-turn': {
      const interrupt = state.interrupts.find((item) => item.requestId === effect.requestId)
      return interrupt !== undefined && interrupt.status !== 'pending'
    }
    default:
      return false
  }
}

function rejectedResult(state, code, reason) {
  return deepFreeze({
    status: 'rejected',
    code,
    reason,
    state,
    revision: state.revision,
    effects: planTeammates(state),
  })
}

/**
 * Durable teammates supervisor over the local-session feature journals.
 *
 * Host ports create/resume real sessions and return host-attested receipts.
 * The supervisor persists pure transitions before executing derived effects,
 * writes a dispatch intent before every port call, and records results or
 * ambiguous outcomes. Unconfirmed intents after restart are fenced as
 * ambiguous and never executed again automatically.
 */
export function createTeammatesSupervisor(options) {
  if (!isRecord(options)) throw new TypeError('createTeammatesSupervisor requires an options object.')
  const { storage, root, sessionId, birth, config, authorize, stateRoot } = options
  const host = options.host
  if (!isRecord(host)) throw new TypeError('createTeammatesSupervisor requires an injected host ports object.')
  for (const name of Object.values(PORTS))
    if (typeof host[name] !== 'function')
      throw new TypeError(`createTeammatesSupervisor host requires ${name}().`)
  const ledger = createTeammatesLedger(storage, root, {
    sessionId,
    birth,
    config,
    authorize,
    ...(stateRoot !== undefined ? { stateRoot } : {}),
  })
  let lockTail = Promise.resolve()
  const owned = new Set()

  function locked(task) {
    const run = lockTail.catch(() => {}).then(task)
    lockTail = run.catch(() => {})
    return run
  }

  function verifyDispatchEntries(events, dispatches) {
    for (const entry of dispatches) {
      if (entry.dispatchId !== teammatesDispatchId(ledger.headerDigest, entry.effect))
        throw localFailure('TEAMMATES_DISPATCH_JOURNAL_INVALID', '無法核對隊友派送的穩定識別碼。')
      if (entry.eventRevision > events.length)
        throw localFailure('TEAMMATES_DISPATCH_JOURNAL_INVALID', '無法核對隊友派送的目標版本。')
      let stateAt
      try {
        stateAt = replayTeammates(ledger.initial, events.slice(0, entry.eventRevision))
      } catch {
        throw localFailure('TEAMMATES_DISPATCH_JOURNAL_INVALID', '無法重播隊友派送當時的狀態。')
      }
      if (!planTeammates(stateAt).some((effect) => isDeepStrictEqual(effect, entry.effect)))
        throw localFailure('TEAMMATES_DISPATCH_JOURNAL_INVALID', '隊友派送意圖不屬於當時的待派送清單。')
    }
  }

  async function readSnapshot() {
    const { state, events } = await ledger.read()
    const dispatches = await ledger.readDispatches()
    verifyDispatchEntries(events, dispatches)
    return { state, events, dispatches }
  }

  function invokePort(effect) {
    switch (effect.type) {
      case 'launch-member':
        return host.launchMember(effect)
      case 'deliver-message':
        return host.deliverMessage(effect)
      case 'start-turn':
        return host.startTurn(effect)
      case 'interrupt-turn':
        return host.interruptTurn(effect)
      default:
        return Promise.reject(new TypeError('Unknown outbox effect type.'))
    }
  }

  async function executeInternal() {
    const report = { executed: [], recovered: [], ambiguous: [], pendingFacts: [] }
    const triedFacts = new Set()
    let lastRevision = 0

    for (;;) {
      const snapshot = await readSnapshot()
      const { state, dispatches } = snapshot
      lastRevision = state.revision
      let changed = false

      // Any intent not owned by this call survived a previous process crash (or
      // an interrupted result write). Fence it before touching fresh effects.
      for (const entry of dispatches) {
        if (entry.status !== 'intent' || owned.has(entry.dispatchId)) continue
        const ended = await ledger.finishDispatch(entry.dispatchId, {
          kind: 'ambiguous',
          reason: STALE_INTENT_REASON,
        })
        if (ended) {
          report.ambiguous.push(
            deepFreeze({
              dispatchId: entry.dispatchId,
              effectType: entry.effectType,
              effectKey: entry.effectKey,
              reason: STALE_INTENT_REASON,
            }),
          )
          changed = true
          break
        }
      }
      if (changed) continue

      // A receipt is already host-attested and durable. If its pure fact was
      // not appended before a crash, report it now without re-calling the port.
      for (const entry of dispatches) {
        if (entry.status !== 'result' || receiptFactApplied(state, entry.effect, entry.receipt)) continue
        if (triedFacts.has(entry.dispatchId)) continue
        triedFacts.add(entry.dispatchId)
        const fact = factForEffect(entry.effect, entry.receipt)
        if (!fact) {
          report.pendingFacts.push(
            deepFreeze({ dispatchId: entry.dispatchId, code: 'invalid-effect', reason: 'Unknown effect type.' }),
          )
          continue
        }
        const applied = await ledger.apply(
          { kind: 'host' },
          { ...fact, expectedRevision: state.revision },
        )
        if (
          (applied.status === 'applied' || applied.status === 'duplicate') &&
          receiptFactApplied(applied.state, entry.effect, entry.receipt)
        ) {
          report.recovered.push(
            deepFreeze({
              dispatchId: entry.dispatchId,
              effectType: entry.effectType,
              effectKey: entry.effectKey,
              status: applied.status,
              event: applied.event,
            }),
          )
          changed = true
          break
        }
        report.pendingFacts.push(
          deepFreeze({
            dispatchId: entry.dispatchId,
            effectType: entry.effectType,
            effectKey: entry.effectKey,
            ...(applied.status === 'rejected'
              ? { code: applied.code, reason: applied.reason }
              : { code: 'unconfirmed', reason: 'Host-attested receipt fact could not be confirmed.' }),
          }),
        )
      }
      if (changed) continue

      // Derive fresh effects from current durable state and attempt each at
      // most once. A durable intent protects the host port call.
      let acted = false
      for (const effect of planTeammates(state)) {
        const dispatchId = teammatesDispatchId(ledger.headerDigest, effect)
        if (dispatches.some((entry) => entry.dispatchId === dispatchId)) continue
        const intent = await ledger.claimDispatch(effect, state.revision)
        if (!intent) {
          // Another supervisor won the intent race. Reload and never call the port here.
          acted = true
          break
        }
        owned.add(dispatchId)
        let rawReceipt
        let failure
        let failed = false
        try {
          rawReceipt = await invokePort(effect)
        } catch (error) {
          failed = true
          failure = error
        }
        owned.delete(dispatchId)
        if (failed) {
          const reason = errorText(failure)
          const ended = await ledger.finishDispatch(dispatchId, { kind: 'ambiguous', reason })
          if (ended)
            report.ambiguous.push(
              deepFreeze({
                dispatchId,
                effectType: effect.type,
                effectKey: intent.effectKey,
                reason,
              }),
            )
          acted = true
          break
        }
        let receipt
        try {
          receipt = normalizeTeammatesReceipt(effect.type, rawReceipt, ledger.initial.limits)
        } catch {
          receipt = undefined
        }
        if (!receipt) {
          const reason = 'Host port returned an invalid or unconfirmed receipt.'
          const ended = await ledger.finishDispatch(dispatchId, { kind: 'ambiguous', reason })
          if (ended)
            report.ambiguous.push(
              deepFreeze({
                dispatchId,
                effectType: effect.type,
                effectKey: intent.effectKey,
                reason,
              }),
            )
          acted = true
          break
        }
        const ended = await ledger.finishDispatch(dispatchId, { kind: 'result', receipt })
        if (!ended)
          throw localFailure(
            'TEAMMATES_DISPATCH_JOURNAL_INVALID',
            '隊友派送結果無法寫入仍開啟的意圖。',
          )
        report.executed.push(
          deepFreeze({
            dispatchId,
            effectType: effect.type,
            effectKey: intent.effectKey,
            receipt,
          }),
        )
        acted = true
        break
      }
      if (acted) continue
      break
    }

    return deepFreeze({
      revision: lastRevision,
      executed: report.executed,
      recovered: report.recovered,
      ambiguous: report.ambiguous,
      pendingFacts: report.pendingFacts,
    })
  }

  async function settle(actorInput, commandInput, options = {}) {
    const applied = await ledger.apply(actorInput, commandInput)
    if (applied.status === 'rejected')
      return deepFreeze({
        status: 'rejected',
        code: applied.code,
        reason: applied.reason,
        state: applied.state,
        revision: applied.revision,
        effects: applied.effects,
      })
    if (options.pump === false) {
      // Shutdown path: preserve the durable host fact without starting new
      // delivery/turn effects. A later service start re-plans this outbox.
      const after = await readSnapshot()
      return deepFreeze({
        status: applied.status,
        event: applied.event,
        state: after.state,
        revision: after.state.revision,
        effects: planTeammates(after.state),
        execution: {
          revision: after.state.revision,
          executed: [],
          recovered: [],
          ambiguous: [],
          pendingFacts: [],
        },
      })
    }
    const execution = await executeInternal()
    const after = await readSnapshot()
    return deepFreeze({
      status: applied.status,
      event: applied.event,
      state: after.state,
      revision: after.state.revision,
      effects: planTeammates(after.state),
      execution,
    })
  }

  /**
   * Dispatch one member command after serializing local callers. Host facts
   * are deliberately not accepted here; use report(). Exact duplicate commands
   * return their original event without appending or repeating confirmed work.
   */
  function dispatch(actor, command) {
    return locked(async () => {
      if (!isRecord(actor) || actor.kind !== 'member') {
        const { state } = await readSnapshot()
        return rejectedResult(
          state,
          'invalid-actor',
          'dispatch requires a host-authenticated member actor; use report() for host facts.',
        )
      }
      return settle(actor, command)
    })
  }

  /**
   * Report one host-attested lifecycle/turn/receipt fact, then pump fresh effects.
   * `{pump:false}` makes the fact durable without executing any derived effect
   * (used by graceful shutdown so no new delivery or paid root turn starts).
   */
  function report(command, options) {
    return locked(async () => {
      if (!isRecord(command) || !HOST_ONLY_COMMANDS.has(command.type)) {
        const { state } = await readSnapshot()
        return rejectedResult(
          state,
          'invalid-command',
          'report accepts only host-attested lifecycle, turn and receipt facts.',
        )
      }
      return settle({ kind: 'host' }, command, { pump: options?.pump !== false })
    })
  }

  /** Pump durable outbox effects. Safe on restart; unconfirmed old intents become ambiguous once. */
  function execute() {
    return locked(() => executeInternal())
  }

  /** Read-only pure outbox for the current durable state. */
  function plan() {
    return locked(async () => planTeammates((await readSnapshot()).state))
  }

  /** Read-only strict replay result: canonical pure events and rebuilt state. */
  function replay() {
    return locked(async () => {
      const { state, events } = await ledger.read()
      return deepFreeze({ state, events, revision: state.revision })
    })
  }

  /** Read-only combined inspection of domain state, outbox and dispatch records. */
  function inspect() {
    return locked(async () => {
      const { state, events, dispatches } = await readSnapshot()
      const effects = planTeammates(state)
      return deepFreeze({
        sessionId,
        birth,
        rootId: state.rootId,
        config: ledger.eventHeader.config,
        revision: state.revision,
        state,
        events,
        effects,
        dispatches,
        ambiguous: dispatches.filter((entry) => entry.status === 'ambiguous'),
        unresolved: dispatches
          .filter(
            (entry) =>
              entry.status === 'intent' ||
              entry.status === 'ambiguous' ||
              (entry.status === 'result' && !receiptFactApplied(state, entry.effect, entry.receipt)),
          )
          .map((entry) => entry.dispatchId),
      })
    })
  }

  /** Read-only self wait wrapper over pure waitMessages; never consumes or acknowledges mail. */
  function wait(actor) {
    return locked(async () => waitMessages((await ledger.read()).state, actor))
  }

  return Object.freeze({
    sessionId,
    birth,
    rootId: ledger.initial.rootId,
    dispatch,
    report,
    execute,
    plan,
    replay,
    inspect,
    wait,
  })
}
