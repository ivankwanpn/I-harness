import { sanitizeInputBreakdown } from '@ih-neo/token-meter'
import type { ModelSize } from '@ih-neo/contracts'

export interface RouteLimits {
  readonly contextTokens?: number
  readonly inputTokens?: number
  readonly capacityDomain?: string
}
export interface NativeMeasurement {
  readonly packet?: {
    readonly sizeKind?: string
    readonly bodyBytes?: number
    readonly signatureBytes?: number
  }
  readonly payloadIdentity?: { readonly version?: number; readonly kind?: string; readonly id?: string }
  readonly output?: { readonly effectiveCap?: number }
  readonly input?: {
    readonly version?: number
    readonly protocol?: string
    readonly modelId?: string
    readonly expectedModelId?: string
    readonly coverage?: string
    readonly uncertainties?: readonly string[]
    readonly overriddenInputFields?: readonly string[]
    readonly components?: Readonly<Record<string, { readonly heuristicTokens?: number }>>
  }
}
const count = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

/** Project only public numbers. Provider payloads, private continuations and binding identities stay in the adapter. */
export function modelSize(raw: NativeMeasurement | undefined, limits: RouteLimits = {}): ModelSize {
  const nativeCoverage = raw?.input?.coverage
  const coverage =
    nativeCoverage === 'complete' || nativeCoverage === 'incomplete' || nativeCoverage === 'neutral-only'
      ? nativeCoverage
      : 'unknown'
  const breakdown = sanitizeInputBreakdown(raw?.input)
  const estimatedInputTokens = breakdown.total
  const effectiveOutputCap = raw?.output?.effectiveCap
  let inputCeilingTokens: number | undefined, ceilingBasis: ModelSize['ceilingBasis']
  if (count(limits.contextTokens) && limits.contextTokens > 0) {
    const shared = limits.capacityDomain === 'shared-context' && count(effectiveOutputCap)
    inputCeilingTokens = shared
      ? Math.max(0, limits.contextTokens - effectiveOutputCap)
      : limits.contextTokens
    ceilingBasis = shared ? 'shared-minus-output' : 'context-upper-bound'
  }
  if (
    count(limits.inputTokens) &&
    limits.inputTokens > 0 &&
    (inputCeilingTokens === undefined || limits.inputTokens <= inputCeilingTokens)
  ) {
    inputCeilingTokens = limits.inputTokens
    ceilingBasis = 'input-limit'
  }
  return Object.freeze({
    coverage,
    ...(Object.keys(breakdown.components).length > 0 && { components: breakdown.components }),
    ...(raw?.packet?.sizeKind === 'http-json-body' &&
      count(raw.packet.bodyBytes) && { bodyBytes: raw.packet.bodyBytes }),
    ...(estimatedInputTokens !== undefined && { estimatedInputTokens }),
    ...(inputCeilingTokens !== undefined && { inputCeilingTokens, ceilingBasis }),
    ...(count(effectiveOutputCap) && { effectiveOutputCap }),
  })
}
