import type {
  LLMRequest,
  LLMStreamEvent,
  LiveExecutionIdentity,
  ModelFetch,
  PreparedModelRequest,
  PreparedStreamControl,
} from "./types.ts"
import type {
  PayloadIdentityV2,
  PreparedRequestMeasurement,
  ProjectedInputFacts,
} from "./projection.ts"
import type { PreparedTextOutput } from "./text-output.ts"
import type { FinalValidator, PreparedValidation } from "./validation.ts"
import { encodedProjectionDigest, encodeSdkCommandData, stringifyJsonData } from "./json.ts"
import { NO_GENERATION_RETRY, generationError, isGenerationError } from "./generation.ts"
import { preparedControls, snapshotModelData, freezePreparedFacts, validateOutputCap } from "./prepared.ts"
import {
  createPreparedValidation,
  finalValidationError,
  readPreparedValidation,
  sanitizePreparedValidation,
} from "./validation.ts"
import {
  normalizePreparedTextOutput,
  readPreparedTextOutput,
} from "./text-output.ts"
import { isExecutionControlError, preparedExecution, type PreparedExecutionContext } from "./execution.ts"
import {
  describeHttpError,
  describeTransportError,
  modelAbortError,
  throwIfAborted,
} from "./errors.ts"
import { reportStreamActivity } from "./activity.ts"

export interface PreparedPayloadOptions<T> {
  body: T
  request: LLMRequest
  kind?: "http-json-body" | "sdk-command-estimate"
  validate?: FinalValidator<T>
  textOutput?: (actualBody: T) => PreparedTextOutput
  describe: (
    body: T,
    request: LLMRequest,
  ) => {
    input: ProjectedInputFacts
    packet: Omit<PreparedRequestMeasurement["packet"], "bodyBytes" | "sdkCommandBytesEstimate">
  }
  output: (body: T, request: LLMRequest) => PreparedRequestMeasurement["output"]
  cap: (body: T, cap: number | undefined) => T
  execute: (
    body: T,
    serialized: string,
    control: PreparedStreamControl,
    execution: PreparedExecutionContext,
  ) => AsyncIterable<LLMStreamEvent>
}

const originalJsonParse = JSON.parse

/**
 * Create a Neo-owned prepared request around one concrete payload. The adapter
 * keeps the private serialized body; output cap derivatives change only the
 * generation fields and re-run the same final validator and measurement on the
 * exact bytes that will be sent.
 *
 * Deliberate omissions from the legacy llm-seam implementation: no passive
 * observation hooks, no owner-confirmation registry and no legacy terminal
 * capability; the validation, measurement and confirmation provided here are
 * exactly those produced by this package.
 */
export function createPreparedPayload<T>(options: PreparedPayloadOptions<T>): PreparedModelRequest {
  const sdk = options.kind === "sdk-command-estimate"
  const originalSerialized = sdk ? undefined : stringifyJsonData(options.body)
  if (!sdk && originalSerialized === undefined)
    throw new TypeError("Prepared payload requires JSON-serializable data")
  let original: { value: T } | undefined
  if (sdk) {
    original = { value: snapshotModelData(options.body) }
  } else {
    // A replacement parser can expose mutable values or observable effects.
    // Preserve its original eager, independent capture.
    const parse = JSON.parse
    if (parse !== originalJsonParse)
      original = { value: Reflect.apply(parse, JSON, [originalSerialized]) as T }
  }
  function originalBody(): T {
    if (!original)
      original = {
        value: Reflect.apply(originalJsonParse, JSON, [originalSerialized]) as T,
      }
    return original.value
  }
  function derive(
    serialized: string,
    actualBody: T,
    request: LLMRequest = options.request,
  ): PreparedModelRequest {
    const bytes = Buffer.byteLength(serialized)
    const result = options.validate?.(actualBody, sdk
      ? { kind: "sdk-command-estimate", sdkCommandBytesEstimate: bytes }
      : { kind: "http-json-body", bodyBytes: bytes })
    const validated = result && sanitizePreparedValidation(result.report)
    if (
      options.validate &&
      (!result ||
        !validated ||
        !["accepted", "rejected"].includes(result.kind) ||
        (result.kind === "accepted" && validated.status === "invalid") ||
        (result.kind === "rejected" && validated.status !== "invalid"))
    )
      throw new TypeError("Invalid final validation result")
    if (result?.kind === "rejected")
      throw finalValidationError(result.reason, validated as PreparedValidation)
    const description = options.describe(actualBody, request)
    const packet = description.packet
    let input: ProjectedInputFacts = description.input
    // The protocol validator and meter observe the same final payload. Local
    // bytes cannot establish the size of a referenced, server-owned item.
    if (validated?.gaps.includes("remote-input-unavailable") && input.coverage !== "incomplete") {
      const { lastUnpricedUnit: _localPrefix, ...visible } = input
      input = {
        ...visible,
        coverage: "incomplete",
        uncertainties: [
          ...new Set([...visible.uncertainties, "server-referenced-context-unavailable"]),
        ],
      }
    }
    const output = options.output(actualBody, request)
    validateOutputCap(output.effectiveCap, output.minimumCap)
    const payloadIdentity: PayloadIdentityV2 = {
      version: 2,
      kind: sdk ? "sdk-command-estimate" : "http-json-body",
      id: encodedProjectionDigest(
        sdk ? "sdk-command-estimate" : "http-json-body",
        serialized,
      ),
    }
    const measurement = freezePreparedFacts<PreparedRequestMeasurement>({
      projectionId: input.inputFingerprint,
      input,
      output,
      payloadIdentity,
      packet: {
        ...packet,
        ...(sdk ? { sdkCommandBytesEstimate: bytes } : { bodyBytes: bytes }),
      },
    })
    const validation = validated ?? readPreparedValidation({ measurement })
    const prepared: PreparedModelRequest = Object.freeze({
      retryPolicy: NO_GENERATION_RETRY,
      measurement,
      validation,
      textOutput: options.textOutput
        ? normalizePreparedTextOutput(options.textOutput(actualBody))
        : readPreparedTextOutput({}),
      withOutputCap(cap: number | undefined) {
        if (
          options.validate &&
          cap !== undefined &&
          (!Number.isSafeInteger(cap) || cap < output.minimumCap)
        )
          throw finalValidationError(
            "output-limit",
            createPreparedValidation({
              ...validation,
              status: "invalid",
              issues: [{ rule: "output-range", site: "generation" }],
              omittedIssueCount: 0,
            }),
          )
        validateOutputCap(cap, output.minimumCap)
        const baseline = originalBody()
        const body = options.cap(snapshotModelData(baseline), cap)
        const encoded = sdk
          ? encodeSdkCommandData(body)
          : body === baseline
            ? originalSerialized!
            : stringifyJsonData(body)!
        return derive(encoded, sdk ? body : (JSON.parse(encoded) as T), {
          ...options.request,
          maxOutputTokens: cap,
        })
      },
      async *stream(control?: PreparedStreamControl) {
        const actual = preparedControls(options.request, control)
        throwIfAborted(actual.signal)
        const execution = preparedExecution(measurement, actual, validation)
        try {
          for await (const event of options.execute(
            snapshotModelData(actualBody),
            serialized,
            actual,
            execution,
          )) {
            if (event.type === "end" || event.type === "error")
              await execution.settle(
                event.type === "end"
                  ? "completed"
                  : (event.error as Error & { code?: string }).code === "TRANSPORT"
                    ? "unknown"
                    : "failed",
              )
            yield event
          }
        } finally {
          await execution.settle("unknown")
        }
      },
    })
    return prepared
  }
  if (!sdk) return derive(originalSerialized!, JSON.parse(originalSerialized!) as T)
  const body = originalBody()
  return derive(encodeSdkCommandData(body), body)
}

export interface PreparedHttpRequest<State> {
  url: string
  init: RequestInit
  identity?: LiveExecutionIdentity
  state: State
}

export interface HttpTerminal<State, Body> {
  label: string
  /** Trusted host transport. There is intentionally no implicit global fetch. */
  fetch: ModelFetch
  prepare(
    body: Body,
    serialized: string,
    control: PreparedStreamControl,
  ): PreparedHttpRequest<State> | Promise<PreparedHttpRequest<State>>
  read(
    response: Response,
    body: Body,
    control: PreparedStreamControl,
    state: State,
  ): AsyncIterable<LLMStreamEvent>
}

/**
 * Caller abort errors are fixed and payload-free. A platform DOMException
 * AbortError is the host's own cancellation identity (for example core's
 * session turn controller) and must stay identical so callers can recognise
 * their cancellation; custom reasons remain masked behind the fixed error.
 */
function callerAbortFailure(signal: AbortSignal | undefined, message: string): Error {
  const reason = signal?.reason
  if (reason instanceof DOMException && reason.name === "AbortError") return reason
  return modelAbortError(message)
}

/**
 * Fixed HTTP composition over a caller-injected transport. This package never
 * resolves a process-global fetch: without an injected fetch the terminal is
 * rejected, and generation capabilities are unsupported on this standalone
 * injected path (the legacy implementation similarly refused generation for
 * explicit fetch overrides).
 */
export function createPreparedHttpPayload<Body, State>(
  options: Omit<PreparedPayloadOptions<Body>, "execute"> & {
    transport: HttpTerminal<State, Body>
  },
): PreparedModelRequest {
  const terminal = options.transport
  if (typeof terminal.fetch !== "function")
    throw new TypeError("Prepared HTTP transport requires an injected fetch function")
  return createPreparedPayload({
    ...options,
    async *execute(body, serialized, control, execution) {
      if (control.generation) throw generationError("GENERATION_UNSUPPORTED")
      let request: PreparedHttpRequest<State>
      try {
        request = await terminal.prepare(body, serialized, control)
      } catch (error) {
        if (control.signal?.aborted)
          throw callerAbortFailure(control.signal, `${terminal.label} request aborted by the caller`)
        if (isGenerationError(error) || isExecutionControlError(error)) throw error
        yield {
          type: "error",
          error:
            error instanceof Error ? error : new Error("Protocol request preparation failed"),
        }
        return
      }
      const signals = [control.signal, request.init.signal].filter(
        (signal): signal is AbortSignal => signal instanceof AbortSignal,
      )
      const init: RequestInit = {
        ...request.init,
        method: "POST",
        body: serialized,
        ...(signals.length
          ? { signal: signals.length === 1 ? signals[0] : AbortSignal.any(signals) }
          : {}),
        ...(control.generation ? { redirect: "error" } : {}),
      }
      let response: Response
      try {
        const issue = await execution.reserve()
        issue(request.identity)
        response = await terminal.fetch(request.url, init)
      } catch (error) {
        if (control.signal?.aborted)
          throw callerAbortFailure(control.signal, `${terminal.label} request aborted by the caller`)
        if (isGenerationError(error) || isExecutionControlError(error)) throw error
        yield {
          type: "error",
          error: await describeTransportError(terminal.label, request.url, error),
        }
        return
      }
      if (!response.ok || !response.body) {
        try {
          yield {
            type: "error",
            error: await describeHttpError(terminal.label, response, control),
          }
        } catch (error) {
          if (control.signal?.aborted)
            throw callerAbortFailure(control.signal, `${terminal.label} request aborted by the caller`)
          yield {
            type: "error",
            error: await describeTransportError(terminal.label, request.url, error),
          }
        }
        return
      }
      reportStreamActivity({ ...options.request, ...control }, "response-start")
      yield* terminal.read(response, body, control, request.state)
    },
  })
}
