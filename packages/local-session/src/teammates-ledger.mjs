import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import {
  CHILD_TEAMMATE_ROLES,
  createTeammates,
  planTeammates,
  replayTeammates,
  resolveMember,
  teammateCapacity,
  transitionTeammates,
} from '@ih-neo/teammates'
import { featureJournal } from './feature-journal.mjs'
import { boundFeatureJournal } from './bound-journal.mjs'
import { localFailure } from './resource.mjs'
import { notifyTeammateCommit } from './teammates-wait.mjs'

/** Feature-journal kinds for the pure teammates event log and supervisor dispatch receipts. */
export const TEAMMATES_LEDGER_KIND = 'ih-neo/teammates'
export const TEAMMATES_DISPATCH_JOURNAL_KIND = 'ih-neo/teammates-dispatch'

const invalidLedger = () => localFailure('TEAMMATES_LEDGER_INVALID', '無法核對隊友日誌的版本、設定或事件。')
const invalidDispatch = () =>
  localFailure('TEAMMATES_DISPATCH_JOURNAL_INVALID', '無法核對隊友派送日誌。')
const EVENT_KEYS = ['version', 'teamId', 'seq', 'revision', 'actor', 'command']
const EFFECT_KEYS = Object.freeze({
  'launch-member': ['type', 'operationId', 'memberId', 'name', 'role', 'description', 'brief', 'kind'],
  'deliver-message': [
    'type',
    'deliveryKey',
    'messageId',
    'kind',
    'fromMemberId',
    'toMemberId',
    'sessionId',
    'body',
    'resume',
  ],
  'start-turn': ['type', 'wakeId', 'memberId', 'sessionId', 'resume', 'pendingMessageIds'],
  'interrupt-turn': ['type', 'requestId', 'targetMemberId', 'sessionId', 'turnId'],
})

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const isNonEmpty = (value) => typeof value === 'string' && value.length > 0
const isPositiveSafeInteger = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const isText = (value) => typeof value === 'string' && value.isWellFormed() && value.trim().length > 0
const isOpaque = (value) =>
  typeof value === 'string' &&
  value.isWellFormed() &&
  value.length >= 1 &&
  value.length <= 256 &&
  value.trim() === value &&
  !/[\s\p{Cc}\p{Zl}\p{Zp}]/u.test(value)

function plain(value, required, optional = []) {
  if (!isRecord(value) || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null))
    return false
  const keys = Reflect.ownKeys(value)
  if (!keys.every((key) => typeof key === 'string' && (required.includes(key) || optional.includes(key))))
    return false
  for (const key of required) {
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (!field || field.enumerable !== true || !Object.hasOwn(field, 'value') || field.value === undefined)
      return false
  }
  for (const key of optional) {
    if (!Object.hasOwn(value, key)) continue
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (!field || field.enumerable !== true || !Object.hasOwn(field, 'value') || field.value === undefined)
      return false
  }
  return true
}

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

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (isRecord(value))
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    )
  return value
}

const digest = (value) => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex')
const clone = (value) => JSON.parse(JSON.stringify(value))

/**
 * Stable commit-log ids for one root session birth. The header also binds the
 * complete effective pure configuration and root identity, so opening the same
 * session birth with another configuration fails the feature-journal check.
 */
export function teammatesLedgerIds(sessionId, birth) {
  if (!isNonEmpty(sessionId) || !isNonEmpty(birth))
    throw new TypeError('teammatesLedgerIds requires non-empty sessionId and birth.')
  return deepFreeze({
    events: digest([TEAMMATES_LEDGER_KIND, 'events', sessionId, birth]),
    dispatches: digest([TEAMMATES_DISPATCH_JOURNAL_KIND, 'dispatches', sessionId, birth]),
  })
}

/** Return the stable outbox key for one pure TeammateEffect. */
export function teammatesEffectKey(effect) {
  if (!isRecord(effect)) return undefined
  switch (effect.type) {
    case 'launch-member':
      return effect.operationId
    case 'deliver-message':
      return effect.deliveryKey
    case 'start-turn':
      return effect.wakeId
    case 'interrupt-turn':
      return effect.requestId
    default:
      return undefined
  }
}

/** Stable dispatch id derived from the event ledger header, effect kind and outbox key. */
export function teammatesDispatchId(headerDigest, effect) {
  const key = teammatesEffectKey(effect)
  if (!isNonEmpty(headerDigest) || typeof effect?.type !== 'string' || !isNonEmpty(key))
    throw new TypeError('teammatesDispatchId requires a header digest and a valid outbox effect.')
  return 'teammates-dispatch-' + digest(['ih-neo/teammates/v1/dispatch', headerDigest, effect.type, key])
}

function normalizeEffect(value) {
  if (!isRecord(value) || typeof value.type !== 'string' || !Object.hasOwn(EFFECT_KEYS, value.type))
    return undefined
  const type = value.type
  if (!plain(value, EFFECT_KEYS[type], type === 'deliver-message' ? ['newTask'] : [])) return undefined
  if (type === 'launch-member') {
    if (
      !isOpaque(value.operationId) ||
      !isOpaque(value.memberId) ||
      !isNonEmpty(value.name) ||
      typeof value.role !== 'string' ||
      !CHILD_TEAMMATE_ROLES.includes(value.role) ||
      !isText(value.description) ||
      !(value.brief === null || isText(value.brief)) ||
      value.kind !== 'fresh'
    )
      return undefined
    return deepFreeze({
      type,
      operationId: value.operationId,
      memberId: value.memberId,
      name: value.name,
      role: value.role,
      description: value.description,
      brief: value.brief,
      kind: 'fresh',
    })
  }
  if (type === 'deliver-message') {
    if (
      (Object.hasOwn(value, 'newTask') && (value.newTask !== true || value.kind !== 'message')) ||
      !isOpaque(value.deliveryKey) ||
      !isOpaque(value.messageId) ||
      !['message', 'initial', 'completion', 'operator-disposition'].includes(value.kind) ||
      !isOpaque(value.fromMemberId) ||
      !isOpaque(value.toMemberId) ||
      !isOpaque(value.sessionId) ||
      !isText(value.body) ||
      typeof value.resume !== 'boolean'
    )
      return undefined
    return deepFreeze({
      type,
      deliveryKey: value.deliveryKey,
      messageId: value.messageId,
      kind: value.kind,
      fromMemberId: value.fromMemberId,
      toMemberId: value.toMemberId,
      sessionId: value.sessionId,
      body: value.body,
      ...(Object.hasOwn(value, 'newTask') && { newTask: true }),
      resume: value.resume,
    })
  }
  if (type === 'start-turn') {
    if (
      !isOpaque(value.wakeId) ||
      !isOpaque(value.memberId) ||
      !isOpaque(value.sessionId) ||
      typeof value.resume !== 'boolean' ||
      !Array.isArray(value.pendingMessageIds) ||
      !value.pendingMessageIds.every(isOpaque)
    )
      return undefined
    return deepFreeze({
      type,
      wakeId: value.wakeId,
      memberId: value.memberId,
      sessionId: value.sessionId,
      resume: value.resume,
      pendingMessageIds: [...value.pendingMessageIds],
    })
  }
  if (
    !isOpaque(value.requestId) ||
    !isOpaque(value.targetMemberId) ||
    !isOpaque(value.sessionId) ||
    !isOpaque(value.turnId)
  )
    return undefined
  return deepFreeze({
    type,
    requestId: value.requestId,
    targetMemberId: value.targetMemberId,
    sessionId: value.sessionId,
    turnId: value.turnId,
  })
}

/**
 * Normalize a host-attested port receipt before it can be persisted as a
 * dispatch result. Invalid, partial or extra-field receipts never become facts.
 */
export function normalizeTeammatesReceipt(effectType, value, limits = {}) {
  if (!isRecord(value)) return undefined
  if (effectType === 'launch-member') {
    if (!plain(value, ['sessionId']) || !isOpaque(value.sessionId)) return undefined
    return deepFreeze({ sessionId: value.sessionId })
  }
  if (effectType === 'deliver-message') {
    if (!plain(value, ['inputId'], ['turnId', 'separateTurn', 'reportOnly']) || !isOpaque(value.inputId)) return undefined
    if (value.separateTurn !== undefined && (value.separateTurn !== true || value.turnId !== value.inputId)) return undefined
    if (value.reportOnly !== undefined && (value.reportOnly !== true || value.turnId !== undefined)) return undefined
    if (value.turnId !== undefined && !isOpaque(value.turnId)) return undefined
    return deepFreeze({
      inputId: value.inputId,
      ...(value.turnId !== undefined ? { turnId: value.turnId } : {}),
      ...(value.separateTurn === true && { separateTurn: true }),
      ...(value.reportOnly === true && { reportOnly: true }),
    })
  }
  if (effectType === 'start-turn') {
    if (!plain(value, ['turnId']) || !isOpaque(value.turnId)) return undefined
    return deepFreeze({ turnId: value.turnId })
  }
  if (effectType === 'interrupt-turn') {
    if (
      !plain(value, ['outcome'], ['summary']) ||
      (value.outcome !== 'interrupted' && value.outcome !== 'not-interrupted')
    )
      return undefined
    if (value.summary !== undefined) {
      if (value.outcome !== 'interrupted' || !isText(value.summary)) return undefined
      const summary = value.summary.trim()
      const max = Math.min(
        limits.maxSummaryChars ?? Number.MAX_SAFE_INTEGER,
        limits.maxMessageChars ?? Number.MAX_SAFE_INTEGER,
      )
      if (summary.length === 0 || summary.length > max) return undefined
      return deepFreeze({ outcome: value.outcome, summary })
    }
    return deepFreeze({ outcome: value.outcome })
  }
  return undefined
}

function restoreEvents(initial, rows, decode) {
  const events = rows.map(decode)
  let replayed
  try {
    replayed = replayTeammates(initial, events)
  } catch {
    throw invalidLedger()
  }
  let state = initial
  for (let index = 0; index < events.length; index++) {
    const event = events[index]
    if (!isRecord(event)) throw invalidLedger()
    const keys = Reflect.ownKeys(event)
    if (
      keys.length !== EVENT_KEYS.length + Number(Object.hasOwn(event, 'maxActiveSubagents')) ||
      !EVENT_KEYS.every((key) => Object.hasOwn(event, key)) ||
      (Object.getPrototypeOf(event) !== Object.prototype && Object.getPrototypeOf(event) !== null)
    )
      throw invalidLedger()
    const next = transitionTeammates(state, event.actor, event.command, event.maxActiveSubagents)
    if (next.kind !== 'applied' || next.event.seq !== index + 1 || !isDeepStrictEqual(next.event, event))
      throw invalidLedger()
    state = next.state
  }
  if (!isDeepStrictEqual(state, replayed)) throw invalidLedger()
  return deepFreeze({ state, events })
}

// A stable dispatch id may be claimed again after a confirmed withdrawal.
// Keep the precise row identity private so a stale observer cannot finish
// the next claim for the same effect.
const intentRevisions = new WeakMap()
const observedIntent = Symbol('observed teammate dispatch')

function intentView(row, revision) {
  const { kind, ...fields } = row
  const entry = { ...fields, status: 'intent', receipt: null, reason: null }
  intentRevisions.set(entry, revision)
  return entry
}

export function finishObservedIntent(ledger, intent, outcome) {
  if (!intentRevisions.has(intent)) throw invalidDispatch()
  return ledger.finishDispatch(intent.dispatchId, { ...outcome, [observedIntent]: intent })
}

function restoreDispatches(rows, decode, headerDigest, limits) {
  const entries = new Map()
  for (const [index, raw] of rows.entries()) {
    const row = decode(raw)
    if (!isRecord(row) || row.version !== 1 || typeof row.kind !== 'string') throw invalidDispatch()
    if (row.kind === 'intent') {
      if (!plain(row, ['version', 'kind', 'dispatchId', 'effectType', 'effectKey', 'effect', 'eventRevision']))
        throw invalidDispatch()
      const effect = normalizeEffect(row.effect)
      if (
        !effect ||
        !isPositiveSafeInteger(row.eventRevision) ||
        row.effectType !== effect.type ||
        row.effectKey !== teammatesEffectKey(effect) ||
        row.dispatchId !== teammatesDispatchId(headerDigest, effect) ||
        entries.has(row.dispatchId)
      )
        throw invalidDispatch()
      entries.set(row.dispatchId, intentView({ ...row, effect }, index + 1))
      continue
    }
    if (row.kind === 'withdrawn') {
      const entry = entries.get(row.dispatchId)
      if (!plain(row, ['version', 'kind', 'dispatchId', 'intentRevision']) ||
          entry?.status !== 'intent' || intentRevisions.get(entry) !== row.intentRevision) throw invalidDispatch()
      entries.delete(row.dispatchId)
      continue
    }
    if (row.kind === 'result') {
      if (!plain(row, ['version', 'kind', 'dispatchId', 'receipt']) || typeof row.dispatchId !== 'string')
        throw invalidDispatch()
      const current = entries.get(row.dispatchId)
      if (!current || current.status !== 'intent') throw invalidDispatch()
      const receipt = normalizeTeammatesReceipt(current.effectType, row.receipt, limits)
      if (!receipt || !isDeepStrictEqual(receipt, row.receipt)) throw invalidDispatch()
      entries.set(row.dispatchId, { ...current, status: 'result', receipt })
      continue
    }
    if (row.kind === 'ambiguous') {
      if (
        !plain(row, ['version', 'kind', 'dispatchId', 'reason']) ||
        typeof row.dispatchId !== 'string' ||
        !isText(row.reason) ||
        row.reason.length > 1024 ||
        row.reason !== row.reason.trim()
      )
        throw invalidDispatch()
      const current = entries.get(row.dispatchId)
      if (!current || current.status !== 'intent') throw invalidDispatch()
      entries.set(row.dispatchId, { ...current, status: 'ambiguous', reason: row.reason })
      continue
    }
    throw invalidDispatch()
  }
  return deepFreeze([...entries.values()])
}

function duplicateEvent(initial, events, actorInput, commandInput) {
  if (!isRecord(commandInput) || !Number.isSafeInteger(commandInput.expectedRevision)) return undefined
  const expected = commandInput.expectedRevision
  if (expected < 0 || expected >= events.length) return undefined
  const event = events[expected]
  let prefix, next
  try {
    prefix = replayTeammates(initial, events.slice(0, expected))
    next = transitionTeammates(prefix, actorInput, commandInput, event.maxActiveSubagents)
  } catch {
    return undefined
  }
  if (next.kind !== 'applied' || next.event.seq !== expected + 1) return undefined
  return isDeepStrictEqual(next.event, event) ? event : undefined
}

/**
 * Durable local-session teammates ledger. The event featureJournal stores only
 * canonical pure TeammateEvent values, one per row, with no wrapper or legacy
 * agent-team fields. A separate dispatch featureJournal stores supervisor
 * intents, host-attested results and ambiguous outcomes.
 */
export function createTeammatesLedger(storage, root, options) {
  if (!isNonEmpty(root) || typeof root !== 'string') throw new TypeError('teammates ledger requires a root path.')
  if (!isRecord(options)) throw new TypeError('teammates ledger requires options.')
  const { sessionId, birth, config, authorize, stateRoot } = options
  if (!isNonEmpty(sessionId) || !isNonEmpty(birth))
    throw new TypeError('teammates ledger requires a non-empty sessionId and birth.')
  if (!isRecord(config)) throw new TypeError('teammates ledger requires a pure teammates config object.')
  if (config.rootSessionId !== sessionId)
    throw new TypeError('teammates config.rootSessionId must equal the local sessionId.')
  if (authorize !== undefined && typeof authorize !== 'function')
    throw new TypeError('teammates ledger authorize must be a function.')
  if (stateRoot !== undefined && (typeof stateRoot !== 'string' || stateRoot.length === 0))
    throw new TypeError('teammates ledger stateRoot must be a non-empty string when supplied.')
  const initial = createTeammates(config)
  // The live setting is deliberately outside both immutable journal headers.
  // New admissions retain any non-default limit on the exact event it governed.
  const configured = options.maxActiveSubagents
  if (typeof configured !== 'function') teammateCapacity(initial, configured)
  async function capacity(state) {
    if (typeof configured !== 'function') return teammateCapacity(state, configured)
    try {
      const limit = await configured()
      if (limit !== undefined) return teammateCapacity(state, limit)
    } catch { /* An unverified preference cannot grant new work. */ }
    throw localFailure('TEAMMATE_CAPACITY_UNAVAILABLE', 'Cannot verify the active subagent limit. Check the team settings.')
  }
  const effectiveConfig = deepFreeze({
    teamId: initial.teamId,
    rootId: initial.rootId,
    rootSessionId: initial.members[0].sessionId,
    rootAuthorizedCapabilities: [...initial.policy.rootAuthorizedCapabilities],
    availableCapabilities: [...initial.policy.availableCapabilities],
    limits: { ...initial.limits },
  })
  const eventHeader = deepFreeze({
    kind: TEAMMATES_LEDGER_KIND,
    schema: 1,
    sessionId,
    birth,
    rootId: initial.rootId,
    config: effectiveConfig,
  })
  const dispatchHeader = deepFreeze({
    kind: TEAMMATES_DISPATCH_JOURNAL_KIND,
    schema: 1,
    sessionId,
    birth,
    rootId: initial.rootId,
    config: effectiveConfig,
    eventLedger: digest(eventHeader),
  })
  const ids = teammatesLedgerIds(sessionId, birth)
  const headerDigest = digest(eventHeader)
  const journalFor = (id, header) =>
    stateRoot !== undefined
      ? boundFeatureJournal(storage, root, id, header, { stateRoot })
      : featureJournal(storage, root, id, header)
  const eventLog = journalFor(ids.events, eventHeader)
  const dispatchLog = journalFor(ids.dispatches, dispatchHeader)

  async function read() {
    return eventLog.read((rows, decode) => restoreEvents(initial, rows, decode))
  }

  /**
   * Serialized read-decide-append. Exact duplicate commands return their
   * original event without appending; rejections produce no durable write.
   */
  async function apply(actorInput, commandInput) {
    let outcome
    await eventLog.change(async (rows, decode) => {
      const { state, events: appliedEvents } = restoreEvents(initial, rows, decode)
      const duplicate = duplicateEvent(initial, appliedEvents, actorInput, commandInput)
      if (duplicate) {
        outcome = deepFreeze({
          status: 'duplicate',
          event: duplicate,
          state,
          effects: planTeammates(state),
          revision: state.revision,
        })
        return undefined
      }
      // Sample while holding the writer. A turn with a committed wake
      // already owns a slot and must settle even if settings are unavailable.
      const target = commandInput?.type === 'send'
        ? resolveMember(state, commandInput.target)
        : commandInput?.type === 'turn-started' && state.members.find(m => m.id === commandInput.memberId)
      const needsLimit = commandInput?.type === 'spawn' || (target && target.id !== state.rootId &&
        (target.status === 'idle' || target.status === 'offline') && !target.recovery && !target.wakeId)
      const limit = needsLimit && configured !== undefined ? (await capacity(state)).limit : undefined
      const next = transitionTeammates(state, actorInput, commandInput, limit)
      if (next.kind === 'rejected') {
        outcome = deepFreeze({
          status: 'rejected',
          code: next.code,
          reason: next.reason,
          ...(next.capacity && { capacity: next.capacity }),
          state,
          effects: planTeammates(state),
          revision: state.revision,
        })
        return undefined
      }
      outcome = deepFreeze({
        status: 'applied',
        event: next.event,
        state: next.state,
        effects: next.effects,
        revision: next.state.revision,
      })
      return next.event
    }, authorize)
    if (outcome.status === 'applied') notifyTeammateCommit(root, ids.events)
    return outcome
  }

  async function readDispatches() {
    return dispatchLog.read((rows, decode) =>
      restoreDispatches(rows, decode, headerDigest, initial.limits),
    )
  }

  const localClaims = new WeakSet()
  /** Atomically claim an effect without a retained dispatch. */
  async function claimDispatch(effect, eventRevision) {
    const normalized = normalizeEffect(effect)
    if (!normalized) throw localFailure('TEAMMATES_DISPATCH_JOURNAL_INVALID', '無法記錄無效的隊友派送效果。')
    if (!isPositiveSafeInteger(eventRevision))
      throw new TypeError('claimDispatch requires a positive eventRevision.')
    const dispatchId = teammatesDispatchId(headerDigest, normalized)
    const effectKey = teammatesEffectKey(normalized)
    let created = null
    await dispatchLog.change((rows, decode) => {
      const entries = restoreDispatches(rows, decode, headerDigest, initial.limits)
      if (entries.some((entry) => entry.dispatchId === dispatchId)) return undefined
      const intent = {
        version: 1,
        kind: 'intent',
        dispatchId,
        effectType: normalized.type,
        effectKey,
        effect: normalized,
        eventRevision,
      }
      created = intentView(intent, rows.length + 1)
      return intent
    }, authorize)
    if (!created) return null
    localClaims.add(created)
    return deepFreeze(created)
  }

  /** Append a host-attested result or an ambiguous outcome to an open intent. */
  async function finishDispatch(dispatchId, outcome) {
    if (typeof dispatchId !== 'string' || !isRecord(outcome)) throw new TypeError('Invalid dispatch completion.')
    let saved = null
    await dispatchLog.change((rows, decode) => {
      const entries = restoreDispatches(rows, decode, headerDigest, initial.limits)
      const current = entries.find((entry) => entry.dispatchId === dispatchId)
      if (!current || current.status !== 'intent') return undefined
      const claim = outcome[observedIntent]
      const intentRevision = intentRevisions.get(current)
      if (claim && intentRevisions.get(claim) !== intentRevision) return undefined
      let row
      if (outcome.kind === 'withdrawn' && localClaims.has(claim)) {
        row = { version: 1, kind: 'withdrawn', dispatchId, intentRevision }
      } else if (outcome.kind === 'result') {
        const receipt = normalizeTeammatesReceipt(current.effectType, outcome.receipt, initial.limits)
        if (!receipt) throw invalidDispatch()
        row = { version: 1, kind: 'result', dispatchId, receipt }
      } else if (outcome.kind === 'ambiguous') {
        const reason = typeof outcome.reason === 'string' ? outcome.reason.trim() : ''
        if (!isText(reason) || reason.length > 1024)
          throw TypeError('Ambiguous dispatch requires a non-blank reason within 1024 characters.')
        row = { version: 1, kind: 'ambiguous', dispatchId, reason }
      } else throw new TypeError('Invalid dispatch completion outcome.')
      saved = row
      return row
    }, authorize)
    return saved ? deepFreeze(saved) : null
  }

  return Object.freeze({
    ids,
    eventHeader,
    dispatchHeader,
    headerDigest,
    initial,
    read,
    apply,
    capacity,
    readDispatches,
    claimDispatch,
    finishDispatch,
  })
}
