import {
  ANTHROPIC_HOSTED_CODE_EXECUTION_MODE,
  resolveAnthropicProgrammatic,
  type LLMRequest,
  type ResolvedAnthropicProgrammatic,
  type ToolSchema,
} from "@ih-neo/model-wire"
import type { AnthropicConfig } from "../types.ts"

export type { ResolvedAnthropicProgrammatic }

/**
 * Resolve the explicit official Anthropic API-key route/model profile and the
 * host request opt-in. Absent or unverified configuration keeps the legacy
 * wire. An activated profile with malformed or conflicting host input throws.
 */
export function resolveAnthropicProgrammaticFor(
  config: Pick<AnthropicConfig, "apiKey" | "baseUrl" | "model" | "nativeProgrammatic" | "options">,
  request: Pick<LLMRequest, "nativeProgrammatic" | "nativeToolSearch"> | undefined,
  tools: readonly ToolSchema[],
): ResolvedAnthropicProgrammatic | undefined {
  const resolved = resolveAnthropicProgrammatic(
    config.nativeProgrammatic,
    request?.nativeProgrammatic,
    config.model,
    config.baseUrl,
    config.apiKey,
    tools as readonly { readonly name: string; readonly description: string; readonly inputSchema: Readonly<Record<string, unknown>> }[],
    config.options?.tool_choice,
  )
  if (resolved && request?.nativeToolSearch !== undefined)
    throw Object.assign(new Error("Anthropic programmatic tool calling cannot be combined with native tool search."), { code: "INVALID_ARGUMENT" })
  if (resolved && Object.hasOwn(config.options ?? {}, "container"))
    throw Object.assign(new Error("Anthropic programmatic mode owns the container field."), { code: "INVALID_ARGUMENT" })
  if (resolved && resolved.mode !== ANTHROPIC_HOSTED_CODE_EXECUTION_MODE)
    throw Object.assign(new Error("Anthropic programmatic mode is invalid."), { code: "INVALID_ARGUMENT" })
  return resolved
}
