import { asideThreadId, asideContext } from './aside-thread.ts'
import { TextHistory, copyFact, sameFact, toolMessage } from './history.ts'
import {
  copyTurnOrigin,
  modelFormat,
  readToolContext,
  sameTurnOrigin,
  type ActiveContextReading,
  type ActiveTurnCandidate,
  type ActiveTurnWindow,
  type ModelRequest,
  type ModelSize,
  type ModelExtensionLookup,
  type ModelExtensionPort,
  type TurnOrigin,
} from '@ih-neo/contracts'
import { fitActiveStep } from './active-step.ts'
import { activeHistoryBudget, narrowerHistory } from './expanded-history.ts'
import { inputImages, sameImages, type InputImage } from './images.ts'
import { inputReferences, sameReferences, type InputReference } from './references.ts'
import {
  prepareStep,
  RequestBudgetError,
  overEstimate,
  type Candidate,
  type StepHistory,
} from './prepare-step.ts'
import { BatchObserver, composeResultContext, type StagedPolicy } from './tool-batch.ts'
import { mayOverlapTool, OrderedSettlements } from './tool-parallel.ts'
import { modelActivityPhases, turnStopSources, TurnError, type TurnStopSource, type ModelActivityPhase } from './ports.ts'
import {
  copyCalls,
  isApprovalPolicy,
  isUnconfirmedToolCode,
  SessionTools,
  toolArguments,
  validCode,
  type ApprovalPolicy,
  type SessionOptions,
  type ToolCall,
  type ToolContext,
  type ToolOutput,
  type ToolResultPages,
} from './tools.ts'
import type {
  ApprovalState,
  Committed,
  HistoryWindow,
  Message,
  InputState,
  InputModelBinding,
  SteeringState,
  AsideState,
  AsidePhase,
  SessionNotice,
  SessionSnapshot,
  TextModel,
  TurnFact,
  TurnJournal,
} from './ports.ts'

type Listener = (notice: SessionNotice) => void | Promise<void>
type Waiter = { resolve: (state: InputState) => void; reject: (cause: unknown) => void }
type AsideRun = { controller: AbortController; done: Promise<void>; phase: AsidePhase; preview: string }
// Provider continuations are opaque JSON data. Commit logs canonicalize object
// member order on write, so normalize at receipt as well: producer-side prefix
// fingerprints computed from the live continuation must match the durable one.
function canonicalContinuation(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalContinuation)
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalContinuation((value as Record<string, unknown>)[key])
    }
    return sorted
  }
  return value
}
type ActiveView = {
  messages: readonly import('@ih-neo/contracts').Message[]
  entries: number
  wireEpoch?: number
  reading: ActiveContextReading
}
type ChosenStep = Candidate & { preparations: number; activeView?: ActiveView }
type Ask = NonNullable<SessionOptions['requestApproval']>
type Dispatch =
  | { result: ToolOutput | Promise<ToolOutput> }
  | { ask: Ask; signal: AbortSignal; revoked: AbortSignal; info: Parameters<Ask>[3] }
type ApprovalReply = { revision: number } & (
  | { decision: 'allow' | 'deny'; context: ToolContext; grant(): void }
  | { cause: unknown }
)
type NestedAction =
  | { result: ToolOutput | Promise<ToolOutput> }
  | {
      ask: Ask
      info: Parameters<Ask>[3]
      signal: AbortSignal
      token: AbortController
    }
type ParallelToolSettlement =
  | { kind: 'result'; result: ToolOutput }
  | { kind: 'cancelled' }
  | { kind: 'skipped' }
  | { kind: 'failure'; failure: TurnError }
type Flight = {
  providerStarted: boolean
  issuedApprovalRevision?: number
  firstRetryEpoch?: number
  sampledThrough?: number
  activeWindow?: ActiveTurnWindow
  activeView?: ActiveView
  id: string
  model?: TextModel
  start: number
  controller: AbortController
  done: Promise<void>
  liveAdmission: boolean
  stopping?: boolean
  stopSource?: TurnStopSource
  interruptSample?: (steerId: string) => void
  redirectingTo?: string
  toolsBound?: boolean
  pendingApproval?: AbortController
  pendingNestedApprovals?: Set<AbortController>
  authorizing: number
  /** Withdrawing the redirect cannot restore a revoked approval or its batch. */
  redirectedBatch?: number
  waiting?: Set<AbortController>
  interruptedBatch?: number
  reconciled?: WeakSet<ToolOutput>
  implicitDispatch?: boolean
  restrictConfirmedTools?: boolean
  tools: SessionTools
  /** Bound to the exact request chosen for dispatch; never rebuilt from model arguments. */
  entry?: { direct: SessionTools; names: ReadonlySet<string> }
  discovery?: ReturnType<NonNullable<SessionOptions['openToolDiscovery']>>
  historyPlanned: boolean
  prior?: readonly Message[]
  window?: HistoryWindow
  toolCount: number
  batchObserver?: BatchObserver
  policyStop?: string
  effectRevision: number
  continuation?: object
  extension?: {
    port: ModelExtensionPort
    lookup: ModelExtensionLookup
    candidates: readonly string[]
  }
  capabilityCandidates?: readonly string[]
  pages?: ToolResultPages
  toolViews?: Map<number, Message>
  pagedResults?: number
  parallelBatch?: { running(): boolean; pause(): Promise<void>; resume(): void }
  newResults?: {
    revision: number
    tool: string
    fact: Extract<TurnFact, { type: 'tool/result' }>
    liveContext?: string
  }[]
}

function abortTurn(flight: Flight, source?: TurnStopSource) {
  if (flight.controller.signal.aborted) return
  flight.stopSource ??= source
  flight.controller.abort(flight.stopSource
    ? Object.assign(new DOMException('Turn stopped', 'AbortError'), { stopSource: flight.stopSource })
    : undefined)
}

export interface TextSession {
  readonly unconfirmedTurn: string | undefined
  readonly queueDormant: boolean
  readonly dormantThrough?: number
  resumeQueuedInput(inputId: string, admitted: number): Promise<InputState>
  /** Withdraw this exact admission only while it is queued. Never stop a claimed turn. */
  cancelQueuedInput(inputId: string, admitted: number): Promise<InputState>
  input(inputId: string): InputState | undefined
  approvalState(): ApprovalState | undefined
  setApproval(
    inputId: string,
    start: number,
    expectedRevision: number,
    policy: ApprovalPolicy,
  ): Promise<ApprovalState>
  steer(steerId: string, text: string, options?: SteerOptions): Promise<SteeringState>
  cancelSteer(steerId: string): Promise<SteeringState>
  steerState(steerId: string): SteeringState | undefined
  aside(asideId: string, text: string, modelOverride?: TextModel): Promise<AsideState>
  cancelAside(asideId: string): Promise<AsideState>
  asideState(asideId: string): AsideState | undefined
  asideProgress(): readonly { asideId: string; phase: AsidePhase; preview: string }[]
  readonly hasActiveAsides: boolean
  controlReceipt(kind: 'steer' | 'aside', id: string): Promise<SteeringState | AsideState | undefined>
  snapshot(): SessionSnapshot
  eventsAfter(revision: number): readonly Committed[]
  subscribe(listener: Listener): () => void
  submit(inputId: string, text: string, options?: AdmissionOptions): Promise<InputState>
  settled(inputId: string): Promise<InputState>
  cancel(inputId: string, source?: TurnStopSource): Promise<InputState>
  /** Explicitly close an orphaned claim locally, preserving its unknown provider outcome. */
  acknowledgeInterruption(
    inputId: string,
    start: number,
    options?: { deferQueue?: boolean },
  ): Promise<InputState>
  /** Drains this worker. The host retains ownership of its journal handle. */
  close(): Promise<void>
}

export interface AdmissionOptions {
  readonly approval?: ApprovalPolicy
  readonly images?: readonly InputImage[]
  readonly references?: readonly InputReference[]
  readonly selected?: { readonly binding: InputModelBinding; readonly model: TextModel }
  readonly allowLiveTools?: boolean
  /** Host-only attribution. Never taken from the message, model or tool arguments. */
  readonly origin?: TurnOrigin
}

export interface SteerOptions {
  /** Nonempty, ordered image references. Requires a human origin; text may then be empty. */
  readonly images?: readonly InputImage[]
  /** Host-only attribution. Never taken from the steering text. */
  readonly origin?: TurnOrigin
}

function terminal(state: InputState): boolean {
  return state.status !== 'queued' && state.status !== 'started'
}

function failureCode(cause: unknown, fallback: string): string {
  return cause && typeof cause === 'object' && 'code' in cause && validCode(cause.code)
    ? cause.code
    : fallback
}

function approvalFailure(cause: unknown): ToolOutput {
  // Only a closed question is an expected non-decision. Keep infrastructure
  // errors (including failure to write the approval audit) visible to the owner.
  if (failureCode(cause, '') !== 'APPROVAL_CLOSED') throw cause
  return { errorCode: 'TOOL_APPROVAL_UNAVAILABLE', content: 'The approval request closed before dispatch.' }
}

function approvalDenied(): ToolOutput {
  return { errorCode: 'TOOL_APPROVAL_DENIED', content: 'This tool call was not approved.' }
}

function waitForApproval(
  signal: AbortSignal,
  ask: () => Promise<'allow' | 'deny'>,
): Promise<'allow' | 'deny'> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const stop = () => reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    void Promise.resolve()
      .then(() => {
        signal.throwIfAborted()
        return ask()
      })
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', stop))
  })
}

class Session implements TextSession {
  private readonly journal: TurnJournal
  private readonly model: TextModel | undefined
  private readonly tools: SessionTools
  private readonly toolsForInput: SessionOptions['toolsForInput']
  private readonly openToolDiscovery: SessionOptions['openToolDiscovery']
  private readonly modelExtension: SessionOptions['modelExtension']
  private readonly claimApproval: SessionOptions['claimApproval']
  private readonly effectRecovery: SessionOptions['effectRecovery']
  private readonly authorizeEffect: SessionOptions['authorizeEffect']
  private readonly closingReply: SessionOptions['closingReply']
  private readonly handledHostInput: SessionOptions['handledHostInput']
  private readonly inlineHostInputs: SessionOptions['inlineHostInputs']
  private readonly requestApproval: SessionOptions['requestApproval']
  private readonly separateApprovalSignal: boolean
  private readonly openToolBatchPolicy: SessionOptions['openToolBatchPolicy']
  private readonly selectHistory: SessionOptions['selectHistory']
  private readonly fitHistoryToModel: boolean
  private readonly openActiveTurnWindow: SessionOptions['openActiveTurnWindow']
  private readonly openToolResultPages: SessionOptions['openToolResultPages']
  private readonly restoreModel: SessionOptions['restoreModel']
  private readonly maxParallelToolCalls: number
  private readonly nestedToolCalls: boolean
  private readonly toolEntry: SessionOptions['toolEntry']
  private readonly maxRequestBytes?: number
  private readonly history: TextHistory
  private readonly listeners = new Set<Listener>()
  private readonly waiters = new Map<string, Set<Waiter>>()
  private readonly asideRuns = new Map<string, AsideRun>()
  private readonly notifications = new Set<Committed>()
  private unsubscribe?: () => void
  private tail: Promise<void> = Promise.resolve()
  private closing?: Promise<void>
  private closed = false
  private fault?: TurnError
  private wakePending = false
  private queueDeferred = false
  private readonly deferRestoredQueue: boolean
  private deferredThrough?: number
  private readonly steeringWaits?: ReadonlySet<string>
  private readonly yieldSampling: boolean
  private readonly queueSignal?: AbortSignal
  private readonly freshAdmissions = new Map<string, { model?: TextModel; allowLiveTools: boolean }>()
  private claiming?: string
  private flight?: Flight

  constructor(journal: TurnJournal, model: TextModel | undefined, options: SessionOptions) {
    this.queueSignal = options.queueSignal
    this.deferRestoredQueue = options.deferRestoredQueue === true
    this.yieldSampling = options.yieldToSteering?.sampling === true
    if (options.yieldToSteering) this.steeringWaits = new Set(options.yieldToSteering.waits)
    this.history = new TextHistory(
      options.selectHistory !== undefined,
      options.openToolResultPages !== undefined || options.openActiveTurnWindow !== undefined ||
        !!options.effectRecovery?.notice || (!!journal.supportsToolFacts && !journal.supportsResultContext),
      options.inheritedTurns,
      options.completedContext,
    )
    this.tools = new SessionTools(options)
    this.toolsForInput = options.toolsForInput
    this.openToolDiscovery = options.openToolDiscovery
    this.modelExtension = options.modelExtension
    this.claimApproval = options.claimApproval
    this.effectRecovery = options.effectRecovery
    this.authorizeEffect = options.authorizeEffect
    this.closingReply = options.closingReply
    this.handledHostInput = options.handledHostInput
    this.inlineHostInputs = options.inlineHostInputs
    if (this.handledHostInput !== undefined && typeof this.handledHostInput !== 'function')
      throw Error('handledHostInput must be a synchronous host predicate')
    if (this.claimApproval !== undefined && typeof this.claimApproval !== 'function')
      throw new TurnError('session', 'INVALID_CLAIM_APPROVAL', journal.sessionId)
    this.requestApproval = options.requestApproval
    this.separateApprovalSignal = options.separateApprovalSignal === true
    this.openToolBatchPolicy = options.openToolBatchPolicy
    this.selectHistory = options.selectHistory
    this.fitHistoryToModel = options.fitHistoryToModel === true
    this.openActiveTurnWindow = options.openActiveTurnWindow
    this.openToolResultPages = options.openToolResultPages
    this.restoreModel = options.restoreModel
    const parallel = options.maxParallelToolCalls ?? 1
    if (!Number.isSafeInteger(parallel) || parallel < 1)
      throw new TurnError('session', 'INVALID_TOOL_PARALLELISM', journal.sessionId)
    this.maxParallelToolCalls = parallel
    this.nestedToolCalls = options.nestedToolCalls === true
    this.toolEntry = options.toolEntry
    if (this.toolEntry !== undefined && (!this.nestedToolCalls || typeof this.toolEntry !== 'function'))
      throw Error('A tool entry requires host-authorized nested tool calls')
    this.maxRequestBytes = options.maxRequestBytes
    if (
      this.maxRequestBytes !== undefined &&
      (!Number.isSafeInteger(this.maxRequestBytes) || this.maxRequestBytes < 1)
    )
      throw new TurnError('session', 'INVALID_REQUEST_BUDGET', journal.sessionId)
    if (
      (this.tools.definitions.length || this.openToolDiscovery || this.toolsForInput) &&
      !journal.supportsToolFacts
    )
      throw new TurnError('session', 'JOURNAL_TOOL_SUPPORT_REQUIRED', journal.sessionId)
    this.journal = journal
    this.model = model
  }

  async connect(): Promise<TextSession> {
    let buffered: Committed[] | undefined = []
    try {
      this.unsubscribe = this.journal.subscribe((record) => {
        if (this.closed || this.fault) return
        let captured: Committed
        try {
          captured = { revision: record.revision, fact: copyFact(record.fact) }
        } catch (cause) {
          this.fence('INVALID_RECEIPT', cause)
          return
        }
        if (buffered) buffered.push(captured)
        else {
          this.notifications.add(captured)
          void this.serial(() => this.receiveNotification(captured))
        }
      })
      const prefix = await this.journal.read()
      this.assertAvailable()
      for (const record of prefix) this.history.apply(record)
      for (const record of buffered) this.history.apply(record)
      buffered = undefined
    } catch (cause) {
      this.closed = true
      try {
        this.unsubscribe?.()
      } catch (cleanup) {
        throw new TurnError(
          'journal',
          'OPEN_FAILED',
          this.journal.sessionId,
          undefined,
          new AggregateError([cause, cleanup], 'Reading and detaching the journal failed'),
        )
      }
      throw new TurnError('journal', 'OPEN_FAILED', this.journal.sessionId, undefined, cause)
    }
    if (this.deferRestoredQueue && this.history.next()) {
      this.queueDeferred = true
      this.deferredThrough = this.history.revision
    }
    // Only never-started, committed inputs are eligible for this one startup wake.
    this.wake()
    return this
  }

  get dormantThrough(): number | undefined {
    return this.queueDeferred ? this.deferredThrough : undefined
  }

  get queueDormant(): boolean {
    return this.queuePaused && !this.history.active && this.history.next() !== undefined
  }

  private get queuePaused(): boolean {
    return this.queueDeferred || this.queueSignal?.aborted === true
  }

  get unconfirmedTurn(): string | undefined {
    const id = this.history.active
    return id !== this.flight?.id && id !== this.claiming ? id : undefined
  }

  input(inputId: string) {
    return this.history.input(inputId)
  }

  approvalState(): ApprovalState | undefined {
    const target = this.flight
    if (
      this.closed ||
      this.fault ||
      !target ||
      target.stopping ||
      target.controller.signal.aborted ||
      this.history.active !== target.id
    )
      return
    return this.history.approval
  }

  setApproval(inputId: string, start: number, expectedRevision: number, policy: ApprovalPolicy) {
    const target = this.flight
    return (async () => {
      for (;;) {
        const gate = await this.serial(async () => {
          this.assertAvailable()
          if (!isApprovalPolicy(policy)) throw this.problem('INVALID_APPROVAL_POLICY', inputId)
          if (!this.journal.supportsToolFacts) throw this.problem('JOURNAL_TOOL_SUPPORT_REQUIRED', inputId)
          const state = this.approvalState()
          if (!target || target !== this.flight || !state || state.inputId !== inputId || state.start !== start)
            throw this.problem('APPROVAL_TARGET_CLOSED', inputId)
          if (state.revision !== expectedRevision) throw this.problem('APPROVAL_REVISION_CONFLICT', inputId)
          if (state.policy === policy) return { done: state }
          if (target.parallelBatch?.running()) {
            // An approval switch must not race over already-dispatched implicit read bodies:
            // let their actual ordered receipts commit under the old policy first.
            return { drain: target.parallelBatch.pause() }
          }

          const next = this.history.nextTool()
          const phase = target.implicitDispatch ? 'dispatched' : target.pendingApproval ? 'pending' : undefined
          await this.commit({
            type: 'turn/approval-policy',
            inputId,
            start,
            previousRevision: expectedRevision,
            policy,
            ...(phase &&
              next &&
              !next.reevaluated && {
                call: { request: next.request, callId: next.call.id, phase },
              }),
          })
          if (state.policy === 'scoped' || policy === 'scoped') target.restrictConfirmedTools = true
          target.implicitDispatch = false
          target.pendingApproval?.abort()
          target.pendingApproval = undefined
          for (const pending of target.pendingNestedApprovals ?? []) pending.abort()
          target.parallelBatch?.resume()
          return { done: this.history.approval! }
        })
        if ('drain' in gate && gate.drain) {
          await gate.drain
          continue
        }
        return (gate as { done: ApprovalState }).done
      }
    })()
  }

  snapshot(): SessionSnapshot {
    return this.history.snapshot()
  }

  eventsAfter(revision: number): readonly Committed[] {
    return this.history.eventsAfter(revision)
  }

  subscribe(listener: Listener): () => void {
    this.assertAvailable()
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private notify(notice: SessionNotice): void {
    Object.freeze(notice)
    const detach = (listener: Listener, cause: unknown) => {
      if (this.listeners.delete(listener))
        this.notify({
          type: 'fault',
          error: new TurnError('observer', 'LISTENER_FAILED', this.journal.sessionId, undefined, cause),
        })
    }
    for (const listener of [...this.listeners]) {
      if (!this.listeners.has(listener)) continue
      try {
        const pending = listener(notice)
        if (pending && typeof pending.then === 'function')
          void Promise.resolve(pending).catch((cause) => detach(listener, cause))
      } catch (cause) {
        detach(listener, cause)
      }
    }
  }

  private serial<T>(work: () => T | Promise<T>): Promise<T> {
    const result = this.tail.then(work)
    this.tail = result.then(
      () => {},
      () => {},
    )
    return result
  }

  private problem(code: string, id?: string): TurnError {
    return new TurnError('session', code, this.journal.sessionId, id)
  }

  private assertAvailable(): void {
    if (this.fault) throw this.fault
    if (this.closed) throw this.problem('SESSION_CLOSED')
  }

  private rejectWaiters(cause: TurnError): void {
    for (const waiting of this.waiters.values()) for (const waiter of waiting) waiter.reject(cause)
    this.waiters.clear()
  }

  private fence(code: string, cause: unknown, inputId?: string): TurnError {
    if (!this.fault) {
      this.fault = new TurnError('journal', code, this.journal.sessionId, inputId, cause)
      this.flight?.controller.abort(this.fault)
      for (const side of this.asideRuns.values()) side.controller.abort(this.fault)
      this.rejectWaiters(this.fault)
      this.notify({ type: 'fault', error: this.fault })
    }
    return this.fault
  }

  private receiveNotification(record: Committed): void {
    if (!this.notifications.delete(record) || this.closed || this.fault) return
    try {
      // Our own writes have already applied their receipts before this echo runs.
      if (
        this.flight &&
        record.revision > this.history.revision &&
        (record.fact.type === 'turn/approval-policy' || record.fact.type === 'tool/approval')
      )
        throw Error('Unexpected approval receipt')
      this.receive(record)
    } catch (cause) {
      this.fence('INVALID_RECEIPT', cause, this.flight?.id)
    }
  }

  private receive(record: Committed): void {
    const added = this.history.apply(record)
    if (!added) return
    if (added.fact.type.startsWith('aside/')) {
      this.notify({ type: 'committed', record: added })
      return
    }
    const input = this.history.input(added.fact.inputId)!
    if (terminal(input)) {
      this.freshAdmissions.delete(input.inputId)
      for (const waiter of this.waiters.get(input.inputId) ?? []) waiter.resolve(input)
      this.waiters.delete(input.inputId)
    }
    if (this.unconfirmedTurn) this.rejectWaiters(this.problem('TURN_OUTCOME_UNKNOWN', this.unconfirmedTurn))
    this.notify({ type: 'committed', record: added })
    if (added.fact.type !== 'turn/start') this.wake()
  }

  private async commit(fact: TurnFact, draining?: Flight): Promise<Committed> {
    // A tool already issued by this flight may settle during close. Its actual result still belongs in history.
    if (!draining || this.flight !== draining || this.fault || fact.type !== 'tool/result')
      this.assertAvailable()
    return this.appendFact(fact)
  }

  private async appendFact(fact: TurnFact): Promise<Committed> {
    const expected = this.history.revision,
      owned = copyFact(fact)
    let receipt: Committed
    try {
      receipt = await this.journal.append(expected, owned)
    } catch (cause) {
      throw this.fence('APPEND_FAILED', cause, owned.inputId)
    }
    try {
      if (receipt.revision !== expected + 1 || !sameFact(owned, copyFact(receipt.fact)))
        throw new Error('Append receipt does not match its request')
      this.receive(receipt)
    } catch (cause) {
      throw this.fence('INVALID_RECEIPT', cause, owned.inputId)
    }
    return Object.freeze({ revision: expected + 1, fact: owned })
  }

  submit(
    inputId: string,
    text: string,
    { selected, allowLiveTools = true, images, references, approval, origin: suppliedOrigin }: AdmissionOptions = {},
  ): Promise<InputState> {
    let origin: TurnOrigin | undefined
    try {
      if (images !== undefined) images = inputImages(images)
      if (references !== undefined) references = inputReferences(references)
    } catch (cause) {
      return Promise.reject(cause)
    }
    if (suppliedOrigin !== undefined) {
      try {
        origin = copyTurnOrigin(suppliedOrigin)
      } catch {
        return Promise.reject(this.problem('INVALID_TURN_ORIGIN', inputId))
      }
    }
    const admission = this.serial(async () => {
      this.assertAvailable()
      if (
        typeof inputId !== 'string' ||
        !inputId.trim() ||
        typeof text !== 'string' ||
        (!text.trim() && !images?.length && !references?.length)
      )
        throw this.problem('INVALID_INPUT')
      const existing = this.history.input(inputId)
      if (approval !== undefined && !isApprovalPolicy(approval))
        throw this.problem('INVALID_APPROVAL_POLICY', inputId)
      if (existing) {
        if (
          existing.text !== text ||
          !sameImages(existing.images, images) ||
          !sameReferences(existing.references, references) ||
          !sameTurnOrigin(existing.origin, origin) ||
          (approval !== undefined && approval !== (existing.approval ?? 'scoped')) ||
          (existing.binding &&
            selected &&
            (existing.binding.profile !== selected.binding.profile ||
              existing.binding.model !== selected.binding.model ||
              existing.binding.reasoningEffort !== selected.binding.reasoningEffort))
        )
          throw this.problem('INPUT_ID_CONFLICT', inputId)
        return existing
      }
      if (this.unconfirmedTurn) throw this.problem('TURN_OUTCOME_UNKNOWN', this.unconfirmedTurn)
      const model = selected?.model
      if (selected && typeof model?.generate !== 'function') throw this.problem('INVALID_MODEL_PORT', inputId)
      if (selected && this.journal.supportsModelBindings === false)
        throw this.problem('JOURNAL_MODEL_SUPPORT_REQUIRED', inputId)
      if (images && this.journal.supportsToolFacts === false)
        throw this.problem('JOURNAL_IMAGE_SUPPORT_REQUIRED', inputId)
      if (references && this.journal.supportsToolFacts === false)
        throw this.problem('JOURNAL_REFERENCE_SUPPORT_REQUIRED', inputId)
      if (approval && approval !== 'scoped' && !this.journal.supportsToolFacts)
        throw this.problem('JOURNAL_TOOL_SUPPORT_REQUIRED', inputId)
      if (origin && this.journal.supportsTurnOrigin !== true)
        throw this.problem('JOURNAL_TURN_ORIGIN_REQUIRED', inputId)
      if (this.queueDeferred && !this.history.next()) this.queueDeferred = false
      await this.commit({
        type: 'input/admitted',
        inputId,
        text,
        ...(origin && { origin }),
        ...(images && { images }),
        ...(references && { references }),
        ...(approval && approval !== 'scoped' && { approval }),
        ...(selected && { binding: selected.binding }),
      })
      this.freshAdmissions.set(inputId, { model, allowLiveTools })
      if (this.queueDeferred) this.wake()
      return this.history.input(inputId)!
    })
    // Let an idle host delivery see the admission's immediate scheduling
    // decision. Never join an active turn or wait for a model response.
    if (origin?.kind !== 'host' || !this.handledHostInput) return admission
    return admission.then((input) =>
      input.status === 'queued' ? this.serial(() => this.history.input(inputId)!) : input,
    )
  }

  steerState(steerId: string) {
    return this.history.steerState(steerId)
  }
  controlReceipt(kind: 'steer' | 'aside', id: string) {
    return this.serial(() => (kind === 'steer' ? this.history.steerState(id) : this.history.asideState(id)))
  }

  steer(steerId: string, text: string, options: SteerOptions = {}): Promise<SteeringState> {
    // Capture the owner and own the payload before waiting in the mailbox. Never retarget a delayed steer.
    const target = this.flight
    let images: readonly InputImage[] | undefined
    let origin: TurnOrigin | undefined
    try {
      const supplied = options.images
      if (supplied !== undefined) images = inputImages(supplied)
    } catch (cause) {
      return Promise.reject(cause)
    }
    try {
      const supplied = options.origin
      if (supplied !== undefined) origin = copyTurnOrigin(supplied)
    } catch {
      return Promise.reject(this.problem('INVALID_TURN_ORIGIN'))
    }
    return this.serial(async () => {
      this.assertAvailable()
      if (typeof steerId !== 'string' || !steerId.trim() || typeof text !== 'string' || (!text.trim() && !images))
        throw this.problem('INVALID_STEER')
      const known = this.history.steerState(steerId)
      if (known) {
        if (known.text !== text || !sameImages(known.images, images) || !sameTurnOrigin(known.origin, origin))
          throw this.problem('STEER_ID_CONFLICT', known.inputId)
        return known
      }
      if (images && origin?.kind !== 'human') throw this.problem('INVALID_TURN_ORIGIN', target?.id)
      if (this.journal.supportsSteering === false) throw this.problem('JOURNAL_STEERING_UNAVAILABLE')
      if (images && this.journal.supportsToolFacts !== true)
        throw this.problem('JOURNAL_IMAGE_SUPPORT_REQUIRED', target?.id)
      if (origin && this.journal.supportsTurnOrigin !== true)
        throw this.problem('JOURNAL_TURN_ORIGIN_REQUIRED', target?.id)
      if (
        !target ||
        target !== this.flight ||
        this.history.active !== target.id ||
        target.controller.signal.aborted
      )
        throw this.problem('STEER_TARGET_CLOSED', target?.id)
      await this.commit({
        type: 'steer/admitted',
        inputId: target.id,
        start: target.start,
        steerId,
        text,
        ...(images && { images }),
        ...(origin && { origin }),
      })
      if (origin?.kind === 'human' && this.steeringWaits) {
        target.interruptSample?.(steerId)
        for (const waiter of target.waiting ?? []) waiter.abort()
        if (target.pendingApproval || target.pendingNestedApprovals?.size || target.authorizing)
          target.redirectedBatch = this.history.nextTool()?.request
        target.pendingApproval?.abort()
        for (const token of target.pendingNestedApprovals ?? []) token.abort()
      }
      return this.history.steerState(steerId)!
    })
  }

  cancelSteer(steerId: string): Promise<SteeringState> {
    return this.serial(async () => {
      this.assertAvailable()
      const known = this.history.steerState(steerId)
      if (!known) throw this.problem('UNKNOWN_STEER')
      const { inputId, start } = known
      if (known.status === 'cancelled' || known.status === 'unapplied') return known
      if (known.status === 'applied' || this.flight?.redirectingTo === steerId)
        throw this.problem('STEER_ALREADY_APPLIED', inputId)
      if (this.flight?.id !== inputId || this.flight.start !== start || this.flight.controller.signal.aborted)
        throw this.problem('STEER_TARGET_CLOSED', inputId)
      await this.commit({ type: 'steer/cancelled', inputId, start, steerId })
      return this.history.steerState(steerId)!
    })
  }

  get hasActiveAsides() {
    return this.asideRuns.size > 0
  }
  asideState(id: string) {
    return this.history.asideState(id)
  }
  asideProgress() {
    return [...this.asideRuns].map(([asideId, r]) => ({ asideId, phase: r.phase, preview: r.preview }))
  }

  aside(asideId: string, text: string, modelOverride?: TextModel): Promise<AsideState> {
    const target = this.flight
    return this.serial(async () => {
      this.assertAvailable()
      if (typeof asideId !== 'string' || !asideId.trim() || typeof text !== 'string' || !text.trim())
        throw this.problem('INVALID_ASIDE')
      const known = this.history.asideState(asideId)
      if (known) {
        if (known.text !== text) throw this.problem('ASIDE_ID_CONFLICT', known.inputId)
        return known
      }
      if (this.journal.supportsSteering === false) throw this.problem('JOURNAL_ASIDE_UNAVAILABLE')
      if (
        !target ||
        this.flight !== target ||
        this.history.active !== target.id ||
        target.controller.signal.aborted
      )
        throw this.problem('ASIDE_NO_ACTIVE_TURN')
      const model = modelOverride ?? target.model
      if (!model) throw this.problem('ASIDE_MODEL_NOT_READY', target.id)
      const threadId = asideThreadId(asideId)
      let previous: ReturnType<typeof asideContext> | undefined
      if (threadId !== asideId) {
        const root = this.history.asideState(threadId)
        if (!root) throw this.problem('ASIDE_THREAD_UNKNOWN', target.id)
        for (const id of this.asideRuns.keys())
          if (asideThreadId(id) === threadId) throw this.problem('ASIDE_THREAD_BUSY', target.id)
        previous = asideContext(this.history.snapshot().asides ?? [], threadId)
      }
      const evidence = this.history.progressSnapshot()
      const admission = await this.commit({
        type: 'aside/admitted',
        asideId,
        inputId: target.id,
        start: target.start,
        text,
        through: evidence.throughRevision,
      })
      const record = this.history.asideState(asideId)!
      if (!this.closed && !this.fault) {
        const run: AsideRun = {
          controller: new AbortController(),
          done: Promise.resolve(),
          phase: 'requesting',
          preview: '',
        }
        this.asideRuns.set(asideId, run)
        run.done = Promise.resolve().then(() =>
          this.answerAside(run, record, model, evidence, admission.revision, previous),
        )
        void run.done.catch(() => {}) // Journal errors are fenced and joined by close.
      }
      return record
    })
  }

  private async answerAside(
    run: AsideRun,
    state: AsideState,
    model: TextModel,
    evidence: ReturnType<TextHistory['progressSnapshot']>,
    revision: number,
    previous?: ReturnType<typeof asideContext>,
  ) {
    const { asideId, inputId, start } = state,
      { signal } = run.controller
    let outcome: TurnFact
    const publish = (text: string, phase: AsidePhase) => {
      if (this.closed || this.fault || signal.aborted || this.asideRuns.get(asideId) !== run) return
      if (!text && phase === run.phase) return
      const offset = run.preview.length
      run.preview += text
      run.phase = phase
      this.notify({ type: 'aside/preview', asideId, inputId, start, offset, text, phase })
    }
    try {
      const messages: readonly Message[] = [
        Object.freeze({
          role: 'user',
          content: JSON.stringify({ question: state.text, foreground: evidence, ...(previous && { previous }) }),
        }),
      ]
      const ready = await prepareStep(
        model,
        { tools: this.tools },
        () => ({
          ...modelFormat,
          purpose: 'aside',
          sessionId: this.journal.sessionId,
          inputId: asideId,
          start: revision,
          step: revision,
          messages,
          tools: [],
          signal,
          onActivity: (phase) => publish('', phase),
        }),
        this.maxRequestBytes,
        undefined,
      )
      signal.throwIfAborted()
      const result = await ready.generate((text) => {
        if (typeof text !== 'string') throw new Error('Invalid aside text')
        publish(text, 'answering')
      })
      if (result?.type !== 'end') throw this.problem('ASIDE_TEXT_REQUIRED', inputId)
      outcome = { type: 'aside/end', asideId, inputId, start, answer: run.preview }
    } catch (cause) {
      outcome = {
        type: 'aside/failed',
        asideId,
        inputId,
        start,
        code: failureCode(cause, 'ASIDE_MODEL_FAILED'),
      }
    }
    await this.serial(async () => {
      this.asideRuns.delete(asideId)
      if (this.closed || this.fault) return
      await this.commit(signal.aborted ? { type: 'aside/stopped', asideId, inputId, start } : outcome)
    })
  }

  async cancelAside(id: string): Promise<AsideState> {
    const run = await this.serial(async () => {
      this.assertAvailable()
      const known = this.history.asideState(id)
      if (!known) throw this.problem('UNKNOWN_ASIDE')
      if (known.status !== 'asking') return
      const active = this.asideRuns.get(id)
      if (!active) throw this.problem('ASIDE_NO_LIVE_OWNER', known.inputId)
      active.controller.abort()
      return active
    })
    await run?.done
    return this.history.asideState(id)!
  }

  async settled(inputId: string): Promise<InputState> {
    if (this.fault) throw this.fault
    const input = this.history.input(inputId)
    if (!input) throw this.problem('UNKNOWN_INPUT', inputId)
    if (terminal(input)) return input
    this.assertAvailable()
    if (this.unconfirmedTurn) throw this.problem('TURN_OUTCOME_UNKNOWN', this.unconfirmedTurn)
    return new Promise<InputState>((resolve, reject) => {
      const list = this.waiters.get(inputId) ?? new Set<Waiter>()
      list.add({ resolve, reject })
      this.waiters.set(inputId, list)
    })
  }

  cancelQueuedInput(inputId: string, admitted: number): Promise<InputState> {
    // Claiming and withdrawing share this mailbox. Never set flight.stopping
    // or call cancel() if a queued item started while the request was in transit.
    return this.serial(async () => {
      this.assertAvailable()
      const input = this.history.input(inputId)
      if (input?.status !== 'queued' || input.admitted !== admitted)
        throw this.problem('QUEUE_CHANGED', inputId)
      await this.commit({ type: 'input/cancelled', inputId })
      return this.history.input(inputId)!
    })
  }

  async cancel(inputId: string, source?: TurnStopSource): Promise<InputState> {
    if (source !== undefined && !turnStopSources.includes(source)) throw this.problem('INVALID_STOP_SOURCE', inputId)
    // A synchronous decision-receipt listener may stop the turn before the handler is issued.
    if (this.flight && this.flight.id === inputId) {
      this.flight.stopping = true
      if (!this.flight.controller.signal.aborted) this.flight.stopSource ??= source
    }
    const flight = await this.serial(async () => {
      this.assertAvailable()
      const input = this.history.input(inputId)
      if (!input) throw this.problem('UNKNOWN_INPUT', inputId)
      if (input.status === 'queued') await this.commit({ type: 'input/cancelled', inputId })
      if (input.status !== 'started') return undefined
      const current = this.flight
      if (current?.id !== inputId) throw this.problem('TURN_OUTCOME_UNKNOWN', inputId)
      abortTurn(current, source)
      return current
    })
    // The terminal commit goes through the same mailbox. Join outside it.
    if (flight) await flight.done
    return this.settled(inputId)
  }

  acknowledgeInterruption(
    inputId: string,
    start: number,
    options: { deferQueue?: boolean } = {},
  ): Promise<InputState> {
    return this.serial(async () => {
      this.assertAvailable()
      const input = this.history.input(inputId)
      if (!input || input.start !== start) throw this.problem('CLAIM_MISMATCH', inputId)
      if (input.status === 'interrupted') return input
      if (this.unconfirmedTurn !== inputId) throw this.problem('NOT_AN_ORPHANED_CLAIM', inputId)
      // The operator can acknowledge the receipt without starting previously queued work.
      if (options.deferQueue === true) {
        this.queueDeferred = true
        // The same writer may have admitted queued work *before* the
        // interruption. Only a later human input can bypass that queue.
        this.deferredThrough = this.history.revision
      }
      await this.commit({ type: 'turn/interrupted', inputId, start })
      return this.history.input(inputId)!
    })
  }

  async resumeQueuedInput(inputId: string, admitted: number): Promise<InputState> {
    return this.serial(async () => {
      this.assertAvailable()
      const input = this.history.input(inputId)
      if (!input || !Number.isSafeInteger(admitted) || input.admitted !== admitted)
        throw this.problem('QUEUE_CHANGED', inputId)
      if (input.status !== 'queued') return input
      if (this.queueSignal?.aborted) throw this.problem('SESSION_CLOSED', inputId)
      if (this.unconfirmedTurn) throw this.problem('TURN_OUTCOME_UNKNOWN', this.unconfirmedTurn)
      if (this.history.next() !== inputId || this.history.active) throw this.problem('QUEUE_CHANGED', inputId)
      if (!this.model) throw this.problem('MODEL_UNAVAILABLE', inputId)
      this.queueDeferred = false
      this.wake()
      return input
    })
  }

  private claimDecision({ inputId, start, policy }: ApprovalState, fresh: boolean) {
    const { sessionId } = this.journal
    let decision: unknown
    try {
      decision = this.claimApproval!({ sessionId, inputId, start, policy, fresh })
    } catch (cause) {
      return new TurnError('session', 'CLAIM_APPROVAL_FAILED', sessionId, inputId, cause)
    }
    if (decision === undefined || decision === policy) return
    if (!isApprovalPolicy(decision)) {
      // Reject accidental async hooks synchronously, including ones that later reject.
      if (decision instanceof Promise) void decision.catch(() => {})
      return this.problem('INVALID_APPROVAL_POLICY', inputId)
    }
    if (!this.journal.supportsToolFacts) return this.problem('JOURNAL_TOOL_SUPPORT_REQUIRED', inputId)
    return decision
  }

  private nextClaim(): string | undefined {
    if (this.queueSignal?.aborted) return
    if (!this.queueDeferred) {
      const head = this.history.next()
      if (this.inlineHostInputs && head && this.history.input(head)?.origin?.kind === 'host') {
        for (const id of this.freshAdmissions.keys()) {
          const queued = this.history.input(id)
          if (queued?.status === 'queued' && queued.origin?.kind === 'human') return id
        }
      }
      return head
    }
    if (this.deferredThrough === undefined) return
    for (const id of this.freshAdmissions.keys()) {
      const input = this.history.input(id)
      if (input?.status !== 'queued' || input.admitted <= this.deferredThrough) continue
      if (input.origin?.kind === 'human') return id
      if (this.authorizeEffect && this.history.resumedGoal(input)) return id
      // Retire a proven, already-read notification without claiming it or
      // anything before it. An unread notice cannot take this route.
      if (input.origin?.kind === 'host' && this.handledHostInput?.(input)) return id
    }
  }

  private wake(): void {
    if (
      !this.model ||
      this.closed ||
      this.fault ||
      this.wakePending ||
      this.history.active ||
      !this.nextClaim()
    )
      return
    this.wakePending = true
    void this.serial(async () => {
      this.wakePending = false
      const id = this.nextClaim()
      if (!id || this.closed || this.fault || this.history.active) return
      const queued = this.history.input(id)
      if (queued?.origin?.kind === 'host' && this.handledHostInput?.(queued) === true) {
        // Use the normal cancellation fact so replay never dispatches this
        // pending wake. Human and legacy inputs cannot enter this path.
        await this.commit({ type: 'input/cancelled', inputId: id })
        return
      }
      if (this.queueDeferred && queued?.origin?.kind === 'host') return
      this.claiming = id
      try {
        const head = this.history.next()!
        const claim = await this.commit({
          type: 'turn/start', inputId: id,
          ...(id !== head && { beforeQueued: this.history.input(head)!.admitted }),
        })
        const fresh = this.freshAdmissions.get(id)
        let failure: TurnError | undefined
        let restrictConfirmedTools = false
        if (this.claimApproval && !this.closed && !this.fault && !this.queueSignal?.aborted) {
          // Keep the claim private until the host's decision is durable. The start
          // receipt still owns the first model step, even after a policy change.
          const state = this.history.approval!
          const decision = this.claimDecision(state, fresh !== undefined)
          if (this.closed || this.fault) return
          if (decision instanceof TurnError) failure = decision
          else if (decision !== undefined) {
            await this.commit({
              type: 'turn/approval-policy',
              inputId: id,
              start: claim.revision,
              previousRevision: claim.revision,
              policy: decision,
            })
            restrictConfirmedTools = state.policy === 'scoped' || decision === 'scoped'
          }
        }
        // The append already committed. We still hold the writer and know that no
        // provider step ran. Record that fact before the host releases this session.
        if (!this.closed && !this.fault && this.queueSignal?.aborted) {
          await this.commit({ type: 'turn/stopped', inputId: id, start: claim.revision })
          return
        }
        // Only the live writer that committed this claim may dispatch it.
        if (!this.closed && !this.fault) {
          this.freshAdmissions.delete(id)
          const flight: Flight = {
            providerStarted: false,
            authorizing: 0,
            id,
            model: fresh?.model,
            start: claim.revision,
            controller: new AbortController(),
            done: Promise.resolve(),
            toolCount: 0,
            tools: this.tools,
            historyPlanned: false,
            liveAdmission: fresh?.allowLiveTools === true,
            restrictConfirmedTools,
            effectRevision: claim.revision,
          }
          this.flight = flight
          if (failure) {
            await this.finishEffect(flight, undefined, failure)
            return
          }
          flight.done = Promise.resolve().then(() => this.follow(flight, claim))
          // The original promise is also joined by cancel/close. Journal failures notify every waiter.
          void flight.done.catch(() => {})
        }
      } finally {
        this.claiming = undefined
      }
    }).catch((cause) => this.fence('CLAIM_FAILED', cause))
  }

  /** Only a receipt returned to the live claimant can issue the next effect. Passive replay never enters here. */
  private follow(flight: Flight, first: Committed): Promise<void> {
    return new Promise((resolve, reject) => {
      const dispatch = (record: Committed | undefined): void => {
        if (!record || this.closed || this.fault || this.flight !== flight) {
          resolve()
          return
        }
        const type = record.fact.type
        if (
          type !== 'turn/start' &&
          type !== 'tool/request' &&
          type !== 'tool/result' &&
          type !== 'steer/applied'
        ) {
          resolve()
          return
        }
        if (this.history.active !== flight.id || this.history.effectRevision !== record.revision) {
          reject(this.fence('EFFECT_SUPERSEDED', new Error('The committed step has changed'), flight.id))
          return
        }
        flight.effectRevision = record.revision
        if (record.fact.type === 'tool/request') {
          flight.batchObserver?.begin(record.revision, record.fact.calls)
          if (this.maxParallelToolCalls > 1 && record.fact.calls.length > 1) {
            void this.runParallelToolBatch(flight, record.revision, record.fact.calls).then(dispatch, reject)
            return
          }
        }
        if (record.fact.type === 'steer/applied' &&
            record.fact.steerIds.some(id => this.history.steerState(id)?.origin?.kind !== 'host')) {
          try {
            flight.batchObserver?.reset()
            flight.policyStop = undefined
          } catch {
            void this.recordEffect(
              flight,
              undefined,
              this.problem('TOOL_BATCH_POLICY_FAILED', flight.id),
            ).then(dispatch, reject)
            return
          }
        }
        const pending = this.history.nextTool()
        const effect = flight.controller.signal.aborted
          ? this.recordEffect(flight)
          : pending
            ? this.executeTool(flight, pending.request, pending.call)
            : type === 'steer/applied'
              ? this.generate(flight)
              : this.beforeModel(flight)
        void effect.then(dispatch).catch(reject)
      }
      dispatch(first)
    })
  }

  // Keep the original admission until the host has evidence of delivery. A
  // crash between admission and presentation must not silently lose the mail.
  private async attachHostInputs(flight: Flight) {
    if (!this.inlineHostInputs || !this.freshAdmissions.size ||
        this.queueSignal?.aborted || flight.policyStop || flight.stopping ||
        this.journal.supportsSteering === false || this.journal.supportsTurnOrigin !== true) return
    const active = this.history.input(flight.id)!
    const through = this.queueDeferred ? this.deferredThrough ?? this.history.revision : 0
    if (active.admitted <= through) return
    const notices: InputState[] = []
    for (const id of this.freshAdmissions.keys()) {
      const input = this.history.input(id)
      if (input?.status !== 'queued' || input.admitted <= through) continue
      if (input.origin?.kind === 'human') return
      if (input.origin?.kind === 'host' && !input.images && !this.history.steerState(id)) notices.push(input)
    }
    if (!notices.length) return
    const selected = this.inlineHostInputs(active, notices)
    for (const notice of notices) {
      if (!selected.has(notice.inputId)) continue
      if (flight.controller.signal.aborted || this.closed || this.fault || this.flight !== flight) return
      await this.commit({
        type: 'steer/admitted', inputId: flight.id, start: flight.start,
        steerId: notice.inputId, text: notice.text, origin: notice.origin,
      })
    }
  }

  /** Cut the pending steering at one serialized boundary, after the entire committed tool batch. */
  private async beforeModel(flight: Flight) {
    const receipt = await this.serial(async () => {
      if (this.closed || this.fault || this.flight !== flight || flight.controller.signal.aborted) return
      if (!this.history.pendingSteerIds().length) await this.attachHostInputs(flight)
      if (this.closed || this.fault || this.flight !== flight || flight.controller.signal.aborted) return
      const steerIds = this.history.pendingSteerIds()
      if (steerIds.length)
        return this.commit({
          type: 'steer/applied',
          inputId: flight.id,
          start: flight.start,
          after: flight.effectRevision,
          steerIds,
        })
      if (flight.policyStop)
        return this.finishEffect(flight, undefined, this.problem(flight.policyStop, flight.id))
    })
    if (receipt || this.closed || this.fault || this.flight !== flight) return receipt
    return flight.controller.signal.aborted ? this.recordEffect(flight) : this.generate(flight)
  }

  private presentToolResult(
    flight: Flight, receipt: Committed | undefined, call: ToolCall, inline: boolean,
    liveContext: string | undefined, recovered: boolean | undefined,
  ) {
    if (receipt?.fact.type !== 'tool/result' || flight.controller.signal.aborted || this.flight !== flight) return
    const { revision, fact } = receipt
    // Attach live guidance to this result only. Preserve the journal, old
    // message identities and provider call pairing on subsequent requests.
    const notice = recovered ? this.effectRecovery?.notice : undefined
    if (notice) {
      liveContext = JSON.stringify({ ...readToolContext(liveContext ?? fact.modelContext), recovery: notice })
    }
    if (liveContext) {
      const message = this.history.projectToolResult(call, fact, revision, liveContext)
      ;(flight.toolViews ??= new Map()).set(revision, message)
    }
    if (!inline && this.openToolResultPages) {
      const results = (flight.newResults ??= [])
      results.push({ revision, tool: call.name, fact, ...(liveContext && { liveContext }) })
    }
  }

  private prepareToolResults(flight: Flight) {
    if (!flight.newResults?.length || !this.openToolResultPages) return
    const { id, start, controller } = flight
    try {
      const pages = (flight.pages ??= this.openToolResultPages({
        sessionId: this.journal.sessionId,
        inputId: id,
        start,
        signal: controller.signal,
        isActive: () => this.flight === flight && this.history.active === id && !this.closed && !this.fault,
      }))
      for (const result of flight.newResults) {
        const excerpt = pages.present(result.revision, result.tool, result.fact)
        if (excerpt === undefined) continue
        if (!flight.pagedResults) {
          flight.tools = new SessionTools({ tools: [pages.reader] }, flight.tools)
        }
        flight.pagedResults = (flight.pagedResults ?? 0) + 1
        // Private continuation checks the identity of every previously sent message in this flight.
        const projected = result.liveContext
          ? { ...result.fact, modelContext: result.liveContext }
          : result.fact
        ;(flight.toolViews ??= new Map()).set(result.revision, toolMessage(projected, excerpt))
      }
      flight.newResults.length = 0
    } catch (cause) {
      throw new TurnError('session', 'TOOL_RESULT_VIEW_FAILED', this.journal.sessionId, id, cause)
    }
  }

  private async generate(flight: Flight): Promise<Committed | undefined> {
    const { id, start, controller } = flight
    const step = flight.effectRevision
    const limit = flight.tools.limit
    const toolBudgetExhausted = limit !== undefined && flight.toolCount >= limit
    const closing = this.closingReply?.(id, start)
    // A model can still request a readback after the closing receipt. Once
    // answered, ask for text only. A rejected tool must not loop forever.
    const textOnly = closing !== undefined && (flight.sampledThrough ?? 0) >= closing.request
    const sample = this.yieldSampling ? new AbortController() : undefined
    const signal = sample ? AbortSignal.any([controller.signal, sample.signal]) : controller.signal
    const chunks: string[] = []
    let accepting = true
    const live = () =>
      accepting && !this.closed && !this.fault && !signal.aborted && this.flight === flight
    let lastPhase: ModelActivityPhase | undefined
    let produced = false
    const onActivity = (phase: ModelActivityPhase) => {
      if (!live() || phase === lastPhase || !modelActivityPhases.includes(phase)) return
      lastPhase = phase
      if (phase === 'reasoning' || phase === 'tool-arguments') produced = true
      this.notify({ type: 'model/activity', inputId: id, start, step, phase })
    }
    let fact: TurnFact | undefined
    let failure: TurnError | undefined
    try {
      const first = !flight.historyPlanned
      // An instruction can replace a prepared request before its first
      // dispatch. Bind tools once even if history selection must be redone.
      if (!flight.toolsBound) {
        flight.toolsBound = true
        const policy = this.openToolBatchPolicy?.({
          sessionId: this.journal.sessionId,
          inputId: id,
          start,
          signal: controller.signal,
        })
        if (policy) flight.batchObserver = new BatchObserver(policy)
        const scoped = this.toolsForInput?.(this.journal.sessionId, id, {
          sessionId: this.journal.sessionId,
          inputId: id,
          start,
          signal: controller.signal,
          isActive: () => this.flight === flight && this.history.active === id && !this.closed && !this.fault,
        })
        if (scoped?.length) flight.tools = new SessionTools({ tools: scoped }, flight.tools)
        flight.discovery = this.openToolDiscovery?.(flight.liveAdmission, this.history.approval!.policy,
          () => !!flight.restrictConfirmedTools)
        if (flight.discovery) {
          // Capture only this input's direct tools, before adding the discovery
          // controls or deferred candidates. A policy change can narrow them.
          const direct = flight.tools
          flight.discovery.bindDirectLookup?.((name) => {
            if (this.flight !== flight || controller.signal.aborted || this.closed || this.fault) return
            const visible = direct.offered(
              flight.liveAdmission,
              this.history.approval?.policy,
              flight.restrictConfirmedTools,
            )
            const definition = visible.find((item) => item.name === name)
            if (definition) return { ...definition, effect: direct.effectOf(name) }
          })
          flight.tools = new SessionTools(
            { tools: [flight.discovery.tool, ...(flight.discovery.additionalTools ?? [])] },
            flight.tools,
          )
        }
      }
      if (!flight.model) {
        const binding = this.history.input(id)!.binding
        if (binding) {
          if (!this.restoreModel) throw this.problem('MODEL_BINDING_REQUIRED', id)
          try {
            flight.model = await this.restoreModel(binding, controller.signal)
            controller.signal.throwIfAborted()
            if (typeof flight.model?.generate !== 'function') throw this.problem('INVALID_MODEL_PORT', id)
          } catch (cause) {
            controller.signal.throwIfAborted()
            throw new TurnError(
              'session',
              failureCode(cause, 'MODEL_BINDING_UNAVAILABLE'),
              this.journal.sessionId,
              id,
              cause,
            )
          }
        } else flight.model = this.model!
      }
      const selectedCapability = this.modelExtension?.capability
      if (!this.toolEntry && first && !flight.extension && selectedCapability !== undefined && flight.discovery && typeof flight.discovery.nativeCandidates === 'function') {
        const port = flight.model?.extensions?.find((candidate) => candidate.capability === selectedCapability)
        if (!port) {
          // Host opt-in without a matching adapter-published port is inert; the
          // ordinary tool list and request bytes remain unchanged.
        } else {
        const candidates = flight.discovery.nativeCandidates()
        if (candidates.length) {
          // Both the host selection and the adapter-published port are
          // required. Core mounts only the host-authorized deferred catalog
          // and never inspects provider names, modes or wire schema.
          flight.tools = new SessionTools({ tools: candidates }, flight.tools)
          const names = Object.freeze(candidates.map((tool) => tool.definition.name))
          flight.capabilityCandidates = names
          const lookup: ModelExtensionLookup = async (call) => {
            const found = flight.discovery?.nativeSearch?.(call.arguments) ?? []
            return found
              .filter((tool) => names.includes(tool.definition.name))
              .map((tool) => ({
                name: tool.definition.name,
                description: tool.definition.description,
                inputSchema: tool.definition.inputSchema,
              }))
          }
          flight.extension = { port, lookup, candidates: names }
        }
        }
      }
      // A native catalog already owns its candidates. Otherwise mount only
      // currently available selections from this session or the previous batch.
      if (!toolBudgetExhausted && flight.discovery && (!first || (!flight.extension && flight.discovery.hasRetained))) {
        const additions = flight.discovery
          .takeSelected()
          .filter((tool) => !flight.tools.definitions.some((definition) => definition.name === tool.definition.name))
        if (additions.length) flight.tools = new SessionTools({ tools: additions }, flight.tools)
      }
      const selector = this.selectHistory
      const prefix = first && selector ? this.history.completedPrefix() : undefined
      if (!toolBudgetExhausted) this.prepareToolResults(flight)
      // A rejected first attempt may already have installed its history tools.
      // Every new projection starts from the same turn-only tool set.
      const originalTools = flight.tools
      const choose = async (
        maxHistoryBytes?: number,
        fitReason?: 'request-bytes' | 'estimated-input',
        expandHistory?: boolean,
      ): Promise<StepHistory> => {
        if (!selector || !prefix) return { tools: originalTools }
        try {
          const plan = await selector(prefix, {
            sessionId: this.journal.sessionId,
            inputId: id,
            start,
            text: this.history.input(id)!.text,
            signal: controller.signal,
            maxHistoryBytes,
            fitReason,
            ...(expandHistory && { expandHistory }),
          })
          controller.signal.throwIfAborted()
          if (!plan) return { tools: originalTools }
          if (!this.journal.supportsToolFacts && plan.tools.length)
            throw this.problem('JOURNAL_TOOL_SUPPORT_REQUIRED', id)
          return {
            tools: new SessionTools({ tools: plan.tools }, originalTools),
            prior: Object.freeze([...plan.messages]),
            window: Object.freeze({ ...plan.window }),
          }
        } catch (cause) {
          controller.signal.throwIfAborted()
          throw new TurnError(
            'session',
            failureCode(cause, 'CONTEXT_SELECTION_FAILED'),
            this.journal.sessionId,
            id,
            cause,
          )
        }
      }
      const initial = first
        ? await choose()
        : { tools: flight.tools, prior: flight.prior, window: flight.window }
      onActivity('requesting')
      controller.signal.throwIfAborted()
      const model = flight.model
      // Speculative requests may use different history readers. Capture the entry for
      // each candidate instead of mutating the running registry while pricing it.
      const entries = new WeakMap<SessionTools, NonNullable<Flight['entry']>>()
      const requestFor = (h: StepHistory, override?: ActiveView, contextRetry?: 1): ModelRequest => {
        const view = override ?? flight.activeView
        const epoch = view?.wireEpoch ?? flight.firstRetryEpoch
        const continuation = override?.reading.mode === 'detached' ? undefined : flight.continuation
        const approval = this.history.approval
        let tools = toolBudgetExhausted || textOnly
          ? []
          : h.tools.offered(flight.liveAdmission, approval?.policy, flight.restrictConfirmedTools)
        const discovery = flight.discovery
        if (tools.length && !flight.extension && discovery?.searchDescription) {
          const description = discovery.searchDescription()
          tools = Object.freeze(tools.map(t => t.name === discovery.tool.definition.name
            ? Object.freeze({ ...t, description }) : t))
        }
        if (this.toolEntry && tools.length) {
          const direct = h.tools.entryPoint(tools, this.toolEntry)
          const names = new Set(tools.map((t) => t.name))
          entries.set(h.tools, { direct, names })
          tools = direct.offered(flight.liveAdmission, approval?.policy, flight.restrictConfirmedTools)
        }
        const nativeCandidates = !toolBudgetExhausted && flight.capabilityCandidates
          ? flight.capabilityCandidates.filter((name) => tools.some((tool) => tool.name === name))
          : []
        const extension = flight.extension && nativeCandidates.length > 0
          ? flight.extension.port.bind(
              nativeCandidates.map((name) => tools.find((tool) => tool.name === name)!),
              flight.extension.lookup,
              this.modelExtension?.options,
            )
          : undefined
        if (extension && extension.capability !== flight.extension!.port.capability)
          throw this.problem('INVALID_MODEL_EXTENSION', id)
        return {
          ...modelFormat,
          sessionId: this.journal.sessionId,
          inputId: id,
          start,
          step,
          signal,
          ...(sample && {
            turnSignal: controller.signal,
            onResponseComplete: () => {
              // The adapter now owns a complete response. A later steer
              // can skip unissued tools, but must retain its continuation.
              if (live()) flight.interruptSample = undefined
            },
          }),
          onActivity,
          onReasoningText: (text) => {
            if (live() && typeof text === 'string' && text.length) produced = true
          },
          // Local adapters must authorize any new implicit reads against the
          // active policy. Preserve the original admission for retries/replay.
          ...(approval?.revision !== start
            ? { approval: approval?.policy }
            : this.history.input(id)?.approval && { approval: this.history.input(id)!.approval }),
          messages: view
            ? this.history.activeContext(h.prior, flight.toolViews, view.messages, view.entries)
            : this.history.context(h.prior, flight.toolViews),
          historyMessageCount: h.prior?.length ?? this.history.completedMessageCount,
          tools,
          ...(extension && { extension }),
          ...(toolBudgetExhausted && { toolBudgetExhausted: true }),
          ...(h.window && { historyWindow: h.window }),
          ...(continuation && { continuation }),
          ...(view && { activeContext: view.reading }),
          ...(epoch && { activeContextEpoch: epoch }),
          ...(contextRetry && { contextRetry }),
        }
      }
      const reduceActive = async (
        before: ModelSize,
        reason: ActiveContextReading['reason'],
        retry?: 1,
      ): Promise<ChosenStep | undefined> => {
        if (
          first ||
          !this.openActiveTurnWindow ||
          !model.prepare ||
          !model.activeContextReset ||
          toolBudgetExhausted
        )
          return
        const entries = this.history.activeEvidence(id, start, flight.toolViews)
        if (!entries?.length) return
        const service = (flight.activeWindow ??= this.openActiveTurnWindow({
          sessionId: this.journal.sessionId,
          inputId: id,
          start,
          signal: controller.signal,
          isActive: () => !this.closed && !this.fault && this.flight === flight && this.history.active === id,
        }))
        const plan = service.prepare({ step, entries, sampledThrough: flight.sampledThrough })
        if (!plan?.maxCoveredBatches) return
        const tools = flight.activeView
          ? flight.tools
          : new SessionTools({ tools: [service.reader] }, flight.tools)
        const epoch = (flight.activeView?.reading.epoch ?? flight.firstRetryEpoch ?? 0) + 1
        const detach = !!flight.continuation || model.activeContextReset === 'request-scope'
        const makeView = (c: ActiveTurnCandidate, wireEpoch?: number): ActiveView => {
          const { messages, ...info } = c
          return {
            messages,
            entries: entries.length,
            wireEpoch: wireEpoch ?? flight.activeView?.wireEpoch,
            reading: {
              ...info,
              reason,
              epoch,
              ...(before.bodyBytes !== undefined && { beforeBodyBytes: before.bodyBytes }),
              ...(before.estimatedInputTokens !== undefined && {
                beforeEstimatedInputTokens: before.estimatedInputTokens,
              }),
              ...(retry && { contextRetry: retry }),
            },
          }
        }
        let probes = 0
        const fit = async (base: StepHistory, offered = tools) => {
          const result = await fitActiveStep({
            plan,
            reason,
            before,
            ceiling: this.maxRequestBytes,
            minCovered: flight.activeView?.reading.coveredBatches ?? 1,
            detach,
            epoch,
            signal: controller.signal,
            price: async (candidate, wireEpoch) => {
              const history = { ...base, tools: offered }
              const req = requestFor(history, makeView(candidate, wireEpoch), retry)
              // Price only; the caller owns the sole dispatch of the selected handle.
              const ready = await prepareStep(model, history, () => req, undefined, undefined)
              return ready
            },
          })
          probes += result.preparations
          if (result.pick)
            return {
              ...result.pick.ready,
              preparations: probes,
              activeView: makeView(result.pick.candidate, result.pick.epoch),
            }
        }
        // On local pressure, give back speculative history before dropping
        // the active tail. Never rebase the prefix for an ordinary short turn.
        const target = !retry && selector && activeHistoryBudget(initial.window,
          plan.project(plan.maxCoveredBatches, 'exchanges')?.originalBytes ?? 0)
        const narrow = async (budget: number) => {
          if (!selector) return
          const completed = this.history.completedPrefix()
          if (completed.length) {
            const narrowed = await selector(completed, {
              sessionId: this.journal.sessionId,
              inputId: id,
              start,
              text: this.history.input(id)!.text,
              signal: controller.signal,
              maxHistoryBytes: budget,
              fitReason: reason === 'request-bytes' ? 'request-bytes' : 'estimated-input',
            })
            if (
              narrowed &&
              narrowed.window.selectedBytes < (initial.window?.selectedBytes ?? narrowed.window.fullBytes)
            ) {
              const names = new Set(tools.definitions.map((t) => t.name))
              const additions = narrowed.tools.filter((t) => !names.has(t.definition.name))
              return fit(
                { ...initial, prior: narrowed.messages, window: narrowed.window },
                additions.length ? new SessionTools({ tools: additions }, tools) : tools,
              )
            }
          }
        }
        const reclaimed = target ? await narrow(target) : undefined
        if (reclaimed && !overEstimate(reclaimed.measurement)) return reclaimed
        const pick = await fit(initial)
        if (pick && !overEstimate(pick.measurement)) return pick
        const minimum = await narrow(2)
        if (minimum && !overEstimate(minimum.measurement)) return minimum
        const unit = reason === 'request-bytes' ? 'bodyBytes' : 'estimatedInputTokens'
        const best = [pick, reclaimed, minimum].filter((c): c is NonNullable<typeof c> => !!c)
          .sort((a, b) => (a.measurement?.[unit] ?? Infinity) - (b.measurement?.[unit] ?? Infinity))[0]
        return best && { ...best, preparations: probes }
      }
      const prepare = async (): Promise<ChosenStep> => {
        try {
          const ready = await prepareStep(
            model,
            initial,
            (h) => requestFor(h),
            this.maxRequestBytes,
            prefix?.length ? choose : undefined,
            prefix?.length && this.fitHistoryToModel ? (bytes) => choose(bytes, undefined, true) : undefined,
          )
          if (!ready.measurement || !overEstimate(ready.measurement)) return ready
          const smaller = await reduceActive(ready.measurement, 'estimated-input')
          if (!smaller) return ready
          smaller.preparations += ready.preparations
          return smaller
        } catch (error) {
          if (!(error instanceof RequestBudgetError) || error.code !== 'REQUEST_BYTES_EXCEEDED') throw error
          const smaller = await reduceActive(error.measurement, 'request-bytes')
          if (!smaller) throw error
          smaller.preparations += error.preparations
          return smaller
        }
      }
      const issue = async (c: ChosenStep, retry?: 1) => {
        controller.signal.throwIfAborted()
        if (first && retry) flight.firstRetryEpoch = 1
        if (first || c.activeView) {
          flight.historyPlanned = true
          flight.tools = c.history.tools
          flight.prior = c.history.prior
          flight.window = c.history.window
          if (c.activeView) {
            flight.activeView = c.activeView
            if (c.activeView.reading.mode === 'detached') flight.continuation = undefined
          }
          if (flight.window)
            this.notify({ type: 'context/window', inputId: id, start, window: flight.window })
        }
        if (c.measurement)
          this.notify({
            type: 'model/size',
            inputId: id,
            start,
            step,
            measurement: c.measurement,
            preparations: c.preparations,
            decision: 'selected',
            maxRequestBytes: this.maxRequestBytes,
            ...(flight.pagedResults && { toolResultExcerpts: flight.pagedResults }),
            ...(flight.activeView && { activeContext: flight.activeView.reading }),
            ...(retry && { contextRetry: retry }),
          })
        controller.signal.throwIfAborted()
        // Preparation is passive. After this point a close can no longer attest
        // that the provider never received the request, even if no reply arrived.
        if (this.toolEntry) {
          const entry = entries.get(c.history.tools)
          if (c.toolsOffered && !entry) throw this.problem('INVALID_TOOL_ENTRY', id)
          if (entry) flight.entry = entry
          else delete flight.entry
        }
        controller.signal.throwIfAborted()
        flight.providerStarted = true
        flight.issuedApprovalRevision = this.history.approval!.revision
        // A partial model request has not dispatched any local tool. Drain
        // its transport and usage first. Keep the turn and prior receipts.
        if (sample && !flight.extension) flight.interruptSample = steerId => {
          if (!live() || chunks.length || flight.stopping || lastPhase === 'retry-wait') return
          flight.redirectingTo = steerId
          sample.abort()
        }
        return c.generate((text) => {
          if (!live()) return
          if (typeof text !== 'string')
            throw Object.assign(new Error('Invalid model text'), { code: 'INVALID_MODEL_CHUNK' })
          if (text.length) {
            produced = true
            chunks.push(text)
            this.notify({ type: 'assistant/chunk', inputId: id, start, step, text })
          }
        })
      }
      let result
      let issued: ChosenStep
      const recoverFirst = async (rejected: ChosenStep) => {
        if (!prefix?.length || !model.prepare || !model.activeContextReset || !this.fitHistoryToModel) return
        try {
          return await narrowerHistory(
            rejected,
            (bytes) => choose(bytes, 'estimated-input', true),
            (h) =>
              prepareStep(
                model,
                h,
                () => ({ ...requestFor(h, undefined, 1), activeContextEpoch: 1 }),
                undefined,
                undefined,
              ),
            this.maxRequestBytes,
          )
        } catch (cause) {
          controller.signal.throwIfAborted()
          if (
            ['MODEL_ACTIVE_CONTEXT_RESET_UNVERIFIED', 'MODEL_ACTIVE_CONTEXT_RESET_UNSUPPORTED'].includes(
              failureCode(cause, ''),
            )
          )
            return
          throw cause
        }
      }
      let retry: { before: ModelSize; rejected: ChosenStep; cause: unknown } | undefined
      let discarded = 0
      for (;;) {
        // Only passive preparations can go stale. Once issued, validate the reply
        // against that exact candidate and apply the live policy at tool dispatch.
        const approval = this.history.approval
        const restricted = flight.restrictConfirmedTools
        let ready: ChosenStep | undefined
        let blocked: RequestBudgetError | undefined
        try {
          ready = !retry
            ? await prepare()
            : first
              ? await recoverFirst(retry.rejected)
              : await reduceActive(retry.before, 'provider-rejected', 1)
        } catch (cause) {
          if (!(cause instanceof RequestBudgetError)) throw cause
          blocked = cause
        }
        // Do not retain an async authorization across a committed interruption,
        // approval change or a replacement step. Dispatch inside the same
        // journal check as an ordinary (synchronous) provider start.
        if (ready && this.authorizeEffect) await this.authorized(flight, 'model')
        const dispatch = await this.serial(() => {
          this.checkDispatch(flight)
          if (sample && this.humanSteerPending())
            return { redirected: true as const }
          if (retry && produced) throw retry.cause
          if (approval !== this.history.approval || restricted !== flight.restrictConfirmedTools) return
          if (blocked) throw blocked
          if (!ready) throw retry!.cause
          ready.preparations += discarded
          return { candidate: ready, reply: issue(ready, retry ? 1 : undefined) }
        })
        if (!dispatch) {
          discarded += ready?.preparations ?? blocked?.preparations ?? 0
          continue
        }
        if ('redirected' in dispatch) return this.beforeModel(flight)
        issued = dispatch.candidate
        try {
          result = await dispatch.reply
          // A provider may resolve normally while draining an aborted stream.
          // Its stale tools, limits and continuation do not own this step.
          signal.throwIfAborted()
          break
        } catch (cause) {
          if (
            retry ||
            !live() ||
            produced ||
            model.isContextRejection?.(cause) !== true ||
            !issued.measurement
          )
            throw cause
          retry = { before: issued.measurement, rejected: issued, cause }
          discarded = 0
        }
      }
      if (result?.type === 'tools') {
        if (!issued.toolsOffered && !toolBudgetExhausted)
          throw Object.assign(Error('No tools offered'), { code: 'TEXT_TURN_REQUIRES_TOOL' })
        let calls: readonly ToolCall[]
        try {
          calls = copyCalls(result.calls)
        } catch (cause) {
          throw Object.assign(Error('Invalid model tool batch', { cause }), {
            code: 'MODEL_INVALID_TOOL_CALL',
          })
        }
        flight.sampledThrough = step
        flight.continuation = result.continuation
        const providerContinuation = result.providerContinuation !== undefined
          ? canonicalContinuation(result.providerContinuation)
          : undefined
        fact = {
          type: 'tool/request',
          inputId: id,
          start,
          text: chunks.join(''),
          calls,
          ...(providerContinuation !== undefined && { providerContinuation }),
        }
      } else if (result?.type === 'end') {
        const providerContinuation = result.providerContinuation !== undefined
          ? canonicalContinuation(result.providerContinuation)
          : undefined
        fact = {
          type: 'turn/end',
          inputId: id,
          start,
          answer: chunks.join(''),
          ...(providerContinuation !== undefined && { providerContinuation }),
        }
      } else throw Object.assign(new Error('No model terminal receipt'), { code: 'MODEL_END_MISSING' })
    } catch (cause) {
      if (sample?.signal.aborted && !controller.signal.aborted && !flight.stopping && this.flight === flight)
        return this.beforeModel(flight)
      if (toolBudgetExhausted && failureCode(cause, '') === 'TOOL_CALL_LIMIT') {
        failure = this.problem('TOOL_CALL_LIMIT', id)
      } else if (cause instanceof RequestBudgetError) {
        if (live())
          this.notify({
            type: 'model/size',
            inputId: id,
            start,
            step,
            measurement: cause.measurement,
            preparations: cause.preparations,
            decision: 'blocked',
            maxRequestBytes: this.maxRequestBytes,
            ...(flight.pagedResults && { toolResultExcerpts: flight.pagedResults }),
          })
        failure = new TurnError('session', cause.code, this.journal.sessionId, id, cause)
      } else if (
        cause instanceof TurnError &&
        cause.component === 'session' &&
        cause.sessionId === this.journal.sessionId &&
        cause.inputId === id
      )
        failure = cause
      else if (
        !(
          // A transport can wrap the signal's DOMException in its own abort
          // error. A close fences issued work for recovery; explicit stop
          // still settles it. Never classify an unrelated error as shutdown.
          (flight.stopping || (this.closed && !this.fault && controller.signal.aborted)) &&
          ((cause instanceof Error && cause.name === 'AbortError') ||
            (typeof cause === 'object' && cause !== null && 'code' in cause && cause.code === 'ABORTED'))
        ) &&
        (!controller.signal.aborted || cause !== controller.signal.reason)
      )
        failure = new TurnError(
          'model',
          failureCode(cause, 'MODEL_FAILED'),
          this.journal.sessionId,
          id,
          cause,
        )
    } finally {
      accepting = false
      flight.interruptSample = undefined
    }
    return this.recordEffect(flight, fact, failure)
  }

  private humanSteerPending(): boolean {
    return this.history.pendingSteerIds().some(id => this.history.steerState(id)?.origin?.kind === 'human')
  }

  private userRedirected(flight: Flight, request: number): boolean {
    return flight.redirectedBatch === request || !!this.steeringWaits && this.humanSteerPending()
  }

  private redirectedResult(): ToolOutput {
    return { errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH',
      content: 'A newer instruction arrived before dispatch. Reassess the work using the latest user message.' }
  }

  private prepareTool(flight: Flight, call: ToolCall, tools: SessionTools) {
    const prepared = tools.prepare(call, flight.liveAdmission)
    if (!prepared) return
    if (prepared.effect === 'read' && this.steeringWaits?.has(call.name)) {
      // Interrupt only the local observation. Never signal the independent
      // worker, background job, or the parent turn when a new direction arrives.
      return { ...prepared, execute: async (context: ToolContext) => {
        const waiter = new AbortController()
        const waiting = flight.waiting ??= new Set()
        waiting.add(waiter)
        const interrupted = { errorCode: 'TOOL_WAIT_INTERRUPTED',
          content: 'A new instruction ended this wait. The observed job may still be running.' }
        try {
          const result = await prepared.execute({
            ...context, signal: AbortSignal.any([context.signal, waiter.signal]),
          })
          // Some adapters return an error receipt instead of throwing on abort.
          return waiter.signal.aborted && !context.signal.aborted && result.errorCode ? interrupted : result
        } catch (error) {
          if (!waiter.signal.aborted || context.signal.aborted) throw error
          return interrupted
        } finally {
          waiting.delete(waiter)
        }
      } }
    }
    if (!this.effectRecovery) return prepared
    const policy = this.effectRecovery
    return { ...prepared, execute: async (ctx: ToolContext) => {
      const result = await prepared.execute(ctx)
      // A revoked program's late callback cannot change a later batch or its queue.
      if (this.flight !== flight || this.history.nextTool()?.request !== ctx.request) return result
      try {
        if (policy.observe(ctx, call.name, prepared.args, prepared.effect, result) && result.outcomeUnknown) {
          // Keep the exact receipt and let the current owner verify it. An
          // unchanged batch tail cannot be a response to the new evidence.
          flight.interruptedBatch = ctx.request
          if (this.history.next()) {
            this.queueDeferred = true
            this.deferredThrough = this.history.revision
          }
          if (!ctx.nestedCall) (flight.reconciled ??= new WeakSet()).add(result)
        }
      } catch { /* If no recovery could be recorded, retain the ordinary hold. */ }
      return result
    } }
  }

  private withheld(flight: Flight, request: number, name: string,
    tool: ReturnType<SessionTools['prepare']>, nested = false): ToolOutput | undefined {
    const closing = this.closingReply?.(flight.id, flight.start)
    if (closing) {
      if (name === closing.read && tool?.effect === 'read' && !Object.keys(tool.args).length) {
        // Return the existing receipt. Never record a new native read as
        // approved when this policy requires a separate approval fact.
        const policy = this.history.approval
        const unissued = !nested && (policy?.revision !== flight.start || policy.policy === 'ask-all')
        return { content: closing.content, ...(unissued && { errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH' }) }
      }
      return { errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH', content: closing.notice }
    }
    if (!tool || !this.effectRecovery) return
    // The native batch was selected before the uncertainty. A nested program
    // can inspect its error and choose a read or an independent operation.
    if (!nested && request === flight.interruptedBatch) return {
      errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH',
      content: 'Skipped the remaining batch after an uncertain tool result. Verify the earlier operation first.',
    }
    const reason = this.effectRecovery.check(flight.id, name, tool.args, tool.effect)
    if (reason) return { errorCode: 'TOOL_EFFECT_UNRESOLVED', content: reason }
  }

  /** Re-check host ownership at dispatch, after the model or a user may
   * have spent an arbitrary amount of time deciding or awaiting approval. */
  private async authorized(flight: Flight, kind: 'model' | 'tool', tool?: string): Promise<boolean> {
    if (!this.authorizeEffect) return true
    try {
      if (await this.authorizeEffect(flight.id, kind, tool) && this.flight === flight &&
          !this.closed && !this.fault && !flight.controller.signal.aborted) return true
    } catch { /* No unverifiable authority may launch an effect. */ }
    flight.stopping = true
    abortTurn(flight, 'authority')
    return false
  }

  private guardedTool(
    flight: Flight, name: string, context: ToolContext, launch: () => Promise<ToolOutput>,
  ): Promise<ToolOutput> {
    if (!this.authorizeEffect) return launch()
    const approvedAt = this.history.approval?.revision
    flight.authorizing++
    return this.authorized(flight, 'tool', name).then(async ok => {
      // Keep the journal critical section short. The external operation and
      // the asynchronous owner lookup run outside it, only admission is serial.
      const admitted = await this.serial(() => {
        flight.authorizing--
        if (!ok || context.signal.aborted) {
          this.refreshFlight(flight)
          return
        }
        this.checkDispatch(flight)
        if (this.history.approval?.revision !== approvedAt || this.userRedirected(flight, context.request)) return
        return { run: launch() }
      })
      return admitted?.run ?? {
        errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH', content: 'The operation was stopped before dispatch.',
      }
    })
  }

  private refreshFlight(flight: Flight): void {
    // A journal can notify a later commit before returning an append receipt.
    // Apply that ordered prefix without letting a new control split approval and issue.
    for (const record of this.notifications) this.receiveNotification(record)
    const { id, controller } = flight
    if (this.flight === flight && this.history.active !== id) {
      // A committed interruption has already settled this turn. Do not append a second outcome.
      this.flight = undefined
      controller.abort()
    }
    if (flight.stopping) abortTurn(flight)
  }

  private checkDispatch(flight: Flight): void {
    this.refreshFlight(flight)
    flight.controller.signal.throwIfAborted()
    this.assertAvailable()
    if (this.flight !== flight || this.history.effectRevision !== flight.effectRevision)
      throw this.fence('EFFECT_SUPERSEDED', Error('The step changed before dispatch'), flight.id)
  }

  /** Launch one tool for the opt-in parallel batch scheduler. Only already-authorized
   * bodies reach `execute`; `ahead` calls must be implicitly approved safe reads and
   * re-read their host classifier inside this serial action immediately before launch. */
  private async startParallelTool(
    flight: Flight,
    request: number,
    call: ToolCall,
    opts: { ahead: boolean; expectSafe: boolean },
  ): Promise<
    | { type: 'launch'; run: Promise<ToolOutput>; context: ToolContext }
    | { type: 'result'; result: ToolOutput }
    | { type: 'deferred' }
  > {
    const { id: inputId, start, controller } = flight
    const identity = { inputId, start, request, callId: call.id }
    const base = {
      sessionId: this.journal.sessionId,
      ...identity,
      liveAdmission: flight.liveAdmission,
      ...(flight.entry && { toolEntry: true as const, turnSignal: controller.signal }),
      ...(this.nestedToolCalls && { invokeNestedTool: this.nestedToolInvoker(flight, request, call.id) }),
    }
    const tool = this.prepareTool(flight, call, flight.entry?.direct ?? flight.tools)
    let reply: ApprovalReply | undefined
    const checkPending = (ahead: boolean) => {
      this.checkDispatch(flight)
      if (ahead) {
        if (!this.history.pendingTool(request, call))
          throw this.fence('EFFECT_SUPERSEDED', Error('The pending tool changed before dispatch'), inputId)
        return
      }
      const next = this.history.nextTool()
      if (next?.request !== request || next.call.id !== call.id)
        throw this.fence('EFFECT_SUPERSEDED', Error('The pending tool changed before dispatch'), inputId)
    }
    type Action =
      | { launch: { run: Promise<ToolOutput>; context: ToolContext } }
      | { result: ToolOutput }
      | { deferred: true }
      | { ask: Ask; signal: AbortSignal; revoked: AbortSignal; info: Parameters<Ask>[3] }
    for (;;) {
      const action = await this.serial<Action>(async () => {
        if (reply) flight.pendingApproval = undefined
        if (this.userRedirected(flight, request)) {
          checkPending(opts.ahead)
          return { result: this.redirectedResult() }
        }
        const blocked = this.withheld(flight, request, call.name, tool)
        if (blocked) {
          checkPending(opts.ahead)
          return { result: blocked }
        }
        if (opts.ahead) {
          checkPending(true)
          if (!tool) return { deferred: true }
          const approval = this.history.approval!
          if (approval.revision !== start) return { deferred: true }
          if (
            tool.requiresApproval(approval.policy) ||
            tool.confirmEachCall ||
            tool.requiredApprovalPolicy !== undefined
          )
            return { deferred: true }
          const context: ToolContext = { ...base, signal: controller.signal }
          if (opts.expectSafe && !tool.concurrencySafe(context)) return { deferred: true }
          flight.implicitDispatch = true
          return { launch: { run: this.guardedTool(flight, call.name, context, () => tool.execute(context)), context } }
        }
        checkPending(false)
        const { policy, revision } = this.history.approval!
        const required = tool?.requiredApprovalPolicy
        const reevaluated = this.history.nextTool()!.reevaluated
        // A step cannot borrow a later grant. A revoked policy-specific question
        // crossed a mismatch even if the host already switched back.
        if (
          !tool ||
          (required !== undefined &&
            (flight.issuedApprovalRevision !== revision || required !== policy || reevaluated))
        )
          return {
            result: {
              content: !tool
                ? 'This tool is not available in the current session.'
                : required !== undefined && required !== policy
                  ? `Tool ${call.name} requires the "${required}" approval mode, but the current mode is "${policy}". Ask the operator to switch the approval mode or use another tool.`
                  : `Tool ${call.name} is unavailable after the approval mode changed. The next step lists the tools that are available now; retry only if it still appears.`,
              errorCode: 'TOOL_UNAVAILABLE',
            },
          }
        const { confirmEachCall } = tool
        if (confirmEachCall && (policy === 'scoped' || flight.restrictConfirmedTools))
          return {
            result: { content: 'Operator confirmation is required.', errorCode: 'TOOL_APPROVAL_UNAVAILABLE' },
          }
        const requiresApproval = reevaluated || tool.requiresApproval(policy)
        const current = reply?.revision === revision ? reply : undefined
        if (requiresApproval && !current) {
          if (!this.requestApproval)
            return {
              result: {
                errorCode: 'TOOL_APPROVAL_UNAVAILABLE',
                content: 'Human approval is required and no responder is attached.',
              },
            }
          const token = new AbortController()
          flight.pendingApproval = token
          return {
            ask: this.requestApproval,
            signal: AbortSignal.any([controller.signal, token.signal]),
            revoked: token.signal,
            info: Object.freeze({ policy, revision, confirmEachCall, reevaluated }),
          }
        }
        if (current && 'cause' in current) return { result: approvalFailure(current.cause) }
        if (current && current.decision !== 'allow' && current.decision !== 'deny')
          return {
            result: {
              errorCode: 'TOOL_APPROVAL_UNAVAILABLE',
              content: 'No valid approval decision was received.',
            },
          }
        const switched = revision !== start
        let implicitDispatch = false
        if (current || switched) {
          await this.commit({
            type: 'tool/approval',
            ...identity,
            decision: current ? current.decision : 'allow',
            ...(switched && { policy, source: current ? 'responder' : 'policy' }),
          })
          checkPending(false)
          if (current?.decision === 'deny') return { result: approvalDenied() }
        } else implicitDispatch = true
        current?.grant()
        const context = current ? current.context : { ...base, signal: controller.signal }
        if (opts.expectSafe && !tool.concurrencySafe(context)) return { deferred: true }
        if (implicitDispatch) flight.implicitDispatch = true
        return { launch: { run: this.guardedTool(flight, call.name, context, () => tool.execute(context)), context } }
      })
      if ('launch' in action) return { type: 'launch', ...action.launch }
      if ('result' in action) return { type: 'result', result: action.result }
      if ('deferred' in action) return { type: 'deferred' }

      const { ask, info, signal, revoked } = action
      let turnSignal = this.separateApprovalSignal
      const context = Object.freeze({
        ...base,
        get signal() {
          return !turnSignal || revoked.aborted ? signal : controller.signal
        },
      })
      try {
        const decision = await waitForApproval(signal, () => ask(call, context, tool!.effect, info, signal))
        reply = {
          revision: info.revision,
          decision,
          context,
          grant() {
            turnSignal = true
          },
        }
      } catch (cause) {
        reply = { revision: info.revision, cause }
      }
    }
  }

  private async settleParallelBody(
    flight: Flight,
    run: Promise<ToolOutput>,
  ): Promise<ParallelToolSettlement> {
    try {
      return { kind: 'result', result: await run }
    } catch (cause) {
      if (flight.controller.signal.aborted && cause === flight.controller.signal.reason)
        return { kind: 'cancelled' }
      return {
        kind: 'failure',
        failure: new TurnError(
          'tool',
          failureCode(cause, 'TOOL_FAILED'),
          this.journal.sessionId,
          flight.id,
          cause,
        ),
      }
    }
  }

  private async commitParallelOutcome(
    flight: Flight,
    request: number,
    call: ToolCall,
    settlement: ParallelToolSettlement,
  ): Promise<{ receipt?: Committed; unknownHold?: boolean; fatal?: boolean }> {
    const { id, start, controller } = flight
    if (settlement.kind === 'skipped' || settlement.kind === 'cancelled') {
      const fact: TurnFact = {
        type: 'tool/result',
        inputId: id,
        start,
        request,
        callId: call.id,
        content:
          settlement.kind === 'skipped'
            ? flight.interruptedBatch === request
              ? 'Skipped before dispatch after an uncertain tool result. Verify the earlier operation first.'
              : 'Skipped before dispatch because the turn stopped.'
            : 'Cancelled after dispatch; the tool returned no result.',
        errorCode: settlement.kind === 'skipped' ? 'TOOL_CANCELLED_BEFORE_DISPATCH' : 'TOOL_CANCELLED',
      }
      const receipt = await this.recordEffect(flight, fact)
      if (receipt) flight.effectRevision = receipt.revision
      return { receipt }
    }
    if (settlement.kind === 'failure') {
      const receipt = await this.recordEffect(flight, undefined, settlement.failure)
      return { receipt, fatal: true }
    }
    const result = settlement.result
    const recovered = flight.reconciled?.has(result)
    let fact: TurnFact | undefined
    let failure: TurnError | undefined
    let inline = false,
      outcomeUnknown = false
    let liveContext: string | undefined
    let staged: StagedPolicy | undefined
    try {
      inline = result.inline === true
      outcomeUnknown = result.outcomeUnknown === true
      try {
        if (!outcomeUnknown || recovered)
          staged = flight.batchObserver?.stage(request, call, (flight.entry?.direct ?? flight.tools).effectOf(call.name), result)
      } catch {
        staged = { stopCode: 'TOOL_BATCH_POLICY_FAILED', confirm: () => true }
      }
      const contextForModel = composeResultContext(result.modelContext, staged?.notice)
      if (!this.journal.supportsResultContext) liveContext = contextForModel
      const images =
        !outcomeUnknown && result.errorCode === undefined && result.images?.length
          ? inputImages(result.images)
          : undefined
      fact = {
        type: 'tool/result',
        inputId: id,
        start,
        request,
        callId: call.id,
        content: result.content,
        ...(this.journal.supportsResultContext &&
          contextForModel !== undefined && { modelContext: contextForModel }),
        ...(result.errorCode !== undefined && { errorCode: result.errorCode }),
        ...(outcomeUnknown && !isUnconfirmedToolCode(result.errorCode) && { outcomeUnknown: true as const }),
        ...(images && { images }),
      }
    } catch (cause) {
      if (!controller.signal.aborted || cause !== controller.signal.reason)
        failure = new TurnError('tool', failureCode(cause, 'TOOL_FAILED'), this.journal.sessionId, id, cause)
    }
    const receipt = await this.recordEffect(flight, fact, failure, outcomeUnknown && !recovered)
    if (receipt) flight.effectRevision = receipt.revision
    if (
      staged &&
      receipt?.fact.type === 'tool/result' &&
      this.flight === flight &&
      !controller.signal.aborted
    ) {
      try {
        if (!staged.confirm()) flight.policyStop = 'TOOL_BATCH_POLICY_FAILED'
        else {
          if (staged.stopCode) flight.policyStop = staged.stopCode
          if (staged.notice)
            this.notify({
              type: 'tool/notice',
              inputId: id,
              start,
              request,
              revision: receipt.revision,
              context: staged.notice,
            })
        }
      } catch {
        flight.policyStop = 'TOOL_BATCH_POLICY_FAILED'
      }
    }
    this.presentToolResult(flight, receipt, call, inline, liveContext, recovered)
    return {
      receipt,
      ...(outcomeUnknown && !recovered && !failure && { unknownHold: true }),
      ...(failure && { fatal: true }),
    }
  }

  /** Opt-in bounded rolling pool for one native batch. Approvals/admission and every
   * durable tool/request, approval and result stay in model order; only explicitly
   * attested safe read bodies overlap. Exclusive calls drain the pool and run alone. */
  private async runParallelToolBatch(
    flight: Flight,
    request: number,
    calls: readonly ToolCall[],
  ): Promise<Committed | undefined> {
    const { id, start, controller } = flight
    const max = this.maxParallelToolCalls
    const settled = new OrderedSettlements<ParallelToolSettlement>()
    const forceExclusive = new Set<number>()
    const pauseWaiters: (() => void)[] = []
    let nextAdmit = 0,
      nextCommit = 0,
      runningSafe = 0,
      launching = false,
      exclusiveIndex: number | undefined,
      exclusiveBodyRunning = false,
      paused = false,
      halt = false,
      finished = false
    let lastReceipt: Committed | undefined
    let wake = Promise.withResolvers<void>()
    let changed = false
    const notify = () => {
      changed = true
      const previous = wake
      wake = Promise.withResolvers<void>()
      previous.resolve()
    }
    const abortListener = () => {
      halt = true
      notify()
    }
    controller.signal.addEventListener('abort', abortListener, { once: true })
    const waiters = pauseWaiters
    const control = {
      running: () =>
        runningSafe > 0 || exclusiveBodyRunning || (launching && exclusiveIndex === undefined),
      pause: () => {
        paused = true
        notify()
        return new Promise<void>((resolve) => waiters.push(resolve))
      },
      resume: () => {
        paused = false
        notify()
      },
    }
    flight.parallelBatch = control
    const stopNew = () =>
      halt ||
      controller.signal.aborted ||
      flight.stopping === true ||
      flight.policyStop !== undefined ||
      this.flight !== flight ||
      this.fault !== undefined ||
      this.closed
    const bodyTasks = new Set<Promise<void>>()
    const drainBodies = async () => {
      while (bodyTasks.size) await Promise.allSettled([...bodyTasks])
    }
    const resolvePauseWaiters = () => {
      if (
        paused &&
        runningSafe === 0 &&
        !exclusiveBodyRunning &&
        !launching &&
        nextCommit === nextAdmit
      ) {
        while (waiters.length) waiters.shift()!()
      }
    }
    const attachBody = (index: number, safe: boolean, run: Promise<ToolOutput>) => {
      if (safe) runningSafe++
      else if (exclusiveIndex === index) exclusiveBodyRunning = true
      let task!: Promise<void>
      task = (async () => {
        try {
          const settlement = await this.settleParallelBody(flight, run)
          if (
            settlement.kind === 'failure' ||
            (settlement.kind === 'result' && settlement.result.outcomeUnknown === true)
          )
            halt = true
          settled.set(index, settlement)
        } catch (cause) {
          halt = true
          settled.set(index, {
            kind: 'failure',
            failure: new TurnError(
              'tool',
              failureCode(cause, 'TOOL_FAILED'),
              this.journal.sessionId,
              id,
              cause,
            ),
          })
        } finally {
          if (safe) runningSafe--
          else if (exclusiveIndex === index) exclusiveBodyRunning = false
          bodyTasks.delete(task)
          notify()
        }
      })()
      bodyTasks.add(task)
    }
    const failAdmission = (index: number, cause: unknown) => {
      nextAdmit = index + 1
      if (controller.signal.aborted && cause === controller.signal.reason)
        settled.set(index, { kind: 'skipped' })
      else {
        halt = true
        settled.set(index, {
          kind: 'failure',
          failure:
            cause instanceof TurnError && cause.component === 'tool'
              ? cause
              : new TurnError(
                  'tool',
                  failureCode(cause, 'TOOL_FAILED'),
                  this.journal.sessionId,
                  id,
                  cause,
                ),
        })
      }
    }
    const launchSafe = (index: number) => {
      launching = true
      void (async () => {
        try {
          if (stopNew() || paused) return
          const started = await this.startParallelTool(flight, request, calls[index]!, {
            ahead: index !== nextCommit,
            expectSafe: true,
          })
          if (started.type === 'deferred') {
            forceExclusive.add(index)
            return
          }
          nextAdmit = index + 1
          if (started.type === 'result') settled.set(index, { kind: 'result', result: started.result })
          else attachBody(index, true, started.run)
        } catch (cause) {
          failAdmission(index, cause)
        } finally {
          launching = false
          notify()
        }
      })()
    }
    const launchExclusive = (index: number) => {
      launching = true
      exclusiveIndex = index
      void (async () => {
        try {
          if (stopNew()) {
            nextAdmit = index + 1
            settled.set(index, { kind: 'skipped' })
            return
          }
          const started = await this.startParallelTool(flight, request, calls[index]!, {
            ahead: false,
            expectSafe: false,
          })
          if (started.type === 'deferred') {
            nextAdmit = index + 1
            halt = true
            settled.set(index, {
              kind: 'failure',
              failure: this.problem('TOOL_DISPATCH_DEFERRED', id),
            })
            return
          }
          nextAdmit = index + 1
          if (started.type === 'result') settled.set(index, { kind: 'result', result: started.result })
          else attachBody(index, false, started.run)
        } catch (cause) {
          failAdmission(index, cause)
        } finally {
          launching = false
          notify()
        }
      })()
    }
    try {
      for (;;) {
        if (finished) break
        if (controller.signal.aborted) halt = true
        resolvePauseWaiters()
        if (nextCommit === calls.length && settled.size === 0 && bodyTasks.size === 0) {
          if (paused && nextAdmit === calls.length) {
            if (changed) {
              changed = false
              continue
            }
            const waiting = wake
            await waiting.promise
            changed = false
            continue
          }
          finished = true
          break
        }
        if (stopNew() && !launching && nextAdmit < calls.length) {
          for (let index = nextAdmit; index < calls.length; index++)
            settled.set(index, { kind: 'skipped' })
          nextAdmit = calls.length
          continue
        }
        const head = settled.peek()
        if (head !== undefined) {
          const index = nextCommit
          settled.take()
          nextCommit++
          if (head.kind === 'failure') {
            if (!controller.signal.aborted) controller.abort(head.failure)
            await drainBodies()
            const outcome = await this.commitParallelOutcome(flight, request, calls[index]!, head)
            lastReceipt = outcome.receipt
            finished = true
            continue
          }
          const outcome = await this.commitParallelOutcome(flight, request, calls[index]!, head)
          if (outcome.receipt) lastReceipt = outcome.receipt
          if (exclusiveIndex === index) {
            exclusiveIndex = undefined
            exclusiveBodyRunning = false
          }
          if (outcome.unknownHold || outcome.fatal) {
            if (!controller.signal.aborted)
              controller.abort(
                outcome.unknownHold
                  ? this.problem('TURN_OUTCOME_UNKNOWN', id)
                  : this.problem('TOOL_FAILED', id),
              )
            await drainBodies()
            finished = true
            continue
          }
          notify()
          continue
        }
        if (!stopNew() && !paused && !launching && exclusiveIndex === undefined && nextAdmit < calls.length) {
          const index = nextAdmit
          const call = calls[index]!
          let prepared: ReturnType<SessionTools['prepare']>
          try {
            prepared = this.prepareTool(flight, call, flight.entry?.direct ?? flight.tools)
          } catch (cause) {
            halt = true
            failAdmission(index, cause)
            notify()
            continue
          }
          const approval = this.history.approval
          let safe = false
          if (prepared && approval && !forceExclusive.has(index)) {
            safe = mayOverlapTool({
              effect: prepared.effect,
              confirmEachCall: prepared.confirmEachCall,
              requiredApprovalPolicy: prepared.requiredApprovalPolicy,
              deferred: prepared.deferred,
              approvalRequired: prepared.requiresApproval(approval.policy),
              approvalUnchanged: approval.revision === start,
              registration: prepared.concurrencyRegistration,
              args: prepared.args,
              context: {
                sessionId: this.journal.sessionId,
                inputId: id,
                start,
                request,
                callId: call.id,
                liveAdmission: flight.liveAdmission,
                signal: controller.signal,
              },
            })
          }
          if (safe) {
            if (runningSafe < max) launchSafe(index)
          } else if (runningSafe === 0 && !exclusiveBodyRunning && nextCommit === index) {
            launchExclusive(index)
          }
        }
        if (changed) {
          changed = false
          continue
        }
        const waiting = wake
        await waiting.promise
        changed = false
      }
    } finally {
      controller.signal.removeEventListener('abort', abortListener)
      if (flight.parallelBatch === control) flight.parallelBatch = undefined
      while (waiters.length) waiters.shift()!()
      if (!finished) {
        if (!controller.signal.aborted) controller.abort()
        await drainBodies()
      }
    }
    return lastReceipt
  }

  /**
   * Host-only nested invocation opened by `SessionOptions.nestedToolCalls`. Each call resolves
   * the live registered session tool and traverses the same per-call policy as a top-level call
   * (approval mode/revision, required policy, per-call confirmation, approval responder). It
   * never writes top-level tool/request, tool/approval or tool/result facts: the outer tool owns
   * the durable exchange and may record structured nested evidence in its own result.
   */
  private nestedToolInvoker(
    flight: Flight,
    outerRequest: number,
    outerCallId: string,
  ): NonNullable<ToolContext['invokeNestedTool']> {
    const sessionId = this.journal.sessionId
    let unreconciled = false
    return async (call, options = {}) => {
      options.onDispatch?.('pending')
      const cancelled = (): ToolOutput => ({
        errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH', content: 'The operation was stopped before dispatch.',
      })
      const controller = flight.controller
      const inputId = flight.id
      const start = flight.start
      const unavailable = (): ToolOutput => ({
        errorCode: 'TOOL_UNAVAILABLE',
        content: 'This tool is not available in the current session.',
      })
      if (
        !this.nestedToolCalls ||
        (flight.entry && !flight.entry.names.has(call?.name)) ||
        typeof call?.name !== 'string' ||
        !/^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(call.name) ||
        typeof call.id !== 'string' ||
        call.id.length === 0 ||
        call.id.length > 160 ||
        typeof call.argumentsJson !== 'string'
      )
        return unavailable()
      if (options.signal !== undefined && !(options.signal instanceof AbortSignal))
        return { errorCode: 'TOOL_INVALID_ARGUMENTS', content: 'The nested tool signal is invalid.' }
      try {
        toolArguments(call.argumentsJson)
      } catch {
        return { errorCode: 'TOOL_INVALID_ARGUMENTS', content: 'The nested tool arguments are invalid.' }
      }
      const normalized: ToolCall = Object.freeze({ id: call.id, name: call.name, argumentsJson: call.argumentsJson })
      const combined = options.signal
        ? AbortSignal.any([controller.signal, options.signal])
        : controller.signal
      const usable = () =>
        this.nestedToolCalls &&
        !this.closed &&
        !this.fault &&
        this.flight === flight &&
        this.history.active === inputId &&
        !flight.stopping &&
        !controller.signal.aborted &&
        !combined.aborted
      if (!usable()) return cancelled()
      let prepared: ReturnType<SessionTools['prepare']>
      try {
        prepared = this.prepareTool(flight, normalized, flight.tools)
      } catch {
        return { errorCode: 'TOOL_INVALID_ARGUMENTS', content: 'The nested tool arguments are invalid.' }
      }
      if (!prepared) return unavailable()
      let reply: { revision: number; token: AbortController; context: ToolContext; decision?: 'allow' | 'deny'; cause?: unknown } | undefined
      // Only this nested question was revoked. Keep it on the human path
      // through further switches without affecting a fresh sibling.
      let reevaluated = false
      for (;;) {
        const action = await this.serial<NestedAction>(async () => {
          if (reply) flight.pendingNestedApprovals?.delete(reply.token)
          if (!usable()) return { result: cancelled() }
          if (this.userRedirected(flight, outerRequest)) return { result: this.redirectedResult() }
          if (unreconciled && prepared.effect !== 'read') return { result: {
            errorCode: 'TOOL_EFFECT_UNRESOLVED', content: 'An earlier operation has no confirmed result. Verify it before retrying.',
          } }
          const blocked = this.withheld(flight, outerRequest, normalized.name, prepared, true)
          if (blocked) return { result: blocked }
          const approval = this.history.approval
          if (!approval) return { result: unavailable() }
          const { policy, revision } = approval
          const required = prepared.requiredApprovalPolicy
          if (
            required !== undefined &&
            (flight.issuedApprovalRevision !== revision || required !== policy)
          )
            return {
              result: {
                errorCode: 'TOOL_UNAVAILABLE',
                content:
                  required !== policy
                    ? `Tool ${normalized.name} requires the "${required}" approval mode, but the current mode is "${policy}".`
                    : `Tool ${normalized.name} is unavailable after the approval mode changed.`,
              },
            }
          const { confirmEachCall } = prepared
          if (confirmEachCall && (policy === 'scoped' || flight.restrictConfirmedTools))
            return {
              result: {
                errorCode: 'TOOL_APPROVAL_UNAVAILABLE',
                content: 'Operator confirmation is required.',
              },
            }
          const current = reply?.revision === revision ? reply : undefined
          if (reply && !current) reevaluated = true
          if ((reevaluated || prepared.requiresApproval(policy)) && !current) {
            if (!this.requestApproval)
              return {
                result: {
                  errorCode: 'TOOL_APPROVAL_UNAVAILABLE',
                  content: 'Human approval is required and no responder is attached.',
                },
              }
            const token = new AbortController()
            ;(flight.pendingNestedApprovals ??= new Set()).add(token)
            return {
              ask: this.requestApproval,
              info: Object.freeze({ policy, revision, confirmEachCall, reevaluated }),
              signal: AbortSignal.any([combined, token.signal]),
              token,
            }
          }
          if (current && 'cause' in current) return { result: approvalFailure(current.cause) }
          if (current && current.decision !== 'allow' && current.decision !== 'deny')
            return {
              result: {
                errorCode: 'TOOL_APPROVAL_UNAVAILABLE',
                content: 'No valid approval decision was received.',
              },
            }
          if (current?.decision === 'deny') return { result: approvalDenied() }
          // The host may bind a one-use decision to the exact context
          // object. Only reuse it while the approval revision still matches.
          const context: ToolContext = current?.context ?? Object.freeze({
            sessionId,
            inputId,
            start,
            request: outerRequest,
            callId: normalized.id,
            liveAdmission: flight.liveAdmission,
            signal: combined,
            nestedCall: true,
            ...(flight.entry && { turnSignal: controller.signal }),
            outerCallId,
          })
          return { result: this.guardedTool(flight, normalized.name, context, () => {
            options.onDispatch?.('started')
            return prepared.execute(context)
          }) }
        })
        if ('result' in action) {
          try {
            const result = await action.result
            // A host without a recovery policy cannot establish independence
            // between writes. Reads remain available to inspect the first one.
            if (result.outcomeUnknown && prepared.effect !== 'read' && flight.interruptedBatch !== outerRequest)
              unreconciled = true
            return result
          } catch (cause) {
            if (!combined.aborted) throw cause
            return { errorCode: 'TOOL_CANCELLED', content: 'Tool call was cancelled.' }
          }
        }
        const { ask, info, signal, token } = action
        const context: ToolContext = Object.freeze({
          sessionId,
          inputId,
          start,
          request: outerRequest,
          callId: normalized.id,
          liveAdmission: flight.liveAdmission,
          signal,
          nestedCall: true,
          ...(flight.entry && { turnSignal: controller.signal }),
          outerCallId,
        })
        try {
          const decision = await waitForApproval(signal, () =>
            ask(normalized, context, prepared.effect, info, signal),
          )
          reply = { revision: info.revision, decision, context, token }
        } catch (cause) {
          reply = { revision: info.revision, cause, context, token }
        }
      }
    }
  }

  private async dispatchTool(flight: Flight, request: number, call: ToolCall): Promise<ToolOutput> {
    const { id: inputId, start, controller } = flight
    const identity = { inputId, start, request, callId: call.id }
    const base = {
      sessionId: this.journal.sessionId,
      ...identity,
      liveAdmission: flight.liveAdmission,
      ...(flight.entry && { toolEntry: true as const, turnSignal: controller.signal }),
      ...(this.nestedToolCalls && { invokeNestedTool: this.nestedToolInvoker(flight, request, call.id) }),
    }
    const tool = this.prepareTool(flight, call, flight.entry?.direct ?? flight.tools)
    let reply: ApprovalReply | undefined
    const checkPending = () => {
      this.checkDispatch(flight)
      const next = this.history.nextTool()
      if (next?.request !== request || next.call.id !== call.id)
        throw this.fence('EFFECT_SUPERSEDED', Error('The pending tool changed before dispatch'), inputId)
      return next
    }
    for (;;) {
      // A switch and an issue share one queue. Only receipt writes can suspend it.
      const action = await this.serial<Dispatch>(async () => {
        const { reevaluated } = checkPending()
        if (reply) flight.pendingApproval = undefined
        if (this.userRedirected(flight, request)) return { result: this.redirectedResult() }
        const blocked = this.withheld(flight, request, call.name, tool)
        if (blocked) return { result: blocked }
        const { policy, revision } = this.history.approval!
        const required = tool?.requiredApprovalPolicy
        // A step cannot borrow a later grant. A revoked policy-specific question
        // crossed a mismatch even if the host already switched back.
        if (
          !tool ||
          (required !== undefined &&
            (flight.issuedApprovalRevision !== revision || required !== policy || reevaluated))
        )
          return {
            result: {
              // Say why the tool is missing so the model asks the operator to
              // change the approval mode instead of reporting a broken tool.
              content: !tool
                ? 'This tool is not available in the current session.'
                : required !== undefined && required !== policy
                  ? `Tool ${call.name} requires the "${required}" approval mode, but the current mode is "${policy}". Ask the operator to switch the approval mode or use another tool.`
                  : `Tool ${call.name} is unavailable after the approval mode changed. The next step lists the tools that are available now; retry only if it still appears.`,
              errorCode: 'TOOL_UNAVAILABLE',
            },
          }
        const { confirmEachCall } = tool
        if (confirmEachCall && (policy === 'scoped' || flight.restrictConfirmedTools))
          return {
            result: { content: 'Operator confirmation is required.', errorCode: 'TOOL_APPROVAL_UNAVAILABLE' },
          }
        const requiresApproval = reevaluated || tool.requiresApproval(policy)
        const current = reply?.revision === revision ? reply : undefined
        if (requiresApproval && !current) {
          if (!this.requestApproval)
            return {
              result: {
                errorCode: 'TOOL_APPROVAL_UNAVAILABLE',
                content: 'Human approval is required and no responder is attached.',
              },
            }
          const token = new AbortController()
          flight.pendingApproval = token
          return {
            ask: this.requestApproval,
            signal: AbortSignal.any([controller.signal, token.signal]),
            revoked: token.signal,
            info: Object.freeze({ policy, revision, confirmEachCall, reevaluated }),
          }
        }
        if (current && 'cause' in current) return { result: approvalFailure(current.cause) }
        if (current && current.decision !== 'allow' && current.decision !== 'deny')
          return {
            result: {
              errorCode: 'TOOL_APPROVAL_UNAVAILABLE',
              content: 'No valid approval decision was received.',
            },
          }
        const switched = revision !== start
        if (current || switched) {
          await this.commit({
            type: 'tool/approval',
            ...identity,
            decision: current ? current.decision : 'allow',
            ...(switched && { policy, source: current ? 'responder' : 'policy' }),
          })
          checkPending()
          if (current?.decision === 'deny') return { result: approvalDenied() }
        } else flight.implicitDispatch = true
        current?.grant()
        const context = current ? current.context : { ...base, signal: controller.signal }
        // Box the promise so a running tool never occupies the serial queue.
        return { result: this.guardedTool(flight, call.name, context, () => tool.execute(context)) }
      })
      if ('result' in action) return action.result

      // A successful grant and execution share both the context and the turn
      // signal. Only the pending question observes the separate revocation.
      const { ask, info, signal, revoked } = action
      let turnSignal = this.separateApprovalSignal
      const context = Object.freeze({
        ...base,
        get signal() {
          return !turnSignal || revoked.aborted ? signal : controller.signal
        },
      })
      try {
        const decision = await waitForApproval(signal, () => ask(call, context, tool!.effect, info, signal))
        reply = {
          revision: info.revision,
          decision,
          context,
          grant() {
            turnSignal = true
          },
        }
      } catch (cause) {
        reply = { revision: info.revision, cause }
      }
    }
  }

  private async executeTool(flight: Flight, request: number, call: ToolCall): Promise<Committed | undefined> {
    let recovered = false
    const { id, start, controller } = flight
    let fact: TurnFact | undefined
    let failure: TurnError | undefined
    let inline = false,
      outcomeUnknown = false
    let liveContext: string | undefined
    let staged: StagedPolicy | undefined
    try {
      const result = await this.dispatchTool(flight, request, call)
      recovered = flight.reconciled?.has(result) === true
      inline = result.inline === true
      // A service can acknowledge cancellation during preparation, before
      // dispatching an operation. Keep the original stop-only journal in that case.
      if (result.errorCode === 'TOOL_CANCELLED_BEFORE_DISPATCH' && result.outcomeUnknown !== true)
        controller.signal.throwIfAborted()
      outcomeUnknown = result.outcomeUnknown === true
      try {
        if (!outcomeUnknown || recovered)
          staged = flight.batchObserver?.stage(request, call, (flight.entry?.direct ?? flight.tools).effectOf(call.name), result)
      } catch {
        staged = { stopCode: 'TOOL_BATCH_POLICY_FAILED', confirm: () => true }
      }
      const contextForModel = composeResultContext(result.modelContext, staged?.notice)
      if (!this.journal.supportsResultContext) liveContext = contextForModel
      // Provider-generated refusals and unconfirmed outcomes cannot carry images.
      // The executing tool's validated references are copied only for a confirmed success.
      const images =
        !outcomeUnknown && result.errorCode === undefined && result.images?.length
          ? inputImages(result.images)
          : undefined
      fact = {
        type: 'tool/result',
        inputId: id,
        start,
        request,
        callId: call.id,
        content: result.content,
        ...(this.journal.supportsResultContext &&
          contextForModel !== undefined && { modelContext: contextForModel }),
        ...(result.errorCode !== undefined && { errorCode: result.errorCode }),
        ...(outcomeUnknown && !isUnconfirmedToolCode(result.errorCode) && { outcomeUnknown: true as const }),
        ...(images && { images }),
      }
    } catch (cause) {
      if (!controller.signal.aborted || cause !== controller.signal.reason)
        failure = new TurnError('tool', failureCode(cause, 'TOOL_FAILED'), this.journal.sessionId, id, cause)
    }
    const receipt = await this.recordEffect(flight, fact, failure, outcomeUnknown && !recovered)
    if (
      staged &&
      receipt?.fact.type === 'tool/result' &&
      this.flight === flight &&
      !controller.signal.aborted
    ) {
      try {
        if (!staged.confirm()) flight.policyStop = 'TOOL_BATCH_POLICY_FAILED'
        else {
          if (staged.stopCode) flight.policyStop = staged.stopCode
          if (staged.notice)
            this.notify({
              type: 'tool/notice',
              inputId: id,
              start,
              request,
              revision: receipt.revision,
              context: staged.notice,
            })
        }
      } catch {
        flight.policyStop = 'TOOL_BATCH_POLICY_FAILED'
      }
    }
    this.presentToolResult(flight, receipt, call, inline, liveContext, recovered)
    return receipt
  }

  private recordEffect(
    flight: Flight,
    fact?: TurnFact,
    failure?: TurnError,
    outcomeUnknown = false,
  ): Promise<Committed | undefined> {
    return this.serial(() => this.finishEffect(flight, fact, failure, outcomeUnknown))
  }
  /** Called inside the session's serial queue. A pending steer and an optional policy stop have one ordering. */
  private async finishEffect(
    flight: Flight,
    fact?: TurnFact,
    failure?: TurnError,
    outcomeUnknown = false,
  ): Promise<Committed | undefined> {
    if (this.fault || this.flight !== flight || (this.closed && fact?.type !== 'tool/result')) {
      if (failure) throw failure
      return
    }
    const inputId = flight.id,
      start = flight.start
    flight.implicitDispatch = false
    if (this.history.active !== inputId || this.history.effectRevision !== flight.effectRevision)
      throw this.fence(
        'EFFECT_SUPERSEDED',
        new Error('The step changed while an effect was running'),
        inputId,
      )
    if (outcomeUnknown && !failure && fact?.type === 'tool/result') {
      // Record the diagnostic and relinquish this claimant. An active start without a terminal
      // receipt is the same durable hold enforced after a cold reopen; no sibling is dispatched.
      await this.commit(fact, this.closed ? flight : undefined)
      this.flight = undefined
      const issue = this.problem('TURN_OUTCOME_UNKNOWN', inputId)
      flight.controller.abort(issue)
      this.rejectWaiters(issue)
      this.notify({ type: 'fault', error: issue })
      return
    }
    // Count only issued batches. A complete response overtaken by a
    // committed human instruction still needs its paired result records.
    const skipBatch = fact?.type === 'tool/request' && this.yieldSampling && this.humanSteerPending()
    if (fact?.type === 'tool/request' && !skipBatch && !flight.controller.signal.aborted) {
      const limit = flight.tools.limit
      if (limit !== undefined && fact.calls.length > limit - flight.toolCount)
        failure = this.problem('TOOL_CALL_LIMIT', flight.id)
      else if (limit !== undefined) flight.toolCount += fact.calls.length
    }
    if (failure) {
      this.notify({ type: 'fault', error: failure })
      fact = {
        type: 'turn/failed',
        inputId,
        start,
        code: failure.code,
        ...(this.journal.supportsToolFacts &&
        (failure.component === 'tool' || failure.component === 'session')
          ? { component: failure.component }
          : {}),
      }
    } else if (flight.controller.signal.aborted && fact?.type !== 'tool/result')
      fact = { type: 'turn/stopped', inputId, start, ...(flight.stopSource && { stopSource: flight.stopSource }) }
    else if (fact?.type === 'turn/end') {
      const steerIds = this.history.pendingSteerIds()
      if (steerIds.length) {
        fact = {
          type: 'steer/applied',
          inputId,
          start,
          after: flight.effectRevision,
          steerIds,
          priorAnswer: fact.answer,
        }
        // That native response completed. The next user message starts a new native exchange.
        flight.continuation = undefined
      }
    }
    if (!fact) throw this.problem('MISSING_EFFECT_OUTCOME', inputId)
    let continues = false
    try {
      const receipt = await this.commit(fact, this.closed ? flight : undefined)
      if (skipBatch && fact.type === 'tool/request') flight.redirectedBatch = receipt.revision
      continues =
        !this.closed &&
        (fact.type === 'tool/request' || fact.type === 'tool/result' || fact.type === 'steer/applied')
      return receipt
    } finally {
      if (!continues && this.flight === flight) this.flight = undefined
    }
  }

  close(): Promise<void> {
    if (!this.closing) {
      this.closed = true
      const active = this.flight
      const unissued = this.claiming ?? (active && !active.providerStarted ? active.id : undefined)
      const sides = [...this.asideRuns.values()]
      this.closing = Promise.resolve()
        .then(async () => {
          const results = await Promise.allSettled([
            this.tail,
            active?.done,
            ...sides.map((side) => side.done),
          ])
          if (this.flight === active) this.flight = undefined
          const failures = results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : []))
          // The mailbox tail is only a barrier. Preserve a failed claim/stop
          // receipt, including when the listeners have already detached. If the
          // original claim succeeded but never dispatched, this writer alone can
          // settle it before releasing the log. Never touch a replayed claim.
          if (unissued !== undefined) {
            const input = this.history.input(unissued)
            if (this.fault) {
              if (!failures.includes(this.fault)) failures.push(this.fault)
            } else if (input?.status === 'started' && input.start !== undefined) {
              try {
                await this.appendFact({ type: 'turn/stopped', inputId: unissued, start: input.start })
              } catch (cause) {
                failures.push(cause)
              }
            }
          }
          try {
            this.unsubscribe?.()
            this.unsubscribe = undefined
          } catch (cause) {
            failures.push(new TurnError('journal', 'DETACH_FAILED', this.journal.sessionId, undefined, cause))
          }
          if (failures.length === 1) throw failures[0]
          if (failures.length) throw new AggregateError(failures, 'Text session shutdown failed')
        })
        .catch((cause) => {
          // A failed detach retains the original subscription for an explicit close retry.
          if (this.unsubscribe) this.closing = undefined
          throw cause
        })
      this.listeners.clear()
      this.freshAdmissions.clear()
      this.rejectWaiters(this.problem('SESSION_CLOSED'))
      if (active) abortTurn(active, 'shutdown')
      for (const side of sides) side.controller.abort()
    }
    return this.closing
  }
}

export async function openTextSession(
  journal: TurnJournal,
  model: TextModel,
  options: SessionOptions = {},
): Promise<TextSession> {
  if (typeof model?.generate !== 'function')
    throw new TurnError('session', 'INVALID_MODEL_PORT', journal.sessionId)
  return new Session(journal, model, options).connect()
}

/** Explicit recovery with the original writer. Queued inputs are left for the next executing host. */
export async function acknowledgeInterruptedTurn(
  journal: TurnJournal,
  inputId: string,
  start: number,
): Promise<InputState> {
  return recoverInput(journal, (session) => session.acknowledgeInterruption(inputId, start))
}

/** Supply the admission revision to require a new cancellation of that exact queued input. */
export async function cancelQueuedInput(journal: TurnJournal, inputId: string, admitted?: number): Promise<InputState> {
  return recoverInput(journal, (session) =>
    admitted === undefined ? session.cancel(inputId) : session.cancelQueuedInput(inputId, admitted))
}

async function recoverInput(
  journal: TurnJournal,
  operation: (session: TextSession) => Promise<InputState>,
): Promise<InputState> {
  const session = await new Session(journal, undefined, {}).connect()
  let primary: unknown,
    failed = false
  try {
    return await operation(session)
  } catch (cause) {
    failed = true
    primary = cause
    throw cause
  } finally {
    try {
      await session.close()
    } catch (cleanup) {
      if (failed)
        throw new AggregateError([primary, cleanup], 'Input recovery and cleanup failed', {
          cause: primary,
        })
      throw cleanup
    }
  }
}
