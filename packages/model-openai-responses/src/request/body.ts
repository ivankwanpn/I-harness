import { clientToolSearchEnabled, hostedToolSearchEnabled, isOfficialDeepSeekApi, isOfficialOpenAIResponses, officialXaiRoute, resolveNativeProgrammatic, resolveXaiEffort, resolvePromptCacheMode, type LLMRequest, type LLMRequestScope, type ReasoningEffort } from "@ih-neo/model-wire"
import type { OpenAIConfig } from "../types.ts"
import { mapMessages, withoutCacheBreakpoints } from "./messages.ts"
import type { GeneratedAffinity } from "./cache-evidence.ts"

/**
 * M32 openai-family translation table (Responses | Chat | DeepSeek — ONE
 * table, zero generation special-casing): the effort is passed through
 * verbatim and "off" maps to "none". A selected reasoning level also opts in
 * to the official Responses summary stream, which is distinct from private
 * model thoughts. Unset effort → undefined (don't send).
 */
export function translateReasoning(_model: string, effort: ReasoningEffort | undefined): { reasoning: { effort: string; summary?: "auto" } } | undefined {
  if (effort === undefined) return undefined
  return { reasoning: effort === "off" ? { effort: "none" } : { effort, summary: "auto" } }
}

function splitDeveloperInstructions(
  model: string,
  options: OpenAIConfig["options"],
  request: Pick<LLMRequest, "systemPrompt" | "baseInstructions">,
): { base: string; tail: string } | undefined {
  if (model !== "gpt-6.2-astra" && model !== "gpt-6.2-sol") return undefined
  // Explicit native bodies take precedence. Referenced conversations may
  // already carry their own developer message and its original ordering.
  if (options && ["model", "instructions", "input", "previous_response_id", "conversation", "prompt"].some(key => Object.hasOwn(options, key))) return undefined
  const { systemPrompt, baseInstructions } = request
  if (typeof systemPrompt !== "string" || typeof baseInstructions !== "string" || !baseInstructions.trim()) return undefined
  if (systemPrompt === baseInstructions) return { base: baseInstructions, tail: "" }
  const prefix = baseInstructions + "\n\n"
  return systemPrompt.startsWith(prefix) ? { base: baseInstructions, tail: systemPrompt.slice(prefix.length) } : undefined
}

/** Body precedence, cache policy, and account-bound wire restrictions. */
export function createRequestBody(
  config: Pick<OpenAIConfig, "model" | "providerId" | "baseUrl" | "options" | "promptCache">,
  request: Pick<LLMRequest, "systemPrompt" | "baseInstructions" | "tools" | "reasoningEffort" | "maxOutputTokens" | "promptCache" | "nativeToolSearch" | "nativeProgrammatic"> & { requestScope?: LLMRequestScope },
  messages: LLMRequest["messages"],
  codexSubscription: boolean,
  subscriptionCacheKey?: () => string,
  nativeProfile?: OpenAIConfig["nativeToolSearch"],
  programmaticProfile?: OpenAIConfig["nativeProgrammatic"],
) {
  const xai = codexSubscription ? undefined : officialXaiRoute(config.baseUrl)
  const configuredEffort = (config.options?.reasoning as { effort?: unknown } | null | undefined)?.effort
  const reasoning = translateReasoning(config.model, resolveXaiEffort(config.baseUrl, config.model, request.reasoningEffort, configuredEffort))
  if (reasoning && isOfficialDeepSeekApi(config.baseUrl)) delete reasoning.reasoning.summary
  const cacheMode = resolvePromptCacheMode(config.promptCache, request.promptCache)
  const firstPartyResponses = codexSubscription || isOfficialOpenAIResponses(config.baseUrl)
  const nativeClient = clientToolSearchEnabled(
    nativeProfile,
    request.nativeToolSearch,
    config.model,
    config.baseUrl,
    codexSubscription,
  )
  const nativeHosted = !nativeClient && hostedToolSearchEnabled(
    nativeProfile,
    request.nativeToolSearch,
    config.model,
    config.baseUrl,
    codexSubscription,
  )
  const nativeEnabled = nativeClient || nativeHosted
  const programmatic = resolveNativeProgrammatic(
    programmaticProfile,
    request.nativeProgrammatic,
    config.model,
    config.baseUrl,
    codexSubscription,
    request.tools.map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema as Readonly<Record<string, unknown>> })),
  )
  if (programmatic && (nativeClient || nativeHosted || request.nativeToolSearch !== undefined))
    throw Object.assign(
      new Error("Hosted programmatic tool calling cannot be combined with native tool search."),
      { code: "INVALID_ARGUMENT" },
    )
  const nativeCandidates = nativeEnabled ? new Set(request.nativeToolSearch!.candidates) : undefined
  if (nativeCandidates) {
    const offered = new Set(request.tools.map((tool) => tool.name))
    if ([...nativeCandidates].some((name) => !offered.has(name)))
      throw Object.assign(
        new Error("Native tool search candidates must all be offered authorized tools."),
        { code: "INVALID_ARGUMENT" },
      )
  }
  const instructions = firstPartyResponses && cacheMode !== "off" ? splitDeveloperInstructions(config.model, config.options, request) : undefined
  let reasoningOwners: number[] | undefined
  const ownedInput = (codexSubscription || !Object.hasOwn(config.options ?? {}, "input")) && typeof config.options?.toJSON !== "function"
  const input = mapMessages(
    messages,
    config,
    codexSubscription,
    ownedInput ? ordinal => { (reasoningOwners ??= []).push(ordinal) } : undefined,
    nativeClient
      ? {
          mode: "client" as const,
          candidates: nativeCandidates!,
          definitions: request.tools
            .filter((tool) => nativeCandidates!.has(tool.name))
            .map((tool) => ({ type: "function" as const, name: tool.name, description: tool.description, parameters: tool.inputSchema as Readonly<Record<string, unknown>> })),
        }
      : nativeHosted
        ? { mode: "hosted" as const, candidates: nativeCandidates! }
        : programmatic
          ? { mode: "openai-hosted" as const, candidates: new Set(programmatic.candidates), definitions: programmatic.definitions }
        : undefined,
  )
  if (instructions) input.unshift({ role: "developer", content: [{ type: "input_text", text: instructions.base }] })
  const body: Record<string, unknown> = {
    ...(codexSubscription ? config.options ?? {} : {}),
    model: config.model,
    ...(instructions?.tail === "" ? {} : { instructions: instructions?.tail ?? request.systemPrompt }),
    input,
    tools: request.tools.map((t) => ({ type: "function", name: t.name, description: t.description, parameters: t.inputSchema })),
    stream: true,
    ...(!codexSubscription ? config.options ?? {} : {}),
    // M32: request-level effort wins over config.options (explicit per-request intent).
    ...(reasoning ?? {}),
    // M72 Ⅱ: a request-level cap, so it lands after config.options (the
    // same precedence rule the reasoning line above documents).
    ...(request.maxOutputTokens !== undefined ? { max_output_tokens: request.maxOutputTokens } : {}),
  }
  let generatedAffinity: GeneratedAffinity | undefined
  if (xai && body.previous_response_id == null && body.conversation == null && body.prompt == null && !Object.hasOwn(config.options ?? {}, "input")) {
    // The harness supplies the transcript. Request encrypted reasoning for
    // Grok models that return it only when explicitly included.
    if (!Object.hasOwn(body, "store")) body.store = false
    if (!Object.hasOwn(body, "include")) body.include = ["reasoning.encrypted_content"]
  }
  if (cacheMode === "off") {
    delete body.prompt_cache_key
    delete body.prompt_cache_retention
    delete body.prompt_cache_options
    body.input = withoutCacheBreakpoints(body.input)
  } else if (cacheMode === "automatic" && body.prompt_cache_key === undefined && request.promptCache?.key !== undefined) {
    body.prompt_cache_key = request.promptCache.key
  }
  // Native subscription parity; public/API-key route defaults stay intact.
  if (subscriptionCacheKey && cacheMode !== "off" && body.prompt_cache_key === undefined) {
    body.prompt_cache_key = request.promptCache?.key ?? subscriptionCacheKey()
    if (request.promptCache?.key === undefined) generatedAffinity = { adapter: "openai-responses-subscription", revision: "subscription-affinity-v1", path: "prompt_cache_key", value: body.prompt_cache_key as string }
  }
  if (codexSubscription) {
    // Match Codex 0.160.0 codex-api/src/common.rs ResponsesApiRequest;
    // HTTP carries the full input rather than a previous_response_id.
    const fields = new Set(["model", "instructions", "input", "tools", "tool_choice", "parallel_tool_calls", "reasoning", "store", "stream", "stream_options", "include", "service_tier", "prompt_cache_key", "text", "client_metadata", "access_programs"])
    for (const field of Object.keys(body)) if (!fields.has(field)) delete body[field]
    body.store = false
    body.stream = true
    body.tool_choice ??= "auto"
    body.parallel_tool_calls ??= true
    body.include = [...new Set([...(Array.isArray(body.include) ? body.include.filter(value => typeof value === "string") : []), "reasoning.encrypted_content"])]
    // One adapter-owned namespace keeps neutral tool names stable during
    // execution and restores their wire namespace on every history replay.
    body.tools = request.tools.length ? [{
      type: "namespace", name: "ih", description: "I-harness local tools",
      tools: request.tools.map(t => ({ type: "function", name: t.name, description: t.description, parameters: t.inputSchema })),
    }] : []
  }
  if (nativeCandidates) {
    // The verified hosted contract wins over raw config.options.tools. No
    // forced tool_choice is added and no registry is enumerated by the adapter.
    body.tools = [
      nativeClient
        ? {
            type: "tool_search",
            execution: "client",
            description: request.nativeToolSearch!.mode === "client" ? request.nativeToolSearch!.description : "",
            parameters: request.nativeToolSearch!.mode === "client" ? request.nativeToolSearch!.parameters : {},
          }
        : { type: "tool_search" },
      ...request.tools.map((tool) => ({
        type: "function",
        name: tool.name,
        description: tool.description,
        parameters: tool.inputSchema,
        ...(nativeCandidates.has(tool.name) ? { defer_loading: true } : {}),
      })),
    ]
  }
  if (programmatic) {
    // Host-owned classification; raw config.options.tools never contributes.
    body.tools = [
      { type: "programmatic_tool_calling" },
      ...programmatic.tools.map((tool) => ({
        type: "function" as const,
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
        ...(tool.allowed_callers ? { allowed_callers: [...tool.allowed_callers] } : {}),
      })),
    ]
  }
  return {
    body,
    cacheMode,
    generatedAffinity,
    ...(reasoningOwners && { reasoningOwners }),
    ...(nativeCandidates && {
      nativeToolSearch: nativeClient
        ? {
            mode: "client" as const,
            candidates: [...nativeCandidates],
            description: request.nativeToolSearch!.mode === "client" ? request.nativeToolSearch!.description : "",
            parameters: request.nativeToolSearch!.mode === "client" ? request.nativeToolSearch!.parameters : {},
            definitions: request.tools
              .filter((tool) => nativeCandidates.has(tool.name))
              .map((tool) => ({ type: "function" as const, name: tool.name, description: tool.description, parameters: tool.inputSchema as Readonly<Record<string, unknown>> })),
          }
        : {
            mode: "hosted" as const,
            candidates: [...nativeCandidates],
            definitions: request.tools
              .filter((tool) => nativeCandidates.has(tool.name))
              .map((tool) => ({ type: "function" as const, name: tool.name, description: tool.description, parameters: tool.inputSchema as Readonly<Record<string, unknown>> })),
          },
    }),
    ...(programmatic && { nativeProgrammatic: programmatic }),
  }
}
