import { observeTextOutput } from "./request/text-output.ts"
import {
  assertNativeRequestIngress,
  invalidPreparedRequest,
  normalizeModelRequest,
  preparedModelClient,
  projectImagesForProvider,
  snapshotModelData,
  throwIfAborted,
  type ModelClient,
} from "@ih-neo/model-wire"
import type { BedrockConfig, BedrockRuntimeFace } from "./types.ts"
import { buildConverseBody } from "./request/body.ts"
import { describeContext, outputFacts, capBody } from "./context.ts"
import { bedrockValidator } from "./request/validate.ts"
import { createBedrockSdkTerminal } from "./sdk-terminal.ts"

export function createBedrockClient(config: BedrockConfig, runtime?: BedrockRuntimeFace): ModelClient {
  const terminal = createBedrockSdkTerminal(config, runtime), runtimeRegion = terminal.region
  // Native producer metadata is validated against the caller's original object.
  // Snapshotting turns accessors into plain data and drops inherited or
  // non-enumerable properties, so waiting/retry wrappers must invoke this pure
  // ingress check before they snapshot, and forward it through every layer.
  const validateNativeIngress = (
    originalRequest: Parameters<NonNullable<ModelClient["prepare"]>>[0],
  ): void => {
    assertNativeRequestIngress(originalRequest, "bedrock")
  }
  const client = preparedModelClient(async originalRequest => {
    validateNativeIngress(originalRequest)
    const request = normalizeModelRequest(snapshotModelData(originalRequest))
    const capturedConfig = snapshotModelData(config, ["region", "profile", "runtimeOptions"])
    // Region is a transport/diagnostic setting, not model-visible input.
    // Keep injected construction lazy and never reread default-runtime setup.
    Object.defineProperty(capturedConfig, "region", { get: () => runtimeRegion ?? config.region })
    throwIfAborted(request.signal)
    // M14 negative capability: text-only routes never see image bytes.
    const vision = capturedConfig.inputModalities?.includes("image") ?? false
    const messages = await projectImagesForProvider(request.messages, vision, request.signal)
    const nativeEndpoint = await terminal.usesNativeEndpoint()
    throwIfAborted(request.signal)
    const mapped = buildConverseBody(capturedConfig, request, messages, nativeEndpoint)
    if (mapped.error !== undefined) {
      throw invalidPreparedRequest(mapped.error.message)
    }
    const body = mapped.body
    throwIfAborted(request.signal)
    return terminal.prepare(
      {
        textOutput: observeTextOutput,
        body,
        request,
        kind: "sdk-command-estimate",
        describe: body => describeContext(body, capturedConfig),
        validate: bedrockValidator(capturedConfig, nativeEndpoint, messages),
        output: (body, request) => outputFacts(body, request, nativeEndpoint),
        cap: (body, cap) => capBody(body, cap, request, capturedConfig),
      },
      capturedConfig,
    )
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
  Object.defineProperty(client, "dispose", {
    value: () => terminal.dispose(),
    enumerable: false,
    configurable: false,
    writable: false,
  })
  return client
}
