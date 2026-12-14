import { addAbortListener } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'

const MAX_TIMER_MS = 2_147_483_647
const terminalCodes = new Set([
  'ABORT_ERR',
  'EACCES',
  'EINVAL',
  'EISDIR',
  'ENOENT',
  'ENOTDIR',
  'EPERM',
  'EROFS',
  'ESTALE',
  'ERR_ACCESS_DENIED',
])

function isTerminalError(error) {
  const code = error?.code
  return (
    terminalCodes.has(code) ||
    (typeof code === 'string' && code.startsWith('ERR_INVALID_')) ||
    error?.name === 'AbortError' ||
    error instanceof TypeError ||
    error instanceof RangeError ||
    error instanceof SyntaxError
  )
}

function sameIdentity(expected, current) {
  return (
    expected.operation === current?.operation &&
    expected.source === current.source &&
    expected.version === current.version
  )
}

function timerDelay(ms, signal) {
  return sleep(ms, undefined, { signal })
}

async function waitForBackoff(delay, ms, signal) {
  signal.throwIfAborted()
  let abortListener
  const aborted = new Promise((_, reject) => {
    abortListener = addAbortListener(signal, () => reject(signal.reason))
  })
  try {
    const pending = Promise.resolve().then(() => {
      signal.throwIfAborted()
      return delay(ms, signal)
    })
    await Promise.race([pending, aborted])
  } finally {
    abortListener[Symbol.dispose]()
  }
}

function retryDelay(decision, baseDelayMs, now) {
  const { retryAfterMs = 0, retryAtMs } = decision
  if (!Number.isFinite(retryAfterMs) || retryAfterMs < 0) {
    throw new RangeError('retryAfterMs must be a non-negative finite number')
  }

  let absoluteDelayMs = 0
  if (retryAtMs !== undefined) {
    const nowMs = now()
    if (!Number.isSafeInteger(retryAtMs) || !Number.isSafeInteger(nowMs)) {
      throw new RangeError('retryAtMs and now() must be safe integer epoch milliseconds')
    }
    absoluteDelayMs = retryAtMs - nowMs
  }
  return Math.ceil(Math.max(baseDelayMs, retryAfterMs, absoluteDelayMs))
}

export async function runWithToolRetry({
  operation,
  signal,
  policy,
  now = Date.now,
  delay = timerDelay,
  onAttemptSettled,
}) {
  const { scope, getCurrentIdentity, classify, maxRetries, initialDelayMs, maxDelayMs } = policy
  if (scope !== 'read-only' && scope !== 'idempotent') {
    throw new TypeError('A replay-safe read-only or idempotent scope is required')
  }

  const { operation: operationId, source, version } = policy.identity
  const identity = Object.freeze({ operation: operationId, source, version })
  if (Object.values(identity).some((value) => typeof value !== 'string' || !value.trim())) {
    throw new TypeError('Operation, source and version must be non-empty strings')
  }
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries >= Number.MAX_SAFE_INTEGER) {
    throw new RangeError('maxRetries must be a non-negative safe integer with room for the initial attempt')
  }
  if (
    !Number.isInteger(initialDelayMs) ||
    !Number.isInteger(maxDelayMs) ||
    initialDelayMs < 0 ||
    initialDelayMs > maxDelayMs ||
    maxDelayMs > MAX_TIMER_MS
  ) {
    throw new RangeError('Expected integer delays with 0 <= initialDelayMs <= maxDelayMs <= 2147483647')
  }
  if (
    !(signal instanceof AbortSignal) ||
    [operation, getCurrentIdentity, classify, now, delay].some((fn) => typeof fn !== 'function') ||
    (onAttemptSettled !== undefined && typeof onAttemptSettled !== 'function')
  ) {
    throw new TypeError('Expected a caller AbortSignal and callable retry hooks')
  }

  let attempts = 0
  let lastFailure
  let observerFailure
  let baseDelayMs = initialDelayMs
  const report = () => ({
    identity,
    attempts,
    ...(lastFailure && { lastFailure }),
    ...(observerFailure && { observerFailure }),
  })
  const cancelled = () => ({ ...report(), status: 'cancelled', reason: signal.reason })
  const failed = (reason) => ({ ...report(), status: 'failed', reason })
  const controlError = (stage, error) => ({
    ...report(),
    status: 'failed',
    reason: 'control-error',
    stage,
    error,
  })

  for (;;) {
    if (signal.aborted) return cancelled()
    let matches
    try {
      matches = sameIdentity(identity, getCurrentIdentity())
    } catch (error) {
      return signal.aborted ? cancelled() : controlError('identity', error)
    }
    if (signal.aborted) return cancelled()
    if (!matches) return failed('identity-changed')

    const context = Object.freeze({ identity, attempt: ++attempts, signal })
    let settlement
    try {
      const value = await operation(context)
      settlement = { status: 'succeeded', value }
    } catch (error) {
      lastFailure = Object.freeze({ attempt: attempts, error })
      settlement = { status: 'failed', error }
    }

    if (onAttemptSettled) {
      try {
        await onAttemptSettled(Object.freeze({ ...context, ...settlement }))
      } catch (error) {
        observerFailure = Object.freeze({ attempt: attempts, error })
      }
    }

    if (settlement.status === 'succeeded') return { ...report(), ...settlement }
    if (signal.aborted) return cancelled()
    if (observerFailure) return failed('observer-error')
    if (attempts > maxRetries) return failed('operation-error')

    let stage = 'classify'
    try {
      if (isTerminalError(settlement.error)) return failed('operation-error')
      const decision = classify(settlement.error, context)
      if (signal.aborted) return cancelled()
      if (decision?.kind !== 'transient') return failed('operation-error')

      stage = 'backoff'
      const ms = retryDelay(decision, baseDelayMs, now)
      if (signal.aborted) return cancelled()
      if (ms > maxDelayMs) return failed('retry-delay-exceeds-limit')
      await waitForBackoff(delay, ms, signal)
      baseDelayMs = Math.min(baseDelayMs * 2, maxDelayMs)
    } catch (error) {
      return signal.aborted ? cancelled() : controlError(stage, error)
    }
  }
}
