import { observeTextOutput } from './request/text-output.ts'
import {
  assertNativeProducerWitnesses,
  createPreparedHttpPayload,
  invalidPreparedRequest,
  normalizeModelRequest,
  preparedModelClient,
  projectImagesForProvider,
  reportStreamActivity,
  snapshotModelData,
  throwIfAborted,
  type LLMMessage,
  type ModelClient,
} from "@ih-neo/model-wire"
import type { AnthropicConfig } from "./types.ts"
import { createRequestBody } from "./request/body.ts"
import { fingerprintPrefix } from "./request/messages.ts"
import { describeCachedBody } from "./request/cache-evidence.ts"
import { mergeConfiguredHeaders } from "./request/headers.ts"
import { createAnthropicFold } from "./stream/fold.ts"
import { decodeAnthropicStream } from "./stream/decode.ts"

import { describeContext, outputFacts, capBody } from "./context.ts"
import { anthropicValidator } from './request/validate.ts'
import { anthropicWitness } from './request/validate-native.ts'

export function createAnthropicClient(config: AnthropicConfig): ModelClient {
  // A host-injected transport is mandatory. Never resolve an unmanaged
  // process-global fetch from inside a protocol adapter.
  if (typeof config.fetch !== "function")
    throw new TypeError(
      "Anthropic client requires an injected fetch transport (config.fetch)",
    )
  const hostFetch = config.fetch
  const baseUrl = config.baseUrl ?? "https://api.anthropic.com"
  // Native producer metadata is validated against the caller's original object.
  // Snapshotting turns accessors into plain data and drops inherited or
  // non-enumerable properties, so waiting/retry wrappers must invoke this pure
  // ingress check before they snapshot, and forward it through every layer.
  const validateNativeIngress = (
    originalRequest: Parameters<NonNullable<ModelClient["prepare"]>>[0],
  ): void => {
    const sourceMessages =
      originalRequest && typeof originalRequest === "object" && !Array.isArray(originalRequest)
        ? (originalRequest as { messages?: unknown }).messages
        : undefined
    if (sourceMessages !== undefined && !Array.isArray(sourceMessages))
      normalizeModelRequest(originalRequest)
    assertNativeProducerWitnesses((sourceMessages ?? []) as LLMMessage[], 'anthropic-messages')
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
    const prepared = createRequestBody(capturedConfig, request, messages)
    if ("error" in prepared) {
      throw invalidPreparedRequest(prepared.error.message)
    }
    const { payload, cacheEvidence } = prepared
    throwIfAborted(request.signal)
    const capturedRequest = request
    return createPreparedHttpPayload({
      textOutput: observeTextOutput,
      body: payload, request, describe: body => describeContext(body, capturedConfig, cacheEvidence),
      validate: anthropicValidator(capturedConfig, messages, cacheEvidence),
      output: (body, request) => outputFacts(body, request, capturedConfig),
      cap: (body, cap) => capBody(body, cap, request, capturedConfig),
      transport: { label: 'anthropic', fetch: hostFetch,
        prepare(actualBody, _serialized, control) {
        // Bind signed responses to the lowered input that this handle sends.
        // Only producer-proven cache additions leave the native prefix.
        const { semantic } = describeCachedBody(actualBody, cacheEvidence)
        const prefix = fingerprintPrefix(semantic.system, semantic.tools, semantic.messages)
        const inputWitness = anthropicWitness(actualBody, capturedConfig)
        return { url: `${baseUrl}/v1/messages`, identity: capturedConfig.executionIdentity, state: { prefix, inputWitness }, init: {
            headers: mergeConfiguredHeaders(capturedConfig.headers, { "Content-Type": "application/json", "x-api-key": capturedConfig.apiKey, "anthropic-version": "2023-06-01" }),
            signal: control.signal,
        } }
        },
        async *read(response, _actualBody, control, { prefix, inputWitness }) {
          const request = { ...capturedRequest, ...control }
          const fold = createAnthropicFold(capturedConfig, () => prefix, () => reportStreamActivity(request, "tool-arguments"), inputWitness)
          yield* decodeAnthropicStream(response.body!, fold, request)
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
