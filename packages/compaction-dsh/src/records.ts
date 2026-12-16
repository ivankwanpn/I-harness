import { Buffer } from 'node:buffer'
import { addAbortListener } from 'node:events'
import { createHash } from 'node:crypto'
import { isProxy } from 'node:util/types'
import { nonblank, type MessageBoundary, type TurnBoundary } from './surface.ts'

/** Structural subset of Neo's public messages. The transcript retains their full JSON data. */
export type HistoryMessage =
  | {
      readonly role: 'user'
      readonly content: string
      readonly images?: readonly unknown[]
      readonly imageInputId?: string
      readonly imageDelivery?: 'reference'
      readonly source?: 'workspace' | 'turn-checkpoint'
    }
  | {
      readonly role: 'assistant'
      readonly content: string
      readonly toolCalls?: readonly {
        readonly id: string
        readonly name: string
        readonly argumentsJson: string
      }[]
    }
  | {
      readonly role: 'tool'
      readonly content: string
      readonly callId: string
      readonly isError?: boolean
      readonly errorCode?: string
    }

export interface CompletedExchange extends TurnBoundary {
  readonly admitted: number
  readonly start: number
  readonly revisions: readonly number[]
  readonly messages: readonly HistoryMessage[]
  /** Present when the prefix ends inside this turn at `through.messageIndex`. */
  readonly partial?: true
}

export interface HistoryPrefixInput {
  readonly sessionId: string
  /** Stable journal incarnation when the caller can reuse a session name. */
  readonly sessionBirth?: string
  /** Authoritative completed turns in conversation order, starting at the beginning. */
  readonly completed: readonly CompletedExchange[]
  /** Inclusive cut. Omit `messageIndex` to cover the whole target turn. */
  readonly through: MessageBoundary
}

export interface SourceTurnBoundary {
  readonly sourceSessionId: string
  readonly inputId: string
  readonly end: number
}

export interface SourceMessageBoundary extends SourceTurnBoundary {
  readonly messageIndex?: number
}

export interface HistorySummarySource {
  readonly sessionId: string
  readonly sessionBirth?: string
  readonly first: Readonly<SourceTurnBoundary>
  readonly through: Readonly<SourceMessageBoundary>
  readonly turnCount: number
  readonly messageCount: number
  readonly sha256: string
}

export interface HistorySummaryOptions extends HistoryPrefixInput {
  /** Caller-defined identity for the summarizer, model and prompt revision. */
  readonly recipeId: string
  /** Optional UTF-8 byte budget for the completed summary text. */
  readonly maxSummaryBytes?: number
}

export interface IncrementalHistorySummaryOptions extends HistorySummaryOptions {
  /** The loaded record and its authoritative original binding, including the verified cut. */
  readonly previous: HistoryPrefixInput & { readonly record: unknown }
}

export interface HistoricalSummary {
  readonly version: 1
  readonly kind: 'historical-model-summary'
  readonly key: string
  readonly source: HistorySummarySource
  readonly recipeId: string
  readonly maxSummaryBytes?: number
  readonly text: string
  readonly recordSha256: string
}

export interface RebindHistoricalSummaryOptions {
  readonly record: unknown
  readonly sessionId: string
  readonly oldBirth: string
  readonly newBirth: string
  readonly originalTurns: readonly CompletedExchange[]
  readonly relocatedTurns: readonly CompletedExchange[]
}

export interface HistoricalSummaryRebindReceipt {
  readonly original: Readonly<Pick<HistoricalSummary, 'key' | 'source' | 'recordSha256'>>
  readonly summary: HistoricalSummary
}

export interface SummarizationRequest {
  readonly source: HistorySummarySource
  readonly recipeId: string
  readonly maxSummaryBytes?: number
  /** Historical JSON data carrying the full prefix or the prior summary and new messages. */
  readonly transcriptJson: string
  readonly signal: AbortSignal
}

export type HistorySummarizer = (
  request: SummarizationRequest,
) => Awaitable<{ readonly complete: true; readonly text: string } | { readonly complete: false } | undefined>

export interface HistorySummaryCache {
  /** Return the stored JSON record, or undefined for a miss. */
  read(key: string, signal: AbortSignal): Awaitable<unknown>
  /**
   * Atomically check the captured prefix, caller ownership, cancellation
   * and the write condition. Return true after confirmed publication, or
   * false when the condition failed and this attempt made no write.
   */
  publishIfCurrent(record: HistoricalSummary, signal: AbortSignal): Awaitable<boolean>
}

export interface GenerateSummaryOptions {
  readonly summarize: HistorySummarizer
  readonly cache?: HistorySummaryCache
  readonly signal?: AbortSignal
}

export type HistorySummaryResult =
  | { readonly status: 'cached' | 'generated' | 'published'; readonly summary: HistoricalSummary }
  | { readonly status: 'incomplete'; readonly reason: 'generation' | 'empty' | 'budget' }
  | { readonly status: 'conflict'; readonly key: string }
  | { readonly status: 'publication-unknown'; readonly key: string; readonly cause: unknown }

export interface PreparedHistorySummary {
  readonly key: string
  readonly source: HistorySummarySource
  /** Exact immutable local summarizer input. Restored incremental recipes need their verified parent to expose it. No dispatch. */
  inspectInput(): string | undefined
  /** Validate an already-loaded JSON record. This method has no I/O ports. */
  restore(record: unknown): HistoricalSummary | undefined
  generate(options: GenerateSummaryOptions): Promise<HistorySummaryResult>
}

export interface PreparedIncrementalHistorySummary extends PreparedHistorySummary {
  /** Effective recipe ID binding the incremental format and the parent record. */
  readonly recipeId: string
  /** UTF-8 bytes of the exact transcriptJson supplied on a generation attempt. */
  readonly transcriptBytes: number
}

type Awaitable<T> = T | PromiseLike<T>

const incrementalRecipePrefix = 'history-summary/incremental-v1/'

export const sha256 = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')

function ownData(object: object, key: string) {
  const property = Object.getOwnPropertyDescriptor(object, key)
  if (!property || !('value' in property)) throw new TypeError('History must contain plain JSON data.')
  return property.value as unknown
}

// Copy enumerable JSON fields in stable key order. Optional undefined object
// fields have the same representation after a JSON round trip. Never call toJSON.
function copyData(value: unknown, ancestors: Set<object>, onProxy?: () => void): unknown {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value !== 'object' || ancestors.has(value))
    throw new TypeError('History must be acyclic JSON data.')
  if (onProxy && isProxy(value)) onProxy()
  ancestors.add(value)
  let copy: unknown
  if (Array.isArray(value)) {
    const items = []
    for (let i = 0; i < value.length; i++) items.push(copyData(ownData(value, String(i)), ancestors, onProxy))
    copy = items
  } else {
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null)
      throw new TypeError('Expected a plain JSON object.')
    const fields: Record<string, unknown> = Object.create(null)
    for (const key of Object.keys(value).sort()) {
      const field = ownData(value, key)
      if (field !== undefined) fields[key] = copyData(field, ancestors, onProxy)
    }
    copy = fields
  }
  ancestors.delete(value)
  return copy
}

export const canonicalJson = (value: unknown, onProxy?: () => void): string =>
  JSON.stringify(copyData(value, new Set(), onProxy))

const integer = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value)

const revision = (value: unknown): value is number => integer(value) && value > 0

function validateExchange(turn: CompletedExchange, partial = false) {
  const { messages, revisions, admitted, start, end } = turn
  const final = Array.isArray(messages) ? messages.at(-1) : undefined
  // Applied steering can put a lower revision after a higher one. Each
  // interior message still has its own revision between start and end.
  if (
    !nonblank(turn.inputId) ||
    !revision(admitted) ||
    !revision(start) ||
    !revision(end) ||
    admitted >= start ||
    start >= end ||
    !Array.isArray(messages) ||
    messages.length < (partial ? 1 : 2) ||
    !Array.isArray(revisions) ||
    revisions.length !== messages.length ||
    revisions[0] !== admitted ||
    (partial
      ? revisions.some(
          (r, i) => !revision(r) || (i > 0 && (r <= start || r >= end)),
        )
      : revisions.at(-1) !== end ||
        revisions.some(
          (r, i) => !revision(r) || (i > 0 && i < revisions.length - 1 && (r <= start || r >= end)),
        )) ||
    new Set(revisions).size !== revisions.length ||
    messages[0]?.role !== 'user' ||
    (!partial && (final?.role !== 'assistant' || (final.toolCalls?.length ?? 0) > 0))
  )
    throw new TypeError('Expected a completed exchange with its original message revisions.')

  const pending = new Set<string>()
  for (const message of messages) {
    if (!message || typeof message.content !== 'string')
      throw new TypeError('Expected public message content.')
    if (message.role === 'tool') {
      if ('toolCalls' in message || !pending.delete(message.callId))
        throw new TypeError('Unmatched tool result.')
      continue
    }
    if (pending.size) throw new TypeError('A tool request is missing a result.')
    if ('callId' in message || (message.role !== 'assistant' && message.role !== 'user'))
      throw new TypeError('Unexpected history message role or call ID.')
    if (!('toolCalls' in message)) continue
    if (message.role !== 'assistant' || !Array.isArray(message.toolCalls) || !message.toolCalls.length)
      throw new TypeError('Expected an assistant tool request.')
    for (const call of message.toolCalls) {
      if (
        !call ||
        !nonblank(call.id) ||
        !nonblank(call.name) ||
        typeof call.argumentsJson !== 'string' ||
        pending.has(call.id)
      )
        throw new TypeError('Invalid or duplicate tool call within one request.')
      pending.add(call.id)
    }
  }
  if (pending.size) throw new TypeError('The completed boundary still has unanswered tool calls.')
}

interface CapturedTurns {
  owner: { readonly sessionId: string; readonly sessionBirth?: string }
  turns: CompletedExchange[]
  bounds: Omit<HistorySummarySource, 'sha256'>
}

function validateThrough(through: MessageBoundary, sessionId: string) {
  if (!through || typeof through !== 'object') throw new TypeError('Expected a message boundary.')
  const targetInput = ownData(through, 'inputId')
  const targetEnd = ownData(through, 'end')
  const targetOwner = Object.hasOwn(through, 'sourceSessionId')
    ? ownData(through, 'sourceSessionId')
    : sessionId
  const targetMessageIndex = Object.hasOwn(through, 'messageIndex')
    ? ownData(through, 'messageIndex')
    : undefined
  if (!nonblank(targetInput) || !revision(targetEnd) || !nonblank(targetOwner))
    throw new TypeError('Expected a source session, input ID and completed end revision.')
  if (targetMessageIndex !== undefined && (!integer(targetMessageIndex) || targetMessageIndex < 0))
    throw new TypeError('Expected a non-negative boundary message index.')
  return {
    targetOwner: targetOwner as string,
    targetInput: targetInput as string,
    targetEnd: targetEnd as number,
    targetMessageIndex: targetMessageIndex as number | undefined,
  }
}

function captureTurns(
  owner: { readonly sessionId: string; readonly sessionBirth?: string },
  completed: readonly CompletedExchange[],
  target: ReturnType<typeof validateThrough>,
): CapturedTurns {
  if (!nonblank(owner.sessionId) || (owner.sessionBirth !== undefined && !nonblank(owner.sessionBirth)))
    throw new TypeError('Expected a session and an optional stable birth digest.')
  if (!Array.isArray(completed)) throw new TypeError('Expected completed turns.')

  const priorEnds = new Map<string, number>()
  const turns: CompletedExchange[] = []
  let first: SourceTurnBoundary | undefined
  let messageCount = 0
  for (let i = 0; i < completed.length; i++) {
    const copied = copyData(ownData(completed, String(i)), new Set()) as CompletedExchange
    if (!copied || typeof copied !== 'object') throw new TypeError('Expected a completed exchange.')
    const origin = copied.sourceSessionId === undefined ? owner.sessionId : copied.sourceSessionId
    if (!nonblank(origin)) throw new TypeError('Expected a source session ID.')
    validateExchange(copied)
    if (copied.start <= (priorEnds.get(origin) ?? 0))
      throw new TypeError('Completed exchanges overlap or are unordered.')
    priorEnds.set(origin, copied.end)
    const boundary = { sourceSessionId: origin, inputId: copied.inputId, end: copied.end }
    first ??= boundary
    const matches =
      origin === target.targetOwner &&
      copied.inputId === target.targetInput &&
      copied.end === target.targetEnd
    if (!matches) {
      turns.push({ sourceSessionId: origin, ...copied })
      messageCount += copied.messages.length
      continue
    }
    const lastIndex = copied.messages.length - 1
    const index = target.targetMessageIndex ?? lastIndex
    if (index > lastIndex)
      throw new RangeError('The boundary message index is outside the completed turn.')
    if (index === lastIndex) {
      turns.push({ sourceSessionId: origin, ...copied })
      messageCount += copied.messages.length
    } else {
      const partial = {
        ...copied,
        messages: copied.messages.slice(0, index + 1),
        revisions: copied.revisions.slice(0, index + 1),
        partial: true as const,
      }
      validateExchange(partial, true)
      turns.push({ sourceSessionId: origin, ...partial })
      messageCount += index + 1
    }
    const through: SourceMessageBoundary = Object.freeze({
      sourceSessionId: origin,
      inputId: copied.inputId,
      end: copied.end,
      ...(index === lastIndex ? {} : { messageIndex: index }),
    })
    return {
      owner,
      turns,
      bounds: {
        ...owner,
        first: Object.freeze(first),
        through,
        turnCount: i + 1,
        messageCount,
      },
    }
  }
  throw new RangeError('The requested completed-message boundary is absent from this history.')
}

function transcript(
  owner: { readonly sessionId: string; readonly sessionBirth?: string },
  turns: readonly CompletedExchange[],
) {
  return JSON.stringify({ kind: 'historical-transcript', version: 1, ...owner, turns })
}

/**
 * Capture the exact completed prefix ending at `through`. A partial boundary
 * includes only messages 0..messageIndex of its target turn and marks that
 * transcript turn `partial`.
 */
export function capturePrefix(input: HistoryPrefixInput) {
  if (!input || typeof input !== 'object') throw new TypeError('Expected a summary prefix input.')
  const { sessionId, sessionBirth, completed, through } = input
  const target = validateThrough(through, sessionId)
  const owner = { sessionId, ...(sessionBirth !== undefined && { sessionBirth }) }
  const captured = captureTurns(owner, completed, target)
  const transcriptJson = transcript(owner, captured.turns)
  return {
    source: Object.freeze({ ...captured.bounds, sha256: sha256(transcriptJson) }),
    transcriptJson,
    turns: captured.turns,
  }
}

function transcriptMessages(transcriptJson: string): readonly HistoryMessage[] {
  const parsed = JSON.parse(transcriptJson) as { readonly turns?: readonly CompletedExchange[] }
  if (!Array.isArray(parsed.turns)) throw new TypeError('Expected summary transcript turns.')
  return parsed.turns.flatMap((turn) => turn.messages)
}

function makeRecord({
  key,
  source,
  recipeId,
  maxSummaryBytes,
  text,
}: Omit<HistoricalSummary, 'kind' | 'version' | 'recordSha256'>): HistoricalSummary {
  return Object.freeze({
    kind: 'historical-model-summary',
    version: 1,
    key,
    source,
    recipeId,
    ...(maxSummaryBytes !== undefined && { maxSummaryBytes }),
    text,
    recordSha256: sha256(JSON.stringify([key, text])),
  })
}

// Detach on cancellation even when an adapter returns late. Promise.race still
// observes a late rejection. The caller's signal also reaches the adapter.
async function observe<T>(signal: AbortSignal, call: () => Awaitable<T>): Promise<T> {
  signal.throwIfAborted()
  let subscription: ReturnType<typeof addAbortListener> | undefined
  const cancelled = new Promise<never>((_, reject) => {
    subscription = addAbortListener(signal, () => reject(signal.reason))
  })
  try {
    const work = new Promise<T>((resolve) => resolve(call()))
    return await Promise.race([work, cancelled])
  } finally {
    subscription?.[Symbol.dispose]()
  }
}

type SummaryRecipe = Pick<HistorySummaryOptions, 'recipeId' | 'maxSummaryBytes'>

function validateRecipe({ recipeId, maxSummaryBytes }: SummaryRecipe) {
  if (!nonblank(recipeId)) throw new TypeError('Expected a stable summarizer recipe ID.')
  if (maxSummaryBytes !== undefined && (!Number.isSafeInteger(maxSummaryBytes) || maxSummaryBytes < 0))
    throw new RangeError('A summary byte budget must be a non-negative safe integer.')
}

export function prepareHistorySummary(options: HistorySummaryOptions): PreparedHistorySummary {
  validateRecipe(options)
  const { recipeId } = options
  const incremental =
    recipeId.startsWith(incrementalRecipePrefix) &&
    /^[0-9a-f]{64}$/.test(recipeId.slice(incrementalRecipePrefix.length))
  const capture = capturePrefix(options)
  return bindSummary(capture.source, options, incremental ? undefined : capture.transcriptJson)
}

/** Verify a prior checkpoint and prepare the complete messages after its cut. */
export function prepareIncrementalHistorySummary(
  options: IncrementalHistorySummaryOptions,
): PreparedIncrementalHistorySummary {
  validateRecipe(options)
  const { previous, maxSummaryBytes } = options
  if (!previous) throw new TypeError('Use prepareHistorySummary for the first summary.')

  const recordJson = canonicalJson(previous.record)
  const candidate = JSON.parse(recordJson) as HistoricalSummary | null
  if (!candidate) throw new TypeError('Expected a previous summary record.')
  validateRecipe(candidate)

  const parentCapture = capturePrefix({
    sessionId: previous.sessionId,
    ...(previous.sessionBirth !== undefined && { sessionBirth: previous.sessionBirth }),
    completed: previous.completed,
    through: previous.through,
  })
  const parent = bindSummary(parentCapture.source, {
    recipeId: candidate.recipeId,
    ...(candidate.maxSummaryBytes !== undefined && { maxSummaryBytes: candidate.maxSummaryBytes }),
  }).restore(candidate)
  if (!parent) throw new TypeError('The previous summary does not match its original binding.')

  const sameSession = options.sessionId === previous.sessionId
  if (sameSession && options.sessionBirth !== previous.sessionBirth)
    throw new TypeError('Rebind the previous summary before continuing the same session under a new birth.')
  const target = capturePrefix(options)
  if (target.source.messageCount <= parent.source.messageCount)
    throw new RangeError('The incremental boundary must advance beyond the previous cut.')
  const parentMessages = transcriptMessages(parentCapture.transcriptJson)
  const targetMessages = transcriptMessages(target.transcriptJson)
  if (
    canonicalJson(targetMessages.slice(0, parent.source.messageCount)) !==
    canonicalJson(parentMessages)
  )
    throw new TypeError('The target history must preserve the previous completed prefix.')
  if (
    !target.source.first ||
    target.source.first.inputId !== parent.source.first.inputId ||
    target.source.first.end !== parent.source.first.end
  )
    throw new TypeError('The target history must preserve the previous completed prefix.')

  const recipeId =
    incrementalRecipePrefix + sha256(JSON.stringify([options.recipeId, parent.key, parent.recordSha256]))
  const transcriptJson = JSON.stringify({
    kind: 'historical-transcript-delta',
    version: 2,
    previous: { kind: parent.kind, text: parent.text },
    messages: targetMessages.slice(parent.source.messageCount),
  })
  const prepared = bindSummary(target.source, { recipeId, ...(maxSummaryBytes !== undefined && { maxSummaryBytes }) }, transcriptJson)
  return Object.freeze({
    ...prepared,
    recipeId,
    transcriptBytes: Buffer.byteLength(transcriptJson, 'utf8'),
  })
}

function bindSummary(
  source: HistorySummarySource,
  { recipeId, maxSummaryBytes }: SummaryRecipe,
  transcriptJson?: string,
): PreparedHistorySummary {
  const key =
    'history-summary/v1/' + sha256(JSON.stringify([source.sha256, recipeId, maxSummaryBytes ?? null]))
  const provenance = { source, recipeId, ...(maxSummaryBytes !== undefined && { maxSummaryBytes }) }

  const fits = (text: string) =>
    maxSummaryBytes === undefined || Buffer.byteLength(text, 'utf8') <= maxSummaryBytes

  function restore(candidate: unknown): HistoricalSummary | undefined {
    if (!candidate || typeof candidate !== 'object') return
    try {
      if (Object.getOwnPropertyDescriptor(candidate, 'key')?.value !== key) return
      const text: unknown = Object.getOwnPropertyDescriptor(candidate, 'text')?.value
      if (!nonblank(text) || !fits(text)) return
      const expected = makeRecord({ key, ...provenance, text })
      if (canonicalJson(candidate) === canonicalJson(expected)) return expected
    } catch {
      // Non-JSON or malformed cache data cannot supply historical context.
    }
  }

  async function generate({
    summarize,
    cache,
    signal = new AbortController().signal,
  }: GenerateSummaryOptions): Promise<HistorySummaryResult> {
    signal.throwIfAborted()
    if (maxSummaryBytes === 0) return { status: 'incomplete', reason: 'budget' }
    if (cache) {
      const saved = await observe(signal, () => cache.read(key, signal))
      signal.throwIfAborted()
      const hit = restore(saved)
      signal.throwIfAborted()
      if (hit) return { status: 'cached', summary: hit }
    }
    if (transcriptJson === undefined)
      throw new TypeError('Use prepareIncrementalHistorySummary to generate a missing incremental record.')
    const request: SummarizationRequest = Object.freeze({ ...provenance, transcriptJson, signal })
    const draft = await observe(signal, () => summarize(request))
    signal.throwIfAborted()
    if (draft?.complete !== true) return { status: 'incomplete', reason: 'generation' }
    const text = draft.text
    if (!nonblank(text)) return { status: 'incomplete', reason: 'empty' }
    if (!fits(text)) return { status: 'incomplete', reason: 'budget' }
    const summary = makeRecord({ key, ...provenance, text })
    signal.throwIfAborted()
    if (!cache) return { status: 'generated', summary }

    // After the call starts only an acknowledgement establishes whether it wrote.
    try {
      const published = await observe(signal, () => cache.publishIfCurrent(summary, signal))
      if (published === true) return { status: 'published', summary }
      if (published === false) return { status: 'conflict', key }
      throw new TypeError('Expected an explicit conditional publication acknowledgement.')
    } catch (cause) {
      return { status: 'publication-unknown', key, cause }
    }
  }

  return Object.freeze({ key, source, inspectInput: () => transcriptJson, restore, generate })
}

/** Rebind an already-loaded summary between births of the same verified completed history. */
export function rebindHistoricalSummary({
  record,
  sessionId,
  oldBirth,
  newBirth,
  originalTurns,
  relocatedTurns,
}: RebindHistoricalSummaryOptions): HistoricalSummaryRebindReceipt | undefined {
  if (!nonblank(oldBirth) || !nonblank(newBirth) || oldBirth === newBirth) return

  try {
    // Use the same snapshot for comparison and preparation, including the suffix.
    const projection = canonicalJson(originalTurns)
    const completed = JSON.parse(projection) as readonly CompletedExchange[]

    // Treat the candidate's cut and recipe as untrusted until restore checks the full binding.
    const candidate = JSON.parse(canonicalJson(record)) as HistoricalSummary
    const { recipeId, maxSummaryBytes } = candidate
    const { through } = candidate.source
    const options = { sessionId, completed, through, recipeId, maxSummaryBytes }
    const original = prepareHistorySummary({ ...options, sessionBirth: oldBirth }).restore(candidate)
    if (!original || projection !== canonicalJson(relocatedTurns)) return

    const relocated = prepareHistorySummary({ ...options, sessionBirth: newBirth })
    return Object.freeze({
      original: Object.freeze({ key: original.key, source: original.source, recordSha256: original.recordSha256 }),
      summary: makeRecord({
        key: relocated.key,
        source: relocated.source,
        recipeId,
        maxSummaryBytes,
        text: original.text,
      }),
    })
  } catch {
    // Malformed data or an absent boundary cannot establish continuity.
  }
}
