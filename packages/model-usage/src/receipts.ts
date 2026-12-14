import type { ModelTokenUsage } from '@ih-neo/contracts'
import { assertContextRetry } from './context-retry.ts'
import { readInputComparison, type InputComparison } from './input-comparison.ts'

type Counts = { -readonly [K in keyof ModelTokenUsage]: ModelTokenUsage[K] }
const fields = ['inputTokens', 'outputTokens', 'cacheReadTokens', 'cacheCreationTokens'] as const
export const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

/** One provider may send cumulative or split updates for the same attempt. Never sum those updates. */
export function mergeModelUsage(
  previous: ModelTokenUsage = {},
  report: ModelTokenUsage = {},
): ModelTokenUsage {
  const result: Counts = { ...previous }
  if (!report || typeof report !== 'object') return { ...result, measurementValidity: 'invalid' }
  if (report.measurementValidity === 'invalid') result.measurementValidity = 'invalid'
  for (const field of fields) {
    const v = report[field]
    if (v === undefined) continue
    if (!count(v)) {
      result.measurementValidity = 'invalid'
      continue
    }
    if (previous[field] !== undefined && v < previous[field]!) result.measurementValidity = 'invalid'
    result[field] = v
  }
  const semantics = report.inputTokenSemantics
  if (semantics !== undefined) {
    if (
      !['includes-cache', 'excludes-cache'].includes(semantics) ||
      (previous.inputTokenSemantics && previous.inputTokenSemantics !== semantics)
    )
      result.measurementValidity = 'invalid'
    else result.inputTokenSemantics = semantics
  }
  return Object.freeze(result)
}

export interface UsageReceipt {
  readonly version: 1
  readonly sessionId: string
  readonly inputId: string
  readonly start: number
  readonly step: number
  readonly purpose: 'turn' | 'aside' | 'review' | 'summary'
  /** A separately issued turn request after confirmed input overflow at this step. */
  readonly contextRetry?: 1
  /** A retry-pending projection covers only the confirmed prefix, never the final outcome. */
  readonly outcome: 'end' | 'tools' | 'failed' | 'stopped' | 'retry-pending'
  readonly model?: string
  readonly protocol?: string
  readonly profile?: string | null
  /** Host-confirmed subscription billing for the dispatched step. Absence leaves billing unspecified. */
  readonly billingKind?: 'subscription'
  readonly attempts: readonly ModelTokenUsage[]
  /** Optional local comparison of selected public Neo inputs. It is independent of provider billing. */
  readonly inputComparison?: InputComparison
}

type UsageIdentity = Omit<UsageReceipt, 'outcome' | 'attempts' | 'inputComparison'>

/** One observed attempt in a pending prefix, normally sealed before the retry delay. */
export type RetryUsage = UsageIdentity & {
  readonly attempt: number
  readonly usage: ModelTokenUsage
}

export function usageId({
  inputId,
  start,
  step,
  purpose,
  contextRetry,
}: Pick<UsageReceipt, 'inputId' | 'start' | 'step' | 'purpose' | 'contextRetry'>): string {
  assertContextRetry(contextRetry, purpose)
  const coordinate = [inputId, start, step, purpose]
  if (contextRetry === 1) coordinate.push(contextRetry)
  return JSON.stringify(coordinate)
}

/** Optional evidence must be explicit data, independent of accessors and prototypes. */
export function ownBillingKind(source: object): unknown {
  try {
    const field = Object.getOwnPropertyDescriptor(source, 'billingKind')
    return field && Object.hasOwn(field, 'value') ? field.value : undefined
  } catch {
    return undefined
  }
}

function invalidUsageReceipt() {
  return Object.assign(Error('Invalid model usage receipt.'), { code: 'MODEL_USAGE_INVALID' })
}

function readIdentity(value: UsageIdentity) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidUsageReceipt()
  const { version, sessionId, inputId, start, step, purpose, contextRetry, model, profile, protocol } = value
  if (
    version !== 1 ||
    typeof sessionId !== 'string' ||
    !sessionId ||
    typeof inputId !== 'string' ||
    !inputId ||
    !count(start) ||
    start === 0 ||
    !count(step) ||
    step < start ||
    !['turn', 'aside', 'review', 'summary'].includes(purpose) ||
    (model !== undefined && typeof model !== 'string') ||
    (protocol !== undefined && typeof protocol !== 'string') ||
    (profile != null && typeof profile !== 'string')
  )
    throw invalidUsageReceipt()
  assertContextRetry(contextRetry, purpose)
  const billingKind = ownBillingKind(value)
  return {
    coordinate: {
      version,
      sessionId,
      inputId,
      start,
      step,
      purpose,
      ...(contextRetry === 1 && { contextRetry }),
    },
    route: {
      ...(model !== undefined && { model }),
      ...(protocol !== undefined && { protocol }),
      ...(profile !== undefined && { profile }),
      ...(billingKind === 'subscription' && { billingKind: 'subscription' as const }),
    },
  }
}

export function sameAttempt(a: ModelTokenUsage, b: ModelTokenUsage) {
  return (
    fields.every((field) => a[field] === b[field]) &&
    a.inputTokenSemantics === b.inputTokenSemantics &&
    a.measurementValidity === b.measurementValidity
  )
}

function readAttempt(value: ModelTokenUsage | undefined, confirmed: boolean) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidUsageReceipt()
  const usage = mergeModelUsage({}, value)
  // Ordinary receipts keep invalid counters marked. Confirmed evidence must already be normalized.
  if (confirmed && !sameAttempt(value, usage)) throw invalidUsageReceipt()
  return usage
}

// Only the deeply frozen projections produced here can skip revalidation on the next journal entry.
// The weak set retains neither the projection nor its predecessors.
const projections = new WeakSet<UsageReceipt>()

function readReceipt(value: UsageReceipt, confirmed: number): UsageReceipt {
  if (projections.has(value)) return value
  const { coordinate, route } = readIdentity(value)
  const { outcome } = value
  if (!['end', 'tools', 'failed', 'stopped', 'retry-pending'].includes(outcome)) throw invalidUsageReceipt()
  const source = value.attempts
  const length = Array.isArray(source) ? source.length : 0
  if (!length) throw invalidUsageReceipt()
  const pending = outcome === 'retry-pending'
  const comparison = pending ? undefined : readInputComparison(value.inputComparison, coordinate)
  // A missing index is a malformed receipt. An explicit {} is a valid unreported attempt.
  const attempts: ModelTokenUsage[] = []
  for (let index = 0; index < length; index++) {
    if (!Object.hasOwn(source, index)) throw invalidUsageReceipt()
    attempts.push(readAttempt(source[index], pending || index < confirmed))
  }
  return Object.freeze({
    ...coordinate,
    outcome,
    ...route,
    ...(comparison && { inputComparison: comparison }),
    attempts: Object.freeze(attempts),
  })
}

export function readUsageReceipt(value: UsageReceipt): UsageReceipt {
  return readReceipt(value, 0)
}

function readRetryEntry(raw: RetryUsage) {
  const { coordinate, route } = readIdentity(raw)
  const { attempt } = raw
  if (!count(attempt) || attempt === 0) throw invalidUsageReceipt()
  return { coordinate, route, attempt, usage: readAttempt(raw.usage, true) }
}

export function readRetryUsage(raw: RetryUsage): RetryUsage {
  const { coordinate, route, attempt, usage } = readRetryEntry(raw)
  return Object.freeze({ ...coordinate, ...route, attempt, usage })
}

function assertSameRequest(pending: UsageReceipt, next: UsageIdentity) {
  if (
    pending.outcome !== 'retry-pending' ||
    pending.sessionId !== next.sessionId ||
    usageId(pending) !== usageId(next) ||
    pending.profile !== next.profile ||
    pending.protocol !== next.protocol ||
    pending.model !== next.model ||
    pending.billingKind !== next.billingKind
  )
    throw invalidUsageReceipt()
}

/** Fold a single journal entry into the current projection. Only the latest entry can be replayed. */
export function extendRetryUsage(previous: UsageReceipt | undefined, raw: RetryUsage): UsageReceipt {
  const { coordinate, route, attempt, usage } = readRetryEntry(raw)
  const pending = previous === undefined ? undefined : readUsageReceipt(previous)
  const attempts = pending?.attempts ?? []
  if (pending) {
    assertSameRequest(pending, { ...coordinate, ...route })
    if (attempt === attempts.length && sameAttempt(attempts[attempt - 1]!, usage)) return pending
  }
  if (attempt !== attempts.length + 1) throw invalidUsageReceipt()
  const projection: UsageReceipt = Object.freeze({
    ...coordinate,
    outcome: 'retry-pending',
    ...route,
    attempts: Object.freeze([...attempts, usage]),
  })
  projections.add(projection)
  return projection
}

/** A final receipt replaces the projection only after every observed attempt is accounted for. */
export function assertRetryPrefix(pending: UsageReceipt, terminal: UsageReceipt): void {
  const prefix = readUsageReceipt(pending)
  const final = readReceipt(terminal, prefix.attempts.length)
  assertSameRequest(prefix, final)
  const successful = final.outcome === 'end' || final.outcome === 'tools'
  if (
    final.outcome === 'retry-pending' ||
    final.attempts.length < prefix.attempts.length ||
    (successful && final.attempts.length === prefix.attempts.length) ||
    prefix.attempts.some((usage, index) => !sameAttempt(usage, final.attempts[index]!))
  )
    throw invalidUsageReceipt()
}
