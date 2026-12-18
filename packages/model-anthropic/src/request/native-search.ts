import {
  anthropicServerToolDefinition,
  isAnthropicServerToolSearchMode,
  isNativeToolSearchMode,
  type AnthropicServerToolSearchMode,
  type LLMRequest,
  type NativeToolSearchProfile,
  type NativeToolSearchRequest,
  type ToolSchema,
} from "@ih-neo/model-wire"
import type { AnthropicConfig } from "../types.ts"
import { officialAnthropic } from "./capabilities.ts"

export interface ResolvedAnthropicToolSearch {
  readonly mode: AnthropicServerToolSearchMode
  readonly candidates: readonly string[]
  readonly authorized: ReadonlySet<string>
  readonly serverTool: ReturnType<typeof anthropicServerToolDefinition>
}

const plainObject = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Resolve the two explicit gates: an operator-verified official API-key route
 * profile and a host request opt-in with a complete authorized candidate set.
 * Unsupported/absent configuration returns undefined so ordinary requests keep
 * their exact legacy wire. Activated malformed or unsafe input fails closed.
 */
export function resolveAnthropicToolSearch(
  config: Pick<AnthropicConfig, "apiKey" | "baseUrl" | "model" | "nativeToolSearch">,
  request: Pick<LLMRequest, "nativeToolSearch"> | undefined,
  tools: readonly ToolSchema[],
): ResolvedAnthropicToolSearch | undefined {
  const profile: NativeToolSearchProfile | undefined = config.nativeToolSearch
  if (
    !profile || !isAnthropicServerToolSearchMode(profile.mode) ||
    !officialAnthropic(config) || typeof config.apiKey !== "string" || config.apiKey.length === 0 ||
    !Array.isArray(profile.models) || profile.models.length === 0 ||
    !profile.models.every((model) => typeof model === "string" && model.length > 0) ||
    !profile.models.includes(config.model)
  ) return undefined
  const optIn = request?.nativeToolSearch as NativeToolSearchRequest | undefined
  if (!isNativeToolSearchMode(optIn?.mode) || optIn?.mode !== profile.mode) return undefined
  const candidates = optIn.candidates
  if (
    !Array.isArray(candidates) || candidates.length === 0 ||
    !candidates.every((name) => typeof name === "string" && name.length > 0) ||
    new Set(candidates).size !== candidates.length
  ) throw new Error("anthropic native tool search requires non-empty unique candidate names")
  const serverTool = anthropicServerToolDefinition(profile.mode)
  const offered = new Map<string, ToolSchema>()
  for (const tool of tools) {
    if (!plainObject(tool) || typeof tool.name !== "string" || !tool.name.length || !plainObject(tool.inputSchema))
      throw new Error("anthropic native tool search requires ordinary host tool definitions")
    if (
      Object.hasOwn(tool, "allowed_callers") || Object.hasOwn(tool, "code_execution") ||
      Object.hasOwn(tool, "type") && (tool as { type?: unknown }).type === "code_execution"
    ) throw new Error("anthropic native tool search does not allow model-supplied allowed_callers/code_execution")
    // The versioned provider-owned tools are adapter-owned wire slots, never
    // shadowed or deferred as ordinary model-supplied functions.
    if (tool.name === "tool_search_tool_regex" || tool.name === "tool_search_tool_bm25" ||
      tool.name === serverTool.name)
      throw new Error("anthropic native tool search reserves its server search tool name")
    offered.set(tool.name, tool)
  }
  if (candidates.some((name) => !offered.has(name)))
    throw new Error("anthropic native tool search candidate is not an offered host tool")
  return {
    mode: profile.mode,
    candidates: [...candidates],
    authorized: new Set(candidates),
    serverTool,
  }
}
