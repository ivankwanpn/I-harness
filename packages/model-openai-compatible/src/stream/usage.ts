import type { LLMUsage } from "@ih-neo/model-wire"

/**
 * The wire's usage, under the seam's names.
 *
 * Returns `undefined` when the object carries no recognisable number, so no
 * empty usage event is emitted. Fields are copied verbatim and never derived.
 * Absence stays distinguishable from a provider-reported zero.
 */
export function mapUsage(raw: unknown): LLMUsage | undefined {
  if (raw === null || typeof raw !== "object") return undefined
  const src = raw as Record<string, unknown>
  const out: LLMUsage = {}
  const take = (
    from: string,
    to: Exclude<keyof LLMUsage, "inputTokenSemantics" | "measurementValidity">,
  ): void => {
    const value = src[from]
    if (typeof value === "number" && Number.isFinite(value)) out[to] = value
  }
  take("prompt_tokens", "inputTokens")
  take("completion_tokens", "outputTokens")
  take("prompt_cache_hit_tokens", "cacheReadTokens")
  const details = src.prompt_tokens_details
  if (out.cacheReadTokens === undefined && details !== null && typeof details === "object") {
    const cached = (details as Record<string, unknown>).cached_tokens
    if (typeof cached === "number" && Number.isFinite(cached)) out.cacheReadTokens = cached
  }
  if (
    out.inputTokens !== undefined &&
    Number.isSafeInteger(out.inputTokens) &&
    out.inputTokens >= 0
  )
    out.inputTokenSemantics = "includes-cache"
  if (
    typeof out.inputTokens === "number" &&
    !(Number.isSafeInteger(out.inputTokens) && out.inputTokens >= 0)
  )
    out.measurementValidity = "invalid"
  return Object.keys(out).length > 0 ? out : undefined
}
