import { createHash } from "node:crypto"
import type {
  BuildModelClient,
  ModelClient,
  ModelRequest,
  ModelStreamEvent,
  ModelWaitPolicy,
  ModelWaitSettings,
  PreparedModelRequest,
  PreparedStreamControl,
  ProviderProfile,
  RetryPolicyConfig,
} from "./types.ts"
import type { ProviderView } from "./profile.ts"
import { normalizeModelRetryLimit, normalizeModelWait } from "./validation.ts"

const opaqueControls = new WeakSet<object>()

function isOpaqueExecutionControl(value: unknown): boolean {
  if (!value || typeof value !== "object") return false
  if (opaqueControls.has(value)) return true
  const candidate = value as { reserve?: unknown; signal?: unknown }
  if (typeof candidate.reserve === "function" && candidate.signal instanceof AbortSignal) {
    // Legacy generation controls are WeakSet-branded; copying them would break
    // that identity in an injected legacy client. Keep the opaque capability.
    opaqueControls.add(value)
    return true
  }
  return false
}

/** Copy request/profile data without cloning AbortSignals, callbacks or opaque controls. */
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
    const item =
      "source" in task
        ? (task.source as Record<string, unknown>)[task.key]
        : task.value
    if (
      ("key" in task && task.key === "requestScope") ||
      isOpaqueExecutionControl(item) ||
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
      : Object.keys(item).filter(
          (key) => !("exclude" in task && task.exclude?.includes(key)),
        )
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

export function preparedModelClient(
  prepare: NonNullable<ModelClient["prepare"]>,
): ModelClient {
  const client: ModelClient = {
    prepare,
    async *stream(request) {
      let prepared: PreparedModelRequest
      try {
        prepared = await prepare(request)
      } catch (error) {
        if (
          request.signal?.aborted ||
          !(error instanceof Error) ||
          !(error as Error & { legacyErrorEvent?: boolean }).legacyErrorEvent
        ) {
          throw error
        }
        yield { type: "error", error }
        return
      }
      yield* prepared.stream()
    },
  }
  return client
}

function generationError(code: string): Error {
  return Object.assign(new Error(code), { code })
}

function validateOutputCap(cap: number | undefined, minimum = 1): void {
  if (
    !Number.isSafeInteger(minimum) ||
    minimum < 1 ||
    (cap !== undefined && (!Number.isSafeInteger(cap) || cap < minimum))
  ) {
    throw Object.assign(
      new Error("Prepared output cap is below the adapter minimum or is not a positive safe integer"),
      { code: "INVALID_ARGUMENT", legacyErrorEvent: true },
    )
  }
}

/** Ordered callback composition; liveness observers are isolated from each other. */
function composeCallbacks<A extends unknown[]>(
  first: ((...args: A) => void) | undefined,
  second: ((...args: A) => void) | undefined,
  isolate = false,
): ((...args: A) => void) | undefined {
  if (!first || first === second) return second ?? first
  if (!second) return first
  return (...args: A) => {
    for (const callback of [first, second]) {
      if (isolate) {
        try {
          callback(...args)
        } catch {
          /* Non-refusing liveness members cannot suppress each other. */
        }
      } else callback(...args)
    }
  }
}

/** Count inline image payload bytes in the neutral envelope; protocol metadata is not projected. */
function inlineBinaryBytes(messages: unknown): number {
  let bytes = 0
  const active = new WeakSet<object>()
  const pending: ({ value: unknown } | { leave: object })[] = [{ value: messages }]
  while (pending.length) {
    const work = pending.pop()!
    if ("leave" in work) {
      active.delete(work.leave)
      continue
    }
    const value = work.value
    if (!value || typeof value !== "object" || active.has(value)) continue
    active.add(value)
    pending.push({ leave: value })
    const record = value as Record<string, unknown>
    if (!Array.isArray(value) && record.type === "image" && record.image && typeof record.image === "object") {
      const data = (record.image as Record<string, unknown>).dataBase64
      if (typeof data === "string") bytes += Buffer.byteLength(data, "base64")
      else if (data instanceof Uint8Array) bytes += data.byteLength
    }
    const children = Array.isArray(value) ? value : Object.values(record)
    for (let index = children.length - 1; index >= 0; index--) {
      const child = children[index]
      if (child && typeof child === "object") pending.push({ value: child })
    }
  }
  return bytes
}

/**
 * Conservative prepared descriptor for a stream-only injected client. It
 * declares neutral-only coverage and unknown cap support honestly; protocol
 * clients that expose `prepare()` are forwarded unchanged.
 */
export function createFallbackPrepared(
  client: ModelClient,
  originalRequest: ModelRequest,
): PreparedModelRequest {
  const captured = snapshotModelData(originalRequest)
  const inlineBytes = inlineBinaryBytes(captured.messages)
  const envelope = {
    system: captured.systemPrompt ?? "",
    tools: captured.tools ?? [],
    messages: captured.messages ?? [],
  }
  let serialized = "[unserializable]"
  try {
    serialized = JSON.stringify(envelope) ?? "null"
  } catch {
    /* Non-JSON test doubles still get an opaque neutral identity. */
  }
  const fingerprint = createHash("sha256").update(serialized).digest("hex")
  function derive(cap: number | undefined): PreparedModelRequest {
    validateOutputCap(cap)
    return Object.freeze({
      retryPolicy: Object.freeze({ mode: "off", maxRetries: 0 }),
      textOutput: Object.freeze({ status: "unknown", reason: "not-declared" }),
      validation: Object.freeze({
        version: 1,
        route: "custom",
        contract: "neutral-only-v1",
        status: "partial",
        coverage: "neutral-only",
        native: "unverified",
        issues: Object.freeze([]),
        gaps: Object.freeze(["custom-client"]),
        omittedIssueCount: 0,
      }),
      measurement: Object.freeze({
        projectionId: fingerprint,
        input: Object.freeze({
          version: 1,
          protocol: "custom",
          modelId: "unknown",
          bindingFingerprint: fingerprint,
          shapeFingerprint: fingerprint,
          inputFingerprint: fingerprint,
          units: Object.freeze([]),
          components: Object.freeze({}),
          coverage: "neutral-only",
          uncertainties: Object.freeze(["custom-client-projection-unavailable"]),
          overriddenInputFields: Object.freeze([]),
        }),
        output: Object.freeze({
          capSupport: "unknown",
          ...(cap !== undefined ? { configuredCap: cap } : {}),
          minimumCap: 1,
          source: "request",
        }),
        packet: Object.freeze({
          sizeKind: "neutral-envelope-estimate",
          inlineBinaryBytes: inlineBytes,
          cacheMetadataBytes: 0,
          signatureBytes: 0,
        }),
      }),
      withOutputCap: (next: number | undefined) => derive(next),
      stream: (control?: PreparedStreamControl): AsyncIterable<ModelStreamEvent> => {
        if (captured.generation || control?.generation) throw generationError("GENERATION_UNSUPPORTED")
        const validate = composeCallbacks(captured.validateBeforeTransport, control?.validateBeforeTransport)
        const issue = composeCallbacks(captured.onTransportIssue, control?.onTransportIssue, true)
        const confirm = composeCallbacks(captured.confirmExecution, control?.confirmExecution)
        validate?.()
        try {
          issue?.()
        } catch {
          /* Invocation observers do not alter execution. */
        }
        const request: ModelRequest = snapshotModelData(captured)
        // Transport-owned callbacks are consumed here and never leaked raw to
        // the injected client. Only the composed execution capabilities remain.
        delete request.validateBeforeTransport
        delete request.onTransportIssue
        delete request.confirmExecution
        const signals = [...new Set([captured.signal, control?.signal].filter(
          (signal): signal is AbortSignal => signal instanceof AbortSignal,
        ))]
        if (signals.length > 0) {
          request.signal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]!
        } else {
          delete request.signal
        }
        delete request.maxOutputTokens
        if (cap !== undefined) request.maxOutputTokens = cap
        if (confirm) request.confirmExecution = confirm
        const activity = control?.onStreamActivity ?? captured.onStreamActivity
        if (activity) request.onStreamActivity = activity
        const terminal = control?.onTerminalResponse ?? captured.onTerminalResponse
        if (terminal) request.onTerminalResponse = terminal
        return client.stream(request)
      },
    })
  }
  return derive(captured.maxOutputTokens)
}

async function prepareModelRequestCompat(
  client: ModelClient,
  request: ModelRequest,
): Promise<PreparedModelRequest> {
  request.signal?.throwIfAborted()
  if (typeof client.prepare === "function") return await client.prepare(request)
  return createFallbackPrepared(client, request)
}

export interface BindingClientOptions {
  initialWait: ModelWaitSettings
  initialLimit: number
  readWait: () => Promise<ModelWaitSettings>
  readLimit: () => Promise<number>
}

/** One binding owns its active client and policies. Reads stay live per stream. */
export async function createBindingClient(
  options: BindingClientOptions,
  buildClient: BuildModelClient,
  profileInput: ProviderProfile,
  view: ProviderView,
  modelId: string,
): Promise<ModelClient> {
  const profile = snapshotModelData(profileInput)
  const initialWait = normalizeModelWait(options.initialWait)
  profile.modelWait = {
    firstResponseMs: initialWait.firstResponseSeconds * 1000,
    progressMs: initialWait.progressSeconds * 1000,
  }
  let activeWait: ModelWaitSettings = { ...initialWait }
  let activeClient = buildClient(profile, modelId)
  let activeLimit = options.initialLimit
  const validateIngress = (request: ModelRequest) => activeClient.validateBeforeSnapshot?.(request)
  const client = preparedModelClient(async (originalRequest) => {
    validateIngress(originalRequest)
    const request = snapshotModelData(originalRequest)
    request.signal?.throwIfAborted()
    const wait = normalizeModelWait(await options.readWait())
    const limit =
      view.template?.retryPolicy !== undefined
        ? activeLimit
        : normalizeModelRetryLimit(await options.readLimit())
    request.signal?.throwIfAborted()
    if (
      limit !== activeLimit ||
      wait.firstResponseSeconds !== activeWait.firstResponseSeconds ||
      wait.progressSeconds !== activeWait.progressSeconds
    ) {
      const modelWait: ModelWaitPolicy = {
        firstResponseMs: wait.firstResponseSeconds * 1000,
        progressMs: wait.progressSeconds * 1000,
      }
      const retryPolicy: RetryPolicyConfig = view.template?.retryPolicy ?? {
        mode: "normal",
        maxRetries: limit,
      }
      const candidate = buildClient({ ...profile, modelWait, retryPolicy }, modelId)
      // Validate the candidate before publishing any rebuilt state. A rejected
      // rebuild must leave the previous client, wait and retry limit coherent.
      candidate.validateBeforeSnapshot?.(originalRequest)
      activeClient = candidate
      activeWait = wait
      activeLimit = limit
    }
    const current = activeClient
    return prepareModelRequestCompat(current, request)
  })
  Object.defineProperty(client, "validateBeforeSnapshot", {
    value: validateIngress,
    enumerable: false,
    configurable: false,
    writable: false,
  })
  return Object.assign(
    client,
    profile.executionIdentity !== undefined
      ? { executionIdentity: profile.executionIdentity }
      : {},
  )
}
