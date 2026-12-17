import type {
  LiveExecutionIdentity,
  ModelFetch,
  PromptCacheConfig,
} from "@ih-neo/model-wire"

export interface GeminiConfig {
  executionIdentity?: LiveExecutionIdentity
  apiKey: string
  /**
   * Trusted per-client transport, typically a host-owned fetch or
   * @ih-neo/http-transport SystemFetchFunction. This Neo adapter deliberately
   * never falls back to process-global fetch: the field stays optional for
   * structural compatibility with legacy caller configs, and construction
   * fails closed when it is absent.
   */
  fetch?: ModelFetch
  baseUrl?: string
  model: string
  providerId?: string
  options?: Record<string, unknown>
  /** Only explicit off removes a manual cachedContent reference. */
  promptCache?: PromptCacheConfig
  // M14: mirrors ProviderProfile.inputModalities — when the route lacks
  // "image", images are projected out before wire mapping.
  inputModalities?: ("text" | "image")[]
  /** M59: literal extra request headers (gateway-required). The adapter's own
   * headers win on collision. */
  headers?: Record<string, string>
}
