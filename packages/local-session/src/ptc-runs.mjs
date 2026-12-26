/**
 * F3 independent durable evidence journal for host-brokered PTC runs.
 *
 * One append-only `featureJournal` commit-log per session birth holds canonical
 * `ptc/run` records plus the binding coordinates that produced them. The
 * journal is evidence only: reading never starts QuickJS, authorizes, executes
 * a nested tool or repairs/rolls back workspace side effects. It deliberately
 * stores script digest/size and bounded nested args/outcomes, never raw script
 * source or argv.
 */
import { isDeepStrictEqual } from 'node:util'
import { isHostToolCode } from '@ih-neo/ptc-protocol'
import { featureJournal } from './feature-journal.mjs'
import { boundFeatureJournal } from './bound-journal.mjs'
import { localFailure } from './resource.mjs'
import { PTC_CALL, callIndex, recoverCalls, sameOuter } from './ptc-call-evidence.mjs'

export const PTC_RUN_JOURNAL_KIND = 'ih-neo/ptc-runs'
export const PTC_RUN_JOURNAL_SCHEMA = 1
export const PTC_RUN_JOURNAL_ENTRY_KIND = 'ih-neo/ptc-run'
export const PTC_RUN_JOURNAL_ENTRY_VERSION = 1

const HASH = /^sha256:[0-9a-f]{64}$/
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const TOOL_NAME = /^[a-z][a-z0-9_]{0,63}$/
const ERROR_CODE = /^[a-z][a-z0-9_-]{0,47}$/
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
export const PTC_ERROR_MESSAGE_LIMIT = 4096
const MAX_JSON_DEPTH = 64
const MAX_JSON_NODES = 100000

function invalid(detail) {
  return localFailure('PTC_RUN_JOURNAL_INVALID', `Invalid PTC run evidence: ${detail}`)
}

function conflict(runId) {
  return localFailure(
    'PTC_RUN_JOURNAL_CONFLICT',
    `PTC run ${runId} is already recorded with different evidence.`,
  )
}

const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)
const plainRecord = (value) => {
  if (!isRecord(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}
const own = (value, key) => Object.hasOwn(value, key)

function expectKeys(value, allowed, required, path) {
  if (!plainRecord(value)) throw invalid(`${path} must be a plain object`)
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw invalid(`${path} has unexpected field ${key}`)
  }
  for (const key of required) {
    if (!own(value, key)) throw invalid(`${path}.${key} is required`)
  }
}

function expectBoolean(value, path) {
  if (typeof value !== 'boolean') throw invalid(`${path} must be boolean`)
  return value
}

function expectText(value, path, maxLength = 4096) {
  if (typeof value !== 'string' || value.length === 0 || value.length > maxLength) {
    throw invalid(`${path} must be a non-empty bounded string`)
  }
  if (typeof value.isWellFormed === 'function' && !value.isWellFormed())
    throw invalid(`${path} must be well-formed Unicode`)
  return value
}

function expectIdentifier(value, path) {
  if (typeof value !== 'string' || !IDENTIFIER.test(value)) throw invalid(`${path} must be a canonical identifier`)
  return value
}

function expectDigest(value, path) {
  if (typeof value !== 'string' || !HASH.test(value)) throw invalid(`${path} must be a sha256 digest`)
  return value
}

/** Canonical copy of a JSON value. Rejects non-JSON data, cycles and prototype keys. */
function canonicalJson(value, path, budget, depth = 0) {
  if (depth > MAX_JSON_DEPTH) throw invalid(`${path} is nested too deeply`)
  if (++budget.nodes > MAX_JSON_NODES) throw invalid('record is too large')
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'string') {
    if (value.length > 16 * 1024 * 1024) throw invalid(`${path} string is too large`)
    if (typeof value.isWellFormed === 'function' && !value.isWellFormed())
      throw invalid(`${path} must be well-formed Unicode`)
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw invalid(`${path} must be a finite JSON number`)
    return Object.is(value, -0) ? 0 : value
  }
  if (Array.isArray(value)) {
    const out = []
    for (let index = 0; index < value.length; index += 1) {
      if (!own(value, index)) throw invalid(`${path} must not be sparse`)
      out.push(canonicalJson(value[index], `${path}[${index}]`, budget, depth + 1))
    }
    return out
  }
  if (!plainRecord(value)) throw invalid(`${path} must be a JSON value`)
  const out = {}
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_KEYS.has(key)) throw invalid(`${path} contains a forbidden key`)
    if (typeof key.isWellFormed === 'function' && !key.isWellFormed())
      throw invalid(`${path} contains an invalid key`)
    out[key] = canonicalJson(value[key], `${path}.${key}`, budget, depth + 1)
  }
  return out
}

function canonicalToolError(value, path) {
  expectKeys(value, ['code', 'message'], ['code', 'message'], path)
  if (typeof value.code !== 'string' || !ERROR_CODE.test(value.code))
    throw invalid(`${path}.code must be a canonical error code`)
  return { code: value.code, message: expectText(value.message, `${path}.message`, PTC_ERROR_MESSAGE_LIMIT) }
}

function canonicalOutcome(value, path, callStatus) {
  if (value === null) throw invalid(`${path} is required for a terminal call`)
  expectKeys(
    value,
    ['kind', 'value', 'error', 'reason', 'dispatched'],
    ['kind'],
    path,
  )
  if (value.kind === 'success') {
    if (callStatus !== 'settled') throw invalid(`${path} success requires settled status`)
    expectKeys(value, ['kind', 'value'], ['kind', 'value'], path)
    return {
      kind: 'success',
      value: canonicalJson(value.value, `${path}.value`, { nodes: 0 }),
    }
  }
  if (value.kind === 'error') {
    if (callStatus !== 'settled') throw invalid(`${path} error requires settled status`)
    expectKeys(value, ['kind', 'error'], ['kind', 'error'], path)
    return { kind: 'error', error: canonicalToolError(value.error, `${path}.error`) }
  }
  if (value.kind === 'denied') {
    if (callStatus !== 'settled') throw invalid(`${path} denied requires settled status`)
    expectKeys(value, ['kind'], ['kind'], path)
    return { kind: 'denied' }
  }
  if (value.kind === 'cancelled') {
    if (callStatus !== 'settled') throw invalid(`${path} cancelled requires settled status`)
    expectKeys(value, ['kind', 'reason'], ['kind', 'reason'], path)
    return { kind: 'cancelled', reason: expectText(value.reason, `${path}.reason`, 256) }
  }
  if (value.kind === 'abandoned') {
    if (callStatus !== 'abandoned') throw invalid(`${path} abandoned requires abandoned status`)
    expectKeys(value, ['kind', 'dispatched', 'reason'], ['kind', 'dispatched', 'reason'], path)
    return {
      kind: 'abandoned',
      dispatched: expectBoolean(value.dispatched, `${path}.dispatched`),
      reason: expectText(value.reason, `${path}.reason`, 256),
    }
  }
  throw invalid(`${path}.kind is not a known outcome`)
}

function canonicalCall(value, path, seenCallIds) {
  expectKeys(
    value,
    [
      'callId',
      'tool',
      'args',
      'effect',
      'concurrencySafe',
      'status',
      'dispatched',
      'outcome',
      'ignoredSettlement',
      'handlerInvoked',
      'started',
      'errorCode',
      'notStarted',
      'outcomeUnknown',
    ],
    [
      'callId',
      'tool',
      'args',
      'effect',
      'concurrencySafe',
      'status',
      'dispatched',
      'outcome',
      'ignoredSettlement',
      'handlerInvoked',
      'started',
    ],
    path,
  )
  const callId = expectIdentifier(value.callId, `${path}.callId`)
  if (seenCallIds.has(callId)) throw invalid(`${path}.callId is duplicated`)
  seenCallIds.add(callId)
  if (typeof value.tool !== 'string' || !TOOL_NAME.test(value.tool))
    throw invalid(`${path}.tool must be a canonical tool name`)
  if (!plainRecord(value.args)) throw invalid(`${path}.args must be a JSON object`)
  const args = canonicalJson(value.args, `${path}.args`, { nodes: 0 })
  if (typeof value.effect !== 'string' || !['read', 'write', 'execute', 'unclassified'].includes(value.effect))
    throw invalid(`${path}.effect is invalid`)
  const concurrencySafe = expectBoolean(value.concurrencySafe, `${path}.concurrencySafe`)
  if (typeof value.status !== 'string' || !['settled', 'abandoned'].includes(value.status))
    throw invalid(`${path}.status must be settled or abandoned in a completed host run`)
  const dispatched = expectBoolean(value.dispatched, `${path}.dispatched`)
  const ignoredSettlement = expectBoolean(value.ignoredSettlement, `${path}.ignoredSettlement`)
  const handlerInvoked = expectBoolean(value.handlerInvoked, `${path}.handlerInvoked`)
  const started = value.started === null ? null : expectBoolean(value.started, `${path}.started`)
  if (value.status === 'abandoned' && dispatched !== true)
    throw invalid(`${path}.abandoned calls must have been admitted`)
  const outcome = canonicalOutcome(value.outcome, `${path}.outcome`, value.status)
  // Older rows mirrored handlerInvoked into started, even for a target
  // explicitly marked notStarted. Preserve them exactly for replay and
  // comparison with the committed tool/result. New rows can also distinguish
  // a handler awaiting approval from an unconfirmed legacy invocation.
  if (started === null) {
    if (!handlerInvoked || !dispatched || value.notStarted || outcome.kind === 'success' ||
        outcome.kind === 'denied' || (value.effect !== 'read' && !value.outcomeUnknown))
      throw invalid(`${path} has inconsistent unconfirmed dispatch evidence`)
  } else if (started !== handlerInvoked && !(dispatched && handlerInvoked && value.notStarted))
    throw invalid(`${path} has inconsistent dispatch evidence`)
  if (own(value, 'errorCode') && (!isHostToolCode(value.errorCode) || outcome.kind === 'success') ||
      own(value, 'notStarted') && (value.notStarted !== true || !value.errorCode || value.outcomeUnknown) ||
      own(value, 'outcomeUnknown') && (value.outcomeUnknown !== true || !value.errorCode || outcome.kind === 'denied'))
    throw invalid(`${path} has inconsistent target evidence`)
  return {
    callId,
    tool: value.tool,
    args,
    effect: value.effect,
    concurrencySafe,
    status: value.status,
    dispatched,
    outcome,
    ignoredSettlement,
    handlerInvoked,
    started,
    ...(value.errorCode && { errorCode: value.errorCode }),
    ...(value.notStarted && { notStarted: true }),
    ...(value.outcomeUnknown && { outcomeUnknown: true }),
  }
}

/** Strict canonical validator for the durable outer `ptc/run` record. */
export function canonicalPtcRunRecord(input) {
  const path = '$.result'
  expectKeys(
    input,
    [
      'type',
      'version',
      'runId',
      'scriptDigest',
      'scriptBytes',
      'description',
      'status',
      'value',
      'error',
      'reason',
      'partial',
      'calls',
    ],
    ['type', 'version', 'runId', 'scriptDigest', 'scriptBytes', 'status', 'partial', 'calls'],
    path,
  )
  if (input.type !== 'ptc/run') throw invalid(`${path}.type must be "ptc/run"`)
  if (input.version !== 1) throw invalid(`${path}.version must be 1`)
  const runId = expectIdentifier(input.runId, `${path}.runId`)
  const scriptDigest = expectDigest(input.scriptDigest, `${path}.scriptDigest`)
  if (!Number.isSafeInteger(input.scriptBytes) || input.scriptBytes < 1)
    throw invalid(`${path}.scriptBytes must be a positive safe integer`)
  if (input.description !== undefined)
    expectText(input.description, `${path}.description`)
  if (!['completed', 'failed', 'cancelled'].includes(input.status))
    throw invalid(`${path}.status is invalid`)
  if (!Array.isArray(input.calls)) throw invalid(`${path}.calls must be an array`)
  const seenCallIds = new Set()
  const calls = input.calls.map((call, index) => canonicalCall(call, `${path}.calls[${index}]`, seenCallIds))
  const partial = expectBoolean(input.partial, `${path}.partial`)
  const canonical = {
    type: 'ptc/run',
    version: 1,
    runId,
    scriptDigest,
    scriptBytes: input.scriptBytes,
    ...(input.description !== undefined && { description: input.description }),
    status: input.status,
    partial,
    calls,
  }
  if (input.status === 'completed') {
    if (!own(input, 'value') || own(input, 'error') || own(input, 'reason'))
      throw invalid(`${path} completed records require only value`)
    canonical.value = canonicalJson(input.value, `${path}.value`, { nodes: 0 })
  } else if (input.status === 'failed') {
    if (!own(input, 'error') || own(input, 'value') || own(input, 'reason'))
      throw invalid(`${path} failed records require only error`)
    canonical.error = canonicalToolError(input.error, `${path}.error`)
  } else {
    if (!own(input, 'reason') || own(input, 'value') || own(input, 'error'))
      throw invalid(`${path} cancelled records require only reason`)
    canonical.reason = expectText(input.reason, `${path}.reason`, 256)
  }
  return canonical
}

function canonicalCoordinates(metadata, sessionId) {
  const path = '$.metadata'
  expectKeys(
    metadata,
    ['sessionId', 'inputId', 'start', 'request', 'callId', 'descriptorDigest', 'tools'],
    ['sessionId', 'inputId', 'start', 'request', 'callId', 'descriptorDigest', 'tools'],
    path,
  )
  if (metadata.sessionId !== sessionId) throw invalid(`${path}.sessionId does not match this journal`)
  const inputId = expectText(metadata.inputId, `${path}.inputId`, 256)
  for (const key of ['start', 'request']) {
    if (!Number.isSafeInteger(metadata[key]) || metadata[key] < 0)
      throw invalid(`${path}.${key} must be a non-negative safe integer`)
  }
  const callId = expectIdentifier(metadata.callId, `${path}.callId`)
  const descriptorDigest = expectDigest(metadata.descriptorDigest, `${path}.descriptorDigest`)
  if (!Array.isArray(metadata.tools) || metadata.tools.length === 0 || metadata.tools.length > 256)
    throw invalid(`${path}.tools must be a bounded non-empty tool list`)
  const tools = []
  const seen = new Set()
  for (const [index, name] of metadata.tools.entries()) {
    if (typeof name !== 'string' || !TOOL_NAME.test(name) || seen.has(name))
      throw invalid(`${path}.tools[${index}] must be a unique canonical tool name`)
    seen.add(name)
    tools.push(name)
  }
  return {
    sessionId,
    inputId,
    start: metadata.start,
    request: metadata.request,
    callId,
    descriptorDigest,
    tools,
  }
}

// If the independent journal cannot be read, the original committed exchange
// can still establish nested calls. No partial history or guest values are
// inferred when that exchange is absent.
export function recoverCommittedProgram(log, sessionId, birth, key) {
  return recoverCalls(log, sessionId, birth, key, { calls: new Map(), entries: [] }, canonicalPtcRunRecord)
}

/**
 * Create a separate per-session-birth PTC run evidence journal.
 * `root` is the workspace-scoped state directory (for localWorkspace:
 * `<home>/ptc-runs/<workspaceKey>/<directoryId>`); the journal id is the birth
 * digest. No directory or file is created until an append is confirmed.
 */
export function createPtcRunJournal(storage, root, sessionId, birth, assertWorkspace, options) {
  if (typeof root !== 'string' || root.length === 0) throw invalid('journal root must be a path')
  if (typeof sessionId !== 'string' || sessionId.length === 0 || sessionId.length > 256)
    throw invalid('sessionId must be a bounded non-empty string')
  if (
    typeof birth !== 'string' ||
    birth.length === 0 ||
    birth.length > 256 ||
    birth === '.' ||
    birth === '..' ||
    birth.includes('/') ||
    birth.includes('\\')
  )
    throw invalid('birth must be a safe journal identifier')
  if (assertWorkspace !== undefined && typeof assertWorkspace !== 'function')
    throw invalid('assertWorkspace must be a function when supplied')
  const header = { kind: PTC_RUN_JOURNAL_KIND, schema: PTC_RUN_JOURNAL_SCHEMA, sessionId, birth }
  const journal = options?.stateRoot
    ? boundFeatureJournal(storage, root, birth, header, { stateRoot: options.stateRoot })
    : featureJournal(storage, root, birth, header)

  function buildEntry(recordInput, metadata) {
    const result = canonicalPtcRunRecord(recordInput)
    const coordinates = canonicalCoordinates(metadata, sessionId)
    return {
      version: PTC_RUN_JOURNAL_ENTRY_VERSION,
      kind: PTC_RUN_JOURNAL_ENTRY_KIND,
      binding: {
        ...coordinates,
        birth,
        runId: result.runId,
        scriptDigest: result.scriptDigest,
        scriptBytes: result.scriptBytes,
      },
      result,
    }
  }

  /** Validate one stored row against this journal binding and return its canonical entry. */
  function decodeStored(value) {
    const path = '$.entry'
    expectKeys(value, ['version', 'kind', 'binding', 'result'], ['version', 'kind', 'binding', 'result'], path)
    if (value.version !== PTC_RUN_JOURNAL_ENTRY_VERSION || value.kind !== PTC_RUN_JOURNAL_ENTRY_KIND)
      throw invalid(`${path} has an unknown entry version or kind`)
    const result = canonicalPtcRunRecord(value.result)
    const bindingPath = `${path}.binding`
    expectKeys(
      value.binding,
      [
        'sessionId',
        'birth',
        'inputId',
        'start',
        'request',
        'callId',
        'descriptorDigest',
        'tools',
        'runId',
        'scriptDigest',
        'scriptBytes',
      ],
      [
        'sessionId',
        'birth',
        'inputId',
        'start',
        'request',
        'callId',
        'descriptorDigest',
        'tools',
        'runId',
        'scriptDigest',
        'scriptBytes',
      ],
      bindingPath,
    )
    if (value.binding.sessionId !== sessionId || value.binding.birth !== birth)
      throw invalid(`${bindingPath} belongs to another session or birth`)
    if (
      value.binding.runId !== result.runId ||
      value.binding.scriptDigest !== result.scriptDigest ||
      value.binding.scriptBytes !== result.scriptBytes
    )
      throw invalid(`${bindingPath} disagrees with the recorded result`)
    const coordinates = canonicalCoordinates(
      {
        sessionId: value.binding.sessionId,
        inputId: value.binding.inputId,
        start: value.binding.start,
        request: value.binding.request,
        callId: value.binding.callId,
        descriptorDigest: value.binding.descriptorDigest,
        tools: value.binding.tools,
      },
      sessionId,
    )
    return {
      version: PTC_RUN_JOURNAL_ENTRY_VERSION,
      kind: PTC_RUN_JOURNAL_ENTRY_KIND,
      binding: {
        ...coordinates,
        birth,
        runId: result.runId,
        scriptDigest: result.scriptDigest,
        scriptBytes: result.scriptBytes,
      },
      result,
    }
  }

  function decodeRows(rows, payload) {
    const entries = []
    const calls = callIndex(sessionId, birth)
    const seen = new Set()
    for (const row of rows) {
      let entry
      try {
        const value = payload(row)
        if (value?.kind === PTC_CALL) {
          calls.add(value)
          continue
        }
        entry = decodeStored(value)
      } catch (cause) {
        if (cause?.code === 'PTC_RUN_JOURNAL_INVALID') throw cause
        throw invalid('stored row could not be decoded')
      }
      if (seen.has(entry.binding.runId)) throw invalid('journal contains duplicate runId rows')
      seen.add(entry.binding.runId)
      entries.push(entry)
    }
    return { entries, calls }
  }

  async function list() {
    return (await journal.read(decodeRows)).entries
  }

  // Parallel guest reads can settle together. Serialize their commits without
  // holding a journal lease during policy review or external execution.
  let tail = Promise.resolve()
  const persist = build => {
    const task = tail.then(() => journal.change(build, assertWorkspace))
    tail = task.catch(() => {})
    return task
  }

  async function recordCall(operation, result) {
    // Open and validate the bound store before starting the guest's deadline.
    // A new runtime runId never authorizes replay of an old outer request.
    if (operation.phase === 'prepare') {
      const owner = canonicalCoordinates(operation.metadata, sessionId)
      await persist((rows, payload) => {
        const { entries, calls } = decodeRows(rows, payload)
        if (calls.get(owner) || entries.some(e => sameOuter(e.binding, owner))) throw conflict(owner.callId)
      })
      return
    }
    const row = { ...operation, kind: PTC_CALL, version: 1, birth, ...(result && { result }) }
    await persist((rows, payload) => {
      const snapshot = decodeRows(rows, payload)
      if (!result && snapshot.entries.some(e => e.binding.runId === row.runId || sameOuter(e.binding, row)))
        throw conflict(row.runId)
      snapshot.calls.add(row)
      return row
    })
  }

  async function recover(log, key) {
    await assertWorkspace?.()
    const snapshot = await journal.read(decodeRows)
    await assertWorkspace?.()
    return recoverCalls(log, sessionId, birth, key, snapshot, canonicalPtcRunRecord)
  }

  async function read(runId) {
    if (typeof runId !== 'string' || !IDENTIFIER.test(runId)) throw invalid('runId must be a canonical identifier')
    const entries = await list()
    return entries.find((entry) => entry.binding.runId === runId) ?? null
  }

  async function replay(runId) {
    const entry = await read(runId)
    return entry === null ? null : entry.result
  }

  /**
   * Persist one run. The whole journal is validated first under the exclusive
   * commit-log featureJournal writer lease. The same runId with byte-identical
   * canonical evidence is idempotent (no write); different evidence for the
   * same runId is rejected without overwriting anything.
   */
  async function append(record, metadata) {
    const entry = buildEntry(record, metadata)
    let saved = entry
    await persist(
      (rows, payload) => {
        const { entries, calls } = decodeRows(rows, payload)
        const pending = calls.get(entry.binding)?.first
        if (pending && (pending.runId !== entry.binding.runId || pending.scriptDigest !== entry.binding.scriptDigest ||
            pending.descriptorDigest !== entry.binding.descriptorDigest)) throw conflict(entry.binding.runId)
        const match = entries.find((item) => item.binding.runId === entry.binding.runId)
        if (match) {
          if (!isDeepStrictEqual(match, entry)) throw conflict(entry.binding.runId)
          saved = match
          return undefined
        }
        if (entry.result.calls.some(call => call.started && call.notStarted))
          throw invalid('a new call cannot be both started and notStarted')
        return entry
      },
    )
    return saved
  }

  return Object.freeze({ append, read, list, replay, recordCall, recover, header: Object.freeze({ ...header }), root })
}
