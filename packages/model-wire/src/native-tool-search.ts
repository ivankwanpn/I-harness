import { isOfficialOpenAIResponses } from "./routes.ts"

/** Neutral, data-only request opt-in. Adapters must never infer this from a tool name. */
export interface NativeToolSearchRequest {
  readonly mode: "hosted"
  /** Complete authorized candidate subset among request.tools; definitions are sent to the provider. */
  readonly candidates: readonly string[]
}

/** Route/profile declaration of a verified provider capability. Omitted means unsupported. */
export interface NativeToolSearchProfile {
  readonly mode: "hosted"
  /** Exact model ids explicitly verified for hosted search on this route. */
  readonly models: readonly string[]
}

export function hostedToolSearchEnabled(
  profile: NativeToolSearchProfile | undefined,
  request: NativeToolSearchRequest | undefined,
  model: string,
  baseUrl: string | undefined,
  subscription: boolean,
): profile is NativeToolSearchProfile {
  return (
    !subscription &&
    isOfficialOpenAIResponses(baseUrl) &&
    profile?.mode === "hosted" &&
    Array.isArray(profile.models) &&
    profile.models.every((value) => typeof value === "string" && value.length > 0) &&
    profile.models.includes(model) &&
    request?.mode === "hosted" &&
    Array.isArray(request.candidates) &&
    request.candidates.length > 0 &&
    request.candidates.every((value) => typeof value === "string" && value.length > 0) &&
    new Set(request.candidates).size === request.candidates.length
  )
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

/** Validate one hosted search item. It is provider-owned opaque data, never a host tool call. */
export function validateHostedToolSearchItem(
  value: unknown,
  options: {
    phase?: "added" | "complete"
    authorized?: ReadonlySet<string>
  } = {},
): string | undefined {
  if (!plainObject(value)) return "hosted tool search item is not a plain object"
  const phase = options.phase ?? "complete"
  if (value.type !== "tool_search_call" && value.type !== "tool_search_output")
    return "hosted tool search item has an invalid type"
  if (!onlyKeys(value, value.type === "tool_search_call"
    ? ["type", "id", "call_id", "execution", "status", "arguments"]
    : ["type", "id", "call_id", "execution", "status", "tools"]))
    return "hosted tool search item has an unsupported field"
  if (!nonempty(value.id)) return "hosted tool search item is missing its id"
  if (!Object.hasOwn(value, "call_id") || value.call_id !== null)
    return "hosted tool search item must have call_id null"
  if (value.execution !== "server") return "hosted tool search item must be server-executed"
  const statuses = phase === "added" ? ["in_progress", "completed"] : ["completed"]
  if (typeof value.status !== "string" || !statuses.includes(value.status))
    return "hosted tool search item has an invalid status"
  if (value.type === "tool_search_call") {
    if (!plainObject(value.arguments) || !onlyKeys(value.arguments, ["paths", "query"]))
      return "hosted tool search call has invalid arguments"
    if (value.arguments.paths !== undefined &&
      (!Array.isArray(value.arguments.paths) || !value.arguments.paths.every(nonempty)))
      return "hosted tool search call paths are invalid"
    if (value.arguments.query !== undefined && typeof value.arguments.query !== "string")
      return "hosted tool search call query is invalid"
  } else {
    if (!Array.isArray(value.tools)) return "hosted tool search output has no tools array"
    const names = new Set<string>()
    for (const tool of value.tools) {
      if (!plainObject(tool) || tool.type !== "function" ||
        !onlyKeys(tool, ["type", "name", "description", "parameters", "strict", "defer_loading"]))
        return "hosted tool search output contains an unsupported tool"
      if (!nonempty(tool.name)) return "hosted tool search output tool has no name"
      if (tool.description !== undefined && typeof tool.description !== "string")
        return "hosted tool search output tool description is invalid"
      if (tool.parameters !== undefined && !plainObject(tool.parameters))
        return "hosted tool search output tool parameters are invalid"
      if (tool.strict !== undefined && typeof tool.strict !== "boolean")
        return "hosted tool search output tool strict flag is invalid"
      if (tool.defer_loading !== undefined && typeof tool.defer_loading !== "boolean")
        return "hosted tool search output tool defer_loading flag is invalid"
      if (names.has(tool.name)) return "hosted tool search output repeats a tool"
      names.add(tool.name)
      if (options.authorized && !options.authorized.has(tool.name))
        return "hosted tool search output references an unauthorized tool"
    }
  }
  return undefined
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
