import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import type {
  LLMRequest,
  LLMStreamEvent,
  ModelClient,
  ModelRequestInput,
  ModelRetryInfo,
  PreparedStreamControl,
  StreamActivity,
} from "./types.ts"
import {
  isModelCapacityError,
  modelAbortError,
  retryErrorCode,
  terminalErrorCodes,
  throwIfAborted,
} from "./errors.ts"
import { isGenerationError, type GenerationRetry } from "./generation.ts"
import { isExecutionControlError } from "./execution.ts"
import { normalizeModelRequest, withPreparedRequests } from "./prepared.ts"

export type RetryableErrorCode =
  | "RATE_LIMIT"
  | "SERVER"
  | "TIMEOUT"
  | "TRANSPORT"
  | "EMPTY_RESPONSE"
  | "CONTEXT_WINDOW_EXCEEDED"
  | "QUOTA"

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

export interface ResolvedRetryBackoff {
  readonly initialDelayMs: number
  readonly maxDelayMs: number
  readonly jitterRatio: number
}

export interface ResolvedNormalRetryPolicy extends ResolvedRetryBackoff {
  readonly mode: "normal"
  readonly maxRetries: number
  readonly retryableCodes: readonly string[]
}

export interface ResolvedAlwaysRetryPolicy extends ResolvedRetryBackoff {
  readonly mode: "always"
}

export type ResolvedRetryPolicy = ResolvedNormalRetryPolicy | ResolvedAlwaysRetryPolicy

const DEFAULT_MAX_RETRIES = 5
const DEFAULT_INITIAL_DELAY_MS = 500
const DEFAULT_MAX_DELAY_MS = 10_000
const DEFAULT_JITTER_RATIO = 0.1
const DEFAULT_RETRYABLE_CODES = Object.freeze([
  "RATE_LIMIT",
  "SERVER",
  "TIMEOUT",
  "TRANSPORT",
  "EMPTY_RESPONSE",
])

function resolveBackoff(
  config: RetryBackoffConfig | undefined,
  path: string,
): ResolvedRetryBackoff {
  const initialDelayMs = config?.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS
  const maxDelayMs = config?.maxDelayMs ?? DEFAULT_MAX_DELAY_MS
  const jitterRatio = config?.jitterRatio ?? DEFAULT_JITTER_RATIO
  if (!Number.isFinite(initialDelayMs) || initialDelayMs <= 0)
    throw new Error(`${path}.initialDelayMs must be a positive finite number`)
  if (!Number.isFinite(maxDelayMs) || maxDelayMs <= 0)
    throw new Error(`${path}.maxDelayMs must be a positive finite number`)
  if (initialDelayMs > maxDelayMs)
    throw new Error(`${path}.initialDelayMs must be <= maxDelayMs`)
  if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1)
    throw new Error(`${path}.jitterRatio must be between 0 and 1`)
  return Object.freeze({ initialDelayMs, maxDelayMs, jitterRatio })
}

export function resolveRetryPolicy(
  config: RetryPolicyConfig | undefined,
  path = "retryPolicy",
): ResolvedRetryPolicy {
  if (config === undefined) {
    return Object.freeze({
      mode: "normal",
      maxRetries: DEFAULT_MAX_RETRIES,
      retryableCodes: [...DEFAULT_RETRYABLE_CODES],
      ...resolveBackoff(undefined, `${path}.backoff`),
    })
  }
  if (config.mode === "normal") {
    const maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 0)
      throw new Error(`${path}.maxRetries must be a non-negative safe integer`)
    const retryableCodes = config.retryableCodes ?? [...DEFAULT_RETRYABLE_CODES]
    if (retryableCodes.length === 0)
      throw new Error(`${path}.retryableCodes must not be empty`)
    if (new Set(retryableCodes).size !== retryableCodes.length)
      throw new Error(`${path}.retryableCodes must not contain duplicates`)
    return Object.freeze({
      mode: "normal",
      maxRetries,
      retryableCodes: Object.freeze([...retryableCodes]),
      ...resolveBackoff(config.backoff, `${path}.backoff`),
    })
  }
  if (config.mode === "always") {
    return Object.freeze({
      mode: "always",
      ...resolveBackoff(config.backoff, `${path}.backoff`),
    })
  }
  throw new Error(`${path}.mode must be "normal" or "always"`)
}

// Exponential backoff with symmetric jitter. attemptNo starts at 1 for the
// wait AFTER the first failed attempt; the delay is capped at maxDelayMs and
// never negative (jitter is ±jitterRatio of the capped base).
export function backoffDelay(policy: ResolvedRetryBackoff, attemptNo: number): number {
  const base = policy.initialDelayMs * 2 ** (attemptNo - 1)
  const capped = Math.min(base, policy.maxDelayMs)
  const jitter = (Math.random() * 2 - 1) * policy.jitterRatio * capped
  return Math.min(policy.maxDelayMs, Math.max(0, Math.round(capped + jitter)))
}

type WaitingEvent = Extract<LLMStreamEvent, { type: "retry" }>
const failures = new WeakMap<WaitingEvent, Readonly<{ failure: unknown }>>()

/** Retry-owner-only attachment. Neither serialization nor copied events carry
 * the original error; this is diagnostic identity, never execution authority. */
export function retainRetryFailure(event: WaitingEvent, failure: unknown): WaitingEvent {
  failures.set(event, Object.freeze({ failure }))
  return event
}

/** Consume once. A present record distinguishes thrown undefined from absence. */
export function consumeRetryFailure(
  event: WaitingEvent,
): Readonly<{ failure: unknown }> | undefined {
  const record = failures.get(event)
  failures.delete(event)
  return record
}

// Retry only the model request. Consumers must explicitly opt into discarding
// output; tools and earlier committed steps never belong to this boundary.
function createRetryingExecution(
  client: ModelClient,
  policy: ResolvedRetryPolicy,
  metadata?: { providerId?: string; modelId?: string },
  carried?: PreparedStreamControl["retryBudget"],
): ModelClient {
  async function* wrapped(input: ModelRequestInput): AsyncIterable<LLMStreamEvent> {
    const request: LLMRequest = normalizeModelRequest(input)
    const requestId = randomUUID()
    throwIfAborted(request.signal)
    let attemptNo = carried?.retriesUsed ?? 0
    let maxRetries = policy.mode === "normal" ? policy.maxRetries : undefined
    if (carried !== undefined) {
      if (!Number.isSafeInteger(carried?.maxRetries) || !Number.isSafeInteger(attemptNo) ||
          attemptNo < 1 || attemptNo > carried.maxRetries || (maxRetries !== undefined && attemptNo > maxRetries))
        throw Object.assign(new Error("MODEL_RETRY_UNCONFIRMED"), { code: "MODEL_RETRY_UNCONFIRMED" })
      maxRetries = Math.min(maxRetries ?? carried.maxRetries, carried.maxRetries)
    }
    let recovery: ModelRetryInfo | undefined
    while (true) {
      throwIfAborted(request.signal)
      if (recovery) yield { type: "retry", retry: { ...recovery, phase: "attempting" } }
      throwIfAborted(request.signal)
      let produced = false
      let failure: unknown
      let failed = false
      let failureEvent: Extract<LLMStreamEvent, { type: "error" }> | undefined
      const pendingUsage: LLMStreamEvent[] = []
      try {
        for await (const event of client.stream({
          ...request,
          onStreamActivity(kind: StreamActivity) {
            if (kind === "tool-arguments") produced = true
            request.onStreamActivity?.(kind)
          },
        })) {
          // Usage is an observation of the physical attempt, even when Stop
          // arrives between its production and delivery to this boundary.
          if (event.type === "usage") pendingUsage.push(event)
          throwIfAborted(request.signal)
          const output =
            event.type === "tool_call" ||
            ((event.type === "text/chunk" || event.type === "reasoning") &&
              event.text.length > 0)
          if (output) produced = true
          if (event.type === "usage") continue
          if (event.type === "error") {
            failure = event.error
            failureEvent = event
            failed = true
            break
          }
          if (recovery && (output || event.type === "end")) {
            yield { type: "retry", retry: { ...recovery, phase: "recovered" } }
            recovery = undefined
          }
          if (event.type === "end") {
            yield* pendingUsage.splice(0)
            throwIfAborted(request.signal)
            yield event
            return
          }
          throwIfAborted(request.signal)
          yield event
        }
      } catch (error) {
        failure = error
        failed = true
      }
      // Settle already observed counters before every failure exit, including
      // cancellation and branded execution/generation controls. Drain once so
      // Stop during success-usage delivery cannot report them a second time.
      yield* pendingUsage.splice(0)
      throwIfAborted(request.signal)
      if (!failed) {
        if (recovery) yield { type: "retry", retry: { ...recovery, phase: "recovered" } }
        return
      }
      if (isGenerationError(failure) || isExecutionControlError(failure)) throw failure
      const code = retryErrorCode(failure)
      const retryable =
        !terminalErrorCodes.has(code ?? "") &&
        (policy.mode === "always" || policy.retryableCodes.includes(code ?? ""))
      const budgetExhausted = maxRetries !== undefined && attemptNo >= maxRetries
      const detail = failure as { retryAfterAt?: number; httpStatus?: number } | undefined
      const serverWait =
        typeof detail?.retryAfterAt === "number" && Number.isFinite(detail.retryAfterAt)
          ? Math.max(0, detail.retryAfterAt - Date.now())
          : 0
      if (
        retryable &&
        (!produced || request.retryOutput === "discard") &&
        !budgetExhausted &&
        serverWait <= 60_000
      ) {
        attemptNo++
        const capacityLimited = isModelCapacityError(failure)
        // Model capacity is temporary service load, not account quota. Give it
        // a fixed ten-second minimum while retaining any longer server advice.
        const capacityDelay = Math.round(
          10_000 * (1 + (Math.random() * 2 - 1) * policy.jitterRatio),
        )
        const delayMs = Math.max(
          serverWait,
          capacityLimited ? Math.max(1_000, capacityDelay) : backoffDelay(policy, attemptNo),
        )
        recovery = {
          requestId,
          phase: "waiting",
          attempt: attemptNo,
          ...(maxRetries !== undefined ? { maxRetries } : {}),
          delayMs,
          nextAttemptAt: Date.now() + delayMs,
          code: capacityLimited
            ? "CAPACITY"
            : code && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)
              ? code
              : "UNKNOWN",
          ...(detail?.httpStatus === undefined ? {} : { httpStatus: detail.httpStatus }),
          ...(metadata?.providerId === undefined
            ? {}
            : { providerId: metadata.providerId.slice(0, 256) }),
          ...(metadata?.modelId === undefined ? {} : { modelId: metadata.modelId.slice(0, 256) }),
          ...(request.retryOutput === "discard" ? { discardOutput: true as const } : {}),
        }
        yield retainRetryFailure({ type: "retry", retry: recovery }, failure)
        throwIfAborted(request.signal)
        try {
          while (Date.now() < recovery.nextAttemptAt!)
            await delay(Math.max(1, recovery.nextAttemptAt! - Date.now()), undefined, {
              signal: request.signal,
            })
        } catch (error) {
          if (request.signal?.aborted) throw modelAbortError()
          throw error
        }
        continue
      }
      if (failureEvent && !budgetExhausted) {
        yield failureEvent
        return
      }
      throw failure
    }
  }
  return { stream: wrapped }
}

export function createRetryingClient(
  client: ModelClient,
  policy: ResolvedRetryPolicy,
  metadata?: { providerId?: string; modelId?: string },
): ModelClient {
  const retryPolicy: GenerationRetry = {
    mode: policy.mode,
    maxRetries: policy.mode === "normal" ? policy.maxRetries : 5,
  }
  return withPreparedRequests(
    client,
    (inner, _measurement, budget) => createRetryingExecution(inner, policy, metadata, budget),
    retryPolicy,
  )
}
