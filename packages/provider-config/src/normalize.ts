import { isNonEmptyString, isPositiveInteger, isRecord, setOwn } from "./util.ts"
import {
  INPUT_MODALITIES,
  MAX_TOKENS_FIELDS,
  PROVIDER_PROTOCOLS,
  type InputModality,
  type MaxTokensField,
  type ProviderConfig,
  type ProviderConfigLlm,
  type ProviderDefaultModel,
  type ProviderModel,
  type ProviderPromptCache,
  type ProviderNativeToolSearch,
  type ProviderProtocol,
} from "./types.ts"

export const KNOWN_LLM_ROOT_KEYS: ReadonlySet<string> = new Set([
  "providers",
  "videoAudio",
  "defaultModel",
])

export const KNOWN_PROVIDER_KEYS: ReadonlySet<string> = new Set([
  "apiKeyEnv",
  "oauthAccountId",
  "oauthProvider",
  "baseURL",
  "modelsURL",
  "displayName",
  "catalog",
  "protocol",
  "models",
  "headers",
  "inputModalities",
  "maxTokensField",
  "usageInStream",
  "promptCache",
  "nativeToolSearch",
  "nativeProgrammatic",
])

export const KNOWN_MODEL_KEYS: ReadonlySet<string> = new Set([
  "id",
  "name",
  "contextWindow",
  "inputTokenLimit",
  "outputTokenLimit",
  "maxTokens",
  "protocol",
  "inputModalities",
])

export const KNOWN_DEFAULT_MODEL_KEYS: ReadonlySet<string> = new Set([
  "provider",
  "model",
  "reasoningEffort",
])

export const KNOWN_VIDEO_AUDIO_KEYS: ReadonlySet<string> = new Set(["provider", "model"])

function isProviderProtocol(value: unknown): value is ProviderProtocol {
  return typeof value === "string" && (PROVIDER_PROTOCOLS as readonly string[]).includes(value)
}

function isMaxTokensField(value: unknown): value is MaxTokensField {
  return typeof value === "string" && (MAX_TOKENS_FIELDS as readonly string[]).includes(value)
}

/** Strip exactly one trailing `/v1` or `/v1/` client-facing version segment. */
export function stripBaseURLSuffix(baseURL: string): string {
  return baseURL.replace(/(?:^|\/)v1\/?$/, "")
}

export function normalizeInputModalities(raw: unknown): InputModality[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const out: InputModality[] = []
  for (const entry of raw) {
    if (typeof entry !== "string") continue
    const value = entry as InputModality
    if (INPUT_MODALITIES.includes(value) && !out.includes(value)) out.push(value)
  }
  return out.length > 0 ? out : undefined
}

function normalizeProviderHeaders(raw: unknown): Record<string, string> | undefined {
  if (!isRecord(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [name, value] of Object.entries(raw)) {
    if (name !== "" && isNonEmptyString(value)) setOwn(out, name, value)
  }
  return Object.keys(out).length > 0 ? out : undefined
}

export function normalizeModelEntry(entry: unknown): ProviderModel | undefined {
  if (typeof entry === "string") {
    return entry === "" ? undefined : { id: entry }
  }
  if (!isRecord(entry)) return undefined
  const id = isNonEmptyString(entry.id) ? entry.id : undefined
  if (id === undefined) return undefined
  const model: ProviderModel = { id }
  if (isNonEmptyString(entry.name)) model.name = entry.name
  if (isPositiveInteger(entry.contextWindow)) model.contextWindow = entry.contextWindow
  if (isPositiveInteger(entry.inputTokenLimit)) model.inputTokenLimit = entry.inputTokenLimit
  if (isPositiveInteger(entry.outputTokenLimit)) model.outputTokenLimit = entry.outputTokenLimit
  if (isPositiveInteger(entry.maxTokens)) model.maxTokens = entry.maxTokens
  if (isProviderProtocol(entry.protocol)) model.protocol = entry.protocol
  const modalities = normalizeInputModalities(entry.inputModalities)
  if (modalities !== undefined) model.inputModalities = modalities
  return model
}

function normalizeModels(raw: unknown): ProviderModel[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const models: ProviderModel[] = []
  for (const entry of raw) {
    const model = normalizeModelEntry(entry)
    if (model !== undefined) models.push(model)
  }
  return models.length > 0 ? models : undefined
}

export function normalizeProviderConfigEntry(raw: unknown): ProviderConfig | undefined {
  if (!isRecord(raw)) return undefined
  const out: ProviderConfig = {}
  if (isNonEmptyString(raw.apiKeyEnv)) out.apiKeyEnv = raw.apiKeyEnv
  if (isNonEmptyString(raw.oauthAccountId)) out.oauthAccountId = raw.oauthAccountId
  if (raw.oauthProvider === "openai-codex") out.oauthProvider = raw.oauthProvider
  if (isNonEmptyString(raw.baseURL)) {
    const baseURL = stripBaseURLSuffix(raw.baseURL)
    if (baseURL !== "") out.baseURL = baseURL
  }
  if (isNonEmptyString(raw.modelsURL)) out.modelsURL = raw.modelsURL
  if (isNonEmptyString(raw.displayName)) out.displayName = raw.displayName
  if (isNonEmptyString(raw.catalog)) out.catalog = raw.catalog
  const models = normalizeModels(raw.models)
  if (models !== undefined) out.models = models
  const headers = normalizeProviderHeaders(raw.headers)
  if (headers !== undefined) out.headers = headers
  const modalities = normalizeInputModalities(raw.inputModalities)
  if (modalities !== undefined) out.inputModalities = modalities
  if (isMaxTokensField(raw.maxTokensField)) out.maxTokensField = raw.maxTokensField
  if (typeof raw.usageInStream === "boolean") out.usageInStream = raw.usageInStream
  if (
    isRecord(raw.promptCache) &&
    (raw.promptCache.mode === "off" || raw.promptCache.mode === "automatic") &&
    (raw.promptCache.retention === undefined ||
      raw.promptCache.retention === "5m" ||
      raw.promptCache.retention === "1h")
  ) {
    const promptCache: ProviderPromptCache =
      raw.promptCache.retention === undefined
        ? { mode: raw.promptCache.mode }
        : { mode: raw.promptCache.mode, retention: raw.promptCache.retention }
    out.promptCache = promptCache
  }
  if (isRecord(raw.nativeToolSearch) && (raw.nativeToolSearch.mode === "hosted" || raw.nativeToolSearch.mode === "client" || raw.nativeToolSearch.mode === "anthropic-server-regex" || raw.nativeToolSearch.mode === "anthropic-server-bm25")) {
    const models = raw.nativeToolSearch.models
    if (Array.isArray(models) && models.length > 0 && models.every(isNonEmptyString)) {
      const unique = [...new Set(models)]
      const nativeToolSearch: ProviderNativeToolSearch = { mode: raw.nativeToolSearch.mode, models: unique }
      out.nativeToolSearch = nativeToolSearch
    }
  }
  if (isRecord(raw.nativeProgrammatic) && (raw.nativeProgrammatic.mode === "openai-hosted" || raw.nativeProgrammatic.mode === "anthropic-hosted-code-execution")) {
    const models = raw.nativeProgrammatic.models
    if (Array.isArray(models) && models.length > 0 && models.every(isNonEmptyString)) {
      out.nativeProgrammatic = { mode: raw.nativeProgrammatic.mode, models: [...new Set(models)] }
    }
  }
  if (isProviderProtocol(raw.protocol)) out.protocol = raw.protocol
  if (Object.keys(out).length === 0) return undefined
  return out
}

export function emptyLlm(): ProviderConfigLlm {
  return { providers: {}, defaultModel: { provider: "", model: "" } }
}

/** Normalize only the canonical `raw.llm` slice (legacy `getSectionMutationBase("llm")`). */
export function normalizeLlm(raw: unknown): ProviderConfigLlm {
  if (!isRecord(raw)) return emptyLlm()
  const providers: Record<string, ProviderConfig> = {}
  if (isRecord(raw.providers)) {
    for (const [id, config] of Object.entries(raw.providers)) {
      const normalized = normalizeProviderConfigEntry(config)
      if (normalized !== undefined) setOwn(providers, id, normalized)
    }
  }
  const dm = isRecord(raw.defaultModel) ? raw.defaultModel : {}
  const defaultModel: ProviderDefaultModel = {
    provider: isNonEmptyString(dm.provider) ? dm.provider : "",
    model: isNonEmptyString(dm.model) ? dm.model : "",
    ...(typeof dm.reasoningEffort === "string"
      ? { reasoningEffort: dm.reasoningEffort === "none" ? "off" : dm.reasoningEffort }
      : {}),
  }
  const llm: ProviderConfigLlm = { providers, defaultModel }
  if (
    isRecord(raw.videoAudio) &&
    isNonEmptyString(raw.videoAudio.provider) &&
    isNonEmptyString(raw.videoAudio.model)
  ) {
    llm.videoAudio = { provider: raw.videoAudio.provider, model: raw.videoAudio.model }
  }
  return llm
}

function migrateLegacyProtocol(value: unknown): ProviderProtocol | undefined {
  if (value === "openai-compatible") return "openai-completions"
  if (value === "anthropic") return "anthropic-messages"
  if (value === "openai-responses" || value === "gemini" || value === "bedrock") return value
  return undefined
}

/**
 * Map the legacy `tui.providers` pin rows (`{ providers: { [id]: row }, activeProviderId }`)
 * into canonical provider entries. Only baseUrl/name/apiKeyRef/modelsUrl/protocol are read.
 */
export function migrateLegacyTuiProviders(rawPin: unknown): {
  providers: Record<string, ProviderConfig>
  activeProviderId: string
} {
  if (!isRecord(rawPin) || !isRecord(rawPin.providers)) {
    return { providers: {}, activeProviderId: "" }
  }
  const providers: Record<string, ProviderConfig> = {}
  for (const [id, value] of Object.entries(rawPin.providers)) {
    if (!isRecord(value) || typeof value.baseUrl !== "string" || value.baseUrl === "") continue
    const config: ProviderConfig = { baseURL: stripBaseURLSuffix(value.baseUrl) }
    if (isNonEmptyString(value.name)) config.displayName = value.name
    if (isNonEmptyString(value.apiKeyRef)) config.apiKeyEnv = value.apiKeyRef
    if (isNonEmptyString(value.modelsUrl)) config.modelsURL = value.modelsUrl
    const protocol = migrateLegacyProtocol(value.protocol)
    if (protocol !== undefined) config.protocol = protocol
    setOwn(providers, id, config)
  }
  return {
    providers,
    activeProviderId: typeof rawPin.activeProviderId === "string" ? rawPin.activeProviderId : "",
  }
}

/** Merge canonical providers over legacy tui providers and apply the legacy default-provider fallback. */
export function normalizeLlmWithLegacy(rawLlm: unknown, rawTuiProviders: unknown): ProviderConfigLlm {
  const canonical = normalizeLlm(rawLlm)
  const legacy = migrateLegacyTuiProviders(rawTuiProviders)
  const providers: Record<string, ProviderConfig> = {}
  for (const [id, config] of Object.entries(legacy.providers)) setOwn(providers, id, config)
  for (const [id, config] of Object.entries(canonical.providers)) {
    const prior = Object.prototype.hasOwnProperty.call(providers, id) ? providers[id] : undefined
    setOwn(providers, id, { ...prior, ...config })
  }
  const defaultModel: ProviderDefaultModel = {
    ...canonical.defaultModel,
    provider:
      canonical.defaultModel.provider !== ""
        ? canonical.defaultModel.provider
        : legacy.activeProviderId,
  }
  const llm: ProviderConfigLlm = { providers, defaultModel }
  if (canonical.videoAudio !== undefined) llm.videoAudio = { ...canonical.videoAudio }
  return llm
}

/** Raw legacy tui provider pin nested at `tui.providers`. */
export function legacyTuiPinFromDocument(doc: Record<string, unknown>): unknown {
  return isRecord(doc.tui) ? doc.tui.providers : undefined
}
