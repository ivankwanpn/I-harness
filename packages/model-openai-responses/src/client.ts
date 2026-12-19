import { observeTextOutput } from "./request/text-output.ts"
import {
  createPreparedHttpPayload,
  isOfficialDeepSeekApi,
  isOfficialOpenAIResponses,
  markSafeModelError,
  modelAbortError,
  normalizeModelRequest,
  officialXaiRoute,
  preparedModelClient,
  projectImagesForProvider,
  reportStreamActivity,
  responsesEndpoint,
  safeModelFailureFacts,
  snapshotModelData,
  throwIfAborted,
  type LLMRequestScope,
  type LiveExecutionIdentity,
  type ModelClient,
} from "@ih-neo/model-wire"
import { createSubscriptionAffinity } from "./affinity.ts"
import type { OpenAIConfig } from "./types.ts"
import { createRequestBody } from "./request/body.ts"
import { mergeConfiguredHeaders } from "./request/headers.ts"
import { createResponseFold } from "./stream/fold.ts"
import { decodeResponseStream } from "./stream/decode.ts"

import { describeContext, outputFacts } from "./context.ts"
import { responsesValidator } from "./request/validate.ts"
import { assertResponsesRequestIngress } from "./request/ingress.ts"
import { validateOpenAINativeConfig, withOpenAIResponsesExtensions } from "./extensions.ts"

function authFailure(message: string): Error {
  const facts = safeModelFailureFacts({ code: "AUTH", message })!
  return markSafeModelError(Object.assign(new Error(message), { code: "AUTH", modelFailure: facts }))
}

/** Header value safety: visible ASCII with only interior SP, no edge spaces or controls. */
function headerSafeCredential(value: unknown): value is string {
  return typeof value === "string" && /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(value)
}

type OwnField =
  | { status: "absent" }
  | { status: "data"; value: unknown }
  | { status: "unsafe" }

/** Own enumerable data only; any own accessor, inherited carrier or descriptor/
 * prototype trap failure is unsafe and never invokes a getter. */
function ownField(record: object, key: string): OwnField {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(record, key)
    if (!descriptor) {
      let prototype = Object.getPrototypeOf(record)
      while (prototype !== null) {
        if (Object.getOwnPropertyDescriptor(prototype, key)) return { status: "unsafe" }
        prototype = Object.getPrototypeOf(prototype)
      }
      return { status: "absent" }
    }
    if (descriptor.enumerable !== true || !Object.hasOwn(descriptor, "value"))
      return { status: "unsafe" }
    return { status: "data", value: descriptor.value }
  } catch {
    return { status: "unsafe" }
  }
}

const validScopeId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && !/[\s\u0000-\u001f\u007f]/.test(value)

/**
 * Bind affinity to an immutable plain-data view of the conversation scope.
 * Accessors, inherited fields and malformed loose runtime scopes fail closed
 * to "no affinity" without invoking getters or serializing scope anywhere.
 */
function captureScope(value: unknown): LLMRequestScope | undefined {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
    const session = ownField(value, "sessionId")
    const turn = ownField(value, "turnId")
    const subagent = ownField(value, "isSubagent")
    if (session.status !== "data" || turn.status !== "data" || subagent.status === "unsafe")
      return undefined
    if (!validScopeId(session.value) || !validScopeId(turn.value)) return undefined
    if (subagent.status === "data" && typeof subagent.value !== "boolean") return undefined
    return {
      sessionId: session.value,
      turnId: turn.value,
      ...(subagent.status === "data" ? { isSubagent: subagent.value as boolean } : {}),
    }
  } catch {
    return undefined
  }
}

export function createOpenAIClient(config: OpenAIConfig): ModelClient {
  // A host-injected transport is mandatory. Never resolve an unmanaged
  // process-global fetch from inside a protocol adapter.
  if (typeof config.fetch !== "function")
    throw new TypeError(
      "OpenAI Responses client requires an injected fetch transport (config.fetch)",
    )
  const hostFetch = config.fetch
  validateOpenAINativeConfig(config)
  const codexSubscription = config.codexSubscription === true
  const baseUrl = config.baseUrl
  if (codexSubscription && baseUrl !== undefined && !/^https:\/\/chatgpt\.com\/backend-api\/codex\/?$/.test(baseUrl)) {
    throw new Error("Codex subscription credentials require the official Codex Responses endpoint")
  }
  if (codexSubscription && Object.keys(config.headers ?? {}).length > 0) {
    throw new Error("Codex subscription requests do not support configurable headers")
  }
  const xai = officialXaiRoute(baseUrl)
  const deepSeek = isOfficialDeepSeekApi(baseUrl)
  const endpoint = responsesEndpoint(baseUrl, codexSubscription)
  const affinity = codexSubscription ? createSubscriptionAffinity() : undefined
  // Raw descriptor native continuation gate before snapshotting. Waiting and
  // retry wrappers forward this pure check before their own snapshots.
  const validateNativeIngress = (
    originalRequest: Parameters<NonNullable<ModelClient["prepare"]>>[0],
  ): void => {
    assertResponsesRequestIngress(originalRequest)
  }
  const client = preparedModelClient(async (originalRequest) => {
    validateNativeIngress(originalRequest)
    const request = normalizeModelRequest(snapshotModelData(originalRequest))
    // The transport destination is fixed here. Later route policy checks and
    // request accounting must use the same endpoint seen by the transport.
    const capturedConfig = snapshotModelData(config, ["baseUrl", "fetch"])
    capturedConfig.baseUrl = baseUrl
    capturedConfig.fetch = hostFetch
    if (codexSubscription && Object.keys(capturedConfig.headers ?? {}).length > 0) {
      throw new Error("Codex subscription requests do not support configurable headers")
    }
    throwIfAborted(request.signal)
    const rawScope = request.requestScope
    const scopeIdentity = captureScope(rawScope)
    const scope = scopeIdentity === undefined ? undefined : (rawScope as object)
    // M14 negative capability: text-only routes never see image bytes.
    const vision = capturedConfig.inputModalities?.includes("image") ?? false
    const messages = await projectImagesForProvider(request.messages, vision, request.signal)
    const { body, cacheMode, generatedAffinity, reasoningOwners, nativeToolSearch, nativeProgrammatic } = createRequestBody(capturedConfig, request, messages, codexSubscription,
      affinity && scopeIdentity ? () => affinity.cacheKey(scopeIdentity) : undefined, capturedConfig.nativeToolSearch, capturedConfig.nativeProgrammatic)
    throwIfAborted(request.signal)
    const capturedRequest = request
    return createPreparedHttpPayload({
      textOutput: observeTextOutput,
      validate: responsesValidator(capturedConfig, codexSubscription, nativeToolSearch, nativeProgrammatic),
      body,
      request,
      describe: (actualBody) => describeContext(actualBody, capturedConfig, codexSubscription, generatedAffinity, reasoningOwners),
      output: (actualBody, actualRequest) => outputFacts(actualBody, actualRequest, capturedConfig, codexSubscription),
      cap: (actualBody, cap) => {
        if (codexSubscription) return actualBody
        delete actualBody.max_output_tokens
        const value = cap ?? capturedConfig.options?.max_output_tokens
        if (value !== undefined) actualBody.max_output_tokens = value
        return actualBody
      },
      transport: {
        label: "openai",
        fetch: hostFetch,
        async prepare(actualBody, _serialized, control) {
          const request = { ...capturedRequest, ...control }
          let accessToken: string
          let accountId: string | undefined
          let executionIdentity: LiveExecutionIdentity | undefined = capturedConfig.executionIdentity
          let fixedAuthError: Error | undefined
          try {
            throwIfAborted(request.signal)
            if (codexSubscription) {
              if (typeof capturedConfig.resolveCodexAuth !== "function") {
                fixedAuthError = authFailure("Codex subscription account credentials are unavailable")
                throw fixedAuthError
              }
              const auth = await capturedConfig.resolveCodexAuth(request.signal)
              if (!auth || (typeof auth !== "object" && typeof auth !== "function")) {
                fixedAuthError = authFailure("Codex account credentials are unavailable")
                throw fixedAuthError
              }
              const tokenValue = auth.accessToken
              const accountValue = auth.accountId
              if (!headerSafeCredential(tokenValue) || !headerSafeCredential(accountValue)) {
                fixedAuthError = authFailure("Codex account credentials are unavailable")
                throw fixedAuthError
              }
              accessToken = tokenValue
              accountId = accountValue
              executionIdentity = auth.authEpoch && capturedConfig.executionIdentity ? { ...capturedConfig.executionIdentity, authEpoch: auth.authEpoch } : undefined
            } else accessToken = capturedConfig.apiKey
            throwIfAborted(request.signal)
          } catch {
            if (request.signal?.aborted) throw modelAbortError()
            // Resolver failures may contain raw token/account material or a
            // cause chain. Never retain them; expose one fixed AUTH error.
            throw fixedAuthError ?? authFailure("Unable to resolve account credentials")
          }
          const routing = affinity?.prepare(scope, accountId!, body.prompt_cache_key, cacheMode === "off", scopeIdentity)
          const nativeReplay = Array.isArray(actualBody.input) && actualBody.input.some(item => item?.type === "reasoning")
          return { url: endpoint, identity: executionIdentity, state: routing, init: {
              method: "POST",
              headers: mergeConfiguredHeaders(codexSubscription ? undefined : capturedConfig.headers, { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}`, ...(codexSubscription ? { "ChatGPT-Account-Id": accountId!, originator: "i-harness", "User-Agent": "I-harness", Accept: "text/event-stream", ...routing!.headers } : {}) }),
              ...(codexSubscription || xai || deepSeek || nativeReplay ? { redirect: "error" as const } : {}),
              // M61: the caller's abort signal reaches the transport — cancel must
              // kill a parked request, not wait for the first event.
              ...(request.signal !== undefined ? { signal: request.signal } : {}),
          } }
        },
        async *read(response, _actualBody, control, routing) {
          const request = { ...capturedRequest, ...control }
          routing?.capture(response, request.signal)
          const fold = createResponseFold(capturedConfig, codexSubscription, () => reportStreamActivity(request, "tool-arguments"), response.redirected ? response.url : endpoint, nativeToolSearch, nativeProgrammatic)
          yield* decodeResponseStream(response.body!, fold, request)
        },
      },
    })
  })
  Object.defineProperty(client, "validateBeforeSnapshot", {
    value: validateNativeIngress,
    enumerable: false,
    configurable: false,
    writable: false,
  })
  if (config.executionIdentity !== undefined)
    Object.defineProperty(client, "executionIdentity", {
      value: config.executionIdentity,
      enumerable: true,
      configurable: false,
      writable: false,
    })
  if (
    !codexSubscription &&
    isOfficialOpenAIResponses(baseUrl) &&
    (config.nativeToolSearch?.mode === "hosted" || config.nativeToolSearch?.mode === "client") &&
    Array.isArray(config.nativeToolSearch.models) &&
    config.nativeToolSearch.models.every((value) => typeof value === "string" && value.length > 0) &&
    config.nativeToolSearch.models.includes(config.model)
  )
    Object.defineProperty(client, "nativeToolSearch", {
      value: Object.freeze({ mode: config.nativeToolSearch.mode }),
      enumerable: false,
      configurable: false,
      writable: false,
    })
  if (
    !codexSubscription &&
    isOfficialOpenAIResponses(baseUrl) &&
    config.nativeProgrammatic?.mode === "openai-hosted" &&
    Array.isArray(config.nativeProgrammatic.models) &&
    config.nativeProgrammatic.models.every((value) => typeof value === "string" && value.length > 0) &&
    config.nativeProgrammatic.models.includes(config.model)
  )
    Object.defineProperty(client, "nativeProgrammatic", {
      value: Object.freeze({ mode: config.nativeProgrammatic.mode }),
      enumerable: false,
      configurable: false,
      writable: false,
    })
  return withOpenAIResponsesExtensions(client, config)
}
