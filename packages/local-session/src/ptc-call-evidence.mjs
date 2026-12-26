import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { openTextEventHistory, trackTextRecords } from '@ih-neo/commit-log-journal'
import { isUnconfirmedToolCode } from '@ih-neo/core'
import { isHostToolCode } from '@ih-neo/ptc-protocol'
import { localFailure } from './resource.mjs'
import { programFailure, runningJobId } from './ptc-receipts.mjs'
import { commandSucceeded, recoveryArgsDigest as ptcDigest, recoveryFileKey, recoveryOperationKey, toolNotStarted } from './tool-recovery.mjs'

// Call evidence follows the same session birth as the complete run. An
// intention is written before core policy, so it never proves execution.
export const PTC_CALL = 'ih-neo/ptc-call'
export const scriptDigest = value => 'sha256:' + createHash('sha256').update(value, 'utf8').digest('hex')
const hash = /^sha256:[a-f0-9]{64}$/
const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/
const isText = (x, pattern) => typeof x === 'string' && pattern.test(x)
export { ptcDigest }
const validContent = text => typeof text === 'string' && text.isWellFormed() && Buffer.byteLength(text) <= 4 * 1024 * 1024
const invalid = () => localFailure('PTC_RUN_JOURNAL_INVALID', 'Cannot verify the recorded PTC call.')
const conflict = () => localFailure('PTC_RUN_JOURNAL_CONFLICT', 'The PTC call already has a different or unresolved receipt.')
export const sameOuter = (a, b) => a.inputId === b.inputId && a.start === b.start &&
  a.request === b.request && a.callId === b.callId
const command = tool => tool === 'run_command' || tool === 'run_local_command'
const unconfirmed = (errorCode, jobId) => ({ status: 'unknown', outcome: 'unknown', change: 'unknown',
  ...(isHostToolCode(errorCode) && { errorCode }), ...(jobId && { jobId }) })

// Locate just one outer call, even if another program in the batch was invalid.
// The reader rechecks journal membership and scope on every page.
export const PTC_CALL_REF = 'ptc-call.'
function callRef(sessionId, birth, anchor, key, slot, runId, item) {
  const index = Buffer.alloc(12)
  index.writeBigUInt64BE(BigInt(key.request))
  index.writeUInt32BE(slot, 8)
  const tag = createHash('sha256').update(JSON.stringify([
    'ih-neo/ptc-call-ref/v1', sessionId, birth, anchor, key.callId, runId,
    item.callId, item.tool, item.effect, item.argsDigest, item.status, item.outcome, item.change, item.exitCode,
  ])).digest()
  return PTC_CALL_REF + Buffer.concat([index, tag]).toString('base64url')
}

export async function readCallPage(log, journal, args, ctx, limits) {
  const { ref, offset = 0, limit = 2048 } = args
  const token = ref.slice(PTC_CALL_REF.length)
  if (!/^[A-Za-z0-9_-]{59}$/.test(token)) return
  const bytes = Buffer.from(token, 'base64url')
  const request = Number(bytes.readBigUInt64BE())
  if (bytes.toString('base64url') !== token || !Number.isSafeInteger(request) || request < 1 || request >= ctx.request) return
  const source = trackTextRecords(log)(request)?.record.fact
  if (source?.type !== 'tool/request' || (args.inputId !== undefined && args.inputId !== source.inputId)) return
  const invalid = { errorCode: 'INVALID_RECORDED_OUTPUT_QUERY', content: 'Use kind=read and a valid UTF-16 page for this receipt.' }
  if (args.kind !== 'read' || !Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 2 ||
      (args.line !== undefined && (args.line !== 1 || args.offset !== undefined)) ||
      Object.keys(args).some(k => !['kind', 'ref', 'tool', 'inputId', 'line', 'offset', 'limit'].includes(k))) return invalid
  const outer = source.calls[bytes.readUInt32BE(8)]
  if (outer?.name !== 'run_code') return
  ctx.signal.throwIfAborted()
  const batch = await journal.recover(log, {
    inputId: source.inputId, start: source.start, request, callId: outer.id,
  })
  const item = batch.calls.find(c => c.ref === ref)
  if (!item || (args.tool !== undefined && args.tool !== item.tool)) return
  // Uninspected guest values, raw arguments and host diagnostics stay local.
  // Only this explicit projection is available through the model reader.
  const { tool, callId, effect, status, outcome, change, exitCode } = item
  const text = JSON.stringify({ tool, callId, effect, status, outcome, change, exitCode })
  if (offset > text.length) return invalid
  const size = Math.min(limit, 4096, (ctx.nestedCall && limits?.maxStructuredStringLength) || 4096)
  const end = Math.min(text.length, offset + size)
  return { content: JSON.stringify({
    kind: 'read', source: 'ptc-call', ref, tool, offset, offsetUnit: 'utf16', totalUnits: text.length,
    nextOffset: end < text.length ? end : null, text: text.slice(offset, end),
  }), inline: true }
}

// Keep read results for retrieval. Keep only outcome fields for actions:
// a failed process can still change files, and its diagnostics may be private.
export function callReceipt(request, output) {
  if (!output || output.outcomeUnknown || isUnconfirmedToolCode(output.errorCode) ||
      typeof output.content !== 'string') return unconfirmed(output?.errorCode)
  const { errorCode, content } = output
  if (errorCode === 'TOOL_CANCELLED') return unconfirmed(errorCode)
  const read = request.effect === 'read'
  let result
  if (!read) {
    try { result = JSON.parse(content) } catch { /* Free text cannot attest a file change. */ }
  }
  if (errorCode !== 'TOOL_WAIT_INTERRUPTED' && toolNotStarted(request.tool, errorCode, result))
    return { status: 'not-started', outcome: 'denied', change: 'none', ...(errorCode && { errorCode }) }
  const jobId = !errorCode && runningJobId(request.tool, result)
  if (jobId) return unconfirmed(undefined, jobId)
  const exitCode = Number.isSafeInteger(result?.exitCode) ? result.exitCode : undefined
  const failed = !!errorCode || (command(request.tool) ? !commandSucceeded(result) : exitCode !== undefined && exitCode !== 0)
  const fileVersion = !failed && request.effect === 'write' &&
    ['create_workspace_file', 'edit_workspace_file'].includes(request.tool) &&
    result?.path === request.args?.path && Number.isSafeInteger(result?.totalBytes) && result.totalBytes >= 0 &&
    isText(result.version, /^[a-f0-9]{64}$/) ? result.version : undefined
  return {
    status: 'settled', outcome: failed ? 'failed' : 'success',
    change: read ? 'none' : fileVersion ? 'confirmed' : 'unknown',
    ...(isText(errorCode, /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/) && { errorCode }),
    ...(exitCode !== undefined && { exitCode }),
    ...(fileVersion && { fileVersion }),
    ...(!failed && read && validContent(content) && { content }),
  }
}

const fields = ['kind', 'version', 'sessionId', 'birth', 'inputId', 'start', 'request', 'callId',
  'scriptDigest', 'descriptorDigest', 'runId', 'innerCallId', 'tool', 'effect', 'argsDigest', 'fileKey', 'operationKey',
  'sessionLocalWrite']
const resultFields = ['status', 'outcome', 'change', 'errorCode', 'exitCode', 'fileVersion', 'content', 'jobId']

function validate(row, sessionId, birth) {
  if (Object.keys(row).some(k => !fields.includes(k) && k !== 'result') ||
      row.kind !== PTC_CALL || row.version !== 1 || row.sessionId !== sessionId || row.birth !== birth ||
      !isText(row.inputId, /^[\s\S]{1,256}$/) || !isText(row.callId, /^[\s\S]{1,160}$/) ||
      !Number.isSafeInteger(row.start) || row.start < 1 || !Number.isSafeInteger(row.request) || row.request <= row.start ||
      !isText(row.runId, identifier) || !isText(row.innerCallId, identifier) ||
      !isText(row.tool, /^[a-z][a-z0-9_]{0,63}$/) ||
      (Object.hasOwn(row, 'sessionLocalWrite') && (row.sessionLocalWrite !== true || row.effect !== 'write' ||
        !['todo_write', 'update_todos'].includes(row.tool))) ||
      (row.fileKey !== undefined && !isText(row.fileKey, /^[a-f0-9]{64}$/)) ||
      (row.operationKey !== undefined && !isText(row.operationKey, hash)) ||
      !['read', 'write', 'execute', 'unclassified'].includes(row.effect) ||
      ![row.scriptDigest, row.descriptorDigest, row.argsDigest].every(v => isText(v, hash))) throw invalid()
  if (!Object.hasOwn(row, 'result')) return
  const r = row.result
  if (!r || Object.keys(r).some(k => !resultFields.includes(k)) ||
      !['not-started', 'settled', 'unknown'].includes(r.status) ||
      !['denied', 'failed', 'success', 'unknown'].includes(r.outcome) ||
      !['none', 'confirmed', 'unknown'].includes(r.change) ||
      (r.jobId !== undefined && (row.tool !== 'run_local_command' || r.status !== 'unknown' ||
        !isText(r.jobId, /^[a-f0-9]{32}$/))) ||
      (r.status === 'unknown' && !isDeepStrictEqual(r, unconfirmed(r.errorCode, r.jobId))) ||
      (r.status === 'not-started' && (r.change !== 'none' || r.outcome !== 'denied' || r.exitCode !== undefined)) ||
      (r.status === 'settled' && !['failed', 'success'].includes(r.outcome)) ||
      (r.status === 'settled' && (r.change === 'none') !== (row.effect === 'read')) ||
      (r.errorCode !== undefined && (!isText(r.errorCode, /^[A-Za-z][A-Za-z0-9_.:-]{0,127}$/) || r.outcome === 'success')) ||
      (r.exitCode !== undefined && (!Number.isSafeInteger(r.exitCode) || (r.exitCode !== 0 && r.outcome === 'success'))) ||
      (r.content !== undefined && (row.effect !== 'read' || r.outcome !== 'success' || !validContent(r.content))) ||
      (r.fileVersion !== undefined && (r.change !== 'confirmed' || !isText(r.fileVersion, /^[a-f0-9]{64}$/))) ||
      (r.change === 'confirmed' && (!r.fileVersion || row.effect !== 'write' || r.outcome !== 'success' ||
        !['create_workspace_file', 'edit_workspace_file'].includes(row.tool)))) throw invalid()
}

export function callIndex(sessionId, birth) {
  const runs = new Map()
  const coordinates = new Map()
  function add(row) {
    validate(row, sessionId, birth)
    const key = JSON.stringify([row.inputId, row.start, row.request, row.callId])
    let group = runs.get(row.runId)
    if (!group) {
      if (coordinates.has(key)) throw conflict()
      group = { first: row, calls: new Map() }
      runs.set(row.runId, group)
      coordinates.set(key, group)
    }
    const { first, calls } = group
    if (!sameOuter(first, row) || first.scriptDigest !== row.scriptDigest ||
        first.descriptorDigest !== row.descriptorDigest) throw conflict()
    const prior = calls.get(row.innerCallId)
    if (row.effect === 'read' || !row.result) {
      if (prior) throw conflict()
    } else if (!prior || prior.result || !fields.every(k => prior[k] === row[k])) throw conflict()
    calls.set(row.innerCallId, row)
  }
  return { add, get: key => coordinates.get(JSON.stringify([key.inputId, key.start, key.request, key.callId])) }
}

// Native request coordinates and script identity must agree before returning
// even a single saved result. Never run the program or infer a missing effect.
export function recoverCalls(log, sessionId, birth, key, snapshot, canonicalRun) {
  if (!log?.open || log.sessionId !== sessionId || log.records()[0]?.digest !== birth ||
      !key || !Number.isSafeInteger(key.request) || key.request <= key.start) throw invalid()
  const history = openTextEventHistory(log)
  const source = history.entryAt(key.request)
  const request = source?.record.fact
  if (request?.type !== 'tool/request' || request.inputId !== key.inputId || request.start !== key.start) throw invalid()
  const slot = request.calls.findIndex(c => c.name === 'run_code' && c.id === key.callId)
  const outer = request.calls[slot]
  if (!outer) throw invalid()
  let code
  try { code = JSON.parse(outer.argumentsJson)?.code } catch { throw invalid() }
  if (typeof code !== 'string') throw invalid()
  const script = scriptDigest(code)
  const group = snapshot.calls.get(key)
  const entries = snapshot.entries.filter(e => sameOuter(e.binding, key))
  if (entries.length > 1) throw conflict()
  const saved = entries[0]
  let committed, outerResult
  for (let revision = key.request + 1; revision <= history.headRevision; revision++) {
    const fact = history.entryAt(revision).record.fact
    if (fact.type === 'tool/request' || fact.type === 'turn/start') break
    if (fact.type !== 'tool/result' || !sameOuter(fact, key)) continue
    outerResult = fact
    let record
    try { record = JSON.parse(fact.content) } catch { break }
    if (record?.type !== 'ptc/run' || !record.runId) break
    const { registry, pagedWeb, webReader, omittedImages, recording, ...run } = record
    committed = canonicalRun(run)
    break
  }
  const whole = committed ?? saved?.result
  const runId = whole?.runId ?? group?.first.runId ?? null
  if ((whole && (whole.scriptDigest !== script || whole.scriptBytes !== Buffer.byteLength(code))) ||
      (saved && committed && !isDeepStrictEqual(saved.result, committed)) ||
      (group && (group.first.scriptDigest !== script || group.first.runId !== runId ||
        (saved && group.first.descriptorDigest !== saved.binding.descriptorDigest)))) throw conflict()
  const calls = []
  for (const call of whole?.calls ?? group?.calls.values() ?? []) {
    const callId = whole ? call.callId : call.innerCallId
    const savedCall = group?.calls.get(callId)
    if (whole && savedCall && (savedCall.tool !== call.tool || savedCall.effect !== call.effect ||
        savedCall.argsDigest !== ptcDigest(call.args))) throw conflict()
    // Only the complete run has verified arguments. Never infer a path from
    // the script or diagnostics when an older partial receipt lacks a key.
    const fileKey = whole ? recoveryFileKey(call.tool, call.args) : savedCall?.fileKey
    const operationKey = whole ? recoveryOperationKey(call.tool, call.args) : savedCall?.operationKey
    if (savedCall?.fileKey !== undefined && savedCall.fileKey !== fileKey) throw conflict()
    if (savedCall?.operationKey !== undefined && savedCall.operationKey !== operationKey) throw conflict()
    let result = savedCall?.result
    // Old side journals could mark a signal exit or background launch as a
    // success. Recheck the broker's own result when present. A partial record
    // without a zero exit cannot establish that the process finished.
    const recheck = command(call.tool) && result?.outcome === 'success'
    if (recheck && result.exitCode !== 0) result = unconfirmed()
    if ((!savedCall || recheck) && whole) {
      const outcome = call.outcome
      if (outcome.kind === 'success' && call.status === 'settled' && call.dispatched &&
          call.started && !call.ignoredSettlement) {
        const content = typeof outcome.value === 'string' ? outcome.value : JSON.stringify(outcome.value)
        result = callReceipt(call, { content })
      } else if (outcome.kind !== 'success') {
        const failure = programFailure(call, outerResult)
        if (failure.notStarted)
          result = { status: 'not-started', outcome: 'denied', change: 'none', errorCode: failure.errorCode }
        else if (failure.outcomeUnknown) result = unconfirmed(failure.errorCode)
        else if (outcome.kind === 'error') result = { status: 'settled', outcome: 'failed',
          change: call.effect === 'read' ? 'none' : 'unknown', ...(call.errorCode && { errorCode: call.errorCode }) }
      }
    }
    const item = { callId, tool: call.tool, effect: call.effect, argsDigest: savedCall?.argsDigest ?? ptcDigest(call.args),
      // Only the issuing host can attest this scope. A later mount of the
      // same name, the guest's output, and old unmarked rows have no say.
      ...(savedCall?.sessionLocalWrite === true && { sessionLocalWrite: true }),
      ...(fileKey !== undefined && { fileKey }),
      ...(operationKey && { operationKey }),
      ...(result ?? unconfirmed()) }
    if (!outerResult && item.status === 'settled' && item.outcome === 'success' &&
        (!whole || (call.status === 'settled' && call.dispatched && call.handlerInvoked &&
          !call.ignoredSettlement && call.outcome.kind === 'success')))
      item.ref = callRef(sessionId, birth, source.anchor, key, slot, runId, item)
    calls.push(item)
  }
  if (whole && group && [...group.calls.keys()].some(id => !calls.some(call => call.callId === id))) throw conflict()
  return { status: committed ? 'committed' : saved ? 'recorded' : group ? 'partial' : 'unknown', runId, calls }
}
