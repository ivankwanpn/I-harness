/**
 * Pure host-side run coordinator. It is transport- and runtime-agnostic:
 * callers deliver already-decoded guest frames and send host frames themselves.
 * Every concrete call is authorized and dispatched through host callbacks.
 */
import {
  PtcValidationError,
  cloneJsonValue,
  isPlainJsonRecord,
  isWellFormedUnicode,
  parseJsonValue,
  type PtcJsonObject,
  type PtcJsonValue,
} from './json.ts'
import {
  isCanonicalCallId,
  isCanonicalReason,
  isCanonicalRunId,
  isHostToolCode,
  mergeLimits,
  parseGuestFrame,
  type PtcCallResultFrame,
  type PtcCancelFrame,
  type PtcErrorInfo,
  type PtcGuestToHostFrame,
  type PtcLimits,
  type PtcLimitsOverrides,
  type PtcRevokeFrame,
  type PtcToolErrorCode,
  type PtcToolErrorInfo,
} from './protocol.ts'
import {
  parseToolDescriptors,
  validateToolArguments,
  validateToolOutput,
  type PtcToolDescriptor,
  type PtcToolEffect,
} from './tool.ts'

export interface PtcCallRequest {
  readonly runId: string
  readonly callId: string
  readonly tool: string
  /** Validated, frozen arguments for this one call. */
  readonly args: PtcJsonObject
  /** Trusted descriptor including host-only effect and concurrencySafe metadata. */
  readonly descriptor: PtcToolDescriptor
}

export type PtcAuthorizeDecision = 'allow' | 'deny'

/** Explicit host adapter failure. Never infer trusted codes from guest text or incidental exceptions. */
export class PtcHostToolError extends Error {
  readonly toolCode: string
  readonly ptcPolicyDenied: boolean

  constructor(toolCode: string, message: string, denied = false) {
    super(message)
    if (!isHostToolCode(toolCode)) throw new PtcValidationError('INVALID_VALUE', 'invalid host tool code')
    this.toolCode = toolCode
    this.ptcPolicyDenied = denied
  }
}
export type MaybePromise<T> = T | Promise<T>

export interface PtcRunBrokerOptions {
  readonly runId: string
  /** Trusted concrete tool descriptors available to this run. */
  readonly tools: readonly PtcToolDescriptor[]
  readonly limits?: PtcLimitsOverrides
  /** Per-call policy decision. A rejected promise is treated as a host failure, never as allow. */
  readonly authorize: (
    request: PtcCallRequest,
    signal: AbortSignal,
  ) => MaybePromise<PtcAuthorizeDecision>
  /** Executes the exact authorized tool call; the returned value is validated and copied. */
  readonly execute: (request: PtcCallRequest, signal: AbortSignal) => MaybePromise<PtcJsonValue>
}

export type PtcCallStatus = 'pending' | 'submitted' | 'settled' | 'abandoned'

export type PtcCallOutcome =
  | { readonly kind: 'success'; readonly value: PtcJsonValue }
  | { readonly kind: 'error'; readonly error: PtcToolErrorInfo }
  | { readonly kind: 'denied' }
  /** The handler was dispatched and its rejection followed cancellation. Side effects are not rolled back. */
  | { readonly kind: 'cancelled'; readonly reason: string }
  /** The host stopped waiting. `dispatched: true` means the handler may still be running; its result is unknown. */
  | { readonly kind: 'abandoned'; readonly dispatched: boolean; readonly reason: string }

export interface PtcCallRecord {
  readonly callId: string
  readonly tool: string
  readonly args: PtcJsonObject
  readonly effect: PtcToolEffect
  readonly concurrencySafe: boolean
  readonly status: PtcCallStatus
  readonly dispatched: boolean
  readonly outcome: PtcCallOutcome | null
  /** True if a handler resolved/rejected after the host had already abandoned it. */
  readonly ignoredSettlement: boolean
}

export interface PtcRunResultBase {
  readonly protocol: 1
  readonly runId: string
  readonly calls: readonly PtcCallRecord[]
  /** True when at least one dispatched call was abandoned without a known result. */
  readonly partial: boolean
}

export type PtcRunResult =
  | (PtcRunResultBase & { readonly status: 'completed'; readonly value: PtcJsonValue })
  | (PtcRunResultBase & { readonly status: 'failed'; readonly error: PtcErrorInfo })
  | (PtcRunResultBase & { readonly status: 'cancelled'; readonly reason: string })

export interface PtcGuestCallAccepted {
  readonly kind: 'call-accepted'
  readonly callId: string
  /**
   * Authoritative call-result once known. Resolves null when the call was
   * abandoned without a result (pending cancellation, or in-flight force abandon).
   */
  readonly response: Promise<PtcCallResultFrame | null>
}

export type PtcRejectedCallCode = PtcToolErrorCode | 'invalid-frame' | 'already-ready'

export interface PtcGuestFrameRejected {
  readonly kind: 'rejected'
  readonly code: PtcRejectedCallCode
  readonly message: string
  readonly callId: string | null
  /** Error call-result suitable for replying when the run is still open; null otherwise. */
  readonly reply: PtcCallResultFrame | null
}

export type PtcGuestFrameReceipt =
  | { readonly kind: 'ready' }
  | { readonly kind: 'complete'; readonly result: Promise<PtcRunResult> }
  | { readonly kind: 'fail'; readonly result: Promise<PtcRunResult> }
  | PtcGuestCallAccepted
  | PtcGuestFrameRejected

interface MutableRecord {
  readonly callId: string
  readonly tool: string
  readonly args: PtcJsonObject
  readonly descriptor: PtcToolDescriptor
  readonly request: PtcCallRequest
  status: PtcCallStatus
  dispatched: boolean
  outcome: PtcCallOutcome | null
  ignoredSettlement: boolean
  abortReason: string | null
  readonly controller: AbortController
  readonly response: Promise<PtcCallResultFrame | null>
  readonly resolveResponse: (frame: PtcCallResultFrame | null) => void
}

type GuestOutcome =
  | { readonly kind: 'completed'; readonly value: PtcJsonValue }
  | { readonly kind: 'failed'; readonly error: PtcErrorInfo }
  | { readonly kind: 'cancelled'; readonly reason: string }

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

function deepFreezeJson(value: PtcJsonValue): PtcJsonValue {
  if (typeof value !== 'object' || value === null) return value
  for (const child of Object.values(value)) deepFreezeJson(child as PtcJsonValue)
  return Object.freeze(value)
}

function boundedMessage(error: unknown, fallback: string, maxLength: number): string {
  if (error instanceof Error && typeof error.message === 'string') {
    const message = error.message
    if (message.length > 0 && message.length <= maxLength && isWellFormedUnicode(message)) return message
  }
  return fallback
}

function safeText(message: string, fallback: string, maxLength: number): string {
  if (message.length > 0 && message.length <= maxLength && isWellFormedUnicode(message)) return message
  return fallback
}

export class PtcRunBroker {
  readonly runId: string
  readonly limits: PtcLimits
  private readonly descriptors: ReadonlyMap<string, PtcToolDescriptor>
  private readonly authorize: PtcRunBrokerOptions['authorize']
  private readonly execute: PtcRunBrokerOptions['execute']
  private readonly recordsById = new Map<string, MutableRecord>()
  private readonly order: string[] = []
  private phase: 'open' | 'closing' | 'closed' = 'open'
  private readySeen = false
  private guestOutcome: GuestOutcome | null = null
  private readonly resultDeferred = deferred<PtcRunResult>()
  private finalResult: PtcRunResult | null = null

  constructor(options: PtcRunBrokerOptions) {
    if (!isPlainJsonRecord(options)) throw new PtcValidationError('INVALID_FRAME', 'broker options must be a plain object')
    if (!isCanonicalRunId(options.runId)) {
      throw new PtcValidationError('INVALID_NAME', 'runId must be a canonical identifier')
    }
    if (typeof options.authorize !== 'function' || typeof options.execute !== 'function') {
      throw new PtcValidationError('INVALID_FRAME', 'authorize and execute callbacks are required')
    }
    this.runId = options.runId
    this.limits = mergeLimits(options.limits)
    this.authorize = options.authorize
    this.execute = options.execute
    const descriptors = parseToolDescriptors(options.tools)
    this.descriptors = new Map(descriptors.map((descriptor) => [descriptor.name, descriptor]))
  }

  /** Promise of the one terminal run result; resolves after all admitted calls reach a terminal record. */
  result(): Promise<PtcRunResult> {
    return this.resultDeferred.promise
  }

  /** Current phase; `closing` means admission is closed while calls are draining. */
  get state(): 'open' | 'closing' | 'closed' {
    return this.phase
  }

  /** Immutable snapshots of all admitted call records in admission order. */
  records(): readonly PtcCallRecord[] {
    return Object.freeze(this.order.map((callId) => this.snapshot(this.recordsById.get(callId)!)))
  }

  private snapshot(record: MutableRecord): PtcCallRecord {
    const outcome =
      record.outcome === null
        ? null
        : (cloneJsonValue(record.outcome, this.limits, false) as unknown as PtcCallOutcome)
    return Object.freeze({
      callId: record.callId,
      tool: record.tool,
      args: cloneJsonValue(record.args, this.limits, false) as PtcJsonObject,
      effect: record.descriptor.effect,
      concurrencySafe: record.descriptor.concurrencySafe,
      status: record.status,
      dispatched: record.dispatched,
      outcome,
      ignoredSettlement: record.ignoredSettlement,
    })
  }

  private errorFrame(callId: string, code: PtcToolErrorCode, message: string, toolCode?: string): PtcCallResultFrame {
    return Object.freeze({
      protocol: 1,
      type: 'call-result',
      callId,
      status: 'error',
      error: Object.freeze({
        code, message: safeText(message, 'Tool call failed.', this.limits.maxStructuredStringLength),
        ...(toolCode && toolCode.length <= this.limits.maxStructuredStringLength && { toolCode }),
      }),
    })
  }

  private rejectCall(
    code: PtcRejectedCallCode,
    message: string,
    callId: string | null,
  ): PtcGuestFrameRejected {
    const reply =
      callId !== null && (code === 'unknown-tool' || code === 'invalid-arguments' || code === 'call-limit' || code === 'duplicate-call-id' || code === 'run-closed')
        ? this.errorFrame(callId, code, message)
        : null
    return Object.freeze({ kind: 'rejected', code, message, callId, reply })
  }

  /**
   * Accept one untrusted guest->host frame. Never throws for malformed wire
   * data; structural failures become a rejected receipt. No callbacks run for
   * invalid, excess, duplicate, unknown-tool or post-close calls.
   */
  receiveGuestFrame(input: unknown): PtcGuestFrameReceipt {
    let frame: PtcGuestToHostFrame
    try {
      frame = parseGuestFrame(input, { limits: this.limits })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'invalid guest frame'
      return this.rejectCall('invalid-frame', message, null)
    }
    if (frame.type === 'ready') {
      if (this.phase !== 'open') return this.rejectCall('run-closed', 'run is closed', null)
      if (this.readySeen) return this.rejectCall('already-ready', 'ready was already received', null)
      this.readySeen = true
      return Object.freeze({ kind: 'ready' })
    }
    if (frame.type === 'complete' || frame.type === 'fail') {
      if (this.phase !== 'open') {
        return this.rejectCall('run-closed', 'run is closed', null)
      }
      this.phase = 'closing'
      this.guestOutcome =
        frame.type === 'complete'
          ? {
              kind: 'completed',
              value: cloneJsonValue(frame.value, this.limits, true),
            }
          : { kind: 'failed', error: { code: frame.error.code, message: frame.error.message } }
      this.checkSettled()
      return Object.freeze({ kind: frame.type, result: this.resultDeferred.promise })
    }
    // frame.type === 'call'
    const callId = frame.callId
    if (this.phase !== 'open') return this.rejectCall('run-closed', 'run is closed', callId)
    if (this.recordsById.has(callId)) {
      return this.rejectCall('duplicate-call-id', 'callId was already used in this run', callId)
    }
    const descriptor = this.descriptors.get(frame.tool)
    if (descriptor === undefined) {
      return this.rejectCall('unknown-tool', `unknown tool: ${frame.tool}`, callId)
    }
    let args: PtcJsonObject
    try {
      args = validateToolArguments(
        descriptor,
        frame.args === undefined ? (Object.create(null) as PtcJsonObject) : frame.args,
        this.limits,
      )
    } catch (error) {
      const message = boundedMessage(error, 'tool arguments are invalid', this.limits.maxStructuredStringLength)
      return this.rejectCall('invalid-arguments', message, callId)
    }
    if (this.order.length >= this.limits.maxCalls) {
      return this.rejectCall('call-limit', 'maxCalls was reached for this run', callId)
    }
    deepFreezeJson(args)
    const request: PtcCallRequest = Object.freeze({
      runId: this.runId,
      callId,
      tool: descriptor.name,
      args,
      descriptor,
    })
    const reply = deferred<PtcCallResultFrame | null>()
    const record: MutableRecord = {
      callId,
      tool: descriptor.name,
      args,
      descriptor,
      request,
      status: 'pending',
      dispatched: false,
      outcome: null,
      ignoredSettlement: false,
      abortReason: null,
      controller: new AbortController(),
      response: reply.promise,
      resolveResponse: reply.resolve,
    }
    this.recordsById.set(callId, record)
    this.order.push(callId)
    void this.processCall(record)
    return Object.freeze({ kind: 'call-accepted', callId, response: reply.promise })
  }

  private async processCall(record: MutableRecord): Promise<void> {
    let decision: unknown
    try {
      decision = await this.authorize(record.request, record.controller.signal)
    } catch (error) {
      if (record.status !== 'pending') return
      this.settleError(
        record,
        'authorization-failed',
        boundedMessage(error, 'Authorization failed.', this.limits.maxStructuredStringLength),
      )
      return
    }
    if (record.status !== 'pending') return
    if (record.controller.signal.aborted) {
      this.abandon(record, record.abortReason ?? 'cancelled', false)
      return
    }
    if (decision !== 'allow') {
      if (decision === 'deny') this.settle(record, { kind: 'denied' })
      else this.settleError(record, 'authorization-failed', 'Authorization returned an invalid decision.')
      return
    }
    record.status = 'submitted'
    record.dispatched = true
    let value: unknown
    try {
      value = await this.execute(record.request, record.controller.signal)
    } catch (error) {
      if (record.status !== 'submitted') {
        record.ignoredSettlement = true
        return
      }
      // Explicit host-policy denial signalled by an adapter after its own
      // per-call authorization pass. It is a denial, not a tool failure.
      const toolCode = error instanceof PtcHostToolError ? error.toolCode : undefined
      if (
        error !== null &&
        typeof error === 'object' &&
        (error as { readonly ptcPolicyDenied?: unknown }).ptcPolicyDenied === true
      ) {
        this.settle(record, { kind: 'denied' }, toolCode)
        return
      }
      if (record.controller.signal.aborted) {
        this.settle(record, { kind: 'cancelled', reason: record.abortReason ?? 'cancelled' })
      } else {
        this.settleError(
          record,
          'tool-error',
          boundedMessage(error, 'Tool execution failed.', this.limits.maxStructuredStringLength),
          toolCode,
        )
      }
      return
    }
    if (record.status !== 'submitted') {
      record.ignoredSettlement = true
      return
    }
    let output: PtcJsonValue
    try {
      output = validateToolOutput(record.descriptor, value, this.limits)
    } catch (error) {
      this.settleError(
        record,
        'invalid-result',
        boundedMessage(error, 'Tool result did not satisfy the declared contract.', this.limits.maxStructuredStringLength),
      )
      return
    }
    this.settle(record, { kind: 'success', value: output })
  }

  private settle(record: MutableRecord, outcome: PtcCallOutcome, toolCode?: string): void {
    if (record.status === 'settled' || record.status === 'abandoned') return
    record.status = 'settled'
    record.outcome = outcome
    let frame: PtcCallResultFrame
    if (outcome.kind === 'success') {
      frame = Object.freeze({
        protocol: 1,
        type: 'call-result',
        callId: record.callId,
        status: 'success',
        value: outcome.value,
      })
    } else if (outcome.kind === 'error') {
      frame = this.errorFrame(record.callId, outcome.error.code, outcome.error.message, toolCode)
    } else if (outcome.kind === 'denied') {
      frame = this.errorFrame(record.callId, 'denied', 'Tool call was denied by host policy.', toolCode)
    } else if (outcome.kind === 'cancelled') {
      frame = this.errorFrame(record.callId, 'cancelled', 'Tool call was cancelled.')
    } else {
      throw new PtcValidationError('INVALID_VALUE', 'abandoned outcomes are not settled results')
    }
    record.resolveResponse(frame)
    this.checkSettled()
  }

  private settleError(record: MutableRecord, code: PtcToolErrorCode, message: string, toolCode?: string): void {
    this.settle(record, {
      kind: 'error',
      error: Object.freeze({
        code,
        message: safeText(message, 'Tool call failed.', this.limits.maxStructuredStringLength),
      }),
    }, toolCode)
  }

  private abandon(record: MutableRecord, reason: string, dispatched: boolean): void {
    if (record.status === 'settled' || record.status === 'abandoned') return
    record.status = 'abandoned'
    record.outcome = Object.freeze({ kind: 'abandoned', dispatched, reason })
    record.abortReason ??= reason
    record.controller.abort(reason)
    record.resolveResponse(null)
    this.checkSettled()
  }

  private allTerminal(): boolean {
    for (const record of this.recordsById.values()) {
      if (record.status === 'pending' || record.status === 'submitted') return false
    }
    return true
  }

  private checkSettled(): void {
    if (this.phase === 'open' || this.finalResult !== null || this.guestOutcome === null) return
    if (!this.allTerminal()) return
    const calls = this.records()
    const partial = calls.some((record) => record.status === 'abandoned' && record.dispatched)
    const base: PtcRunResultBase = Object.freeze({
      protocol: 1,
      runId: this.runId,
      calls,
      partial,
    })
    const outcome = this.guestOutcome
    const result: PtcRunResult =
      outcome.kind === 'completed'
        ? Object.freeze({ ...base, status: 'completed' as const, value: outcome.value })
        : outcome.kind === 'failed'
          ? Object.freeze({
              ...base,
              status: 'failed' as const,
              error: Object.freeze({ code: outcome.error.code, message: outcome.error.message }),
            })
          : Object.freeze({ ...base, status: 'cancelled' as const, reason: outcome.reason })
    this.phase = 'closed'
    this.finalResult = result
    this.resultDeferred.resolve(result)
  }

  /**
   * Cancel one active call. A pending call becomes abandoned without dispatch.
   * A submitted call receives an aborted signal; it settles truthfully when its
   * handler resolves (success, even after abort) or rejects (cancelled).
   */
  cancelCall(callId: string, reason = 'cancelled'): PtcCancelFrame | null {
    if (!isCanonicalCallId(callId)) throw new PtcValidationError('INVALID_NAME', 'callId must be canonical')
    if (!isCanonicalReason(reason)) throw new PtcValidationError('INVALID_NAME', 'reason must be canonical')
    const record = this.recordsById.get(callId)
    if (record === undefined || record.status === 'settled' || record.status === 'abandoned') return null
    if (record.status === 'pending') {
      this.abandon(record, reason, false)
    } else {
      record.abortReason ??= reason
      record.controller.abort(reason)
    }
    return Object.freeze({ protocol: 1, type: 'cancel', callId, reason })
  }

  /**
   * Host revocation/cancellation. Closes admission immediately; a run without a
   * guest outcome becomes `cancelled`. Pending calls are abandoned without
   * dispatch. Submitted calls receive an aborted signal and are drained unless
   * `abandonInFlight` explicitly stops waiting and records partial outcomes.
   * A guest completion already accepted keeps its completed/failed status.
   */
  revoke(reason = 'revoked', options: { readonly abandonInFlight?: boolean } = {}): PtcRevokeFrame {
    if (!isCanonicalReason(reason)) throw new PtcValidationError('INVALID_NAME', 'reason must be canonical')
    if (!isPlainJsonRecord(options)) throw new PtcValidationError('INVALID_VALUE', 'revoke options must be plain')
    for (const key of Object.keys(options)) {
      if (key !== 'abandonInFlight') throw new PtcValidationError('INVALID_VALUE', `unknown revoke option: ${key}`)
    }
    if (options.abandonInFlight !== undefined && typeof options.abandonInFlight !== 'boolean') {
      throw new PtcValidationError('INVALID_VALUE', 'abandonInFlight must be a boolean')
    }
    if (this.phase === 'closed') return Object.freeze({ protocol: 1, type: 'revoke', reason })
    if (this.phase === 'open') {
      this.phase = 'closing'
      this.guestOutcome = { kind: 'cancelled', reason }
    }
    for (const record of this.recordsById.values()) {
      if (record.status === 'pending') {
        this.abandon(record, reason, false)
      } else if (record.status === 'submitted') {
        record.abortReason ??= reason
        if (options.abandonInFlight === true) {
          this.abandon(record, reason, true)
        } else {
          record.controller.abort(reason)
        }
      }
    }
    this.checkSettled()
    return Object.freeze({ protocol: 1, type: 'revoke', reason })
  }
}

export function createRunBroker(options: PtcRunBrokerOptions): PtcRunBroker {
  return new PtcRunBroker(options)
}

export interface PtcReplayEntry {
  readonly callId: string
  readonly tool: string
  readonly effect: PtcToolEffect
  readonly concurrencySafe: boolean
  readonly dispatched: boolean
  readonly status: 'pending' | 'success' | 'error' | 'denied' | 'cancelled' | 'abandoned'
  readonly value?: PtcJsonValue
  readonly error?: PtcErrorInfo
}

export interface PtcReplayProjection {
  readonly runId: string
  readonly status: PtcRunResult['status']
  readonly partial: boolean
  readonly entries: readonly PtcReplayEntry[]
}

/**
 * Pure projection of an already-recorded result for replay/display. It accepts
 * only plain data and has no callbacks or access to authorize/execute.
 */
export function projectReplay(result: PtcRunResult): PtcReplayProjection {
  if (!isPlainJsonRecord(result)) throw new PtcValidationError('INVALID_VALUE', 'replay source must be plain data')
  if (!isCanonicalRunId(result.runId)) throw new PtcValidationError('INVALID_NAME', 'runId must be canonical')
  if (!Array.isArray(result.calls)) throw new PtcValidationError('INVALID_VALUE', 'calls must be an array')
  const entries: PtcReplayEntry[] = []
  for (const raw of result.calls as readonly PtcCallRecord[]) {
    if (!isPlainJsonRecord(raw)) throw new PtcValidationError('INVALID_VALUE', 'call record must be plain data')
    if (!isCanonicalCallId(raw.callId)) throw new PtcValidationError('INVALID_NAME', 'callId must be canonical')
    const args = parseJsonValue(raw.args) as PtcJsonObject
    const outcome = raw.outcome
    let status: PtcReplayEntry['status'] = 'pending'
    const fields: { value?: PtcJsonValue; error?: PtcErrorInfo } = {}
    if (raw.status === 'pending' || raw.status === 'submitted') {
      status = 'pending'
    } else if (outcome !== null && typeof outcome === 'object') {
      switch (outcome.kind) {
        case 'success':
          status = 'success'
          fields.value = parseJsonValue(outcome.value)
          break
        case 'error':
          status = 'error'
          fields.error = Object.freeze({ code: outcome.error.code, message: outcome.error.message })
          break
        case 'denied':
          status = 'denied'
          break
        case 'cancelled':
          status = 'cancelled'
          break
        case 'abandoned':
          status = 'abandoned'
          break
      }
    }
    entries.push(
      Object.freeze({
        callId: raw.callId,
        tool: raw.tool,
        effect: raw.effect,
        concurrencySafe: raw.concurrencySafe,
        dispatched: raw.dispatched === true,
        status,
        ...fields,
      }),
    )
  }
  return Object.freeze({
    runId: result.runId,
    status: result.status,
    partial: result.partial === true,
    entries: Object.freeze(entries),
  })
}
