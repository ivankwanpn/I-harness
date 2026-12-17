import { describe, expect, it, vi } from "vitest"
import * as api from "@ih-neo/model-bedrock"
import {
  createGenerationControl,
  createRetryingClient,
  createWaitingGuard,
  resolveRetryPolicy,
} from "@ih-neo/model-wire"
import {
  assertNoSecret,
  baseConfig,
  baseRequest,
  captureFull,
  defaultEvents,
  makeClient,
  pngBase64,
  readTool,
  recordingRuntime,
  writeTool,
} from "./support.mjs"

describe("transport injection and prepared execution", () => {
  it("never touches global fetch and sends ConverseStreamCommand through the injected runtime", async () => {
    const originalFetch = globalThis.fetch
    let fetchCalls = 0
    globalThis.fetch = async () => {
      fetchCalls++
      throw new Error("global fetch must not be called")
    }
    try {
      const controller = new AbortController()
      const { runtime, calls } = recordingRuntime()
      const destroy = vi.spyOn(runtime, "destroy")
      const client = api.createBedrockClient(
        { ...baseConfig({ options: { temperature: 0.2 }, inputModalities: ["text"] }) },
        runtime,
      )
      const prepared = await client.prepare(
        baseRequest({ maxOutputTokens: 123, signal: controller.signal }),
      )
      expect(calls).toEqual([])
      const events = await Array.fromAsync(prepared.stream())
      expect(events.map((event) => event.type)).toEqual(["text/chunk", "usage", "end"])
      expect(fetchCalls).toBe(0)
      expect(calls).toHaveLength(1)
      expect(calls[0].command).toBe("ConverseStreamCommand")
      expect(calls[0].input.modelId).toBe("anthropic.claude-sonnet-4-6")
      expect(calls[0].input.inferenceConfig).toEqual({ maxTokens: 123 })
      expect(calls[0].sendOptions).toEqual({ abortSignal: controller.signal })
      expect(destroy).not.toHaveBeenCalled()
      expect(prepared.measurement.packet.sizeKind).toBe("sdk-command-estimate")
      expect(prepared.measurement.payloadIdentity.kind).toBe("sdk-command-estimate")
      expect(prepared.measurement.packet.sdkCommandBytesEstimate).toBeGreaterThan(0)
      expect(prepared.measurement.packet.bodyBytes).toBeUndefined()
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it("snapshots request and config, exposes execution identity and orders execution callbacks", async () => {
    const order = []
    const identity = {
      version: 1,
      runtimeId: "runtime-a",
      bindingLifetimeId: "binding-a",
      authEpoch: "epoch-a",
      scope: "binding-credential",
      coldCompatible: false,
    }
    const { runtime, calls } = recordingRuntime({
      events: [
        {
          contentBlockStart: {
            contentBlockIndex: 0,
            start: { toolUse: { toolUseId: "call_1", name: "read" } },
          },
        },
        { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '{"path":"a"}' } } } },
        { contentBlockStop: { contentBlockIndex: 0 } },
        { messageStop: { stopReason: "tool_use" } },
      ],
    })
    const config = {
      ...baseConfig({ executionIdentity: identity, options: { temperature: 0.25 } }),
      inputModalities: ["text"],
    }
    const client = api.createBedrockClient(config, runtime)
    expect(client.executionIdentity).toEqual(identity)
    expect(Object.getOwnPropertyDescriptor(client, "executionIdentity")).toMatchObject({
      enumerable: true,
      configurable: false,
      writable: false,
    })
    expect(Object.getOwnPropertyDescriptor(client, "validateBeforeSnapshot")).toMatchObject({
      enumerable: false,
      configurable: false,
      writable: false,
    })
    const request = baseRequest({
      messages: [{ role: "user", content: "snapshot me" }],
      tools: [readTool],
    })
    const prepared = await client.prepare(request)
    request.messages[0].content = "mutated after prepare"
    request.tools.push(writeTool)
    request.systemPrompt = "mutated"
    config.options.temperature = 99

    const events = []
    for await (const event of prepared.stream({
      confirmExecution(confirmation) {
        order.push("confirm")
        expect(confirmation).toMatchObject({
          version: 1,
          payloadKind: "sdk-command-estimate",
          payloadId: prepared.measurement.payloadIdentity.id,
          semanticId: prepared.measurement.input.semanticIdentity.semanticId,
          identity,
        })
        expect(confirmation.sendId).toMatch(/^[0-9a-f-]{36}$/)
      },
      validateBeforeTransport() {
        order.push("validate")
      },
      onTransportIssue() {
        order.push("issue")
      },
      onStreamActivity(kind) {
        order.push(`activity:${kind}`)
      },
    })) {
      events.push(event)
      if (event.type === "tool_call") order.push("tool_call-event")
    }
    expect(calls[0].input.messages).toEqual([
      { role: "user", content: [{ text: "snapshot me" }] },
    ])
    expect(calls[0].input.toolConfig.tools.map((tool) => tool.toolSpec.name)).toEqual(["read"])
    expect(calls[0].input.system).toEqual([{ text: "You are concise." }])
    expect(calls[0].input.additionalModelRequestFields).toEqual({ temperature: 0.25 })
    expect(order).toEqual([
      "confirm",
      "validate",
      "issue",
      "activity:response-start",
      "activity:tool-arguments",
      "tool_call-event",
    ])
    expect(events.at(-1)).toEqual({ type: "end" })
  })

  it("stops before transport when validateBeforeTransport throws", async () => {
    const { client, calls } = makeClient()
    const prepared = await client.prepare(baseRequest())
    const stale = Object.assign(new Error("stale authority"), { code: "STALE" })
    const failure = await Array.fromAsync(
      prepared.stream({
        validateBeforeTransport() {
          throw stale
        },
      }),
    ).then(
      () => undefined,
      (error) => error,
    )
    expect(failure).toBe(stale)
    expect(calls).toEqual([])
  })

  it("merges control signals while passing the request signal to the injected runtime", async () => {
    const requestController = new AbortController()
    const controlController = new AbortController()
    const { client, calls } = makeClient()
    const prepared = await client.prepare(baseRequest({ signal: requestController.signal }))
    const pending = Array.fromAsync(prepared.stream({ signal: controlController.signal }))
    await Promise.resolve()
    expect(calls).toHaveLength(1)
    const sendSignal = calls[0].sendOptions.abortSignal
    expect(sendSignal).toBeInstanceOf(AbortSignal)
    expect(sendSignal.aborted).toBe(false)
    controlController.abort()
    expect(sendSignal.aborted).toBe(true)
    requestController.abort()
    expect(sendSignal.aborted).toBe(true)
    await pending.catch(() => {})
  })

  it("rejects generation capabilities on the injected runtime path before send", async () => {
    const { client, calls } = makeClient()
    const prepared = await client.prepare(baseRequest())
    const lookalike = {
      signal: new AbortController().signal,
      reserve: vi.fn(),
    }
    await expect(Array.fromAsync(prepared.stream({ generation: lookalike }))).rejects.toMatchObject({
      code: "GENERATION_UNSUPPORTED",
    })
    const generation = createGenerationControl({
      signal: new AbortController().signal,
      async reserve() {
        return { issue() {}, async settle() {} }
      },
    })
    await expect(Array.fromAsync(prepared.stream({ generation }))).rejects.toMatchObject({
      code: "GENERATION_UNSUPPORTED",
    })
    expect(calls).toEqual([])
  })
})

describe("Bedrock stream folding, terminal flags and resource lifecycle", () => {
  it("folds fragmented reasoning, text and parallel tools with activity and witness continuation", async () => {
    const events = [
      { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: "think " } } } },
      { contentBlockDelta: { contentBlockIndex: 0, delta: { reasoningContent: { text: "more", signature: "sig-1" } } } },
      { contentBlockStop: { contentBlockIndex: 0 } },
      { contentBlockDelta: { contentBlockIndex: 1, delta: { text: "answer" } } },
      { contentBlockStop: { contentBlockIndex: 1 } },
      { contentBlockStart: { contentBlockIndex: 2, start: { toolUse: { toolUseId: "call_a", name: "read" } } } },
      { contentBlockDelta: { contentBlockIndex: 2, delta: { toolUse: { input: '{"path":' } } } },
      { contentBlockDelta: { contentBlockIndex: 2, delta: { toolUse: { input: '"a"}' } } } },
      { contentBlockStop: { contentBlockIndex: 2 } },
      { contentBlockStart: { contentBlockIndex: 3, start: { toolUse: { toolUseId: "call_b", name: "write" } } } },
      { contentBlockDelta: { contentBlockIndex: 3, delta: { toolUse: { input: "{}" } } } },
      { contentBlockStop: { contentBlockIndex: 3 } },
      { messageStop: { stopReason: "tool_use" } },
      { metadata: { usage: { inputTokens: 12, outputTokens: 8, totalTokens: 20 } } },
    ]
    const activity = []
    const { runtime } = recordingRuntime({ events })
    const client = api.createBedrockClient(baseConfig(), runtime)
    const out = await Array.fromAsync(
      client.stream(baseRequest({ onStreamActivity: (kind) => activity.push(kind) })),
    )
    expect(out.map((event) => event.type)).toEqual([
      "reasoning",
      "reasoning",
      "text/chunk",
      "tool_call",
      "tool_call",
      "usage",
      "end",
    ])
    expect(out[0]).toEqual({ type: "reasoning", blockId: "0", text: "think " })
    expect(out[2]).toEqual({ type: "text/chunk", text: "answer" })
    expect(out[3].call).toEqual({ id: "call_a", name: "read", args: { path: "a" } })
    expect(out[4].call).toEqual({ id: "call_b", name: "write", args: {} })
    expect(out[5].usage).toEqual({
      inputTokens: 12,
      outputTokens: 8,
      inputTokenSemantics: "excludes-cache",
    })
    const continuation = out[6].providerContinuation
    expect(continuation).toMatchObject({
      kind: "bedrock",
      model: "anthropic.claude-sonnet-4-6",
      providerId: "route",
      reasoningBlocks: [{ reasoningText: { text: "think more", signature: "sig-1" } }],
      contentOrder: [
        { kind: "reasoning", index: 0 },
        { kind: "text", text: "answer" },
        { kind: "tool", index: 0 },
        { kind: "tool", index: 1 },
      ],
      producerWitness: { version: 1, callCount: 2 },
    })
    expect(activity).toEqual(["response-start", "tool-arguments", "tool-arguments", "tool-arguments"])
  })

  it("reports reused tool indices, malformed arguments, unfinished blocks and malformed stops as fixed protocol errors", async () => {
    const cases = [
      {
        events: [
          { contentBlockStart: { contentBlockIndex: 0, start: { toolUse: { toolUseId: "a", name: "read" } } } },
          { contentBlockStart: { contentBlockIndex: 0, start: { toolUse: { toolUseId: "b", name: "read" } } } },
          { contentBlockStop: { contentBlockIndex: 0 } },
          { messageStop: { stopReason: "tool_use" } },
        ],
        message: /Bedrock response reused a tool block index|unfinished tool use block|Bedrock malformed tool use arguments/,
      },
      {
        events: [
          { contentBlockStart: { contentBlockIndex: 0, start: { toolUse: { toolUseId: "a", name: "read" } } } },
          { contentBlockDelta: { contentBlockIndex: 0, delta: { toolUse: { input: '{"bad"' } } } },
          { contentBlockStop: { contentBlockIndex: 0 } },
          { messageStop: { stopReason: "tool_use" } },
        ],
        message: "Bedrock malformed tool use arguments",
      },
      {
        events: [
          { contentBlockStart: { contentBlockIndex: 0, start: { toolUse: { toolUseId: "a", name: "read" } } } },
          { messageStop: { stopReason: "tool_use" } },
        ],
        message: "Bedrock response closed with an unfinished tool use block",
      },
      {
        events: [{ messageStop: { stopReason: "malformed_model_output" } }],
        message: "Bedrock stopped with malformed_model_output",
      },
      {
        events: [{ messageStop: { stopReason: "malformed_tool_use" } }],
        message: "Bedrock stopped with malformed_tool_use",
      },
    ]
    for (const item of cases) {
      const { runtime } = recordingRuntime({ events: item.events })
      const out = await Array.fromAsync(api.createBedrockClient(baseConfig(), runtime).stream(baseRequest()))
      expect(out.at(-1)).toMatchObject({ type: "error" })
      expect(out.at(-1).error.message).toMatch(item.message)
      expect(out.some((event) => event.type === "end")).toBe(false)
      expect(out.some((event) => event.type === "text/chunk")).toBe(false)
    }
  })

  it("sets truncation and refusal flags independently and handles no-messageStop endings", async () => {
    for (const [stopReason, flag] of [
      ["max_tokens", "truncated"],
      ["model_context_window_exceeded", "truncated"],
      ["guardrail_intervened", "refused"],
      ["content_filtered", "refused"],
    ]) {
      const { runtime } = recordingRuntime({
        events: [
          { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "x" } } },
          { contentBlockStop: { contentBlockIndex: 0 } },
          { messageStop: { stopReason } },
          { metadata: { usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } } },
        ],
      })
      const out = await Array.fromAsync(api.createBedrockClient(baseConfig(), runtime).stream(baseRequest()))
      expect(out.at(-1)).toEqual({ type: "end", [flag]: true })
      expect(out.some((event) => event.type === "usage")).toBe(true)
    }
    const missing = recordingRuntime({
      events: [
        { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "half" } } },
        { contentBlockStop: { contentBlockIndex: 0 } },
        { metadata: { usage: { inputTokens: 1 } } },
      ],
    })
    const missingOut = await Array.fromAsync(
      api.createBedrockClient(baseConfig(), missing.runtime).stream(baseRequest()),
    )
    expect(missingOut.at(-1)).toMatchObject({
      type: "error",
      error: { code: "TRANSPORT", message: "Bedrock stream ended without messageStop" },
    })
    expect(missingOut.some((event) => event.type === "end")).toBe(false)
  })

  it("normalizes provider stream exceptions without leaking payload canaries", async () => {
    const canary = "sk-bedrock-canary-stream-exception-7f0e"
    for (const [member, code] of [
      [{ throttlingException: { message: `provider says ${canary}` } }, "RATE_LIMIT"],
      [{ internalServerException: { message: `provider says ${canary}` } }, "SERVER"],
      [{ serviceUnavailableException: { message: `provider says ${canary}` } }, "SERVER"],
      [{ modelStreamErrorException: { message: `provider says ${canary}` } }, "SERVER"],
      [{ validationException: { message: `provider says ${canary}` } }, "INVALID_ARGUMENT"],
    ]) {
      const { runtime } = recordingRuntime({ events: [member, { messageStop: { stopReason: "end_turn" } }] })
      const out = await Array.fromAsync(api.createBedrockClient(baseConfig(), runtime).stream(baseRequest()))
      expect(out).toHaveLength(1)
      expect(out[0]).toMatchObject({
        type: "error",
        error: { code },
      })
      expect(out[0].error.cause).toBeUndefined()
      expect(out[0].error.modelFailure).toMatchObject({ code })
      assertNoSecret(out[0], canary)
      assertNoSecret(out[0].error, canary)
    }
  })

  it("closes the decoded stream iterator on early exit and never destroys an injected runtime", async () => {
    let closed = false
    const events = recordingRuntime({
      onDestroy: () => {
        throw new Error("injected runtime must not be destroyed by the adapter")
      },
      stream: async function* () {
        try {
          yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "one" } } }
          yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "two" } } }
          yield { messageStop: { stopReason: "end_turn" } }
        } finally {
          closed = true
        }
      },
    })
    const client = api.createBedrockClient(baseConfig(), events.runtime)
    const seen = []
    for await (const event of client.stream(baseRequest())) {
      seen.push(event)
      if (event.type === "text/chunk") break
    }
    await Promise.resolve()
    expect(seen).toEqual([{ type: "text/chunk", text: "one" }])
    expect(closed).toBe(true)
    expect(events.calls.some((call) => call.destroyed)).toBe(false)
  })

  it("aborts a pending stream safely without retaining caller reasons or raw stream errors", async () => {
    const canary = "sk-bedrock-canary-abort-reason-a9e3"
    let closed = false
    const events = recordingRuntime({
      stream: (call) =>
        (async function* () {
          try {
            await new Promise((_resolve, reject) => {
              const signal = call.sendOptions.abortSignal
              if (signal.aborted) reject(signal.reason)
              else
                signal.addEventListener(
                  "abort",
                  () => reject(signal.reason ?? new Error("aborted")),
                  { once: true },
                )
            })
            yield { messageStop: { stopReason: "end_turn" } }
          } finally {
            closed = true
          }
        })(),
    })
    const controller = new AbortController()
    const client = api.createBedrockClient(baseConfig(), events.runtime)
    const pending = Array.fromAsync(client.stream(baseRequest({ signal: controller.signal })))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(events.calls).toHaveLength(1)
    controller.abort(Object.assign(new Error(`caller abort ${canary}`), { cause: new Error(canary) }))
    const failure = await pending.then(
      () => undefined,
      (error) => error,
    )
    expect(failure).toMatchObject({
      name: "AbortError",
      code: "ABORTED",
      message: "bedrock request aborted by the caller",
    })
    expect(failure.cause).toBeUndefined()
    assertNoSecret(failure, canary)
    await Promise.resolve()
    expect(closed).toBe(true)
  })

  it("normalizes broken decoded stream iterations as safe transport errors", async () => {
    const canary = "sk-bedrock-canary-stream-read-6c2d"
    const events = recordingRuntime({
      stream: async function* () {
        yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "before" } } }
        throw Object.assign(new Error(`stream read failed ${canary}`), {
          code: "ECONNRESET",
          cause: new Error(`raw cause ${canary}`),
        })
      },
    })
    const out = await Array.fromAsync(api.createBedrockClient(baseConfig(), events.runtime).stream(baseRequest()))
    expect(out.map((event) => event.type)).toEqual(["text/chunk", "error"])
    expect(out[1].error).toMatchObject({
      code: "TRANSPORT",
      message: "bedrock request failed (TRANSPORT)",
    })
    expect(out[1].error.cause).toBeUndefined()
    assertNoSecret(out[1], canary)
    assertNoSecret(out[1].error, canary)
  })
})

describe("safe error boundaries and runtime send failures", () => {
  it("classifies runtime send failures with fixed messages, no causes and recursive canary redaction", async () => {
    const canary = "sk-bedrock-canary-sdk-error-44f1"
    const cases = [
      {
        error: Object.assign(new Error(`denied ${canary}`), {
          name: "UnrecognizedClientException",
          code: "UnrecognizedClientException",
          $metadata: { httpStatusCode: 403, requestId: "aws-request-123" },
          $response: { headers: { authorization: canary }, body: canary },
          cause: Object.assign(new Error(`cause ${canary}`), { cause: new Error(`deep ${canary}`) }),
        }),
        code: "AUTH",
      },
      {
        error: Object.assign(new Error(canary), { name: "ThrottlingException", code: "ThrottlingException", $metadata: { httpStatusCode: 429 } }),
        code: "RATE_LIMIT",
      },
      {
        error: Object.assign(new Error(canary), { name: "ServiceUnavailableException", code: "ServiceUnavailableException", $metadata: { httpStatusCode: 503 } }),
        code: "SERVER",
      },
      {
        error: Object.assign(new Error(canary), { code: "ValidationException", $metadata: { httpStatusCode: 400 } }),
        code: "INVALID_ARGUMENT",
      },
      {
        error: Object.assign(new Error(canary), { name: "ServiceQuotaExceededException", code: "ServiceQuotaExceededException" }),
        code: "QUOTA",
      },
      {
        error: Object.assign(new Error(canary), { code: "ECONNREFUSED" }),
        code: "TRANSPORT",
      },
      {
        error: Object.assign(new Error(canary), { code: "ETIMEDOUT" }),
        code: "TIMEOUT",
      },
      {
        error: Object.assign(new Error(canary), { code: "CERT_HAS_EXPIRED" }),
        code: "TLS",
      },
      {
        error: Object.assign(new Error(canary), { name: "AbortError" }),
        code: "ABORTED",
      },
    ]
    for (const item of cases) {
      const { runtime, calls } = recordingRuntime({ error: item.error })
      const out = await Array.fromAsync(
        api.createBedrockClient(baseConfig(), runtime).stream(baseRequest()),
      )
      expect(out).toHaveLength(1)
      expect(out[0]).toMatchObject({
        type: "error",
        error: { code: item.code },
      })
      expect(out[0].error.cause).toBeUndefined()
      expect(out[0].error.message).toBe(
        item.code === "ABORTED"
          ? "bedrock request aborted by the caller"
          : `bedrock request failed (${item.code})`,
      )
      assertNoSecret(out[0], canary)
      assertNoSecret(out[0].error, canary)
      expect(calls).toHaveLength(1)
      expect(calls[0].command).toBe("ConverseStreamCommand")
    }
  })

  it("normalizes runtime send aborts raised by the caller signal without keeping the raw SDK error", async () => {
    const canary = "sk-bedrock-canary-send-abort-1d7b"
    const controller = new AbortController()
    let rejectSend
    const pending = new Promise((_, reject) => {
      rejectSend = reject
    })
    const { runtime, calls } = recordingRuntime({
      onSend: async () => {
        await pending
      },
    })
    const client = api.createBedrockClient(baseConfig(), runtime)
    const result = Array.fromAsync(client.stream(baseRequest({ signal: controller.signal })))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(calls).toHaveLength(1)
    const raw = Object.assign(new Error(`aborted ${canary}`), {
      name: "AbortError",
      code: "ABORTED",
      cause: new Error(canary),
    })
    controller.abort(new Error(canary))
    rejectSend(raw)
    const failure = await result.then(
      () => undefined,
      (error) => error,
    )
    expect(failure).toMatchObject({
      name: "AbortError",
      code: "ABORTED",
      message: "bedrock request aborted by the caller",
    })
    expect(failure.cause).toBeUndefined()
    assertNoSecret(failure, canary)
  })

  it("rejects pre-aborted prepares with a fixed safe abort error and no send", async () => {
    const canary = "sk-bedrock-canary-preabort-0c8e"
    const controller = new AbortController()
    controller.abort(Object.assign(new Error(`pre-abort ${canary}`), { cause: new Error(canary) }))
    const { client, calls } = makeClient()
    const failure = await client.prepare(baseRequest({ signal: controller.signal })).then(
      () => undefined,
      (error) => error,
    )
    expect(failure).toMatchObject({
      name: "AbortError",
      code: "ABORTED",
      message: "Model request aborted",
    })
    expect(failure.cause).toBeUndefined()
    assertNoSecret(failure, canary)
    const streamFailure = await Array.fromAsync(
      client.stream(baseRequest({ signal: controller.signal })),
    ).then(
      () => undefined,
      (error) => error,
    )
    expect(streamFailure).toMatchObject({ name: "AbortError", code: "ABORTED" })
    assertNoSecret(streamFailure, canary)
    expect(calls).toEqual([])
  })
})

describe("stream acquisition error boundary", () => {
  it("normalizes stream getter and iterator factory throws through raw, guarded and retrying clients without leaking raw errors", async () => {
    const canary = "sk-bedrock-canary-stream-acquire-6b2f"
    const makeRawError = () =>
      Object.assign(new Error(`stream acquisition failed ${canary}`), {
        cause: new Error(`raw acquisition cause ${canary}`),
        headers: { authorization: `Bearer ${canary}` },
        $response: { body: canary },
      })
    const outputs = [
      [
        "stream-getter",
        (error) => {
          const output = {}
          Object.defineProperty(output, "stream", {
            enumerable: true,
            configurable: true,
            get() {
              throw error
            },
          })
          return output
        },
      ],
      [
        "iterator-factory",
        (error) => ({
          stream: {
            [Symbol.asyncIterator]() {
              throw error
            },
          },
        }),
      ],
    ]
    for (const [outputName, makeOutput] of outputs) {
      for (const [wrapperName, wrap] of [
        ["raw", (client) => client],
        [
          "guarded",
          (client) =>
            createWaitingGuard(client, { firstResponseMs: 5000, progressMs: 5000 }),
        ],
        [
          "retrying",
          (client) =>
            createRetryingClient(
              createWaitingGuard(client, { firstResponseMs: 5000, progressMs: 5000 }),
              resolveRetryPolicy({ mode: "normal", maxRetries: 1 }),
            ),
        ],
      ]) {
        const { runtime, calls } = recordingRuntime({
          onSend: async () => makeOutput(makeRawError()),
        })
        const client = wrap(api.createBedrockClient(baseConfig(), runtime))
        const events = await Array.fromAsync(client.stream(baseRequest()))
        const errors = events.filter((event) => event.type === "error")
        expect(errors.length, `${outputName}/${wrapperName}`).toBeGreaterThanOrEqual(1)
        for (const event of errors) {
          expect(event, `${outputName}/${wrapperName}`).toMatchObject({
            type: "error",
            error: { message: "bedrock request failed" },
          })
          expect(event.error.cause, `${outputName}/${wrapperName}`).toBeUndefined()
        }
        expect(events.some((event) => event.type === "end")).toBe(false)
        assertNoSecret(events, canary)
        for (const event of errors) assertNoSecret(event.error, canary)
        expect(calls.length).toBeGreaterThanOrEqual(1)
        expect(calls.every((call) => call.command === "ConverseStreamCommand")).toBe(true)
      }
    }
  })
})

describe("normalized runtime requests and waiting/retry wrappers", () => {
  it("accepts loose runtime requests and runs through guarded and retried wrappers", async () => {
    let attempts = 0
    const { runtime, calls } = recordingRuntime({
      onSend() {
        attempts++
        if (attempts === 1) {
          throw Object.assign(new Error("throttled"), {
            name: "ThrottlingException",
            code: "ThrottlingException",
            $metadata: { httpStatusCode: 429 },
          })
        }
        return {
          stream: (async function* () {
            for (const event of defaultEvents()) yield event
          })(),
          $metadata: { httpStatusCode: 200 },
        }
      },
    })
    const raw = api.createBedrockClient(baseConfig(), runtime)
    const guarded = createWaitingGuard(raw, { firstResponseMs: 1000, progressMs: 1000 })
    const retrying = createRetryingClient(
      guarded,
      resolveRetryPolicy({ mode: "normal", maxRetries: 1 }),
    )
    const runtimeLoose = { model: "anthropic.claude-sonnet-4-6", messages: [] }
    const events = await Array.fromAsync(retrying.stream(runtimeLoose))
    expect(calls.length).toBe(2)
    expect(events.some((event) => event.type === "retry")).toBe(true)
    expect(events.some((event) => event.activity?.phase === "settled")).toBe(true)
    expect(events.at(-1)).toEqual({ type: "end" })
    expect(calls[0].input.messages).toEqual([])
    const prepared = await retrying.prepare(runtimeLoose)
    expect(prepared.measurement.packet.sizeKind).toBe("sdk-command-estimate")
  })

  it("times out a parked stream through the waiting guard and retains prepared evidence", async () => {
    const { runtime } = recordingRuntime({
      stream: async function* () {
        await new Promise(() => {})
      },
    })
    const raw = api.createBedrockClient(baseConfig(), runtime)
    const guarded = createWaitingGuard(raw, { firstResponseMs: 25, progressMs: 25 })
    const prepared = await guarded.prepare(baseRequest())
    expect(prepared.measurement.input.protocol).toBe("bedrock")
    expect(prepared.measurement.packet.sizeKind).toBe("sdk-command-estimate")
    const events = []
    let failure
    try {
      for await (const event of prepared.stream()) events.push(event)
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({ code: "TIMEOUT", phase: "progress" })
    expect(events.some((event) => event.type === "activity" && event.activity.phase === "connecting")).toBe(true)
    expect(events.some((event) => event.type === "activity" && event.activity.phase === "settled")).toBe(true)
  })
})
