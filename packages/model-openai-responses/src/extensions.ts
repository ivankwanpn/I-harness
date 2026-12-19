import type {
  ModelExtensionCapability,
  ModelExtensionLookup,
  ModelExtensionOptions,
  ModelExtensionPort,
  ModelExtensionRequest,
  ToolDefinition,
} from "@ih-neo/contracts"
import {
  invalidPreparedRequest,
  normalizeModelRequest,
  snapshotModelData,
  type LLMStreamEvent,
  type ModelClient,
  type PreparedModelRequest,
  type PreparedStreamControl,
} from "@ih-neo/model-wire"
import type { OpenAIConfig } from "./types.ts"

export const OPENAI_RESPONSES_HOSTED_TOOL_SEARCH = "openai.responses.tool-search.hosted"
export const OPENAI_RESPONSES_CLIENT_TOOL_SEARCH = "openai.responses.tool-search.client"
export const OPENAI_RESPONSES_PROGRAMMATIC = "openai.responses.programmatic.hosted"

const CLIENT_SEARCH_DESCRIPTION =
  "Search authorized deferred tools by topic or exact canonical names. Returns full host-held tool definitions needed before calling them."
const CLIENT_SEARCH_PARAMETERS = Object.freeze({
  type: "object",
  additionalProperties: false,
  properties: {
    query: { type: "string", description: "Name or topic keywords. Empty browses eligible tools." },
    names: { type: "array", items: { type: "string" }, description: "Exact canonical tool names." },
    offset: { type: "integer", minimum: 0, description: "Zero-based result offset." },
  },
})

type SearchPayload = {
  readonly kind: "tool-search"
  readonly mode: "hosted" | "client"
  readonly candidates: readonly string[]
  readonly description?: string
  readonly parameters?: Readonly<Record<string, unknown>>
  readonly lookup?: ModelExtensionLookup
}

type ProgrammaticPayload = {
  readonly kind: "programmatic"
  readonly mode: "openai-hosted"
  readonly candidates: readonly string[]
  readonly programmaticOnly?: readonly string[]
  readonly explicitDirect?: boolean
}

type Payload = SearchPayload | ProgrammaticPayload

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const protocolError = (code: string, message = code): Error =>
  Object.assign(new Error(message), { code })

function candidateNames(candidates: readonly ToolDefinition[]): readonly string[] {
  if (!Array.isArray(candidates) || candidates.length === 0)
    throw new TypeError("Model extension candidates must be a non-empty array")
  const names: string[] = []
  for (const candidate of candidates) {
    if (
      !candidate ||
      typeof candidate !== "object" ||
      typeof candidate.name !== "string" ||
      !candidate.name.trim() ||
      typeof candidate.description !== "string" ||
      !isRecord(candidate.inputSchema) ||
      names.includes(candidate.name)
    )
      throw new TypeError("Model extension candidates must be unique authorized tool definitions")
    names.push(candidate.name)
  }
  return Object.freeze(names)
}

function makePort(
  capability: ModelExtensionCapability,
  payload:
    | { readonly kind: "tool-search"; readonly mode: "hosted" }
    | {
        readonly kind: "tool-search"
        readonly mode: "client"
        readonly description: string
        readonly parameters: Readonly<Record<string, unknown>>
      }
    | { readonly kind: "programmatic"; readonly mode: "openai-hosted" },
): ModelExtensionPort {
  return Object.freeze({
    capability,
    bind(candidates: readonly ToolDefinition[], lookup: ModelExtensionLookup, options?: ModelExtensionOptions): ModelExtensionRequest {
      const names = candidateNames(candidates)
      if (payload.kind === "tool-search" && payload.mode === "client" && typeof lookup !== "function")
        throw new TypeError("Client tool search requires a host-authorized lookup")
      let bound: Record<string, unknown>
      if (payload.kind === "programmatic") {
        const classification = programmaticBindOptions(options, names)
        bound = { ...payload, ...classification, candidates: names }
      } else {
        if (options !== undefined) throw new TypeError("OpenAI Responses tool search does not accept bind options")
        bound = payload.mode === "client"
          ? { ...payload, candidates: names, lookup }
          : { ...payload, candidates: names }
      }
      return Object.freeze({ capability, payload: Object.freeze(bound) })
    },
  })
}

function programmaticBindOptions(
  options: ModelExtensionOptions | undefined,
  candidates: readonly string[],
): Pick<ProgrammaticPayload, "programmaticOnly" | "explicitDirect"> {
  if (options === undefined) return {}
  if (!isRecord(options) || (Object.getPrototypeOf(options) !== Object.prototype && Object.getPrototypeOf(options) !== null))
    throw new TypeError("OpenAI Responses programmatic bind options must be a plain object")
  for (const key of Object.keys(options))
    if (key !== "programmaticOnly" && key !== "explicitDirect")
      throw new TypeError(`OpenAI Responses programmatic bind options do not accept ${JSON.stringify(key)}`)
  const programmaticOnly = options.programmaticOnly
  if (
    programmaticOnly !== undefined &&
    (!Array.isArray(programmaticOnly) ||
      programmaticOnly.some((name) => typeof name !== "string" || !name.length) ||
      new Set(programmaticOnly).size !== programmaticOnly.length ||
      programmaticOnly.some((name) => !candidates.includes(name)))
  )
    throw new TypeError("OpenAI Responses programmaticOnly must be unique authorized candidate names")
  const explicitDirect = options.explicitDirect
  if (explicitDirect !== undefined && typeof explicitDirect !== "boolean")
    throw new TypeError("OpenAI Responses explicitDirect must be a boolean")
  return {
    ...(programmaticOnly?.length ? { programmaticOnly: Object.freeze([...programmaticOnly]) } : {}),
    ...(explicitDirect === true ? { explicitDirect: true } : {}),
  }
}

const OPENAI_NATIVE_TOOL_SEARCH_MODES = ["hosted", "client"] as const
const OPENAI_NATIVE_PROGRAMMATIC_MODES = ["openai-hosted"] as const

function validateOpenAINativeProfile(
  key: "nativeToolSearch" | "nativeProgrammatic",
  value: unknown,
  allowedModes: readonly string[],
): void {
  if (value === undefined) return
  const invalid = (detail: string): TypeError =>
    new TypeError(`OpenAI Responses ${key} configuration is invalid: ${detail}`)
  if (!isRecord(value) || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null))
    throw invalid("expected a plain object")
  const profile = value as Record<string, unknown>
  for (const field of Object.keys(profile))
    if (field !== "mode" && field !== "models") throw invalid(`unknown field ${JSON.stringify(field)}`)
  if (typeof profile.mode !== "string" || !allowedModes.includes(profile.mode))
    throw invalid(`unknown mode ${JSON.stringify(profile.mode)}; expected one of ${allowedModes.join(", ")}`)
  const models = profile.models
  if (
    !Array.isArray(models) || models.length === 0 ||
    models.some((model: unknown) => typeof model !== "string" || model.length === 0) ||
    new Set(models).size !== models.length
  )
    throw invalid("models must be a non-empty unique array of non-empty model ids")
}

/**
 * Adapter-owned configuration gate. Unknown modes or malformed profiles fail
 * construction closed instead of silently falling back to the ordinary wire;
 * a well-formed profile on an ineligible route/model stays default-off.
 */
export function validateOpenAINativeConfig(
  config: Pick<OpenAIConfig, "nativeToolSearch" | "nativeProgrammatic">,
): void {
  validateOpenAINativeProfile("nativeToolSearch", config.nativeToolSearch, OPENAI_NATIVE_TOOL_SEARCH_MODES)
  validateOpenAINativeProfile("nativeProgrammatic", config.nativeProgrammatic, OPENAI_NATIVE_PROGRAMMATIC_MODES)
}

/** Adapter-owned port catalogue. Legacy mode tokens are explicit compatibility aliases. */
export function openAIResponsesExtensionPorts(config: Pick<OpenAIConfig, "nativeToolSearch" | "nativeProgrammatic">): readonly ModelExtensionPort[] {
  validateOpenAINativeConfig(config)
  const ports: ModelExtensionPort[] = []
  if (config.nativeToolSearch?.mode === "hosted") {
    const payload = { kind: "tool-search" as const, mode: "hosted" as const }
    ports.push(makePort(OPENAI_RESPONSES_HOSTED_TOOL_SEARCH, payload))
  }
  if (config.nativeToolSearch?.mode === "client") {
    const payload = {
      kind: "tool-search" as const,
      mode: "client" as const,
      description: CLIENT_SEARCH_DESCRIPTION,
      parameters: CLIENT_SEARCH_PARAMETERS,
    }
    ports.push(makePort(OPENAI_RESPONSES_CLIENT_TOOL_SEARCH, payload))
  }
  if (config.nativeProgrammatic?.mode === "openai-hosted") {
    const payload = { kind: "programmatic" as const, mode: "openai-hosted" as const }
    ports.push(makePort(OPENAI_RESPONSES_PROGRAMMATIC, payload))
  }
  return Object.freeze(ports)
}

function decodePayload(extension: ModelExtensionRequest): {
  payload: Payload
  mode: "hosted" | "client" | "openai-hosted"
} {
  if (!isRecord(extension) || typeof extension.capability !== "string" || !isRecord(extension.payload))
    throw invalidPreparedRequest("Invalid OpenAI Responses model extension request")
  const payload = extension.payload as unknown as Payload
  const names = payload.candidates
  if (
    !Array.isArray(names) ||
    names.length === 0 ||
    names.some((name) => typeof name !== "string" || !name.trim()) ||
    new Set(names).size !== names.length
  )
    throw invalidPreparedRequest("OpenAI Responses model extension requires unique authorized candidates")
  if (payload.kind === "tool-search") {
    if (payload.mode === "hosted") {
      if (extension.capability !== OPENAI_RESPONSES_HOSTED_TOOL_SEARCH)
        throw invalidPreparedRequest("OpenAI Responses hosted tool search capability does not match its payload")
      return { payload, mode: "hosted" }
    }
    if (payload.mode === "client") {
      if (extension.capability !== OPENAI_RESPONSES_CLIENT_TOOL_SEARCH)
        throw invalidPreparedRequest("OpenAI Responses client tool search capability does not match its payload")
      if (
        typeof payload.description !== "string" ||
        !payload.description.trim() ||
        !isRecord(payload.parameters) ||
        typeof payload.lookup !== "function"
      )
        throw invalidPreparedRequest("OpenAI Responses client tool search requires adapter-owned setup and host lookup")
      return { payload, mode: "client" }
    }
  } else if (payload.kind === "programmatic") {
    if (
      payload.mode !== "openai-hosted" ||
      extension.capability !== OPENAI_RESPONSES_PROGRAMMATIC
    )
      throw invalidPreparedRequest("OpenAI Responses programmatic capability does not match its payload")
    if (
      payload.programmaticOnly !== undefined &&
      (!Array.isArray(payload.programmaticOnly) ||
        payload.programmaticOnly.some((name) => typeof name !== "string" || !name.trim()) ||
        new Set(payload.programmaticOnly).size !== payload.programmaticOnly.length ||
        payload.programmaticOnly.some((name) => !names.includes(name)))
    )
      throw invalidPreparedRequest("OpenAI Responses programmaticOnly must be unique authorized candidate names")
    if (payload.explicitDirect !== undefined && typeof payload.explicitDirect !== "boolean")
      throw invalidPreparedRequest("OpenAI Responses explicitDirect must be a boolean")
    return { payload, mode: "openai-hosted" }
  }
  throw invalidPreparedRequest("Unsupported OpenAI Responses model extension payload")
}

function legacyRequest(payload: Payload): Record<string, unknown> {
  if (payload.kind === "tool-search")
    return payload.mode === "client"
      ? {
          nativeToolSearch: {
            mode: "client",
            candidates: [...payload.candidates],
            description: payload.description,
            parameters: payload.parameters,
          },
        }
      : { nativeToolSearch: { mode: "hosted", candidates: [...payload.candidates] } }
  return {
    nativeProgrammatic: {
      mode: "openai-hosted",
      candidates: [...payload.candidates],
      ...(payload.programmaticOnly?.length ? { programmaticOnly: [...payload.programmaticOnly] } : {}),
      ...(payload.explicitDirect === true ? { explicitDirect: true } : {}),
    },
  }
}

function lookupDefinitions(value: unknown): readonly ToolDefinition[] {
  if (!Array.isArray(value) || value.length > 32)
    throw protocolError("MODEL_INVALID_TOOL_SEARCH_CALL")
  const names = new Set<string>()
  const definitions: ToolDefinition[] = []
  for (const tool of value) {
    if (
      !tool ||
      typeof tool !== "object" ||
      typeof tool.name !== "string" ||
      !tool.name.trim() ||
      typeof tool.description !== "string" ||
      !isRecord(tool.inputSchema) ||
      names.has(tool.name)
    )
      throw protocolError("MODEL_INVALID_TOOL_SEARCH_CALL")
    names.add(tool.name)
    definitions.push(Object.freeze({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }))
  }
  return definitions
}

function withCap(request: ReturnType<typeof normalizeModelRequest>, cap: number | undefined) {
  return cap === undefined ? request : { ...request, maxOutputTokens: cap }
}

function prepareSearchLoop(
  base: ModelClient,
  wireRequest: ReturnType<typeof normalizeModelRequest>,
  first: PreparedModelRequest,
  lookup: ModelExtensionLookup,
  cap: number | undefined,
): PreparedModelRequest {
  async function* run(control?: PreparedStreamControl): AsyncIterable<LLMStreamEvent> {
    let request = withCap(wireRequest, cap)
    let current = first
    let carriedHistory:
      | {
          kind: "openai-responses"
          nativeToolSearch: { mode: "client" }
          nativeItems: unknown[]
          outputOrder: unknown[]
        }
      | undefined
    for (let round = 0; ; round++) {
      if (round > 4) throw protocolError("MODEL_CLIENT_TOOL_SEARCH_LIMIT")
      const clientSearches: {
        call: { id: string; call_id: string }
        output: {
          type: "tool_search_output"
          execution: "client"
          call_id: string
          status: "completed"
          tools: { type: "function"; name: string; description: string; parameters: unknown }[]
        }
      }[] = []
      const calls: { name: string }[] = []
      let text = ""
      let ending: Extract<LLMStreamEvent, { type: "end" }> | undefined
      for await (const event of current.stream(control)) {
        if (event.type === "error") {
          yield event
          return
        }
        if (event.type === "tool_search_call") {
          const item = event.item
          if (
            !item ||
            item.type !== "tool_search_call" ||
            item.execution !== "client" ||
            typeof item.id !== "string" ||
            !item.id.trim() ||
            typeof item.call_id !== "string" ||
            !item.call_id.trim() ||
            !isRecord(item.arguments) ||
            clientSearches.some((entry) => entry.call.call_id === item.call_id)
          )
            throw protocolError("MODEL_INVALID_TOOL_SEARCH_CALL")
          const tools = lookupDefinitions(await lookup({ arguments: item.arguments }))
          clientSearches.push({
            call: { id: item.id, call_id: item.call_id },
            output: {
              type: "tool_search_output",
              execution: "client",
              call_id: item.call_id,
              status: "completed",
              tools: tools.map((tool) => ({
                type: "function" as const,
                name: tool.name,
                description: tool.description,
                parameters: tool.inputSchema,
              })),
            },
          })
          continue
        }
        if (event.type === "text/chunk") text += event.text
        if (event.type === "tool_call") calls.push({ name: event.call.name })
        if (event.type === "end") {
          ending = event
          continue
        }
        yield event
      }
      if (!ending) throw protocolError("MODEL_END_MISSING")
      if (clientSearches.length) {
        if (text.length || calls.length) throw protocolError("MODEL_INVALID_TOOL_SEARCH_CALL")
        if (ending.refused) throw protocolError("MODEL_REFUSED")
        if (ending.truncated) throw protocolError("MODEL_TRUNCATED")
        const raw = ending.providerContinuation as
          | {
              kind?: unknown
              nativeToolSearch?: { mode?: unknown }
              nativeItems?: unknown[]
              outputOrder?: unknown[]
            }
          | undefined
        if (
          !raw ||
          raw.kind !== "openai-responses" ||
          raw.nativeToolSearch?.mode !== "client" ||
          !Array.isArray(raw.nativeItems) ||
          !Array.isArray(raw.outputOrder)
        )
          throw protocolError("MODEL_INVALID_TOOL_SEARCH_CALL")
        const rawItems = raw.nativeItems
        for (const entry of clientSearches) {
          if (
            !rawItems.some(
              (candidate) =>
                candidate !== null &&
                typeof candidate === "object" &&
                (candidate as { type?: unknown; id?: unknown; call_id?: unknown }).type === "tool_search_call" &&
                (candidate as { id?: unknown }).id === entry.call.id &&
                (candidate as { call_id?: unknown }).call_id === entry.call.call_id,
            )
          )
            throw protocolError("MODEL_INVALID_TOOL_SEARCH_CALL")
        }
        const providerContinuation = {
          ...raw,
          nativeItems: [...rawItems, ...clientSearches.map((entry) => entry.output)],
          outputOrder: [
            ...raw.outputOrder,
            ...clientSearches.map((_, index) => ({ kind: "native" as const, index: rawItems.length + index })),
          ],
        }
        carriedHistory = providerContinuation as typeof carriedHistory
        request = {
          ...withCap(wireRequest, cap),
          messages: [
            ...request.messages,
            { role: "assistant", content: "", providerContinuation },
          ],
        }
        current = await base.prepare!(request)
        continue
      }
      if (
        carriedHistory &&
        ending.providerContinuation &&
        isRecord(ending.providerContinuation) &&
        ending.providerContinuation.kind === "openai-responses"
      ) {
        const latest = ending.providerContinuation as { nativeItems?: unknown[]; outputOrder?: unknown[] }
        const priorItems = carriedHistory.nativeItems
        const nextItems = Array.isArray(latest.nativeItems) ? latest.nativeItems : []
        const nextOrder = Array.isArray(latest.outputOrder)
          ? latest.outputOrder
          : [
              ...(text.length ? [{ kind: "text" as const, text }] : []),
              ...calls.map((_, index) => ({ kind: "tool" as const, index })),
            ]
        yield {
          ...ending,
          providerContinuation: {
            ...(ending.providerContinuation as Record<string, unknown>),
            kind: "openai-responses",
            nativeToolSearch: { mode: "client" },
            nativeItems: [...priorItems, ...nextItems],
            outputOrder: [
              ...priorItems.map((_, index) => ({ kind: "native" as const, index })),
              ...nextOrder.map((entry) =>
                isRecord(entry) && entry.kind === "native"
                  ? { ...entry, index: ((entry.index as number) ?? 0) + priorItems.length }
                  : entry,
              ),
            ],
          },
        }
        return
      }
      yield ending
      return
    }
  }
  return {
    measurement: first.measurement,
    ...(first.validation !== undefined ? { validation: first.validation } : {}),
    ...(first.retryPolicy !== undefined ? { retryPolicy: first.retryPolicy } : {}),
    ...(first.textOutput !== undefined ? { textOutput: first.textOutput } : {}),
    ...(first.localExecutionIdentity !== undefined ? { localExecutionIdentity: first.localExecutionIdentity } : {}),
    withOutputCap(nextCap: number | undefined) {
      return prepareSearchLoop(base, wireRequest, first.withOutputCap(nextCap), lookup, nextCap)
    },
    stream: run,
  }
}

function prepareWithExtension(base: ModelClient, originalRequest: Parameters<NonNullable<ModelClient["prepare"]>>[0]): Promise<PreparedModelRequest> {
  const extension = originalRequest.extension as ModelExtensionRequest | undefined
  if (extension === undefined) return base.prepare!(originalRequest)
  const { payload } = decodePayload(extension)
  try {
    const request = normalizeModelRequest(snapshotModelData({ ...originalRequest, ...legacyRequest(payload), extension: undefined }))
    delete (request as { extension?: unknown }).extension
    if (payload.kind === "tool-search" && payload.mode === "client") {
      return base.prepare!(request).then((first) => prepareSearchLoop(base, request, first, payload.lookup!, request.maxOutputTokens))
    }
    return base.prepare!(request)
  } catch (error) {
    if (error instanceof Error && "legacyErrorEvent" in error) return Promise.reject(error)
    throw invalidPreparedRequest(error instanceof Error ? error.message : "Invalid OpenAI Responses model extension request")
  }
}

export function retainOpenAIResponsesProviderContinuation(value: unknown): boolean {
  if (!isRecord(value) || value.kind !== "openai-responses") return false
  const search = isRecord(value.nativeToolSearch) ? value.nativeToolSearch.mode : undefined
  const programmatic = isRecord(value.nativeProgrammatic) ? value.nativeProgrammatic.mode : undefined
  return search === "hosted" || search === "client" || programmatic === "openai-hosted"
}

/** Adapter-owned translation, continuation validation and client-search loop. */
export function withOpenAIResponsesExtensions(base: ModelClient, config: OpenAIConfig): ModelClient {
  const extensions = openAIResponsesExtensionPorts({
    ...(base.nativeToolSearch !== undefined ? { nativeToolSearch: config.nativeToolSearch } : {}),
    ...(base.nativeProgrammatic !== undefined ? { nativeProgrammatic: config.nativeProgrammatic } : {}),
  })
  const baseValidate = base.validateBeforeSnapshot?.bind(base)
  const validateBeforeSnapshot = (request: Parameters<NonNullable<ModelClient["prepare"]>>[0]) => {
    baseValidate?.(request)
    if (request.extension !== undefined) decodePayload(request.extension as ModelExtensionRequest)
  }
  const wrapped: ModelClient = {
    prepare: (request) => prepareWithExtension(base, request),
    async *stream(request) {
      let prepared: PreparedModelRequest
      try {
        prepared = await prepareWithExtension(base, request)
      } catch (error) {
        if (!(error instanceof Error) || !(error as Error & { legacyErrorEvent?: boolean }).legacyErrorEvent) throw error
        yield { type: "error", error }
        return
      }
      yield* prepared.stream()
    },
  }
  Object.defineProperty(wrapped, "validateBeforeSnapshot", { value: validateBeforeSnapshot, enumerable: false })
  for (const key of ["executionIdentity", "dispose"] as const) {
    const source = base as unknown as Record<string, unknown>
    if (key in source) {
      const value = key === "dispose" && typeof source.dispose === "function" ? (source.dispose as Function).bind(base) : source[key]
      Object.defineProperty(wrapped, key, { value, enumerable: key === "executionIdentity", configurable: false, writable: false })
    }
  }
  Object.defineProperty(wrapped, "extensions", { value: extensions, enumerable: false, configurable: false, writable: false })
  Object.defineProperty(wrapped, "retainProviderContinuation", {
    value: retainOpenAIResponsesProviderContinuation,
    enumerable: false,
    configurable: false,
    writable: false,
  })
  return wrapped
}
