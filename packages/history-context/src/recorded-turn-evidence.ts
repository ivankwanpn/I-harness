import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import type { ToolCall } from '@ih-neo/contracts'
import type { ActiveTurnEvidenceList, ActiveTurnEvidenceText } from './active-turn-reader.ts'
import { evidenceTextPage, parseEvidenceQuery, type TurnEvidenceQuery } from './active-turn-query.ts'
import { integer, type ActiveTurnEvidenceRecord } from './active-turn-records.ts'
import { splits } from './text-page.ts'

export interface RecordedTurnEvidenceScope {
  readonly inputId: string
  readonly start: number
  readonly throughRevision: number
  readonly step: number
  readonly coveredBatches: number
  readonly coveredCalls: number
  readonly coveredErrors: number
}

export interface RecordedTurnEvidenceEntry {
  readonly record: { readonly revision: number; readonly fact: unknown }
  readonly anchor?: string
}

export type RecordedTurnEvidenceEntryAt = (revision: number) => RecordedTurnEvidenceEntry | undefined
export type RecordedTurnEvidenceQuery = TurnEvidenceQuery

interface RequestAnchor {
  readonly requestAnchor?: string
  readonly requestDigest?: string
}

export interface RecordedTurnEvidenceRecord extends ActiveTurnEvidenceRecord, RequestAnchor {
  readonly resultAnchor?: string
  readonly resultDigest?: string
}

type EvidenceCoordinates = Pick<RecordedTurnEvidenceScope, 'inputId' | 'start' | 'throughRevision'>

export type RecordedTurnEvidencePage = EvidenceCoordinates &
  (
    | (Omit<ActiveTurnEvidenceList, 'records'> & {
        readonly kind: 'list'
        readonly records: readonly RecordedTurnEvidenceRecord[]
      })
    | (ActiveTurnEvidenceText &
        RequestAnchor & {
          readonly kind: 'read'
          /** UTF-8 byte count and SHA-256 of the complete original selected field. */
          readonly fieldBytes: number
          readonly fieldSha256: string
          readonly resultAnchor?: string
          readonly resultDigest?: string
        })
  )

export type RecordedTurnEvidenceResult =
  | RecordedTurnEvidencePage
  | {
      readonly kind: 'unavailable'
      readonly reason: 'invalid-scope' | 'invalid-query' | 'record-mismatch' | 'out-of-range'
    }

const unavailable = (reason: Extract<RecordedTurnEvidenceResult, { kind: 'unavailable' }>['reason']) =>
  ({ kind: 'unavailable', reason }) as const

type Fact = Readonly<Record<string, unknown>>
const anchorPattern = /^([1-9][0-9]{0,15})\.([0-9a-f]{64})$/
const toolName = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/
const errorCode = /^[A-Za-z][A-Za-z0-9_.-]{0,95}$/
const isObject = (value: unknown): value is Fact =>
  !!value && typeof value === 'object' && !Array.isArray(value)

function validCalls(value: unknown): value is readonly ToolCall[] {
  if (!Array.isArray(value) || !value.length) return false
  const ids = new Set<string>()
  for (const call of value) {
    if (
      !isObject(call) ||
      typeof call.id !== 'string' ||
      !call.id.trim() ||
      ids.has(call.id) ||
      typeof call.name !== 'string' ||
      !toolName.test(call.name) ||
      typeof call.argumentsJson !== 'string'
    )
      return false
    ids.add(call.id)
  }
  return true
}

interface PendingRequest {
  readonly revision: number
  readonly calls: readonly ToolCall[]
  readonly anchor?: string
  readonly digest?: string
  next: number
  approval?: 'allow' | 'deny'
}

function requestAnchor({ anchor, digest }: PendingRequest): RequestAnchor {
  return anchor === undefined ? {} : { requestAnchor: anchor, requestDigest: digest }
}

function fieldFingerprint(text: string, signal?: AbortSignal) {
  const hash = createHash('sha256')
  const chunkUnits = 64 * 1024
  const buffer = Buffer.allocUnsafe(Math.min(chunkUnits, text.length) * 3)
  let fieldBytes = 0
  for (let offset = 0; offset < text.length; ) {
    signal?.throwIfAborted()
    let end = Math.min(text.length, offset + chunkUnits)
    if (splits(text, end)) end--
    const written = buffer.write(text.slice(offset, end), 'utf8')
    hash.update(buffer.subarray(0, written))
    fieldBytes += written
    offset = end
  }
  return { fieldBytes, fieldSha256: hash.digest('hex') }
}

/** Page an authoritative journal prefix selected by an active-turn projection receipt. */
export function readRecordedTurnEvidence(
  scope: RecordedTurnEvidenceScope,
  entryAt: RecordedTurnEvidenceEntryAt,
  query: RecordedTurnEvidenceQuery,
  signal?: AbortSignal,
): RecordedTurnEvidenceResult {
  signal?.throwIfAborted()
  if (!scope || typeof entryAt !== 'function') return unavailable('invalid-scope')
  const { inputId, start, throughRevision, step, coveredBatches, coveredCalls, coveredErrors } = scope
  if (
    typeof inputId !== 'string' ||
    !inputId.trim() ||
    !integer(start, 1) ||
    !integer(throughRevision, 1) ||
    throughRevision <= start ||
    !integer(step, throughRevision) ||
    !integer(coveredBatches, 1) ||
    !integer(coveredCalls, coveredBatches) ||
    coveredCalls > throughRevision - start - coveredBatches ||
    !integer(coveredErrors, 0) ||
    coveredErrors > coveredCalls
  )
    return unavailable('invalid-scope')
  const args = parseEvidenceQuery(query)
  if (!args) return unavailable('invalid-query')
  if (
    args.kind === 'list'
      ? args.throughBatch > coveredBatches || args.cursor >= coveredCalls
      : args.request <= start || args.request >= throughRevision
  )
    return unavailable('out-of-range')
  const coordinates = { inputId, start, throughRevision }

  function factAt(revision: number) {
    signal?.throwIfAborted()
    const entry = entryAt(revision)
    signal?.throwIfAborted()
    if (!entry || entry.record?.revision !== revision || !isObject(entry.record.fact)) return
    const {
      anchor,
      record: { fact },
    } = entry
    const match = typeof anchor === 'string' ? anchorPattern.exec(anchor) : null
    if (anchor !== undefined && (!match || Number(match[1]) !== revision)) return
    if (typeof fact.inputId !== 'string' || !fact.inputId.trim()) return
    return { fact, anchor, digest: match?.[2] }
  }

  const first = factAt(start)
  if (first?.fact.type !== 'turn/start' || first.fact.inputId !== inputId)
    return unavailable('record-mismatch')
  const last = factAt(throughRevision)
  if (last?.fact.type !== 'tool/result' || last.fact.inputId !== inputId || last.fact.start !== start)
    return unavailable('record-mismatch')

  const records: RecordedTurnEvidenceRecord[] = []
  let selected:
    | { text: string; batch: number; anchors: RequestAnchor; record?: RecordedTurnEvidenceRecord }
    | undefined
  let batches = 0
  let calls = 0
  let errors = 0
  let rangeCalls = 0
  let pending: PendingRequest | undefined

  for (let revision = start + 1; revision <= throughRevision; revision++) {
    const entry = revision === throughRevision ? last : factAt(revision)
    if (!entry) return unavailable('record-mismatch')
    const { fact, anchor, digest } = entry
    switch (fact.type) {
      case 'input/admitted':
      case 'input/cancelled':
        if (fact.inputId === inputId) return unavailable('record-mismatch')
        continue
      case 'aside/admitted':
      case 'aside/end':
      case 'aside/failed':
      case 'aside/stopped':
        continue
    }
    if (fact.inputId !== inputId || fact.start !== start) return unavailable('record-mismatch')
    switch (fact.type) {
      // Core validates policy changes. Keep the current call and its decision intact.
      case 'turn/approval-policy':
      case 'steer/admitted':
      case 'steer/cancelled':
        break
      case 'steer/applied':
        if (pending) return unavailable('record-mismatch')
        break
      case 'tool/request': {
        if (pending || typeof fact.text !== 'string' || !validCalls(fact.calls))
          return unavailable('record-mismatch')
        batches++
        if (batches > coveredBatches || fact.calls.length > coveredCalls - calls)
          return unavailable('record-mismatch')
        pending = { revision, calls: fact.calls, anchor, digest, next: 0 }
        if (args.kind === 'read' && args.request === revision && args.field === 'assistant')
          selected = { text: fact.text, batch: batches, anchors: requestAnchor(pending) }
        break
      }
      case 'tool/approval': {
        if (
          !pending ||
          pending.approval ||
          fact.request !== pending.revision ||
          fact.callId !== pending.calls[pending.next]!.id ||
          (fact.decision !== 'allow' && fact.decision !== 'deny')
        )
          return unavailable('record-mismatch')
        pending.approval = fact.decision
        break
      }
      case 'tool/result': {
        if (!pending || fact.request !== pending.revision) return unavailable('record-mismatch')
        const call = pending.calls[pending.next]!
        const code = fact.errorCode
        if (
          fact.callId !== call.id ||
          typeof fact.content !== 'string' ||
          (code !== undefined && (typeof code !== 'string' || !errorCode.test(code))) ||
          (pending.approval === 'deny' && code !== 'TOOL_APPROVAL_DENIED')
        )
          return unavailable('record-mismatch')
        calls++
        if (code !== undefined && ++errors > coveredErrors) return unavailable('record-mismatch')
        const wanted = args.kind === 'read' && args.request === pending.revision && args.callId === call.id
        const inRange = args.kind === 'list' && batches >= args.fromBatch && batches <= args.throughBatch
        const inPage = inRange && rangeCalls >= args.cursor && records.length < args.limit
        if (wanted || inPage) {
          const record: RecordedTurnEvidenceRecord = {
            batch: batches,
            request: pending.revision,
            resultRevision: revision,
            callId: call.id,
            tool: call.name,
            isError: code !== undefined,
            ...(code !== undefined && { errorCode: code }),
            ...requestAnchor(pending),
            ...(anchor !== undefined && { resultAnchor: anchor, resultDigest: digest }),
          }
          if (inPage) records.push(record)
          if (wanted) {
            selected = {
              text: args.field === 'arguments' ? call.argumentsJson : fact.content,
              batch: batches,
              anchors: {},
              record,
            }
          }
        }
        if (inRange) rangeCalls++
        pending.approval = undefined
        if (++pending.next === pending.calls.length) pending = undefined
        break
      }
      default:
        return unavailable('record-mismatch')
    }
  }
  if (pending || batches !== coveredBatches || calls !== coveredCalls || errors !== coveredErrors)
    return unavailable('record-mismatch')

  if (args.kind === 'list') {
    if (!records.length) return unavailable('out-of-range')
    const { fromBatch, throughBatch, cursor } = args
    const after = cursor + records.length
    return {
      kind: 'list',
      ...coordinates,
      step,
      fromBatch,
      throughBatch,
      cursor,
      records,
      nextCursor: after < rangeCalls ? after : null,
    }
  }
  if (!selected) return unavailable('out-of-range')
  const page = evidenceTextPage(selected.text, args)
  if (!page) return unavailable('invalid-query')
  return {
    kind: 'read',
    ...coordinates,
    step,
    batch: selected.batch,
    request: args.request,
    ...selected.anchors,
    ...selected.record,
    field: args.field,
    ...fieldFingerprint(selected.text, signal),
    totalUnits: selected.text.length,
    offsetUnit: 'utf16',
    ...page,
  }
}
