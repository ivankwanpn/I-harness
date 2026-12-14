import { createUsageSummary, readUsageReceipt, type ModelUsageSummary, type UsageReceipt } from './index.ts'

export interface UsageDetailMetrics {
  readonly input: number | null
  readonly cacheRead: number | null
  readonly cacheMiss: number | null
  readonly cacheWrite: number | null
  readonly output: number | null
  readonly total: number | null
}

export interface UsageAttemptDetail extends UsageDetailMetrics {
  readonly attempt: number
  readonly state: 'complete' | 'partial' | 'missing' | 'invalid'
}

export interface UsageReceiptDetail {
  readonly inputId: UsageReceipt['inputId']
  readonly start: UsageReceipt['start']
  readonly step: UsageReceipt['step']
  readonly purpose: UsageReceipt['purpose']
  readonly contextRetry?: UsageReceipt['contextRetry']
  readonly outcome: UsageReceipt['outcome']
  readonly model: string | null
  readonly profile: string | null
  readonly protocol: string | null
  /** Sums of the available observations. A total requires paired input and output per attempt. */
  readonly totals: UsageDetailMetrics
  /** Number of attempt reports per metric, including reports whose sum exceeds the safe integer range. */
  readonly coverage: Readonly<Record<keyof UsageDetailMetrics, number>>
  readonly attempts: readonly UsageAttemptDetail[]
}

function summarize(receipt: UsageReceipt): ModelUsageSummary {
  const summary = createUsageSummary()
  summary.add(receipt)
  return summary.snapshot()
}

function metrics(summary: ModelUsageSummary): UsageDetailMetrics {
  return {
    input: summary.knownInputTokens,
    cacheRead: summary.cacheReadTokens,
    cacheMiss: summary.cacheMissTokens,
    cacheWrite: summary.cacheWriteTokens,
    output: summary.outputTokens,
    total: summary.totalTokens,
  }
}

function attemptState(
  usage: UsageReceipt['attempts'][number],
  summary: ModelUsageSummary,
): UsageAttemptDetail['state'] {
  if (summary.invalidAttempts) return 'invalid'
  if (summary.totalReports) return summary.totalTokens === null ? 'invalid' : 'complete'
  if (
    usage.inputTokens !== undefined ||
    usage.cacheReadTokens !== undefined ||
    usage.cacheCreationTokens !== undefined ||
    usage.outputTokens !== undefined
  )
    return 'partial'
  return 'missing'
}

/** Describes one request and each physical attempt using the package's standard usage accounting. */
export function describeUsageReceipt(receipt: UsageReceipt): UsageReceiptDetail {
  const request = readUsageReceipt(receipt)
  const summary = summarize(request)
  const { inputId, start, step, purpose, contextRetry, outcome, model, profile, protocol } = request

  return {
    inputId,
    start,
    step,
    purpose,
    ...(contextRetry === 1 && { contextRetry }),
    outcome,
    model: model ?? null,
    profile: profile ?? null,
    protocol: protocol ?? null,
    totals: metrics(summary),
    coverage: {
      input: summary.inputReports,
      cacheRead: summary.cacheReadReports,
      cacheMiss: summary.cacheMissReports,
      cacheWrite: summary.cacheWriteReports,
      output: summary.outputReports,
      total: summary.totalReports,
    },
    attempts: request.attempts.map((usage, index) => {
      const single = summarize({ ...request, attempts: [usage] })
      return { attempt: index + 1, ...metrics(single), state: attemptState(usage, single) }
    }),
  }
}
