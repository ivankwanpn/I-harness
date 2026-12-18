import type {
  LiveExecutionIdentity,
  ModelFetch,
  NativeProgrammaticProfile,
  NativeToolSearchProfile,
  PromptCacheConfig,
} from "@ih-neo/model-wire"

export interface OpenAIConfig {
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
  /** Account-bound Codex subscription requests use the Codex backend. */
  codexSubscription?: boolean
  /** Resolve immediately before each request, including retries and continuations. */
  resolveCodexAuth?: (signal?: AbortSignal) => Promise<{ accessToken: string; accountId: string; authEpoch?: string }>
  baseUrl?: string
  model: string
  providerId?: string
  options?: Record<string, unknown>
  promptCache?: PromptCacheConfig
  /** Explicit verified hosted tool-search capability for official API-key Responses routes. */
  nativeToolSearch?: NativeToolSearchProfile
  /** Explicit verified OpenAI-hosted programmatic tool calling capability. Default off. */
  nativeProgrammatic?: NativeProgrammaticProfile
  // M14: mirrors ProviderProfile.inputModalities — when the route lacks
  // "image", images are projected out before wire mapping. Forwarded by
  // buildModelClient (Task 6).
  inputModalities?: ("text" | "image")[]
  /** M59: literal extra request headers (gateway-required). The adapter's own
   * headers win on collision. */
  headers?: Record<string, string>
}
