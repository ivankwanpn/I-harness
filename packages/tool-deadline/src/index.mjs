const maxTimeoutMs = 2_147_483_647

/** Whether a duration is representable by the opt-in Node timer. */
export function isToolDeadlineMs(value) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= maxTimeoutMs
}

export class ToolDeadlineError extends Error {
  name = 'ToolDeadlineError'
  code = 'TOOL_TIMEOUT'

  constructor(timeoutMs) {
    super(`Tool call exceeded its ${timeoutMs} ms deadline.`)
    this.timeoutMs = timeoutMs
  }
}

/** Start one already admitted tool call and observe the producer's settlement independently. */
export function startToolCall(run, { signal, timeoutMs } = {}) {
  if (typeof run !== 'function') throw new TypeError('Expected a tool operation.')
  if (timeoutMs !== undefined && !isToolDeadlineMs(timeoutMs))
    throw new RangeError(`timeoutMs must be an integer from 1 to ${maxTimeoutMs}.`)

  if (signal?.aborted) return {
    outcome: Promise.resolve({ kind: 'cancelled', reason: signal.reason }),
    settlement: Promise.resolve('not-started'),
  }

  const controller = new AbortController()
  const outcome = Promise.withResolvers()
  const settlement = Promise.withResolvers()
  let finished = false
  let timer

  function finish(result) {
    if (finished) return false
    finished = true
    if (timer !== undefined) {
      clearTimeout(timer)
      timer = undefined
    }
    signal?.removeEventListener('abort', cancel)
    outcome.resolve(result)
    return true
  }

  function cancel() {
    const reason = signal.reason
    if (finish({ kind: 'cancelled', reason })) controller.abort(reason)
  }

  function expire() {
    const error = new ToolDeadlineError(timeoutMs)
    if (finish({ kind: 'timed-out', error })) controller.abort(error)
  }

  function fulfilled(value) {
    settlement.resolve('fulfilled')
    if (!finished) finish({ kind: 'completed', value })
  }

  function rejected(error) {
    settlement.resolve('rejected')
    if (!finished) finish({ kind: 'failed', error })
  }

  signal?.addEventListener('abort', cancel, { once: true })
  try {
    // Arm the timer at the admitted invocation boundary, immediately before entering the producer.
    if (timeoutMs !== undefined) timer = setTimeout(expire, timeoutMs)
    void Promise.resolve(run(controller.signal)).then(fulfilled, rejected)
  } catch (error) {
    rejected(error)
  }
  return { outcome: outcome.promise, settlement: settlement.promise }
}
