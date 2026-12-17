import type { LLMRequest } from "./types.ts"
import { localValidationRejection, sanitizePreparedValidation, type PreparedValidation } from "./validation.ts"

/** Payload-free diagnostic contract. Messages are derived from canonical reasons. */
export interface ModelFailureFacts {
  code: string
  httpStatus?: number
  providerCode?: string
  providerType?: string
  parameter?: string
  requestId?: string
  reason?:
    | "context-limit"
    | "output-limit"
    | "request-size"
    | "media-limit"
    | "schema"
    | "message-order"
    | "unsupported-parameter"
    | "binding"
    | "native-replay"
    | "unknown"
  validation?: PreparedValidation
  inputTokens?: number
  contextLimit?: number
  outputLimit?: number
  message: string
}

export const terminalErrorCodes = new Set([
  "ABORTED",
  "AUTH",
  "INVALID_API_KEY",
  "QUOTA",
  "CONTEXT_WINDOW_EXCEEDED",
  "CONTEXT_INPUT_STALE",
  "EXECUTION_IDENTITY_CHANGED",
  "INVALID_ARGUMENT",
  "MALFORMED_RESPONSE",
  "TLS",
])
export const canonicalErrorCodes = new Set([
  ...terminalErrorCodes,
  "RATE_LIMIT",
  "SERVER",
  "TIMEOUT",
  "TRANSPORT",
  "EMPTY_RESPONSE",
  "UNKNOWN",
])

/** A transport may close cleanly before its protocol confirms completion. */
export function streamEndedBeforeTerminal(message: string) {
  return {
    type: "error",
    error: markSafeModelError(Object.assign(new Error(message), { code: "TRANSPORT" })),
  } as const
}

export function errorRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : undefined
}

/** Read one property of an untrusted rejection without letting a getter or
 * Proxy trap escape classification. Classifiers never call instanceof here:
 * that can itself invoke a hostile getPrototypeOf trap. */
function safeRead(value: unknown, key: PropertyKey): { ok: boolean; value?: unknown } {
  if (value === null || (typeof value !== "object" && typeof value !== "function"))
    return { ok: true, value: undefined }
  try {
    return { ok: true, value: (value as Record<PropertyKey, unknown>)[key] }
  } catch {
    return { ok: false }
  }
}

function readAny(value: unknown, key: PropertyKey): unknown {
  const read = safeRead(value, key)
  return read.ok ? read.value : undefined
}

function readRecord(value: unknown, key: PropertyKey): Record<string, unknown> | undefined {
  return errorRecord(readAny(value, key))
}

function safeLocalValidationRejection(value: unknown) {
  try {
    return localValidationRejection(value)
  } catch {
    return undefined
  }
}

/** Detect getter/Proxy rejection values without letting any trap escape. */
function isHostileRejection(value: unknown, seen = new Set<object>()): boolean {
  if (value === null || (typeof value !== "object" && typeof value !== "function")) return false
  const object = value as object
  if (seen.has(object)) return false
  seen.add(object)
  for (const key of [
    "name",
    "message",
    "code",
    "cause",
    "httpStatus",
    "status",
    "retryAfterAt",
    "capacityLimited",
    "modelFailure",
    "data",
    "$metadata",
  ]) {
    const read = safeRead(object, key)
    if (!read.ok) return true
  }
  try {
    Object.getPrototypeOf(object)
    Reflect.ownKeys(object)
    Object.getOwnPropertyDescriptor(object, "name")
  } catch {
    return true
  }
  const cause = safeRead(object, "cause")
  return cause.ok ? isHostileRejection(cause.value, seen) : true
}

export function errorChain(error: unknown): Record<string, unknown>[] {
  const result: Record<string, unknown>[] = []
  let value = errorRecord(error)
  for (let index = 0; index < 5 && value && !result.includes(value); index++) {
    result.push(value)
    const cause = safeRead(value, "cause")
    value = cause.ok ? errorRecord(cause.value) : undefined
  }
  return result
}

/** Invalid SSE/JSON. Payload text is deliberately excluded from diagnostics. */
export class SSEParseError extends Error {
  constructor(_text: string) {
    super("malformed SSE chunk")
    this.name = "SSEParseError"
  }
}

const safeBoundaryErrors = new WeakSet<object>()

/**
 * Brand a fixed, payload-free error created by trusted protocol code so the
 * stream boundary may preserve its specific explanation. Never brand errors
 * whose message/metadata came from a provider or transport exception.
 */
export function markSafeModelError<T extends Error>(error: T): T {
  safeBoundaryErrors.add(error)
  return error
}

/** Fixed, payload-free abort error. Never retains a caller-supplied abort reason. */
export function modelAbortError(message = "Model request aborted"): Error {
  return markSafeModelError(
    Object.assign(new Error(message), { name: "AbortError", code: "ABORTED" }),
  )
}

export function throwIfAborted(signal: AbortSignal | undefined, message = "Model request aborted"): void {
  if (signal?.aborted) throw modelAbortError(message)
}

const capacityMessage = /\b(?:selected\s+)?model\s+is\s+at\s+capacity\b/i
const capacityCode = /^(?:server_(?:is_)?overloaded|insufficient_system_resource)$/i

export function normalizedCode(code: string): string {
  if (/^(?:context[ _-]?(?:length|window)[ _-]?(?:exceeded|overflow)|CONTEXT_TOO_LONG)$/i.test(code))
    return "CONTEXT_WINDOW_EXCEEDED"
  if (/^(rate_limit_exceeded|rate_limit_error|ThrottlingException|TooManyRequestsException)$/i.test(code))
    return "RATE_LIMIT"
  if (
    /^(server_error|api_error|overloaded_error|ServiceUnavailableException|InternalServerException|ModelStreamErrorException)$/i.test(
      code,
    ) ||
    capacityCode.test(code)
  )
    return "SERVER"
  if (/^(ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|UND_ERR_SOCKET)$/.test(code))
    return "TRANSPORT"
  if (
    /^(ETIMEDOUT|ESOCKETTIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|TimeoutError)$/.test(
      code,
    )
  )
    return "TIMEOUT"
  if (
    /(?:^|_)(?:CERT(?:IFICATE)?|TLS(?:V\d+)?|SSL(?:V\d+)?|OSSL|SELF_SIGNED|UNABLE_TO_VERIFY)(?:_|$)/.test(code)
  )
    return "TLS"
  if (/^(AbortError|ABORT_ERR|ERR_CANCELED)$/.test(code)) return "ABORTED"
  if (/^(insufficient_quota|billing_hard_limit_reached|quota_exceeded|ServiceQuotaExceededException)$/i.test(code))
    return "QUOTA"
  if (
    /^(invalid_api_key|authentication_error|permission_error|permission_denied|AccessDeniedException|UnrecognizedClientException)$/i.test(
      code,
    )
  )
    return "AUTH"
  if (
    /^(invalid_request_error|invalid_argument|not_found_error|request_too_large|ValidationException)$/i.test(code)
  )
    return "INVALID_ARGUMENT"
  return code
}

/** Only precise provider diagnostics at the beginning of a message confirm overflow.
 * Quoted context phrases in schema/tool data cannot authorize recovery. */
export function contextMessage(message: string): boolean {
  const text = message.replace(
    /^(?:(?:Error|RpcError|SdkRunError):\s*|model stream error:\s*|(?:invalid_request_error|ValidationException):\s*|\d{3}:\s*)+/i,
    "",
  )
  if (
    /^(?:the )?input token count \(\d+\) exceeds the maximum number of tokens allowed \(\d+\)/i.test(text) ||
    /^input length and [`]?max_tokens[`]? exceed context limit:\s*\d+\s*\+\s*\d+\s*>\s*\d+/i.test(text) ||
    /^too many input tokens\.\s*max input tokens:\s*\d+/i.test(text)
  )
    return true
  return /^(?:context[ _-]?(?:length|window)[ _-]?(?:exceeded|overflow)\b|CONTEXT_TOO_LONG\b|prompt is too long\b|(?:the )?input (?:length|token count) exceeds (?:the )?(?:maximum )?context (?:length|window)\b|input is too long for (?:the )?(?:requested )?model\b|(?:your )?(?:input|request) (?:exceeds|exceeded) (?:the )?(?:model'?s? )?(?:maximum )?context (?:length|window)\b|this model'?s maximum context length is\b)/i.test(
    text,
  )
}

export function retryErrorCode(error: unknown): string | undefined {
  const chain = errorChain(error)
  const candidates = chain.map((value) => {
    const metadata = readRecord(value, "$metadata")
    const httpStatus = readAny(value, "httpStatus")
    const metadataStatus = metadata === undefined ? undefined : readAny(metadata, "httpStatusCode")
    const status = httpStatus ?? metadataStatus
    const attached =
      readRecord(value, "modelFailure") ?? readRecord(readRecord(value, "data"), "modelFailure")
    const rawCode = readAny(value, "code")
    const rawName = readAny(value, "name")
    const identity =
      typeof rawCode === "string"
        ? normalizedCode(rawCode)
        : typeof rawName === "string" && normalizedCode(rawName) !== rawName
          ? normalizedCode(rawName)
          : undefined
    const attachedCode = attached === undefined ? undefined : readAny(attached, "code")
    const code =
      rawName === "AbortError"
        ? "ABORTED"
        : rawName === "SSEParseError" || rawName === "SyntaxError"
          ? "MALFORMED_RESPONSE"
          : identity && ["ABORTED", "AUTH", "INVALID_API_KEY", "QUOTA", "TLS"].includes(identity)
            ? identity
            : typeof attachedCode === "string" && canonicalErrorCodes.has(attachedCode)
              ? attachedCode
              : identity
    const rawMessage = readAny(value, "message")
    return {
      code,
      status,
      local: safeLocalValidationRejection(attached),
      message: typeof rawMessage === "string" ? rawMessage.slice(0, 8192) : "",
    }
  })
  // Cancellation, credentials, quota and TLS cannot be overridden by body text.
  for (const item of candidates) {
    if (item.code && ["ABORTED", "AUTH", "INVALID_API_KEY", "QUOTA", "TLS"].includes(item.code))
      return item.code
    if (item.status === 401 || item.status === 403) return "AUTH"
    if (item.status === 402) return "QUOTA"
  }
  if (candidates.some((item) => item.local)) return "INVALID_ARGUMENT"
  for (const item of candidates) {
    if (item.code && item.code !== "INVALID_ARGUMENT") return item.code
    if (contextMessage(item.message)) return "CONTEXT_WINDOW_EXCEEDED"
  }
  for (const item of candidates) {
    if (item.code) return item.code
    if (item.status === 429) return "RATE_LIMIT"
    if (typeof item.status === "number" && item.status >= 500 && item.status <= 599) return "SERVER"
  }
  const message =
    candidates.map((item) => item.message).join(" ") ||
    (typeof error === "string" ? error.slice(0, 8192) : "")
  if (contextMessage(message)) return "CONTEXT_WINDOW_EXCEEDED"
  if (
    /(?:quota|balance|credit|budget|usage[\s_-]limit)[\s_-]?(?:exceeded|exhausted|reached|depleted)|insufficient_quota|billing|payment required|not enough (?:credit|balance)/i.test(
      message,
    )
  )
    return "QUOTA"
  if (/malformed|invalid (?:tool|function).*argument|invalid json/i.test(message)) return "MALFORMED_RESPONSE"
  if (/\b(?:401|403)\b|invalid.api.key|authentication|unauthorized|permission denied/i.test(message)) return "AUTH"
  if (/certificate|self.signed|unable to verify|\bTLS\b|\bSSL\b/i.test(message)) return "TLS"
  if (/429|rate[\s_-]limit|too many requests/i.test(message)) return "RATE_LIMIT"
  if (/timeout|timed?\s?out|ETIMEDOUT/i.test(message)) return "TIMEOUT"
  if (/ECONNRESET|ECONNREFUSED|EPIPE|ENOTFOUND|fetch failed|network error|socket hang up/i.test(message))
    return "TRANSPORT"
  if (/\b5\d\d\b|internal server|bad gateway|service unavailable/i.test(message) || capacityMessage.test(message))
    return "SERVER"
  return undefined
}

export function isModelCapacityError(error: unknown): boolean {
  return errorChain(error).some((value) => {
    if (readAny(value, "capacityLimited") === true) return true
    const code = readAny(value, "code")
    if (typeof code === "string" && capacityCode.test(code)) return true
    const message = readAny(value, "message")
    return typeof message === "string" && capacityMessage.test(message)
  })
}

const providerNames =
  /^(?:context_length_exceeded|context_window_exceeded|CONTEXT_TOO_LONG|invalid_request_error|invalid_argument|not_found_error|request_too_large|rate_limit_exceeded|rate_limit_error|server_error|api_error|overloaded_error|server_is_overloaded|server_overloaded|insufficient_quota|billing_hard_limit_reached|quota_exceeded|invalid_api_key|authentication_error|permission_error|permission_denied|ValidationException|ServiceQuotaExceededException|AccessDeniedException|UnrecognizedClientException|ThrottlingException|TooManyRequestsException|ServiceUnavailableException|InternalServerException|ModelStreamErrorException|INVALID_ARGUMENT|RESOURCE_EXHAUSTED|UNAUTHENTICATED|PERMISSION_DENIED|INTERNAL|UNAVAILABLE)$/i
const parameters = new Set([
  "messages",
  "input",
  "prompt",
  "tools",
  "max_tokens",
  "max_output_tokens",
  "max_completion_tokens",
  "generationConfig.maxOutputTokens",
  "model",
  "temperature",
  "thinking",
  "thinking.budget_tokens",
])
const reasons = new Set<NonNullable<ModelFailureFacts["reason"]>>([
  "context-limit",
  "output-limit",
  "request-size",
  "media-limit",
  "schema",
  "message-order",
  "unsupported-parameter",
  "binding",
  "native-replay",
  "unknown",
])
const explanations: Record<string, string> = {
  "context-limit": "Model input exceeds the context window.",
  "output-limit": "Requested model output exceeds the output limit.",
  "request-size": "Model request exceeds the request size limit.",
  schema: "Model request schema is invalid.",
  "media-limit": "Model request exceeds a media limit.",
  "message-order": "Model request message order is invalid.",
  "unsupported-parameter": "Model request contains an unsupported parameter.",
  binding: "Model request does not match its selected binding.",
  "native-replay": "Model request native replay is incompatible.",
  AUTH: "Model authentication failed.",
  INVALID_API_KEY: "Model authentication failed.",
  QUOTA: "Model quota is exhausted.",
  ABORTED: "Model request was aborted.",
  TLS: "Model TLS connection failed.",
  RATE_LIMIT: "Model request was rate limited.",
  TIMEOUT: "Model request timed out.",
  TRANSPORT: "Model transport failed.",
  SERVER: "Model service failed.",
  MALFORMED_RESPONSE: "Model response is malformed.",
  EMPTY_RESPONSE: "Model response is empty.",
}
const numeric = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0
const requestId = (value: unknown): value is string =>
  typeof value === "string" &&
  /^(?:req[-_][a-zA-Z0-9_-]{1,120}|[a-f0-9]{8}-[a-f0-9-]{27,36}|aws-[a-zA-Z0-9-]{1,100}|[a-f0-9]{16,128})$/i.test(
    value,
  )

/** Revalidate at every process/storage boundary; never trust an incoming message. */
export function safeModelFailureFacts(value: unknown): ModelFailureFacts | undefined {
  try {
    return safeModelFailureFactsImpl(value)
  } catch {
    return undefined
  }
}

function safeModelFailureFactsImpl(value: unknown): ModelFailureFacts | undefined {
  const source = errorRecord(value)
  if (!source || typeof source.code !== "string" || !canonicalErrorCodes.has(source.code)) return undefined
  const reason: NonNullable<ModelFailureFacts["reason"]> =
    source.code === "CONTEXT_WINDOW_EXCEEDED"
      ? "context-limit"
      : source.code === "INVALID_ARGUMENT" &&
          source.reason !== "context-limit" &&
          reasons.has(source.reason as NonNullable<ModelFailureFacts["reason"]>)
        ? (source.reason as NonNullable<ModelFailureFacts["reason"]>)
        : "unknown"
  const result: ModelFailureFacts = {
    code: source.code,
    reason,
    message: explanations[reason] ?? explanations[source.code] ?? "Model request failed.",
  }
  const validation = sanitizePreparedValidation(source.validation)
  if (
    validation &&
    (source.code !== "INVALID_ARGUMENT" || validation.status !== "invalid" || localValidationRejection(source))
  )
    result.validation = validation
  if (numeric(source.httpStatus) && source.httpStatus >= 100 && source.httpStatus <= 599)
    result.httpStatus = source.httpStatus
  for (const key of ["providerCode", "providerType"] as const)
    if (typeof source[key] === "string" && providerNames.test(source[key])) result[key] = source[key]
  if (typeof source.parameter === "string" && parameters.has(source.parameter))
    result.parameter = source.parameter
  if (requestId(source.requestId)) result.requestId = source.requestId
  for (const key of ["inputTokens", "contextLimit", "outputLimit"] as const)
    if (numeric(source[key])) result[key] = source[key]
  return result
}

export function modelFailureFacts(error: unknown): ModelFailureFacts | undefined {
  const chain = errorChain(error)
  const code = retryErrorCode(error)
  if (!code || !canonicalErrorCodes.has(code)) return undefined
  const result: ModelFailureFacts = {
    code,
    message: "",
    reason: code === "CONTEXT_WINDOW_EXCEEDED" ? "context-limit" : "unknown",
  }
  if (code === "INVALID_ARGUMENT") {
    for (const source of chain) {
      const data = readRecord(source, "data")
      const local =
        safeLocalValidationRejection(readAny(source, "modelFailure")) ??
        safeLocalValidationRejection(data === undefined ? undefined : readAny(data, "modelFailure"))
      if (local) return safeModelFailureFacts({ code, reason: local.reason, validation: local.report })
    }
  }
  for (const source of chain) {
    const data = readRecord(source, "data")
    const attached =
      safeModelFailureFacts(readAny(source, "modelFailure")) ??
      safeModelFailureFacts(data === undefined ? undefined : readAny(data, "modelFailure"))
    if (attached) return safeModelFailureFacts({ ...attached, code })
    const metadata = readRecord(source, "$metadata")
    const status =
      readAny(source, "httpStatus") ??
      (metadata === undefined ? undefined : readAny(metadata, "httpStatusCode"))
    const parsed = providerFailureFacts(source, code, numeric(status) ? status : undefined)
    if (result.reason === "unknown" && parsed.reason !== "unknown") result.reason = parsed.reason
    for (const key of ["inputTokens", "contextLimit", "outputLimit"] as const)
      result[key] ??= parsed[key]
    if (numeric(status) && result.httpStatus === undefined) result.httpStatus = status
    const rawRequestId =
      readAny(source, "requestId") ??
      (metadata === undefined ? undefined : readAny(metadata, "requestId"))
    if (result.requestId === undefined && requestId(rawRequestId))
      result.requestId = rawRequestId as string
    const rawCode = readAny(source, "code")
    if (typeof rawCode === "string" && providerNames.test(rawCode) && normalizedCode(rawCode) === code)
      result.providerCode ??= rawCode
    const rawName = readAny(source, "name")
    if (typeof rawName === "string" && providerNames.test(rawName))
      result.providerType ??= rawName
  }
  return safeModelFailureFacts(result)
}

/** The provider's recognized message is used only to select a reason or parse
 * numeric limits. It is never copied to the facts message. */
export function providerFailureFacts(
  source: Record<string, unknown>,
  code: string,
  httpStatus?: number,
  id?: string,
): ModelFailureFacts {
  try {
    return providerFailureFactsImpl(source, code, httpStatus, id)
  } catch {
    return safeModelFailureFacts({
      code: canonicalErrorCodes.has(code) ? code : "UNKNOWN",
      reason: "unknown",
    })!
  }
}

function providerFailureFactsImpl(
  source: Record<string, unknown>,
  code: string,
  httpStatus?: number,
  id?: string,
): ModelFailureFacts {
  const message = typeof source.message === "string" ? source.message.slice(0, 8192) : ""
  const reason: NonNullable<ModelFailureFacts["reason"]> =
    code === "CONTEXT_WINDOW_EXCEEDED"
      ? "context-limit"
      : /^(?:request|payload|body).*(?:too large|size limit)/i.test(message) ||
          source.code === "request_too_large" ||
          httpStatus === 413
        ? "request-size"
        : /^(?:max[_ ](?:output[_ ])?tokens|requested output|output tokens).*(?:exceed|limit|maximum)/i.test(
              message,
            )
          ? "output-limit"
          : /^invalid (?:json )?schema|^.*?schema validation failed/i.test(message)
            ? "schema"
            : /^(?:messages? must|invalid message order)/i.test(message)
              ? "message-order"
              : /^(?:unsupported|unknown|unrecognized) parameter/i.test(message)
                ? "unsupported-parameter"
                : "unknown"
  const result: Record<string, unknown> = {
    code,
    httpStatus,
    reason,
    providerCode: source.code,
    providerType: source.type ?? source.name,
    parameter: source.param,
    requestId: id,
  }
  if (reason === "context-limit" || reason === "output-limit") {
    result.inputTokens = source.input_tokens ?? source.inputTokens
    result.contextLimit = source.context_limit ?? source.contextLimit
    result.outputLimit = source.output_limit ?? source.outputLimit
    const pair = /(?:prompt is too long:\s*|input tokens?[: ]+)(\d+)\s*(?:tokens?\s*)?>\s*(\d+)\s*(?:maximum|max|tokens?)/i.exec(
      message,
    )
    if (pair) {
      result.inputTokens ??= Number(pair[1])
      result.contextLimit ??= Number(pair[2])
    }
    const max = /maximum context length is (\d+) tokens.*?(?:requested|resulted in) (\d+) tokens/i.exec(message)
    if (max) {
      result.contextLimit ??= Number(max[1])
      result.inputTokens ??= Number(max[2])
    }
    const gemini = /input token count \((\d+)\) exceeds the maximum number of tokens allowed \((\d+)\)/i.exec(
      message,
    )
    if (gemini) {
      result.inputTokens ??= Number(gemini[1])
      result.contextLimit ??= Number(gemini[2])
    }
    const total = /exceed context limit:\s*(\d+)\s*\+\s*\d+\s*>\s*(\d+)/i.exec(message)
    if (total) {
      result.inputTokens ??= Number(total[1])
      result.contextLimit ??= Number(total[2])
    }
    const inputMax = /max input tokens:\s*(\d+)/i.exec(message)
    if (inputMax) result.contextLimit ??= Number(inputMax[1])
  }
  return safeModelFailureFacts(result)!
}

function safeErrorStatus(error: unknown): number | undefined {
  for (const source of errorChain(error)) {
    const metadata = readRecord(source, "$metadata")
    for (const candidate of [
      readAny(source, "httpStatus"),
      readAny(source, "status"),
      metadata === undefined ? undefined : readAny(metadata, "httpStatusCode"),
    ]) {
      if (
        typeof candidate === "number" &&
        Number.isSafeInteger(candidate) &&
        candidate >= 100 &&
        candidate <= 599
      )
        return candidate
    }
  }
  return undefined
}

function safeRetryAfterAt(error: unknown): number | undefined {
  for (const source of errorChain(error)) {
    const candidate = readAny(source, "retryAfterAt")
    if (typeof candidate === "number" && Number.isFinite(candidate) && candidate >= 0)
      return candidate
  }
  return undefined
}

function safeFailureMetadata(error: unknown, code: string): Record<string, unknown> | undefined {
  const facts = modelFailureFacts(error)
  if (!facts) return undefined
  return {
    code: canonicalErrorCodes.has(code) ? code : facts.code,
    ...(facts.reason !== undefined ? { reason: facts.reason } : {}),
    ...(facts.httpStatus !== undefined ? { httpStatus: facts.httpStatus } : {}),
    ...(facts.providerCode !== undefined ? { providerCode: facts.providerCode } : {}),
    ...(facts.providerType !== undefined ? { providerType: facts.providerType } : {}),
    ...(facts.parameter !== undefined ? { parameter: facts.parameter } : {}),
    ...(facts.requestId !== undefined ? { requestId: facts.requestId } : {}),
    ...(facts.inputTokens !== undefined ? { inputTokens: facts.inputTokens } : {}),
    ...(facts.contextLimit !== undefined ? { contextLimit: facts.contextLimit } : {}),
    ...(facts.outputLimit !== undefined ? { outputLimit: facts.outputLimit } : {}),
    ...(facts.validation !== undefined ? { validation: facts.validation } : {}),
  }
}

/**
 * Safe boundary for stream read/parse exceptions. Raw messages, stacks,
 * provider payloads and arbitrary causes never enter the returned error: only
 * a canonical code, fixed explanation and allowlisted metadata are retained.
 */
export function normalizeStreamError(
  error: unknown,
  fallbackCode: "TRANSPORT" | "MALFORMED_RESPONSE" | "UNKNOWN" = "TRANSPORT",
): Error {
  if (
    error !== null &&
    (typeof error === "object" || typeof error === "function") &&
    safeBoundaryErrors.has(error)
  )
    return error as Error
  const rawName = readAny(error, "name")
  if (rawName === "SSEParseError")
    return new SSEParseError("")
  const rawCode = retryErrorCode(error)
  if (rawCode === "ABORTED" || rawName === "AbortError")
    return modelAbortError("Model request aborted")
  const code =
    rawCode && canonicalErrorCodes.has(rawCode)
      ? rawCode
      : rawName === "SyntaxError"
        ? "MALFORMED_RESPONSE"
        : fallbackCode
  const httpStatus = safeErrorStatus(error)
  const metadata = safeFailureMetadata(error, code)
  const facts =
    (metadata &&
      safeModelFailureFacts({
        ...metadata,
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      })) ??
    safeModelFailureFacts({
      code,
      reason: code === "MALFORMED_RESPONSE" ? "schema" : "unknown",
      ...(httpStatus !== undefined ? { httpStatus } : {}),
    })!
  const retryAfterAt = safeRetryAfterAt(error)
  return markSafeModelError(
    Object.assign(new Error(facts.message), {
      code,
      modelFailure: facts,
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(retryAfterAt !== undefined ? { retryAfterAt } : {}),
      ...(isModelCapacityError(error) ? { capacityLimited: true } : {}),
    }),
  )
}

const ERROR_BODY_BYTES = 8192
async function readErrorBody(response: Response, signal?: AbortSignal): Promise<string> {
  if (!response.body) return ""
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  // Stop cannot cancel a body it never observes: an error body that trickles
  // (or a proxy that keeps the connection open) used to park the whole turn
  // here even though the request signal had already aborted.
  const onAbort = () => {
    void reader.cancel().catch(() => {})
  }
  if (signal?.aborted) onAbort()
  else signal?.addEventListener("abort", onAbort, { once: true })
  let bytes = 0
  let text = ""
  try {
    while (bytes < ERROR_BODY_BYTES) {
      const next = await reader.read()
      if (signal?.aborted) throw modelAbortError("Request aborted")
      if (next.done) return text + decoder.decode()
      const remaining = ERROR_BODY_BYTES - bytes
      text += decoder.decode(next.value.subarray(0, remaining), { stream: true })
      bytes += next.value.byteLength
    }
    // Cancellation itself may be asynchronous. The error must not wait for an
    // upstream producer to cooperate after its diagnostic bound is reached.
    void reader.cancel().catch(() => {})
    return text + decoder.decode()
  } finally {
    signal?.removeEventListener("abort", onAbort)
    reader.releaseLock()
  }
}

export async function describeHttpError(
  label: string,
  response: Response,
  request?: Pick<LLMRequest, "onTerminalResponse" | "signal">,
): Promise<Error> {
  const status = response.status
  if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
    const code = status === 401 || status === 403 ? "AUTH" : status === 402 ? "QUOTA" : "INVALID_ARGUMENT"
    try {
      request?.onTerminalResponse?.({ code, httpStatus: status })
    } catch {
      /* diagnostic observer */
    }
  }
  let body = ""
  try {
    body = await readErrorBody(response, request?.signal)
  } catch {
    // A broken or aborted error body must not leak its raw read failure.
    // Caller cancellation stays an allowlisted abort; other read failures fall
    // back to classification from status/headers with no provider payload.
    if (request?.signal?.aborted) throw modelAbortError(`${label} request aborted by the caller`)
  }
  let source: Record<string, unknown> = {}
  let bodyRequestId: unknown
  try {
    const parsed = errorRecord(JSON.parse(body))
    source = errorRecord(parsed?.error) ?? parsed ?? {}
    bodyRequestId = parsed?.request_id ?? source.request_id ?? source.requestId
  } catch {
    /* A bounded plain diagnostic may still carry a precise reason. */
  }
  const message = typeof source.message === "string" ? source.message : body
  const providerCode =
    typeof source.code === "string"
      ? source.code
      : typeof source.type === "string"
        ? source.type
        : typeof source.status === "string"
          ? source.status
          : undefined
  const classified = retryErrorCode({ message, code: providerCode, httpStatus: status })
  const capacity = isModelCapacityError({ message, code: providerCode })
  const code =
    classified && terminalErrorCodes.has(classified)
      ? classified
      : status >= 400 && status < 500 && status !== 408 && status !== 429
        ? "INVALID_ARGUMENT"
        : capacity
          ? "SERVER"
          : status === 429
            ? "RATE_LIMIT"
            : status === 408
              ? "TIMEOUT"
              : status >= 500
                ? "SERVER"
                : "INVALID_ARGUMENT"
  const advice = response.headers.get("retry-after")?.trim()
  const now = Date.now()
  const deadline = !advice
    ? NaN
    : /^\d+(?:\.\d+)?$/.test(advice)
      ? now + Number(advice) * 1000
      : Date.parse(advice)
  const capacityLimited = capacity && code === "SERVER"
  const modelFailure = providerFailureFacts(
    { ...source, message, ...(source.code === undefined && providerCode ? { code: providerCode } : {}) },
    code,
    status,
    response.headers.get("request-id") ??
      response.headers.get("x-request-id") ??
      response.headers.get("x-amzn-requestid") ??
      (typeof bodyRequestId === "string" ? bodyRequestId : undefined),
  )
  return markSafeModelError(
    Object.assign(
      new Error(`${label} request failed: ${status}${capacityLimited ? " (model is at capacity)" : ""}`),
      {
        code,
        httpStatus: status,
        modelFailure,
        ...(capacityLimited ? { capacityLimited: true } : {}),
        ...(Number.isFinite(deadline) ? { retryAfterAt: Math.max(now, deadline) } : {}),
      },
    ),
  )
}

/** Chat's explicit SSE failure has no HTTP failure status. Use the same
 * classifier and diagnostic redaction as HTTP, without inventing a status or
 * retaining the provider payload in the Error/cause chain. */
export function describeChatStreamError(value: unknown): Error {
  let source: Record<string, unknown> = {}
  if (value !== null && typeof value === "object") {
    try {
      if (!Array.isArray(value)) source = value as Record<string, unknown>
    } catch {
      /* A revoked or hostile Proxy has no readable provider diagnostic. */
    }
  }
  const rawMessage = readAny(source, "message")
  const rawCode = readAny(source, "code")
  const rawType = readAny(source, "type")
  const message = typeof rawMessage === "string" ? rawMessage.slice(0, 8192) : ""
  const providerCode =
    typeof rawCode === "string"
      ? rawCode.slice(0, 256)
      : typeof rawType === "string"
        ? rawType.slice(0, 256)
        : undefined
  const malformed = !message.trim() && !providerCode?.trim()
  const classified = malformed ? "MALFORMED_RESPONSE" : retryErrorCode({ message, code: providerCode })
  const code = classified && canonicalErrorCodes.has(classified) ? classified : "UNKNOWN"
  const rawRequestId = readAny(source, "request_id")
  const modelFailure = providerFailureFacts(
    {
      message,
      ...(typeof rawCode === "string" ? { code: rawCode.slice(0, 256) } : {}),
      ...(typeof rawType === "string" ? { type: rawType.slice(0, 256) } : {}),
    },
    code,
    undefined,
    typeof rawRequestId === "string" ? rawRequestId : undefined,
  )
  return markSafeModelError(
    Object.assign(new Error(modelFailure.message), {
      code,
      modelFailure,
      ...(code === "SERVER" && isModelCapacityError({ message, code: providerCode })
        ? { capacityLimited: true }
        : {}),
    }),
  )
}

/**
 * Turn a rejected fetch into a message that says why, walking the cause chain
 * and keeping only codes/messages plus the fetch-specific remediation hint.
 * Never includes headers or an API key.
 */
export async function describeTransportError(
  label: string,
  url: string,
  error: unknown,
  options?: { remediation?: "fetch" | "none" },
): Promise<Error> {
  // A caller-initiated abort is NOT a transport fault; naming it as one sends
  // the operator hunting a network problem that does not exist. Never retain
  // the original abort error/reason as a cause.
  // Every diagnostic read is guarded: a rejected Error/Proxy may expose
  // throwing name/message/code/cause getters or prototype traps.
  const rawName = readAny(error, "name")
  if (rawName === "AbortError")
    return modelAbortError(`${label} request aborted by the caller`)
  const hostile = isHostileRejection(error)
  let classified: string | undefined
  try {
    classified = retryErrorCode(error)
  } catch {
    classified = undefined
  }
  if (classified === "ABORTED") return modelAbortError(`${label} request aborted by the caller`)

  // Classification may inspect the private cause chain, but the public error
  // carries only a fixed message, safe canonical code and allowlisted facts.
  const classifiedCode =
    classified &&
    (canonicalErrorCodes.has(classified) || /^[A-Z][A-Z0-9_]{0,63}$/.test(classified))
      ? classified
      : undefined
  const publicCode = hostile ? "TRANSPORT" : classifiedCode
  let parsed: URL | undefined
  try {
    parsed = new URL(url)
  } catch {
    /* no host in the fixed diagnostic */
  }
  const host = parsed?.host
  const where = host ? ` reaching ${host}` : ""
  const suffix = publicCode ? ` (${publicCode})` : ""
  const err = new Error(
    (options?.remediation ?? "fetch") === "none"
      ? `${label} request failed${host ? ` (${host})` : ""}${suffix}`
      : `${label} transport failure${where}${suffix}` +
          " — the host-provided transport could not complete the request; check its proxy and TLS" +
          " trust configuration. A plain Node global fetch ignores HTTP(S)_PROXY unless the" +
          " process is started with NODE_USE_ENV_PROXY=1 (--use-env-proxy); behind a" +
          " TLS-inspecting gateway it also needs NODE_EXTRA_CA_CERTS pointing to the approved" +
          " CA bundle. Those two process-start settings apply only to plain Node fetch.",
  )
  if (publicCode !== undefined) Object.assign(err, { code: publicCode })
  if (hostile) {
    Object.assign(err, {
      modelFailure: safeModelFailureFacts({ code: "TRANSPORT", reason: "unknown" })!,
    })
    return markSafeModelError(err)
  }
  let modelFailure: ModelFailureFacts | undefined
  try {
    modelFailure = modelFailureFacts(error)
  } catch {
    modelFailure = undefined
  }
  if (modelFailure === undefined && publicCode !== undefined) {
    modelFailure = safeModelFailureFacts({
      code: publicCode,
      reason: publicCode === "CONTEXT_WINDOW_EXCEEDED" ? "context-limit" : "unknown",
    })
  }
  if (modelFailure) Object.assign(err, { modelFailure })
  const httpStatus = safeErrorStatus(error)
  if (httpStatus !== undefined) Object.assign(err, { httpStatus })
  const retryAfterAt = safeRetryAfterAt(error)
  if (retryAfterAt !== undefined) Object.assign(err, { retryAfterAt })
  if (isModelCapacityError(error)) Object.assign(err, { capacityLimited: true })
  return markSafeModelError(err)
}
