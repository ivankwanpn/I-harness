import { createHash } from 'node:crypto'
import { readToolContext, renderToolContent } from '@ih-neo/contracts'
import { isForkTargetId, readForkOperation } from '@ih-neo/session-fork'
import { localFailure } from './resource.mjs'

const invalid = () => localFailure('FORK_SNAPSHOT_INVALID', '無法核對分支的原始工具結果。')
export const forkDigest = (v) => typeof v === 'string' && v.length === 64 && /^[a-f0-9]{64}$/.test(v)
const textDigest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex')
const anchorIs = (v, revision) =>
  typeof v === 'string' && v.startsWith(revision + '.') && forkDigest(v.slice(String(revision).length + 1))
const object = (v) => !!v && typeof v === 'object' && !Array.isArray(v)

/** The completed projection retains the original order of calls within each batch. */
function* toolPairs(turn, signal) {
  let pending,
    lastToolRevision = turn.start
  for (const [index, message] of turn.messages.entries()) {
    signal?.throwIfAborted()
    const revision = turn.revisions[index]
    if (message.role === 'assistant' && message.toolCalls) {
      if (pending || revision <= lastToolRevision || revision >= turn.end) throw invalid()
      pending = { request: revision, calls: message.toolCalls, next: 0 }
      lastToolRevision = revision
    } else if (message.role === 'tool') {
      const call = pending?.calls[pending.next]
      if (!call || call.id !== message.callId || revision <= lastToolRevision || revision >= turn.end)
        throw invalid()
      yield { request: pending.request, resultRevision: revision, message, call, callIndex: pending.next }
      lastToolRevision = revision
      if (++pending.next === pending.calls.length) pending = undefined
    } else if (pending) throw invalid()
  }
  if (pending) throw invalid()
}

function parts(rendered) {
  const wrapper = readToolContext(rendered)
  if (!wrapper || !Object.hasOwn(wrapper, 'modelContext') || !object(wrapper.modelContext)) return
  const { modelContext, ...body } = wrapper
  return {
    context: JSON.stringify(modelContext),
    wrapped: Object.keys(body).length === 1 && typeof body.result === 'string' ? body.result : undefined,
    merged: () => JSON.stringify(body),
  }
}

function savedContent(raw, rendered, context) {
  if (renderToolContent(raw, context) !== rendered) throw invalid()
  if (raw === rendered) return { encoding: 'message' }
  const projected = parts(rendered)
  if (!projected) throw invalid()
  const encoding =
    raw === projected.wrapped ? 'wrapped-result' : raw === projected.merged() ? 'merged-object' : 'literal'
  return { encoding, contentJsonSha256: textDigest(raw), ...(encoding === 'literal' && { raw }) }
}

function original(record, rendered) {
  const { encoding, contentJsonSha256, raw } = record
  if (encoding === 'message') {
    if (Object.keys(record).length !== 3) throw invalid()
    return { content: rendered }
  }
  const projected = parts(rendered)
  if (!projected || !forkDigest(contentJsonSha256)) throw invalid()
  const literal = encoding === 'literal'
  const value = literal
    ? raw
    : encoding === 'wrapped-result'
      ? projected.wrapped
      : encoding === 'merged-object'
        ? projected.merged()
        : undefined
  if (
    typeof value !== 'string' ||
    value === rendered ||
    Object.keys(record).length !== (literal ? 5 : 4) ||
    (!literal && Object.hasOwn(record, 'raw')) ||
    (literal && (value === projected.wrapped || value === projected.merged())) ||
    textDigest(value) !== contentJsonSha256 ||
    renderToolContent(value, projected.context) !== rendered
  )
    throw invalid()
  return { content: value, modelContext: projected.context }
}

function nativeAnchor(record, revision) {
  if (record?.seq !== revision + 1 || !forkDigest(record.digest)) throw invalid()
  return revision + '.' + record.digest
}

/** Capture only raw facts already proven by replay of the selected native prefix. */
export function captureForkTurnOutputs(turn, raw, facts, sourceBirth) {
  const records = []
  for (const { request, resultRevision, call, message, callIndex } of toolPairs(turn)) {
    const requested = facts[request - 1],
      result = facts[resultRevision - 1]
    const fact = result?.fact
    const sourceCall = requested?.fact.type === 'tool/request' ? requested.fact.calls[callIndex] : undefined
    if (
      requested?.revision !== request ||
      requested.fact.type !== 'tool/request' ||
      requested.fact.inputId !== turn.inputId ||
      requested.fact.start !== turn.start ||
      sourceCall?.id !== call.id ||
      sourceCall.name !== call.name ||
      sourceCall.argumentsJson !== call.argumentsJson ||
      result?.revision !== resultRevision ||
      fact?.type !== 'tool/result' ||
      fact.inputId !== turn.inputId ||
      fact.start !== turn.start ||
      fact.request !== request ||
      fact.callId !== call.id ||
      fact.errorCode !== message.errorCode
    )
      throw invalid()
    records.push({
      requestAnchor: nativeAnchor(raw[request], request),
      resultAnchor: nativeAnchor(raw[resultRevision], resultRevision),
      ...savedContent(fact.content, message.content, fact.modelContext),
    })
  }
  if (records.length) return { sourceBirth, records }
}

function readManifest(header, manifest, length) {
  if (
    !object(manifest) ||
    Object.keys(manifest).length !== 2 ||
    manifest.version !== 1 ||
    !Number.isSafeInteger(manifest.inheritedTurns) ||
    manifest.inheritedTurns < 0 ||
    manifest.inheritedTurns > length ||
    header.fork?.version !== 1 ||
    !forkDigest(header.fork.sourceBirth) ||
    !forkDigest(header.fork.ownerVerifier)
  )
    throw invalid()
  let operation
  try {
    operation = readForkOperation(header.fork.operation)
  } catch {
    throw invalid()
  }
  if (
    (header.sessionId !== undefined && header.sessionId !== operation.targetSessionId) ||
    (manifest.inheritedTurns > 0 && !isForkTargetId(operation.sourceSessionId))
  )
    throw invalid()
  const revision = Number(operation.sourceAnchor.split('.')[0])
  if (
    revision === 0 &&
    (operation.boundary !== 'through' || operation.sourceAnchor !== '0.' + header.fork.sourceBirth)
  )
    throw invalid()
  return {
    operation,
    inheritedTurns: manifest.inheritedTurns,
    cut: operation.boundary === 'before' ? revision - 1 : revision,
  }
}

/** Validate everything before returning rows so a corrupt manifest cannot produce a partial original index. */
export function collectForkOutputs(header, turns, archivedTurns, outputEvidence, signal) {
  const manifest =
    outputEvidence === undefined ? undefined : readManifest(header, outputEvidence, turns.length)
  const outputs = [],
    records = [],
    seen = new Set()
  let lastOwnEnd = 0
  for (const [index, turn] of turns.entries()) {
    signal?.throwIfAborted()
    const evidence = archivedTurns[index].outputs
    const own = manifest && index >= manifest.inheritedTurns
    if (own) {
      if (
        turn.sourceSessionId !== manifest.operation.sourceSessionId ||
        turn.end > manifest.cut ||
        turn.end <= lastOwnEnd
      )
        throw invalid()
      lastOwnEnd = turn.end
    }
    if (
      evidence !== undefined &&
      (!manifest ||
        !object(evidence) ||
        Object.keys(evidence).length !== 2 ||
        !forkDigest(evidence.sourceBirth) ||
        !Array.isArray(evidence.records) ||
        !evidence.records.length ||
        (own && evidence.sourceBirth !== header.fork.sourceBirth))
    )
      throw invalid()
    let count = 0,
      previousRequest,
      previousAnchor
    for (const { request, resultRevision, call, message } of toolPairs(turn, signal)) {
      const receipt = evidence?.records[count++]
      if (
        (own || evidence) &&
        (!object(receipt) ||
          !anchorIs(receipt.requestAnchor, request) ||
          !anchorIs(receipt.resultAnchor, resultRevision))
      )
        throw invalid()
      if (receipt) {
        if (previousRequest === request && previousAnchor !== receipt.requestAnchor) throw invalid()
        previousRequest = request
        previousAnchor = receipt.requestAnchor
        const key = JSON.stringify([turn.sourceSessionId, evidence.sourceBirth, resultRevision])
        if (seen.has(key)) throw invalid()
        seen.add(key)
      }
      const { content, modelContext } = receipt
        ? original(receipt, message.content)
        : { content: message.content }
      const row = {
        provenance: receipt ? 'inherited-original' : 'inherited-view',
        sourceSessionId: turn.sourceSessionId,
        ...(receipt && {
          sourceBirth: evidence.sourceBirth,
          requestAnchor: receipt.requestAnchor,
          resultAnchor: receipt.resultAnchor,
        }),
        ...(!receipt && { viewId: String(index) }),
        inputId: turn.inputId,
        start: turn.start,
        request,
        revision: resultRevision,
        callId: call.id,
        tool: call.name,
        content,
        ...(message.errorCode !== undefined && { errorCode: message.errorCode }),
      }
      // Host projection may read this directly. Serializing the row must expose only the raw result.
      if (modelContext !== undefined) Object.defineProperty(row, 'modelContext', { value: modelContext })
      records.push(Object.freeze(row))
    }
    if (evidence && count !== evidence.records.length) throw invalid()
    outputs.push(evidence)
  }
  if (manifest?.operation.boundary === 'through' && manifest.cut > 0) {
    const last = turns.at(-1)
    if (
      lastOwnEnd !== manifest.cut ||
      (manifest.operation.sourceInputId !== undefined && manifest.operation.sourceInputId !== last?.inputId)
    )
      throw invalid()
  }
  return { outputs, records: Object.freeze(records) }
}
