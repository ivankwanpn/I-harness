export { validateLineageHeader, validateSubagentHeader } from "./events/header.ts"
// Stable package facade. Internal owners import each other directly.
export { Inbox, SYSTEM_INPUT_PLUGIN } from "./inbox.ts"
export { readInbox } from './inbox-view.ts'
export { AsyncInbox } from './managed/inbox.ts'
export type { AdmittedInput, PendingInput, InputDelivery, InputIntent, InputSynthetic, InputDisplay, UserMessageInput } from "./inbox.ts"

export { CURRENT_FORMAT_VERSION, INPUT_CONTRACT_FORMAT_VERSION } from "./events/types.ts"
export type { GenerationAcceptanceDraft } from './managed/groups.ts'
export { validInputPromotionDraft } from './managed/groups.ts'
export type { InputPromotionDraft } from './managed/groups.ts'
export { validInputPreparationEvent, inputObservationText } from './events/input-preparation.ts'
export type { InputPreparationEvent, PreparedInputResult, PreparedInputObservation } from './events/input-preparation.ts'
export type { GenerationPurpose, GenerationLane, GenerationOrigin, GenerationRetry, GenerationLimits, GenerationCandidate, GenerationEvent, GenerationActionEvent, GenerationAttemptEvent } from './events/generation.ts'
export { generationLimits, isGenerationEventType, validGenerationEvent, validGenerationRetry } from './events/generation.ts'
export { readGenerationActions, type GenerationActionState } from './conversation/generation.ts'
export type { ConversationAddress, ConversationItemRef, ConversationCoverage, ContextReplacementRecordV1 } from './events/replacement.ts'
export type { InputProvenance, ConversationSemanticsEvent, ExchangeAcceptedEvent } from "./events/conversation.ts"
export { validateConversationEventShape } from "./events/conversation.ts"
export { validNativeProducerWitness } from './projection/native-witness.ts'
export { createConversationValidationIndex, validateConversationHistory } from "./conversation/validation.ts"
export { validateSemanticBootstrapHistory, validateSemanticBootstrapAppend } from './conversation/bootstrap-validation.ts'
export type { ConversationValidationIndex } from "./conversation/validation.ts"
export type {
  ModelRetryInfo,
  ModelActivityInfo,
  SessionEvent,
  TodoItemStatus,
  TodoItem,
  GoalPhase,
  GoalOperation,
  GoalRef,
  GoalSnapshot,
  SessionHeader,
  Session,
} from "./events/types.ts"
export { createSession, append } from "./events/append.ts"
export type { ContextBindingMetadata, ContextUsageCheckpoint, RequestBudgetSnapshot, BudgetRead, ContextRecoveryFacts, ContextEvent } from "./events/context.ts"
export { validContextEvent, isContextEventType } from "./events/context.ts"
export { deriveContextBudget, deriveContextRecovery, wasContextBudgetRewritten } from "./projection/context.ts"
export { contextStateFromBudget, contextStateFromObservation, readSessionContextState, type SessionContextState } from "./context-state.ts"
export { subscribe, publishTransient } from "./events/subscription.ts"

export { IMAGE_MEDIA_TYPES, MAX_IMAGE_BYTES_PER_MESSAGE, validateImages } from "./images.ts"
export type { ImageMediaType, ImageInput } from "./images.ts"
export type { ProviderThinkingBlock, ProviderBlockOrderEntry, ProviderContinuation, LLMContentPart, LLMMessage } from "./projection/types.ts"
export { renderPruneSubstitute, derivePruneSubstitutes } from "./projection/pruning.ts"
export type { PruneRecord } from "./projection/pruning.ts"
export { rewindCuts } from "./projection/rewind.ts"
export type { RewindCut } from "./projection/rewind.ts"
export { changesContextProjection, contextProjectionRevision, deriveProjectionRewrite } from "./projection/rewrite.ts"
export { deriveMessages } from "./projection/messages.ts"
export { projectConversation, projectCurrentContext } from "./conversation/project.ts"
export { readConversationState } from "./conversation/state.ts"
export type { ConversationState } from "./conversation/state.ts"
export type { ConversationPayloadCapture } from "./conversation/payload.ts"
export { renderConversation, selectConversationMessages } from "./conversation/render.ts"
export { copyConversationData } from "./conversation/render.ts"
export type { ConversationSourceRef, ConversationProvenance, ConversationCall, ConversationItem, ConversationDiagnostic, ConversationProjection } from "./conversation/types.ts"
export { deriveSearchText } from "./projection/search.ts"
export { derivePlanMode } from "./projection/plan.ts"
export type { PlanModeView } from "./projection/plan.ts"
export { deriveSessionTitle, applySessionTitleProjection } from "./projection/title.ts"
export type { SessionTitleView } from "./projection/title.ts"

export { toJSONL, assertVersion, fromJSONL, migrate } from "./serialization/jsonl.ts"
export { stringifyJsonData, canonicalJsonData } from "./serialization/json-data.ts"

export type { AcceptedRequestAttributionV1, ContextUsageCheckpointV2, ContextUsageEventV2, CalibrationRetirementReason, ProviderReportedUsage } from "./events/attribution.ts"
export { validAcceptedRequest, sameAcceptedRequest, validProviderReportedUsage } from "./events/attribution.ts"
export type { ExchangeAcceptedEventV2 } from "./events/conversation.ts"

export { contextUsageAnchorId } from "./events/usage-anchor.ts"
export type { DeepReadonly, SessionView, SessionEventView, SeqRef, OwnerToken, BatchKey, FactReceipt, FactCode, FactOutcome, JournalPrefix, JournalMetadata, EncodedFactBatch } from './managed/types.ts'
export { FactRecoveryRequiredError } from './managed/types.ts'
export { aggregateErrors, errorCode } from './managed/error-classification.ts'
export { captureLegacyFact, isStrictFactData, freezeJsonData } from './managed/capture.ts'
export { validSettlementEvent, type SettlementEventKind } from './managed/settlement-event.ts'
export { createManagedSessionState, isManagedFactOwner } from './managed/view.ts'
export { encodeFactBatch, decodeFactBatch, legacyPrefixDigest, factPrefixDigest, readFactJournal, validJournalMetadata, validJournalPrefix } from './serialization/fact-journal.ts'
export { captureFactGroup, resolveFactGroup, modelExchangeGroup } from './managed/groups.ts'
export { validContextReductionDraft } from './managed/reduction.ts'
export { validRuntimeContextRecord, runtimeContextDigest, renderRuntimeContext } from './events/runtime-context.ts'
export type { RuntimeContextRecordV1 } from './events/runtime-context.ts'
export type { RuntimeContextFactSource, RecoverySettlementFact } from './managed/ports.ts'
export type { CapturedFactGroup, FactGroupDraft, AcceptedDraft, MetadataFact, LifecycleFact } from './managed/groups.ts'
export type { InputFacts, AgentFacts, ToolFacts, MetadataFacts, FactPorts, SettlementFacts, SettlementOwnerCut, SettlementOwnerProgress, SettlementCheckpointOwner, ManagedAction, CapturedActionFact, CapturedSettlementFact, ReceivedInputSource } from './managed/ports.ts'
export type { FactOwner, ProducerFactOutcome, NondurableFactOutcome, MetadataFactSource, FeedbackFactSource, CodeSettlementFact } from './managed/ports.ts'
export { createFactPorts } from './managed/ports-factory.ts'
export { bindFactSettlementSource, delegateFactSettlementSource, isManagedSettlementSource, isOwnedSettlementSource, settlementSourceSessionId } from './managed/source-scope.ts'
export { createNondurableFactOwner, isNondurableSession, isNondurableFactOwner, metadataFactsFor, feedbackFactsFor } from './managed/nondurable.ts'
export { committedFactSeqs, isFactRecoveryRequired } from './managed/outcome.ts'

export { projectConversationCandidate } from "./conversation/candidate.ts"
export type { ContextReductionDraft } from './managed/groups.ts'
export type { SoftReductionEvent, SoftReductionStart, SoftReductionTerminal, SoftReductionTerminalDraft } from './events/soft-reduction.ts'
export { validSoftReductionEvent, validSoftTerminalDraft } from './events/soft-reduction.ts'
export { createSoftReductionIndex } from './conversation/soft-reduction.ts'
export type { SoftReductionState } from './conversation/soft-reduction.ts'
export type { RequestBudgetSnapshotV2, AdmissionPurpose, AdmissionEstimate, AdmissionDimension, AdmissionDimensionResult, AdmissionPressure, AdmissionDisposition, AdmissionReason, AdmissionUnknownReason } from './events/admission.ts'
export { isConversationBudget, validAdmissionObservation } from './events/admission.ts'

export type * from './results/types.ts'
export { validManagedArtifactRef, validRetainedResultRevision } from './results/validate.ts'
export { resultText, resultIsError, resultDisposition, managedResultRefs, managedResultSlots } from './results/projection.ts'
export type * from './conversation/selected-results-types.ts'
export { streamJsonData, lowerJsonData, containsNativeRawJson } from './serialization/json-stream.ts'
export { encodeExecFrameRecord, decodeExecFrameRecord, type ExecFrameCursor } from './results/exec-frames.ts'
export type * from './conversation/seed-types.ts'
export type * from './events/bootstrap.ts'
export { captureBootstrapPreparationFacts, captureSelectedResultsBootstrapPreparationFacts } from './conversation/bootstrap-facts.ts'
export type { BootstrapPreparationFacts, BootstrapPreparationFactsV2 } from './conversation/bootstrap-facts.ts'
export { createLegacyRetentionSelection, createLegacyReadVisibility } from './conversation/seed-retention.ts'
export type { LegacyVisibilityAnchor } from './conversation/seed-retention.ts'
export { exportConversationSeed } from './conversation/seed-export.ts'
export { validateSemanticSeed } from './conversation/seed-codec.ts'
export { closeSourceIntervals } from './conversation/history/intervals.ts'
export { EMPTY_SEMANTIC_SEED_DIGEST, EMPTY_SEMANTIC_DEPENDENCY_DIGEST } from './conversation/seed-digest.ts'

export { semanticSeedResultRefs, iterateSelectedResultRefs, sameManagedArtifactRef } from './results/seed-refs.ts'

export * from './events/delivery.ts'
export { validWorkflowDeliveryEvent, validWorkflowRunResult, eligibleWorkflowTerminal } from './events/workflow-delivery.ts'
export { validCodeDeliveryEvent, eligibleCodeTerminal } from './events/code-delivery.ts'
export * from './results/code-output.ts'
export { SESSION_HISTORY_LIMIT, sessionHistoryRange, sessionHistoryTurns, type SessionHistoryPageOptions, type OwnedSessionHistoryPage } from './conversation/history/session-history.ts'
export type { WorkflowRunResult } from './events/workflow-delivery.ts'
export { readDeliveries, validateDeliveryFrame } from './conversation/delivery.ts'
export { isBoundDeliveryInput, isDeliveryExecutable, subscribeDeliveryControl } from './managed/delivery-control.ts'
export type { DeliveryState, DeliveryOriginLookup } from './conversation/delivery.ts'

export { validateResultsSummary } from './conversation/selected-results-codec.ts'

export { readInputLifecycle, currentInputTurn, decideHumanInputRoute } from './input-lifecycle.ts'
export type { InputRouteReason, HumanInputRouteDecision } from './input-lifecycle.ts'
export { inputAdmissionDelivery } from './events/input-contract.ts'
export type { InputLifecycleRow, InputLifecycleState, InputLifecycleAction } from './input-lifecycle.ts'
export type { ContractInput, InputContract, InputFallback, InputPendingState, InputRoute, InputTurnTarget } from './inbox.ts'
export { isNextTurnInput, canClaimInputAtStep, isLegacyHumanSteer } from './inbox.ts'

export { hasInputFormatMigration } from './events/format-migration.ts'
