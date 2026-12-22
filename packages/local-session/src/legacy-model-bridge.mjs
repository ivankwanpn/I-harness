import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  createFallbackPrepared,
  snapshotModelData,
  validatePromptCacheConfig,
} from '@ih-neo/model-runtime'
import { systemFetch } from '@ih-neo/http-transport'
import { createOpenAICompatibleClient } from '@ih-neo/model-openai-compatible'
import { createAnthropicClient } from '@ih-neo/model-anthropic'
import { createGeminiClient } from '@ih-neo/model-gemini'
import { createBedrockClient } from '@ih-neo/model-bedrock'
import { createOpenAIClient as createOpenAIResponsesClient } from '@ih-neo/model-openai-responses'

const TERMINAL_CODES = new Set([
  'ABORTED',
  'AUTH',
  'INVALID_API_KEY',
  'QUOTA',
  'CONTEXT_WINDOW_EXCEEDED',
  'CONTEXT_INPUT_STALE',
  'EXECUTION_IDENTITY_CHANGED',
  'INVALID_ARGUMENT',
  'MALFORMED_RESPONSE',
  'TLS',
])
const DEFAULT_RETRYABLE = Object.freeze(['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE'])
const CANONICAL_CODES = new Set([
  ...TERMINAL_CODES,
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  'EMPTY_RESPONSE',
  'UNKNOWN',
])
const VALIDATION_RULES = [
  'shape',
  'binding',
  'tool-id',
  'tool-group',
  'native-replay',
  'parameter-type',
  'parameter-conflict',
  'unsupported-parameter',
  'output-range',
  'body-limit',
  'media-limit',
]
const VALIDATION_SITES = ['request', 'model', 'messages', 'input', 'tools', 'native', 'generation', 'media']
const VALIDATION_GAPS = [
  'legacy-tool-ownership',
  'native-origin-unknown',
  'native-contract-unavailable',
  'protocol-contract-unavailable',
  'extension-unchecked',
  'limit-unverified',
  'remote-input-unavailable',
  'custom-client',
]
const VALIDATION_CONTRACTS = new Map([
  ['openai-responses', 'responses-v1'],
  ['openai-responses-subscription', 'subscription-v1'],
  ['openai-compatible', 'chat-v1'],
  ['anthropic-messages', 'anthropic-v1'],
  ['gemini', 'gemini-v1'],
  ['bedrock', 'bedrock-v1'],
  ['custom', 'neutral-only-v1'],
])
const REASON_RULES = {
  schema: ['shape', 'parameter-type', 'parameter-conflict', 'body-limit', 'media-limit'],
  'media-limit': ['media-limit'],
  'message-order': ['tool-id', 'tool-group'],
  'unsupported-parameter': ['unsupported-parameter'],
  binding: ['binding'],
  'native-replay': ['native-replay'],
  'output-limit': ['output-range'],
}

function errorRecord(value) {
  return value !== null && typeof value === 'object' ? value : undefined
}

function exactFields(value, names) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const keys = Reflect.ownKeys(value)
  return (
    keys.length === names.length &&
    keys.every((key) => typeof key === 'string' && names.includes(key)) &&
    names.every((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      return descriptor?.enumerable === true && Object.hasOwn(descriptor, 'value')
    })
  )
}

function boundedDataArray(value, max) {
  if (!Array.isArray(value) || value.length > max || Reflect.ownKeys(value).length !== value.length + 1)
    return false
  for (let index = 0; index < value.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index))
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) return false
  }
  return true
}

/** Data-only validation report sanitizer ported from the legacy seam classifier. */
function sanitizePreparedValidation(value) {
  if (
    !exactFields(value, [
      'version',
      'route',
      'contract',
      'status',
      'coverage',
      'native',
      'issues',
      'gaps',
      'omittedIssueCount',
    ])
  )
    return undefined
  if (
    value.version !== 1 ||
    typeof value.route !== 'string' ||
    !VALIDATION_CONTRACTS.has(value.route) ||
    VALIDATION_CONTRACTS.get(value.route) !== value.contract
  )
    return undefined
  if (
    !['checked', 'partial', 'invalid'].includes(value.status) ||
    !['final-protocol', 'neutral-only', 'unvalidated-protocol'].includes(value.coverage) ||
    !['absent', 'preserved', 'unverified', 'incompatible'].includes(value.native)
  )
    return undefined
  if (
    !boundedDataArray(value.issues, 12) ||
    !boundedDataArray(value.gaps, VALIDATION_GAPS.length) ||
    !Number.isSafeInteger(value.omittedIssueCount) ||
    value.omittedIssueCount < 0 ||
    value.omittedIssueCount > 65535
  )
    return undefined
  const issueKeys = new Set()
  const issues = []
  for (const issue of value.issues) {
    if (
      !exactFields(issue, ['rule', 'site']) ||
      !VALIDATION_RULES.includes(issue.rule) ||
      !VALIDATION_SITES.includes(issue.site)
    )
      return undefined
    const key = `${issue.rule}:${issue.site}`
    if (issueKeys.has(key)) return undefined
    issueKeys.add(key)
    issues.push(Object.freeze({ rule: issue.rule, site: issue.site }))
  }
  const gaps = []
  for (const gap of value.gaps) {
    if (!VALIDATION_GAPS.includes(gap) || gaps.includes(gap)) return undefined
    gaps.push(gap)
  }
  if (
    value.status === 'invalid'
      ? !issues.length
      : issues.length || value.omittedIssueCount !== 0 || value.native === 'incompatible'
  )
    return undefined
  if (
    value.status === 'checked' &&
    (gaps.length || value.coverage !== 'final-protocol' || value.native === 'unverified')
  )
    return undefined
  if (value.status === 'partial' && !gaps.length) return undefined
  if (
    (value.coverage === 'neutral-only' && value.route !== 'custom') ||
    (value.route === 'custom' && value.coverage !== 'neutral-only')
  )
    return undefined
  if (value.coverage === 'unvalidated-protocol' && !gaps.includes('protocol-contract-unavailable'))
    return undefined
  if (value.route === 'custom' && !gaps.includes('custom-client')) return undefined
  return Object.freeze({
    version: 1,
    route: value.route,
    contract: value.contract,
    status: value.status,
    coverage: value.coverage,
    native: value.native,
    issues: Object.freeze(issues),
    gaps: Object.freeze(gaps),
    omittedIssueCount: value.omittedIssueCount,
  })
}

function ownDataValue(value, key) {
  const descriptor = Object.getOwnPropertyDescriptor(value, key)
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined
}

function localValidationRejection(value) {
  if (!value || typeof value !== 'object') return undefined
  if (ownDataValue(value, 'code') !== 'INVALID_ARGUMENT') return undefined
  const report = sanitizePreparedValidation(ownDataValue(value, 'validation'))
  const reason = ownDataValue(value, 'reason')
  if (
    report &&
    report.status === 'invalid' &&
    typeof reason === 'string' &&
    Object.hasOwn(REASON_RULES, reason) &&
    report.issues.some((issue) => REASON_RULES[reason].includes(issue.rule))
  )
    return { reason, report }
  return undefined
}

/** The old file runtime used an empty default registry; no templates were registered. */
export function createLegacyProtocolRegistry() {
  return { list: () => [], get: () => undefined }
}

function validationError(message, code = 'INVALID_ARGUMENT') {
  return Object.assign(new Error(message), { code, legacyErrorEvent: true })
}

function abortError(message = 'Model request aborted') {
  return Object.assign(new Error(message), { name: 'AbortError', code: 'ABORTED' })
}

function throwIfAborted(signal, message) {
  if (!signal?.aborted) return
  // Preserve the platform AbortError identity that core's turn cancellation
  // matches against controller.signal.reason; custom caller reasons stay
  // masked behind a fixed safe AbortError.
  if (signal.reason instanceof DOMException && signal.reason.name === 'AbortError') throw signal.reason
  throw abortError(message)
}

function normalizeCode(code) {
  if (/^(?:context[ _-]?(?:length|window)[ _-]?(?:exceeded|overflow)|CONTEXT_TOO_LONG)$/i.test(code))
    return 'CONTEXT_WINDOW_EXCEEDED'
  if (/^(rate_limit_exceeded|rate_limit_error|ThrottlingException|TooManyRequestsException)$/i.test(code))
    return 'RATE_LIMIT'
  if (
    /^(server_error|api_error|overloaded_error|ServiceUnavailableException|InternalServerException|ModelStreamErrorException)$/i.test(
      code,
    ) ||
    /^(?:server_(?:is_)?overloaded|insufficient_system_resource)$/i.test(code)
  )
    return 'SERVER'
  if (/^(ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_SOCKET)$/.test(code))
    return 'TRANSPORT'
  if (
    /^(ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|TimeoutError)$/.test(
      code,
    )
  )
    return 'TIMEOUT'
  if (/(?:^|_)(?:CERT(?:IFICATE)?|TLS(?:V\d+)?|SSL(?:V\d+)?|OSSL|SELF_SIGNED|UNABLE_TO_VERIFY)(?:_|$)/.test(code))
    return 'TLS'
  if (/^(AbortError|ABORT_ERR|ERR_CANCELED)$/.test(code)) return 'ABORTED'
  if (/^(insufficient_quota|billing_hard_limit_reached|quota_exceeded|ServiceQuotaExceededException)$/i.test(code))
    return 'QUOTA'
  if (
    /^(invalid_api_key|authentication_error|permission_error|permission_denied|AccessDeniedException|UnrecognizedClientException)$/i.test(
      code,
    )
  )
    return 'AUTH'
  if (
    /^(invalid_request_error|invalid_argument|not_found_error|request_too_large|ValidationException)$/i.test(code)
  )
    return 'INVALID_ARGUMENT'
  return code
}

function errorChain(error) {
  const result = []
  let value = error && typeof error === 'object' ? error : undefined
  for (let i = 0; i < 5 && value && !result.includes(value); i++) {
    result.push(value)
    value = value.cause && typeof value.cause === 'object' ? value.cause : undefined
  }
  return result
}

function contextMessage(message) {
  const text = message.replace(
    /^(?:(?:Error|RpcError|SdkRunError):\s*|model stream error:\s*|(?:invalid_request_error|ValidationException):\s*|\d{3}:\s*)+/i,
    '',
  )
  return (
    /^(?:the )?input token count \(\d+\) exceeds the maximum number of tokens allowed \(\d+\)/i.test(text) ||
    /^input length and [`]?max_tokens[`]? exceed context limit:\s*\d+\s*\+\s*\d+\s*>\s*\d+/i.test(text) ||
    /^too many input tokens\.\s*max input tokens:\s*\d+/i.test(text) ||
    /^(?:context[ _-]?(?:length|window)[ _-]?(?:exceeded|overflow)\b|CONTEXT_TOO_LONG\b|prompt is too long\b|(?:the )?input (?:length|token count) exceeds (?:the )?(?:maximum )?context (?:length|window)\b|input is too long for (?:the )?(?:requested )?model\b|(?:your )?(?:input|request) (?:exceeds|exceeded) (?:the )?(?:model'?s? )?(?:maximum )?context (?:length|window)\b|this model'?s maximum context length is\b)/i.test(
      text,
    )
  )
}

/** Equivalent classification for the legacy adapters' retry decisions. */
export function retryErrorCode(error) {
  const chain = errorChain(error)
  const candidates = chain.map((value) => {
    const metadata = errorRecord(value.$metadata)
    const status = value.httpStatus ?? metadata?.httpStatusCode
    const attached =
      errorRecord(value.modelFailure) ?? errorRecord(errorRecord(value.data)?.modelFailure)
    const identity =
      typeof value.code === 'string'
        ? normalizeCode(value.code)
        : typeof value.name === 'string' && normalizeCode(value.name) !== value.name
          ? normalizeCode(value.name)
          : undefined
    const code =
      value.name === 'AbortError'
        ? 'ABORTED'
        : value.name === 'SSEParseError' || value.name === 'SyntaxError'
          ? 'MALFORMED_RESPONSE'
          : identity && ['ABORTED', 'AUTH', 'INVALID_API_KEY', 'QUOTA', 'TLS'].includes(identity)
            ? identity
            : typeof attached?.code === 'string' && CANONICAL_CODES.has(attached.code)
              ? attached.code
              : identity
    return {
      code,
      status,
      local: localValidationRejection(attached),
      message: typeof value.message === 'string' ? value.message.slice(0, 8192) : '',
    }
  })
  for (const item of candidates) {
    if (item.code && ['ABORTED', 'AUTH', 'INVALID_API_KEY', 'QUOTA', 'TLS'].includes(item.code)) return item.code
    if (item.status === 401 || item.status === 403) return 'AUTH'
    if (item.status === 402) return 'QUOTA'
  }
  if (candidates.some((item) => item.local)) return 'INVALID_ARGUMENT'
  for (const item of candidates) {
    if (item.code && item.code !== 'INVALID_ARGUMENT') return item.code
    if (contextMessage(item.message)) return 'CONTEXT_WINDOW_EXCEEDED'
  }
  for (const item of candidates) {
    if (item.code) return item.code
    if (item.status === 429) return 'RATE_LIMIT'
    if (typeof item.status === 'number' && item.status >= 500 && item.status <= 599) return 'SERVER'
  }
  const message =
    candidates.map((item) => item.message).join(' ') || (typeof error === 'string' ? error.slice(0, 8192) : '')
  if (contextMessage(message)) return 'CONTEXT_WINDOW_EXCEEDED'
  if (
    /(?:quota|balance|credit|budget|usage[\s_-]limit)[\s_-]?(?:exceeded|exhausted|reached|depleted)|insufficient_quota|billing|payment required|not enough (?:credit|balance)/i.test(
      message,
    )
  )
    return 'QUOTA'
  if (/malformed|invalid (?:tool|function).*argument|invalid json/i.test(message)) return 'MALFORMED_RESPONSE'
  if (/\b(?:401|403)\b|invalid.api.key|authentication|unauthorized|permission denied/i.test(message)) return 'AUTH'
  if (/certificate|self.signed|unable to verify|\bTLS\b|\bSSL\b/i.test(message)) return 'TLS'
  if (/429|rate[\s_-]limit|too many requests/i.test(message)) return 'RATE_LIMIT'
  if (/timeout|timed?\s?out|ETIMEDOUT/i.test(message)) return 'TIMEOUT'
  if (/ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|fetch failed|network error|socket hang up/i.test(message))
    return 'TRANSPORT'
  if (
    /\b5\d\d\b|internal server|bad gateway|service unavailable/i.test(message) ||
    CAPACITY_MESSAGE.test(message)
  )
    return 'SERVER'
  return undefined
}

const CAPACITY_MESSAGE = /\b(?:selected\s+)?model\s+is\s+at\s+capacity\b/i
const CAPACITY_CODE = /^(?:server_(?:is_)?overloaded|insufficient_system_resource)$/i
function isCapacityError(error) {
  return errorChain(error).some(
    (value) =>
      value.capacityLimited === true ||
      (typeof value.code === 'string' && CAPACITY_CODE.test(value.code)) ||
      (typeof value.message === 'string' && CAPACITY_MESSAGE.test(value.message)),
  )
}

export function resolveRetryPolicy(config) {
  if (config === undefined) {
    return Object.freeze({
      mode: 'normal',
      maxRetries: 5,
      retryableCodes: [...DEFAULT_RETRYABLE],
      initialDelayMs: 500,
      maxDelayMs: 10_000,
      jitterRatio: 0.1,
    })
  }
  const backoff = config.backoff ?? {}
  const initialDelayMs = backoff.initialDelayMs ?? 500
  const maxDelayMs = backoff.maxDelayMs ?? 10_000
  const jitterRatio = backoff.jitterRatio ?? 0.1
  if (!Number.isFinite(initialDelayMs) || initialDelayMs <= 0)
    throw new Error('retryPolicy.backoff.initialDelayMs must be a positive finite number')
  if (!Number.isFinite(maxDelayMs) || maxDelayMs <= 0)
    throw new Error('retryPolicy.backoff.maxDelayMs must be a positive finite number')
  if (initialDelayMs > maxDelayMs)
    throw new Error('retryPolicy.backoff.initialDelayMs must be <= maxDelayMs')
  if (!Number.isFinite(jitterRatio) || jitterRatio < 0 || jitterRatio > 1)
    throw new Error('retryPolicy.backoff.jitterRatio must be between 0 and 1')
  if (config.mode === 'normal') {
    const maxRetries = config.maxRetries ?? 5
    if (!Number.isSafeInteger(maxRetries) || maxRetries < 0)
      throw new Error('retryPolicy.maxRetries must be a non-negative safe integer')
    const retryableCodes = config.retryableCodes ?? [...DEFAULT_RETRYABLE]
    if (!retryableCodes.length) throw new Error('retryPolicy.retryableCodes must not be empty')
    if (new Set(retryableCodes).size !== retryableCodes.length)
      throw new Error('retryPolicy.retryableCodes must not contain duplicates')
    return Object.freeze({
      mode: 'normal',
      maxRetries,
      retryableCodes: Object.freeze([...retryableCodes]),
      initialDelayMs,
      maxDelayMs,
      jitterRatio,
    })
  }
  if (config.mode === 'always') {
    return Object.freeze({ mode: 'always', initialDelayMs, maxDelayMs, jitterRatio })
  }
  throw new Error('retryPolicy.mode must be "normal" or "always"')
}

function backoffDelay(policy, attemptNo) {
  const base = policy.initialDelayMs * 2 ** (attemptNo - 1)
  const capped = Math.min(base, policy.maxDelayMs)
  const jitter = (Math.random() * 2 - 1) * policy.jitterRatio * capped
  return Math.min(policy.maxDelayMs, Math.max(0, Math.round(capped + jitter)))
}

function isOpaqueGeneration(value) {
  return Boolean(
    value &&
      typeof value === 'object' &&
      typeof value.reserve === 'function' &&
      value.signal instanceof AbortSignal,
  )
}

const composedCallbacks = new WeakMap()

function composeCallbacks(first, second, isolate = false) {
  if (!first || first === second) return second ?? first
  if (!second) return first
  const callbacks = [
    ...new Set([...(composedCallbacks.get(first) ?? [first]), ...(composedCallbacks.get(second) ?? [second])]),
  ]
  const result = (...args) => {
    for (const callback of callbacks) {
      if (isolate) {
        try {
          callback(...args)
        } catch {
          /* Non-refusing liveness members cannot suppress each other. */
        }
      } else callback(...args)
    }
  }
  composedCallbacks.set(result, callbacks)
  return result
}

function combineControl(request, control) {
  if (request?.generation && control?.generation && request.generation !== control.generation) {
    throw Object.assign(new Error('GENERATION_CONFLICT'), { code: 'GENERATION_CONFLICT' })
  }
  const generation = control?.generation ?? request?.generation
  if (generation && !isOpaqueGeneration(generation)) {
    throw Object.assign(new Error('GENERATION_UNSUPPORTED'), { code: 'GENERATION_UNSUPPORTED' })
  }
  const signals = [
    ...new Set(
      [request?.signal, control?.signal, generation?.signal].filter((signal) => signal instanceof AbortSignal),
    ),
  ]
  const onStreamActivity = control?.onStreamActivity ?? request?.onStreamActivity
  const onTerminalResponse = control?.onTerminalResponse ?? request?.onTerminalResponse
  return {
    ...(generation ? { generation } : {}),
    // The legacy adapters already capture the prepare-time request callbacks
    // and compose them again with the stream control inside preparedControls.
    // Passing captured callbacks here would invoke them twice; only the
    // per-stream control callbacks belong in this merged control.
    ...(control?.onTransportIssue ? { onTransportIssue: control.onTransportIssue } : {}),
    ...(control?.validateBeforeTransport
      ? { validateBeforeTransport: control.validateBeforeTransport }
      : {}),
    ...(control?.confirmExecution ? { confirmExecution: control.confirmExecution } : {}),
    ...(signals.length ? { signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0] } : {}),
    ...(onStreamActivity ? { onStreamActivity } : {}),
    ...(onTerminalResponse ? { onTerminalResponse } : {}),
    ...(control?.retryOutput ?? request?.retryOutput
      ? { retryOutput: control?.retryOutput ?? request?.retryOutput }
      : {}),
  }
}

function derivePrepared(inner, wrap, retryPolicy) {
  const result = {
    ...inner,
    retryPolicy,
    withOutputCap: (cap) => derivePrepared(inner.withOutputCap(cap), wrap, retryPolicy),
    stream: (control) => wrap(inner.stream.bind(inner), control),
  }
  return result
}

function waitingExecution(innerStream, request, policy) {
  const { firstResponseMs, progressMs } = policy
  return (async function* () {
    const controller = new AbortController(),
      requestId = randomUUID()
    let startedAt = Date.now(),
      issued = !request.generation
    let responseAt, lastProgressAt
    let closed = false,
      quiet = false,
      settled = false,
      terminal
    let terminalResponse
    let timer
    let wake
    const queued = []
    let iterator
    const waitingFor = () => (responseAt === undefined ? 'first-response' : 'progress')
    const activity = (phase, outcome) => {
      queued.push({
        type: 'activity',
        activity: {
          requestId,
          phase,
          startedAt,
          waitingFor: waitingFor(),
          ...(lastProgressAt === undefined ? {} : { lastProgressAt }),
          ...(outcome ? { outcome } : {}),
        },
      })
      wake?.()
    }
    const stop = (error) => {
      if (closed || terminal) return
      terminal = error
      queued.length = 0
      controller.abort(error)
      wake?.()
    }
    const cancellationError = () =>
      Object.assign(new Error('Model request aborted'), { name: 'AbortError', code: 'ABORTED' })
    const abort = () => stop(cancellationError())
    const schedule = () => {
      if (timer !== undefined) clearTimeout(timer)
      if (closed || terminal || !issued) return
      const since = lastProgressAt ?? responseAt ?? startedAt
      const limit = responseAt === undefined ? firstResponseMs : progressMs
      const deadline = limit === 0 ? Infinity : since + limit
      const quietAt = quiet ? Infinity : since + 15_000
      const next = Math.min(deadline, quietAt)
      if (!Number.isFinite(next)) return
      timer = setTimeout(
        () => {
          if (Date.now() >= deadline) {
            const phase = waitingFor()
            stop(
              terminalResponse
                ? Object.assign(new Error(`Model request failed: HTTP ${terminalResponse.httpStatus}`), terminalResponse)
                : Object.assign(
                    new Error(
                      phase === 'first-response'
                        ? 'Model request timed out waiting for first response'
                        : 'Model request timed out waiting for progress',
                    ),
                    { code: 'TIMEOUT', phase },
                  ),
            )
          } else {
            quiet = true
            activity('quiet')
            schedule()
          }
        },
        Math.max(0, next - Date.now()),
      )
    }
    const progress = () => {
      if (closed || terminal) return
      const first = lastProgressAt === undefined
      responseAt ??= Date.now()
      lastProgressAt = Date.now()
      if (quiet || first) {
        quiet = false
        activity('streaming')
      }
      schedule()
    }
    activity('connecting')
    schedule()
    request.signal?.addEventListener('abort', abort, { once: true })
    if (request.signal?.aborted) abort()
    let outcome = 'failed'
    const settle = () => {
      if (settled) return
      settled = true
      closed = true
      if (timer !== undefined) clearTimeout(timer)
      request.signal?.removeEventListener('abort', abort)
      activity('settled', outcome)
    }
    try {
      if (terminal) throw terminal
      iterator = innerStream({
        ...request,
        signal: controller.signal,
        onTransportIssue: composeCallbacks(
          () => {
            if (closed || terminal) return
            issued = true
            startedAt = Date.now()
            responseAt = undefined
            lastProgressAt = undefined
            quiet = false
            schedule()
          },
          request.onTransportIssue,
          true,
        ),
        onTerminalResponse: (hint) => {
          if (closed || terminal) return
          if (
            !['AUTH', 'QUOTA', 'INVALID_ARGUMENT'].includes(hint.code) ||
            !Number.isInteger(hint.httpStatus) ||
            hint.httpStatus < 400 ||
            hint.httpStatus >= 500 ||
            hint.httpStatus === 408 ||
            hint.httpStatus === 429
          )
            return
          terminalResponse = { code: hint.code, httpStatus: hint.httpStatus }
          try {
            request.onTerminalResponse?.(terminalResponse)
          } catch {
            /* Diagnostic observer. */
          }
        },
        onStreamActivity: (kind) => {
          if (closed || terminal) return
          if (kind === 'response-start' && responseAt === undefined) {
            responseAt = Date.now()
            quiet = false
            activity('streaming')
            schedule()
          } else if (kind === 'tool-arguments') progress()
          try {
            request.onStreamActivity?.(kind)
          } catch {
            /* Diagnostic observer. */
          }
        },
      })[Symbol.asyncIterator]()
      let pending = false
      let next
      while (true) {
        if (terminal) throw terminal
        while (queued.length) yield queued.shift()
        if (terminal) throw terminal
        if (!pending) {
          pending = true
          void Promise.resolve().then(() => iterator.next()).then(
            (result) => {
              if (!closed) {
                next = { result }
                wake?.()
              }
            },
            (error) => {
              if (!closed) {
                next = { error }
                wake?.()
              }
            },
          )
        }
        await new Promise((resolve) => {
          wake = resolve
          if (next !== undefined || queued.length > 0 || terminal) resolve()
        })
        wake = undefined
        if (terminal) throw terminal
        if (next === undefined) continue
        const result = next
        next = undefined
        pending = false
        if ('error' in result) throw result.error
        if (result.result.done) {
          outcome = 'completed'
          settle()
          break
        }
        const event = result.result.value
        if (
          event.type === 'tool_call' ||
          ((event.type === 'text/chunk' || event.type === 'reasoning') && event.text.length > 0)
        )
          progress()
        if (event.type === 'end' || event.type === 'error') {
          outcome = event.type === 'end' ? 'completed' : 'failed'
          settle()
        }
        while (queued.length) yield queued.shift()
        if (terminal && event.type !== 'usage') throw terminal
        yield event
        if (event.type === 'end' || event.type === 'error') break
      }
    } catch (error) {
      outcome = request.signal?.aborted ? 'cancelled' : 'failed'
      settle()
      while (queued.length) yield queued.shift()
      throw request.signal?.aborted ? cancellationError() : error
    } finally {
      closed = true
      if (timer !== undefined) clearTimeout(timer)
      request.signal?.removeEventListener('abort', abort)
      controller.abort()
      if (iterator?.return) void Promise.resolve().then(() => iterator.return()).catch(() => {})
    }
    while (queued.length) yield queued.shift()
  })()
}

async function prepareCompatible(client, captured) {
  if (typeof client.prepare === 'function') return await client.prepare(captured)
  return createFallbackPrepared(client, captured)
}

export function createWaitingGuard(client, policy) {
  const capturedPolicy = { firstResponseMs: policy.firstResponseMs, progressMs: policy.progressMs }
  const validateIngress = client.validateBeforeSnapshot?.bind(client)
  for (const value of [capturedPolicy.firstResponseMs, capturedPolicy.progressMs]) {
    if (!Number.isFinite(value) || value < 0)
      throw new Error('Model wait deadlines must be non-negative finite milliseconds')
  }
  async function prepare(request) {
    validateIngress?.(request)
    const captured = snapshotModelData(request)
    throwIfAborted(captured.signal)
    const prepared = await prepareCompatible(client, captured)
    const retryPolicy = prepared.retryPolicy ?? Object.freeze({ mode: 'off', maxRetries: 0 })
    return derivePrepared(
      prepared,
      (innerStream, control) => {
        const merged = combineControl(captured, control)
        if (retryPolicy.mode !== 'off' && control?.retryBudget !== undefined) merged.retryBudget = control.retryBudget
        return waitingExecution(innerStream, merged, capturedPolicy)
      },
      retryPolicy,
    )
  }
  const wrapped = {
    get executionIdentity() {
      return client.executionIdentity
    },
    prepare,
    async *stream(request) {
      let prepared
      try {
        prepared = await prepare(request)
      } catch (error) {
        if (
          request?.signal?.aborted ||
          !(error instanceof Error) ||
          !error.legacyErrorEvent
        )
          throw error
        yield { type: 'error', error }
        return
      }
      yield* prepared.stream()
    },
  }
  if (validateIngress)
    Object.defineProperty(wrapped, 'validateBeforeSnapshot', {
      value: validateIngress,
      enumerable: false,
      configurable: false,
      writable: false,
    })
  const dispose = client.dispose
  if (typeof dispose === 'function')
    Object.defineProperty(wrapped, 'dispose', {
      value: dispose.bind(client),
      enumerable: false,
      configurable: false,
      writable: false,
    })
  for (const key of ['extensions', 'retainProviderContinuation']) {
    if (!(key in client)) continue
    Object.defineProperty(wrapped, key, {
      get: () => client[key],
      enumerable: false,
      configurable: false,
    })
  }
  return wrapped
}

function retryingExecution(innerStream, request, control, policy, metadata, carried) {
  return (async function* () {
    const requestId = randomUUID()
    throwIfAborted(request.signal)
    let attemptNo = carried?.retriesUsed ?? 0
    let maxRetries = policy.mode === 'normal' ? policy.maxRetries : undefined
    if (carried !== undefined) {
      if (!Number.isSafeInteger(carried?.maxRetries) || !Number.isSafeInteger(attemptNo) ||
          attemptNo < 1 || attemptNo > carried.maxRetries || (maxRetries !== undefined && attemptNo > maxRetries))
        throw Object.assign(Error('MODEL_RETRY_UNCONFIRMED'), { code: 'MODEL_RETRY_UNCONFIRMED' })
      maxRetries = Math.min(maxRetries ?? carried.maxRetries, carried.maxRetries)
    }
    let recovery
    while (true) {
      throwIfAborted(request.signal)
      if (recovery) yield { type: 'retry', retry: { ...recovery, phase: 'attempting' } }
      throwIfAborted(request.signal)
      let produced = false
      let failure
      let failed = false
      let failureEvent
      const pendingUsage = []
      try {
        // A parser can have partial arguments before it can emit a tool_call.
        // Treat this as output even if the stream never finishes its batch.
        for await (const ev of innerStream({
          ...control, signal: request.signal,
          onStreamActivity(kind) {
            if (kind === 'tool-arguments') produced = true
            control.onStreamActivity?.(kind)
          },
        })) {
          if (ev.type === 'usage') pendingUsage.push(ev)
          throwIfAborted(request.signal)
          const output =
            ev.type === 'tool_call' ||
            ((ev.type === 'text/chunk' || ev.type === 'reasoning') && ev.text.length > 0)
          if (output) produced = true
          if (ev.type === 'usage') continue
          if (ev.type === 'error') {
            failure = ev.error
            failureEvent = ev
            failed = true
            break
          }
          if (recovery && (output || ev.type === 'end')) {
            yield { type: 'retry', retry: { ...recovery, phase: 'recovered' } }
            recovery = undefined
          }
          if (ev.type === 'end') {
            yield* pendingUsage.splice(0)
            throwIfAborted(request.signal)
            yield ev
            return
          }
          throwIfAborted(request.signal)
          yield ev
        }
      } catch (error) {
        failure = error
        failed = true
      }
      yield* pendingUsage.splice(0)
      throwIfAborted(request.signal)
      if (!failed) {
        if (recovery) yield { type: 'retry', retry: { ...recovery, phase: 'recovered' } }
        return
      }
      if (failure?.code?.startsWith?.('GENERATION_') || failure?.code?.startsWith?.('EXECUTION_'))
        throw failure
      const code = retryErrorCode(failure)
      const retryable =
        !TERMINAL_CODES.has(code ?? '') &&
        (policy.mode === 'always' || policy.retryableCodes.includes(code ?? ''))
      const budgetExhausted = maxRetries !== undefined && attemptNo >= maxRetries
      const serverWait =
        typeof failure?.retryAfterAt === 'number' && Number.isFinite(failure.retryAfterAt)
          ? Math.max(0, failure.retryAfterAt - Date.now())
          : 0
      if (retryable && (!produced || request.retryOutput === 'discard') && !budgetExhausted && serverWait <= 60_000) {
        attemptNo++
        const capacityLimited = isCapacityError(failure)
        const capacityDelay = Math.round(10_000 * (1 + (Math.random() * 2 - 1) * policy.jitterRatio))
        const delayMs = Math.max(
          serverWait,
          capacityLimited ? Math.max(1_000, capacityDelay) : backoffDelay(policy, attemptNo),
        )
        recovery = {
          requestId,
          phase: 'waiting',
          attempt: attemptNo,
          ...(maxRetries !== undefined ? { maxRetries } : {}),
          delayMs,
          nextAttemptAt: Date.now() + delayMs,
          code: capacityLimited
            ? 'CAPACITY'
            : code && /^[A-Z][A-Z0-9_]{0,63}$/.test(code)
              ? code
              : 'UNKNOWN',
          ...(failure?.httpStatus === undefined ? {} : { httpStatus: failure.httpStatus }),
          ...(metadata?.providerId === undefined ? {} : { providerId: metadata.providerId.slice(0, 256) }),
          ...(metadata?.modelId === undefined ? {} : { modelId: metadata.modelId.slice(0, 256) }),
          ...(request.retryOutput === 'discard' ? { discardOutput: true } : {}),
        }
        yield { type: 'retry', retry: recovery }
        throwIfAborted(request.signal)
        while (Date.now() < recovery.nextAttemptAt)
          await delay(Math.max(1, recovery.nextAttemptAt - Date.now()), undefined, { signal: request.signal })
        continue
      }
      if (failureEvent && !budgetExhausted) {
        yield failureEvent
        return
      }
      throw failure
    }
  })()
}

export function createRetryingClient(client, policy, metadata) {
  const retryPolicy = Object.freeze({
    mode: policy.mode,
    maxRetries: policy.mode === 'normal' ? policy.maxRetries : 5,
  })
  const validateIngress = client.validateBeforeSnapshot?.bind(client)
  async function prepare(request) {
    validateIngress?.(request)
    const captured = snapshotModelData(request)
    throwIfAborted(captured.signal)
    const prepared = await prepareCompatible(client, captured)
    return derivePrepared(
      prepared,
      (innerStream, control) => {
        const merged = combineControl(captured, control)
        return retryingExecution(innerStream, merged, merged, policy, metadata, control?.retryBudget)
      },
      retryPolicy,
    )
  }
  const wrapped = {
    get executionIdentity() {
      return client.executionIdentity
    },
    prepare,
    async *stream(request) {
      let prepared
      try {
        prepared = await prepare(request)
      } catch (error) {
        if (request?.signal?.aborted || !(error instanceof Error) || !error.legacyErrorEvent) throw error
        yield { type: 'error', error }
        return
      }
      yield* prepared.stream()
    },
  }
  if (validateIngress)
    Object.defineProperty(wrapped, 'validateBeforeSnapshot', {
      value: validateIngress,
      enumerable: false,
      configurable: false,
      writable: false,
    })
  const dispose = client.dispose
  if (typeof dispose === 'function')
    Object.defineProperty(wrapped, 'dispose', {
      value: dispose.bind(client),
      enumerable: false,
      configurable: false,
      writable: false,
    })
  for (const key of ['extensions', 'retainProviderContinuation']) {
    if (!(key in client)) continue
    Object.defineProperty(wrapped, key, {
      get: () => client[key],
      enumerable: false,
      configurable: false,
    })
  }
  return wrapped
}

function adapterConfig(profile, model, extra, fetch) {
  const headers = profile.headers
  const shared = {
    apiKey: profile.apiKey ?? '',
    baseUrl: profile.baseUrl,
    model,
    providerId: profile.name,
    executionIdentity: profile.executionIdentity,
    options: extra,
    inputModalities: profile.inputModalities,
  }
  switch (profile.protocol) {
    case 'openai-responses':
      return {
        kind: 'neo',
        key: 'responses',
        config: {
          ...shared,
          ...(profile.codexSubscription !== undefined
            ? { codexSubscription: profile.codexSubscription }
            : {}),
          ...(profile.resolveCodexAuth !== undefined
            ? { resolveCodexAuth: profile.resolveCodexAuth }
            : {}),
          ...(profile.promptCache !== undefined ? { promptCache: profile.promptCache } : {}),
          ...(profile.nativeToolSearch !== undefined ? { nativeToolSearch: profile.nativeToolSearch } : {}),
          ...(profile.nativeProgrammatic !== undefined ? { nativeProgrammatic: profile.nativeProgrammatic } : {}),
          ...(headers !== undefined ? { headers } : {}),
          // Host-owned Neo transport; the adapter never resolves global fetch.
          fetch,
        },
      }
    case 'openai-compatible':
      return {
        kind: 'neo',
        key: 'chat',
        config: {
          ...shared,
          maxTokensField: profile.maxTokensField,
          usageInStream: profile.usageInStream,
          ...(profile.promptCache !== undefined ? { promptCache: profile.promptCache } : {}),
          ...(headers !== undefined ? { headers } : {}),
          // Host-owned Neo transport; the adapter never resolves global fetch.
          fetch,
        },
      }
    case 'anthropic-messages':
      return {
        kind: 'neo',
        key: 'messages',
        config: {
          ...shared,
          ...(profile.promptCache !== undefined ? { promptCache: profile.promptCache } : {}),
          ...(profile.nativeToolSearch !== undefined ? { nativeToolSearch: profile.nativeToolSearch } : {}),
          ...(profile.nativeProgrammatic !== undefined ? { nativeProgrammatic: profile.nativeProgrammatic } : {}),
          ...(headers !== undefined ? { headers } : {}),
          // Host-owned Neo transport; the adapter never resolves global fetch.
          fetch,
        },
      }
    case 'gemini':
      return {
        kind: 'neo',
        key: 'gemini',
        config: {
          ...shared,
          ...(profile.promptCache !== undefined ? { promptCache: profile.promptCache } : {}),
          ...(headers !== undefined ? { headers } : {}),
          // Host-owned Neo transport; the adapter never resolves global fetch.
          fetch,
        },
      }
    case 'bedrock':
      return {
        kind: 'neo',
        key: 'bedrock',
        config: {
          model,
          providerId: profile.name,
          executionIdentity: profile.executionIdentity,
          options: extra,
          inputModalities: profile.inputModalities,
          ...(profile.region !== undefined ? { region: profile.region } : {}),
          ...(profile.profile !== undefined ? { profile: profile.profile } : {}),
          ...(profile.runtimeOptions !== undefined ? { runtimeOptions: profile.runtimeOptions } : {}),
        },
      }
    default:
      throw new Error(`unknown provider protocol: ${String(profile.protocol)}`)
  }
}

/**
 * Production builder: Chat, Responses, Messages, Gemini and Bedrock all use
 * Neo adapters (OpenAI-compatible, Responses, Anthropic, Gemini and the real
 * AWS SDK Bedrock adapter). It maps the Neo profile to the public factory
 * config, then owns the waiting/retry wrappers the old provider buildModelClient
 * supplied. The legacy `load` argument is accepted for caller compatibility but
 * is never consulted: no legacy protocol adapter is loadable.
 */
export function createLegacyModelClientBuilder(_load, { fetch = systemFetch } = {}) {
  return function buildClient(profile, model, extra) {
    if (profile.codexSubscription && profile.protocol !== 'openai-responses')
      throw new Error('Codex subscription credentials require the Responses protocol')
    validatePromptCacheConfig(profile.promptCache)
    const { key, config } = adapterConfig(profile, model, extra, fetch)
    for (const value of profile.modelWait
      ? [profile.modelWait.firstResponseMs, profile.modelWait.progressMs]
      : []) {
      if (!Number.isFinite(value) || value < 0)
        throw new Error('Model wait deadlines must be non-negative finite milliseconds')
    }
    const retryPolicy =
      profile.retryPolicy !== undefined ? resolveRetryPolicy(profile.retryPolicy) : undefined
    let built
    const rawClient =
      key === 'responses'
        ? createOpenAIResponsesClient(config)
        : key === 'messages'
          ? createAnthropicClient(config)
          : key === 'gemini'
            ? createGeminiClient(config)
            : key === 'bedrock'
              ? createBedrockClient(config)
              : createOpenAICompatibleClient(config)
    async function resolveClient() {
      if (built) return built
      if (!rawClient || typeof rawClient.stream !== 'function')
        throw new Error(`Protocol adapter "${key}" did not return a model client`)
      let client = profile.modelWait ? createWaitingGuard(rawClient, profile.modelWait) : rawClient
      if (retryPolicy !== undefined) {
        client = createRetryingClient(client, retryPolicy, {
          providerId: profile.name,
          modelId: model,
        })
      }
      built = client
      return built
    }
    const builder = {
      get executionIdentity() {
        return built?.executionIdentity
      },
      async prepare(request) {
        const client = await resolveClient()
        client.validateBeforeSnapshot?.(request)
        const captured = snapshotModelData(request)
        throwIfAborted(captured.signal)
        return prepareCompatible(client, captured)
      },
      async *stream(request) {
        const client = await resolveClient()
        yield* client.stream(request)
      },
    }
    if (typeof rawClient.validateBeforeSnapshot === 'function')
      Object.defineProperty(builder, 'validateBeforeSnapshot', {
        value: (request) => rawClient.validateBeforeSnapshot(request),
        enumerable: false,
        configurable: false,
        writable: false,
      })
    if (typeof rawClient.dispose === 'function')
      Object.defineProperty(builder, 'dispose', {
        value: () => rawClient.dispose(),
        enumerable: false,
        configurable: false,
        writable: false,
      })
    for (const key of ['extensions', 'retainProviderContinuation']) {
      if (!(key in rawClient)) continue
      Object.defineProperty(builder, key, {
        get: () => rawClient[key],
        enumerable: false,
        configurable: false,
      })
    }
    return builder
  }
}
