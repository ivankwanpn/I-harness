import { isOfficialOpenAIResponses } from "./routes.ts"
import { isDeepStrictEqual } from "node:util"

/** Versioned server tools from the official Messages tool-search contract. */
export const ANTHROPIC_SERVER_TOOL_SEARCH_MODES = [
  "anthropic-server-regex",
  "anthropic-server-bm25",
] as const
export type AnthropicServerToolSearchMode = (typeof ANTHROPIC_SERVER_TOOL_SEARCH_MODES)[number]
/** Provider-owned tool-search mode vocabulary, centralized for adapters and settings validation. */
export const NATIVE_TOOL_SEARCH_MODES = [
  "hosted",
  "client",
  ...ANTHROPIC_SERVER_TOOL_SEARCH_MODES,
] as const
export type NativeToolSearchMode = (typeof NATIVE_TOOL_SEARCH_MODES)[number]

export function isNativeToolSearchMode(value: unknown): value is NativeToolSearchMode {
  return typeof value === "string" && (NATIVE_TOOL_SEARCH_MODES as readonly string[]).includes(value)
}

export function isAnthropicServerToolSearchMode(value: unknown): value is AnthropicServerToolSearchMode {
  return value === "anthropic-server-regex" || value === "anthropic-server-bm25"
}

/** Host-owned request tool definition. The model never contributes these fields. */
export function anthropicServerToolDefinition(mode: AnthropicServerToolSearchMode): {
  readonly type: "tool_search_tool_regex_20251119" | "tool_search_tool_bm25_20251119"
  readonly name: "tool_search_tool_regex" | "tool_search_tool_bm25"
} {
  return mode === "anthropic-server-regex"
    ? { type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" }
    : { type: "tool_search_tool_bm25_20251119", name: "tool_search_tool_bm25" }
}

/** Neutral, data-only request opt-in. Adapters must never infer this from a tool name. */
export interface NativeToolSearchRequestBase {
  /** Complete authorized candidate subset among request.tools; definitions are sent to the provider. */
  readonly candidates: readonly string[]
}
export interface HostedNativeToolSearchRequest extends NativeToolSearchRequestBase {
  readonly mode: "hosted"
}
export interface ClientNativeToolSearchRequest extends NativeToolSearchRequestBase {
  readonly mode: "client"
  /** Host-owned search description emitted in the client-executed tool_search setup. */
  readonly description: string
  /** Host-owned JSON schema for the client-executed tool_search arguments. */
  readonly parameters: Readonly<Record<string, unknown>>
}
export interface AnthropicServerNativeToolSearchRequest extends NativeToolSearchRequestBase {
  readonly mode: AnthropicServerToolSearchMode
}
export type NativeToolSearchRequest =
  | HostedNativeToolSearchRequest
  | ClientNativeToolSearchRequest
  | AnthropicServerNativeToolSearchRequest

/** Route/profile declaration of a verified provider capability. Omitted means unsupported. */
export interface NativeToolSearchProfile {
  readonly mode: NativeToolSearchMode
  /** Exact model ids explicitly verified for this search mode on this route. */
  readonly models: readonly string[]
}

/** Ordinary host function definition used to verify client-executed search outputs. */
export interface NativeToolSearchDefinition {
  readonly type: "function"
  readonly name: string
  readonly description: string
  readonly parameters: Readonly<Record<string, unknown>>
}

export interface ResolvedNativeToolSearch {
  readonly mode: NativeToolSearchMode
  readonly candidates: readonly string[]
  readonly description?: string
  readonly parameters?: Readonly<Record<string, unknown>>
  readonly definitions: readonly NativeToolSearchDefinition[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const nonempty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0

const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).every((key) => keys.includes(key))

const plainObject = (value: unknown): value is Record<string, unknown> => {
  if (!isRecord(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function validCandidates(candidates: unknown): candidates is readonly string[] {
  return (
    Array.isArray(candidates) &&
    candidates.length > 0 &&
    candidates.every((value) => typeof value === "string" && value.length > 0) &&
    new Set(candidates).size === candidates.length
  )
}

function profileAllows(
  profile: NativeToolSearchProfile | undefined,
  model: string,
  baseUrl: string | undefined,
  subscription: boolean,
  mode: NativeToolSearchMode,
): profile is NativeToolSearchProfile {
  return (
    !subscription &&
    isOfficialOpenAIResponses(baseUrl) &&
    profile?.mode === mode &&
    Array.isArray(profile.models) &&
    profile.models.every((value) => typeof value === "string" && value.length > 0) &&
    profile.models.includes(model)
  )
}

export function hostedToolSearchEnabled(
  profile: NativeToolSearchProfile | undefined,
  request: NativeToolSearchRequest | undefined,
  model: string,
  baseUrl: string | undefined,
  subscription: boolean,
): profile is NativeToolSearchProfile {
  return profileAllows(profile, model, baseUrl, subscription, "hosted") &&
    request?.mode === "hosted" && validCandidates(request.candidates)
}

export function clientToolSearchEnabled(
  profile: NativeToolSearchProfile | undefined,
  request: NativeToolSearchRequest | undefined,
  model: string,
  baseUrl: string | undefined,
  subscription: boolean,
): request is ClientNativeToolSearchRequest {
  return profileAllows(profile, model, baseUrl, subscription, "client") &&
    request?.mode === "client" &&
    validCandidates(request.candidates) &&
    nonempty(request.description) &&
    plainObject(request.parameters)
}

/** Resolve the explicit request/profile opt-in and the exact host definitions. */
export function resolveNativeToolSearch(
  profile: NativeToolSearchProfile | undefined,
  request: NativeToolSearchRequest | undefined,
  model: string,
  baseUrl: string | undefined,
  subscription: boolean,
  tools: readonly { readonly name: string; readonly description: string; readonly inputSchema: Readonly<Record<string, unknown>> }[],
): ResolvedNativeToolSearch | undefined {
  const mode = request?.mode
  if (!mode || !profileAllows(profile, model, baseUrl, subscription, mode)) return undefined
  if (mode === "hosted" && !hostedToolSearchEnabled(profile, request, model, baseUrl, subscription)) return undefined
  if (mode === "client" && !clientToolSearchEnabled(profile, request, model, baseUrl, subscription)) return undefined
  const candidates = [...request.candidates]
  const offered = new Map(tools.map((tool) => [tool.name, tool]))
  if (candidates.some((name) => !offered.has(name))) return undefined
  return mode === "client"
    ? {
        mode,
        candidates,
        description: request.description,
        parameters: request.parameters,
        definitions: candidates.map((name) => {
          const tool = offered.get(name)!
          return { type: "function" as const, name, description: tool.description, parameters: tool.inputSchema }
        }),
      }
    : {
        mode,
        candidates,
        definitions: candidates.map((name) => {
          const tool = offered.get(name)!
          return { type: "function" as const, name, description: tool.description, parameters: tool.inputSchema }
        }),
      }
}

function validClientArguments(value: unknown): string | undefined {
  if (!plainObject(value)) return "client tool search call arguments must be a plain object"
  if (!onlyKeys(value, ["query", "names", "offset"])) return "client tool search call has unsupported arguments"
  if (value.query !== undefined && typeof value.query !== "string") return "client tool search call query is invalid"
  if (value.offset !== undefined && (!Number.isSafeInteger(value.offset) || (value.offset as number) < 0))
    return "client tool search call offset is invalid"
  if (value.names !== undefined) {
    if (!Array.isArray(value.names) || value.names.some((name) => !nonempty(name)))
      return "client tool search call names are invalid"
    if (value.query !== undefined || value.offset !== undefined)
      return "client tool search call combines names with query or offset"
  }
  return undefined
}

/** Validate one search item. Hosted items are provider-owned; client outputs must match host definitions. */
export function validateToolSearchItem(
  value: unknown,
  options: {
    phase?: "added" | "complete"
    authorized?: ReadonlySet<string>
    mode?: NativeToolSearchMode
    definitions?: readonly NativeToolSearchDefinition[]
  } = {},
): string | undefined {
  if (!plainObject(value)) return "tool search item is not a plain object"
  const phase = options.phase ?? "complete"
  if (value.type !== "tool_search_call" && value.type !== "tool_search_output")
    return "tool search item has an invalid type"
  const execution = value.execution
  if (execution !== "server" && execution !== "client") return "tool search item has an invalid execution mode"
  if (options.mode && execution !== (options.mode === "hosted" ? "server" : "client"))
    return "tool search item does not match the opted-in execution mode"
  if (!onlyKeys(value, value.type === "tool_search_call"
    ? ["type", "id", "call_id", "execution", "status", "arguments"]
    : execution === "client"
      ? ["type", "id", "call_id", "execution", "status", "tools"]
      : ["type", "id", "call_id", "execution", "status", "tools"]))
    return "tool search item has an unsupported field"
  const statuses = phase === "added" ? ["in_progress", "completed"] : ["completed"]
  if (typeof value.status !== "string" || !statuses.includes(value.status))
    return "tool search item has an invalid status"
  if (execution === "server") {
    if (!nonempty(value.id)) return "hosted tool search item is missing its id"
    if (!Object.hasOwn(value, "call_id") || value.call_id !== null)
      return "hosted tool search item must have call_id null"
  } else {
    if (value.type === "tool_search_call" && !nonempty(value.id))
      return "client tool search call is missing its id"
    if (value.id !== undefined && !nonempty(value.id)) return "client tool search item has an invalid id"
    if (!nonempty(value.call_id)) return "client tool search item is missing its call_id"
  }
  if (value.type === "tool_search_call") {
    if (execution === "client") {
      const invalid = validClientArguments(value.arguments)
      if (invalid) return invalid
    } else {
      if (!plainObject(value.arguments) || !onlyKeys(value.arguments, ["paths", "query"]))
        return "hosted tool search call has invalid arguments"
      if (value.arguments.paths !== undefined &&
        (!Array.isArray(value.arguments.paths) || !value.arguments.paths.every(nonempty)))
        return "hosted tool search call paths are invalid"
      if (value.arguments.query !== undefined && typeof value.arguments.query !== "string")
        return "hosted tool search call query is invalid"
    }
  } else {
    if (!Array.isArray(value.tools)) return "tool search output has no tools array"
    const names = new Set<string>()
    for (const tool of value.tools) {
      if (!plainObject(tool) || tool.type !== "function" ||
        !onlyKeys(tool, ["type", "name", "description", "parameters", "strict", "defer_loading"]))
        return "tool search output contains an unsupported tool"
      if (!nonempty(tool.name)) return "tool search output tool has no name"
      if (tool.description !== undefined && typeof tool.description !== "string")
        return "tool search output tool description is invalid"
      if (tool.parameters !== undefined && !plainObject(tool.parameters))
        return "tool search output tool parameters are invalid"
      if (tool.strict !== undefined && typeof tool.strict !== "boolean")
        return "tool search output tool strict flag is invalid"
      if (tool.defer_loading !== undefined && typeof tool.defer_loading !== "boolean")
        return "tool search output tool defer_loading flag is invalid"
      if (names.has(tool.name)) return "tool search output repeats a tool"
      names.add(tool.name)
      if (options.authorized && !options.authorized.has(tool.name))
        return "tool search output references an unauthorized tool"
      if (execution === "client") {
        if (tool.defer_loading !== undefined || tool.strict !== undefined)
          return "client tool search output contains unsupported host definition fields"
        const name = tool.name as string
        const expected = options.definitions?.find((definition) => definition.name === name)
        if (options.definitions && (!expected || !isDeepStrictEqual(tool, expected)))
          return "client tool search output does not match the host definition"
      }
    }
  }
  return undefined
}

export function validateHostedToolSearchItem(
  value: unknown,
  options: { phase?: "added" | "complete"; authorized?: ReadonlySet<string> } = {},
): string | undefined {
  return validateToolSearchItem(value, { ...options, mode: "hosted" })
}

/** Complete hosted search items are ordered call/output pairs; both carry call_id null. */
export function validateHostedToolSearchSequence(
  items: readonly unknown[],
  options: { authorized?: ReadonlySet<string> } = {},
): string | undefined {
  const ids = new Set<string>()
  let pending: Record<string, unknown> | undefined
  for (const item of items) {
    const error = validateHostedToolSearchItem(item, { phase: "complete", authorized: options.authorized })
    if (error) return error
    const call = item as Record<string, unknown>
    if (!nonempty(call.id) || ids.has(call.id)) return "hosted tool search item ids are not unique"
    ids.add(call.id)
    if (call.type === "tool_search_call") {
      if (pending) return "hosted tool search call is missing its paired output"
      pending = call
    } else {
      if (!pending) return "hosted tool search output has no paired call"
      pending = undefined
    }
  }
  return pending ? "hosted tool search call is missing its paired output" : undefined
}

/**
 * Validate client-executed search history/response items. A response may end with
 * one pending call awaiting host execution; durable replay requires outputs.
 */
export function validateClientToolSearchSequence(
  items: readonly unknown[],
  options: {
    authorized?: ReadonlySet<string>
    definitions?: readonly NativeToolSearchDefinition[]
    allowPending?: boolean
  } = {},
): string | undefined {
  const ids = new Set<string>()
  const callIds = new Set<string>()
  const pending = new Set<string>()
  for (const item of items) {
    const error = validateToolSearchItem(item, { phase: "complete", mode: "client", ...options })
    if (error) return error
    const entry = item as Record<string, unknown>
    if (entry.id !== undefined) {
      const id = entry.id as string
      if (ids.has(id)) return "client tool search item ids are not unique"
      ids.add(id)
    }
    const callId = entry.call_id as string
    if (entry.type === "tool_search_call") {
      if (callIds.has(callId)) return "client tool search call repeats a call_id"
      callIds.add(callId)
      pending.add(callId)
    } else {
      if (!pending.has(callId)) return "client tool search output has no paired call"
      pending.delete(callId)
    }
  }
  if (pending.size && !options.allowPending) return "client tool search call is missing its paired output"
  return undefined
}

/**
 * Validate the opaque assistant history produced by Anthropic server tool
 * search. Items are strictly ordered adjacent server_tool_use /
 * tool_search_tool_result pairs. Tool references are evidence only; they
 * never install or execute a host tool.
 */
export function validateAnthropicToolSearchItems(
  items: readonly unknown[],
  options: { mode: AnthropicServerToolSearchMode; authorized?: ReadonlySet<string> },
): string | undefined {
  if (!Array.isArray(items) || items.length === 0 || items.length % 2 !== 0)
    return "Anthropic tool search history must contain paired server tool items"
  const expected = anthropicServerToolDefinition(options.mode).name
  const ids = new Set<string>()
  for (let index = 0; index < items.length; index += 2) {
    const use = items[index]
    const result = items[index + 1]
    if (!plainObject(use) || use.type !== "server_tool_use" || !nonempty(use.id) || ids.has(use.id) ||
      use.name !== expected || !plainObject(use.input) ||
      !onlyKeys(use, ["type", "id", "name", "input"]))
      return "Anthropic server_tool_use item is invalid"
    ids.add(use.id)
    if (!plainObject(result) || result.type !== "tool_search_tool_result" ||
      result.tool_use_id !== use.id || !plainObject(result.content) ||
      !onlyKeys(result, ["type", "tool_use_id", "content"]))
      return "Anthropic tool_search_tool_result item is invalid or unpaired"
    const content = result.content
    if (!onlyKeys(content, ["type", "tool_references"]) ||
      content.type !== "tool_search_tool_search_result" ||
      !Array.isArray(content.tool_references))
      return "Anthropic tool search result content is invalid"
    const names = new Set<string>()
    for (const reference of content.tool_references) {
      if (!plainObject(reference) || !onlyKeys(reference, ["type", "tool_name"]) ||
        reference.type !== "tool_reference" || !nonempty(reference.tool_name))
        return "Anthropic tool reference is invalid"
      if (names.has(reference.tool_name)) return "Anthropic tool search result repeats a tool reference"
      names.add(reference.tool_name)
      if (options.authorized && !options.authorized.has(reference.tool_name))
        return "Anthropic tool reference is not an authorized deferred tool"
    }
  }
  return undefined
}
