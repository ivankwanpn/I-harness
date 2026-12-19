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
  type ModelClient,
  type PreparedModelRequest,
} from "@ih-neo/model-wire"
import type { AnthropicConfig } from "./types.ts"

export const ANTHROPIC_MESSAGES_REGEX_TOOL_SEARCH = "anthropic.messages.tool-search.regex"
export const ANTHROPIC_MESSAGES_BM25_TOOL_SEARCH = "anthropic.messages.tool-search.bm25"
export const ANTHROPIC_MESSAGES_PROGRAMMATIC = "anthropic.messages.programmatic.hosted"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

const official = (baseUrl: string | undefined) => {
  try {
    const url = new URL(baseUrl ?? "https://api.anthropic.com")
    return url.origin === "https://api.anthropic.com" && /^\/?$/.test(url.pathname) && !url.search && !url.hash
  } catch {
    return false
  }
}

const listed = (models: unknown, model: string): boolean =>
  Array.isArray(models) &&
  models.length > 0 &&
  models.every((value) => typeof value === "string" && value.length > 0) &&
  models.includes(model)

const ANTHROPIC_NATIVE_TOOL_SEARCH_MODES = ["anthropic-server-regex", "anthropic-server-bm25"] as const
const ANTHROPIC_NATIVE_PROGRAMMATIC_MODES = ["anthropic-hosted-code-execution"] as const

function validateAnthropicNativeProfile(
  key: "nativeToolSearch" | "nativeProgrammatic",
  value: unknown,
  allowedModes: readonly string[],
): void {
  if (value === undefined) return
  const invalid = (detail: string): TypeError =>
    new TypeError(`Anthropic Messages ${key} configuration is invalid: ${detail}`)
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
export function validateAnthropicNativeConfig(
  config: Pick<AnthropicConfig, "nativeToolSearch" | "nativeProgrammatic">,
): void {
  validateAnthropicNativeProfile("nativeToolSearch", config.nativeToolSearch, ANTHROPIC_NATIVE_TOOL_SEARCH_MODES)
  validateAnthropicNativeProfile("nativeProgrammatic", config.nativeProgrammatic, ANTHROPIC_NATIVE_PROGRAMMATIC_MODES)
}

/** Adapter-owned capability gate; absent or unverified profiles stay on the ordinary wire. */
export function anthropicNativeCapabilities(config: Pick<AnthropicConfig, "apiKey" | "baseUrl" | "model" | "nativeToolSearch" | "nativeProgrammatic">): {
  nativeToolSearch?: { readonly mode: "anthropic-server-regex" | "anthropic-server-bm25" }
  nativeProgrammatic?: { readonly mode: "anthropic-hosted-code-execution" }
} {
  validateAnthropicNativeConfig(config)
  if (!official(config.baseUrl) || typeof config.apiKey !== "string" || !config.apiKey.length) return {}
  const search = config.nativeToolSearch
  const nativeToolSearch =
    (search?.mode === "anthropic-server-regex" || search?.mode === "anthropic-server-bm25") &&
    listed(search.models, config.model)
      ? Object.freeze({ mode: search.mode })
      : undefined
  const programmatic = config.nativeProgrammatic
  const nativeProgrammatic =
    programmatic?.mode === "anthropic-hosted-code-execution" && listed(programmatic.models, config.model)
      ? Object.freeze({ mode: programmatic.mode })
      : undefined
  return {
    ...(nativeToolSearch ? { nativeToolSearch } : {}),
    ...(nativeProgrammatic ? { nativeProgrammatic } : {}),
  }
}

type Payload =
  | { readonly kind: "tool-search"; readonly mode: "anthropic-server-regex" | "anthropic-server-bm25"; readonly candidates: readonly string[] }
  | {
      readonly kind: "programmatic"
      readonly mode: "anthropic-hosted-code-execution"
      readonly candidates: readonly string[]
      readonly programmaticOnly?: readonly string[]
      readonly explicitDirect?: boolean
    }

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

function canonical(capability: string): boolean {
  return capability === ANTHROPIC_MESSAGES_REGEX_TOOL_SEARCH ||
    capability === ANTHROPIC_MESSAGES_BM25_TOOL_SEARCH ||
    capability === ANTHROPIC_MESSAGES_PROGRAMMATIC
}

function makePort(
  capability: ModelExtensionCapability,
  payload: Omit<Payload, "candidates">,
): ModelExtensionPort {
  return Object.freeze({
    capability,
    bind(candidates: readonly ToolDefinition[], _lookup: ModelExtensionLookup, options?: ModelExtensionOptions): ModelExtensionRequest {
      const names = candidateNames(candidates)
      if (payload.kind !== "programmatic") {
        if (options !== undefined) throw new TypeError("Anthropic Messages tool search does not accept bind options")
        return Object.freeze({ capability, payload: Object.freeze({ ...payload, candidates: names }) })
      }
      return Object.freeze({ capability, payload: Object.freeze({ ...payload, ...programmaticBindOptions(options, names), candidates: names }) })
    },
  })
}

function programmaticBindOptions(
  options: ModelExtensionOptions | undefined,
  candidates: readonly string[],
): Pick<Extract<Payload, { kind: "programmatic" }>, "programmaticOnly" | "explicitDirect"> {
  if (options === undefined) return {}
  if (!isRecord(options) || (Object.getPrototypeOf(options) !== Object.prototype && Object.getPrototypeOf(options) !== null))
    throw new TypeError("Anthropic Messages programmatic bind options must be a plain object")
  for (const key of Object.keys(options))
    if (key !== "programmaticOnly" && key !== "explicitDirect")
      throw new TypeError(`Anthropic Messages programmatic bind options do not accept ${JSON.stringify(key)}`)
  const programmaticOnly = options.programmaticOnly
  if (
    programmaticOnly !== undefined &&
    (!Array.isArray(programmaticOnly) ||
      programmaticOnly.some((name) => typeof name !== "string" || !name.length) ||
      new Set(programmaticOnly).size !== programmaticOnly.length ||
      programmaticOnly.some((name) => !candidates.includes(name)))
  )
    throw new TypeError("Anthropic Messages programmaticOnly must be unique authorized candidate names")
  const explicitDirect = options.explicitDirect
  if (explicitDirect !== undefined && typeof explicitDirect !== "boolean")
    throw new TypeError("Anthropic Messages explicitDirect must be a boolean")
  return {
    ...(programmaticOnly?.length ? { programmaticOnly: Object.freeze([...programmaticOnly]) } : {}),
    ...(explicitDirect === true ? { explicitDirect: true } : {}),
  }
}

/** Published ports. Legacy rc4 mode strings are adapter-owned aliases for host translation. */
export function anthropicExtensionPorts(config: AnthropicConfig): readonly ModelExtensionPort[] {
  const caps = anthropicNativeCapabilities(config)
  const ports: ModelExtensionPort[] = []
  if (caps.nativeToolSearch?.mode === "anthropic-server-regex") {
    const payload = { kind: "tool-search" as const, mode: "anthropic-server-regex" as const }
    ports.push(makePort(ANTHROPIC_MESSAGES_REGEX_TOOL_SEARCH, payload))
  }
  if (caps.nativeToolSearch?.mode === "anthropic-server-bm25") {
    const payload = { kind: "tool-search" as const, mode: "anthropic-server-bm25" as const }
    ports.push(makePort(ANTHROPIC_MESSAGES_BM25_TOOL_SEARCH, payload))
  }
  if (caps.nativeProgrammatic?.mode === "anthropic-hosted-code-execution") {
    const payload = { kind: "programmatic" as const, mode: "anthropic-hosted-code-execution" as const }
    ports.push(makePort(ANTHROPIC_MESSAGES_PROGRAMMATIC, payload))
  }
  return Object.freeze(ports)
}

function decodePayload(extension: ModelExtensionRequest): Payload {
  if (!isRecord(extension) || typeof extension.capability !== "string" || !isRecord(extension.payload))
    throw invalidPreparedRequest("Invalid Anthropic Messages model extension request")
  const payload = extension.payload as unknown as Payload
  const candidates = payload.candidates
  if (
    !Array.isArray(candidates) ||
    candidates.length === 0 ||
    candidates.some((name) => typeof name !== "string" || !name.trim()) ||
    new Set(candidates).size !== candidates.length
  )
    throw invalidPreparedRequest("Anthropic Messages model extension requires unique authorized candidates")
  if (payload.kind === "tool-search") {
    const canonicalCap = payload.mode === "anthropic-server-regex"
      ? ANTHROPIC_MESSAGES_REGEX_TOOL_SEARCH
      : payload.mode === "anthropic-server-bm25"
        ? ANTHROPIC_MESSAGES_BM25_TOOL_SEARCH
        : undefined
    if (!canonicalCap || extension.capability !== canonicalCap)
      throw invalidPreparedRequest("Anthropic Messages tool search capability does not match its payload")
    return payload
  }
  if (
    payload.kind !== "programmatic" ||
    payload.mode !== "anthropic-hosted-code-execution" ||
    extension.capability !== ANTHROPIC_MESSAGES_PROGRAMMATIC
  )
    throw invalidPreparedRequest("Anthropic Messages programmatic capability does not match its payload")
  if (
    payload.programmaticOnly !== undefined &&
    (!Array.isArray(payload.programmaticOnly) ||
      payload.programmaticOnly.some((name) => typeof name !== "string" || !name.trim()) ||
      new Set(payload.programmaticOnly).size !== payload.programmaticOnly.length ||
      payload.programmaticOnly.some((name) => !candidates.includes(name)))
  )
    throw invalidPreparedRequest("Anthropic Messages programmaticOnly must be unique authorized candidate names")
  if (payload.explicitDirect !== undefined && typeof payload.explicitDirect !== "boolean")
    throw invalidPreparedRequest("Anthropic Messages explicitDirect must be a boolean")
  return payload
}

export function retainAnthropicProviderContinuation(value: unknown): boolean {
  if (!isRecord(value) || value.kind !== "anthropic") return false
  const search = isRecord(value.nativeToolSearch) ? value.nativeToolSearch.mode : undefined
  const programmatic = isRecord(value.nativeProgrammatic) ? value.nativeProgrammatic.mode : undefined
  return programmatic === "anthropic-hosted-code-execution" ||
    search === "anthropic-server-regex" ||
    search === "anthropic-server-bm25"
}

/** Adapter-owned translation of neutral extension requests into Messages wire options. */
export function withAnthropicExtensions(base: ModelClient, config: AnthropicConfig): ModelClient {
  const extensions = anthropicExtensionPorts(config)
  const baseValidate = base.validateBeforeSnapshot?.bind(base)
  function wireRequest(originalRequest: Parameters<NonNullable<ModelClient["prepare"]>>[0]) {
    const extension = originalRequest.extension as ModelExtensionRequest | undefined
    if (extension === undefined) return originalRequest
    const payload = decodePayload(extension)
    const request = snapshotModelData({ ...originalRequest, extension: undefined })
    delete (request as { extension?: unknown }).extension
    if (payload.kind === "tool-search") {
      return {
        ...request,
        nativeToolSearch: { mode: payload.mode, candidates: [...payload.candidates] },
      }
    }
    return {
      ...request,
      nativeProgrammatic: {
        mode: payload.mode,
        candidates: [...payload.candidates],
        ...(payload.programmaticOnly?.length ? { programmaticOnly: [...payload.programmaticOnly] } : {}),
        ...(payload.explicitDirect === true ? { explicitDirect: true } : {}),
      },
    }
  }
  const wrapped: ModelClient = {
    prepare: (request) => base.prepare!(wireRequest(request)),
    async *stream(request) {
      let prepared: PreparedModelRequest
      try {
        prepared = await base.prepare!(wireRequest(request))
      } catch (error) {
        if (!(error instanceof Error) || !(error as Error & { legacyErrorEvent?: boolean }).legacyErrorEvent) throw error
        yield { type: "error", error }
        return
      }
      yield* prepared.stream()
    },
  }
  Object.defineProperty(wrapped, "validateBeforeSnapshot", {
    value: (request: Parameters<NonNullable<ModelClient["validateBeforeSnapshot"]>>[0]) => {
      baseValidate?.(request)
      if (request.extension !== undefined) decodePayload(request.extension as ModelExtensionRequest)
    },
    enumerable: false,
  })
  for (const key of ["executionIdentity", "dispose"] as const) {
    const source = base as unknown as Record<string, unknown>
    if (key in source) {
      const value = key === "dispose" && typeof source.dispose === "function" ? (source.dispose as Function).bind(base) : source[key]
      Object.defineProperty(wrapped, key, { value, enumerable: key === "executionIdentity", configurable: false, writable: false })
    }
  }
  Object.defineProperty(wrapped, "extensions", { value: extensions, enumerable: false, configurable: false, writable: false })
  Object.defineProperty(wrapped, "retainProviderContinuation", {
    value: retainAnthropicProviderContinuation,
    enumerable: false,
    configurable: false,
    writable: false,
  })
  return wrapped
}
