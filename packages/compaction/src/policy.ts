/**
 * Capacity-scaled compaction policy modeled on DSH's compaction-basic:
 * pressure is a fraction of the model context window capped by a fixed
 * headroom, and the verbatim tail scales with the message budget.
 */
export interface CompactionPolicy {
  readonly enabled: boolean
  /** Fraction of the context window that may be occupied before pressure triggers. */
  readonly thresholdRatio: number
  /** Fixed tokens kept free below the routed output reservation. */
  readonly headroomTokens: number
  /** Fraction of the message budget kept verbatim as the recent tail. */
  readonly retainRatio: number
  /** Explicit recent tail budget; overrides retainRatio when present. */
  readonly retainTokens?: number
  /** Output token cap for one summarization request. */
  readonly maxSummaryTokens: number
}

export const DEFAULT_COMPACTION_POLICY: Readonly<CompactionPolicy> = Object.freeze({
  enabled: true,
  thresholdRatio: 0.8,
  headroomTokens: 65_536,
  retainRatio: 0.16,
  maxSummaryTokens: 20_000,
})

export interface CompactionBudget {
  readonly policy: CompactionPolicy
  readonly contextWindow: number
  readonly reservedCompletionTokens: number
  readonly thresholdTokens: number
  readonly retainTokens: number
  readonly maxSummaryTokens: number
}

const positive = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0

const nonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0

function validatePolicy(policy: CompactionPolicy): void {
  if (!policy || typeof policy !== 'object') throw new TypeError('Expected a compaction policy.')
  if (typeof policy.enabled !== 'boolean') throw new TypeError('Expected a boolean enabled flag.')
  if (
    typeof policy.thresholdRatio !== 'number' ||
    !Number.isFinite(policy.thresholdRatio) ||
    policy.thresholdRatio <= 0 ||
    policy.thresholdRatio > 1
  )
    throw new RangeError('thresholdRatio must be within (0, 1].')
  if (!nonNegative(policy.headroomTokens))
    throw new RangeError('headroomTokens must be a non-negative integer.')
  if (
    typeof policy.retainRatio !== 'number' ||
    !Number.isFinite(policy.retainRatio) ||
    policy.retainRatio < 0 ||
    policy.retainRatio >= 1
  )
    throw new RangeError('retainRatio must be within [0, 1).')
  if (
    policy.retainTokens !== undefined &&
    !nonNegative(policy.retainTokens)
  )
    throw new RangeError('retainTokens must be a non-negative integer.')
  if (policy.retainTokens === undefined && policy.retainRatio >= policy.thresholdRatio)
    throw new RangeError('retainRatio must be less than thresholdRatio.')
  if (!positive(policy.maxSummaryTokens))
    throw new RangeError('maxSummaryTokens must be a positive integer.')
}

/**
 * Resolve concrete pressure and retention budgets for one routed model.
 * `contextWindow` is the input capacity reported for the route; callers that
 * already subtract a shared output reservation pass `reservedCompletionTokens`
 * as zero.
 */
export function resolveCompactionBudget(
  policy: CompactionPolicy,
  input: { readonly contextWindow: number; readonly reservedCompletionTokens?: number },
): CompactionBudget {
  validatePolicy(policy)
  if (!input || typeof input !== 'object') throw new TypeError('Expected routed model capacity.')
  const { contextWindow } = input
  const reservedCompletionTokens = input.reservedCompletionTokens ?? 0
  if (!positive(contextWindow))
    throw new RangeError('contextWindow must be a positive integer.')
  if (!nonNegative(reservedCompletionTokens))
    throw new RangeError('reservedCompletionTokens must be a non-negative integer.')
  const messageBudget = contextWindow - reservedCompletionTokens
  if (messageBudget <= 0)
    throw new RangeError('The routed output reservation leaves no message budget.')
  const pressureBudget = messageBudget - policy.headroomTokens
  if (pressureBudget <= 0)
    throw new RangeError('Compaction headroom leaves no pressure budget.')
  const thresholdTokens = Math.floor(
    Math.min(contextWindow * policy.thresholdRatio, pressureBudget),
  )
  const retainTokens =
    policy.retainTokens === undefined
      ? Math.floor(messageBudget * policy.retainRatio)
      : policy.retainTokens
  if (retainTokens >= thresholdTokens)
    throw new RangeError('retainTokens must be less than the pressure threshold.')
  return Object.freeze({
    policy,
    contextWindow,
    reservedCompletionTokens,
    thresholdTokens,
    retainTokens,
    maxSummaryTokens: policy.maxSummaryTokens,
  })
}

/**
 * Resolve the route budget for a model that may have a smaller window than
 * DSH's fixed headroom. Large windows keep the exact DSH headroom. When the
 * fixed headroom would push the pressure threshold below the configured
 * threshold ratio (including the ratio needed to stay above the retained
 * tail), scale the headroom down so the target ratio still applies instead of
 * disabling compaction or triggering on only the small remainder.
 */
export function resolveCompactionBudgetForCapacity(
  policy: CompactionPolicy,
  input: { readonly contextWindow: number; readonly reservedCompletionTokens?: number },
): CompactionBudget {
  validatePolicy(policy)
  if (!input || typeof input !== 'object') throw new TypeError('Expected routed model capacity.')
  const { contextWindow } = input
  const reservedCompletionTokens = input.reservedCompletionTokens ?? 0
  if (!positive(contextWindow))
    throw new RangeError('contextWindow must be a positive integer.')
  if (!nonNegative(reservedCompletionTokens))
    throw new RangeError('reservedCompletionTokens must be a non-negative integer.')
  const messageBudget = contextWindow - reservedCompletionTokens
  if (messageBudget <= 0)
    throw new RangeError('The routed output reservation leaves no message budget.')
  const headroomTokens = Math.min(
    policy.headroomTokens,
    messageBudget - Math.ceil(messageBudget * policy.thresholdRatio),
  )
  return resolveCompactionBudget({ ...policy, headroomTokens }, input)
}

/** True when measured context tokens have reached the resolved pressure threshold. */
export function shouldCompact(contextTokens: number, budget: CompactionBudget): boolean {
  if (!nonNegative(contextTokens)) throw new RangeError('contextTokens must be a non-negative integer.')
  if (!budget || typeof budget !== 'object') throw new TypeError('Expected a compaction budget.')
  return budget.policy.enabled && contextTokens >= budget.thresholdTokens
}
