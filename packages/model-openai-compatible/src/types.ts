import type {
  LiveExecutionIdentity,
  ModelFetch,
  PromptCacheConfig,
} from "@ih-neo/model-wire"

export interface OpenAICompatibleConfig {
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
  /** Only explicit off removes manual controls; no cache keys are generated
   * for a Chat-compatible gateway by the automatic mode. */
  promptCache?: PromptCacheConfig
  // Mirrors ProviderProfile.inputModalities — when the route lacks "image",
  // images are projected out before wire mapping.
  inputModalities?: ("text" | "image")[]
  /** Which wire field carries the cap on THIS route. Default `max_tokens`
   * (the compatible-gateway spelling). */
  maxTokensField?: "max_tokens" | "max_completion_tokens"
  /** Whether this route's requests ASK for usage
   * (`stream_options.include_usage`). Default `true`. `false` sends NOTHING
   * (not `include_usage: false`) for gateways that reject the key. */
  usageInStream?: boolean
  /** Literal extra request headers (gateway-required). The adapter's own
   * headers win on case-insensitive collisions. */
  headers?: Record<string, string>
}
