/** Closed provider wire protocols understood by the provider configuration slice. */
export const PROVIDER_PROTOCOLS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "gemini",
  "bedrock",
] as const
export type ProviderProtocol = (typeof PROVIDER_PROTOCOLS)[number]

export const INPUT_MODALITIES = ["text", "image"] as const
export type InputModality = (typeof INPUT_MODALITIES)[number]

export const MAX_TOKENS_FIELDS = ["max_tokens", "max_completion_tokens"] as const
export type MaxTokensField = (typeof MAX_TOKENS_FIELDS)[number]

/** Closed vocabulary accepted when mutating `llm.defaultModel.reasoningEffort`. */
export const REASONING_EFFORTS = ["off", "low", "medium", "high", "xhigh", "max"] as const

export interface ProviderModel {
  id: string
  name?: string
  contextWindow?: number
  inputTokenLimit?: number
  outputTokenLimit?: number
  maxTokens?: number
  protocol?: ProviderProtocol
  inputModalities?: InputModality[]
}

export interface ProviderPromptCache {
  mode: "off" | "automatic"
  retention?: "5m" | "1h"
}

/**
 * Opaque plain frozen JSON object stored under the legacy `nativeToolSearch` /
 * `nativeProgrammatic` on-disk keys. This generic settings package deliberately
 * owns no provider mode vocabulary; each protocol adapter validates the shape,
 * allowed modes, models and route eligibility before enabling a capability.
 */
export type ProviderNativeSetting = Readonly<Record<string, unknown>>

/** Legacy on-disk key `nativeToolSearch`; vocabulary is owned by the protocol adapter. */
export type ProviderNativeToolSearch = ProviderNativeSetting

/** Legacy on-disk key `nativeProgrammatic`; vocabulary is owned by the protocol adapter. */
export type ProviderNativeProgrammatic = ProviderNativeSetting

/**
 * Normalized known fields of one `llm.providers.<id>` entry. `apiKeyEnv` and
 * `oauthAccountId` are reference names only; this package never resolves or
 * stores key material or account tokens.
 */
export interface ProviderConfig {
  apiKeyEnv?: string
  oauthAccountId?: string
  oauthProvider?: "openai-codex"
  baseURL?: string
  modelsURL?: string
  displayName?: string
  catalog?: string
  protocol?: ProviderProtocol
  models?: ProviderModel[]
  headers?: Record<string, string>
  inputModalities?: InputModality[]
  maxTokensField?: MaxTokensField
  usageInStream?: boolean
  promptCache?: ProviderPromptCache
  nativeToolSearch?: ProviderNativeToolSearch
  nativeProgrammatic?: ProviderNativeProgrammatic
}

export interface ProviderDefaultModel {
  provider: string
  model: string
  reasoningEffort?: string
}

export interface ProviderConfigLlm {
  providers: Record<string, ProviderConfig>
  defaultModel: ProviderDefaultModel
  videoAudio?: { provider: string; model: string }
}

/** Input accepted by `setLlm`; omitted parts normalize to empty defaults. */
export interface ProviderConfigLlmInput {
  providers?: Record<string, ProviderConfig>
  defaultModel?: Partial<ProviderDefaultModel>
  videoAudio?: { provider: string; model: string }
}

export type ProviderConfigOp =
  | { op: "set"; path: string[]; value: unknown }
  | { op: "unset"; path: string[] }

/** Options for `mutateLlm` and `dropLegacyTuiProvider`. */
export interface ProviderConfigMutationOptions {
  /** Expected persisted `_revision.llm`; stale values reject with conflict. */
  expectedRevision?: number
  /**
   * Optional expected source stamp (from an earlier `load`/`readObserved`).
   * A mismatch rejects with conflict even when the revision counter is equal,
   * covering external editors that rewrite the document without bumping it.
   */
  expectedStamp?: ProviderConfigSourceStamp
}

/** Options for `setLlm`; the revision guard is identical to mutations. */
export type ProviderConfigSetOptions = ProviderConfigMutationOptions

/** Observed source identity of the settings document bytes. */
export type ProviderConfigSourceStamp =
  | { kind: "present"; sha256: string }
  | { kind: "missing" }
  | { kind: "unreadable"; code: string }

export interface ProviderConfigSnapshot {
  /** Effective normalized `llm` slice: canonical settings plus read-only legacy tui fallback. */
  llm: ProviderConfigLlm
  /** Normalized canonical `raw.llm` only (the provider mutation base; no tui fallback). */
  canonicalLlm: ProviderConfigLlm
  /** Persisted `_revision.llm` counter (0 when absent or invalid). */
  revision: number
  /** Bytes-level source stamp for the document this snapshot was built from. */
  stamp: ProviderConfigSourceStamp
}

export type ProviderConfigObservation =
  | {
      kind: "loaded"
      snapshot: ProviderConfigSnapshot
      stamp: { kind: "present"; sha256: string }
    }
  | {
      kind: "missing"
      snapshot: ProviderConfigSnapshot
      stamp: { kind: "missing" }
    }

export interface ProviderConfigPathOptions {
  /** Explicit settings document path; wins over configDir/env/homeDir. */
  path?: string
  /** Config directory override (legacy `SettingsStoreOptions.configDir`). */
  configDir?: string
  /** Environment map used for `IH_CONFIG_DIR`; defaults to `process.env`. */
  env?: Readonly<Record<string, string | undefined>>
  /** Home directory used when env/configDir do not select a config home. */
  homeDir?: string
}

export interface ProviderConfigStoreOptions extends ProviderConfigPathOptions {
  /**
   * Persistence hook (default: `@ih-neo/private-files.writeFileAtomic`).
   * Intended for embedding and failure-injection tests; it must publish the
   * complete text atomically or reject without changing the destination.
   */
  writeDocument?: (destination: string, text: string) => Promise<void>
}
