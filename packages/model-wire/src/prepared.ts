import type {
  LLMRequest,
  LLMStreamEvent,
  ModelClient,
  ModelRequestInput,
  PreparedModelRequest,
  PreparedStreamControl,
} from "./types.ts"
import { ProjectionCounter, type PreparedRequestMeasurement } from "./projection.ts"
import { freezeGenerationRetry, generationError, isGenerationControl, NO_GENERATION_RETRY } from "./generation.ts"
import { readPreparedTextOutput } from "./text-output.ts"
import { createPreparedValidation } from "./validation.ts"
import { stringifyJsonData } from "./json.ts"
import { modelAbortError, throwIfAborted } from "./errors.ts"

/** Copy request data without cloning abort signals, callbacks, transport
 * functions or the original affinity-scope identity. Buffer copies remain
 * independent bytes. Opaque generation capabilities are preserved by identity. */
export function snapshotModelData<T>(value: T, exclude: readonly string[] = []): T {
  type Work =
    | { value: unknown; put: (value: unknown) => void; exclude?: readonly string[] }
    | { source: object; key: string; put: (value: unknown) => void }
    | { leave: object }
  let result: unknown
  const seen = new WeakMap<object, unknown>()
  const work: Work[] = [
    {
      value,
      exclude,
      put: (item) => {
        result = item
      },
    },
  ]
  while (work.length) {
    const task = work.pop()!
    if ("leave" in task) {
      seen.delete(task.leave)
      continue
    }
    const item = "source" in task ? (task.source as Record<string, unknown>)[task.key] : task.value
    if (
      ("key" in task && task.key === "requestScope") ||
      isGenerationControl(item) ||
      item instanceof AbortSignal
    ) {
      task.put(item)
      continue
    }
    if (item instanceof Date) {
      task.put(new Date(item.getTime()))
      continue
    }
    if (item instanceof Uint8Array) {
      task.put(Buffer.from(item))
      continue
    }
    if (!item || typeof item !== "object") {
      task.put(item)
      continue
    }
    const previous = seen.get(item)
    if (previous) {
      task.put(previous)
      continue
    }
    const array = Array.isArray(item)
    const copy: unknown[] | Record<string, unknown> = array ? new Array(item.length) : {}
    seen.set(item, copy)
    task.put(copy)
    work.push({ leave: item })
    const keys = array
      ? Array.from({ length: item.length }, (_, index) => String(index)).filter((key) => key in item)
      : Object.keys(item).filter((key) => !("exclude" in task && task.exclude?.includes(key)))
    for (let index = keys.length - 1; index >= 0; index--) {
      const key = keys[index]!
      work.push({
        source: item,
        key,
        put: (child) =>
          Object.defineProperty(copy, key, {
            value: child,
            writable: true,
            enumerable: true,
            configurable: true,
          }),
      })
    }
  }
  return result as T
}

/**
 * Accept the loose structural request shape from the model-runtime client port
 * and normalize it into the strong protocol request. Explicitly supplied values
 * of the wrong type still fail closed; raw values never enter the error text.
 */
export function normalizeModelRequest(input: ModelRequestInput): LLMRequest {
  if (!input || typeof input !== "object" || Array.isArray(input))
    throw new TypeError("Model request must be an object")
  const source = input as Record<string, unknown>
  if (source.messages !== undefined && !Array.isArray(source.messages))
    throw new TypeError("Model request messages must be an array")
  if (source.tools !== undefined && !Array.isArray(source.tools))
    throw new TypeError("Model request tools must be an array")
  if (source.systemPrompt !== undefined && typeof source.systemPrompt !== "string")
    throw new TypeError("Model request systemPrompt must be a string")
  return {
    ...(input as LLMRequest),
    messages: (source.messages ?? []) as LLMRequest["messages"],
    tools: (source.tools ?? []) as LLMRequest["tools"],
    systemPrompt: (source.systemPrompt ?? "") as string,
  }
}

const composedCallbacks = new WeakMap<Function, readonly Function[]>()

/**
 * Ordered callback composition with flattening and deduplication. Composed
 * products remember their flat member list (WeakMap), so composing a product
 * again does not invoke a captured member twice. Liveness observers can be
 * isolated so one throwing observer cannot suppress the others.
 */
function compose<T extends unknown[]>(
  a: ((...args: T) => void) | undefined,
  b: ((...args: T) => void) | undefined,
  isolateMembers = false,
): ((...args: T) => void) | undefined {
  if (!a || a === b) return b ?? a
  if (!b) return a
  const callbacks = [
    ...new Set([
      ...(composedCallbacks.get(a) ?? [a]),
      ...(composedCallbacks.get(b) ?? [b]),
    ]),
  ] as ((...args: T) => void)[]
  const result = (...args: T) => {
    for (const callback of callbacks) {
      if (isolateMembers) {
        try {
          callback(...args)
        } catch {
          /* Non-refusing liveness members cannot suppress each other. */
        }
      } else callback(...args)
    }
  }
  composedCallbacks.set(result, callbacks)
  return result
}

export function preparedControls(
  request: PreparedStreamControl,
  control?: PreparedStreamControl,
): PreparedStreamControl {
  if (request.generation && control?.generation && request.generation !== control.generation)
    throw generationError("GENERATION_CONFLICT")
  const generation = control?.generation ?? request.generation
  if (generation && !isGenerationControl(generation))
    throw generationError("GENERATION_UNSUPPORTED")
  const owned = generation && isGenerationControl(generation) ? generation : undefined
  const signals = [
    ...new Set(
      [request.signal, control?.signal, owned?.signal].filter(
        (signal): signal is AbortSignal => signal instanceof AbortSignal,
      ),
    ),
  ]
  return {
    ...(owned ? { generation: owned } : {}),
    onTransportIssue: compose(request.onTransportIssue, control?.onTransportIssue, true),
    validateBeforeTransport: compose(
      request.validateBeforeTransport,
      control?.validateBeforeTransport,
    ),
    confirmExecution: compose(request.confirmExecution, control?.confirmExecution),
    signal: signals.length > 1 ? AbortSignal.any(signals) : signals[0],
    onStreamActivity: control?.onStreamActivity ?? request.onStreamActivity,
    onTerminalResponse: control?.onTerminalResponse ?? request.onTerminalResponse,
  }
}

export function invalidPreparedRequest(message: string, code = "INVALID_ARGUMENT"): Error {
  return Object.assign(new Error(message), {
    code,
    legacyErrorEvent: true,
    modelFailure: {
      code,
      message,
      reason: code === "MODEL_BINDING_MISMATCH" ? "unknown" : "output-limit",
    },
  })
}

export function validateOutputCap(cap: number | undefined, minimum = 1): void {
  if (
    !Number.isSafeInteger(minimum) ||
    minimum < 1 ||
    (cap !== undefined && (!Number.isSafeInteger(cap) || cap < minimum))
  )
    throw invalidPreparedRequest(
      "Prepared output cap is below the adapter minimum or is not a positive safe integer",
    )
}

export function preparedModelClient(prepare: NonNullable<ModelClient["prepare"]>): ModelClient {
  return {
    prepare,
    async *stream(request) {
      let prepared: PreparedModelRequest
      try {
        prepared = await prepare(request)
      } catch (error) {
        if (request.signal?.aborted) throw modelAbortError()
        if (
          !(error instanceof Error) ||
          !(error as Error & { legacyErrorEvent?: boolean }).legacyErrorEvent
        )
          throw error
        yield { type: "error", error }
        return
      }
      yield* prepared.stream()
    },
  }
}

/** Deep readonly facts only; transport Buffers remain private in closures. */
export function freezePreparedFacts<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const item of Object.values(value)) freezePreparedFacts(item)
    Object.freeze(value)
  }
  return value
}

export function wrapPreparedRequest(
  prepared: PreparedModelRequest,
  wrap: (
    stream: (control?: PreparedStreamControl) => AsyncIterable<LLMStreamEvent>,
    control: PreparedStreamControl | undefined,
    measurement: PreparedRequestMeasurement,
  ) => AsyncIterable<LLMStreamEvent>,
  retryPolicy = prepared.retryPolicy ?? NO_GENERATION_RETRY,
): PreparedModelRequest {
  const result: PreparedModelRequest = Object.freeze({
    ...(prepared.localExecutionIdentity
      ? { localExecutionIdentity: prepared.localExecutionIdentity }
      : {}),
    retryPolicy: freezeGenerationRetry(retryPolicy),
    measurement: prepared.measurement,
    textOutput: readPreparedTextOutput(prepared),
    ...(prepared.validation !== undefined ? { validation: prepared.validation } : {}),
    withOutputCap: (cap: number | undefined) =>
      wrapPreparedRequest(prepared.withOutputCap(cap), wrap, retryPolicy),
    stream: (control?: PreparedStreamControl) =>
      wrap((next) => prepared.stream(next), control, prepared.measurement),
  })
  return result
}

/** Reuse a wrapper against a frozen request/prepare pair. Derivatives re-enter
 * the same owner, so the uncomposed inner prepared request cannot escape. */
export function withPreparedRequests(
  client: ModelClient,
  wrap: (
    inner: ModelClient,
    measurement: PreparedRequestMeasurement,
    retryBudget?: PreparedStreamControl["retryBudget"],
  ) => ModelClient,
  retryPolicy?: import("./generation.ts").GenerationRetry,
): ModelClient {
  const validateIngress = client.validateBeforeSnapshot?.bind(client)
  const wrapped = preparedModelClient(async (request) => {
    validateIngress?.(request)
    const captured = normalizeModelRequest(snapshotModelData(request))
    const prepared = await prepareModelRequest(client, captured)
    throwIfAborted(captured.signal)
    return wrapPreparedRequest(
      prepared,
      (stream, control, measurement) =>
        wrap(
          {
            stream: (executionRequest) => {
              const next = preparedControls(captured, executionRequest)
              // A waiting guard outside the retry owner passes its budget
              // through. The retry owner consumes it before the raw adapter.
              return !retryPolicy && prepared.retryPolicy && prepared.retryPolicy.mode !== "off" &&
                control?.retryBudget !== undefined
                ? stream({ ...next, retryBudget: control.retryBudget })
                : stream(next)
            },
          },
          measurement,
          control?.retryBudget,
        ).stream({ ...captured, ...preparedControls(captured, control) }),
      retryPolicy ?? prepared.retryPolicy,
    )
  })
  Object.defineProperty(wrapped, "executionIdentity", {
    get: () => client.executionIdentity,
    enumerable: true,
    configurable: true,
  })
  if (validateIngress)
    Object.defineProperty(wrapped, "validateBeforeSnapshot", {
      value: validateIngress,
      enumerable: false,
      configurable: false,
      writable: false,
    })
  const dispose = client.dispose
  if (typeof dispose === "function")
    Object.defineProperty(wrapped, "dispose", {
      value: dispose.bind(client),
      enumerable: false,
      configurable: false,
      writable: false,
    })
  return wrapped
}

/**
 * Prepare through a client's own prepare when present, otherwise declare an
 * honest neutral-only descriptor for a stream-only custom client.
 */
export async function prepareModelRequest(
  client: ModelClient,
  request: ModelRequestInput,
): Promise<PreparedModelRequest> {
  throwIfAborted(request.signal)
  client.validateBeforeSnapshot?.(request)
  if (client.prepare) return await client.prepare(request)
  const captured = normalizeModelRequest(snapshotModelData(request))
  const counter = new ProjectionCounter()
  counter.text("system", captured.systemPrompt)
  counter.structured("toolSchemas", captured.tools)
  for (const message of captured.messages) {
    counter.unit(message, message.role, () => {
      if (typeof message.content === "string")
        counter.text(message.role === "tool" ? "toolResults" : "visibleText", message.content)
      else
        for (const part of message.content) {
          if (part.type === "text")
            counter.text(
              message.role === "tool" ? "toolResults" : "visibleText",
              part.text,
            )
          else counter.image(part.image.dataBase64)
        }
      if (message.role === "assistant") counter.structured("toolArguments", message.toolCalls)
    })
  }
  counter.uncertainties.add("custom-client-projection-unavailable")
  const input = counter.finish(
    { protocol: "custom", modelId: "unknown" },
    { system: captured.systemPrompt, tools: captured.tools, messages: captured.messages },
    { system: captured.systemPrompt, tools: captured.tools },
    [],
    "neutral-only",
  )
  function derive(cap: number | undefined): PreparedModelRequest {
    validateOutputCap(cap)
    return Object.freeze({
      retryPolicy: NO_GENERATION_RETRY,
      textOutput: readPreparedTextOutput({}),
      validation: createPreparedValidation({
        version: 1,
        route: "custom",
        contract: "neutral-only-v1",
        status: "partial",
        coverage: "neutral-only",
        native: "unverified",
        issues: [],
        gaps: ["custom-client"],
        omittedIssueCount: 0,
      }),
      measurement: freezePreparedFacts({
        projectionId: input.inputFingerprint,
        input,
        output: {
          capSupport: "unknown" as const,
          configuredCap: cap,
          minimumCap: 1,
          source: "request" as const,
        },
        packet: {
          sizeKind: "neutral-envelope-estimate" as const,
          sdkCommandBytesEstimate: Buffer.byteLength(
            stringifyJsonData({
              system: captured.systemPrompt,
              tools: captured.tools,
              messages: captured.messages,
            })!,
          ),
          inlineBinaryBytes: counter.inlineBinaryBytes,
          cacheMetadataBytes: 0,
          signatureBytes: 0,
        },
      }),
      withOutputCap: derive,
      stream: (control?: PreparedStreamControl) => {
        const actual = preparedControls(captured, control)
        if (actual.generation) throw generationError("GENERATION_UNSUPPORTED")
        actual.validateBeforeTransport?.()
        // Explicit standalone opaque clients retain conservative invocation
        // semantics. This is not durable physical evidence or a managed grant.
        try {
          actual.onTransportIssue?.()
        } catch {
          /* Invocation observers do not alter execution. */
        }
        const {
          validateBeforeTransport: _guard,
          confirmExecution: _confirmation,
          onTransportIssue: _issue,
          ...executionControl
        } = actual
        const {
          validateBeforeTransport: _capturedGuard,
          confirmExecution: _capturedConfirmation,
          onTransportIssue: _capturedIssue,
          maxOutputTokens: _previousCap,
          ...data
        } = snapshotModelData(captured)
        return client.stream({
          ...data,
          ...(cap !== undefined ? { maxOutputTokens: cap } : {}),
          ...executionControl,
        })
      },
    })
  }
  return derive(captured.maxOutputTokens)
}
