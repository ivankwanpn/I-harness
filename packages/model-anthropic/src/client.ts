import { observeTextOutput } from './request/text-output.ts'
import {
  assertNativeRequestIngress,
  createPreparedHttpPayload,
  invalidPreparedRequest,
  normalizeModelRequest,
  preparedModelClient,
  projectImagesForProvider,
  reportStreamActivity,
  snapshotModelData,
  throwIfAborted,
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
import { resolveAnthropicToolSearch } from './request/native-search.ts'
import { resolveAnthropicProgrammaticFor } from './request/native-programmatic.ts'
import { anthropicNativeCapabilities, validateAnthropicNativeConfig, withAnthropicExtensions } from './extensions.ts'

export function createAnthropicClient(config: AnthropicConfig): ModelClient {
  // A host-injected transport is mandatory. Never resolve an unmanaged
  // process-global fetch from inside a protocol adapter.
  if (typeof config.fetch !== "function")
    throw new TypeError(
      "Anthropic client requires an injected fetch transport (config.fetch)",
    )
  const hostFetch = config.fetch
  validateAnthropicNativeConfig(config)
  const baseUrl = config.baseUrl ?? "https://api.anthropic.com"
  // Native producer metadata is validated against the caller's original object.
  // Snapshotting turns accessors into plain data and drops inherited or
  // non-enumerable properties, so waiting/retry wrappers must invoke this pure
  // ingress check before they snapshot, and forward it through every layer.
  const validateNativeIngress = (
    originalRequest: Parameters<NonNullable<ModelClient["prepare"]>>[0],
  ): void => {
    assertNativeRequestIngress(originalRequest, 'anthropic-messages')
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
    const nativeToolSearch = resolveAnthropicToolSearch(capturedConfig, request, request.tools)
    const nativeProgrammatic = resolveAnthropicProgrammaticFor(capturedConfig, request, request.tools)
    const prepared = createRequestBody(capturedConfig, request, messages, nativeToolSearch, nativeProgrammatic)
    if ("error" in prepared) {
      throw invalidPreparedRequest(prepared.error.message)
    }
    const { payload, cacheEvidence, expectedContainer } = prepared
    throwIfAborted(request.signal)
    const capturedRequest = request
    return createPreparedHttpPayload({
      textOutput: observeTextOutput,
      body: payload, request, describe: body => describeContext(body, capturedConfig, cacheEvidence),
      validate: anthropicValidator(capturedConfig, messages, cacheEvidence, nativeToolSearch, nativeProgrammatic, expectedContainer),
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
          const priorCodeRuns = new Set<string>()
          for (const message of messages) {
            if (message.role !== 'assistant') continue
            const continuation = message.providerContinuation as { kind?: unknown; nativeProgrammatic?: unknown; nativeItems?: unknown } | undefined
            if (continuation?.kind !== 'anthropic' || continuation.nativeProgrammatic === undefined || !Array.isArray(continuation.nativeItems)) continue
            for (const item of continuation.nativeItems as Record<string, unknown>[]) {
              if (item?.type === 'server_tool_use' && typeof item.id === 'string') priorCodeRuns.add(item.id)
              else if (item?.type === 'code_execution_tool_result' && typeof item.tool_use_id === 'string') priorCodeRuns.delete(item.tool_use_id)
            }
          }
          const fold = createAnthropicFold(capturedConfig, () => prefix, () => reportStreamActivity(request, "tool-arguments"), inputWitness, nativeToolSearch, nativeProgrammatic, priorCodeRuns)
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
  const native = anthropicNativeCapabilities(config)
  if (native.nativeToolSearch)
    Object.defineProperty(client, "nativeToolSearch", {
      value: native.nativeToolSearch,
      enumerable: false,
      configurable: false,
      writable: false,
    })
  if (native.nativeProgrammatic)
    Object.defineProperty(client, "nativeProgrammatic", {
      value: native.nativeProgrammatic,
      enumerable: false,
      configurable: false,
      writable: false,
    })
  return withAnthropicExtensions(client, config)
}
