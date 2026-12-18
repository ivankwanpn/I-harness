/**
 * @ih-neo/model-wire — Neo-owned shared contracts and transport-neutral
 * runtime helpers for model protocol adapters. No @i-harness dependencies and
 * no implicit process-global fetch.
 */
export type {
  ExecutionConfirmation,
  ExecutionReceipt,
  AnthropicProducerWitnessV1,
  BedrockProducerWitnessV1,
  GenerationRetry,
  ImageInput,
  ImageMediaType,
  LLMContentPart,
  LLMMessage,
  LLMRequest,
  LLMRequestScope,
  LLMStreamEvent,
  LLMUsage,
  LiveExecutionIdentity,
  ModelActivityInfo,
  ModelClient,
  ModelFetch,
  ModelRequest,
  ModelRequestInput,
  ModelRetryInfo,
  PreparedModelRequest,
  PreparedStreamControl,
  PreparedTextOutput,
  PreparedValidation,
  PromptCacheConfig,
  ProviderBlockOrderEntry,
  ProviderContinuation,
  ProviderThinkingBlock,
  ReasoningEffort,
  RouteKind,
  RuntimeModelRequest,
  StreamActivity,
  TerminalResponseHint,
  ToolCall,
  ToolSchema,
} from "./types.ts"
export type { NativeToolSearchProfile, NativeToolSearchRequest } from "./native-tool-search.ts"
export {
  hostedToolSearchEnabled,
  validateHostedToolSearchItem,
  validateHostedToolSearchSequence,
} from "./native-tool-search.ts"
export {
  canonicalJsonData,
  canonicalJsonFingerprint,
  encodeSdkCommandData,
  encodedProjectionDigest,
  projectionFingerprint,
  semanticProjectionDigest,
  sha256Hex,
  stringifyJsonData,
  type PayloadDigestDomain,
  type ProjectionDigestDomain,
} from "./json.ts"
export {
  describeRouteBudgetCapability,
  estimateUtf8Text,
  priceProjectedBytes,
  priceProjectedText,
  ProjectionCounter,
  semanticInputIdentity,
  type ComponentFacts,
  type InputComponent,
  type PayloadIdentityV2,
  type PreparedRequestMeasurement,
  type ProjectedInputFacts,
  type RouteBudgetCapability,
  type SemanticInputIdentityV2,
} from "./projection.ts"
export {
  assertPreparedValidation,
  coherentRejection,
  createPreparedValidation,
  finalValidationError,
  localValidationRejection,
  preparedBindingError,
  readPreparedValidation,
  sanitizePreparedValidation,
  validationCollector,
  type CoverageGap,
  type FinalRejectionReason,
  type FinalValidation,
  type FinalValidationPacket,
  type FinalValidator,
  type ValidationRule,
  type ValidationSite,
} from "./validation.ts"
export {
  normalizePreparedTextOutput,
  readPreparedTextOutput,
} from "./text-output.ts"
export {
  createGenerationControl,
  freezeGenerationRetry,
  generationCandidate,
  generationError,
  isGenerationControl,
  isGenerationError,
  NO_GENERATION_RETRY,
  validGenerationRetry,
  type GenerationCandidate,
  type GenerationControl,
  type GenerationErrorCode,
  type GenerationIssue,
  type GenerationReservation,
  type LocalGenerationInvocation,
} from "./generation.ts"
export {
  isExecutionControlError,
  preparedExecution,
  sameExecutionIdentity,
  validExecutionIdentity,
  type PreparedExecutionContext,
} from "./execution.ts"
export {
  freezePreparedFacts,
  invalidPreparedRequest,
  preparedControls,
  preparedModelClient,
  prepareModelRequest,
  normalizeModelRequest,
  snapshotModelData,
  validateOutputCap,
  withPreparedRequests,
  wrapPreparedRequest,
} from "./prepared.ts"
export {
  createPreparedHttpPayload,
  createPreparedPayload,
  type HttpTerminal,
  type PreparedHttpRequest,
  type PreparedPayloadOptions,
} from "./payload.ts"
export {
  canonicalErrorCodes,
  contextMessage,
  describeChatStreamError,
  describeHttpError,
  describeTransportError,
  errorChain,
  errorRecord,
  isModelCapacityError,
  markSafeModelError,
  modelAbortError,
  modelFailureFacts,
  normalizeStreamError,
  normalizedCode,
  providerFailureFacts,
  retryErrorCode,
  safeModelFailureFacts,
  SSEParseError,
  streamEndedBeforeTerminal,
  terminalErrorCodes,
  throwIfAborted,
  type ModelFailureFacts,
} from "./errors.ts"
export {
  decodeModelSse,
  forwardSseEvents,
  parseSseBlock,
  parseSseFrames,
  readSseBlocks,
  type SseFrame,
} from "./sse.ts"
export { reportStreamActivity } from "./activity.ts"
export {
  resolvePromptCacheMode,
  validatePromptCacheConfig,
} from "./prompt-cache.ts"
export {
  hasConflictingUsage,
  mergeUsageReport,
  normalizeInputUsage,
} from "./usage.ts"
export {
  deepSeekCallFingerprint,
  ANTHROPIC_MAX_TOKENS_FALLBACK,
  isOfficialDeepSeekApi,
  isOfficialOpenAIResponses,
  officialXaiRoute,
  resolveXaiEffort,
  responsesEndpoint,
  responsesEndpointFingerprint,
} from "./routes.ts"
export {
  assertNativeRequestIngress,
  assertNativeProducerWitnesses,
  validNativeProducerWitness,
} from "./native-witness.ts"
export {
  bindVisibleToolIds,
  canReplayContinuation,
  hasReorderedTools,
  hasTextAfterTool,
  projectImagesForProvider,
  replayBlockOrder,
  replayVisibleToolOrder,
  textProtocolToolResult,
  toolResultImageLabel,
} from "./messages.ts"
export { createWaitingGuard, type ModelWaitPolicy } from "./waiting-guard.ts"
export {
  backoffDelay,
  consumeRetryFailure,
  createRetryingClient,
  resolveRetryPolicy,
  retainRetryFailure,
  type AlwaysRetryPolicyConfig,
  type NormalRetryPolicyConfig,
  type ResolvedAlwaysRetryPolicy,
  type ResolvedNormalRetryPolicy,
  type ResolvedRetryBackoff,
  type ResolvedRetryPolicy,
  type RetryableErrorCode,
  type RetryBackoffConfig,
  type RetryPolicyConfig,
} from "./retry.ts"
