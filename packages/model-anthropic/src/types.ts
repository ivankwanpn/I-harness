import type {
  LiveExecutionIdentity,
  ModelFetch,
  NativeProgrammaticProfile,
  NativeToolSearchProfile,
  PromptCacheConfig,
} from "@ih-neo/model-wire"

export interface AnthropicConfig {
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
  promptCache?: PromptCacheConfig
  // M14: mirrors ProviderProfile.inputModalities — when the route lacks
  // "image", images are projected out before wire mapping.
  inputModalities?: ("text" | "image")[]
  /** M59: literal extra request headers (gateway-required). The adapter's own
   * headers win on case-insensitive collisions. */
  headers?: Record<string, string>
  /** Explicit operator-verified native tool search capability for this route. */
  nativeToolSearch?: NativeToolSearchProfile
  /** Explicit operator-verified hosted Anthropic code-execution programmatic capability. */
  nativeProgrammatic?: NativeProgrammaticProfile
}
