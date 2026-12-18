/**
 * @ih-neo/provider-config — Neo-owned configuration slice for `settings.json`.
 *
 * Owns only the `llm` provider/model plane, `_revision.llm`, the read-only
 * legacy `tui.providers` fallback and its explicit row removal. It never reads
 * credentials, never stores key material and never writes unrelated legacy
 * settings sections.
 */
export { resolveSettingsPath, ProviderConfigStore, createProviderConfig, createProviderConfigStore } from "./store.ts"
export {
  ProviderConfigConflictError,
  ProviderConfigReadError,
  ProviderConfigValidationError,
} from "./errors.ts"
export { normalizeLlm, normalizeLlmWithLegacy } from "./normalize.ts"
export {
  INPUT_MODALITIES,
  MAX_TOKENS_FIELDS,
  NATIVE_TOOL_SEARCH_MODES,
  PROVIDER_PROTOCOLS,
  REASONING_EFFORTS,
} from "./types.ts"
export type {
  InputModality,
  MaxTokensField,
  NativeToolSearchMode,
  ProviderConfig,
  ProviderConfigLlm,
  ProviderConfigLlmInput,
  ProviderConfigMutationOptions,
  ProviderConfigObservation,
  ProviderConfigOp,
  ProviderConfigPathOptions,
  ProviderConfigSetOptions,
  ProviderConfigSnapshot,
  ProviderConfigSourceStamp,
  ProviderConfigStoreOptions,
  ProviderDefaultModel,
  ProviderModel,
  ProviderPromptCache,
  ProviderNativeToolSearch,
  ProviderNativeProgrammatic,
  ProviderProtocol,
} from "./types.ts"
