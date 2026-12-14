import { createHash } from 'node:crypto'
import { scheduler } from 'node:timers/promises'

export interface RecordedOutputRecord {
  readonly sourceSessionId: string
  readonly sourceBirth?: string
  readonly inputId: string
  readonly start: number
  readonly request: number
  readonly revision: number
  readonly requestAnchor?: string
  readonly resultAnchor?: string
  readonly callId: string
  readonly tool: string
  readonly content: string
  readonly errorCode?: string
  readonly provenance: 'native' | 'inherited-original' | 'inherited-view'
  readonly viewId?: string
}

export interface RecordedOutputScope {
  readonly sessionId: string
  readonly birth: string
  readonly headAnchor: string
  /** Host-authorized committed pairs, in observation order. */
  readonly records: readonly RecordedOutputRecord[]
}

export interface RecordedOutputMetadata extends Omit<RecordedOutputRecord, 'content' | 'viewId'> {
  readonly ref: string
  readonly exact: boolean
  readonly status: 'recorded' | 'error'
  readonly totalUnits: number
}

export interface OutputEntry {
  readonly record: RecordedOutputMetadata
  readonly content: string
  readonly index: number
  checkedLine?: { readonly offset: number; readonly line: number }
  fingerprint?: {
    readonly fieldBytes: number
    readonly fieldSha256: string
    readonly contentJsonSha256: string
  }
}

export interface OutputSnapshot {
  readonly birth: string
  readonly headAnchor: string
  readonly digest: string
  readonly entries: readonly OutputEntry[]
  readonly byRef: ReadonlyMap<string, OutputEntry>
}

const digestPattern = /^[a-f0-9]{64}$/
const anchorPattern = /^(0|[1-9][0-9]{0,15})\.([a-f0-9]{64})$/
const toolPattern = /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/
const errorCodePattern = /^[A-Za-z][A-Za-z0-9_.-]{0,95}$/

export const isOutputObject = (value: unknown): value is Readonly<Record<string, unknown>> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
export const outputInteger = (value: unknown, min: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min
export const outputId = (value: unknown): value is string =>
  typeof value === 'string' &&
  value.length > 0 &&
  value.length <= 512 &&
  value === value.trim() &&
  !/[\x00-\x1f\x7f]/.test(value)
// Native history validates opaque input and call IDs for nonblankness only.
export const outputOpaqueId = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0
export const outputTool = (value: unknown): value is string =>
  typeof value === 'string' && toolPattern.test(value)
const isDigest = (value: unknown): value is string =>
  typeof value === 'string' && value.length === 64 && digestPattern.test(value)
export const outputDigest = (value: string) => createHash('sha256').update(value).digest('hex')

function anchorRevision(value: unknown) {
  if (typeof value !== 'string') return
  const match = anchorPattern.exec(value)
  if (!match || match[0] !== value) return
  const revision = Number(match[1])
  if (Number.isSafeInteger(revision)) return revision
}

const invalid = () =>
  Object.assign(Error('Invalid committed output scope or records.'), {
    code: 'INVALID_RECORDED_OUTPUT',
  })

/** Stable native reference. The anchor itself is supplied by the verified journal adapter. */
export function recordedOutputRef(sourceBirth: string, resultAnchor: string): string {
  if (!isDigest(sourceBirth) || !outputInteger(anchorRevision(resultAnchor), 1)) throw invalid()
  return 'ro1.' + outputDigest(JSON.stringify([sourceBirth, resultAnchor]))
}

interface Generation {
  readonly source: string
  readonly inputs: Map<string, number>
  readonly starts: Map<number, string>
  readonly requests: Map<number, { inputId: string; start: number; anchor?: string; calls: Set<string> }>
  readonly results: Set<number>
}

function checkPair(generation: Generation, row: RecordedOutputMetadata) {
  const { sourceSessionId, request, revision, inputId, start, requestAnchor, callId } = row
  const savedStart = generation.inputs.get(inputId)
  const savedInput = generation.starts.get(start)
  if (
    generation.source !== sourceSessionId ||
    generation.results.has(request) ||
    generation.results.has(revision) ||
    generation.requests.has(revision) ||
    generation.results.has(start) ||
    generation.requests.has(start) ||
    generation.starts.has(request) ||
    generation.starts.has(revision) ||
    (savedStart !== undefined && savedStart !== start) ||
    (savedInput !== undefined && savedInput !== inputId)
  )
    throw invalid()
  const prior = generation.requests.get(request)
  if (prior) {
    if (
      prior.inputId !== inputId ||
      prior.start !== start ||
      prior.calls.has(callId) ||
      (prior.anchor !== undefined && requestAnchor !== undefined && prior.anchor !== requestAnchor)
    )
      throw invalid()
    prior.anchor ??= requestAnchor
    prior.calls.add(callId)
  } else {
    generation.requests.set(request, { inputId, start, anchor: requestAnchor, calls: new Set([callId]) })
  }
  generation.inputs.set(inputId, start)
  generation.starts.set(start, inputId)
  generation.results.add(revision)
}

function metadata(
  scope: Omit<RecordedOutputScope, 'records'>,
  head: number,
  childKey: string,
  value: RecordedOutputRecord,
) {
  if (!isOutputObject(value)) throw invalid()
  const {
    sourceSessionId,
    inputId,
    start,
    request,
    revision,
    requestAnchor,
    resultAnchor,
    callId,
    tool,
    content,
    errorCode,
    provenance,
    viewId,
  } = value
  const sourceBirth =
    provenance === 'native' && value.sourceBirth === undefined ? scope.birth : value.sourceBirth
  if (
    !outputId(sourceSessionId) ||
    (sourceBirth !== undefined && !isDigest(sourceBirth)) ||
    !outputOpaqueId(inputId) ||
    !outputInteger(start, 1) ||
    !outputInteger(request, start + 1) ||
    !outputInteger(revision, request + 1) ||
    !outputOpaqueId(callId) ||
    !outputTool(tool) ||
    typeof content !== 'string' ||
    (errorCode !== undefined && (typeof errorCode !== 'string' || !errorCodePattern.test(errorCode))) ||
    (provenance !== 'native' && provenance !== 'inherited-original' && provenance !== 'inherited-view') ||
    (requestAnchor !== undefined && anchorRevision(requestAnchor) !== request) ||
    (resultAnchor !== undefined && anchorRevision(resultAnchor) !== revision) ||
    (viewId !== undefined && !outputId(viewId))
  )
    throw invalid()
  const exact = provenance !== 'inherited-view'
  const inRoot = sourceSessionId === scope.sessionId && sourceBirth === scope.birth
  if (
    (provenance === 'native' &&
      (!inRoot || revision > head || (revision === head && resultAnchor !== scope.headAnchor))) ||
    (provenance === 'inherited-original' && inRoot) ||
    (exact && (sourceBirth === undefined || resultAnchor === undefined))
  )
    throw invalid()

  const generation = exact
    ? sourceBirth!
    : JSON.stringify([sourceSessionId, sourceBirth ?? null, viewId ?? null])
  const ref = exact
    ? recordedOutputRef(sourceBirth!, resultAnchor!)
    : 'rov1.' +
      outputDigest(JSON.stringify([childKey, generation, inputId, start, request, revision, callId]))
  const record: RecordedOutputMetadata = Object.freeze({
    ref,
    exact,
    provenance,
    sourceSessionId,
    inputId,
    start,
    request,
    revision,
    callId,
    tool,
    status: errorCode === undefined ? 'recorded' : 'error',
    totalUnits: content.length,
    ...(sourceBirth !== undefined && { sourceBirth }),
    ...(exact && requestAnchor !== undefined && { requestAnchor }),
    ...(exact && resultAnchor !== undefined && { resultAnchor }),
    ...(errorCode !== undefined && { errorCode }),
  })
  return { generation, record, content }
}

/** Validate coordinates and aliases without parsing, hashing or copying output bodies. */
export async function captureOutputSnapshot(
  scope: RecordedOutputScope,
  signal?: AbortSignal,
): Promise<OutputSnapshot> {
  signal?.throwIfAborted()
  if (
    !isOutputObject(scope) ||
    !outputId(scope.sessionId) ||
    !isDigest(scope.birth) ||
    !Array.isArray(scope.records)
  )
    throw invalid()
  const { sessionId, birth, headAnchor, records } = scope
  const head = anchorRevision(headAnchor)
  if (head === undefined || (head === 0 && headAnchor !== '0.' + birth)) throw invalid()
  const identity = { sessionId, birth, headAnchor }
  const childKey = outputDigest(JSON.stringify([sessionId, birth]))
  const snapshot = createHash('sha256').update(JSON.stringify([sessionId, birth, headAnchor]))
  const entries: OutputEntry[] = []
  const byRef = new Map<string, OutputEntry>()
  const generations = new Map<string, Generation>()
  const sources = new Map([[birth, sessionId]])
  for (const [index, value] of records.entries()) {
    if ((index & 255) === 0) {
      await scheduler.yield()
      signal?.throwIfAborted()
    }
    const { generation, record, content } = metadata(identity, head, childKey, value)
    if (record.sourceBirth !== undefined) {
      const source = sources.get(record.sourceBirth)
      if (source !== undefined && source !== record.sourceSessionId) throw invalid()
      sources.set(record.sourceBirth, record.sourceSessionId)
    }
    const prior = byRef.get(record.ref)
    const serialized = JSON.stringify(record)
    if (prior) {
      if (serialized !== JSON.stringify(prior.record) || content !== prior.content) throw invalid()
      continue
    }
    let group = generations.get(generation)
    if (!group) {
      group = {
        source: record.sourceSessionId,
        inputs: new Map(),
        starts: new Map(),
        requests: new Map(),
        results: new Set(),
      }
      generations.set(generation, group)
    }
    checkPair(group, record)
    const entry = { record, content, index: entries.length }
    byRef.set(record.ref, entry)
    entries.push(entry)
    snapshot.update('\n').update(serialized)
  }
  return { birth, headAnchor, digest: snapshot.digest('hex'), entries, byRef }
}
