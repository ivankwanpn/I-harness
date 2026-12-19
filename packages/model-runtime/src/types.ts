import type { CodexSubscriptionOptions } from "@ih-neo/codex-subscription"
import type {
  CredentialStore,
  CredentialStoreOptions,
  ProviderAuthResolver,
} from "@ih-neo/credential-refs"
import type {
  InputModality,
  MaxTokensField,
  ProviderConfig,
  ProviderConfigLlm,
  ProviderConfigLlmInput,
  ProviderConfigMutationOptions,
  ProviderConfigObservation,
  ProviderConfigSnapshot,
  ProviderDefaultModel,
  ProviderModel,
  ProviderNativeProgrammatic,
  ProviderNativeToolSearch,
  ProviderPromptCache,
  ProviderProtocol as ConfigProtocol,
} from "@ih-neo/provider-config"
import type {
  CapacityDomain,
  ContextBindingMetadata,
  ModelBudgetBinding,
  ModelLimits,
  RouteBudgetCapability,
} from "./evidence.ts"

/** Settings-level wire protocol (`openai-completions` is the settings spelling). */
export type SettingsProviderProtocol = ConfigProtocol
/** Adapter-level wire protocol used by provider profiles and bindings. */
export type ProviderProtocol =
  | "openai-responses"
  | "openai-compatible"
  | "anthropic-messages"
  | "gemini"
  | "bedrock"
export type ProviderWireProtocol = ProviderProtocol

export type ReasoningEffort = "off" | "low" | "medium" | "high" | "xhigh" | "max"

export interface LLMUsage {
  measurementValidity?: "invalid"
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheCreationTokens?: number
  inputTokenSemantics?: "includes-cache" | "excludes-cache"
}

/** Structural subset of the adapter stream events consumed by Neo's text model. */
export type ModelStreamEvent =
  | { type: "activity"; activity: unknown }
  | { type: "retry"; retry: unknown }
  | { type: "text/chunk"; text: string }
  | { type: "reasoning"; text: string; blockId?: string }
  | { type: "tool_call"; call: { id?: string; name: string; args: unknown } }
  | {
      type: "tool_search_call"
      item: {
        type: "tool_search_call"
        id: string
        call_id: string
        execution: "client"
        arguments: Record<string, unknown>
      }
    }
  | { type: "usage"; usage: LLMUsage }
  | {
      type: "end"
      truncated?: true
      refused?: true
      thinkingBlocks?: unknown[]
      providerContinuation?: unknown
    }
  | { type: "error"; error: Error }

export interface LiveExecutionIdentity {
  version: 1
  runtimeId: string
  bindingLifetimeId: string
  authEpoch: string
  scope: "binding-credential" | "managed-subscription"
  coldCompatible: false
}

/**
 * Request shape forwarded to an injected protocol client. Fields beyond the
 * documented ones belong to the injected client and are never interpreted here.
 */
export interface ModelRequest {
  messages?: unknown[]
  tools?: unknown[]
  systemPrompt?: string
  baseInstructions?: string
  model?: string
  reasoningEffort?: ReasoningEffort
  promptCache?: { mode?: "off" | "default"; key?: string }
  maxOutputTokens?: number
  signal?: AbortSignal
  sessionId?: string
  requestScope?: unknown
  generation?: unknown
  onTransportIssue?: () => void
  confirmExecution?: (confirmation: unknown) => void
  validateBeforeTransport?: () => void
  onTerminalResponse?: (hint: unknown) => void
  onStreamActivity?: (kind: string) => void
  retryOutput?: "discard"
  [key: string]: unknown
}

export interface PreparedStreamControl {
  generation?: unknown
  signal?: AbortSignal
  onTransportIssue?: () => void
  confirmExecution?: (confirmation: unknown) => void
  validateBeforeTransport?: () => void
  onStreamActivity?: (kind: string) => void
  onTerminalResponse?: (hint: unknown) => void
}

/**
 * Prepared request returned by injected clients. The legacy and Neo protocol
 * clients own its concrete measurement/validation objects; this runtime forwards
 * them unchanged so evidence is never synthesized or weakened here.
 */
export interface PreparedModelRequest {
  readonly measurement?: unknown
  readonly validation?: unknown
  readonly retryPolicy?: unknown
  readonly textOutput?: unknown
  readonly localExecutionIdentity?: unknown
  withOutputCap?(cap: number | undefined): PreparedModelRequest
  stream(control?: PreparedStreamControl): AsyncIterable<ModelStreamEvent>
}

export interface ModelClient {
  readonly executionIdentity?: LiveExecutionIdentity
  /** Adapter-published opaque model extension ports. Forwarded unchanged. */
  readonly extensions?: readonly unknown[]
  /** Adapter-owned predicate for durable provider continuation replay. */
  readonly retainProviderContinuation?: (continuation: unknown) => boolean
  /** Adapter-attested legacy capability aliases, when the concrete client declares them. */
  readonly nativeToolSearch?: { readonly mode: string }
  readonly nativeProgrammatic?: { readonly mode: string }
  /** Release adapter-owned resources (for example a real SDK client). Idempotent. */
  dispose?(): Promise<void> | void
  stream(request: ModelRequest): AsyncIterable<ModelStreamEvent>
  prepare?(request: ModelRequest): Promise<PreparedModelRequest>
  /** Pure adapter ingress check run against the caller's original request before any snapshot. */
  validateBeforeSnapshot?(request: ModelRequest): void
}

export type BuildModelClient = (
  profile: ProviderProfile,
  model: string,
  extra?: Record<string, unknown>,
) => ModelClient

export interface ModelWaitPolicy {
  firstResponseMs: number
  progressMs: number
}

export interface ModelWaitSettings {
  firstResponseSeconds: number
  progressSeconds: number
}

export interface RetryBackoffConfig {
  initialDelayMs?: number
  maxDelayMs?: number
  jitterRatio?: number
}

export interface NormalRetryPolicyConfig {
  mode: "normal"
  maxRetries?: number
  retryableCodes?: string[]
  backoff?: RetryBackoffConfig
}

export interface AlwaysRetryPolicyConfig {
  mode: "always"
  backoff?: RetryBackoffConfig
}

export type RetryPolicyConfig = NormalRetryPolicyConfig | AlwaysRetryPolicyConfig

export interface ProviderModelContext {
  contextWindow?: number
  maxContextWindow?: number
}

/**
 * Profile handed to an injected client builder. Structurally compatible with
 * the legacy `@i-harness/provider` profile so P4 wiring can inject its
 * `defaultProviderRegistry()` and `buildModelClient` without this package
 * importing either.
 */
export interface ProviderProfile {
  executionIdentity?: LiveExecutionIdentity
  name: string
  /** Bedrock-family route settings mapped structurally by the host bridge. */
  region?: string
  profile?: string
  runtimeOptions?: {
    credentials?: unknown
    endpoint?: unknown
    requestHandler?: unknown
  }
  catalog?: string
  displayName: string
  protocol: ProviderProtocol
  baseUrl?: string
  apiKey?: string
  codexSubscription?: boolean
  resolveCodexAuth?: (
    signal?: AbortSignal,
  ) => Promise<{ accessToken: string; accountId: string; authEpoch?: string }>
  apiKeyEnv?: string
  models?: string[]
  defaultModel?: string
  inputModalities?: ("text" | "image")[]
  maxTokensField?: "max_tokens" | "max_completion_tokens"
  usageInStream?: boolean
  promptCache?: ProviderPromptCache
  /** Explicit provider-hosted native tool search profile; omitted means unsupported. */
  nativeToolSearch?: ProviderNativeToolSearch
  /** Explicit OpenAI-hosted programmatic tool calling profile; omitted means unsupported. */
  nativeProgrammatic?: ProviderNativeProgrammatic
  contextWindow?: number
  maxContextWindow?: number
  modelContexts?: Record<string, ProviderModelContext>
  headers?: Record<string, string>
  modelWait?: ModelWaitPolicy
  retryPolicy?: RetryPolicyConfig
}

/** One discoverable model (probe results or configured rows). */
export interface ModelDescriptor {
  id: string
  inputModalities?: ("text" | "image")[]
  name?: string
  contextWindow?: number
  inputTokenLimit?: number
  outputTokenLimit?: number
  maxTokens?: number
  protocol?: SettingsProviderProtocol
}

export interface ProbeRequest {
  signal?: AbortSignal
  baseURL?: string
  modelsURL?: string
  apiKey?: string
  protocol?: string
  headers?: Record<string, string>
}

export type Probe = (request: ProbeRequest) => Promise<ModelDescriptor[]>

/**
 * Host-injected protocol registry. `list()`/`get()` describe route templates
 * and model-card families, `probeModels()` performs endpoint discovery, and
 * `buildClient()` may supply the client factory instead of the separate
 * `buildClient` option. Extra methods of the legacy registry are ignored.
 */
export interface ProtocolRegistry {
  list(): readonly ProviderProfile[]
  get(name: string): ProviderProfile | undefined
  probeModels?(route: string, request: ProbeRequest): Promise<ModelDescriptor[]>
  buildClient?: BuildModelClient
}

export type ProviderRegistry = ProtocolRegistry
export type ModelProtocolRegistry = ProtocolRegistry

export type ProviderAuthSource = "env" | "file" | "ambient" | "oauth"

export interface ProviderRuntimeAuth {
  configured: boolean
  source?: ProviderAuthSource
  writable: boolean
}

/** Safe, metadata-only directory row. Never contains key or token values. */
export interface ProviderRuntimeEntry {
  oauthAccountId?: string
  oauthProvider?: "openai-codex"
  videoAudioModel?: string
  id: string
  displayName: string
  baseURL?: string
  modelsURL?: string
  apiKeyEnv?: string
  protocol?: SettingsProviderProtocol
  configured: boolean
  auth: ProviderRuntimeAuth
  models: ModelDescriptor[]
  defaultModel?: string
  selectedDefaultModel?: string
  selectedDefaultReasoningEffort?: string
  discovery: "available" | "manual-only"
  catalog?: string
  cardFamily: string
  promptCache?: ProviderPromptCache
}

export interface ModelFields {
  protocol?: SettingsProviderProtocol | null
  contextWindow?: number | null
  inputTokenLimit?: number | null
  outputTokenLimit?: number | null
  maxTokens?: number | null
  name?: string | null
  inputModalities?: InputModality[] | null
}

export interface ProviderPatch {
  baseURL?: string | null
  protocol?: SettingsProviderProtocol | null
  catalog?: string | null
  displayName?: string | null
  modelsURL?: string | null
  apiKeyEnv?: string | null
  promptCache?: ProviderPromptCache | null
  nativeToolSearch?: ProviderNativeToolSearch | null
}

export interface SessionModelBinding {
  budgetBinding?: ModelBudgetBinding
  contextMetadata?: ContextBindingMetadata
  client: ModelClient
  providerId: string
  modelId: string
  label: string
  protocol?: ProviderProtocol
  reasoningEffort?: ReasoningEffort
  reasoningEfforts?: ReasoningEffort[]
  contextWindow?: number
  maxOutputTokens?: number
  imageInput?: true
  /** Hash of destination-critical route settings used to guard facade reacquisition. */
  readonly routeIdentity?: string
  /** Host-attested, explicitly configured native tool search capability for this resolved route. */
  readonly nativeToolSearch?: { readonly mode: string }
  /** Host-attested, explicitly configured hosted programmatic capability for this resolved route. */
  readonly nativeProgrammatic?: { readonly mode: string }
}

export type ModelResolutionState =
  | { status: "unconfigured"; reason: string }
  | { status: "invalid"; reason: string; providerId?: string; modelId?: string }
  | { status: "ready"; binding: SessionModelBinding }

export interface ResolveModelInput {
  sessionSelection?: {
    provider: string
    model: string
    protocol?: SettingsProviderProtocol
    reasoningEffort?: string
  }
  override?: string
}

export type ProviderConfigIntake = ProviderConfig
export type ProviderConfigModelInput = ProviderModel
export type ProviderConfigDefaultModel = ProviderDefaultModel
export type ProviderConfigPromptCache = ProviderPromptCache
export type ProviderConfigMaxTokensField = MaxTokensField
export type ProviderConfigInputModality = InputModality
export type ProviderConfigLlmValue = ProviderConfigLlm
export type ProviderConfigLlmPatch = ProviderConfigLlmInput

/**
 * Async configuration port. `@ih-neo/provider-config`'s `ProviderConfigStore`
 * satisfies it directly. Reads are strict observations of the current document;
 * writes carry the observed revision/stamp as CAS guards and publish atomically.
 */
export interface ModelConfigStore {
  readObserved(): Promise<ProviderConfigObservation>
  setLlm(
    input: ProviderConfigLlmInput,
    options?: ProviderConfigMutationOptions,
  ): Promise<ProviderConfigSnapshot>
  dropLegacyTuiProvider?(
    id: string,
    options?: ProviderConfigMutationOptions,
  ): Promise<ProviderConfigSnapshot>
}

/**
 * Injected Codex subscription account port. Neo's `CodexSubscription` fits
 * directly (`state`, `token`/`authorize`). `models()` is optional and only kept
 * for adapters that still expose it; the Neo service owns no model-list call.
 */
export interface CodexSubscriptionAdapter {
  state(): Promise<{ accountId?: string; status: string }>
  token(
    accountId: string,
    signal?: AbortSignal,
  ): Promise<{ accessToken: string; accountId: string; authEpoch?: string }>
  authorize?(
    accountId: string,
    signal?: AbortSignal,
  ): Promise<{ accessToken: string; accountId: string; authEpoch?: string }>
  models?(accountId: string): Promise<ModelDescriptor[]>
  close?(): Promise<void>
}

export type CodexRuntimeOptions = Omit<CodexSubscriptionOptions, "directory">

export interface CreateModelRuntimeOptions {
  /** Neo ProviderConfigStore or a structurally compatible async store. */
  configStore: ModelConfigStore
  /** Credential store used for API-key refs (env > file, redacted describe). */
  credentials: CredentialStore
  /** Optional host auth resolver; OAuth account refs still use `codex`. */
  auth?: ProviderAuthResolver
  /** Host-injected protocol registry (templates, probes, optional client factory). */
  registry: ProtocolRegistry
  /** Host-injected client factory; required unless `registry.buildClient` exists. */
  buildClient?: BuildModelClient
  /** Optional Codex subscription adapter (safe state + short-lived token). */
  codex?: CodexSubscriptionAdapter
  /** Fresh read of modelWait execution settings; defaults to `modelWait`. */
  readModelWait?: () => Promise<ModelWaitSettings>
  /** Fresh read of the retry limit; defaults to `modelRetryLimit`. */
  readModelRetryLimit?: () => Promise<number>
  /** Initial/fallback modelWait when no live reader is injected. */
  modelWait?: ModelWaitSettings
  /** Initial/fallback retry limit when no live reader is injected. */
  modelRetryLimit?: number
}

export interface FileModelRuntimeOptions {
  settingsPath: string
  credentialsPath: string
  registry: ProtocolRegistry
  buildClient?: BuildModelClient
  auth?: ProviderAuthResolver
  codex?: CodexSubscriptionAdapter
  /** Options for a codex service created by this file runtime. */
  codexOptions?: CodexRuntimeOptions
  /** Options for credential stores created by this file runtime. */
  credentialOptions?: CredentialStoreOptions
}

export interface ModelRuntime {
  directory(): Promise<ProviderRuntimeEntry[]>
  resolveModel(input: ResolveModelInput): Promise<ModelResolutionState>
  describeModelBindingMetadata(
    input: ResolveModelInput,
  ): Promise<ContextBindingMetadata | undefined>
  upsertProvider(id: string, config: ProviderConfig): Promise<void>
  createProvider(
    id: string,
    fields: Omit<ProviderConfig, "inputModalities">,
  ): Promise<void>
  patchProvider(id: string, patch: ProviderPatch): Promise<void>
  removeProvider(id: string): Promise<void>
  setApiKey(id: string, value: string): Promise<void>
  clearApiKey(id: string): Promise<void>
  probeModels(
    id: string,
    options?: { signal?: AbortSignal; protocol?: SettingsProviderProtocol },
  ): Promise<ModelDescriptor[]>
  addModels(id: string, rows: readonly ProviderConfigModelInput[]): Promise<ModelDescriptor[]>
  replaceSubscriptionModels(
    id: string,
    accountId: string,
    rows: readonly ProviderConfigModelInput[],
  ): Promise<void>
  setModel(id: string, modelId: string, fields: ModelFields): Promise<ModelDescriptor[]>
  removeModel(id: string, modelId: string): Promise<ModelDescriptor[]>
  discoverModels(
    id: string,
    options?: { force?: boolean; signal?: AbortSignal },
  ): Promise<ModelDescriptor[]>
  setDefaultModel(selection: ProviderDefaultModel): Promise<void>
  setVideoAudioModel(selection: { provider: string; model: string } | null): Promise<void>
  close?(): Promise<void>
}

export type {
  CapacityDomain,
  ContextBindingMetadata,
  ModelBudgetBinding,
  ModelLimits,
  RouteBudgetCapability,
}
