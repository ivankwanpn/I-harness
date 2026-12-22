import { createHash } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import * as api from "@ih-neo/model-wire"

const encoder = new TextEncoder()
const pngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgljAAAABtAEyjrQGtAAAAAElFTkSuQmCC"

function streamOf(chunks, onCancel) {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk))
      controller.close()
    },
    cancel() {
      onCancel?.()
    },
  })
}

function assertNoSecret(value, canary, seen = new Set()) {
  expect(String(value), "String(value) leaked the canary").not.toContain(canary)
  if (!value || typeof value !== "object" || seen.has(value)) return
  seen.add(value)
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !("value" in descriptor)) continue
    const child = descriptor.value
    if (typeof child === "string")
      expect(child, `${String(key)} leaked the canary`).not.toContain(canary)
    else if (child && typeof child === "object") assertNoSecret(child, canary, seen)
  }
}

describe("SSE helpers", () => {
  it("frames CRLF, CR, multi-line data and residual blocks and releases early readers", async () => {
    const blocks = []
    for await (const block of api.readSseBlocks(
      streamOf(["data: a\r", "\ndata: b\r\n\r", "\ndata: tail"]),
    )) {
      blocks.push(block)
    }
    expect(blocks).toEqual(["data: a\ndata: b", "data: tail"])
    expect(api.parseSseFrames("event: one\r\ndata: first\r\ndata: second\r\n\r\ndata: final")).toEqual([
      { event: "one", data: "first\nsecond" },
      { data: "final" },
    ])
    expect(api.parseSseBlock(": comment\nfield: ignored\ndata:no-space\nevent: named")).toEqual({
      event: "named",
      data: "no-space",
    })
    expect(api.parseSseBlock(": only a comment")).toBeUndefined()

    let cancelled = 0
    const events = []
    let done = false
    for await (const event of api.decodeModelSse(
      streamOf(
        [
          "data: one\n\n",
          "data: done\n\n",
          "data: never\n\n",
        ],
        () => {
          cancelled++
        },
      ),
      {},
      (block) => {
        if (block === "data: done") {
          done = true
          return []
        }
        return [{ type: "text/chunk", text: block.replace(/^data: /, "") }]
      },
      () => [{ type: "end" }],
      () => done,
    )) {
      events.push(event)
    }
    expect(events.map((event) => event.text ?? event.type)).toEqual(["one", "end"])
    expect(cancelled).toBe(1)
  })

  it("normalizes decode failures to the error channel and respects cancellation", async () => {
    const canary = "sk-canary-sse-parse-7f3a"
    const bad = []
    for await (const event of api.decodeModelSse(
      streamOf([`data: {"secret":"${canary}"\n\n`]),
      {},
      (block) => api.parseSseFrames(block).map((frame) => {
        const parsed = JSON.parse(frame.data)
        return { type: "text/chunk", text: parsed.text }
      }),
      () => [{ type: "end" }],
    )) {
      bad.push(event)
    }
    expect(bad).toHaveLength(1)
    expect(bad[0].type).toBe("error")
    expect(bad[0].error).toMatchObject({
      code: "MALFORMED_RESPONSE",
      message: "Model response is malformed.",
      modelFailure: { code: "MALFORMED_RESPONSE", reason: "unknown" },
    })
    expect(bad[0].error.message).not.toContain("broken")
    expect(bad[0].error.message).not.toContain(canary)
    expect(bad[0].error.cause).toBeUndefined()
    assertNoSecret(bad[0].error, canary)
    assertNoSecret(bad[0], canary)

    const failed = []
    for await (const event of api.decodeModelSse(
      streamOf(["data: error\n\n"]),
      {},
      () => [{ type: "error", error: Object.assign(new Error("stream failed"), { code: "SERVER" }) }],
      () => [{ type: "end" }],
    )) {
      failed.push(event)
    }
    expect(failed).toEqual([
      {
        type: "error",
        error: expect.objectContaining({
          code: "SERVER",
          message: "Model service failed.",
          modelFailure: { code: "SERVER", reason: "unknown", message: "Model service failed." },
        }),
      },
    ])
    assertNoSecret(failed[0].error, "stream failed")

    const controller = new AbortController()
    controller.abort()
    await expect(
      Array.fromAsync(
        api.decodeModelSse(
          streamOf(["data: one\n\n"]),
          { signal: controller.signal },
          () => [{ type: "text/chunk", text: "one" }],
          () => [],
        ),
      ),
    ).rejects.toMatchObject({ name: "AbortError" })
  })

  it("normalizes raw stream read failures at both readSseBlocks and decodeModelSse boundaries", async () => {
    const canary = "sk-canary-stream-read-42b1"
    const broken = () =>
      new ReadableStream({
        pull(controller) {
          controller.error(new Error(`upstream leaked Authorization: Bearer ${canary}`))
        },
      })
    await expect(
      (async () => {
        for await (const block of api.readSseBlocks(broken())) void block
      })(),
    ).rejects.toMatchObject({
      code: "TRANSPORT",
      message: "Model transport failed.",
      modelFailure: { code: "TRANSPORT", reason: "unknown", message: "Model transport failed." },
    })
    let readFailure
    try {
      for await (const block of api.readSseBlocks(broken())) void block
    } catch (error) {
      readFailure = error
    }
    expect(readFailure.cause).toBeUndefined()
    expect(readFailure.message).not.toContain(canary)
    assertNoSecret(readFailure, canary)

    const events = await Array.fromAsync(
      api.decodeModelSse(
        broken(),
        {},
        () => [],
        () => [],
      ),
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: "error",
      error: {
        code: "TRANSPORT",
        message: "Model transport failed.",
        modelFailure: { code: "TRANSPORT", reason: "unknown" },
      },
    })
    expect(events[0].error.cause).toBeUndefined()
    assertNoSecret(events[0].error, canary)
    assertNoSecret(events[0], canary)
  })

  it("cancels and releases an owned reader when aborted while read is pending", async () => {
    let cancelled = 0
    const body = new ReadableStream({
      pull() {
        return new Promise(() => {})
      },
      cancel() {
        cancelled++
      },
    })
    const controller = new AbortController()
    const iterator = api.readSseBlocks(body, controller.signal)[Symbol.asyncIterator]()
    const pending = iterator.next()
    await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort(new Error("caller reason with sk-canary-abort-reason"))
    await expect(pending).rejects.toMatchObject({
      name: "AbortError",
      code: "ABORTED",
      message: "Model request aborted",
    })
    expect(cancelled).toBe(1)
    await iterator.return?.()
    expect(cancelled).toBe(1)
  })
})

describe("image projection", () => {
  it("masks image payloads for text-only routes and preserves original messages", async () => {
    const base64 = "A".repeat(32)
    const messages = [
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", image: { mediaType: "image/png", dataBase64: base64 } },
        ],
      },
      {
        role: "tool",
        toolCallId: "call_1",
        content: `{"output":{"images":[{"dataBase64":"${base64}"}]}}`,
      },
    ]
    const projected = await api.projectImagesForProvider(messages, false)
    expect(projected[0].content).toEqual([
      { type: "text", text: "look" },
      { type: "text", text: "[image omitted: model is text-only; base64:AAAAAAAA]" },
    ])
    expect(projected[1].content).toBe(
      '{"output":{"images":[{"dataBase64":"[image omitted: base64:AAAAAAAA]"}]}}',
    )
    expect(messages[0].content[1].image.dataBase64).toBe(base64)
  })

  it("validates vision input with Neo image-validation and replaces invalid images with bounded text", async () => {
    const valid = [
      {
        role: "user",
        content: [{ type: "image", image: { mediaType: "image/png", dataBase64: pngBase64 } }],
      },
    ]
    const projected = await api.projectImagesForProvider(valid, true)
    expect(projected).toEqual(valid)
    expect(projected).not.toBe(valid)
    expect(projected[0]).not.toBe(valid[0])

    const invalidBase64 = "not-an-image-secret-bytes"
    const invalid = [
      {
        role: "user",
        content: [
          { type: "image", image: { mediaType: "image/png", dataBase64: invalidBase64 } },
        ],
      },
    ]
    const replaced = await api.projectImagesForProvider(invalid, true)
    const hash = createHash("sha256").update(invalidBase64).digest("hex").slice(0, 16)
    expect(replaced[0].content).toEqual([
      {
        type: "text",
        text: `[Image unavailable: Invalid image: noncanonical base64; reference ${hash}. Original attachment is preserved in session history. Re-read or regenerate the image.]`,
      },
    ])
    expect(replaced[0].content[0].text).not.toContain(invalidBase64)

    const controller = new AbortController()
    controller.abort()
    await expect(api.projectImagesForProvider(valid, true, controller.signal)).rejects.toMatchObject({
      name: "AbortError",
    })
  })
})

describe("prepared payloads and injected HTTP terminal", () => {
  function project(input, request) {
    const counter = new api.ProjectionCounter("projected-pricing-v2", "one-unit-per-assistant")
    counter.text("otherInput", JSON.stringify(input))
    return counter.finish(
      { protocol: "demo", modelId: "demo-model", expectedModelId: "demo-model" },
      input,
      input,
      [],
      "complete",
    )
  }
  function makePayload({ fetch, request, validator, read, capBody } = {}) {
    const identity = request?.executionIdentity
    const events = []
    const prepared = api.createPreparedHttpPayload({
      body: { model: "demo-model", value: "first", max_tokens: 16 },
      request,
      validate:
        validator ??
        ((body, packet) => {
          const check = api.validationCollector("openai-compatible")
          check.gap("limit-unverified")
          if (typeof body.value !== "string" || body.value.length === 0)
            check.issue("shape", "request")
          if (packet.kind !== "http-json-body" || packet.bodyBytes <= 0)
            check.issue("shape", "generation")
          return check.finish()
        }),
      describe: (body) => ({
        input: project(body, request),
        packet: {
          sizeKind: "http-json-body",
          inlineBinaryBytes: 0,
          cacheMetadataBytes: 0,
          signatureBytes: 0,
        },
      }),
      output: (body, actualRequest) => ({
        capSupport: "supported",
        configuredCap: actualRequest.maxOutputTokens ?? body.max_tokens,
        effectiveCap: body.max_tokens,
        minimumCap: 1,
        source: actualRequest.maxOutputTokens !== undefined ? "request" : "route",
      }),
      cap: (body, cap) => {
        delete body.max_tokens
        if (cap !== undefined) body.max_tokens = cap
        return body
      },
      textOutput: () => ({ status: "allowed", reason: "ordinary-text" }),
      transport: {
        label: "demo",
        fetch:
          fetch ??
          (async (url, init) => {
            events.push({ url: String(url), init })
            return new Response(
              streamOf(["data: first\n\n", "data: done\n\n"]),
              { status: 200 },
            )
          }),
        prepare(_body, serialized, control) {
          events.push({ prepared: serialized })
          return {
            url: "https://demo.example.test/v1/chat",
            identity,
            state: { tag: "state" },
            init: {
              headers: { authorization: "Bearer synthetic" },
              signal: control.signal,
            },
          }
        },
        async *read(response, _body, control, state) {
          events.push({ read: true, state, signal: control.signal })
          if (read) {
            yield* read(response)
            return
          }
          for await (const block of api.readSseBlocks(response.body)) {
            const frame = api.parseSseBlock(block)
            if (!frame) continue
            if (frame.data === "done") yield { type: "end" }
            else yield { type: "text/chunk", text: frame.data.replace(/^data: /, "") }
          }
        },
      },
    })
    return { prepared, events }
  }

  it("measures and validates the exact serialized body, then hands off in the confirmed order", async () => {
    const signal = new AbortController().signal
    const identity = {
      version: 1,
      runtimeId: "runtime-a",
      bindingLifetimeId: "binding-b",
      authEpoch: "epoch-c",
      scope: "binding-credential",
      coldCompatible: false,
    }
    const order = []
    const confirmations = []
    const request = {
      messages: [],
      tools: [],
      systemPrompt: "",
      signal,
      executionIdentity: identity,
      validateBeforeTransport: () => order.push("validate"),
      confirmExecution: (confirmation) => {
        order.push("confirm")
        confirmations.push(confirmation)
      },
      onTransportIssue: () => order.push("issue"),
      onStreamActivity: (kind) => order.push(`activity:${kind}`),
    }
    const { prepared, events } = makePayload({ request })
    expect(prepared.localExecutionIdentity).toBeUndefined()
    expect(prepared.retryPolicy).toEqual({ mode: "off", maxRetries: 0 })
    expect(prepared.textOutput).toEqual({ status: "allowed", reason: "ordinary-text" })
    expect(prepared.validation).toMatchObject({
      version: 1,
      route: "openai-compatible",
      contract: "chat-v1",
      status: "partial",
      coverage: "final-protocol",
      native: "absent",
      gaps: ["limit-unverified"],
      issues: [],
      omittedIssueCount: 0,
    })
    const measurement = prepared.measurement
    expect(Object.isFrozen(measurement)).toBe(true)
    expect(Object.isFrozen(measurement.input)).toBe(true)
    expect(measurement.packet.bodyBytes).toBeGreaterThan(0)
    expect(measurement.input.coverage).toBe("complete")
    expect(measurement.projectionId).toBe(measurement.input.inputFingerprint)
    expect(measurement.input.semanticIdentity?.semanticId).toBe(measurement.projectionId)
    expect(measurement.output).toEqual({
      capSupport: "supported",
      configuredCap: 16,
      effectiveCap: 16,
      minimumCap: 1,
      source: "route",
    })
    expect(order).toEqual([])
    expect(events).toHaveLength(0)

    const streamEvents = await Array.fromAsync(prepared.stream())
    expect(streamEvents).toEqual([
      { type: "text/chunk", text: "first" },
      { type: "end" },
    ])
    const fetchEvent = events.filter((event) => event.init).at(-1)
    expect(fetchEvent.url).toBe("https://demo.example.test/v1/chat")
    expect(fetchEvent.init.method).toBe("POST")
    expect(fetchEvent.init.headers).toEqual({ authorization: "Bearer synthetic" })
    expect(fetchEvent.init.signal).toBeInstanceOf(AbortSignal)
    expect(fetchEvent.init.signal.aborted).toBe(false)
    expect(fetchEvent.init.body).toBe(events.find((event) => event.prepared).prepared)
    expect(measurement.packet.bodyBytes).toBe(Buffer.byteLength(fetchEvent.init.body))
    expect(measurement.payloadIdentity).toEqual({
      version: 2,
      kind: "http-json-body",
      id: api.encodedProjectionDigest("http-json-body", fetchEvent.init.body),
    })
    expect(order).toEqual(["confirm", "validate", "issue", "activity:response-start"])
    expect(confirmations).toHaveLength(1)
    expect(confirmations[0]).toMatchObject({
      version: 1,
      semanticId: measurement.input.semanticIdentity.semanticId,
      payloadId: measurement.payloadIdentity.id,
      payloadKind: "http-json-body",
      identity,
    })
    expect(confirmations[0].sendId).toMatch(/^[0-9a-f-]{36}$/)
    expect(events.find((event) => event.read)).toMatchObject({
      read: true,
      state: { tag: "state" },
      signal,
    })
  })

  it("derives output-cap bodies without changing the original payload and revalidates every derivation", async () => {
    const { prepared, events } = makePayload({ request: { messages: [], tools: [], systemPrompt: "" } })
    await Array.fromAsync(prepared.stream())
    const originalSerialized = events.find((event) => event.prepared).prepared
    expect(JSON.parse(originalSerialized)).toEqual({
      model: "demo-model",
      value: "first",
      max_tokens: 16,
    })
    const capped = prepared.withOutputCap(5)
    expect(capped).not.toBe(prepared)
    expect(prepared.measurement.output.configuredCap).toBe(16)
    expect(capped.measurement.output).toMatchObject({
      configuredCap: 5,
      effectiveCap: 5,
      source: "request",
    })
    expect(capped.validation).toMatchObject({ status: "partial", gaps: ["limit-unverified"] })
    expect(capped.measurement.payloadIdentity.id).not.toBe(prepared.measurement.payloadIdentity.id)
    await Array.fromAsync(capped.stream())
    const fetchEvent = events.filter((event) => event.init).at(-1)
    expect(JSON.parse(fetchEvent.init.body)).toEqual({
      model: "demo-model",
      value: "first",
      max_tokens: 5,
    })
    expect(capped.measurement.packet.bodyBytes).toBe(Buffer.byteLength(fetchEvent.init.body))
    const reset = capped.withOutputCap(undefined)
    await Array.fromAsync(reset.stream())
    expect(JSON.parse(events.filter((event) => event.init).at(-1).init.body)).toEqual({
      model: "demo-model",
      value: "first",
    })
    // The original prepared payload was never mutated by derivations.
    await Array.fromAsync(prepared.stream())
    expect(events.filter((event) => event.init).at(-1).init.body).toBe(originalSerialized)
    expect(() => prepared.withOutputCap(0)).toThrow(
      expect.objectContaining({
        code: "INVALID_ARGUMENT",
        legacyErrorEvent: true,
        modelFailure: expect.objectContaining({
          reason: "output-limit",
          validation: expect.objectContaining({
            status: "invalid",
            issues: [{ rule: "output-range", site: "generation" }],
          }),
        }),
      }),
    )
    expect(() => prepared.withOutputCap(1.5)).toThrow(
      expect.objectContaining({
        code: "INVALID_ARGUMENT",
        modelFailure: expect.objectContaining({ reason: "output-limit" }),
      }),
    )
    expect(reset.measurement.output.configuredCap).toBeUndefined()
  })

  it("rejects invalid final results and reports them through preparedModelClient as error events", async () => {
    const validator = () => {
      const check = api.validationCollector("openai-compatible")
      check.issue("parameter-conflict", "generation", "schema")
      return check.finish()
    }
    let failure
    try {
      makePayload({
        request: { messages: [], tools: [], systemPrompt: "" },
        validator,
      })
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({
      code: "INVALID_ARGUMENT",
      legacyErrorEvent: true,
      modelFailure: {
        code: "INVALID_ARGUMENT",
        reason: "schema",
        validation: {
          route: "openai-compatible",
          contract: "chat-v1",
          status: "invalid",
          coverage: "final-protocol",
          native: "absent",
          issues: [{ rule: "parameter-conflict", site: "generation" }],
          omittedIssueCount: 0,
        },
      },
    })
    expect(failure.message).toBe("Model request rejected locally: schema")
    const client = api.preparedModelClient(async (request) => {
      return makePayload({ request, validator }).prepared
    })
    const events = await Array.fromAsync(
      client.stream({ messages: [], tools: [], systemPrompt: "" }),
    )
    expect(events).toEqual([
      { type: "error", error: expect.objectContaining({ code: "INVALID_ARGUMENT" }) },
    ])
    expect(events[0].error.modelFailure.reason).toBe("schema")
  })

  it("classifies transport failures without leaking credentials and propagates caller aborts", async () => {
    const secret = "sk-canary-transport-secret-7c9e"
    const request = {
      messages: [],
      tools: [],
      systemPrompt: "",
      signal: new AbortController().signal,
    }
    const failedFetch = async () => {
      throw Object.assign(new TypeError(`fetch failed Authorization: Bearer ${secret}`), {
        cause: Object.assign(new Error(`proxy log Authorization: Bearer ${secret}`), {
          code: "ECONNRESET",
        }),
      })
    }
    const { prepared } = makePayload({ request, fetch: failedFetch })
    const events = await Array.fromAsync(prepared.stream())
    expect(events).toHaveLength(1)
    expect(events[0].type).toBe("error")
    expect(events[0].error).toMatchObject({
      code: "TRANSPORT",
      message: expect.stringContaining("demo transport failure reaching demo.example.test"),
      modelFailure: { code: "TRANSPORT" },
    })
    expect(events[0].error.message).not.toContain("proxy log")
    expect(events[0].error.message).not.toContain(secret)
    expect(events[0].error.cause).toBeUndefined()
    assertNoSecret(events[0].error, secret)
    assertNoSecret(events[0], secret)
    assertNoSecret(String(events[0].error), secret)

    const controller = new AbortController()
    let abortedSignal
    const abortingFetch = (_url, init) => {
      abortedSignal = init.signal
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          "abort",
          () =>
            reject(
              Object.assign(new Error(`aborted with ${secret}`), {
                name: "AbortError",
                cause: new Error(`cause ${secret}`),
              }),
            ),
          { once: true },
        )
      })
    }
    const { prepared: abortable } = makePayload({
      request: { messages: [], tools: [], systemPrompt: "", signal: controller.signal },
      fetch: abortingFetch,
    })
    const pending = Array.fromAsync(abortable.stream())
    await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort(new Error(`caller abort reason ${secret}`))
    const abortFailure = await pending.then(
      () => null,
      (error) => error,
    )
    expect(abortFailure).toMatchObject({
      name: "AbortError",
      code: "ABORTED",
      message: "demo request aborted by the caller",
    })
    expect(abortFailure.cause).toBeUndefined()
    assertNoSecret(abortFailure, secret)
    expect(abortedSignal.aborted).toBe(true)

    // A platform DOMException AbortError is the host's own cancellation
    // identity (core compares cause === controller.signal.reason); it stays
    // identical while custom abort reasons above remain fixed and masked.
    const platformController = new AbortController()
    const platformFetch = (_url, init) => {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })
      })
    }
    const { prepared: platformAbortable } = makePayload({
      request: { messages: [], tools: [], systemPrompt: "", signal: platformController.signal },
      fetch: platformFetch,
    })
    const platformPending = Array.fromAsync(platformAbortable.stream())
    await new Promise((resolve) => setTimeout(resolve, 0))
    platformController.abort()
    const platformFailure = await platformPending.then(
      () => null,
      (error) => error,
    )
    expect(platformFailure).toBe(platformController.signal.reason)
    expect(platformFailure).toMatchObject({ name: "AbortError" })

    const preAborted = new AbortController()
    preAborted.abort(new Error(`pre-abort reason ${secret}`))
    const { prepared: cancelled } = makePayload({
      request: { messages: [], tools: [], systemPrompt: "", signal: preAborted.signal },
    })
    const preAbortedFailure = await Array.fromAsync(cancelled.stream()).then(
      () => null,
      (error) => error,
    )
    expect(preAbortedFailure).toMatchObject({
      name: "AbortError",
      code: "ABORTED",
      message: "Model request aborted",
    })
    expect(preAbortedFailure.cause).toBeUndefined()
    assertNoSecret(preAbortedFailure, secret)

    const { prepared: normal } = makePayload({
      request: { messages: [], tools: [], systemPrompt: "" },
    })
    const lookalike = {
      signal: new AbortController().signal,
      reserve: async () => ({ issue() {}, settle: async () => {} }),
    }
    await expect(Array.fromAsync(normal.stream({ generation: lookalike }))).rejects.toMatchObject({
      code: "GENERATION_UNSUPPORTED",
    })
    const owned = api.createGenerationControl({
      signal: new AbortController().signal,
      async reserve() {
        return { issue() {}, async settle() {} }
      },
    })
    await expect(Array.fromAsync(normal.stream({ generation: owned }))).rejects.toMatchObject({
      code: "GENERATION_UNSUPPORTED",
    })
  })

  it("turns hostile rejected Error getters and Proxy traps into fixed safe TRANSPORT errors", async () => {
    const secret = "sk-canary-hostile-rejection-5a7c"
    const getterError = new Error("placeholder")
    for (const key of [
      "name",
      "message",
      "code",
      "cause",
      "httpStatus",
      "status",
      "retryAfterAt",
      "capacityLimited",
      "modelFailure",
      "data",
      "$metadata",
    ]) {
      Object.defineProperty(getterError, key, {
        configurable: true,
        enumerable: true,
        get() {
          throw new Error(`hostile getter ${secret}`)
        },
      })
    }
    const hostileProxy = new Proxy(
      {},
      {
        get() {
          throw new Error(`proxy get ${secret}`)
        },
        getPrototypeOf() {
          throw new Error(`proxy prototype ${secret}`)
        },
        getOwnPropertyDescriptor() {
          throw new Error(`proxy descriptor ${secret}`)
        },
        ownKeys() {
          throw new Error(`proxy keys ${secret}`)
        },
      },
    )
    for (const rejected of [getterError, hostileProxy]) {
      const { prepared } = makePayload({
        request: { messages: [], tools: [], systemPrompt: "" },
        fetch: async () => {
          throw rejected
        },
      })
      const events = await Array.fromAsync(prepared.stream())
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        type: "error",
        error: {
          code: "TRANSPORT",
          message: expect.stringContaining(
            "demo transport failure reaching demo.example.test (TRANSPORT)",
          ),
          modelFailure: { code: "TRANSPORT", message: "Model transport failed." },
        },
      })
      expect(events[0].error.cause).toBeUndefined()
      expect(events[0].error.httpStatus).toBeUndefined()
      expect(events[0].error.capacityLimited).toBeUndefined()
      assertNoSecret(events[0].error, secret)
      assertNoSecret(events[0], secret)
      expect(JSON.stringify(events[0])).not.toContain(secret)
    }
  })

  it("requires an injected fetch and handles terminal preparation and HTTP errors as events", async () => {
    const secret = "sk-canary-http-error-body-91c2"
    expect(() =>
      api.createPreparedHttpPayload({
        body: {},
        request: { messages: [], tools: [], systemPrompt: "" },
        describe: () => {
          throw new Error("not reached")
        },
        output: () => ({ capSupport: "unknown", minimumCap: 1, source: "request" }),
        cap: (body) => body,
        transport: {
          label: "demo",
          fetch: undefined,
          prepare: () => {
            throw new Error("not reached")
          },
          async *read() {},
        },
      }),
    ).toThrow("requires an injected fetch function")

    const request = { messages: [], tools: [], systemPrompt: "" }
    function makeWithTerminalPrepared(terminalPrepare) {
      return api.createPreparedHttpPayload({
        body: { value: "x" },
        request,
        describe: (body) => ({
          input: project(body, request),
          packet: { sizeKind: "http-json-body", inlineBinaryBytes: 0, cacheMetadataBytes: 0, signatureBytes: 0 },
        }),
        output: () => ({ capSupport: "unknown", minimumCap: 1, source: "request" }),
        cap: (body) => body,
        transport: {
          label: "demo",
          fetch: async () => new Response("unused"),
          prepare: terminalPrepare,
          async *read() {
            yield { type: "end" }
          },
        },
      })
    }
    const prepareFailed = makeWithTerminalPrepared(() => {
      throw new Error("prepare boom")
    })
    expect(await Array.fromAsync(prepareFailed.stream())).toEqual([
      { type: "error", error: expect.objectContaining({ message: "prepare boom" }) },
    ])
    const httpFailed = api.createPreparedHttpPayload({
      body: { value: "x" },
      request,
      describe: (body) => ({
        input: project(body, request),
        packet: { sizeKind: "http-json-body", inlineBinaryBytes: 0, cacheMetadataBytes: 0, signatureBytes: 0 },
      }),
      output: () => ({ capSupport: "unknown", minimumCap: 1, source: "request" }),
      cap: (body) => body,
      transport: {
        label: "demo",
        fetch: async () =>
          Response.json(
            { error: { message: `secret body value ${secret}`, code: "invalid_api_key" } },
            { status: 401 },
          ),
        prepare: () => ({ url: "https://demo.example.test/v1/chat", state: undefined, init: {} }),
        async *read() {
          yield { type: "end" }
        },
      },
    })
    const authEvents = await Array.fromAsync(httpFailed.stream())
    expect(authEvents).toHaveLength(1)
    expect(authEvents[0]).toMatchObject({
      type: "error",
      error: {
        code: "AUTH",
        httpStatus: 401,
        message: "demo request failed: 401",
        modelFailure: { code: "AUTH", providerCode: "invalid_api_key" },
      },
    })
    expect(authEvents[0].error.message).toBe("demo request failed: 401")
    expect(authEvents[0].error.cause).toBeUndefined()
    assertNoSecret(authEvents[0].error, secret)
    assertNoSecret(authEvents[0], secret)

    for (const [status, code] of [
      [500, "SERVER"],
      [401, "AUTH"],
    ]) {
      const brokenBody = new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error(`upstream error body leaked ${secret}`))
          },
        }),
        { status },
      )
      const broken = api.createPreparedHttpPayload({
        body: { value: "x" },
        request,
        describe: (body) => ({
          input: project(body, request),
          packet: { sizeKind: "http-json-body", inlineBinaryBytes: 0, cacheMetadataBytes: 0, signatureBytes: 0 },
        }),
        output: () => ({ capSupport: "unknown", minimumCap: 1, source: "request" }),
        cap: (body) => body,
        transport: {
          label: "demo",
          fetch: async () => brokenBody,
          prepare: () => ({ url: "https://demo.example.test/v1/chat", state: undefined, init: {} }),
          async *read() {
            yield { type: "end" }
          },
        },
      })
      const brokenEvents = await Array.fromAsync(broken.stream())
      expect(brokenEvents).toHaveLength(1)
      expect(brokenEvents[0]).toMatchObject({
        type: "error",
        error: {
          code,
          httpStatus: status,
          message: `demo request failed: ${status}`,
        },
      })
      expect(brokenEvents[0].error.cause).toBeUndefined()
      assertNoSecret(brokenEvents[0].error, secret)
      assertNoSecret(brokenEvents[0], secret)
    }
  })

  it("supports SDK-command estimate payloads without inventing HTTP bytes", async () => {
    const executed = []
    const prepared = api.createPreparedPayload({
      kind: "sdk-command-estimate",
      body: { model: "demo-model", output: 4 },
      request: { messages: [], tools: [], systemPrompt: "", maxOutputTokens: 4 },
      validate: (body, packet) => {
        const check = api.validationCollector("openai-compatible")
        check.gap("limit-unverified")
        if (packet.kind !== "sdk-command-estimate" || packet.sdkCommandBytesEstimate <= 0)
          check.issue("shape", "generation")
        if (body.model !== "demo-model") check.issue("binding", "model", "binding")
        return check.finish()
      },
      describe: (body) => ({
        input: project(body, { messages: [], tools: [], systemPrompt: "" }),
        packet: { sizeKind: "sdk-command-estimate", inlineBinaryBytes: 0, cacheMetadataBytes: 0, signatureBytes: 0 },
      }),
      output: (body) => ({
        capSupport: "supported",
        configuredCap: 4,
        effectiveCap: body.output,
        minimumCap: 1,
        source: "request",
      }),
      cap: (body, cap) => ({ ...body, output: cap ?? 4 }),
      async *execute(body, serialized) {
        executed.push({ body, serialized })
        yield { type: "end" }
      },
    })
    expect(prepared.measurement.packet).toMatchObject({
      sizeKind: "sdk-command-estimate",
      sdkCommandBytesEstimate: Buffer.byteLength(api.encodeSdkCommandData({ model: "demo-model", output: 4 })),
    })
    expect(prepared.measurement.packet.bodyBytes).toBeUndefined()
    expect(prepared.measurement.payloadIdentity.kind).toBe("sdk-command-estimate")
    const capped = prepared.withOutputCap(8)
    expect(capped.measurement.output.effectiveCap).toBe(8)
    await Array.fromAsync(capped.stream())
    expect(executed[0].body).toEqual({ model: "demo-model", output: 8 })
    expect(executed[0].serialized).toBe(api.encodeSdkCommandData({ model: "demo-model", output: 8 }))
  })

  it("times out a parked stream through the waiting guard and retains its prepared evidence", async () => {
    const raw = {
      async *stream() {
        await new Promise(() => {})
      },
    }
    const guarded = api.createWaitingGuard(raw, { firstResponseMs: 20, progressMs: 20 })
    const prepared = await guarded.prepare({ messages: [], tools: [], systemPrompt: "" })
    expect(prepared.measurement.input.coverage).toBe("neutral-only")
    expect(prepared.validation.route).toBe("custom")
    expect(prepared.validation.gaps).toEqual(["custom-client"])
    const events = []
    let failure
    try {
      for await (const event of prepared.stream()) events.push(event)
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({ code: "TIMEOUT", phase: "first-response" })
    expect(failure.message).toBe("Model request timed out waiting for first response")
    expect(events.some((event) => event.type === "activity" && event.activity.phase === "connecting")).toBe(true)
    expect(events.some((event) => event.type === "activity" && event.activity.phase === "settled")).toBe(true)
    expect(() => api.createWaitingGuard(raw, { firstResponseMs: -1, progressMs: 1 })).toThrow(
      "non-negative finite milliseconds",
    )
  })

  it.each([
    ["last reserved retry", 5, 2, 2, 1],
    ["one retry remaining", 5, 1, 2, 2],
    ["lower live cap", 1, 1, 4, 1],
    ["over the live cap", 1, 2, 4, 0],
    ["over the original cap", 5, 3, 2, 0],
    ["invalid count", 5, 0, 2, 0],
    ["invalid maximum", 5, 1, "2", 0],
    ["unlimited live policy", null, 1, 2, 2],
    ["outer waiting guard", 5, 1, 2, 2],
  ])("applies a carried retry budget once (%s)", async (name, live, retriesUsed, maxRetries, expected) => {
    const requests = [], retries = []
    const raw = {
      async *stream(request) {
        requests.push(request)
        if (requests.length > 5) yield { type: "end" }
        else yield { type: "error", error: Object.assign(Error("fixture"), { code: "SERVER", httpStatus: 503 }) }
      },
    }
    const policy = api.resolveRetryPolicy({
      ...(live === null ? { mode: "always" } : { mode: "normal", maxRetries: live }),
      backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    })
    const wait = client => api.createWaitingGuard(client, { firstResponseMs: 2000, progressMs: 2000 })
    const client = name === "outer waiting guard"
      ? wait(api.createRetryingClient(raw, policy))
      : api.createRetryingClient(wait(raw), policy)
    const prepared = await client.prepare({ messages: [], tools: [], systemPrompt: "" })
    const control = { retryBudget: { retriesUsed, maxRetries } }
    let failure
    try {
      for await (const event of prepared.withOutputCap(100).stream(control))
        if (event.type === "retry") retries.push(event.retry)
    } catch (error) {
      failure = error
    }
    expect(requests).toHaveLength(expected)
    expect(failure?.code).toBe(expected ? "SERVER" : "MODEL_RETRY_UNCONFIRMED")
    for (const request of requests) expect(request).not.toHaveProperty("retryBudget")
    expect(retries.map(r => [r.phase, r.attempt, r.maxRetries])).toEqual(
      expected === 2 ? [["waiting", 2, 2], ["attempting", 2, 2]] : [],
    )
  })

  it("does not retry a stream that reported arguments before yielding a complete tool call", async () => {
    const activity = []
    let attempts = 0
    const client = api.createRetryingClient({
      async *stream(request) {
        attempts++
        request.onStreamActivity("tool-arguments")
        yield { type: "error", error: Object.assign(new Error("disconnected"), { code: "TRANSPORT" }) }
      },
    }, api.resolveRetryPolicy({
      mode: "normal", maxRetries: 1, backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    }))
    const events = []
    const request = { messages: [], tools: [], systemPrompt: "", onStreamActivity: kind => activity.push(kind) }
    for await (const event of client.stream(request)) events.push(event.type)
    expect(activity).toEqual(["tool-arguments"])
    expect(events).toEqual(["error"])
    expect(attempts).toBe(1)
  })

  it("retries safe failures with retry events and keeps prepared fields intact", async () => {
    let attempts = 0
    const raw = {
      async *stream() {
        attempts++
        if (attempts === 1) {
          yield {
            type: "error",
            error: Object.assign(new Error("rate limited"), { code: "RATE_LIMIT", httpStatus: 429 }),
          }
          return
        }
        yield { type: "text/chunk", text: "retried" }
        yield { type: "end" }
      },
    }
    const policy = api.resolveRetryPolicy({
      mode: "normal",
      maxRetries: 1,
      retryableCodes: ["RATE_LIMIT"],
      backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    })
    const client = api.createRetryingClient(
      api.createWaitingGuard(raw, { firstResponseMs: 2000, progressMs: 2000 }),
      policy,
      { providerId: "demo", modelId: "demo-model" },
    )
    const request = { messages: [], tools: [], systemPrompt: "" }
    const prepared = await client.prepare(request)
    expect(prepared.measurement.input.coverage).toBe("neutral-only")
    expect(prepared.validation.route).toBe("custom")
    expect(prepared.retryPolicy).toEqual({ mode: "normal", maxRetries: 1 })
    const events = []
    for await (const event of prepared.stream()) events.push(event)
    expect(attempts).toBe(2)
    expect(events.filter((event) => event.type === "text/chunk").map((event) => event.text)).toEqual([
      "retried",
    ])
    expect(events.filter((event) => event.type === "retry").map((event) => event.retry.phase)).toEqual([
      "waiting",
      "attempting",
      "recovered",
    ])
    expect(events.at(-1).type).toBe("end")
    const waiting = events.find((event) => event.type === "retry" && event.retry.phase === "waiting")
    expect(waiting.retry).toMatchObject({
      phase: "waiting",
      attempt: 1,
      maxRetries: 1,
      code: "RATE_LIMIT",
      httpStatus: 429,
      providerId: "demo",
      modelId: "demo-model",
    })
    expect(waiting.retry.delayMs).toBeGreaterThanOrEqual(1)
    expect(api.consumeRetryFailure(waiting)).toMatchObject({
      failure: expect.objectContaining({ code: "RATE_LIMIT" }),
    })
    expect(api.consumeRetryFailure(waiting)).toBeUndefined()
    expect(events.some((event) => event.type === "activity")).toBe(true)

    expect(() => api.resolveRetryPolicy({ mode: "normal", maxRetries: -1 })).toThrow(
      "non-negative safe integer",
    )
    expect(() =>
      api.resolveRetryPolicy({ mode: "normal", retryableCodes: ["SERVER", "SERVER"] }),
    ).toThrow("must not contain duplicates")
    expect(api.backoffDelay({ initialDelayMs: 100, maxDelayMs: 1000, jitterRatio: 0 }, 2)).toBe(200)
    expect(api.backoffDelay({ initialDelayMs: 100, maxDelayMs: 150, jitterRatio: 0 }, 4)).toBe(150)
  })

  it("composes prepared callbacks once across waiting and retry wrappers", async () => {
    const counts = { validate: 0, issue: 0, confirm: 0, activity: 0 }
    const raw = {
      async *stream(request) {
        request.onStreamActivity?.("response-start")
        yield { type: "text/chunk", text: "ok" }
        yield { type: "end" }
      },
    }
    const guarded = api.createWaitingGuard(raw, { firstResponseMs: 2000, progressMs: 2000 })
    const client = api.createRetryingClient(
      guarded,
      api.resolveRetryPolicy({ mode: "normal", maxRetries: 0 }),
    )
    const controller = new AbortController()
    const request = {
      messages: [],
      tools: [],
      systemPrompt: "",
      signal: controller.signal,
      validateBeforeTransport: () => counts.validate++,
      onTransportIssue: () => counts.issue++,
      confirmExecution: () => counts.confirm++,
      onStreamActivity: () => counts.activity++,
    }
    const prepared = await client.prepare(request)
    const events = await Array.fromAsync(prepared.stream())
    expect(events.some((event) => event.type === "text/chunk" && event.text === "ok")).toBe(true)
    expect(counts).toEqual({ validate: 1, issue: 1, confirm: 0, activity: 1 })
  })
})

describe("route and prompt-cache helpers", () => {
  it("resolves prompt-cache intent and official routes honestly", () => {
    expect(api.resolvePromptCacheMode({ mode: "automatic" }, undefined)).toBe("automatic")
    expect(api.resolvePromptCacheMode({ mode: "automatic" }, { mode: "off" })).toBe("off")
    expect(api.resolvePromptCacheMode({ mode: "off" }, undefined)).toBe("off")
    expect(api.resolvePromptCacheMode(undefined, { mode: "default" })).toBeUndefined()
    expect(() => api.validatePromptCacheConfig({ mode: "automatic", retention: "1h" })).not.toThrow()
    expect(() => api.validatePromptCacheConfig({ mode: "automatic", extra: true })).toThrow("unknown field")
    expect(() => api.validatePromptCacheConfig({ mode: "auto" })).toThrow('must be "off" or "automatic"')
    expect(api.officialXaiRoute("https://api.x.ai/v1")).toEqual({ origin: "xai-api", url: "https://api.x.ai" })
    expect(api.officialXaiRoute("https://us.api.x.ai/")).toEqual({ origin: "xai-us-api", url: "https://us.api.x.ai" })
    expect(api.officialXaiRoute("https://api.x.ai.evil.test/v1")).toBeUndefined()
    expect(api.isOfficialDeepSeekApi("https://api.deepseek.com/v1")).toBe(true)
    expect(api.isOfficialDeepSeekApi("https://api.deepseek.com.evil.test")).toBe(false)
    expect(api.isOfficialOpenAIResponses("https://api.openai.com/v1")).toBe(true)
    expect(api.responsesEndpoint(undefined, false)).toBe("https://api.openai.com/v1/responses")
    expect(api.responsesEndpoint("https://gateway.example.test", false)).toBe(
      "https://gateway.example.test/v1/responses",
    )
    expect(api.responsesEndpoint("https://gateway.example.test/custom/v1", false)).toBe(
      "https://gateway.example.test/custom/v1/responses",
    )
    expect(api.responsesEndpoint("https://api.deepseek.com", false)).toBe(
      "https://api.deepseek.com/v1/responses",
    )
    expect(api.responsesEndpoint("https://api.x.ai", false)).toBe("https://api.x.ai/v1/responses")
    expect(api.responsesEndpoint("https://api.openai.com", true)).toContain("chatgpt.com/backend-api/codex")
    expect(api.responsesEndpointFingerprint("https://user:secret@api.example.test/v1/responses", false)).toBeNull()
    expect(api.responsesEndpointFingerprint("https://api.example.test/v1/responses?q=1", false)).toBeNull()
    expect(api.responsesEndpointFingerprint("file:///tmp/responses", false)).toBeNull()
    expect(api.responsesEndpointFingerprint("https://api.example.test/v1/responses", false)).toMatch(/^[a-f0-9]{64}$/)
    expect(api.resolveXaiEffort("https://api.x.ai", "grok-4.6", "max", undefined)).toBe("xhigh")
    expect(api.resolveXaiEffort("https://api.x.ai", "grok-4.3", "off", undefined)).toBe("off")
    expect(() => api.resolveXaiEffort("https://api.x.ai", "grok-4.3", "high", undefined)).toThrow(
      expect.objectContaining({ code: "INVALID_ARGUMENT" }),
    )
    expect(api.resolveXaiEffort("https://gateway.example.test", "grok-4.6", "max", undefined)).toBe("max")
    expect(api.textProtocolToolResult({ role: "tool", toolCallId: "c", content: "bad", isError: true })).toBe(
      "Tool returned an error.\nbad",
    )
    expect(api.toolResultImageLabel('c"1')).toBe('Images from tool call "c\\"1":')
  })
})
