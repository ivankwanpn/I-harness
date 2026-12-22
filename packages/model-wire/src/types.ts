import type { ImageInput, ImageMediaType } from "@ih-neo/image-validation"
import type { GenerationRetry } from "./generation.ts"
import type { PreparedRequestMeasurement } from "./projection.ts"
import type { PreparedTextOutput } from "./text-output.ts"
import type { PreparedValidation } from "./validation.ts"

export type { ImageInput, ImageMediaType }

export type ReasoningEffort = "off" | "low" | "medium" | "high" | "xhigh" | "max"

export type RouteKind =
  | "openai-responses"
  | "openai-responses-subscription"
  | "openai-compatible"
  | "anthropic-messages"
  | "gemini"
  | "bedrock"

export interface ToolSchema {
  name: string
  description: string
  inputSchema: unknown
}

/** Route opt-in for explicit prompt-cache metadata. */
export interface PromptCacheConfig {
  mode: "off" | "automatic"
  retention?: "5m" | "1h"
}

export interface ToolCall {
  id: string
  name: string
  args: unknown
}

/** Signed provider blocks are retained for a later native continuation. */
export type ProviderThinkingBlock =
  | { type: "thinking"; thinking: string; signature: string }
  | { type: "redacted_thinking"; data: string }

/** Data-only identity for the wire facts that produced an Anthropic thinking continuation. */
export type AnthropicProducerWitnessV1 = {
  version: 1
  thinkingConfigId: string
  effortConfigId: string
  interleavedBeta: boolean
  mode: "absent" | "disabled" | "manual" | "adaptive" | "between_tools" | "unknown"
  budgetTokens?: number
  interleaving: "enabled" | "disabled" | "unknown"
}

/** Data-only identity for the wire facts that produced a Bedrock reasoning continuation. */
export type BedrockProducerWitnessV1 = {
  version: 1
  messagesPrefixId: string
  inputSurfaceId: string
  callsId: string
  callCount: number
}

export type ProviderBlockOrderEntry =
  | { kind: "reasoning"; index: number }
  | { kind: "tool"; index: number; id?: string }
  | { kind: "text"; text: string; phase?: string | null; thoughtSignature?: string }
  | { kind: "native"; index: number }

/** Native replay metadata owned by the route that produced it. */
export type ProviderContinuation =
  | {
      kind: "anthropic"
      model: string
      providerId?: string
      contentOrder?: ProviderBlockOrderEntry[]
      /** Validated opaque server_tool_use / tool_search_tool_result pairs. */
      nativeItems?: Record<string, unknown>[]
      /** Declares Anthropic server search history; omission keeps legacy replay. */
      nativeToolSearch?: { mode: import("./native-tool-search.ts").AnthropicServerToolSearchMode }
      /** Binds opaque native items to their provider-produced content. */
      nativeSearchFingerprint?: string
      /** Declares Anthropic hosted code-execution programmatic history. */
      nativeProgrammatic?: { mode: import("./native-programmatic.ts").AnthropicHostedCodeExecutionMode }
      /** Raw provider tool_use caller associations keyed by call id (direct/code execution). */
      programCallers?: import("./native-programmatic.ts").AnthropicProgramCallerRecord[]
      /** Raw provider container captured from the streamed response. */
      nativeContainer?: import("./native-programmatic.ts").AnthropicNativeContainer
      /** Binds opaque code execution items, callers and container to this producer. */
      nativeProgrammaticFingerprint?: string
      prefixFingerprint?: string
      toolBindings?: { id?: string; name: string; inputJson: string }[]
      producerWitness?: AnthropicProducerWitnessV1
      [key: string]: unknown
    }
  | { kind: "openai-compatible"; reasoningContent: string; model?: string; providerId?: string; [key: string]: unknown }
  | {
      kind: "openai-responses"
      reasoningItems: Record<string, unknown>[]
      model?: string
      providerId?: string
      origin?: "xai-api" | "xai-us-api"
      outputOrder?: ProviderBlockOrderEntry[]
      /** Validated hosted provider-owned items, preserved in their original relative positions. */
      nativeItems?: Record<string, unknown>[]
      /** Marks continuation data that also contains native search history and its execution mode. */
      nativeToolSearch?: { mode: "hosted" | "client" }
      /** Validated hosted program/program_output items in original order. */
      nativeProgrammatic?: { mode: "openai-hosted" }
      /** Program-origin call_id -> caller associations for portable function calls. */
      programCallers?: import("./native-programmatic.ts").ProgramCallerRecord[]
      /** Binds opaque native program items and caller associations to this producer. */
      nativeProgrammaticFingerprint?: string
      deepSeekReplayFingerprint?: string
      replayEndpointFingerprint?: string | null
      [key: string]: unknown
    }
  | {
      kind: "gemini"
      callSignatures: (string | null)[]
      model?: string
      providerId?: string
      thoughtParts?: { text: string; thoughtSignature?: string }[]
      textSignature?: string
      emptyTextSignatures?: string[]
      partOrder?: ProviderBlockOrderEntry[]
      callBindings?: { id?: string; name: string; argsJson: string }[]
      [key: string]: unknown
    }
  | {
      kind: "bedrock"
      reasoningBlocks: (
        | { reasoningText: { text: string; signature?: string } }
        | { redactedContentBase64: string }
      )[]
      model?: string
      providerId?: string
      contentOrder?: ProviderBlockOrderEntry[]
      producerWitness?: BedrockProducerWitnessV1
      [key: string]: unknown
    }

export type LLMContentPart =
  | { type: "text"; text: string }
  | { type: "image"; image: ImageInput & { name?: string } }

export type LLMMessage =
  | { role: "user"; content: string | LLMContentPart[] }
  | {
      role: "assistant"
      content: string
      toolCalls?: ToolCall[]
      thinkingBlocks?: unknown[]
      /** Live native replay state; adapters narrow it before use. */
      providerContinuation?: unknown
    }
  | { role: "tool"; toolCallId: string; content: string | LLMContentPart[]; isError?: true }

/** Provider-reported counters for one physical attempt. Absence is not zero. */
export interface LLMUsage {
  measurementValidity?: "invalid"
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheCreationTokens?: number
  inputTokenSemantics?: "includes-cache" | "excludes-cache"
}

export type StreamActivity = "response-start" | "tool-arguments"

/** Known-terminal HTTP status, before its optional error body is fully read. */
export interface TerminalResponseHint {
  code: "AUTH" | "QUOTA" | "INVALID_ARGUMENT"
  httpStatus: number
}

export interface ModelRetryInfo {
  requestId: string
  phase: "waiting" | "attempting" | "recovered"
  attempt: number
  maxRetries?: number
  delayMs: number
  nextAttemptAt?: number
  code: string
  httpStatus?: number
  providerId?: string
  modelId?: string
  discardOutput?: true
}

/** Ephemeral per-physical-attempt state. No model text or transport data. */
export interface ModelActivityInfo {
  requestId: string
  phase: "connecting" | "streaming" | "quiet" | "settled"
  startedAt: number
  lastProgressAt?: number
  waitingFor: "first-response" | "progress"
  outcome?: "completed" | "failed" | "cancelled"
}

export type LLMStreamEvent =
  | { type: "activity"; activity: ModelActivityInfo }
  | { type: "retry"; retry: ModelRetryInfo }
  | { type: "text/chunk"; text: string }
  | { type: "reasoning"; text: string; blockId?: string }
  | { type: "tool_call"; call: { id?: string; name: string; args: unknown; caller?: import("./native-programmatic.ts").ProgramCaller } }
  /** Validated client-executed provider tool search request; the host must search and return definitions. */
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

export interface WrappedBlockOrder<T> {
  readonly order: readonly ProviderBlockOrderEntry[]
  readonly content: string
  readonly reasoning: readonly T[]
  readonly tools: readonly T[]
  readonly textBlock: (text: string, phase?: string | null, thoughtSignature?: string) => T
  readonly calls?: readonly { id?: string }[]
}

export interface LLMRequestScope {
  readonly sessionId: string
  readonly turnId: string
  readonly isSubagent?: boolean
}

export interface LLMRequest {
  /** Opaque generation capability. Only a value created by this package is accepted. */
  generation?: unknown
  onTransportIssue?(): void
  confirmExecution?(confirmation: ExecutionConfirmation): void
  validateBeforeTransport?(): void
  /** Host-only conversation scope; never serialize into a provider body. */
  requestScope?: LLMRequestScope
  onTerminalResponse?(hint: TerminalResponseHint): void
  onStreamActivity?(kind: StreamActivity): void
  /** Host-only: the consumer can discard an uncommitted failed attempt. */
  retryOutput?: "discard"
  /** Host-only usage attribution. Protocol adapters never serialize this field. */
  sessionId?: string
  messages: LLMMessage[]
  tools: ToolSchema[]
  systemPrompt: string
  baseInstructions?: string
  model?: string
  reasoningEffort?: ReasoningEffort
  promptCache?: { mode?: "off" | "default"; key?: string }
  /** Explicit provider-hosted or client-executed tool search capability. Omitted means default off. */
  nativeToolSearch?: import("./native-tool-search.ts").NativeToolSearchRequest
  /** Explicit OpenAI-hosted programmatic tool calling capability. Omitted means default off. */
  nativeProgrammatic?: import("./native-programmatic.ts").NativeProgrammaticRequest
  /** Opaque adapter-bound extension request. Forwarded unchanged by transport helpers. */
  extension?: unknown
  signal?: AbortSignal
  maxOutputTokens?: number
}

/** Neo spelling for the same request shape. */
export type ModelRequest = LLMRequest

/**
 * Loose structural request shape accepted by @ih-neo/model-runtime's injected
 * client port. Runtime request fields are optional and requestScope/generation
 * stay unknown; clients normalize before protocol use. RuntimeModelRequest is
 * structurally compatible with model-runtime.ModelRequest without importing it.
 */
export interface RuntimeModelRequest {
  [key: string]: unknown
  messages?: unknown[]
  tools?: unknown[]
  systemPrompt?: string
  baseInstructions?: string
  model?: string
  reasoningEffort?: ReasoningEffort
  promptCache?: { mode?: "off" | "default"; key?: string }
  nativeToolSearch?: unknown
  nativeProgrammatic?: unknown
  extension?: unknown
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
}

/** Any request a host/wrapper may hand to a Neo ModelClient. */
export type ModelRequestInput = LLMRequest | RuntimeModelRequest

export interface LiveExecutionIdentity {
  version: 1
  runtimeId: string
  bindingLifetimeId: string
  authEpoch: string
  scope: "binding-credential" | "managed-subscription"
  coldCompatible: false
}

export interface ExecutionConfirmation {
  version: 1
  sendId: string
  semanticId: string
  payloadId: string
  payloadKind: "http-json-body" | "sdk-command-estimate"
  identity?: LiveExecutionIdentity
}

export interface ExecutionReceipt extends ExecutionConfirmation {
  candidateId: string
}

export interface PreparedStreamControl {
  /** Host-only continuation. The reserved retry about to run is included in retriesUsed. */
  readonly retryBudget?: Readonly<{ retriesUsed: number; maxRetries: number }>
  generation?: unknown
  onTransportIssue?(): void
  confirmExecution?(confirmation: ExecutionConfirmation): void
  validateBeforeTransport?(): void
  signal?: AbortSignal
  onStreamActivity?(kind: StreamActivity): void
  onTerminalResponse?(hint: TerminalResponseHint): void
}

export interface PreparedModelRequest {
  readonly localExecutionIdentity?: object
  readonly retryPolicy?: GenerationRetry
  readonly textOutput?: PreparedTextOutput
  readonly measurement: PreparedRequestMeasurement
  readonly validation?: PreparedValidation
  withOutputCap(cap: number | undefined): PreparedModelRequest
  stream(control?: PreparedStreamControl): AsyncIterable<LLMStreamEvent>
}

export interface ModelClient {
  readonly executionIdentity?: LiveExecutionIdentity
  /** Explicit host-configured provider-native search capability for this resolved route. */
  readonly nativeToolSearch?: { readonly mode: import("./native-tool-search.ts").NativeToolSearchMode }
  /** Explicit host-configured provider-hosted programmatic capability for this resolved route. */
  readonly nativeProgrammatic?: { readonly mode: import("./native-programmatic.ts").NativeProgrammaticMode }
  /**
   * Optional lifecycle hook for resources owned by the adapter (for example
   * an internally constructed SDK client). Hosts that build a client must call
   * dispose when finished. Injected caller-owned resources remain untouched.
   */
  dispose?(): Promise<void> | void
  /**
   * Optional pure adapter ingress check that must observe the caller's original
   * object before a waiting/retry wrapper snapshots it. Protocol adapters use
   * this for metadata whose property descriptors or prototype are significant
   * to fail-closed validation. Wrappers invoke it before snapshotting and keep
   * forwarding the same check through every layer.
   */
  validateBeforeSnapshot?(request: ModelRequestInput): void
  stream(request: ModelRequestInput): AsyncIterable<LLMStreamEvent>
  prepare?(request: ModelRequestInput): Promise<PreparedModelRequest>
}

/** Host-injected HTTP transport. `SystemFetchFunction` from @ih-neo/http-transport fits directly. */
export type ModelFetch = (
  input: Parameters<typeof globalThis.fetch>[0],
  init?: RequestInit,
  beforeTransport?: (() => Promise<(() => void) | void>) | undefined,
) => Promise<Response>

export type { GenerationRetry, PreparedRequestMeasurement, PreparedValidation, PreparedTextOutput }
