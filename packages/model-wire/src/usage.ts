import type { LLMUsage } from "./types.ts"

/** Stream reports update cumulative counters for one physical attempt. Keep a
 * contradictory report invalid even if the provider later sends a valid delta. */
export function mergeUsageReport(attempt: LLMUsage, report: LLMUsage): void {
  if (report.measurementValidity === "invalid") attempt.measurementValidity = "invalid"
  for (const field of ["inputTokens", "outputTokens", "cacheReadTokens", "cacheCreationTokens"] as const) {
    const value = report[field]
    if (value === undefined) continue
    if (!Number.isSafeInteger(value) || value < 0) attempt.measurementValidity = "invalid"
    if (Number.isFinite(value)) attempt[field] = value
  }
  const semantics = report.inputTokenSemantics
  if (semantics === "includes-cache" || semantics === "excludes-cache") {
    if (attempt.inputTokenSemantics && attempt.inputTokenSemantics !== semantics)
      attempt.measurementValidity = "invalid"
    attempt.inputTokenSemantics = semantics
  }
}

/** Raw counters remain unchanged. This derived total is only for input sizing. */
export function normalizeInputUsage(
  usage: LLMUsage,
): { totalInputTokens: number; cacheReadRatio?: number } | undefined {
  if (usage.measurementValidity === "invalid") return undefined
  const valid = (value: unknown): value is number =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0
  if (!valid(usage.inputTokens) || !["includes-cache", "excludes-cache"].includes(usage.inputTokenSemantics ?? ""))
    return undefined
  for (const value of [usage.cacheReadTokens, usage.cacheCreationTokens])
    if (value !== undefined && !valid(value)) return undefined
  const totalInputTokens =
    usage.inputTokenSemantics === "includes-cache"
      ? usage.inputTokens
      : usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheCreationTokens ?? 0)
  if (!valid(totalInputTokens) || (usage.cacheReadTokens ?? 0) + (usage.cacheCreationTokens ?? 0) > totalInputTokens)
    return undefined
  return {
    totalInputTokens,
    ...(usage.cacheReadTokens === undefined || totalInputTokens === 0
      ? {}
      : { cacheReadRatio: usage.cacheReadTokens / totalInputTokens }),
  }
}

/** Compare totals only after all partial reports for this attempt arrived. */
export function hasConflictingUsage(usage: LLMUsage): boolean {
  return (
    usage.measurementValidity === "invalid" ||
    (usage.inputTokenSemantics !== undefined &&
      usage.inputTokens !== undefined &&
      normalizeInputUsage(usage) === undefined)
  )
}
