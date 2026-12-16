import { Buffer } from 'node:buffer'
import { addAbortListener } from 'node:events'
import { canonicalJson, capturePrefix, capturePrevious, nonblank, sha256 } from './summary-source.ts'
import type { CompletedExchange, HistoryPrefixInput, HistorySummarySource } from './summary-source.ts'

export type {
  CompletedExchange,
  HistoryMessage,
  HistoryPrefixInput,
  HistorySummarySource,
  TurnBoundary,
} from './summary-source.ts'

type Awaitable<T> = T | PromiseLike<T>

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
  /** Historical JSON data carrying the full prefix or the prior summary and complete new exchanges. */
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

const incrementalRecipePrefix = 'history-summary/incremental-v1/'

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
  const { source, transcriptJson } = capturePrefix(options)
  return bindSummary(source, options, incremental ? undefined : transcriptJson)
}

/** Verify a prior checkpoint and prepare the complete exchanges after its cut. */
export function prepareIncrementalHistorySummary(
  options: IncrementalHistorySummaryOptions,
): PreparedIncrementalHistorySummary {
  validateRecipe(options)
  const { previous, maxSummaryBytes } = options
  if (!previous) throw new TypeError('Use prepareHistorySummary for the first summary.')

  const original = capturePrevious(previous, options)
  const candidate = JSON.parse(original.recordJson) as HistoricalSummary | null
  if (!candidate) throw new TypeError('Expected a previous summary record.')
  validateRecipe(candidate)
  const parent = bindSummary(original.source, candidate).restore(candidate)
  if (!parent) throw new TypeError('The previous summary does not match its original binding.')

  const target = original.extend()

  const recipeId =
    incrementalRecipePrefix + sha256(JSON.stringify([options.recipeId, parent.key, parent.recordSha256]))
  const transcriptJson = JSON.stringify({
    kind: 'historical-transcript-delta',
    version: 1,
    previous: { kind: parent.kind, text: parent.text },
    turns: target.turns,
  })
  const prepared = bindSummary(target.source, { recipeId, maxSummaryBytes }, transcriptJson)
  return Object.freeze({ ...prepared, recipeId, transcriptBytes: Buffer.byteLength(transcriptJson, 'utf8') })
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
