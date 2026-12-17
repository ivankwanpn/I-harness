import type {
  ModelWaitSettings,
  ProviderConfigIntake,
  SettingsProviderProtocol,
} from "./types.ts"

/** The route fields `patchProvider` may change (runtime allowlist). */
export const PATCHABLE_PROVIDER_FIELDS = [
  "baseURL",
  "protocol",
  "catalog",
  "displayName",
  "modelsURL",
  "apiKeyEnv",
  "promptCache",
] as const

/** Validate before resolving any bearer credential, including hand-edited settings. */
export function validateChatGptRoute(
  config: ProviderConfigIntake,
  protocol?: SettingsProviderProtocol,
): void {
  if (!config.oauthAccountId) return
  if (
    !/^[a-zA-Z0-9._-]{1,128}$/.test(config.oauthAccountId) ||
    config.protocol !== "openai-responses" ||
    (protocol !== undefined && protocol !== "openai-responses") ||
    config.oauthProvider !== "openai-codex" ||
    (config.baseURL !== undefined && config.baseURL !== "https://chatgpt.com/backend-api/codex") ||
    config.modelsURL !== undefined ||
    config.apiKeyEnv !== undefined ||
    Object.keys(config.headers ?? {}).length > 0 ||
    config.models?.some(
      (model) => model.protocol !== undefined && model.protocol !== "openai-responses",
    )
  ) {
    throw new Error(
      "ChatGPT Codex subscription requires its Codex Responses endpoint and account authorization",
    )
  }
}

/** Generated credential slot name, byte-compatible with the shipped provider runtime. */
export function providerApiKeyRef(id: string): string {
  let normalized = id
    .toUpperCase()
    .replace(/[^A-Z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
  if (normalized === "") normalized = "PROVIDER"
  if (/^[0-9]/.test(normalized)) normalized = `PROVIDER_${normalized}`
  return `${normalized}_API_KEY`
}

/** Alias matching the local-session provider-settings slot helper. */
export const credentialSlot = providerApiKeyRef

export function assertProviderId(id: string): void {
  if (id.trim() === "") throw new Error("provider id is required")
}

export const DEFAULT_MODEL_WAIT: ModelWaitSettings = Object.freeze({
  firstResponseSeconds: 300,
  progressSeconds: 300,
})
export const DEFAULT_MODEL_RETRY_LIMIT = 5

export function validModelWaitSeconds(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    (value === 0 || (value >= 30 && value <= 3600))
  )
}

/** Normalize `settings.modelWait` exactly like the legacy settings defaults. */
export function normalizeModelWait(value: unknown): ModelWaitSettings {
  const data =
    value !== null && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {}
  return {
    firstResponseSeconds: validModelWaitSeconds(data.firstResponseSeconds)
      ? (data.firstResponseSeconds as number)
      : DEFAULT_MODEL_WAIT.firstResponseSeconds,
    progressSeconds: validModelWaitSeconds(data.progressSeconds)
      ? (data.progressSeconds as number)
      : DEFAULT_MODEL_WAIT.progressSeconds,
  }
}

/** Normalize `settings.modelRetryLimit` (safe integer 0..100, default 5). */
export function normalizeModelRetryLimit(value: unknown): number {
  return typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 100
    ? value
    : DEFAULT_MODEL_RETRY_LIMIT
}
