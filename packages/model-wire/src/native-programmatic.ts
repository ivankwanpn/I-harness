import { isOfficialOpenAIResponses } from "./routes.ts"
import type { NativeToolSearchDefinition } from "./native-tool-search.ts"

/** Official OpenAI Responses hosted Programmatic Tool Calling mode. Default off. */
export const OPENAI_HOSTED_PROGRAMMATIC_MODE = "openai-hosted" as const
export type NativeProgrammaticMode = typeof OPENAI_HOSTED_PROGRAMMATIC_MODE

/** Explicit verified provider-hosted programmatic capability for this route. */
export interface NativeProgrammaticProfile {
  readonly mode: NativeProgrammaticMode
  /** Exact model ids explicitly verified for hosted programmatic tool calling on this route. */
  readonly models: readonly string[]
}

/** Host-owned request classification. The model never contributes these fields. */
export interface NativeProgrammaticRequest {
  readonly mode: NativeProgrammaticMode
  /** Authorized tools eligible for programmatic execution. */
  readonly candidates: readonly string[]
  /** Candidate tools callable only from generated programs, never directly; defaults to none. */
  readonly programmaticOnly?: readonly string[]
  /** Emit explicit ["direct"] for non-candidate tools instead of omitting allowed_callers. */
  readonly explicitDirect?: boolean
}

export type ProgrammaticAllowedCaller = "direct" | "programmatic"
export interface NativeProgrammaticToolClassification {
  readonly type: "function"
  readonly name: string
  readonly description: string
  readonly parameters: Readonly<Record<string, unknown>>
  readonly allowed_callers?: readonly ProgrammaticAllowedCaller[]
}
export interface ResolvedNativeProgrammatic {
  readonly mode: NativeProgrammaticMode
  readonly candidates: readonly string[]
  readonly programmaticOnly: readonly string[]
  readonly explicitDirect: boolean
  readonly definitions: readonly NativeToolSearchDefinition[]
  readonly tools: readonly NativeProgrammaticToolClassification[]
}

export interface ProgramCaller {
  readonly type: "program"
  readonly caller_id: string
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
const plainObject = (value: unknown): value is Record<string, unknown> => {
  if (!isRecord(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}
const nonempty = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0
const onlyKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean =>
  Object.keys(value).every((key) => keys.includes(key))

function validNames(value: unknown, allowEmpty: boolean): value is readonly string[] {
  return (
    Array.isArray(value) &&
    (allowEmpty || value.length > 0) &&
    value.every((item) => typeof item === "string" && item.length > 0) &&
    new Set(value).size === value.length
  )
}

function profileAllows(
  profile: NativeProgrammaticProfile | undefined,
  request: NativeProgrammaticRequest | undefined,
  model: string,
  baseUrl: string | undefined,
  subscription: boolean,
): profile is NativeProgrammaticProfile {
  return (
    !subscription &&
    isOfficialOpenAIResponses(baseUrl) &&
    profile?.mode === OPENAI_HOSTED_PROGRAMMATIC_MODE &&
    Array.isArray(profile.models) &&
    profile.models.length > 0 &&
    profile.models.every((value) => typeof value === "string" && value.length > 0) &&
    profile.models.includes(model) &&
    request?.mode === OPENAI_HOSTED_PROGRAMMATIC_MODE &&
    validNames(request.candidates, false) &&
    (request.programmaticOnly === undefined || validNames(request.programmaticOnly, true)) &&
    (request.explicitDirect === undefined || typeof request.explicitDirect === "boolean")
  )
}

/** True only for the explicit official API-key Responses capability and host request opt-in. */
export function programmaticToolsEnabled(
  profile: NativeProgrammaticProfile | undefined,
  request: NativeProgrammaticRequest | undefined,
  model: string,
  baseUrl: string | undefined,
  subscription: boolean,
): request is NativeProgrammaticRequest {
  return profileAllows(profile, request, model, baseUrl, subscription)
}

/** Resolve host-owned tool classifications. Any unknown or conflicting name returns undefined. */
export function resolveNativeProgrammatic(
  profile: NativeProgrammaticProfile | undefined,
  request: NativeProgrammaticRequest | undefined,
  model: string,
  baseUrl: string | undefined,
  subscription: boolean,
  tools: readonly { readonly name: string; readonly description: string; readonly inputSchema: Readonly<Record<string, unknown>> }[],
): ResolvedNativeProgrammatic | undefined {
  if (!programmaticToolsEnabled(profile, request, model, baseUrl, subscription)) return undefined
  const candidates = [...request.candidates]
  const programmaticOnly = [...(request.programmaticOnly ?? [])]
  const offered = new Map(tools.map((tool) => [tool.name, tool]))
  if (candidates.some((name) => !offered.has(name))) return undefined
  if (programmaticOnly.some((name) => !candidates.includes(name))) return undefined
  const explicitDirect = request.explicitDirect === true
  const definitions: NativeToolSearchDefinition[] = candidates.map((name) => {
    const tool = offered.get(name)!
    return { type: "function", name, description: tool.description, parameters: tool.inputSchema }
  })
  const classified: NativeProgrammaticToolClassification[] = tools.map((tool) => {
    const allowed: readonly ProgrammaticAllowedCaller[] | undefined = candidates.includes(tool.name)
      ? programmaticOnly.includes(tool.name)
        ? ["programmatic"]
        : ["direct", "programmatic"]
      : explicitDirect
        ? ["direct"]
        : undefined
    return {
      type: "function",
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
      ...(allowed ? { allowed_callers: [...allowed] } : {}),
    }
  })
  return {
    mode: OPENAI_HOSTED_PROGRAMMATIC_MODE,
    candidates,
    programmaticOnly,
    explicitDirect,
    definitions,
    tools: classified,
  }
}

const PROGRAM_KEYS = ["type", "id", "call_id", "code", "fingerprint"] as const
const PROGRAM_OUTPUT_KEYS = ["type", "id", "call_id", "result", "status"] as const

/** Validate one provider-owned program or program_output item. Strict shapes only. */
export function validateProgramItem(
  value: unknown,
  options: { phase?: "added" | "complete" } = {},
): string | undefined {
  if (!plainObject(value)) return "programmatic item is not a plain object"
  const phase = options.phase ?? "complete"
  if (value.type !== "program" && value.type !== "program_output")
    return "programmatic item has an invalid type"
  if (value.type === "program") {
    if (!onlyKeys(value, PROGRAM_KEYS)) return "program item has an unsupported field"
    if (!nonempty(value.id)) return "program item is missing its id"
    if (!nonempty(value.call_id)) return "program item is missing its call_id"
    if (phase === "complete") {
      if (typeof value.code !== "string") return "program item code must be a string"
      if (!nonempty(value.fingerprint)) return "program item is missing its fingerprint"
    } else {
      if (value.code !== undefined && typeof value.code !== "string")
        return "program item code must be a string"
      if (value.fingerprint !== undefined && !nonempty(value.fingerprint))
        return "program item fingerprint is invalid"
    }
    return undefined
  }
  if (!onlyKeys(value, PROGRAM_OUTPUT_KEYS)) return "program_output item has an unsupported field"
  if (!nonempty(value.id)) return "program_output item is missing its id"
  if (!nonempty(value.call_id)) return "program_output item is missing its call_id"
  if (phase === "complete") {
    if (typeof value.result !== "string") return "program_output result must be a string"
    if (value.status !== "completed") return "program_output item has an invalid status"
  } else {
    if (value.status !== undefined && value.status !== "in_progress" && value.status !== "completed")
      return "program_output item has an invalid status"
    if (value.status === "completed" && typeof value.result !== "string")
      return "program_output result must be a string"
    if (value.result !== undefined && typeof value.result !== "string")
      return "program_output result must be a string"
  }
  return undefined
}

/** Complete provider history: ordered program/program_output pairs keyed by call_id. */
export function validateProgramSequence(items: readonly unknown[]): string | undefined {
  const ids = new Set<string>()
  const pending = new Map<string, Record<string, unknown>>()
  const programCalls = new Set<string>()
  for (const item of items) {
    const error = validateProgramItem(item, { phase: "complete" })
    if (error) return error
    const entry = item as Record<string, unknown>
    const id = entry.id as string
    if (ids.has(id)) return "programmatic item ids are not unique"
    ids.add(id)
    const callId = entry.call_id as string
    if (entry.type === "program") {
      if (programCalls.has(callId) || pending.has(callId)) return "program call_id is not unique"
      programCalls.add(callId)
      pending.set(callId, entry)
    } else {
      if (!pending.has(callId)) return "program_output has no paired program"
      pending.delete(callId)
    }
  }
  return pending.size ? "program item is missing its paired program_output" : undefined
}

/** Validate a function_call caller field. Absent is the ordinary direct call. */
export function validateProgramCaller(value: unknown): string | undefined {
  if (!plainObject(value)) return "function_call caller is not a plain object"
  if (!onlyKeys(value, ["type", "caller_id"])) return "function_call caller has an unsupported field"
  if (value.type !== "program") return "function_call caller type is invalid"
  if (!nonempty(value.caller_id)) return "function_call caller is missing its caller_id"
  return undefined
}

export interface ProgramCallerRecord {
  readonly call_id: string
  readonly caller: ProgramCaller
}

/** Validate recorded caller associations against the native program call ids. */
export function validateProgramCallers(
  callers: readonly unknown[],
  nativeItems: readonly unknown[],
): string | undefined {
  const programCallIds = new Set<string>()
  for (const item of nativeItems) {
    if (isRecord(item) && item.type === "program" && nonempty(item.call_id)) programCallIds.add(item.call_id)
  }
  const seen = new Set<string>()
  for (const entry of callers) {
    if (!plainObject(entry) || !onlyKeys(entry, ["call_id", "caller"])) return "program caller record is invalid"
    if (!nonempty(entry.call_id) || seen.has(entry.call_id)) return "program caller record call_id is invalid or repeated"
    seen.add(entry.call_id)
    const callerError = validateProgramCaller(entry.caller)
    if (callerError) return callerError
    if (!programCallIds.has((entry.caller as ProgramCaller).caller_id))
      return "function_call caller does not reference a native program"
  }
  return undefined
}

/** Validate a provider function_call item, including optional program caller. */
export function validateProgramFunctionCall(
  value: unknown,
  programmatic: boolean,
): { caller?: ProgramCaller } | string {
  if (!plainObject(value)) return "function_call is not a plain object"
  if (!Object.hasOwn(value, "caller")) return {}
  if (!programmatic) return "function_call caller is not supported without hosted programmatic mode"
  const error = validateProgramCaller(value.caller)
  if (error) return error
  return { caller: { type: "program", caller_id: (value.caller as ProgramCaller).caller_id } }
}
