import {
  readInputComparison,
  type InputComparison,
  type InputComparisonCheckpoint,
  type InputCoordinate,
} from './input-comparison.ts'
import type { UsageReceiptDetail } from './request-detail.ts'

export type ProviderCacheStatus =
  | 'unknown'
  | 'invalid'
  | 'partial'
  | 'no-input'
  | 'no-hit'
  | 'partial-hit'
  | 'all-hit'

export type LocalPrefixStatus = 'unknown' | 'same' | 'append' | 'shorter' | 'diverged'
export type CacheInputComponent = 'instructions' | 'tools' | 'messages' | 'route'

export interface CacheEvidence {
  readonly provider: {
    readonly status: ProviderCacheStatus
    readonly input: number | null
    readonly cacheRead: number | null
    readonly cacheMiss: number | null
    readonly hitRate: number | null
  }
  readonly local: {
    readonly prefix: LocalPrefixStatus
    readonly changed: readonly CacheInputComponent[]
    readonly route: 'same' | 'changed' | 'unknown'
    /** Count of equal leading messages in the selected local inputs. */
    readonly stableEqualParts?: number
    readonly previousMessages?: number
    /** Previous dispatch in a comparison involving a context recovery. */
    readonly previous?: InputCoordinate
    readonly checkpoint?: InputComparisonCheckpoint
  }
}

const cacheMetrics = ['input', 'cacheRead', 'cacheMiss'] as const

function describeProvider({ totals, coverage, attempts }: UsageReceiptDetail): CacheEvidence['provider'] {
  const { input, cacheRead, cacheMiss } = totals
  const observed = { input, cacheRead, cacheMiss, hitRate: null }
  const invalid =
    attempts.some(({ state }) => state === 'invalid') ||
    cacheMetrics.some((metric) => coverage[metric] > 0 && totals[metric] === null)
  if (invalid) return { ...observed, status: 'invalid' }

  if (cacheMetrics.every((metric) => coverage[metric] === 0)) return { ...observed, status: 'unknown' }

  if (
    input === null ||
    cacheRead === null ||
    cacheMiss === null ||
    cacheMetrics.some((metric) => coverage[metric] !== attempts.length)
  )
    return { ...observed, status: 'partial' }

  if (input - cacheRead !== cacheMiss) return { ...observed, status: 'invalid' }
  if (input === 0) return { ...observed, status: 'no-input' }

  const status = cacheRead === 0 ? 'no-hit' : cacheMiss === 0 ? 'all-hit' : 'partial-hit'
  return { ...observed, status, hitRate: cacheRead / input }
}

function describeLocal(
  detail: UsageReceiptDetail,
  value: InputComparison | undefined,
): CacheEvidence['local'] {
  const comparison = readInputComparison(value, detail)
  const checkpoint = comparison?.checkpoint ? { checkpoint: comparison.checkpoint } : {}
  if (!comparison?.previous) return { prefix: 'unknown', changed: [], route: 'unknown', ...checkpoint }

  const { messages, previous, previousMessages, commonMessages, instructionsChanged, toolsChanged, route } =
    comparison
  const changed: CacheInputComponent[] = []
  if (instructionsChanged) changed.push('instructions')
  if (toolsChanged) changed.push('tools')
  if (commonMessages < Math.min(messages, previousMessages)) changed.push('messages')

  let prefix: LocalPrefixStatus = 'same'
  if (changed.length > 0) prefix = 'diverged'
  else if (messages > previousMessages) prefix = 'append'
  else if (messages < previousMessages) prefix = 'shorter'

  // The same selected input can be sent to another model. Track its route separately.
  if (route === 'changed') changed.push('route')
  return {
    prefix,
    changed,
    route,
    stableEqualParts: commonMessages,
    previousMessages,
    ...(detail.contextRetry === 1 || previous.contextRetry === 1 ? { previous } : {}),
    ...checkpoint,
  }
}

/** Describe provider cache measurements and the local input comparison independently. */
export function describeCacheEvidence(
  detail: UsageReceiptDetail,
  comparison?: InputComparison,
): CacheEvidence {
  return { provider: describeProvider(detail), local: describeLocal(detail, comparison) }
}
