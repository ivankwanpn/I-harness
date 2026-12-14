import { createHash } from 'node:crypto'
import { assertContextRetry, isValidContextRetry } from './context-retry.ts'
import { observedInputTokens, readUsageReceipt, type UsageReceipt } from './index.ts'

export type GoalUsageCoordinate = Pick<
  UsageReceipt,
  'sessionId' | 'inputId' | 'start' | 'step' | 'purpose' | 'contextRetry'
>

export interface GoalUsageAttribution {
  readonly tokens: number | null
  readonly knownTokens: number
  readonly attempts: number
  readonly complete: boolean
  readonly expectedSteps: number
  readonly missing: number
  readonly partialAttempts: number
  readonly duplicates: number
  readonly observationId: string
}

export type GoalUsageAttributionErrorCode =
  | 'GOAL_USAGE_INVALID_COORDINATE'
  | 'GOAL_USAGE_CONFLICTING_RECEIPT'
  | 'GOAL_USAGE_OVERFLOW'

export class GoalUsageAttributionError extends Error {
  readonly code: GoalUsageAttributionErrorCode
  readonly coordinate: GoalUsageCoordinate | undefined

  constructor(code: GoalUsageAttributionErrorCode, message: string, coordinate?: GoalUsageCoordinate) {
    super(message)
    this.name = 'GoalUsageAttributionError'
    this.code = code
    this.coordinate = coordinate
  }
}

function coordinateKey(coordinate: GoalUsageCoordinate): string | undefined {
  if (!coordinate) return undefined
  const { sessionId, inputId, start, step, purpose, contextRetry } = coordinate
  if (
    typeof sessionId !== 'string' ||
    !sessionId ||
    typeof inputId !== 'string' ||
    !inputId ||
    !Number.isSafeInteger(start) ||
    start < 1 ||
    !Number.isSafeInteger(step) ||
    step < start ||
    !['turn', 'aside', 'review', 'summary'].includes(purpose)
  )
    return undefined
  const parts = [sessionId, inputId, start, step, purpose]
  if (contextRetry === 1) parts.push(contextRetry)
  return JSON.stringify(parts)
}

function receiptSignature(receipt: UsageReceipt): string {
  return JSON.stringify({
    outcome: receipt.outcome,
    model: receipt.model,
    protocol: receipt.protocol,
    profile: receipt.profile,
    ...(receipt.outcome === 'retry-pending' && { billingKind: receipt.billingKind }),
    attempts: Array.from(receipt.attempts, (usage) => [
      usage?.inputTokens,
      usage?.outputTokens,
      usage?.cacheReadTokens,
      usage?.cacheCreationTokens,
      usage?.inputTokenSemantics,
      usage?.measurementValidity,
    ]),
  })
}

function addTokens(left: number, right: number): number {
  const total = left + right
  if (!Number.isSafeInteger(total)) {
    throw new GoalUsageAttributionError('GOAL_USAGE_OVERFLOW', 'Goal usage exceeds the safe integer limit.')
  }
  return total
}

/** Only a terminal receipt closes a dispatched coordinate. Pending attempts still contribute known usage. */
export function goalUsageAttribution(
  expected: readonly GoalUsageCoordinate[],
  receipts: readonly UsageReceipt[],
): GoalUsageAttribution {
  const coordinates = new Set<string>()
  for (const coordinate of expected) {
    const key = coordinateKey(coordinate)
    if (key === undefined || !isValidContextRetry(coordinate.contextRetry, coordinate.purpose)) {
      throw new GoalUsageAttributionError(
        'GOAL_USAGE_INVALID_COORDINATE',
        'Invalid expected goal usage coordinate.',
      )
    }
    coordinates.add(key)
  }

  const matched = new Map<string, { receipt: UsageReceipt; signature: string }>()
  let duplicates = 0
  for (const receipt of receipts) {
    if (receipt) assertContextRetry(receipt.contextRetry, receipt.purpose)
    const key = coordinateKey(receipt)
    if (key === undefined || !coordinates.has(key)) continue

    const normalized = readUsageReceipt(receipt)
    const signature = receiptSignature(normalized)
    const previous = matched.get(key)
    if (previous) {
      if (previous.signature !== signature) {
        const { sessionId, inputId, start, step, purpose, contextRetry } = normalized
        throw new GoalUsageAttributionError(
          'GOAL_USAGE_CONFLICTING_RECEIPT',
          'Conflicting goal usage receipts share a coordinate.',
          { sessionId, inputId, start, step, purpose, ...(contextRetry === 1 && { contextRetry }) },
        )
      }
      duplicates++
    } else {
      matched.set(key, { receipt: normalized, signature })
    }
  }

  const observation = createHash('sha256').update('goal-usage:v1\n')
  let knownTokens = 0
  let attempts = 0
  let partialAttempts = 0
  let missing = coordinates.size
  for (const key of [...coordinates].sort()) {
    const match = matched.get(key)
    observation.update(JSON.stringify([key, match?.signature ?? null])).update('\n')
    if (!match) continue
    if (match.receipt.outcome !== 'retry-pending') missing--

    for (const usage of match.receipt.attempts) {
      attempts++
      if (!usage || usage.measurementValidity === 'invalid') {
        partialAttempts++
        continue
      }
      const input = observedInputTokens(usage)
      const output = usage.outputTokens
      if (input === undefined) {
        const { inputTokenSemantics, inputTokens, cacheCreationTokens, cacheReadTokens } = usage
        // The shared observer also returns undefined when normalization overflows.
        if (
          inputTokenSemantics === 'excludes-cache' &&
          inputTokens !== undefined &&
          cacheCreationTokens !== undefined
        ) {
          const miss = addTokens(inputTokens, cacheCreationTokens)
          if (cacheReadTokens !== undefined) addTokens(miss, cacheReadTokens)
        }
      } else {
        knownTokens = addTokens(knownTokens, input)
      }
      if (output !== undefined) knownTokens = addTokens(knownTokens, output)
      if (input === undefined || output === undefined) partialAttempts++
    }
  }

  const complete = missing === 0 && partialAttempts === 0
  return {
    tokens: complete ? knownTokens : null,
    knownTokens,
    attempts,
    complete,
    expectedSteps: coordinates.size,
    missing,
    partialAttempts,
    duplicates,
    observationId: `goal-usage:v1:${observation.digest('hex')}`,
  }
}
