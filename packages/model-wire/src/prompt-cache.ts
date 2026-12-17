import type { PromptCacheConfig } from "./types.ts"
import type { LLMRequest } from "./types.ts"

export function validatePromptCacheConfig(
  value: unknown,
  path = "promptCache",
): asserts value is PromptCacheConfig | undefined {
  if (value === undefined) return
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error(`${path} must be an object`)
  const config = value as Record<string, unknown>
  if (config.mode !== "off" && config.mode !== "automatic")
    throw new Error(`${path}.mode must be "off" or "automatic"`)
  if (config.retention !== undefined && config.retention !== "5m" && config.retention !== "1h")
    throw new Error(`${path}.retention must be "5m" or "1h"`)
  if (Object.keys(config).some((key) => key !== "mode" && key !== "retention"))
    throw new Error(`${path} contains an unknown field`)
}

/** Explicit off wins over either an automatic route or manual wire options. */
export function resolvePromptCacheMode(
  config: PromptCacheConfig | undefined,
  intent: LLMRequest["promptCache"],
): PromptCacheConfig["mode"] | undefined {
  return intent?.mode === "off" || config?.mode === "off" ? "off" : config?.mode
}
