import type { ConverseStreamCommandOutput } from "@aws-sdk/client-bedrock-runtime"
import { describeTransportError, modelAbortError, throwIfAborted, type LLMRequest, type LLMStreamEvent } from "@ih-neo/model-wire"
import type { BedrockConfig } from "../types.ts"
import { resolveBedrockRegion } from "../region.ts"
import { createBedrockFold } from "./fold.ts"
import type { ConverseInputWitness } from "../request/validate-native.ts"

/** The SDK already decodes members; this generator owns and awaits iterator cleanup. */
export async function* iterateConverseStream(output: ConverseStreamCommandOutput, config: BedrockConfig, request: LLMRequest, witness?: ConverseInputWitness): AsyncIterable<LLMStreamEvent> {
  const signal = request.signal
  let iterator: AsyncIterator<unknown> | undefined
  let closePromise: Promise<void> | undefined
  const close = (): Promise<void> => {
    if (closePromise) return closePromise
    const current = iterator
    if (!current) {
      closePromise = Promise.resolve()
      return closePromise
    }
    try {
      const result = current.return?.()
      closePromise = Promise.resolve(result).then(
        () => undefined,
        () => undefined,
      )
    } catch {
      closePromise = Promise.resolve()
    }
    return closePromise
  }
  let fold: ReturnType<typeof createBedrockFold> | undefined
  try {
    throwIfAborted(signal, "bedrock request aborted by the caller")
    fold = createBedrockFold(config, request, witness)
    const stream = output.stream
    iterator = stream?.[Symbol.asyncIterator]?.()
    while (iterator) {
      throwIfAborted(signal, "bedrock request aborted by the caller")
      let next: IteratorResult<unknown>
      if (signal) {
        let onAbort: (() => void) | undefined
        try {
          next = await Promise.race([
            iterator.next(),
            new Promise<never>((_resolve, reject) => {
              onAbort = () => reject(modelAbortError("bedrock request aborted by the caller"))
              if (signal.aborted) onAbort()
              else signal.addEventListener("abort", onAbort, { once: true })
            }),
          ])
        } finally {
          if (onAbort) signal.removeEventListener("abort", onAbort)
        }
      } else {
        next = await iterator.next()
      }
      if (next.done) break
      const events = fold.handleMember(next.value)
      for (const ev of events) {
        yield ev
        if (ev.type === "error") {
          await close()
          return
        }
      }
    }
  } catch (err) {
    // M72 Ⅰ: a failure AFTER the 200 (a dropped connection, an SDK-level stream
    // error) must not escape as a raw throw bypassing the error channel.
    // Abort is NOT a provider failure: a cancelled read throws a fixed safe
    // abort error (never the caller's raw abort reason or an SDK cause).
    if (signal?.aborted === true) {
      await close()
      throw modelAbortError("bedrock request aborted by the caller")
    }
    await close()
    yield { type: "error", error: await describeTransportError("bedrock", resolveBedrockRegion(config.region, process.env), err, { remediation: "none" }) }
    return
  } finally {
    await close()
  }
  throwIfAborted(signal, "bedrock request aborted by the caller")
  yield fold!.end()
}
