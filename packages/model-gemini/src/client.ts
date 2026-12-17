import { observeTextOutput } from './request/text-output.ts'
import {
  assertNativeRequestIngress,
  createPreparedHttpPayload,
  normalizeModelRequest,
  preparedModelClient,
  projectImagesForProvider,
  snapshotModelData,
  throwIfAborted,
  type ModelClient,
} from "@ih-neo/model-wire"
import type { GeminiConfig } from "./types.ts"
import { geminiModelId, geminiModelsURL } from "./url.ts"
import { toGeminiContents } from "./request/messages.ts"
import { createRequestBody } from "./request/body.ts"
import { mergeConfiguredHeaders } from "./request/headers.ts"
import { decodeGeminiStream } from "./stream/decode.ts"

import { describeContext, outputFacts } from "./context.ts"
import { geminiValidator } from './request/validate.ts'
import { field } from './request/protojson.ts'

export function createGeminiClient(config: GeminiConfig): ModelClient {
  // A host-injected transport is mandatory. Never resolve an unmanaged
  // process-global fetch from inside a protocol adapter.
  if (typeof config.fetch !== "function")
    throw new TypeError(
      "Gemini client requires an injected fetch transport (config.fetch)",
    )
  const hostFetch = config.fetch
  const baseUrl = config.baseUrl
  const modelsURL = geminiModelsURL(baseUrl)
  // Native producer metadata is validated against the caller's original object.
  // Snapshotting turns accessors into plain data and drops inherited or
  // non-enumerable properties, so waiting/retry wrappers must invoke this pure
  // ingress check before they snapshot, and forward it through every layer.
  const validateNativeIngress = (
    originalRequest: Parameters<NonNullable<ModelClient["prepare"]>>[0],
  ): void => {
    assertNativeRequestIngress(originalRequest, 'gemini')
  }
  const client = preparedModelClient(async originalRequest => {
    validateNativeIngress(originalRequest)
    const request = normalizeModelRequest(snapshotModelData(originalRequest))
    const capturedConfig = snapshotModelData(config, ["baseUrl", "fetch"])
    capturedConfig.baseUrl = baseUrl
    capturedConfig.fetch = hostFetch
    throwIfAborted(request.signal)
    // M14 negative capability: text-only routes never see image bytes.
    const vision = capturedConfig.inputModalities?.includes("image") ?? false
    const messages = await projectImagesForProvider(request.messages, vision, request.signal)
    const contents = toGeminiContents(messages, capturedConfig)
    const body = createRequestBody(request, capturedConfig, contents)
    throwIfAborted(request.signal)
    const capturedRequest = request
    return createPreparedHttpPayload({
      textOutput: observeTextOutput,
      body: body, request, describe: body => describeContext(body, capturedConfig),
      validate: geminiValidator(capturedConfig, contents, messages),
      output: (body, request) => outputFacts(body, request, capturedConfig),
      cap: (body, cap) => {
        if (cap === undefined && request.maxOutputTokens === undefined) return body
        const generation = { ...(field(body, 'generationConfig') as Record<string, unknown> ?? {}) }
        delete generation.maxOutputTokens
        delete generation.max_output_tokens
        const raw = field(capturedConfig.options, 'generationConfig') as Record<string, unknown> | undefined
        const value = cap ?? field(raw, 'maxOutputTokens')
        delete body.generation_config
        if (value !== undefined) generation.maxOutputTokens = value
        if (Object.keys(generation).length) body.generationConfig = generation
        else delete body.generationConfig
        return body
      },
      transport: { label: 'gemini', fetch: hostFetch,
        prepare(_actualBody, _serialized, control) {
        const geminiUrl = `${modelsURL}/${encodeURIComponent(geminiModelId(capturedConfig.model))}:streamGenerateContent?alt=sse`
        return { url: geminiUrl, identity: capturedConfig.executionIdentity, state: undefined, init: {
            headers: mergeConfiguredHeaders(capturedConfig.headers, { "Content-Type": "application/json", "x-goog-api-key": capturedConfig.apiKey }),
            redirect: "error",
            signal: control.signal,
        } }
        },
        async *read(response, _actualBody, control) {
          yield* decodeGeminiStream(response.body!, { ...capturedRequest, ...control }, capturedConfig)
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
  return client
}
