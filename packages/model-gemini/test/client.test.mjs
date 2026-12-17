import { describe, expect, it, vi } from "vitest"
import * as api from "@ih-neo/model-gemini"
import {
  createRetryingClient,
  createWaitingGuard,
  encodedProjectionDigest,
  resolveRetryPolicy,
} from "@ih-neo/model-wire"
import {
  assertNoSecret,
  baseConfig,
  baseRequest,
  makeClient,
  recordingFetch,
  sse,
} from "./support.mjs"

const textFrames = (text = "ok") => [
  { candidates: [{ index: 0, content: { parts: [{ text }] } }] },
  {
    candidates: [{ index: 0, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
  },
]

describe("transport injection and prepared execution", () => {
  it("fails closed without injected fetch and never calls process-global fetch", async () => {
    const originalFetch = globalThis.fetch
    const globalSpy = vi.fn(() => {
      throw new Error("process-global fetch must not be reached")
    })
    globalThis.fetch = globalSpy
    try {
      expect(() => api.createGeminiClient({ apiKey: "k", model: "m" })).toThrow(TypeError)
      expect(() =>
        api.createGeminiClient({ apiKey: "k", model: "m", fetch: undefined }),
      ).toThrow(/injected fetch/)
      expect(() =>
        api.createGeminiClient({ apiKey: "k", model: "m", fetch: null }),
      ).toThrow(TypeError)
      expect(() =>
        api.createGeminiClient({ apiKey: "k", model: "m", fetch: "fetch" }),
      ).toThrow(TypeError)
      let argumentsSeen
      const injected = vi.fn(async function (...args) {
        argumentsSeen = args.length
        return new Response(sse(textFrames()), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        })
      })
      const client = api.createGeminiClient({
        apiKey: "sk-gemini-synthetic-injected",
        model: "gemini-2.5-flash",
        fetch: injected,
      })
      const events = await Array.fromAsync(client.stream(baseRequest()))
      expect(injected).toHaveBeenCalledTimes(1)
      expect(argumentsSeen).toBe(2)
      expect(globalSpy).not.toHaveBeenCalled()
      expect(events).toEqual([
        { type: "text/chunk", text: "ok" },
        {
          type: "usage",
          usage: { inputTokens: 2, inputTokenSemantics: "includes-cache", outputTokens: 1 },
        },
        { type: "end" },
      ])
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it("snapshots request and config, orders execution callbacks and carries confirmation identity", async () => {
    const apiKey = "sk-gemini-canary-api-key-71d0"
    const identity = {
      version: 1,
      runtimeId: "runtime-a",
      bindingLifetimeId: "binding-a",
      authEpoch: "epoch-a",
      scope: "binding-credential",
      coldCompatible: false,
    }
    const order = []
    const confirmations = []
    let capturedInit
    const fetch = async (_url, init) => {
      capturedInit = init
      return new Response(sse(textFrames("hello")), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      })
    }
    const config = {
      apiKey,
      model: "gemini-3.8-flash",
      providerId: "route",
      headers: { "X-Trace": "one", "x-goog-api-key": "must-not-win" },
      options: { temperature: 0.3 },
      executionIdentity: identity,
      fetch,
    }
    const client = api.createGeminiClient(config)
    expect(client.executionIdentity).toEqual(identity)
    const messages = [{ role: "user", content: "original" }]
    const request = {
      messages,
      tools: [{
        name: "read",
        description: "Read file",
        inputSchema: { type: "object", properties: { path: { type: "string" } } },
      }],
      systemPrompt: "system",
      reasoningEffort: "low",
      maxOutputTokens: 10,
      validateBeforeTransport() {
        order.push("validate")
      },
      confirmExecution(confirmation) {
        order.push("confirm")
        confirmations.push(confirmation)
      },
      onTransportIssue() {
        order.push("issue")
      },
      onStreamActivity(kind) {
        order.push(`activity:${kind}`)
      },
    }
    const prepared = await client.prepare(request)
    messages[0].content = "mutated after prepare"
    config.headers["X-Late"] = "not-sent"
    config.options.temperature = 0.9
    expect(capturedInit).toBeUndefined()
    expect(order).toEqual([])
    expect(prepared.validation).toEqual({
      version: 1,
      route: "gemini",
      contract: "gemini-v1",
      status: "partial",
      coverage: "final-protocol",
      native: "absent",
      issues: [],
      gaps: ["limit-unverified", "extension-unchecked"],
      omittedIssueCount: 0,
    })
    const events = await Array.fromAsync(prepared.stream())
    expect(events).toEqual([
      { type: "text/chunk", text: "hello" },
      {
        type: "usage",
        usage: { inputTokens: 2, inputTokenSemantics: "includes-cache", outputTokens: 1 },
      },
      { type: "end" },
    ])
    expect(capturedInit.method).toBe("POST")
    expect(capturedInit.redirect).toBe("error")
    expect(capturedInit.body).toBe(
      '{"contents":[{"role":"user","parts":[{"text":"original"}]}],"systemInstruction":{"parts":[{"text":"system"}]},"tools":[{"functionDeclarations":[{"name":"read","description":"Read file","parameters":{"type":"object","properties":{"path":{"type":"string"}}}}]}],"temperature":0.3,"generationConfig":{"thinkingConfig":{"thinkingLevel":"low","includeThoughts":true},"maxOutputTokens":10}}',
    )
    expect(prepared.measurement.packet.bodyBytes).toBe(
      Buffer.byteLength(capturedInit.body),
    )
    expect(prepared.measurement.payloadIdentity).toEqual({
      version: 2,
      kind: "http-json-body",
      id: encodedProjectionDigest("http-json-body", capturedInit.body),
    })
    expect(prepared.measurement.input.semanticIdentity.semanticId).toBe(
      prepared.measurement.projectionId,
    )
    expect(order).toEqual([
      "confirm",
      "validate",
      "issue",
      "activity:response-start",
    ])
    expect(confirmations).toHaveLength(1)
    expect(confirmations[0]).toMatchObject({
      version: 1,
      semanticId: prepared.measurement.input.semanticIdentity.semanticId,
      payloadId: prepared.measurement.payloadIdentity.id,
      payloadKind: "http-json-body",
      identity,
    })
    expect(capturedInit.validateBeforeTransport).toBeUndefined()
    expect(capturedInit.confirmExecution).toBeUndefined()
    expect(capturedInit.onTransportIssue).toBeUndefined()
    expect(capturedInit.onStreamActivity).toBeUndefined()
    expect(capturedInit.headers).toEqual({
      "x-trace": "one",
      "Content-Type": "application/json",
      "x-goog-api-key": apiKey,
    })
    assertNoSecret(prepared.measurement, apiKey)
    assertNoSecret(prepared.validation, apiKey)
    assertNoSecret(events, apiKey)

    order.length = 0
    confirmations.length = 0
    const capped = prepared.withOutputCap(64)
    expect(capped.measurement.output).toMatchObject({
      capSupport: "supported",
      configuredCap: 64,
      effectiveCap: 64,
      minimumCap: 1,
      source: "request",
    })
    const cappedEvents = await Array.fromAsync(capped.stream())
    expect(cappedEvents.at(-1)).toEqual({ type: "end" })
    expect(JSON.parse(capturedInit.body).generationConfig).toEqual({
      thinkingConfig: { thinkingLevel: "low", includeThoughts: true },
      maxOutputTokens: 64,
    })
    expect(capped.measurement.packet.bodyBytes).toBe(
      Buffer.byteLength(capturedInit.body),
    )
    expect(order).toEqual([
      "confirm",
      "validate",
      "issue",
      "activity:response-start",
    ])
    expect(confirmations[0].payloadId).toBe(capped.measurement.payloadIdentity.id)
    expect(confirmations[0].semanticId).toBe(
      prepared.measurement.input.semanticIdentity.semanticId,
    )
  })

  it("stops before transport when validateBeforeTransport throws", async () => {
    const fetch = vi.fn(async () => new Response(sse(textFrames()), { status: 200 }))
    const client = api.createGeminiClient(baseConfig({ fetch }))
    const prepared = await client.prepare(
      baseRequest({
        validateBeforeTransport() {
          throw Object.assign(new Error("execution authority changed"), {
            code: "STALE_AUTHORITY",
          })
        },
      }),
    )
    await expect(Array.fromAsync(prepared.stream())).rejects.toMatchObject({
      code: "STALE_AUTHORITY",
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it("rejects generation capabilities on the injected execution path", async () => {
    const fetch = vi.fn(async () => new Response(sse(textFrames()), { status: 200 }))
    const client = api.createGeminiClient(baseConfig({ fetch }))
    const prepared = await client.prepare(baseRequest())
    await expect(
      Array.fromAsync(prepared.stream({ generation: { unsupported: true } })),
    ).rejects.toMatchObject({ code: "GENERATION_UNSUPPORTED" })
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe("Gemini stream folding and usage", () => {
  it("reports tool-arguments activity and folds fragmented parallel calls before end", async () => {
    const activities = []
    const frames = [
      {
        candidates: [
          {
            index: 0,
            content: {
              parts: [
                {
                  functionCall: { id: "call_read", name: "read", args: { path: "a.txt" } },
                  thoughtSignature: "sig-read",
                },
                { functionCall: { id: "call_write", name: "write" } },
              ],
            },
          },
        ],
      },
      {
        candidates: [
          {
            index: 0,
            content: {
              parts: [
                { functionCall: { id: "call_write", args: { path: "b.txt" } } },
                { functionCall: { id: "call_write", args: { value: 2 } }, thoughtSignature: "sig-write" },
              ],
            },
          },
        ],
      },
      {
        candidates: [{ index: 0, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 3, totalTokenCount: 11 },
      },
    ]
    const { client, calls } = makeClient({}, frames)
    const prepared = await client.prepare(
      baseRequest({ onStreamActivity: (kind) => activities.push(kind) }),
    )
    const events = await Array.fromAsync(prepared.stream())
    expect(events).toEqual([
      {
        type: "usage",
        usage: { inputTokens: 8, inputTokenSemantics: "includes-cache", outputTokens: 3 },
      },
      {
        type: "tool_call",
        call: { id: "call_read", name: "read", args: { path: "a.txt" } },
      },
      {
        type: "tool_call",
        call: { id: "call_write", name: "write", args: { path: "b.txt", value: 2 } },
      },
      {
        type: "end",
        providerContinuation: {
          kind: "gemini",
          model: "gemini-3.8-flash",
          providerId: "route",
          callSignatures: ["sig-read", "sig-write"],
          callBindings: [
            { id: "call_read", name: "read", argsJson: '{"path":"a.txt"}' },
            { id: "call_write", name: "write", argsJson: '{"path":"b.txt","value":2}' },
          ],
        },
      },
    ])
    expect(activities).toEqual([
      "response-start",
      "tool-arguments",
      "tool-arguments",
      "tool-arguments",
    ])
    expect(calls).toHaveLength(1)
  })

  it("reports incomplete streams and unknown argument fragments safely without payload leakage", async () => {
    const incomplete = makeClient({}, [
      { candidates: [{ index: 0, content: { parts: [{ text: "partial" }] } }] },
    ])
    const incompleteEvents = await Array.fromAsync(incomplete.client.stream(baseRequest()))
    expect(incompleteEvents).toEqual([
      { type: "text/chunk", text: "partial" },
      {
        type: "error",
        error: expect.objectContaining({
          code: "TRANSPORT",
          message: "Gemini stream ended without a finishReason",
        }),
      },
    ])
    expect(incompleteEvents[1].error.cause).toBeUndefined()

    const canary = "sk-gemini-canary-orphan-fragment-3ca8"
    const orphan = makeClient({}, [
      {
        candidates: [
          {
            index: 0,
            content: {
              parts: [
                { functionCall: { id: "missing_call", args: { secret: canary } } },
              ],
            },
          },
        ],
      },
      { candidates: [{ index: 0, finishReason: "STOP" }] },
    ])
    const orphanEvents = await Array.fromAsync(orphan.client.stream(baseRequest()))
    expect(orphanEvents).toHaveLength(1)
    expect(orphanEvents[0]).toMatchObject({
      type: "error",
      error: {
        message: "Gemini argument fragment does not identify a pending function call",
      },
    })
    expect(orphanEvents[0].error.cause).toBeUndefined()
    assertNoSecret(orphanEvents[0], canary)
  })

  it("reports every invalid finish reason with a fixed error and suppresses buffered calls", async () => {
    for (const finishReason of [
      "MALFORMED_FUNCTION_CALL",
      "UNEXPECTED_TOOL_CALL",
      "TOO_MANY_TOOL_CALLS",
      "MISSING_THOUGHT_SIGNATURE",
      "MALFORMED_RESPONSE",
    ]) {
      const { client } = makeClient({}, [
        {
          candidates: [
            {
              index: 0,
              content: { parts: [{ functionCall: { id: "call_1", name: "read", args: {} } }] },
            },
          ],
        },
        {
          candidates: [{ index: 0, finishReason }],
          usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 1, totalTokenCount: 5 },
        },
      ])
      const events = await Array.fromAsync(client.stream(baseRequest()))
      expect(events).toEqual([
        {
          type: "usage",
          usage: { inputTokens: 4, inputTokenSemantics: "includes-cache", outputTokens: 1 },
        },
        {
          type: "error",
          error: expect.objectContaining({
            message: `Gemini response failed: ${finishReason}`,
          }),
        },
      ])
      expect(events.some((event) => event.type === "tool_call")).toBe(false)
      expect(events.some((event) => event.type === "end")).toBe(false)
      expect(events[1].error.cause).toBeUndefined()
    }
  })

  it("sets truncation and refusal flags independently and from both carriers", async () => {
    for (const finishReason of [
      "SAFETY",
      "RECITATION",
      "BLOCKLIST",
      "PROHIBITED_CONTENT",
      "SPII",
      "IMAGE_SAFETY",
      "IMAGE_PROHIBITED_CONTENT",
      "IMAGE_RECITATION",
    ]) {
      const { client } = makeClient({}, [
        { candidates: [{ index: 0, finishReason }] },
      ])
      const events = await Array.fromAsync(client.stream(baseRequest()))
      expect(events, finishReason).toEqual([{ type: "end", refused: true }])
    }
    for (const finishReason of ["MAX_TOKENS", "CONTINUATION"]) {
      const { client } = makeClient({}, [
        { candidates: [{ index: 0, finishReason }] },
      ])
      const events = await Array.fromAsync(client.stream(baseRequest()))
      expect(events, finishReason).toEqual([{ type: "end", truncated: true }])
    }
    const clean = await Array.fromAsync(
      makeClient({}, [{ candidates: [{ index: 0, finishReason: "STOP" }] }]).client.stream(baseRequest()),
    )
    expect(clean).toEqual([{ type: "end" }])

    const promptBlocked = await Array.fromAsync(
      makeClient({}, [{ promptFeedback: { blockReason: "OTHER" } }]).client.stream(baseRequest()),
    )
    expect(promptBlocked).toEqual([{ type: "end", refused: true }])

    const both = await Array.fromAsync(
      makeClient({}, [
        {
          promptFeedback: { blockReason: "SAFETY" },
          candidates: [{ index: 0, finishReason: "MAX_TOKENS" }],
        },
      ]).client.stream(baseRequest()),
    )
    expect(both).toEqual([{ type: "end", truncated: true, refused: true }])

    const unspecified = await Array.fromAsync(
      makeClient({}, [{ candidates: [{ index: 0, finishReason: "FINISH_REASON_UNSPECIFIED" }] }]).client.stream(baseRequest()),
    )
    expect(unspecified[0]).toMatchObject({
      type: "error",
      error: {
        code: "TRANSPORT",
        message: "Gemini stream ended without a finishReason",
      },
    })

    const alternativeOnly = await Array.fromAsync(
      makeClient({}, [
        {
          candidates: [
            {
              index: 1,
              finishReason: "STOP",
              content: { parts: [{ text: "not candidate zero" }] },
            },
          ],
        },
      ]).client.stream(baseRequest()),
    )
    expect(alternativeOnly.some((event) => event.type === "text/chunk")).toBe(false)
    expect(alternativeOnly[0]).toMatchObject({ type: "error", error: { code: "TRANSPORT" } })
  })

  it("reconciles cumulative partial, invalid and thinking-only usage reports", async () => {
    const run = async (usages) =>
      Array.fromAsync(
        makeClient(
          {},
          [
            ...usages.map((usageMetadata) => ({ usageMetadata })),
            { candidates: [{ index: 0, finishReason: "STOP" }] },
          ],
        ).client.stream(baseRequest()),
      )
    expect(await run([])).toHaveLength(1)
    expect(await run([{ promptTokenCount: -1 }])).toEqual([
      { type: "usage", usage: { inputTokens: -1, measurementValidity: "invalid" } },
      { type: "end" },
    ])
    expect(await run([{ candidatesTokenCount: 1.5 }])).toEqual([
      { type: "usage", usage: { outputTokens: 1.5, measurementValidity: "invalid" } },
      { type: "end" },
    ])
    expect(await run([{ promptTokenCount: 5, cachedContentTokenCount: 9 }])).toEqual([
      {
        type: "usage",
        usage: {
          inputTokens: 5,
          inputTokenSemantics: "includes-cache",
          cacheReadTokens: 9,
          measurementValidity: "invalid",
        },
      },
      { type: "end" },
    ])
    expect(
      await run([
        {
          promptTokenCount: 10,
          thoughtsTokenCount: 4,
          toolUsePromptTokenCount: 1,
          totalTokenCount: 15,
        },
      ]),
    ).toEqual([
      {
        type: "usage",
        usage: {
          inputTokens: 10,
          inputTokenSemantics: "includes-cache",
          outputTokens: 4,
        },
      },
      { type: "end" },
    ])
    expect(
      await run([
        { promptTokenCount: 10, candidatesTokenCount: 3, thoughtsTokenCount: 1 },
        { candidatesTokenCount: 2, thoughtsTokenCount: 1 },
        { promptTokenCount: 10, candidatesTokenCount: 2 },
      ]),
    ).toEqual([
      {
        type: "usage",
        usage: {
          inputTokens: 10,
          inputTokenSemantics: "includes-cache",
          outputTokens: 4,
        },
      },
      { type: "usage", usage: { outputTokens: 3 } },
      {
        type: "usage",
        usage: {
          inputTokens: 10,
          inputTokenSemantics: "includes-cache",
          outputTokens: 3,
        },
      },
      { type: "end" },
    ])
    expect(
      await run([
        {
          promptTokenCount: 10,
          toolUsePromptTokenCount: 1,
          candidatesTokenCount: 2,
          thoughtsTokenCount: 1,
          totalTokenCount: 15,
        },
      ]),
    ).toEqual([
      {
        type: "usage",
        usage: {
          inputTokens: 10,
          inputTokenSemantics: "includes-cache",
          outputTokens: 3,
          measurementValidity: "invalid",
        },
      },
      { type: "end" },
    ])
  })
})

describe("safe error boundaries and resource cleanup", () => {
  it("classifies HTTP failures, retry-after, capacity and context limits without leaking bodies", async () => {
    const canary = "sk-gemini-canary-http-body-9a3e"
    for (const [status, headers, code, retryAfter] of [
      [401, {}, "AUTH", false],
      [403, {}, "AUTH", false],
      [402, {}, "QUOTA", false],
      [400, {}, "INVALID_ARGUMENT", false],
      [404, {}, "INVALID_ARGUMENT", false],
      [408, {}, "TIMEOUT", false],
      [429, { "retry-after": "2" }, "RATE_LIMIT", true],
      [500, {}, "SERVER", false],
      [503, {}, "SERVER", false],
    ]) {
      const hints = []
      const calls = []
      const fetch = async () => {
        calls.push(1)
        return new Response(
          JSON.stringify({
            error: { message: `provider body ${canary}`, code: "unknown_thing" },
          }),
          { status, headers: { "content-type": "application/json", ...headers } },
        )
      }
      const client = api.createGeminiClient({
        apiKey: canary,
        baseUrl: "https://gateway.example.test",
        model: "gemini-2.5-flash",
        fetch,
      })
      const events = await Array.fromAsync(
        client.stream(baseRequest({ onTerminalResponse: (hint) => hints.push(hint) })),
      )
      expect(calls).toHaveLength(1)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        type: "error",
        error: {
          code,
          httpStatus: status,
          message: `gemini request failed: ${status}`,
        },
      })
      if (retryAfter) expect(typeof events[0].error.retryAfterAt).toBe("number")
      else expect(events[0].error.retryAfterAt).toBeUndefined()
      expect(events[0].error.cause).toBeUndefined()
      assertNoSecret(events[0].error, canary)
      assertNoSecret(events[0], canary)
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        expect(hints).toEqual([
          {
            code:
              status === 401 || status === 403
                ? "AUTH"
                : status === 402
                  ? "QUOTA"
                  : "INVALID_ARGUMENT",
            httpStatus: status,
          },
        ])
      } else {
        expect(hints).toEqual([])
      }
    }

    const capacity = await Array.fromAsync(
      makeClient(
        {},
        async () =>
          Response.json(
            { error: { code: "server_error", message: "Selected model is at capacity" } },
            { status: 500 },
          ),
      ).client.stream(baseRequest()),
    )
    expect(capacity[0].error).toMatchObject({
      code: "SERVER",
      capacityLimited: true,
      httpStatus: 500,
      message: "gemini request failed: 500 (model is at capacity)",
    })

    const overflow = await Array.fromAsync(
      makeClient(
        {},
        async () =>
          Response.json(
            {
              error: {
                code: 400,
                status: "INVALID_ARGUMENT",
                message:
                  "input token count (250000) exceeds the maximum number of tokens allowed (200000)",
              },
            },
            { status: 400 },
          ),
      ).client.stream(baseRequest()),
    )
    expect(overflow[0].error).toMatchObject({
      code: "CONTEXT_WINDOW_EXCEEDED",
      httpStatus: 400,
      modelFailure: expect.objectContaining({
        code: "CONTEXT_WINDOW_EXCEEDED",
        reason: "context-limit",
        inputTokens: 250000,
        contextLimit: 200000,
      }),
    })
  })

  it("normalizes malformed SSE, explicit and inline provider errors, broken readers and error bodies", async () => {
    const sseCanary = "sk-gemini-canary-malformed-sse-1c7a"
    const malformed = await Array.fromAsync(
      makeClient({}, [`data: {"secret":"${sseCanary}"\n\n`]).client.stream(baseRequest()),
    )
    expect(malformed).toHaveLength(1)
    expect(malformed[0]).toMatchObject({
      type: "error",
      error: { name: "SSEParseError", message: "malformed SSE chunk" },
    })
    expect(malformed[0].error.cause).toBeUndefined()
    assertNoSecret(malformed[0], sseCanary)

    const providerCanary = "sk-gemini-canary-provider-error-5b20"
    const explicit = await Array.fromAsync(
      makeClient({}, [
        `event: error\ndata: ${JSON.stringify({
          status: "UNAVAILABLE",
          message: `provider says ${providerCanary}`,
        })}\n\n`,
      ]).client.stream(baseRequest()),
    )
    expect(explicit).toHaveLength(1)
    expect(explicit[0]).toMatchObject({
      type: "error",
      error: {
        code: "SERVER",
        message: "Model service failed.",
        modelFailure: expect.objectContaining({
          code: "SERVER",
          reason: "unknown",
          providerCode: "UNAVAILABLE",
        }),
      },
    })
    expect(explicit[0].error.cause).toBeUndefined()
    assertNoSecret(explicit[0], providerCanary)

    const inline = await Array.fromAsync(
      makeClient({}, [
        {
          error: {
            status: "INVALID_ARGUMENT",
            message:
              "input token count (123) exceeds the maximum number of tokens allowed (100)",
          },
        },
      ]).client.stream(baseRequest()),
    )
    expect(inline).toHaveLength(1)
    expect(inline[0].error).toMatchObject({
      code: "CONTEXT_WINDOW_EXCEEDED",
      modelFailure: expect.objectContaining({
        reason: "context-limit",
        inputTokens: 123,
        contextLimit: 100,
        providerCode: "INVALID_ARGUMENT",
      }),
    })

    const bodyCanary = "sk-gemini-canary-body-read-3d4c"
    const brokenReader = await Array.fromAsync(
      makeClient({}, () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              controller.error(
                new Error(`upstream leaked Authorization: Bearer ${bodyCanary}`),
              )
            },
          }),
          { status: 200 },
        ),
      ).client.stream(baseRequest()),
    )
    expect(brokenReader).toHaveLength(1)
    expect(brokenReader[0]).toMatchObject({
      type: "error",
      error: {
        code: "TRANSPORT",
        message: "Model transport failed.",
        modelFailure: { code: "TRANSPORT", reason: "unknown" },
      },
    })
    expect(brokenReader[0].error.cause).toBeUndefined()
    assertNoSecret(brokenReader[0], bodyCanary)

    for (const [status, code] of [
      [500, "SERVER"],
      [401, "AUTH"],
      [400, "INVALID_ARGUMENT"],
    ]) {
      const errorBodyCanary = "sk-gemini-canary-broken-body-6f8d"
      const response = new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error(`upstream error body leaked ${errorBodyCanary}`))
          },
        }),
        { status },
      )
      const events = await Array.fromAsync(
        makeClient({}, async () => response).client.stream(baseRequest()),
      )
      expect(events[0]).toMatchObject({
        type: "error",
        error: { code, httpStatus: status, message: `gemini request failed: ${status}` },
      })
      expect(events[0].error.cause).toBeUndefined()
      assertNoSecret(events[0], errorBodyCanary)
    }
  })

  it("reports fetch failure chains and aborts as safe errors without causes or caller reasons", async () => {
    const secret = "sk-gemini-canary-transport-key-8e6b"
    const fetchFailure = await Array.fromAsync(
      makeClient({}, async () => {
        throw Object.assign(
          new TypeError(`fetch failed Authorization: Bearer ${secret}`),
          {
            cause: Object.assign(
              new Error(`proxy log Authorization: Bearer ${secret}`),
              { code: "ECONNREFUSED" },
            ),
          },
        )
      }).client.stream(baseRequest()),
    )
    expect(fetchFailure).toHaveLength(1)
    expect(fetchFailure[0]).toMatchObject({
      type: "error",
      error: {
        code: "TRANSPORT",
        message: expect.stringContaining("gateway.example.test"),
      },
    })
    expect(fetchFailure[0].error.message).toContain("host-provided transport")
    expect(fetchFailure[0].error.message).not.toContain(secret)
    expect(fetchFailure[0].error.cause).toBeUndefined()
    assertNoSecret(fetchFailure[0].error, secret)
    assertNoSecret(fetchFailure[0], secret)

    const upstreamAbort = await Array.fromAsync(
      makeClient({}, async () => {
        throw Object.assign(new Error(`upstream abort ${secret}`), {
          name: "AbortError",
          cause: new Error(secret),
        })
      }).client.stream(baseRequest()),
    )
    expect(upstreamAbort[0]).toMatchObject({
      type: "error",
      error: {
        name: "AbortError",
        code: "ABORTED",
        message: "gemini request aborted by the caller",
      },
    })
    expect(upstreamAbort[0].error.cause).toBeUndefined()
    assertNoSecret(upstreamAbort[0], secret)

    const controller = new AbortController()
    let fetchSignal
    const pendingFetch = makeClient({}, async (_url, init) => {
      fetchSignal = init.signal
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener(
          "abort",
          () =>
            reject(
              Object.assign(new Error(`aborted with ${secret}`), {
                name: "AbortError",
                cause: new Error(`raw abort cause ${secret}`),
              }),
            ),
          { once: true },
        )
      })
    }).client
    const pending = Array.fromAsync(
      pendingFetch.stream(baseRequest({ signal: controller.signal })),
    )
    await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort(new Error(`caller abort reason ${secret}`))
    const abortFailure = await pending.then(
      () => null,
      (error) => error,
    )
    expect(abortFailure).toMatchObject({
      name: "AbortError",
      code: "ABORTED",
      message: "gemini request aborted by the caller",
    })
    expect(abortFailure.cause).toBeUndefined()
    assertNoSecret(abortFailure, secret)
    expect(fetchSignal.aborted).toBe(true)

    const preAborted = new AbortController()
    preAborted.abort(new Error(`pre-abort reason ${secret}`))
    const fetchSpy = vi.fn(async () => new Response(sse(textFrames()), { status: 200 }))
    const safeClient = api.createGeminiClient(baseConfig({ fetch: fetchSpy }))
    const prepareFailure = await safeClient
      .prepare(baseRequest({ signal: preAborted.signal }))
      .then(
        () => null,
        (error) => error,
      )
    expect(prepareFailure).toMatchObject({
      name: "AbortError",
      code: "ABORTED",
      message: "Model request aborted",
    })
    expect(prepareFailure.cause).toBeUndefined()
    assertNoSecret(prepareFailure, secret)
    const streamFailure = await Array.fromAsync(
      safeClient.stream(baseRequest({ signal: preAborted.signal })),
    ).then(
      () => null,
      (error) => error,
    )
    expect(streamFailure).toMatchObject({ name: "AbortError", code: "ABORTED" })
    expect(streamFailure.cause).toBeUndefined()
    assertNoSecret(streamFailure, secret)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("cancels pending readers and releases transport on abort, early exit, error frames and timeout", async () => {
    const encoder = new TextEncoder()
    const secret = "sk-gemini-canary-pending-abort-4a0d"

    let pendingCancelled = 0
    const started = Promise.withResolvers()
    const fetchStarted = Promise.withResolvers()
    const pendingBody = new ReadableStream({
      pull() {
        started.resolve()
        return new Promise(() => {})
      },
      cancel() {
        pendingCancelled++
      },
    })
    let fetchSignal
    const pendingClient = api.createGeminiClient({
      apiKey: secret,
      model: "gemini-2.5-flash",
      fetch: async (_url, init) => {
        fetchSignal = init.signal
        fetchStarted.resolve()
        return new Response(pendingBody, { status: 200 })
      },
    })
    const controller = new AbortController()
    const pendingTask = Array.fromAsync(
      pendingClient.stream(baseRequest({ signal: controller.signal })),
    )
    await fetchStarted.promise
    await started.promise
    await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort(new Error(`abort reason ${secret}`))
    const pendingFailure = await pendingTask.then(
      () => null,
      (error) => error,
    )
    expect(pendingFailure).toMatchObject({ name: "AbortError", code: "ABORTED" })
    expect(pendingFailure.cause).toBeUndefined()
    assertNoSecret(pendingFailure, secret)
    expect(pendingCancelled).toBe(1)
    expect(fetchSignal.aborted).toBe(true)

    let consumerCancelled = 0
    const endless = new ReadableStream({
      start(stream) {
        stream.enqueue(
          encoder.encode(
            sse([
              {
                candidates: [
                  { index: 0, content: { parts: [{ text: "first" }] } },
                ],
              },
            ]),
          ),
        )
      },
      pull() {
        return new Promise(() => {})
      },
      cancel() {
        consumerCancelled++
      },
    })
    const consumerClient = makeClient(
      {},
      async () => new Response(endless, { status: 200 }),
    ).client
    const consumerPrepared = await consumerClient.prepare(baseRequest())
    const received = []
    for await (const event of consumerPrepared.stream()) {
      received.push(event)
      break
    }
    expect(received).toEqual([{ type: "text/chunk", text: "first" }])
    expect(consumerCancelled).toBe(1)

    let errorFrameCancelled = 0
    const errorFrameBody = new ReadableStream({
      start(stream) {
        stream.enqueue(
          encoder.encode(
            sse([
              {
                error: {
                  code: 500,
                  status: "INTERNAL",
                  message: `upstream failure ${secret}`,
                },
              },
            ]),
          ),
        )
      },
      pull() {
        return new Promise(() => {})
      },
      cancel() {
        errorFrameCancelled++
      },
    })
    const errorFrameClient = makeClient(
      {},
      async () => new Response(errorFrameBody, { status: 200 }),
    ).client
    const errorFrameEvents = await Array.fromAsync(
      errorFrameClient.stream(baseRequest()),
    )
    expect(errorFrameEvents).toHaveLength(1)
    expect(errorFrameEvents[0]).toMatchObject({
      type: "error",
      error: { code: "SERVER" },
    })
    assertNoSecret(errorFrameEvents[0].error, secret)
    expect(errorFrameCancelled).toBe(1)

    let timeoutCancelled = 0
    const stalled = new ReadableStream({
      pull() {
        return new Promise(() => {})
      },
      cancel() {
        timeoutCancelled++
      },
    })
    const raw = makeClient(
      {},
      async () => new Response(stalled, { status: 200 }),
    ).client
    const guarded = createWaitingGuard(raw, { firstResponseMs: 25, progressMs: 25 })
    const activityEvents = []
    let timeoutFailure
    try {
      for await (const event of guarded.stream(baseRequest())) activityEvents.push(event)
    } catch (error) {
      timeoutFailure = error
    }
    expect(timeoutFailure).toMatchObject({
      code: "TIMEOUT",
      phase: expect.stringMatching(/^(first-response|progress)$/),
    })
    expect(timeoutCancelled).toBe(1)
    expect(activityEvents.some((event) => event.type === "activity")).toBe(true)
  })

  it("runs normalized runtime requests through guarded and retried wrappers", async () => {
    const calls = []
    const raw = api.createGeminiClient({
      apiKey: "sk-gemini-synthetic-runtime",
      baseUrl: "https://gateway.example.test",
      model: "gemini-3.8-flash",
      fetch: async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(init.body) })
        return new Response(sse(textFrames("runtime-ok")), { status: 200 })
      },
    })
    const loose = await Array.fromAsync(
      raw.stream({ messages: [{ role: "user", content: "loose" }], tools: [], systemPrompt: "s" }),
    )
    expect(loose.map((event) => event.type)).toEqual(["text/chunk", "usage", "end"])
    expect(calls[0].url).toBe(
      "https://gateway.example.test/v1beta/models/gemini-3.8-flash:streamGenerateContent?alt=sse",
    )
    expect(calls[0].body).toEqual({
      contents: [{ role: "user", parts: [{ text: "loose" }] }],
      systemInstruction: { parts: [{ text: "s" }] },
    })

    const minimal = await Array.fromAsync(raw.stream({}))
    expect(minimal.at(-1)).toEqual({ type: "end" })
    expect(calls[1].body).toEqual({ contents: [] })

    const guard = createWaitingGuard(raw, { firstResponseMs: 1_000, progressMs: 1_000 })
    const guardedEvents = await Array.fromAsync(guard.stream(baseRequest()))
    expect(guardedEvents.some((event) => event.type === "activity")).toBe(true)
    expect(guardedEvents.at(-1)).toEqual({ type: "end" })

    const retry = createRetryingClient(
      raw,
      resolveRetryPolicy({ mode: "normal", maxRetries: 0 }),
    )
    const retriedEvents = await Array.fromAsync(retry.stream(baseRequest()))
    expect(retriedEvents.at(-1)).toEqual({ type: "end" })

    const prepared = await guard.prepare(baseRequest())
    expect(prepared.measurement.payloadIdentity.kind).toBe("http-json-body")
    expect(prepared.validation.route).toBe("gemini")
    expect(await Array.fromAsync(prepared.stream())).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "end" })]),
    )
  })
})
