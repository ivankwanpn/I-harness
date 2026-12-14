/** Public metadata in an admission. The storage adapter owns the original bytes. */
export interface InputImage {
  readonly sha256: string
  readonly mediaType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly name?: string
}

/** Tool arguments cross adapter boundaries as JSON. The retained string is immutable and auditable. */
export interface ToolCall {
  readonly id: string
  readonly name: string
  readonly argumentsJson: string
}

export interface ToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

export interface ToolContext {
  /** Whether this input may use live-only tools. Descriptive only. The core enforces admission. */
  readonly liveAdmission?: boolean
  readonly sessionId: string
  readonly inputId: string
  readonly start: number
  readonly request: number
  readonly callId: string
  readonly signal: AbortSignal
}

export interface ToolOutput {
  readonly content: string
  /** The producer cannot confirm a dispatched effect. Hold this turn for explicit operator reconciliation. */
  readonly outcomeUnknown?: true
  /** Optional supplemental context as a JSON object. The canonical operation result stays in content. */
  readonly modelContext?: string
  /** Keep this validated tool's response inline for its live caller. The journal always stores the content. */
  readonly inline?: true
  /** A recoverable tool refusal, suitable for inclusion in the tool result. */
  readonly errorCode?: string
}
export function readToolContext(value: unknown): Readonly<Record<string, unknown>> | undefined {
  if (typeof value !== 'string') return
  try {
    const data = JSON.parse(value)
    if (data && typeof data === 'object' && !Array.isArray(data)) return data
  } catch {
    /* Optional context must be a JSON object. */
  }
}
export function renderToolContent(content: string, context?: string): string {
  if (context === undefined) return content
  const modelContext = readToolContext(context)
  if (!modelContext) return content
  let body
  try {
    body = JSON.parse(content)
  } catch {
    /* A tool can return plain text. */
  }
  return JSON.stringify(
    body && typeof body === 'object' && !Array.isArray(body) && !Object.hasOwn(body, 'modelContext')
      ? { modelContext, ...body }
      : { modelContext, result: content },
  )
}

export type ApprovalPolicy = 'scoped' | 'ask-changes' | 'ask-all' | 'delegate' | 'full-access'
export type ToolEffect = 'read' | 'write' | 'execute' | 'unclassified'
export function isApprovalPolicy(value: unknown): value is ApprovalPolicy {
  return (
    value === 'scoped' ||
    value === 'ask-changes' ||
    value === 'ask-all' ||
    value === 'delegate' ||
    value === 'full-access'
  )
}

export interface SessionTool {
  /** Require this policy both when offering and when dispatching the tool. All other checks still apply. */
  readonly requiredApprovalPolicy?: ApprovalPolicy
  /** A connection or listing alone does not authorize this operation's exact arguments. */
  readonly confirmEachCall?: boolean
  /** The host may offer this tool through per-turn discovery to save schema tokens. */
  readonly deferred?: boolean
  readonly effect?: ToolEffect
  /** Set false only for a capability the host grants to previously queued inputs on a cold open. */
  readonly requiresLiveAdmission?: boolean
  readonly definition: ToolDefinition
  execute(args: Readonly<Record<string, unknown>>, context: ToolContext): Promise<ToolOutput>
}

export type ActiveTurnMode = 'outputs' | 'exchanges' | 'detached'
export interface ActiveTurnOriginalResult {
  readonly request: number
  readonly callId: string
  readonly content: string
  readonly errorCode?: string
}
export interface ActiveTurnEntry {
  readonly revision: number
  readonly message: Message
  readonly originalResult?: ActiveTurnOriginalResult
}
export interface ActiveTurnInput {
  readonly step: number
  readonly sampledThrough?: number
  readonly entries: readonly ActiveTurnEntry[]
}
export interface ActiveTurnCandidate {
  readonly messages: readonly Message[]
  readonly step: number
  readonly mode: ActiveTurnMode
  readonly throughRevision: number
  readonly coveredBatches: number
  readonly coveredCalls: number
  readonly coveredErrors: number
  readonly originalBytes: number
  readonly projectedBytes: number
  readonly savedBytes: number
}
export interface PreparedActiveTurn {
  readonly step: number
  readonly batchCount: number
  readonly maxCoveredBatches: number
  project(count: number, mode: ActiveTurnMode): ActiveTurnCandidate | undefined
}
export interface ActiveTurnWindow {
  readonly reader: SessionTool
  prepare(input: ActiveTurnInput): PreparedActiveTurn | undefined
}
export interface ActiveContextReading extends Omit<ActiveTurnCandidate, 'messages'> {
  readonly reason: 'request-bytes' | 'estimated-input' | 'provider-rejected'
  readonly epoch: number
  readonly contextRetry?: 1
  readonly beforeBodyBytes?: number
  readonly beforeEstimatedInputTokens?: number
}
export interface ToolResultPages {
  readonly reader: SessionTool
  /** Return the stable model-facing excerpt of a committed result, or leave its content inline. */
  present(revision: number, tool: string, result: ToolOutput): string | undefined
}
export type ResultOwner = Pick<ToolContext, 'sessionId' | 'inputId' | 'start' | 'signal'> & {
  readonly isActive: () => boolean
}

export type HistorySelection = {
  readonly messages: readonly Message[]
  readonly tools: readonly SessionTool[]
  readonly window: HistoryWindow
}
export type HistorySelector = (
  turns: readonly CompletedTurn[],
  current: {
    readonly sessionId: string
    readonly inputId: string
    readonly start: number
    readonly text: string
    readonly signal: AbortSignal
    readonly maxHistoryBytes?: number
    /** Permit this measured candidate to exceed the default window. Explicit caps still apply. */
    readonly expandHistory?: boolean
    readonly fitReason?: 'request-bytes' | 'estimated-input'
  },
) => HistorySelection | undefined | Promise<HistorySelection | undefined>

/** Public selection committed with an input. Only the host resolves credentials and transport. */
export interface InputModelBinding {
  readonly version: 1 | 2
  readonly profile: string | null
  readonly model: string
  readonly fingerprint: string | null
  readonly maxOutputTokens?: number
  readonly reasoningEffort?: string
}

export type Message =
  | {
      readonly role: 'user'
      readonly content: string
      /** Projection-only context supplied by the selected workspace. The user's own message remains separate. */
      readonly source?: 'workspace' | 'turn-checkpoint'
      readonly images?: readonly InputImage[]
      readonly imageInputId?: string
      readonly imageDelivery?: 'reference'
    }
  | { readonly role: 'assistant'; readonly content: string; readonly toolCalls?: readonly ToolCall[] }
  | {
      readonly role: 'tool'
      readonly content: string
      readonly callId: string
      readonly isError?: true
      readonly errorCode?: string
    }

/** Immutable prior dialogue; each message points back to its original commit in this session. */
export interface CompletedTurn {
  /** Present for immutable history inherited from this source session. Revisions retain their original meaning. */
  readonly sourceSessionId?: string
  readonly inputId: string
  readonly admitted: number
  readonly start: number
  readonly end: number
  readonly messages: readonly Message[]
  readonly revisions: readonly number[]
}

/** Geometry of the chosen local history, excluding any separately selected summary message.
 * Byte contributions use the selector's documented JSON and attachment accounting; they are not provider tokens. */
export interface HistoryRetention {
  readonly version: 1
  readonly strategy: 'prefix-and-recent' | 'compact'
  readonly leadingTurns: number
  readonly recentTurns: number
  readonly leadingBytes: number
  readonly recentBytes: number
  readonly headroomBytes: number
}
export interface HistoryWindow {
  /** Full chronological history fit a measured expansion. No recall instruction or tools were added. */
  readonly fullyRetained?: true
  /** The original chronological selection is intact; counted tool payloads are represented by a scoped reference. */
  readonly outputExcerpts?: {
    readonly count: number
    readonly turns: number
    readonly savedBytes: number
    readonly previousTurn: boolean
  }
  /** No history-recall tool or extra system instruction is needed for this reference-only projection. */
  readonly outputReferencesOnly?: true
  readonly retention?: HistoryRetention
  /** The selected summary remains saved but was not included on this request. */
  readonly deferredSummary?: {
    readonly key: string
    readonly reason: 'latest-handoff' | 'over-budget' | 'no-saving'
    readonly selectionVersion?: number
  }
  /** A completed exchange reduced or omitted by the selected local history budget. */
  readonly displaced?: { readonly sourceSessionId: string; readonly inputId: string; readonly end: number }
  readonly summary?: {
    readonly key: string
    readonly turns: number
    readonly through: { readonly sourceSessionId: string; readonly inputId: string; readonly end: number }
    /** Encoded summary message, excluding the outer array's brackets and any joining comma. */
    readonly messageBytes?: number
    readonly suffixBudgetBytes?: number
    /** Verified record and version of the selection used for this input; neither is a cache hit. */
    readonly recordSha256?: string
    readonly selectionVersion?: number
  }
  /** Last turn folded into the stable selected prefix. Later completed turns append in order. */
  readonly checkpoint?: number
  readonly completedTurns: number
  readonly includedTurns: number
  readonly dialogueOnlyTurns: number
  readonly fullBytes: number
  readonly selectedBytes: number
  readonly budgetBytes: number
  readonly firstTurnEnd: number
  readonly throughRevision: number
  readonly configuredBytes?: number
  readonly budgetSource?: 'default' | 'explicit'
  readonly previousTurn?: {
    readonly admitted: number
    readonly lastUser: number
    readonly end: number
    readonly retained: 'full' | 'dialogue' | 'archived'
  }
  readonly reason?: 'history-budget' | 'request-bytes' | 'estimated-input'
}

/** Only numeric contributions from the provider adapter's prepared input can cross this port. */
export const modelInputParts = Object.freeze(['system','toolSchemas','visibleText','toolArguments','toolResults','replayedReasoning','opaqueContinuation','images','otherInput','framing'] as const)
export type ModelInputPart = typeof modelInputParts[number]
export interface ModelSize {
  readonly components?: Readonly<Partial<Record<ModelInputPart, number>>>
  readonly imageInputs?: { readonly sent: number; readonly references: number; readonly unavailable: number }
  /** The actual serialized HTTP JSON body prepared for this step, when the adapter can measure it. */
  readonly bodyBytes?: number
  readonly coverage: 'complete' | 'neutral-only' | 'incomplete' | 'unknown'
  readonly estimatedInputTokens?: number
  readonly inputCeilingTokens?: number
  readonly ceilingBasis?: 'input-limit' | 'context-upper-bound' | 'shared-minus-output'
  readonly effectiveOutputCap?: number
}
/** Raw provider counters for one physical generation attempt. Absence and measured zero are distinct. */
export interface ModelTokenUsage {
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheCreationTokens?: number
  readonly inputTokenSemantics?: 'includes-cache' | 'excludes-cache'
  readonly measurementValidity?: 'invalid'
}
export interface ModelUsageUpdate {
  readonly attempt: number
  readonly usage?: ModelTokenUsage
}
export interface PreparedTextStep {
  readonly measurement: ModelSize
  /** Issues this same prepared request once. Creating the handle must not issue a provider request. */
  generate(onText: (text: string) => void): Promise<ModelReply>
}

/** Portable conversation data. Execution signals and provider continuation handles belong to the live request. */
export const modelFormat = Object.freeze({ format: 'ih-neo/model', version: 1 } as const)
export interface ModelBody {
  readonly instructions?: string
  readonly purpose?: 'aside' | 'review' | 'summary'
  readonly messages: readonly Message[]
  readonly tools?: readonly ToolDefinition[]
  readonly toolBudgetExhausted?: true
}
export type ModelInput = ModelBody & typeof modelFormat
/** Project a trusted Neo request to its protocol-neutral payload. Unmarked local v0 requests read as v1. */
export function modelInput(
  request: ModelBody & { readonly format?: string; readonly version?: number },
): ModelInput {
  if (
    (request.format !== undefined || request.version !== undefined) &&
    (request.format !== modelFormat.format || request.version !== modelFormat.version)
  )
    throw Object.assign(Error('Unsupported Neo model input format.'), { code: 'MODEL_FORMAT_UNSUPPORTED' })
  if (!Array.isArray(request.messages) || (request.tools !== undefined && !Array.isArray(request.tools)))
    throw Object.assign(Error('Invalid Neo model input.'), { code: 'INVALID_MODEL_INPUT' })
  return Object.freeze({
    ...modelFormat,
    messages: request.messages,
    ...(request.instructions !== undefined && { instructions: request.instructions }),
    ...(request.tools !== undefined && { tools: request.tools }),
    ...(request.purpose && { purpose: request.purpose }),
    ...(request.toolBudgetExhausted && { toolBudgetExhausted: true as const }),
  })
}
export interface ModelRequest extends ModelBody, Partial<typeof modelFormat> {
  /** Local request coordinates. Never place these in provider messages. */
  readonly activeContextEpoch?: number
  readonly contextRetry?: 1
  readonly activeContext?: ActiveContextReading
  /** Local host policy for implicit context reads. Never part of the portable model input. */
  readonly approval?: ApprovalPolicy
  /** Exclusive end of prior context in messages. Never include this index in a provider body. */
  readonly historyMessageCount?: number
  /** Start of the actual completed history after any prepended workspace context. Defaults to zero. */
  readonly historyMessageOffset?: number
  readonly historyWindow?: HistoryWindow
  readonly sessionId: string
  readonly inputId: string
  readonly start: number
  readonly step?: number
  readonly onUsage?: (update: ModelUsageUpdate) => void
  /** Confirm the failed physical attempt (one-based). Return false to decline a further attempt. */
  readonly onRetryWait?: (attempt: number) => void | false | Promise<void | false>
  /** Revalidate live authority after backoff, just before issuing the next one-based attempt. */
  readonly beforeRetry?: (nextAttempt: number) => void | false | Promise<void | false>
  readonly signal: AbortSignal
  /** Live, payload-free progress for this invocation. It cannot authorize a follow-up. */
  readonly onActivity?: (phase: ModelActivityPhase) => void
  /** Display-only text explicitly emitted by the provider. Never included in prompt history. */
  readonly onReasoningText?: (text: string) => void
  /** Adapter-owned, live-only state from the preceding model step of this turn. */
  readonly continuation?: object
}

export const modelActivityPhases = Object.freeze([
  'requesting',
  'receiving',
  'reasoning',
  'tool-arguments',
  'quiet',
  'retry-wait',
  'retrying',
] as const)
export type ModelActivityPhase = (typeof modelActivityPhases)[number]
export type AsidePhase = ModelActivityPhase | 'answering'

export type ModelReply =
  | { readonly type: 'end' }
  | { readonly type: 'tools'; readonly calls: readonly ToolCall[]; readonly continuation?: object }

export interface TextModel {
  /** Declared by a host-qualified adapter, never inferred from the model name. */
  readonly activeContextReset?: 'stateless' | 'request-scope'
  /** Attests a provider rejection known to precede any generated output; a string code alone is not proof. */
  readonly isContextRejection?: (error: unknown) => boolean
  prepare?(request: ModelRequest): Promise<PreparedTextStep>
  /** Resolve only after the entire provider step has a verified terminal and has released its resources. */
  generate(request: ModelRequest, onText: (text: string) => void): Promise<ModelReply>
}
