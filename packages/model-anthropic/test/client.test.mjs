import { describe, expect, it, vi } from "vitest"
import * as api from "@ih-neo/model-anthropic"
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
  readTool,
  sse,
} from "./support.mjs"

const usageStart = (usage) => ({
  type: "message_start",
  message: usage === undefined ? {} : { usage },
})
const terminalFrames = (stopReason = "end_turn", usage) => [
  {
    type: "message_delta",
    delta: { stop_reason: stopReason },
    ...(usage === undefined ? {} : { usage }),
  },
  { type: "message_stop" },
]
const sseResponse = (frames, init) =>
  new Response(sse(frames), {
    status: 200,
    headers: { "content-type": "text/event-stream" },
    ...init,
  })

describe("transport injection and prepared execution", () => {
  it("fails closed without an injected fetch and never calls process-global fetch", async () => {
    const originalFetch = globalThis.fetch
    const globalSpy = vi.fn(() => {
      throw new Error("process-global fetch must not be reached")
    })
    globalThis.fetch = globalSpy
    try {
      expect(() => api.createAnthropicClient({ apiKey: "k", model: "m" })).toThrow(
        TypeError,
      )
      expect(() =>
        api.createAnthropicClient({ apiKey: "k", model: "m", fetch: undefined }),
      ).toThrow(/injected fetch/)
      expect(() =>
        api.createAnthropicClient({ apiKey: "k", model: "m", fetch: null }),
      ).toThrow(TypeError)
      expect(() =>
        api.createAnthropicClient({ apiKey: "k", model: "m", fetch: "fetch" }),
      ).toThrow(TypeError)
      let argumentsSeen
      const injected = vi.fn(async function (...args) {
        argumentsSeen = args.length
        return sseResponse([
          usageStart({ input_tokens: 3, output_tokens: 1 }),
          ...terminalFrames("end_turn", { output_tokens: 2 }),
        ])
      })
      const client = api.createAnthropicClient({
        apiKey: "sk-ant-synthetic-injected",
        model: "claude-sonnet-4-6",
        fetch: injected,
      })
      const events = await Array.fromAsync(client.stream(baseRequest()))
      expect(injected).toHaveBeenCalledTimes(1)
      expect(argumentsSeen).toBe(2)
      expect(globalSpy).not.toHaveBeenCalled()
      expect(events.map((event) => event.type)).toEqual(["usage", "usage", "end"])
      expect(events[0].usage).toEqual({
        inputTokens: 3,
        outputTokens: 1,
        inputTokenSemantics: "excludes-cache",
      })
      expect(events[1].usage).toEqual({ outputTokens: 2 })
    } finally {
      globalThis.fetch = originalFetch
    }
  })

  it("snapshots request and config, orders execution callbacks and carries confirmation identity", async () => {
    const apiKey = "sk-ant-canary-api-key-71d0"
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
      return sseResponse([
        usageStart({ input_tokens: 2, output_tokens: 1 }),
        ...terminalFrames("end_turn", { output_tokens: 3 }),
      ])
    }
    const client = api.createAnthropicClient({
      apiKey,
      model: "claude-sonnet-4-6",
      providerId: "route",
      executionIdentity: identity,
      fetch,
    })
    expect(client.executionIdentity).toEqual(identity)
    const messages = [{ role: "user", content: "original" }]
    const request = {
      messages,
      tools: [readTool],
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
    expect(capturedInit).toBeUndefined()
    expect(order).toEqual([])
    expect(prepared.measurement.packet.bodyBytes).toBeGreaterThan(0)
    expect(prepared.validation).toEqual({
      version: 1,
      route: "anthropic-messages",
      contract: "anthropic-v1",
      status: "partial",
      coverage: "final-protocol",
      native: "absent",
      issues: [],
      gaps: ["limit-unverified"],
      omittedIssueCount: 0,
    })
    const events = await Array.fromAsync(prepared.stream())
    expect(events).toEqual([
      {
        type: "usage",
        usage: { inputTokens: 2, outputTokens: 1, inputTokenSemantics: "excludes-cache" },
      },
      { type: "usage", usage: { outputTokens: 3 } },
      { type: "end" },
    ])
    expect(capturedInit.method).toBe("POST")
    expect(capturedInit.body).toBe(
      '{"model":"claude-sonnet-4-6","system":"system","messages":[{"role":"user","content":"original"}],"tools":[{"name":"read","description":"Read file","input_schema":{"type":"object","properties":{"path":{"type":"string"}}}}],"stream":true,"thinking":{"type":"adaptive"},"output_config":{"effort":"low"},"max_tokens":10}',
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
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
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
    expect(JSON.parse(capturedInit.body).max_tokens).toBe(64)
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
    const fetch = vi.fn(async () => sseResponse([{ type: "message_stop" }]))
    const client = api.createAnthropicClient(
      baseConfig({ model: "claude-sonnet-4-6", fetch }),
    )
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
})

describe("Anthropic stream folding", () => {
  it("folds thinking signatures, reordered tool blocks, text and cache usage into continuation state", async () => {
    const { client, calls } = makeClient(
      { model: "claude-sonnet-4-6", providerId: "route", baseUrl: undefined },
      [
        {
          type: "message_start",
          message: {
            usage: {
              input_tokens: 100,
              output_tokens: 1,
              cache_read_input_tokens: 40,
              cache_creation_input_tokens: 30,
              cache_creation: {
                ephemeral_5m_input_tokens: 12,
                ephemeral_1h_input_tokens: 18,
              },
            },
          },
        },
        { type: "content_block_start", index: 0, content_block: { type: "redacted_thinking", data: "opaque-1" } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "thinking", thinking: "seed", signature: "" } },
        { type: "content_block_delta", index: 1, delta: { type: "thinking_delta", thinking: " more" } },
        { type: "content_block_delta", index: 1, delta: { type: "signature_delta", signature: "sig-" } },
        { type: "content_block_delta", index: 1, delta: { type: "signature_delta", signature: "final" } },
        { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "call_b", name: "write", input: {} } },
        { type: "content_block_start", index: 3, content_block: { type: "tool_use", id: "call_a", name: "read", input: { path: "inline.txt" } } },
        { type: "content_block_start", index: 4, content_block: { type: "text", text: "Hi" } },
        { type: "content_block_delta", index: 4, delta: { type: "text_delta", text: " there" } },
        { type: "content_block_stop", index: 4 },
        { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"path":"out.txt","value":7}' } },
        { type: "content_block_stop", index: 3 },
        { type: "content_block_stop", index: 2 },
        { type: "content_block_stop", index: 1 },
        ...terminalFrames("tool_use", { output_tokens: 9 }),
      ],
    )
    const prepared = await client.prepare(
      baseRequest({ reasoningEffort: "low", maxOutputTokens: 100 }),
    )
    const events = await Array.fromAsync(prepared.stream())
    expect(calls).toHaveLength(1)
    expect(events).toEqual([
      {
        type: "usage",
        usage: {
          inputTokens: 100,
          outputTokens: 1,
          cacheReadTokens: 40,
          cacheCreationTokens: 30,
          inputTokenSemantics: "excludes-cache",
        },
      },
      { type: "reasoning", blockId: "1", text: "seed" },
      { type: "reasoning", blockId: "1", text: " more" },
      { type: "text/chunk", text: "Hi" },
      { type: "text/chunk", text: " there" },
      { type: "tool_call", call: { id: "call_a", name: "read", args: { path: "inline.txt" } } },
      {
        type: "tool_call",
        call: { id: "call_b", name: "write", args: { path: "out.txt", value: 7 } },
      },
      { type: "usage", usage: { outputTokens: 9 } },
      {
        type: "end",
        thinkingBlocks: [
          { type: "redacted_thinking", data: "opaque-1" },
          { type: "thinking", thinking: "seed more", signature: "sig-final" },
        ],
        providerContinuation: {
          kind: "anthropic",
          model: "claude-sonnet-4-6",
          providerId: "route",
          contentOrder: [
            { kind: "reasoning", index: 0 },
            { kind: "reasoning", index: 1 },
            { kind: "tool", index: 1, id: "call_b" },
            { kind: "tool", index: 0, id: "call_a" },
            { kind: "text", text: "Hi there" },
          ],
          prefixFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
          producerWitness: expect.objectContaining({
            version: 1,
            mode: "adaptive",
            interleavedBeta: false,
            interleaving: "disabled",
          }),
          toolBindings: [
            {
              id: "call_a",
              name: "read",
              inputJson: JSON.stringify({ path: "inline.txt" }),
            },
            {
              id: "call_b",
              name: "write",
              inputJson: JSON.stringify({ path: "out.txt", value: 7 }),
            },
          ],
        },
      },
    ])
    const end = events.at(-1)
    expect(end.providerContinuation.producerWitness).not.toHaveProperty("budgetTokens")
  })

  it("reconciles usage reports including partial, invalid and cache lifetime facts", async () => {
    const runUsage = async (rawStart, rawDelta) => {
      const { client } = makeClient(
        { model: "claude-sonnet-4-6" },
        [
          usageStart(rawStart),
          ...terminalFrames("end_turn", rawDelta),
        ],
      )
      return Array.fromAsync(client.stream(baseRequest()))
    }
    const noUsage = await runUsage(undefined, undefined)
    expect(noUsage).toEqual([{ type: "end" }])

    const completePair = await runUsage(
      { cache_creation: { ephemeral_5m_input_tokens: 10, ephemeral_1h_input_tokens: 20 } },
      undefined,
    )
    expect(completePair[0]).toEqual({
      type: "usage",
      usage: { cacheCreationTokens: 30 },
    })

    const partialPair = await runUsage(
      { cache_creation: { ephemeral_5m_input_tokens: 10 } },
      undefined,
    )
    expect(partialPair[0].usage).toEqual({ measurementValidity: "invalid" })

    const badBreakdown = await runUsage({ cache_creation: [1] }, undefined)
    expect(badBreakdown[0].usage).toEqual({ measurementValidity: "invalid" })

    const mismatch = await runUsage(
      {
        cache_creation_input_tokens: 25,
        cache_creation: {
          ephemeral_5m_input_tokens: 10,
          ephemeral_1h_input_tokens: 20,
        },
      },
      undefined,
    )
    expect(mismatch[0].usage).toEqual({
      measurementValidity: "invalid",
      cacheCreationTokens: 25,
    })

    const invalidCounters = await runUsage(
      {
        input_tokens: -1,
        output_tokens: null,
        cache_read_input_tokens: 1.5,
        cache_creation_input_tokens: null,
      },
      undefined,
    )
    expect(invalidCounters[0].usage).toEqual({
      measurementValidity: "invalid",
      inputTokens: -1,
      cacheReadTokens: 1.5,
    })
    expect(invalidCounters[0].usage).not.toHaveProperty("outputTokens")
    expect(invalidCounters[0].usage).not.toHaveProperty("inputTokenSemantics")

    const validZero = await runUsage(
      { input_tokens: 5, output_tokens: 0, cache_read_input_tokens: null },
      { output_tokens: 0 },
    )
    expect(validZero[0]).toEqual({
      type: "usage",
      usage: { inputTokens: 5, outputTokens: 0, inputTokenSemantics: "excludes-cache" },
    })
    expect(validZero[1]).toEqual({ type: "usage", usage: { outputTokens: 0 } })

    const partialLifetime = await runUsage(
      {
        cache_creation_input_tokens: 12,
        cache_creation: { ephemeral_5m_input_tokens: null, ephemeral_1h_input_tokens: 5 },
      },
      undefined,
    )
    expect(partialLifetime[0].usage).toEqual({
      measurementValidity: "invalid",
      cacheCreationTokens: 12,
    })
  })

  it("streams text, inline and delta tool calls without a continuation when order is canonical", async () => {
    const activities = []
    const { client } = makeClient(
      { model: "claude-sonnet-4-6", providerId: "route" },
      [
        usageStart({ input_tokens: 3, output_tokens: 1 }),
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "init" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "!" } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "call_inline", name: "read", input: { path: "x" } } },
        { type: "content_block_stop", index: 1 },
        { type: "content_block_start", index: 2, content_block: { type: "tool_use", name: "read", input: {} } },
        { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"a":1}' } },
        { type: "content_block_stop", index: 2 },
        { type: "content_block_start", index: 3, content_block: { type: "tool_use", id: "call_empty", name: "read", input: {} } },
        { type: "content_block_stop", index: 3 },
        ...terminalFrames("tool_use", { output_tokens: 4 }),
      ],
    )
    const prepared = await client.prepare(
      baseRequest({ onStreamActivity: (kind) => activities.push(kind) }),
    )
    const events = await Array.fromAsync(prepared.stream())
    expect(events).toEqual([
      { type: "usage", usage: { inputTokens: 3, outputTokens: 1, inputTokenSemantics: "excludes-cache" } },
      { type: "text/chunk", text: "init" },
      { type: "text/chunk", text: "!" },
      { type: "tool_call", call: { id: "call_inline", name: "read", args: { path: "x" } } },
      { type: "tool_call", call: { name: "read", args: { a: 1 } } },
      { type: "tool_call", call: { id: "call_empty", name: "read", args: {} } },
      { type: "usage", usage: { outputTokens: 4 } },
      { type: "end" },
    ])
    expect(activities).toEqual(["response-start", "tool-arguments"])
  })

  it("reports truncation and refusal flags on end, including both flags", async () => {
    for (const [stops, flags] of [
      [["max_tokens"], { truncated: true }],
      [["model_context_window_exceeded"], { truncated: true }],
      [["refusal"], { refused: true }],
      [["end_turn"], {}],
      [["max_tokens", "refusal"], { truncated: true, refused: true }],
    ]) {
      const frames = [
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "partial" } },
        { type: "content_block_stop", index: 0 },
        ...stops.flatMap((stop) => [
          { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 2 } },
        ]),
        { type: "message_stop" },
      ]
      const { client } = makeClient({ model: "claude-sonnet-4-6" }, frames)
      const events = Array.fromAsync(client.stream(baseRequest()))
      // The prepared model client is synchronous until iteration; await here.
      const collected = await events
      expect(collected.filter((event) => event.type === "text/chunk")).toEqual([
        { type: "text/chunk", text: "partial" },
      ])
      const end = collected.find((event) => event.type === "end")
      expect(end).toEqual({ type: "end", ...flags })
      expect(collected.some((event) => event.type === "error")).toBe(false)
    }
  })

  it("reports incomplete streams, unfinished and reused tool blocks and malformed arguments", async () => {
    const incomplete = makeClient(
      { model: "claude-sonnet-4-6" },
      [
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "partial" } },
        { type: "content_block_stop", index: 0 },
      ],
    )
    const incompleteEvents = await Array.fromAsync(incomplete.client.stream(baseRequest()))
    expect(incompleteEvents).toEqual([
      { type: "text/chunk", text: "partial" },
      {
        type: "error",
        error: expect.objectContaining({
          code: "TRANSPORT",
          message: "Anthropic stream ended without message_stop",
        }),
      },
    ])
    expect(incompleteEvents[1].error.cause).toBeUndefined()

    const unfinished = makeClient(
      { model: "claude-sonnet-4-6" },
      [
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_1", name: "read", input: {} } },
        ...terminalFrames("tool_use", { output_tokens: 1 }),
      ],
    )
    const unfinishedEvents = await Array.fromAsync(unfinished.client.stream(baseRequest()))
    expect(unfinishedEvents.at(-1)).toEqual({
      type: "error",
      error: expect.objectContaining({
        message: "Anthropic response closed with an unfinished tool_use block",
      }),
    })
    expect(unfinishedEvents.some((event) => event.type === "end")).toBe(false)

    const canary = "sk-ant-canary-tool-args-24c1"
    const malformed = makeClient(
      { model: "claude-sonnet-4-6" },
      [
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_1", name: "read", input: {} } },
        { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: `{"secret":"${canary}"` } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "text", text: "ignored after error" } },
        { type: "content_block_stop", index: 1 },
        ...terminalFrames("tool_use", { output_tokens: 1 }),
      ],
    )
    const malformedEvents = await Array.fromAsync(malformed.client.stream(baseRequest()))
    expect(malformedEvents).toEqual([
      { type: "usage", usage: { outputTokens: 1 } },
      {
        type: "error",
        error: expect.objectContaining({ message: "anthropic malformed tool_use input" }),
      },
    ])
    expect(malformedEvents[1].error.cause).toBeUndefined()
    assertNoSecret(malformedEvents[1], canary)

    const reused = makeClient(
      { model: "claude-sonnet-4-6" },
      [
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_1", name: "read", input: {} } },
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_2", name: "read", input: {} } },
        ...terminalFrames("tool_use", { output_tokens: 1 }),
      ],
    )
    const reusedEvents = await Array.fromAsync(reused.client.stream(baseRequest()))
    expect(reusedEvents.map((event) => event.type)).toEqual([
      "tool_call",
      "usage",
      "error",
    ])
    expect(reusedEvents[2].error.message).toBe(
      "Anthropic response reused a tool block index",
    )

    const truncatedTool = makeClient(
      { model: "claude-sonnet-4-6" },
      [
        { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "call_1", name: "read", input: {} } },
        ...terminalFrames("max_tokens", { output_tokens: 1 }),
      ],
    )
    const truncatedEvents = await Array.fromAsync(truncatedTool.client.stream(baseRequest()))
    expect(truncatedEvents.at(-1)).toEqual({ type: "end", truncated: true })
    expect(truncatedEvents.some((event) => event.type === "error")).toBe(false)
  })
})

describe("safe error boundaries and resource cleanup", () => {
  it("classifies HTTP failures, retry-after, capacity and context limits without leaking bodies", async () => {
    const canary = "sk-ant-canary-http-body-9a3e"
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
      const client = api.createAnthropicClient({
        apiKey: canary,
        baseUrl: "https://gateway.example.test",
        model: "claude-sonnet-4-6",
        fetch,
      })
      const events = await Array.fromAsync(
        client.stream(
          baseRequest({ onTerminalResponse: (hint) => hints.push(hint) }),
        ),
      )
      expect(calls).toHaveLength(1)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        type: "error",
        error: {
          code,
          httpStatus: status,
          message: `anthropic request failed: ${status}`,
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
        { model: "claude-sonnet-4-6" },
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
      message: "anthropic request failed: 500 (model is at capacity)",
    })

    const overflow = await Array.fromAsync(
      makeClient(
        { model: "claude-sonnet-4-6" },
        async () =>
          Response.json(
            {
              type: "error",
              error: {
                type: "invalid_request_error",
                message: "prompt is too long: 250000 tokens > 200000 maximum",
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

  it("normalizes broken error bodies without copying read failures", async () => {
    const canary = "sk-ant-canary-broken-body-6f8d"
    for (const [status, code] of [
      [500, "SERVER"],
      [401, "AUTH"],
      [400, "INVALID_ARGUMENT"],
    ]) {
      const response = new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error(`upstream error body leaked ${canary}`))
          },
        }),
        { status },
      )
      const { client } = makeClient(
        { model: "claude-sonnet-4-6" },
        async () => response,
      )
      const events = await Array.fromAsync(client.stream(baseRequest()))
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        type: "error",
        error: {
          code,
          httpStatus: status,
          message: `anthropic request failed: ${status}`,
        },
      })
      expect(events[0].error.cause).toBeUndefined()
      assertNoSecret(events[0].error, canary)
      assertNoSecret(events[0], canary)
      assertNoSecret(String(events[0].error), canary)
    }
  })

  it("normalizes malformed SSE, explicit error frames and broken response readers recursively", async () => {
    const sseCanary = "sk-ant-canary-malformed-sse-1c7a"
    const malformed = await Array.fromAsync(
      makeClient(
        { model: "claude-sonnet-4-6" },
        [`event: content_block_delta\ndata: {"secret":"${sseCanary}"\n\n`],
      ).client.stream(baseRequest()),
    )
    expect(malformed).toHaveLength(1)
    expect(malformed[0]).toMatchObject({
      type: "error",
      error: { name: "SSEParseError", message: "malformed SSE chunk" },
    })
    expect(malformed[0].error.cause).toBeUndefined()
    assertNoSecret(malformed[0].error, sseCanary)
    assertNoSecret(malformed[0], sseCanary)

    const providerCanary = "sk-ant-canary-provider-error-5b20"
    const explicitError = await Array.fromAsync(
      makeClient(
        { model: "claude-sonnet-4-6" },
        [
          {
            type: "error",
            error: { type: "overloaded_error", message: `provider says ${providerCanary}` },
          },
        ],
      ).client.stream(baseRequest()),
    )
    expect(explicitError).toHaveLength(1)
    expect(explicitError[0]).toMatchObject({
      type: "error",
      error: {
        code: "SERVER",
        message: "Model service failed.",
        modelFailure: expect.objectContaining({
          code: "SERVER",
          reason: "unknown",
          providerCode: "overloaded_error",
        }),
      },
    })
    expect(explicitError[0].error.cause).toBeUndefined()
    assertNoSecret(explicitError[0].error, providerCanary)
    assertNoSecret(explicitError[0], providerCanary)

    const bodyCanary = "sk-ant-canary-body-read-3d4c"
    const broken = () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new Error(`upstream leaked Authorization: Bearer ${bodyCanary}`))
          },
        }),
        { status: 200 },
      )
    const readFailure = await Array.fromAsync(
      makeClient({ model: "claude-sonnet-4-6" }, async () => broken()).client.stream(
        baseRequest(),
      ),
    )
    expect(readFailure).toHaveLength(1)
    expect(readFailure[0]).toMatchObject({
      type: "error",
      error: {
        code: "TRANSPORT",
        message: "Model transport failed.",
        modelFailure: { code: "TRANSPORT", reason: "unknown" },
      },
    })
    expect(readFailure[0].error.cause).toBeUndefined()
    assertNoSecret(readFailure[0].error, bodyCanary)
    assertNoSecret(readFailure[0], bodyCanary)
  })

  it("reports fetch failure chains and aborts as safe errors without causes or caller reasons", async () => {
    const secret = "sk-ant-canary-transport-key-8e6b"
    const fetchFailure = await Array.fromAsync(
      makeClient(
        { model: "claude-sonnet-4-6" },
        async () => {
          throw Object.assign(
            new TypeError(`fetch failed Authorization: Bearer ${secret}`),
            {
              cause: Object.assign(
                new Error(`proxy log Authorization: Bearer ${secret}`),
                { code: "ECONNREFUSED" },
              ),
            },
          )
        },
      ).client.stream(baseRequest()),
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
    assertNoSecret(String(fetchFailure[0].error), secret)

    const upstreamAbort = await Array.fromAsync(
      makeClient(
        { model: "claude-sonnet-4-6" },
        async () => {
          throw Object.assign(new Error(`upstream abort ${secret}`), {
            name: "AbortError",
            cause: new Error(secret),
          })
        },
      ).client.stream(baseRequest()),
    )
    expect(upstreamAbort[0]).toMatchObject({
      type: "error",
      error: {
        name: "AbortError",
        code: "ABORTED",
        message: "anthropic request aborted by the caller",
      },
    })
    expect(upstreamAbort[0].error.cause).toBeUndefined()
    assertNoSecret(upstreamAbort[0].error, secret)
    assertNoSecret(upstreamAbort[0], secret)

    const controller = new AbortController()
    let fetchSignal
    const pendingFetch = makeClient(
      { model: "claude-sonnet-4-6" },
      async (_url, init) => {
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
      },
    ).client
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
      message: "anthropic request aborted by the caller",
    })
    expect(abortFailure.cause).toBeUndefined()
    assertNoSecret(abortFailure, secret)
    expect(fetchSignal.aborted).toBe(true)

    const preAborted = new AbortController()
    preAborted.abort(new Error(`pre-abort reason ${secret}`))
    const fetchSpy = vi.fn(async () => sseResponse([{ type: "message_stop" }]))
    const safeClient = api.createAnthropicClient(
      baseConfig({ model: "claude-sonnet-4-6", fetch: fetchSpy }),
    )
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
    expect(streamFailure).toMatchObject({
      name: "AbortError",
      code: "ABORTED",
    })
    expect(streamFailure.cause).toBeUndefined()
    assertNoSecret(streamFailure, secret)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("cancels pending readers and releases transport on abort, early exit, terminal frames and timeout", async () => {
    const encoder = new TextEncoder()
    const secret = "sk-ant-canary-pending-abort-4a0d"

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
    const pendingClient = api.createAnthropicClient({
      apiKey: secret,
      model: "claude-sonnet-4-6",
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
              { type: "content_block_start", index: 0, content_block: { type: "text", text: "first" } },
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
      { model: "claude-sonnet-4-6" },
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

    let terminalCancelled = 0
    const terminalBody = new ReadableStream({
      start(stream) {
        stream.enqueue(encoder.encode(sse([{ type: "message_stop" }])))
      },
      cancel() {
        terminalCancelled++
      },
    })
    const terminalClient = makeClient(
      { model: "claude-sonnet-4-6" },
      async () => new Response(terminalBody, { status: 200 }),
    ).client
    const terminalEvents = await Array.fromAsync(
      terminalClient.stream(baseRequest()),
    )
    expect(terminalEvents).toEqual([{ type: "end" }])
    expect(terminalCancelled).toBe(1)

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
      { model: "claude-sonnet-4-6" },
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
    const raw = api.createAnthropicClient({
      apiKey: "sk-ant-synthetic-runtime",
      model: "claude-sonnet-4-6",
      fetch: async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(init.body) })
        return sseResponse([
          usageStart({ input_tokens: 1, output_tokens: 1 }),
          { type: "content_block_start", index: 0, content_block: { type: "text", text: "ok" } },
          { type: "content_block_stop", index: 0 },
          ...terminalFrames("end_turn", { output_tokens: 1 }),
        ])
      },
    })
    const loose = await Array.fromAsync(
      raw.stream({ messages: [{ role: "user", content: "loose" }], tools: [], systemPrompt: "s" }),
    )
    expect(loose.map((event) => event.type)).toEqual(["usage", "text/chunk", "usage", "end"])
    expect(calls[0].body.messages).toEqual([{ role: "user", content: "loose" }])

    const minimal = await Array.fromAsync(raw.stream({}))
    expect(minimal.at(-1)).toEqual({ type: "end" })
    expect(calls[1].body).toMatchObject({
      system: "",
      messages: [],
      tools: [],
      stream: true,
      max_tokens: 128_000,
    })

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
    expect(prepared.validation.route).toBe("anthropic-messages")
    expect(await Array.fromAsync(prepared.stream())).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "end" })]),
    )
  })
})
