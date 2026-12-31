import {
  allowsMissingToolApproval,
  decodeTurnFact,
  replayTextHistory,
  type ApprovalPolicy,
  type Committed,
  type InputState,
  type TurnFact,
  type TurnJournal,
} from '@ih-neo/core'
import { scheduler } from 'node:timers/promises'
import {
  captureDiagnosticTextGeneration,
  type DiagnosticTextGenerationSnapshot,
} from './diagnostic-text-generation.ts'
export type { DiagnosticTextGenerationRecord } from './diagnostic-text-generation.ts'

type LogRecord = {
  readonly seq: number
  readonly digest: string
  /** Commit time from the native record, when the reader exposes it. */
  readonly at?: string
  readonly entries: readonly unknown[]
  readonly ops: readonly unknown[]
}

/** The public subset of @ih-neo/session-commit-log used by this adapter. */
interface LogReader {
  readonly sessionId: string
  readonly open: boolean
  header(): Readonly<Record<string, unknown>>
  records(): readonly LogRecord[]
}
interface LogWriter extends LogReader {
  readonly mode: 'read' | 'write'
  append(
    prepare: (current: { readonly lastRecord: LogRecord }) => {
      ops: { kind: 'meta'; patch: { neoTextFact: TurnFact } }[]
    },
  ): Promise<LogRecord>
}

// The key is the original writer object. A second wrapper cannot claim a live dispatcher's work.
const dispatchers = new WeakMap<LogWriter, (record: Committed) => void>()
const tracking = new WeakMap<LogReader, { base: readonly LogRecord[]; tail: LogRecord[]; valid: boolean }>()

/** Point lookups for the lifetime of a validated writer. Appends extend its immutable opening prefix. */
export function trackTextRecords(log: LogWriter) {
  checkHeader(log)
  const state = tracking.get(log) ?? { base: log.records(), tail: [], valid: true }
  tracking.set(log, state)
  const schema = log.header().schema
  return (revision: number) => {
    if (!state.valid || !Number.isSafeInteger(revision) || revision < 1) return
    const raw = state.base[revision] ?? state.tail[revision - state.base.length]
    if (raw)
      return {
        record: fromRecord(raw, schema),
        anchor: revision + '.' + raw.digest,
        ...(raw.at !== undefined && { at: raw.at }),
      }
  }
}

export function textJournalHeader(sessionId: string) {
  return { kind: 'ih-neo/text-session', schema: 1, sessionId } as const
}

export function toolJournalHeader(sessionId: string) {
  return { kind: 'ih-neo/text-session', schema: 2, sessionId } as const
}
export function toolContextJournalHeader(sessionId: string) {
  return { ...toolJournalHeader(sessionId), schema: 3 } as const
}
export function turnOriginJournalHeader(sessionId: string) {
  return { ...toolJournalHeader(sessionId), schema: 4 } as const
}

export function assertTextJournalHeader(sessionId: string, header: Readonly<Record<string, unknown>>): void {
  if (
    header.kind !== 'ih-neo/text-session' ||
    (header.schema !== 1 && header.schema !== 2 && header.schema !== 3 && header.schema !== 4) ||
    header.sessionId !== sessionId
  )
    throw new Error('A Neo text-session journal is required')
}

function checkHeader(log: LogReader): Readonly<Record<string, unknown>> {
  if (!log.open) throw new Error('Text-session journal is closed')
  const header = log.header()
  assertTextJournalHeader(log.sessionId, header)
  return header
}

function checkSchema(fact: TurnFact, schema: unknown): TurnFact {
  const tools = schema === 2 || schema === 3 || schema === 4
  const resultContext = schema === 3 || schema === 4
  if (!resultContext && fact.type === 'tool/result' && fact.modelContext !== undefined)
    throw Error('This journal does not store supplemental tool context')
  if (
    schema !== 4 &&
    ((fact.type === 'input/admitted' && fact.origin !== undefined) ||
      (fact.type === 'turn/start' && fact.beforeQueued !== undefined) ||
      (fact.type === 'steer/admitted' && fact.origin !== undefined))
  )
    throw new Error('Turn origin requires a schema 4 Neo journal')
  if (!tools && (fact.type.startsWith('steer/') || fact.type.startsWith('aside/')))
    throw new Error('Live controls require a tool-capable Neo journal')
  if (!tools && fact.type === 'input/admitted' && (fact.binding || fact.images || fact.references || fact.approval))
    throw new Error('Bound inputs require a tool-capable Neo journal')
  if (
    !tools &&
    (fact.type === 'turn/approval-policy' ||
      fact.type === 'tool/request' ||
      fact.type === 'tool/approval' ||
      fact.type === 'tool/result' ||
      (fact.type === 'turn/failed' && fact.component))
  ) {
    throw new Error('Tool facts require a tool-capable Neo journal')
  }
  return fact
}

function recordFact(record: LogRecord): unknown {
  const op = record.ops[0]
  if (
    record.entries.length ||
    record.ops.length !== 1 ||
    !op ||
    typeof op !== 'object' ||
    !('kind' in op) ||
    op.kind !== 'meta' ||
    !('patch' in op) ||
    !op.patch ||
    typeof op.patch !== 'object' ||
    Object.keys(op.patch).length !== 1 ||
    !('neoTextFact' in op.patch)
  )
    throw new Error('Unexpected text-session commit')
  return op.patch.neoTextFact
}

function decodeRecord(revision: number, fact: unknown, schema: unknown): Committed {
  return Object.freeze({
    revision,
    fact: checkSchema(decodeTurnFact(fact), schema),
  })
}

function fromRecord(record: LogRecord, schema: unknown): Committed {
  return decodeRecord(record.seq - 1, recordFact(record), schema)
}

/** Read mode is sufficient for pure replay. The birth record contains only the header. */
export function readTextJournal(log: LogReader): readonly Committed[] {
  checkHeader(log)
  return journalFacts(log.records(), log.header().schema)
}

export interface DiagnosticTextGenerationReader extends DiagnosticTextGenerationSnapshot {
  /** The verified, immutable replay built when this generation was captured. */
  history(): ReturnType<typeof openTextEventHistory>
}

export interface DiagnosticTextGenerationOptions {
  readonly signal?: AbortSignal
  /** Select the verified genesis before decoding any later records. A rejection is out of scope. */
  readonly acceptBirth?: (header: Readonly<Record<string, unknown>>, digest: string) => boolean
}

/** Observe committed Neo text without a native lock, writer, repair, or publication. */
export function readDiagnosticTextGeneration(
  root: string,
  sessionId: string,
  generation: number,
  options?: DiagnosticTextGenerationOptions,
): Promise<DiagnosticTextGenerationReader | undefined> {
  const acceptBirth = options?.acceptBirth
  return captureDiagnosticTextGeneration(
    root,
    sessionId,
    generation,
    options?.signal,
    (header, digest) => {
      assertTextJournalHeader(sessionId, header)
      return acceptBirth === undefined ? true : acceptBirth(header, digest)
    },
    (reader) => {
      const history = openTextEventHistory(reader)
      return Object.freeze({ ...reader, history: () => history })
    },
  )
}
function journalFacts(raw: readonly LogRecord[], schema: unknown): readonly Committed[] {
  const [birth, ...commits] = raw
  assertJournalBirth(birth)
  return commits.map((record) => fromRecord(record, schema))
}

function assertJournalBirth(birth: LogRecord | undefined): asserts birth is LogRecord {
  if (
    !birth ||
    birth.seq !== 1 ||
    birth.entries.length ||
    birth.ops.length !== 1 ||
    (birth.ops[0] as { kind?: unknown } | undefined)?.kind !== 'header'
  )
    throw new Error('Invalid Neo journal birth')
}

export type SelectedTextRecordsOptions = {
  readonly inputIds: ReadonlySet<string>
  readonly after?: string
}

export type SelectedTextRecords = {
  readonly birth: string
  readonly head: string
  readonly records: readonly { readonly record: Committed; readonly anchor: string }[]
}

const historyCursorPattern = /^(0|[1-9][0-9]{0,15})\.([0-9a-f]{64})$/
const historyDigestPattern = /^[0-9a-f]{64}$/

function recordAnchor(record: LogRecord, revision: number): string {
  const { seq, digest } = record
  if (
    seq !== revision + 1 ||
    typeof digest !== 'string' ||
    digest.length !== 64 ||
    !historyDigestPattern.test(digest)
  )
    throw new Error(`Invalid text-session anchor at revision ${revision}`)
  return revision + '.' + digest
}

function nativeTextBirth(log: LogReader, sessionId: string, digest: string) {
  const { schema } = checkHeader(log)
  const raw = log.records()
  const birth = raw[0]
  assertJournalBirth(birth)
  if (birth.digest !== digest) return
  if (!matchesNativeHeader(birth, sessionId, schema)) return
  return { raw, schema }
}

function matchesNativeHeader(birth: LogRecord, sessionId: string, schema: unknown) {
  const { value: birthHeader } = birth.ops[0] as { readonly value: Readonly<Record<string, unknown>> }
  assertTextJournalHeader(sessionId, birthHeader)
  return birthHeader.schema === schema
}

export interface ForkSourceReference {
  readonly sourceSessionId: string
  /** Native birth digest, without a revision prefix. */
  readonly sourceBirth: string
  readonly sourceAnchor: string
  readonly boundary: 'before' | 'through'
  readonly sourceInputId?: string
}

export type ForkSourceCut = Pick<ForkSourceReference, 'sourceAnchor' | 'boundary' | 'sourceInputId'>

/** Inspect one published cut in an open, native-verified text journal snapshot. */
export function inspectForkSourceCut(
  log: LogReader,
  reference: ForkSourceReference,
): ForkSourceCut | undefined {
  try {
    const { sourceSessionId, sourceBirth, sourceAnchor, boundary, sourceInputId } = reference
    if (
      typeof sourceSessionId !== 'string' ||
      !sourceSessionId ||
      log.sessionId !== sourceSessionId ||
      typeof sourceBirth !== 'string' ||
      sourceBirth.length !== 64 ||
      !historyDigestPattern.test(sourceBirth) ||
      (boundary !== 'before' && boundary !== 'through') ||
      (sourceInputId !== undefined && (typeof sourceInputId !== 'string' || !sourceInputId.trim())) ||
      (boundary === 'before' && sourceInputId === undefined)
    )
      return undefined

    const match = typeof sourceAnchor === 'string' ? historyCursorPattern.exec(sourceAnchor) : null
    const revision = match ? Number(match[1]) : NaN
    if (!match || match[0] !== sourceAnchor || !Number.isSafeInteger(revision)) return undefined

    const snapshot = nativeTextBirth(log, sourceSessionId, sourceBirth)
    if (!snapshot) return undefined
    const { raw, schema } = snapshot

    const target = raw[revision]
    if (!target || recordAnchor(target, revision) !== sourceAnchor) return undefined
    if (revision === 0) {
      if (boundary === 'through' && sourceInputId === undefined)
        return Object.freeze({ sourceAnchor, boundary })
      return undefined
    }

    const candidate = recordFact(target)
    const type = boundary === 'before' ? 'input/admitted' : 'turn/end'
    if (
      !candidate ||
      typeof candidate !== 'object' ||
      !('type' in candidate) ||
      candidate.type !== type ||
      !('inputId' in candidate) ||
      (sourceInputId !== undefined && candidate.inputId !== sourceInputId)
    )
      return undefined
    const { fact } = decodeRecord(revision, candidate, schema)
    return Object.freeze({ sourceAnchor, boundary, sourceInputId: fact.inputId })
  } catch {
    return undefined
  }
}

export interface CommittedToolResultReference {
  readonly sessionId: string
  /** Native birth digest, without a revision prefix. */
  readonly birth: string
  readonly inputId: string
  readonly start: number
  readonly request: number
  readonly callId: string
  readonly toolName: string
}

export interface LocatedCommittedToolResult {
  readonly requestAnchor: string
  readonly resultAnchor: string
  readonly content: string
  readonly errorCode?: string
  readonly outcomeUnknown?: true
}

const isTurnTerminal = (type: unknown) =>
  type === 'turn/end' || type === 'turn/failed' || type === 'turn/stopped' || type === 'turn/interrupted'

/** Inspect a single tool batch in an open, native-verified snapshot. */
export function locateCommittedToolResult(
  log: LogReader,
  reference: CommittedToolResultReference,
): LocatedCommittedToolResult | undefined {
  try {
    const { sessionId, birth, inputId, start, request, callId, toolName } = reference
    if (
      typeof sessionId !== 'string' ||
      !sessionId ||
      log.sessionId !== sessionId ||
      typeof birth !== 'string' ||
      !historyDigestPattern.test(birth) ||
      typeof inputId !== 'string' ||
      !inputId.trim() ||
      !Number.isSafeInteger(start) ||
      start < 1 ||
      !Number.isSafeInteger(request) ||
      request <= start ||
      typeof callId !== 'string' ||
      !callId.trim() ||
      typeof toolName !== 'string' ||
      !toolName
    )
      return undefined

    const snapshot = nativeTextBirth(log, sessionId, birth)
    if (!snapshot) return undefined
    const { raw, schema } = snapshot
    const startRecord = raw[start],
      requestRecord = raw[request]
    if (!startRecord || !requestRecord) return undefined
    recordAnchor(startRecord, start)
    const opening = fromRecord(startRecord, schema).fact
    if (opening.type !== 'turn/start' || opening.inputId !== inputId) return undefined
    const requestAnchor = recordAnchor(requestRecord, request)
    const batch = fromRecord(requestRecord, schema).fact
    if (
      batch.type !== 'tool/request' ||
      batch.inputId !== inputId ||
      batch.start !== start ||
      !batch.calls.some((call) => call.id === callId && call.name === toolName)
    )
      return undefined

    let result: LocatedCommittedToolResult | undefined
    for (let revision = request + 1; revision < raw.length; revision++) {
      const entry = raw[revision]!
      const fact = recordFact(entry)
      if (
        !fact ||
        typeof fact !== 'object' ||
        !('inputId' in fact) ||
        fact.inputId !== inputId ||
        !('start' in fact) ||
        fact.start !== start ||
        !('type' in fact)
      )
        continue
      if (fact.type === 'tool/request' || isTurnTerminal(fact.type)) {
        recordAnchor(entry, revision)
        decodeRecord(revision, fact, schema)
        break
      }
      if (
        fact.type !== 'tool/result' ||
        !('request' in fact) ||
        fact.request !== request ||
        !('callId' in fact) ||
        fact.callId !== callId
      )
        continue
      if (result) return undefined
      const resultAnchor = recordAnchor(entry, revision)
      const decoded = decodeRecord(revision, fact, schema).fact
      if (decoded.type !== 'tool/result') return undefined
      result = Object.freeze({
        requestAnchor,
        resultAnchor,
        content: decoded.content,
        ...(decoded.errorCode !== undefined && { errorCode: decoded.errorCode }),
        ...(decoded.outcomeUnknown && { outcomeUnknown: true as const }),
      })
    }
    return result
  } catch {
    return undefined
  }
}

/** Select original facts from one native-verified snapshot in commit order, strictly after `after`. */
export function readSelectedTextRecords(
  log: LogReader,
  { inputIds, after }: SelectedTextRecordsOptions,
): SelectedTextRecords {
  const { schema } = checkHeader(log)
  const raw = log.records()
  const birthRecord = raw[0]
  assertJournalBirth(birthRecord)
  const birth = recordAnchor(birthRecord, 0)
  const headRevision = raw.length - 1

  let boundary = 0
  if (after !== undefined) {
    const match = typeof after === 'string' ? historyCursorPattern.exec(after) : null
    boundary = match ? Number(match[1]) : NaN
    if (!match || match[0] !== after || !Number.isSafeInteger(boundary))
      throw Object.assign(Error('Invalid history cursor'), { code: 'INVALID_HISTORY_CURSOR' })
    const previous = boundary <= headRevision ? raw[boundary] : undefined
    if (!previous || previous.seq !== boundary + 1 || previous.digest !== match[2])
      throw Object.assign(Error('The committed history no longer matches this cursor'), {
        code: 'STALE_HISTORY_CURSOR',
      })
  }

  const head = recordAnchor(raw[headRevision]!, headRevision)
  const records: SelectedTextRecords['records'][number][] = []
  if (inputIds.size) {
    // The native array is indexed by revision. Inspect only the suffix and decode matches.
    for (let revision = boundary + 1; revision <= headRevision; revision++) {
      const entry = raw[revision]!
      const fact = recordFact(entry)
      const inputId = fact && typeof fact === 'object' && 'inputId' in fact ? fact.inputId : undefined
      if (typeof inputId !== 'string' || !inputIds.has(inputId)) continue
      const anchor = recordAnchor(entry, revision)
      records.push(Object.freeze({ record: decodeRecord(revision, fact, schema), anchor }))
    }
  }
  return Object.freeze({ birth, head, records: Object.freeze(records) })
}

export interface CommittedOutput {
  readonly provenance: 'native'
  readonly sourceSessionId: string
  readonly sourceBirth: string
  readonly inputId: string
  readonly start: number
  readonly request: number
  readonly revision: number
  readonly requestAnchor: string
  readonly resultAnchor: string
  readonly callId: string
  readonly tool: string
  readonly content: string
  readonly errorCode?: string
  readonly outcomeUnknown?: true
  readonly modelContext?: string
}

export interface CommittedOutputOptions {
  /** Inclusive Neo revision. Omission uses the captured head. */
  readonly throughRevision?: number
  /** Optional exact inclusive revision.digest. Both cut selectors must agree when supplied. */
  readonly throughAnchor?: string
  /** Expected unprefixed native birth digest, when the caller already holds a reference. */
  readonly sourceBirth?: string
  readonly signal?: AbortSignal
}

export interface CommittedOutputSnapshot {
  readonly sourceSessionId: string
  readonly sourceBirth: string
  readonly headAnchor: string
  readonly throughAnchor: string
  readonly rows: readonly CommittedOutput[]
}

const outputFailure = (code: string, message: string) => Object.assign(new Error(message), { code })
const invalidOutputJournal = () =>
  outputFailure('INVALID_OUTPUT_JOURNAL', 'Original output facts do not match the committed text journal.')
const invalidOutputCut = () =>
  outputFailure(
    'INVALID_OUTPUT_CUT',
    'Expected a non-negative revision and a matching native history anchor.',
  )
const staleOutputCut = () =>
  outputFailure('STALE_OUTPUT_CUT', 'The original output source or cut no longer matches this journal.')

function captureOutputs(log: LogReader, options: CommittedOutputOptions) {
  options.signal?.throwIfAborted()
  const sourceSessionId = log.sessionId
  let schema, sourceBirth, headAnchor
  let headRevision: number
  let at: (revision: number) => LogRecord | undefined
  try {
    schema = checkHeader(log).schema
    const tracked = tracking.get(log)
    if (tracked && !tracked.valid) throw invalidOutputJournal()
    const base = tracked?.base ?? log.records()
    const tail = tracked?.tail
    headRevision = base.length + (tail?.length ?? 0) - 1
    at = (revision) =>
      revision <= headRevision ? (base[revision] ?? tail?.[revision - base.length]) : undefined
    const birth = at(0)
    assertJournalBirth(birth)
    if (!matchesNativeHeader(birth, sourceSessionId, schema)) throw invalidOutputJournal()
    recordAnchor(birth, 0)
    sourceBirth = birth.digest
    headAnchor = recordAnchor(at(headRevision)!, headRevision)
  } catch {
    throw invalidOutputJournal()
  }

  const { throughAnchor, throughRevision } = options
  const match = typeof throughAnchor === 'string' ? historyCursorPattern.exec(throughAnchor) : null
  const anchoredRevision = match ? Number(match[1]) : undefined
  if (
    (options.sourceBirth !== undefined &&
      (typeof options.sourceBirth !== 'string' ||
        options.sourceBirth.length !== 64 ||
        !historyDigestPattern.test(options.sourceBirth))) ||
    (throughAnchor !== undefined &&
      (!match || match[0] !== throughAnchor || !Number.isSafeInteger(anchoredRevision))) ||
    (throughRevision !== undefined &&
      (!Number.isSafeInteger(throughRevision) ||
        throughRevision < 0 ||
        (anchoredRevision !== undefined && throughRevision !== anchoredRevision)))
  )
    throw invalidOutputCut()
  if (options.sourceBirth !== undefined && options.sourceBirth !== sourceBirth) throw staleOutputCut()
  const cut = throughRevision ?? anchoredRevision ?? headRevision
  let cutAnchor = headAnchor
  if (cut !== headRevision) {
    const target = at(cut)
    if (!target) throw staleOutputCut()
    try {
      cutAnchor = recordAnchor(target, cut)
    } catch {
      throw invalidOutputJournal()
    }
  }
  if (throughAnchor !== undefined && throughAnchor !== cutAnchor) throw staleOutputCut()
  return { at, schema, cut, throughAnchor: cutAnchor, headAnchor, headRevision, sourceSessionId, sourceBirth }
}

type OutputSource = ReturnType<typeof captureOutputs>

/** Follow only the committed output lifecycle. Inherited turns and model projections are outside it. */
function createOutputIndex() {
  const admissions = new Map<string, ApprovalPolicy | 'used'>()
  let active: { inputId: string; start: number; policyRevision: number; policy: ApprovalPolicy } | undefined
  let pending:
    | {
        request: number
        anchor: string
        calls: Extract<TurnFact, { type: 'tool/request' }>['calls']
        next: number
        reevaluated?: boolean
        decision?: 'allow' | 'deny'
      }
    | undefined
  const rows = new Map<number, CommittedOutput>()
  let revision = 0
  let digest: string | undefined

  function scan(source: OutputSource) {
    const next = revision + 1
    try {
      const entry = source.at(next)!
      const anchor = recordAnchor(entry, next)
      const candidate = recordFact(entry)
      if (
        candidate &&
        typeof candidate === 'object' &&
        'type' in candidate &&
        (candidate.type === 'input/admitted' ||
          candidate.type === 'input/cancelled' ||
          candidate.type === 'turn/start' ||
          candidate.type === 'turn/approval-policy' ||
          isTurnTerminal(candidate.type) ||
          candidate.type === 'tool/request' ||
          candidate.type === 'tool/approval' ||
          candidate.type === 'tool/result')
      ) {
        const { fact } = decodeRecord(next, candidate, source.schema)
        if (fact.type === 'input/admitted') {
          if (admissions.has(fact.inputId)) throw invalidOutputJournal()
          admissions.set(fact.inputId, fact.approval ?? 'scoped')
        } else if (fact.type === 'input/cancelled' || fact.type === 'turn/start') {
          const policy = admissions.get(fact.inputId)
          if (!policy || policy === 'used') throw invalidOutputJournal()
          if (fact.type === 'turn/start') {
            if (active) throw invalidOutputJournal()
            active = { inputId: fact.inputId, start: next, policyRevision: next, policy }
          }
          admissions.set(fact.inputId, 'used')
        } else if ('start' in fact) {
          if (!active || fact.inputId !== active.inputId || fact.start !== active.start)
            throw invalidOutputJournal()
          if (fact.type === 'tool/request') {
            if (pending) throw invalidOutputJournal()
            pending = { request: next, anchor, calls: fact.calls, next: 0 }
          } else if (fact.type === 'turn/approval-policy' || fact.type === 'tool/approval') {
            // Approval metadata belongs to the current turn and never consumes a pending call.
            const call = fact.type === 'tool/approval' ? fact : fact.call
            if (
              call &&
              (pending?.request !== call.request || pending.calls[pending.next]?.id !== call.callId)
            )
              throw invalidOutputJournal()
            if (fact.type === 'turn/approval-policy') {
              if (fact.previousRevision !== active.policyRevision || fact.policy === active.policy)
                throw invalidOutputJournal()
              if (fact.call) {
                if (!pending || pending.decision || pending.reevaluated) throw invalidOutputJournal()
                if (fact.call.phase === 'pending') {
                  if (active.policy === 'scoped') throw invalidOutputJournal()
                  pending.reevaluated = true
                } else {
                  if (
                    active.policyRevision !== active.start ||
                    !['scoped', 'ask-changes'].includes(active.policy)
                  )
                    throw invalidOutputJournal()
                  pending.decision = 'allow'
                }
              }
              active.policyRevision = next
              active.policy = fact.policy
            } else {
              if (!pending || pending.decision) throw invalidOutputJournal()
              if (active.policyRevision === active.start) {
                if (active.policy === 'scoped' || fact.policy !== undefined) throw invalidOutputJournal()
              } else if (
                fact.policy !== active.policy ||
                (pending.reevaluated && fact.source !== 'responder') ||
                (!pending.reevaluated && active.policy === 'scoped' && fact.source !== 'policy')
              )
                throw invalidOutputJournal()
              pending.decision = fact.decision
            }
          } else if (fact.type === 'tool/result') {
            const call = pending?.calls[pending.next]
            if (!pending || pending.request !== fact.request || !call || call.id !== fact.callId)
              throw invalidOutputJournal()
            if (pending.decision === 'deny' && fact.errorCode !== 'TOOL_APPROVAL_DENIED')
              throw invalidOutputJournal()
            if (
              (active.policyRevision !== active.start || active.policy === 'ask-all') &&
              !pending.decision &&
              !allowsMissingToolApproval(fact.errorCode)
            )
              throw invalidOutputJournal()
            delete pending.reevaluated
            delete pending.decision
            rows.set(
              next,
              Object.freeze({
                provenance: 'native',
                sourceSessionId: source.sourceSessionId,
                sourceBirth: source.sourceBirth,
                inputId: fact.inputId,
                start: fact.start,
                request: fact.request,
                revision: next,
                requestAnchor: pending.anchor,
                resultAnchor: anchor,
                callId: fact.callId,
                tool: call.name,
                content: fact.content,
                ...(fact.errorCode !== undefined && { errorCode: fact.errorCode }),
                ...(fact.outcomeUnknown && { outcomeUnknown: true as const }),
                ...(fact.modelContext !== undefined && { modelContext: fact.modelContext }),
              }),
            )
            if (++pending.next === pending.calls.length) pending = undefined
          } else if (isTurnTerminal(fact.type)) {
            if (fact.type === 'turn/end' && pending) throw invalidOutputJournal()
            pending = undefined
            active = undefined
          }
        }
      }
      digest = entry.digest
      revision = next
    } catch {
      throw invalidOutputJournal()
    }
  }
  return {
    scan,
    rows,
    get revision() {
      return revision
    },
    get digest() {
      return digest
    },
  }
}

/** Enumerate the exact output snapshot in commit order. A valid live prefix can still have pending calls. */
export async function enumerateCommittedOutputs(
  log: LogReader,
  options: CommittedOutputOptions = {},
): Promise<CommittedOutputSnapshot> {
  const source = captureOutputs(log, options)
  const index = createOutputIndex()
  while (index.revision < source.cut) {
    if (options.signal && (index.revision & 255) === 255) {
      await scheduler.yield()
      options.signal.throwIfAborted()
    }
    index.scan(source)
  }
  options.signal?.throwIfAborted()
  const { sourceSessionId, sourceBirth, headAnchor, throughAnchor } = source
  return Object.freeze({
    sourceSessionId,
    sourceBirth,
    headAnchor,
    throughAnchor,
    rows: Object.freeze([...index.rows.values()]),
  })
}

const outputIndexes = new WeakMap<LogReader, { birth: string; index: ReturnType<typeof createOutputIndex> }>()

/** Read a revision from its verified prefix. Subsequent lookups extend the same reader's index only as needed. */
export function readCommittedOutputAt(
  log: LogReader,
  revision: number,
  options: CommittedOutputOptions & { readonly resultAnchor?: string } = {},
): CommittedOutput | undefined {
  const source = captureOutputs(log, options)
  if (!Number.isSafeInteger(revision) || revision < 1 || revision > source.cut) return
  if (options.resultAnchor !== undefined) {
    const selected = source.at(revision)
    if (!selected) throw invalidOutputJournal()
    let actual
    try {
      actual = recordAnchor(selected, revision)
    } catch {
      throw invalidOutputJournal()
    }
    if (actual !== options.resultAnchor) throw staleOutputCut()
  }
  let cached = outputIndexes.get(log)
  if (
    !cached ||
    cached.birth !== source.sourceBirth ||
    (cached.index.revision > 0 && source.at(cached.index.revision)?.digest !== cached.index.digest)
  ) {
    cached = { birth: source.sourceBirth, index: createOutputIndex() }
    outputIndexes.set(log, cached)
  }
  try {
    while (cached.index.revision < revision) {
      options.signal?.throwIfAborted()
      cached.index.scan(source)
    }
  } catch (cause) {
    outputIndexes.delete(log)
    throw cause
  }
  return cached.index.rows.get(revision)
}

function automaticInput(fact: Extract<TurnFact, { type: 'input/admitted' }>) {
  return fact.origin?.kind === 'host' || fact.origin?.kind === 'goal'
}

/** The same first user message supplies titles to the sidebar and the desktop finder. */
export function conversationTitle(log: LogReader): string | undefined {
  checkHeader(log)
  const records = log.records()
  const first = records[1]
  if (!first) {
    const header = log.header()
    return header.fork && typeof header.branchTitle === 'string' ? header.branchTitle : undefined
  }
  const { schema } = log.header()
  let { fact } = fromRecord(first, schema)
  if (fact.type !== 'input/admitted')
    throw Error('Expected an admitted input at the start of the conversation')
  // Some older desktop builds exposed actor transcripts as conversations.
  // Their first human message can follow one or more automated deliveries.
  if (automaticInput(fact)) {
    for (let index = 2; index < records.length; index++) {
      const next = fromRecord(records[index]!, schema).fact
      if (next.type === 'input/admitted' && !automaticInput(next)) {
        fact = next
        break
      }
    }
    if (automaticInput(fact)) return undefined
  }
  const line = fact.text.trimStart().slice(0, 100).split(/\r?\n/u, 1)[0]?.trimEnd()
  return line?.replace(/[\uD800-\uDBFF]$/u, '') || fact.references?.[0]?.name || fact.images?.[0]?.name
}

function publicText(fact: TurnFact) {
  switch (fact.type) {
    case 'input/admitted':
      if (automaticInput(fact)) return
      return {
        role: 'user',
        text:
          fact.text ||
          fact.references?.map((ref) => ref.name).join(' ') ||
          fact.images
            ?.map((image) => image.name)
            .filter(Boolean)
            .join(' ') ||
          '',
      }
    case 'steer/admitted':
      // Keep image-only steering searchable at its admission, not at the later application.
      return {
        role: 'steer',
        text: fact.text.trim()
          ? fact.text
          : fact.images?.map((image) => image.name ?? 'image').join(' ') ?? '',
      }
    case 'aside/admitted':
      return { role: 'aside', text: fact.text }
    case 'aside/end':
      return { role: 'aside-answer', text: fact.answer }
    case 'turn/end':
      return { role: 'assistant', text: fact.answer }
    case 'tool/request':
      return { role: 'assistant', text: fact.text }
    case 'steer/applied':
      return { role: 'assistant', text: fact.priorAnswer ?? '' }
  }
}

/** Walk backwards through a verified generation; entries within a page keep their commit order. */
export function openTextEventHistory(log: LogReader) {
  checkHeader(log)
  const raw = log.records(),
    records = journalFacts(raw, log.header().schema)
  // Native storage verified the hash chain. Verify the core transitions before exposing a page.
  // The immutable snapshot remains usable after the host releases its read handle.
  const { inputs, steering, asides } = replayTextHistory(records)
  const approvalVersions = new Map<number, number>()
  let policyRevision = 0
  for (const { fact, revision } of records) {
    if (fact.type === 'turn/start' || fact.type === 'turn/approval-policy') policyRevision = revision
    if (fact.type === 'tool/approval') approvalVersions.set(revision, policyRevision)
  }
  const digests = raw.map((record) => record.digest),
    headRevision = records.length
  const cursor = (revision: number) => revision + '.' + digests[revision]
  function boundaryOf(anchor: string, allowBirth = false) {
    const match = historyCursorPattern.exec(anchor)
    const boundary = match ? Number(match[1]) : NaN
    if (!match || !Number.isSafeInteger(boundary) || (!allowBirth && boundary === 0))
      throw Object.assign(Error('Invalid history cursor'), { code: 'INVALID_HISTORY_CURSOR' })
    if (digests[boundary] !== match[2])
      throw Object.assign(Error('The committed history no longer matches this cursor'), {
        code: 'STALE_HISTORY_CURSOR',
      })
    return boundary
  }
  function page({ limit = 50, before }: { limit?: number; before?: string } = {}) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256)
      throw Object.assign(new RangeError('Expected 1–256 events per page'), { code: 'INVALID_HISTORY_LIMIT' })
    let last = headRevision
    if (before !== undefined) {
      last = boundaryOf(before) - 1
    }
    const first = Math.max(1, last - limit + 1)
    const events = Object.freeze(records.slice(first - 1, last))
    return Object.freeze({
      headRevision,
      events,
      nextBefore: first > 1 ? cursor(first) : null,
    })
  }
  return Object.freeze({
    headRevision,
    hasToolApprovals: approvalVersions.size > 0,
    approvalRevisionAt: (revision: number) => approvalVersions.get(revision),
    inputs,
    ...(steering && { steering }),
    ...(asides && { asides }),
    page,
    birth: cursor(0),
    entryAt(revision: number) {
      if (!Number.isSafeInteger(revision) || revision < 1) return
      const record = records[revision - 1]
      const at = raw[revision]?.at
      if (record) return { record, anchor: cursor(revision), ...(at !== undefined && { at }) }
    },
    *passages() {
      for (let i = records.length - 1; i >= 0; i--) {
        const { revision, fact } = records[i]!
        const message = publicText(fact)
        if (message?.text) yield { ...message, revision, anchor: cursor(revision) }
      }
    },
    window(anchor: string, direction: 'around' | 'before' | 'after', limit = 64) {
      if (
        !['around', 'before', 'after'].includes(direction) ||
        !Number.isSafeInteger(limit) ||
        limit < 1 ||
        limit > 256
      )
        throw Object.assign(Error('Invalid history window'), { code: 'INVALID_HISTORY_WINDOW' })
      const revision = boundaryOf(anchor, true)
      let first: number, last: number
      if (direction === 'before') {
        last = revision - 1
        first = Math.max(1, last - limit + 1)
      } else {
        first =
          direction === 'after'
            ? revision + 1
            : Math.max(1, (revision || headRevision) - Math.floor(limit / 2))
        last = Math.min(headRevision, first + limit - 1)
        if (direction === 'around') first = Math.max(1, last - limit + 1)
      }
      const events = records.slice(first - 1, Math.max(0, last))
      return {
        revision,
        headRevision,
        events,
        previous: events.length && first > 1 ? cursor(first) : null,
        next: events.length && last < headRevision ? cursor(last) : null,
      }
    },
  })
}

/** A receipt is returned only after validating the entire committed prefix against the core state machine. */
export function findTextJournalInput(log: LogReader, inputId: string): InputState | undefined {
  checkHeader(log)
  // New IDs are the common case. The executing host validates the prefix when it opens its writer.
  // Skip decoding every tool batch a second time just to establish that no receipt can match.
  const candidate = log.records().some((record) =>
    record.ops.some((raw) => {
      const op = raw as { patch?: { neoTextFact?: { inputId?: unknown } } } | null
      return op?.patch?.neoTextFact?.inputId === inputId
    }),
  )
  if (!candidate) return undefined
  return replayTextHistory(readTextJournal(log)).inputs.find((input) => input.inputId === inputId)
}

/** Bind to an already acquired writer. The host keeps its original close responsibility. */
export function commitLogJournal(log: LogWriter): TurnJournal {
  checkHeader(log)
  if (log.mode !== 'write') throw new Error('An exclusive commit-log writer is required')
  const schema = log.header().schema,
    supportsToolFacts = schema === 2 || schema === 3 || schema === 4
  let listener: ((record: Committed) => void) | undefined
  return {
    sessionId: log.sessionId,
    supportsToolFacts,
    supportsResultContext: schema === 3 || schema === 4,
    supportsModelBindings: supportsToolFacts,
    supportsSteering: supportsToolFacts,
    supportsTurnOrigin: schema === 4,
    async read() {
      return readTextJournal(log)
    },
    subscribe(next) {
      if (dispatchers.has(log)) throw new Error('This writer already has a dispatcher')
      listener = next
      dispatchers.set(log, next)
      return () => {
        if (listener === next && dispatchers.get(log) === next) {
          listener = undefined
          dispatchers.delete(log)
        }
      }
    },
    async append(after, fact) {
      const owned = checkSchema(decodeTurnFact(fact), schema)
      const dispatcher = listener
      // Compare under the native writer's serialization, inside its append callback.
      const stored = await log.append(({ lastRecord }) => {
        if (!dispatcher || dispatchers.get(log) !== dispatcher)
          throw new Error('No active dispatcher owns this journal')
        if (lastRecord.seq !== after + 1)
          throw Object.assign(new Error('Text journal revision changed'), { code: 'REVISION_CONFLICT' })
        return { ops: [{ kind: 'meta', patch: { neoTextFact: owned } }] }
      })
      const receipt = fromRecord(stored, schema)
      const index = tracking.get(log)
      if (index?.valid) {
        if (stored.seq === index.base.length + index.tail.length + 1) index.tail.push(stored)
        else {
          const previous = index.tail.at(-1) ?? index.base.at(-1)
          const current = log.records()
          if (previous && current[previous.seq - 1]?.digest === previous.digest) {
            index.base = current
            index.tail = []
          } else index.valid = false
        }
      }
      listener?.(receipt)
      return receipt
    },
  }
}

export {
  copyCommitGeneration,
  type CommitBindingEdit,
  type CommitGenerationReceipt,
  type CommitGenerationStorage,
  type CopyCommitGenerationOptions,
} from './copy-generation.ts'
