import {
  BedrockRuntimeClient,
  ConverseStreamCommand,
  type ConverseStreamCommandInput,
  type ConverseStreamCommandOutput,
} from "@aws-sdk/client-bedrock-runtime"
import {
  createPreparedPayload,
  describeTransportError,
  generationError,
  isExecutionControlError,
  isGenerationError,
  modelAbortError,
  reportStreamActivity,
  type PreparedPayloadOptions,
} from "@ih-neo/model-wire"
import type { BedrockConfig, BedrockRuntimeFace } from "./types.ts"
import { bedrockRequestOptions, generationHandlerExtension } from "./transport.ts"
import { resolveBedrockRegion } from "./region.ts"
import { converseInputWitness } from "./request/validate-native.ts"
import { iterateConverseStream } from "./stream/iterate.ts"

/** Concrete SDK terminal owns its genuine client, command and installed final
 * handler. An injected send-only runtime remains standalone-only. The Neo
 * prepared terminal uses model-wire's ordinary prepared payload for both
 * paths: legacy owned-terminal/passive-observation branding is deliberately
 * not ported. */
export function createBedrockSdkTerminal(config: BedrockConfig, runtime?: BedrockRuntimeFace) {
  const region = runtime === undefined ? resolveBedrockRegion(config.region, process.env) : undefined
  const options = runtime === undefined ? { ...config.runtimeOptions, region, maxAttempts: 1, extensions: [generationHandlerExtension()], ...(config.profile !== undefined ? { profile: config.profile } : {}) } : undefined
  const sdk = options && new BedrockRuntimeClient(options)
  const client: BedrockRuntimeFace = sdk ?? runtime!
  let disposed = false
  return {
    region,
    /** Destroy only the client this terminal constructed; injected runtimes are caller-owned. */
    async dispose(): Promise<void> {
      if (disposed) return
      disposed = true
      sdk?.destroy()
    },
    async usesNativeEndpoint(): Promise<boolean> {
      const settings = sdk?.config
      if (!settings || settings.isCustomEndpoint || options && "endpointProvider" in options && options.endpointProvider != null) return false
      if (settings.ignoreConfiguredEndpointUrls) return true
      if (!settings.serviceConfiguredEndpoint) return false
      try {
        // The SDK's endpoint middleware awaits this same memoized provider.
        // It resolves global/service overrides and the selected shared profile.
        return !await settings.serviceConfiguredEndpoint()
      } catch {
        // An invalid configuration remains the SDK's original send error.
        return false
      }
    },
    prepare(options: Omit<PreparedPayloadOptions<ConverseStreamCommandInput>, "execute">, capturedConfig: BedrockConfig) {
      const payload: PreparedPayloadOptions<ConverseStreamCommandInput> = {
        ...options,
        async *execute(actualBody, _serialized, control, execution) {
          const request = { ...options.request, ...control }
          if (runtime && request.generation) throw generationError("GENERATION_UNSUPPORTED")
          let output: ConverseStreamCommandOutput
          const inputWitness = converseInputWitness(actualBody)
          try {
            if (runtime) (await execution.reserve())(capturedConfig.executionIdentity)
            output = await client.send(
              new ConverseStreamCommand(actualBody),
              runtime
                ? { abortSignal: request.signal }
                : bedrockRequestOptions(request.signal, async () => {
                    const issue = await execution.reserve()
                    return () => issue(capturedConfig.executionIdentity)
                  }),
            )
          } catch (error) {
            if (isGenerationError(error) || isExecutionControlError(error)) throw error
            if (request.signal?.aborted)
              throw modelAbortError("bedrock request aborted by the caller")
            yield { type: "error", error: await describeTransportError("bedrock", resolveBedrockRegion(capturedConfig.region, process.env), error, { remediation: "none" }) }
            return
          }
          reportStreamActivity(request, "response-start")
          yield* iterateConverseStream(output, capturedConfig, request, inputWitness)
        },
      }
      return createPreparedPayload(payload)
    },
  }
}
