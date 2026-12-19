import { isOfficialAnthropicApi, isOfficialOpenAIResponses } from "./routes.ts"
import type { NativeToolSearchDefinition } from "./native-tool-search.ts"

/** Official OpenAI Responses hosted Programmatic Tool Calling mode. Default off. */
export const OPENAI_HOSTED_PROGRAMMATIC_MODE = "openai-hosted" as const
/** Official Anthropic Messages hosted code-execution Programmatic Tool Calling mode. Default off. */
export const ANTHROPIC_HOSTED_CODE_EXECUTION_MODE = "anthropic-hosted-code-execution" as const
export type AnthropicHostedCodeExecutionMode = typeof ANTHROPIC_HOSTED_CODE_EXECUTION_MODE
export const NATIVE_PROGRAMMATIC_MODES = [
  OPENAI_HOSTED_PROGRAMMATIC_MODE,
  ANTHROPIC_HOSTED_CODE_EXECUTION_MODE,
] as const
export type NativeProgrammaticMode = (typeof NATIVE_PROGRAMMATIC_MODES)[number]
export function isNativeProgrammaticMode(value: unknown): value is NativeProgrammaticMode {
  return typeof value === "string" && (NATIVE_PROGRAMMATIC_MODES as readonly string[]).includes(value)
}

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

/** Official Anthropic code execution server tool version used by this controlled slice. */
export const ANTHROPIC_CODE_EXECUTION_VERSION = "code_execution_20260120" as const

/** Strict provider wire caller from an Anthropic tool_use block. */
export type AnthropicToolUseCaller =
  | { readonly type: "direct" }
  | { readonly type: "code_execution_20260120"; readonly tool_id: string }

export interface AnthropicNativeContainer {
  readonly id: string
  readonly expires_at: string
  readonly [key: string]: unknown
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

/** Validate one provider Anthropic tool_use `caller` field. Absent is legacy direct. */
export function validateAnthropicToolUseCaller(value: unknown): { ok: true; caller: AnthropicToolUseCaller } | { ok: false; error: string } {
  if (!plainObject(value)) return { ok: false, error: "Anthropic tool_use caller is not a plain object" }
  if (value.type === "direct") {
    if (!onlyKeys(value, ["type"])) return { ok: false, error: "Anthropic direct caller has an unsupported field" }
    return { ok: true, caller: { type: "direct" } }
  }
  if (value.type === "code_execution_20260120") {
    if (!onlyKeys(value, ["type", "tool_id"])) return { ok: false, error: "Anthropic code execution caller has an unsupported field" }
    if (!nonempty(value.tool_id)) return { ok: false, error: "Anthropic code execution caller is missing its tool_id" }
    return { ok: true, caller: { type: "code_execution_20260120", tool_id: value.tool_id } }
  }
  return { ok: false, error: "Anthropic tool_use caller type is unsupported" }
}

/** Validate the provider container object returned with code execution. */
export function validateAnthropicContainer(value: unknown): { ok: true; container: AnthropicNativeContainer } | { ok: false; error: string } {
  if (!plainObject(value)) return { ok: false, error: "Anthropic container is not a plain object" }
  if (!onlyKeys(value, ["id", "expires_at", "skills"])) return { ok: false, error: "Anthropic container has an unsupported field" }
  if (!nonempty(value.id)) return { ok: false, error: "Anthropic container is missing its id" }
  if (!nonempty(value.expires_at)) return { ok: false, error: "Anthropic container is missing expires_at" }
  if (value.skills !== undefined && value.skills !== null && !Array.isArray(value.skills))
    return { ok: false, error: "Anthropic container skills is invalid" }
  return { ok: true, container: { ...value } as AnthropicNativeContainer }
}

/** Host-owned Anthropic code execution server tool definition. */
export function anthropicCodeExecutionToolDefinition(): { readonly type: "code_execution_20260120"; readonly name: "code_execution" } {
  return { type: ANTHROPIC_CODE_EXECUTION_VERSION, name: "code_execution" }
}

export interface ResolvedAnthropicProgrammatic {
  readonly mode: typeof ANTHROPIC_HOSTED_CODE_EXECUTION_MODE
  readonly candidates: readonly string[]
  readonly programmaticOnly: readonly string[]
  readonly explicitDirect: boolean
  readonly definitions: readonly NativeToolSearchDefinition[]
  readonly serverTool: ReturnType<typeof anthropicCodeExecutionToolDefinition>
  readonly authorized: ReadonlySet<string>
  readonly tools: readonly {
    readonly name: string
    readonly description: string
    readonly input_schema: Readonly<Record<string, unknown>>
    readonly allowed_callers?: readonly ("direct" | typeof ANTHROPIC_CODE_EXECUTION_VERSION)[]
  }[]
}

/**
 * Resolve host-owned Anthropic programmatic classification. Returns undefined
 * for absent/unverified profiles so ordinary requests keep their legacy wire.
 * An activated profile with unsafe or inconsistent host input throws.
 */
export function resolveAnthropicProgrammatic(
  profile: NativeProgrammaticProfile | undefined,
  request: NativeProgrammaticRequest | undefined,
  model: string,
  baseUrl: string | undefined,
  apiKey: string | undefined,
  tools: readonly { readonly name: string; readonly description: string; readonly inputSchema: Readonly<Record<string, unknown>> }[],
  toolChoice?: unknown,
): ResolvedAnthropicProgrammatic | undefined {
  const fail = (message: string): never => {
    throw Object.assign(new Error(message), { code: "INVALID_ARGUMENT" })
  }
  if (
    !profile || profile.mode !== ANTHROPIC_HOSTED_CODE_EXECUTION_MODE ||
    !isOfficialAnthropicApi(baseUrl) || typeof apiKey !== "string" || apiKey.length === 0 ||
    !Array.isArray(profile.models) || profile.models.length === 0 ||
    !profile.models.every((value) => typeof value === "string" && value.length > 0) ||
    !profile.models.includes(model)
  ) return undefined
  if (request === undefined) return undefined
  if (request.mode !== ANTHROPIC_HOSTED_CODE_EXECUTION_MODE) return undefined
  const candidates = request.candidates
  if (!validNames(candidates, false)) fail("Anthropic programmatic tool calling requires non-empty unique candidate names")
  const programmaticOnly = request.programmaticOnly ?? []
  if (!validNames(programmaticOnly, true)) fail("Anthropic programmatic tool calling programmaticOnly must be unique non-empty names")
  if (programmaticOnly.some((name) => !candidates.includes(name)))
    fail("Anthropic programmaticOnly must be a subset of candidates")
  if (request.explicitDirect !== undefined && typeof request.explicitDirect !== "boolean")
    fail("Anthropic programmatic explicitDirect must be a boolean")
  const explicitDirect = request.explicitDirect === true
  if (candidates.some((name) => !tools.some((tool) => tool.name === name)))
    fail("Anthropic programmatic candidate is not an offered host tool")
  const offered = new Set(tools.map((tool) => tool.name))
  if (offered.size !== tools.length) fail("Anthropic programmatic host tools must have unique names")
  for (const tool of tools) {
    if (!plainObject(tool) || typeof tool.name !== "string" || !tool.name.length || !plainObject(tool.inputSchema))
      fail("Anthropic programmatic requires ordinary host tool definitions")
    const raw = tool as unknown as Record<string, unknown>
    if (Object.hasOwn(raw, "allowed_callers") || Object.hasOwn(raw, "code_execution") || Object.hasOwn(raw, "type"))
      fail("Anthropic programmatic does not allow model-supplied allowed_callers/code_execution/type")
    if (tool.name === "code_execution" || tool.name === "tool_search_tool_regex" || tool.name === "tool_search_tool_bm25")
      fail("Anthropic programmatic reserves its server tool name")
  }
  if (plainObject(toolChoice)) {
    if (toolChoice.disable_parallel_tool_use === true) fail("Anthropic programmatic cannot disable parallel tool use")
    if (toolChoice.type === "any") fail("Anthropic programmatic cannot force tool choice any")
    if (toolChoice.type === "tool" && (typeof toolChoice.name !== "string" || !offered.has(toolChoice.name) || programmaticOnly.includes(toolChoice.name)))
      fail("Anthropic programmatic cannot force a tool that is not direct-callable")
  }
  const classification = (name: string): ("direct" | typeof ANTHROPIC_CODE_EXECUTION_VERSION)[] | undefined =>
    candidates.includes(name)
      ? programmaticOnly.includes(name)
        ? [ANTHROPIC_CODE_EXECUTION_VERSION]
        : ["direct", ANTHROPIC_CODE_EXECUTION_VERSION]
      : explicitDirect ? ["direct"] : undefined
  const classified = tools.map((tool) => {
    const allowed = classification(tool.name)
    return {
      name: tool.name,
      description: tool.description,
      input_schema: tool.inputSchema,
      ...(allowed ? { allowed_callers: allowed } : {}),
    }
  })
  return {
    mode: ANTHROPIC_HOSTED_CODE_EXECUTION_MODE,
    candidates: [...candidates],
    programmaticOnly: [...programmaticOnly],
    explicitDirect,
    definitions: candidates.map((name) => {
      const tool = tools.find((value) => value.name === name)!
      return { type: "function" as const, name, description: tool.description, parameters: tool.inputSchema }
    }),
    serverTool: anthropicCodeExecutionToolDefinition(),
    authorized: new Set(candidates),
    tools: classified,
  }
}

const ANTHROPIC_CODE_RUN_KEYS = ["type", "id", "name", "input"] as const
const ANTHROPIC_CODE_RESULT_KEYS = ["type", "tool_use_id", "content"] as const
const CODE_OUTPUT_KEYS = ["type", "file_id"] as const
const CODE_ERROR_CODES = ["invalid_tool_input", "unavailable", "too_many_requests", "execution_time_exceeded"] as const

function validateCodeOutputs(value: unknown): string | undefined {
  if (!Array.isArray(value)) return "Anthropic code execution content must be an array"
  for (const output of value) {
    if (!plainObject(output) || !onlyKeys(output, CODE_OUTPUT_KEYS) || output.type !== "code_execution_output" || !nonempty(output.file_id))
      return "Anthropic code execution output is invalid"
  }
  return undefined
}

/** Validate strict Anthropic code execution result content. */
export function validateAnthropicCodeExecutionResultContent(value: unknown): string | undefined {
  if (!plainObject(value)) return "Anthropic code execution result content is not a plain object"
  if (value.type === "code_execution_result") {
    if (!onlyKeys(value, ["type", "stdout", "stderr", "return_code", "content"])) return "Anthropic code execution result has an unsupported field"
    if (typeof value.stdout !== "string" || typeof value.stderr !== "string" || !Number.isSafeInteger(value.return_code))
      return "Anthropic code execution result fields are invalid"
    return validateCodeOutputs(value.content)
  }
  if (value.type === "encrypted_code_execution_result") {
    if (!onlyKeys(value, ["type", "encrypted_stdout", "stderr", "return_code", "content"])) return "Anthropic encrypted code execution result has an unsupported field"
    if (typeof value.encrypted_stdout !== "string" || typeof value.stderr !== "string" || !Number.isSafeInteger(value.return_code))
      return "Anthropic encrypted code execution result fields are invalid"
    return validateCodeOutputs(value.content)
  }
  if (value.type === "code_execution_tool_result_error") {
    if (!onlyKeys(value, ["type", "error_code"])) return "Anthropic code execution error result has an unsupported field"
    if (!(CODE_ERROR_CODES as readonly string[]).includes(value.error_code as string))
      return "Anthropic code execution error result code is invalid"
    return undefined
  }
  return "Anthropic code execution result content type is invalid"
}

/** Validate one opaque provider-owned code execution item. */
export function validateAnthropicCodeExecutionItem(value: unknown): string | undefined {
  if (!plainObject(value)) return "Anthropic code execution item is not a plain object"
  if (value.type === "server_tool_use") {
    if (!onlyKeys(value, ANTHROPIC_CODE_RUN_KEYS)) return "Anthropic code execution server_tool_use has an unsupported field"
    if (!nonempty(value.id)) return "Anthropic code execution server_tool_use is missing its id"
    if (value.name !== "code_execution") return "Anthropic code execution server_tool_use has an invalid name"
    if (!plainObject(value.input) || !onlyKeys(value.input, ["code"]) || typeof value.input.code !== "string")
      return "Anthropic code execution server_tool_use input is invalid"
    return undefined
  }
  if (value.type === "code_execution_tool_result") {
    if (!onlyKeys(value, ANTHROPIC_CODE_RESULT_KEYS)) return "Anthropic code_execution_tool_result has an unsupported field"
    if (!nonempty(value.tool_use_id)) return "Anthropic code_execution_tool_result is missing its tool_use_id"
    return validateAnthropicCodeExecutionResultContent(value.content)
  }
  return "Anthropic code execution item has an invalid type"
}

export interface AnthropicProgramCallerRecord {
  readonly call_id: string
  readonly caller: AnthropicToolUseCaller
}

/** Validate caller records against one assistant message's tool calls. */
export function validateAnthropicCallerRecords(
  callers: unknown,
  callIds: readonly string[],
): string | undefined {
  if (!Array.isArray(callers)) return "Anthropic caller records must be an array"
  const ids = new Set(callIds)
  const seen = new Set<string>()
  for (const entry of callers) {
    if (!plainObject(entry) || !onlyKeys(entry, ["call_id", "caller"])) return "Anthropic caller record is invalid"
    if (!nonempty(entry.call_id) || !ids.has(entry.call_id) || seen.has(entry.call_id))
      return "Anthropic caller record call_id is invalid or repeated"
    seen.add(entry.call_id)
    const parsed = validateAnthropicToolUseCaller(entry.caller)
    if (!parsed.ok) return parsed.error
  }
  return undefined
}

/** Validate a complete opaque code-execution item list inside one message.
 * Code execution results may reference a run opened by an earlier assistant
 * message; cross-message pairing is checked by the history mapper/validator. */
export function validateAnthropicCodeExecutionItems(items: readonly unknown[]): string | undefined {
  if (!Array.isArray(items)) return "Anthropic code execution history must be an array"
  const localRuns = new Set<string>()
  for (const item of items) {
    const error = validateAnthropicCodeExecutionItem(item)
    if (error) return error
    const entry = item as Record<string, unknown>
    if (entry.type === "server_tool_use") {
      if (localRuns.has(entry.id as string)) return "Anthropic code execution run id is repeated"
      localRuns.add(entry.id as string)
    } else if (localRuns.has(entry.tool_use_id as string)) {
      return "Anthropic code_execution_tool_result appears before its server_tool_use"
    }
  }
  return undefined
}
