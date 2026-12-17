import {
  createPreparedHttpPayload,
  isOfficialDeepSeekApi,
  normalizeModelRequest,
  officialXaiRoute,
  preparedModelClient,
  projectImagesForProvider,
  snapshotModelData,
  throwIfAborted,
  type ModelClient,
} from "@ih-neo/model-wire"
import type { OpenAICompatibleConfig } from "./types.ts"
import { createRequestBody } from "./request/body.ts"
import { mergeConfiguredHeaders } from "./request/headers.ts"
import { observeTextOutput } from "./request/text-output.ts"
import { chatValidator } from "./request/validate.ts"
import { decodeChatStream } from "./stream/decode.ts"
import { createChatFold } from "./stream/fold.ts"
import { describeContext, outputFacts } from "./context.ts"

export function createOpenAICompatibleClient(config: OpenAICompatibleConfig): ModelClient {
  // A host-injected transport is mandatory. Never resolve an unmanaged
  // process-global fetch from inside a protocol adapter.
  if (typeof config.fetch !== "function")
    throw new TypeError(
      "OpenAI-compatible client requires an injected fetch transport (config.fetch)",
    )
  const hostFetch = config.fetch
  const baseUrl = config.baseUrl
  const xai = officialXaiRoute(baseUrl)
  const deepSeek = isOfficialDeepSeekApi(baseUrl)
  const endpoint = `${xai?.url ?? (deepSeek ? "https://api.deepseek.com" : (baseUrl ?? "https://api.openai.com"))}/v1/chat/completions`
  const client = preparedModelClient(async (originalRequest) => {
    const request = normalizeModelRequest(snapshotModelData(originalRequest))
    const capturedConfig = snapshotModelData(config, ["baseUrl"])
    capturedConfig.baseUrl = baseUrl
    capturedConfig.fetch = hostFetch
    throwIfAborted(request.signal)
    // Text-only routes never see image bytes.
    const messages = await projectImagesForProvider(
      request.messages,
      capturedConfig.inputModalities?.includes("image") ?? false,
      request.signal,
    )
    const body = createRequestBody(capturedConfig, request, messages)
    throwIfAborted(request.signal)
    const capturedRequest = request
    return createPreparedHttpPayload({
      textOutput: observeTextOutput,
      validate: chatValidator(capturedConfig),
      body,
      request,
      describe: (actualBody) => describeContext(actualBody, capturedConfig),
      output: (actualBody, actualRequest) => outputFacts(actualBody, actualRequest, capturedConfig),
      cap: (actualBody, cap) => {
        const field = capturedConfig.maxTokensField ?? "max_tokens"
        delete actualBody[field]
        const value = cap ?? capturedConfig.options?.[field]
        if (value !== undefined) actualBody[field] = value
        return actualBody
      },
      transport: {
        label: "openai-compatible",
        fetch: hostFetch,
        prepare(_actualBody, _serialized, control) {
          return {
            url: endpoint,
            identity: capturedConfig.executionIdentity,
            state: undefined,
            init: {
              ...(xai || deepSeek ? { redirect: "error" as const } : {}),
              headers: mergeConfiguredHeaders(capturedConfig.headers, {
                "Content-Type": "application/json",
                Authorization: `Bearer ${capturedConfig.apiKey}`,
              }),
              signal: control.signal,
            },
          }
        },
        async *read(response, _actualBody, control) {
          const streamRequest = { ...capturedRequest, ...control }
          const fold = createChatFold(capturedConfig, streamRequest)
          yield* decodeChatStream(response.body!, fold, streamRequest)
        },
      },
    })
  })
  if (config.executionIdentity !== undefined)
    Object.defineProperty(client, "executionIdentity", {
      value: config.executionIdentity,
      enumerable: true,
      configurable: false,
      writable: false,
    })
  return client
}
