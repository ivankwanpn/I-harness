export const MODEL_CONTEXT_REJECTED_BEFORE_OUTPUT = 'MODEL_CONTEXT_REJECTED_BEFORE_OUTPUT'

const verifiedRejections = new WeakSet<object>()

export function isContextRejection(cause: unknown): boolean {
  return typeof cause === 'object' && cause !== null && verifiedRejections.has(cause)
}

const inputLimitCodes = new Set(['context_length_exceeded', 'context_window_exceeded', 'CONTEXT_TOO_LONG'])
const outputParameters = new Set([
  'max_tokens',
  'max_output_tokens',
  'max_completion_tokens',
  'generationConfig.maxOutputTokens',
])

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function exceedsLimit(input: unknown, limit: unknown) {
  return (
    typeof input === 'number' &&
    typeof limit === 'number' &&
    Number.isSafeInteger(input) &&
    Number.isSafeInteger(limit) &&
    limit > 0 &&
    input > limit
  )
}

function inputRejected(error: unknown, protocol: string | undefined, completeStreamEvidence: boolean) {
  const failure = record(error)
  if (!failure || failure.name === 'AbortError') return false
  const facts = record(failure.modelFailure)
  if (
    [failure.httpStatus, failure.status, failure.statusCode, facts?.httpStatus].some(
      (status) => status !== undefined && status !== 400 && status !== 422,
    )
  )
    return false
  if (!completeStreamEvidence && failure.httpStatus === undefined && facts?.httpStatus === undefined)
    return false
  if (
    facts?.validation !== undefined ||
    (facts?.reason !== undefined && facts.reason !== 'context-limit') ||
    [failure.param, facts?.parameter].some(
      (param) => typeof param === 'string' && outputParameters.has(param),
    )
  )
    return false

  if (protocol === 'openai-responses' || protocol === 'openai-compatible') {
    // Responses SSE keeps the wire code. Chat SSE and HTTP use llm-seam's
    // canonical code, which also accepts message heuristics. Require the original code there.
    return (
      (typeof failure.code === 'string' && inputLimitCodes.has(failure.code)) ||
      (failure.code === 'CONTEXT_WINDOW_EXCEEDED' &&
        facts?.code === failure.code &&
        typeof facts.providerCode === 'string' &&
        inputLimitCodes.has(facts.providerCode))
    )
  }

  if (protocol === 'anthropic-messages' && failure.code === 'invalid_request_error') {
    // The Messages SSE fold emits an Error with the original error.type and message.
    const match = /^invalid_request_error: prompt is too long: (\d+) tokens > (\d+) maximum\.?$/i.exec(
      typeof failure.message === 'string' ? failure.message : '',
    )
    return !!match && exceedsLimit(Number(match[1]), Number(match[2]))
  }

  if (failure.code !== 'CONTEXT_WINDOW_EXCEEDED' || facts?.code !== failure.code) return false
  const status = facts.httpStatus
  const providerValidation =
    (protocol === 'anthropic-messages' &&
      (facts.providerType === 'invalid_request_error' || facts.providerCode === 'invalid_request_error')) ||
    (protocol === 'gemini' && facts.providerCode === 'INVALID_ARGUMENT') ||
    (protocol === 'bedrock' && facts.providerType === 'ValidationException')
  // Without a preserved status, generic invalid-argument diagnostics do not
  // establish that the provider rejected the input (notably Gemini's RPC SSE).
  return providerValidation && status !== undefined && exceedsLimit(facts.inputTokens, facts.contextLimit)
}

export function contextRejection(
  cause: unknown,
  protocol: string | undefined,
  observation: { mayHaveOutput: boolean; responseStarted: boolean; reportsAllOutput: boolean },
  signal: AbortSignal,
) {
  if (
    signal.aborted ||
    observation.mayHaveOutput ||
    (observation.responseStarted && !observation.reportsAllOutput) ||
    !inputRejected(cause, protocol, observation.reportsAllOutput)
  )
    return cause
  const rejection = Object.assign(
    new Error('The provider rejected the model input before output.', { cause }),
    {
      code: MODEL_CONTEXT_REJECTED_BEFORE_OUTPUT,
    },
  )
  verifiedRejections.add(rejection)
  return rejection
}
