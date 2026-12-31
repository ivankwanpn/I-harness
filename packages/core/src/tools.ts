import { isApprovalPolicy, readToolContext } from '@ih-neo/contracts'
import { toolOutputImages } from './images.ts'
import type {
  ApprovalPolicy,
  HistorySelector,
  InputModelBinding,
  ResultOwner,
  SessionTool,
  TextModel,
  ToolCall,
  ToolContext,
  ToolDefinition,
  ToolEffect,
  ToolOutput,
  ToolResultPages,
  ToolConcurrencyClassifier,
} from '@ih-neo/contracts'
export type {
  ApprovalPolicy,
  HistorySelection,
  HistorySelector,
  ResultOwner,
  SessionTool,
  ToolCall,
  ToolContext,
  ToolDefinition,
  ToolEffect,
  ToolOutput,
  ToolResultPages,
  ToolConcurrencyClassifier,
} from '@ih-neo/contracts'
export { isApprovalPolicy }
import type { ToolBatchPolicy, ToolPolicyOwner } from './tool-batch.ts'
import { captureConcurrencySafety, type ConcurrencyRegistration } from './tool-parallel.ts'

/** Stable outcome codes shared by restored views and the live operator controls. */
export function isUnconfirmedToolCode(code: unknown): boolean {
  return (
    code === 'TOOL_TIMEOUT_OUTCOME_UNKNOWN' ||
    code === 'TOOL_CANCELLED_OUTCOME_UNKNOWN' ||
    code === 'TOOL_EXECUTION_OUTCOME_UNKNOWN' ||
    code === 'LOCAL_COMMAND_OUTCOME_UNKNOWN' ||
    code === 'LOCAL_COMMAND_ALREADY_ACCEPTED' ||
    code === 'LOCAL_COMMAND_ID_CONFLICT' ||
    code === 'PTC_RECORD_UNCONFIRMED' ||
    code === 'PROCESS_INPUT_UNCONFIRMED' ||
    code === 'COMMAND_CLEANUP_UNCONFIRMED'
  )
}
/** These are non-success receipts, never evidence of permission or execution. */
export function allowsMissingToolApproval(code: unknown): boolean {
  return code === 'TOOL_UNAVAILABLE' || code === 'TOOL_APPROVAL_UNAVAILABLE' ||
    code === 'TOOL_CANCELLED_BEFORE_DISPATCH' || code === 'TOOL_EFFECT_UNRESOLVED' ||
    code === 'TOOL_CANCELLED'
}

export interface SessionOptions {
  /** Render a transient input or steering notice for subsequent turns only.
   * Only text is replaced: image references remain bound to the target input.
   * The active model and the original facts always retain the admitted text. */
  readonly completedContext?: {
    readonly inputText: (
      source: Extract<import('./ports.ts').TurnFact, { type: 'input/admitted' | 'steer/admitted' }>,
    ) => string | undefined
    /** Pure projection for the current and subsequent model requests. Journal facts stay verbatim. */
    readonly toolResultText?: (
      call: ToolCall,
      result: Extract<import('./ports.ts').TurnFact, { type: 'tool/result' }>,
      previous?: {
        readonly call: ToolCall
        readonly result: Extract<import('./ports.ts').TurnFact, { type: 'tool/result' }>
      },
    ) => string | undefined
    /** Exclude pairs together to preserve the original tool request/result order. */
    readonly omitToolBatch?: (calls: readonly ToolCall[], afterNotice: boolean) => boolean
  }
  /** Abort to stop taking new turns while the owner drains work it already started.
   * No queued input is discarded, and this signal does not cancel an active turn. */
  readonly queueSignal?: AbortSignal
  /** Desktop owners may reconcile a failed effect in the current flight.
   * A check can only decline an operation. It cannot skip an approval. */
  readonly effectRecovery?: {
    /** Model-only guidance carried by the new, uncertain result, never a prior message. */
    readonly notice?: string
    readonly check: (inputId: string, tool: string, args: Readonly<Record<string, unknown>>, effect: string) => string | undefined
    readonly observe: (context: ToolContext, tool: string, args: Readonly<Record<string, unknown>>, effect: string, output: ToolOutput) => boolean
  }
  /** A host may revoke previously granted execution between approval and dispatch. */
  readonly authorizeEffect?: (inputId: string, kind: 'model' | 'tool', name?: string) => boolean | Promise<boolean>
  /** An already committed result can finish the work before the reply.
   * Only its argument-free, read-only snapshot can be returned locally.
   * No further handler or approval is issued on behalf of this turn. */
  readonly closingReply?: (inputId: string, start: number) => {
    readonly request: number
    readonly read: string
    readonly content: string
    readonly notice: string
  } | undefined
  /** A fresh foreground question must not resume restored, unsent work. */
  readonly deferRestoredQueue?: boolean
  /** Prioritize a committed human direction over unissued calls. Only
   * named read-only observations may be interrupted after they start. */
  readonly yieldToSteering?: { readonly waits: readonly string[]; readonly sampling?: boolean }
  /** Retire the pending wake of a verified, already handled or report-only
   * host input, leaving its original admission on record. */
  readonly handledHostInput?: (input: import('./ports.ts').InputState) => boolean
  /** Select fresh host notices for the next normal model step. Image-bearing inputs
   * stay queued: host notices cannot become image steers. No new turn, tool grant
   * or change to an in-flight provider request is implied. */
  readonly inlineHostInputs?: (
    active: import('./ports.ts').InputState,
    notices: readonly import('./ports.ts').InputState[],
  ) => ReadonlySet<string>
  /** Previously completed dialogue only. These messages carry no queued inputs, bindings or tool permissions. */
  readonly inheritedTurns?: readonly import('@ih-neo/contracts').CompletedTurn[]
  /** Synchronous host decision after turn/start. Undefined keeps the admitted policy.
   * Fresh means this writer admitted the input, independently of permission to use live tools. */
  readonly claimApproval?: (input: {
    readonly sessionId: string
    readonly inputId: string
    readonly start: number
    readonly policy: ApprovalPolicy
    readonly fresh: boolean
  }) => ApprovalPolicy | undefined
  /** Opt in when the responder observes the fifth requestApproval signal.
   * Existing responders may still depend on revocation through context.signal. */
  readonly separateApprovalSignal?: boolean
  readonly requestApproval?: (
    call: ToolCall,
    context: ToolContext,
    effect: ToolEffect,
    info: {
      readonly policy: ApprovalPolicy
      readonly revision: number
      readonly confirmEachCall: boolean
      /** The previous question was revoked. Require a fresh human decision, even under scoped. */
      readonly reevaluated: boolean
    },
    /** Abort pending UI and preparation on policy changes without cancelling the turn. */
    approvalSignal: AbortSignal,
  ) => Promise<'allow' | 'deny'>
  readonly tools?: readonly SessionTool[]
  /** Optional per-turn policy. It observes genuine tool results; it never executes or approves a tool. */
  readonly openToolBatchPolicy?: (owner: ToolPolicyOwner) => ToolBatchPolicy | undefined
  /** Trusted, input-specific tools. Loading another input never lends it this capability. */
  readonly toolsForInput?: (sessionId: string, inputId: string, owner: ResultOwner) => readonly SessionTool[]
  /** Optional tools are selected by the host and exposed only to the next model step of this turn. */
  readonly openToolDiscovery?: (
    liveAdmission: boolean,
    approval?: ApprovalPolicy,
    restrictConfirmedTools?: () => boolean,
  ) =>
    | {
        tool: SessionTool
        /** A host can carry forward names actually used in this session. */
        readonly hasRetained?: boolean
        /** Compact hint for the metadata search tool, scoped to this step's permissions. */
        searchDescription?(): string
        /** Additional non-deferred discovery controls, such as read-only schema inspection. */
        additionalTools?: readonly SessionTool[]

        /** Inspect an already offered definition in this turn without selecting a handler. */
        bindDirectLookup?(
          lookup: (name: string) => (ToolDefinition & { readonly effect: ToolEffect }) | undefined,
        ): void
        /** Authorized deferred candidate handlers available only under explicit native search opt-in. */
        nativeCandidates?(): readonly SessionTool[]
        /** Pure authorized metadata search over that deferred candidate subset. */
        nativeSearch?(args: Readonly<Record<string, unknown>>): readonly SessionTool[]
        takeSelected(): readonly SessionTool[]
      }
    | undefined
  readonly maxToolCalls?: number
  /** Host-selected opaque model extension capability. The adapter owns its meaning and wire encoding. */
  readonly modelExtension?: {
    readonly capability: string
    /** Opaque host policy forwarded only to the selected adapter port's bind. */
    readonly options?: Readonly<Record<string, unknown>>
  }
  /** Opt-in bound on overlapping explicitly concurrency-safe read-only tool bodies in one native batch.
   * Default 1 keeps the original serial dispatch path. Values above 1 require the parallel scheduler. */
  readonly maxParallelToolCalls?: number
  /** Explicit host opt-in for `ToolContext.invokeNestedTool`. Default false: tool bodies cannot
   * invoke other registered session tools. Nested calls still traverse per-call approval policy. */
  readonly nestedToolCalls?: boolean
  /** Host-selected entry point for the tools actually offered at this step. The factory is
   * passive, including during request pricing. Only the entry point can be called directly.
   * Nested calls still resolve the original handlers and re-check current policy. */
  readonly toolEntry?: (bindings: readonly {
    readonly definition: ToolDefinition
    readonly effect: ToolEffect
    readonly concurrencySafe: boolean
  }[]) => SessionTool
  readonly maxRequestBytes?: number
  /** Planned once per claimed turn, before its first provider request. Omission preserves the full prefix. */
  readonly selectHistory?: HistorySelector
  /** Use complete local measurements to expand only default, clipped history. */
  readonly fitHistoryToModel?: boolean
  readonly openToolResultPages?: (owner: ResultOwner) => ToolResultPages
  readonly openActiveTurnWindow?: (owner: ResultOwner) => import('@ih-neo/contracts').ActiveTurnWindow
  /** Reacquire the committed model binding for a never-started input on a different live writer. */
  readonly restoreModel?: (binding: InputModelBinding, signal: AbortSignal) => Promise<TextModel>
}

export function validCode(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,95}$/.test(value)
}

export function toolArguments(json: string): Record<string, unknown> {
  const value: unknown = JSON.parse(json)
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw Error('Expected a tool argument object')
  return value as Record<string, unknown>
}

export function copyCalls(value: unknown): readonly ToolCall[] {
  if (!Array.isArray(value) || !value.length) throw Error('Expected at least one tool call')
  const seen = new Set<string>()
  const calls: ToolCall[] = []
  for (const raw of value) {
    if (
      !raw ||
      typeof raw !== 'object' ||
      Object.keys(raw).length !== 3 ||
      !['id', 'name', 'argumentsJson'].every((key) => Object.hasOwn(raw, key)) ||
      typeof raw.id !== 'string' ||
      !raw.id.trim() ||
      seen.has(raw.id) ||
      typeof raw.name !== 'string' ||
      !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(raw.name) ||
      typeof raw.argumentsJson !== 'string'
    ) {
      throw Error('Invalid or duplicate tool call')
    }
    toolArguments(raw.argumentsJson)
    seen.add(raw.id)
    calls.push(Object.freeze({ id: raw.id, name: raw.name, argumentsJson: raw.argumentsJson }))
  }
  return Object.freeze(calls)
}

function freezeSchema(value: unknown): void {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freezeSchema(child)
    Object.freeze(value)
  }
}

function copyToolOutput(result: ToolOutput): ToolOutput {
  const { content, modelContext, errorCode, inline, outcomeUnknown, images } = result ?? {}
  if (
    typeof content !== 'string' ||
    (errorCode !== undefined && !validCode(errorCode)) ||
    (inline !== undefined && inline !== true) ||
    (outcomeUnknown !== undefined && (outcomeUnknown !== true || !errorCode))
  ) {
    throw Object.assign(Error('Invalid tool result'), { code: 'INVALID_TOOL_RESULT' })
  }
  // A refusal or an unconfirmed outcome never carries pixels. Only a confirmed,
  // successful result from the executing tool may attach validated references.
  let copiedImages
  if (images !== undefined && !outcomeUnknown && errorCode === undefined) {
    try {
      copiedImages = toolOutputImages(images)
    } catch (cause) {
      throw Object.assign(Error('Invalid tool result', { cause }), { code: 'INVALID_TOOL_RESULT' })
    }
  }
  return {
    content,
    ...(readToolContext(modelContext) && { modelContext }),
    ...(errorCode !== undefined && { errorCode }),
    ...(inline && { inline }),
    ...(outcomeUnknown && { outcomeUnknown }),
    ...(copiedImages && { images: copiedImages }),
  }
}

export class SessionTools {
  effectOf(name: string): ToolEffect {
    return this.handlers.get(name)?.effect ?? 'unclassified'
  }
  readonly definitions: readonly ToolDefinition[]
  private readonly coldDefinitions: readonly ToolDefinition[]
  private readonly hasPolicyRequirements: boolean
  readonly limit: number | undefined
  private readonly handlers = new Map<
    string,
    {
      run: SessionTool['execute']
      liveOnly: boolean
      effect?: ToolEffect
      sessionLocalWrite: boolean
      confirm: boolean
      deferred: boolean
      concurrency: ConcurrencyRegistration
      requiredApprovalPolicy?: ApprovalPolicy
    }
  >()

  constructor(options: SessionOptions, base?: SessionTools) {
    this.limit = base ? base.limit : options.maxToolCalls
    if (this.limit !== undefined && (!Number.isSafeInteger(this.limit) || this.limit < 1))
      throw Error('maxToolCalls must be a positive integer')
    const definitions: ToolDefinition[] = [...(base?.definitions ?? [])]
    this.hasPolicyRequirements = base?.hasPolicyRequirements ?? false
    if (base) for (const [name, handler] of base.handlers) this.handlers.set(name, handler)
    for (const tool of options.tools ?? []) {
      const { name, description, inputSchema } = tool.definition
      const { requiredApprovalPolicy } = tool
      if (
        !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(name) ||
        this.handlers.has(name) ||
        (requiredApprovalPolicy !== undefined && !isApprovalPolicy(requiredApprovalPolicy)) ||
        typeof description !== 'string' ||
        !inputSchema ||
        inputSchema.type !== 'object' ||
        typeof tool.execute !== 'function'
      ) {
        throw Error('Invalid or duplicate tool definition')
      }
      const schema = JSON.parse(JSON.stringify(inputSchema))
      freezeSchema(schema)
      if (requiredApprovalPolicy !== undefined || tool.confirmEachCall) this.hasPolicyRequirements = true
      definitions.push(Object.freeze({ name, description, inputSchema: schema }))
      this.handlers.set(name, {
        run: tool.execute.bind(tool),
        liveOnly: tool.requiresLiveAdmission !== false,
        sessionLocalWrite: tool.sessionLocalWrite === true,
        confirm: tool.confirmEachCall === true,
        deferred: tool.deferred === true,
        concurrency: captureConcurrencySafety(tool),
        requiredApprovalPolicy,
        effect: tool.effect,
      })
    }
    this.definitions = Object.freeze(definitions)
    this.coldDefinitions = Object.freeze(definitions.filter((d) => !this.handlers.get(d.name)!.liveOnly))
  }

  offered(
    liveAdmission: boolean,
    policy: ApprovalPolicy | undefined,
    restrictConfirmed = false,
  ): readonly ToolDefinition[] {
    const available = liveAdmission ? this.definitions : this.coldDefinitions
    if (!this.hasPolicyRequirements) return available
    // Match the dispatch check on a fresh scoped turn as well as after a policy change.
    const excludeConfirmed = restrictConfirmed || policy === 'scoped'
    return Object.freeze(
      available.filter((d) => {
        const { confirm, requiredApprovalPolicy } = this.handlers.get(d.name)!
        if (excludeConfirmed && confirm) return false
        return requiredApprovalPolicy === undefined || requiredApprovalPolicy === policy
      }),
    )
  }

  entryPoint(definitions: readonly ToolDefinition[], create: NonNullable<SessionOptions['toolEntry']>) {
    const bindings = definitions.map((definition) => {
      const handler = this.handlers.get(definition.name)!
      return Object.freeze({
        definition,
        effect: handler.effect ?? 'unclassified',
        // Dynamic classifiers depend on a concrete call. Keep those calls exclusive.
        concurrencySafe: handler.effect === 'read' && !handler.confirm && !handler.deferred &&
          handler.requiredApprovalPolicy === undefined && handler.concurrency.alwaysSafe === true,
      })
    })
    const entry = create(Object.freeze(bindings))
    if (this.handlers.has(entry.definition.name))
      throw Error('The tool entry conflicts with a bound tool')
    return new SessionTools({ tools: [entry] })
  }

  /** Resolve only capabilities of this request. Execution starts synchronously when called by the owner. */
  prepare(call: ToolCall, liveAdmission: boolean) {
    const handler = this.handlers.get(call.name)
    if (!handler || (handler.liveOnly && !liveAdmission)) return
    const args = toolArguments(call.argumentsJson)
    return {
      args,
      effect: handler.effect ?? 'unclassified',
      confirmEachCall: handler.confirm,
      requiresApproval(policy: ApprovalPolicy): boolean {
        if (policy !== 'ask-changes') return policy !== 'scoped'
        const localWrite = handler.effect === 'write' && handler.liveOnly && handler.sessionLocalWrite
        return handler.confirm || (handler.effect !== 'read' && !localWrite)
      },
      deferred: handler.deferred,
      concurrencyRegistration: handler.concurrency,
      hasRequiredApprovalPolicy: handler.requiredApprovalPolicy !== undefined,
      /** Re-evaluated by the caller at launch; state-sensitive classifiers may change their answer. */
      concurrencySafe(context: ToolContext): boolean {
        return (
          handler.effect === 'read' &&
          !handler.confirm &&
          !handler.deferred &&
          handler.requiredApprovalPolicy === undefined &&
          handler.concurrency.mayOverlap(args, context) === true
        )
      },
      requiredApprovalPolicy: handler.requiredApprovalPolicy,
      async execute(context: ToolContext): Promise<ToolOutput> {
        const { signal } = context
        signal.throwIfAborted()
        // Even a malformed reply can follow an external effect. A handler that
        // knows its own preparation failed can still return a normal refusal.
        try {
          return copyToolOutput(await handler.run(args, context))
        } catch (cause) {
          // Legacy tools without an effect declaration retain their original failure contract.
          if (handler.effect === undefined || handler.effect === 'read') throw cause
          const cancelled = signal.aborted && cause === signal.reason
          return {
            errorCode: cancelled ? 'TOOL_CANCELLED_OUTCOME_UNKNOWN' : 'TOOL_EXECUTION_OUTCOME_UNKNOWN',
            outcomeUnknown: true,
            content: JSON.stringify({
              status: 'outcome-unknown',
              reason: cancelled ? 'cancelled' : 'execution',
              message:
                'This operation was dispatched. Verify its external outcome before acknowledging or retrying.',
            }),
          }
        }
      },
    }
  }
}
