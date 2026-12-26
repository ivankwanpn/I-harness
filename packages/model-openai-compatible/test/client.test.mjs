import { describe, expect, it, vi } from "vitest"
import * as api from "@ih-neo/model-openai-compatible"
import { createWaitingGuard, encodedProjectionDigest } from "@ih-neo/model-wire"

const baseConfig = (overrides = {}) => ({
  apiKey: "sk-synthetic-client-key",
  baseUrl: "https://gateway.example.test/v1",
  model: "model-a",
  providerId: "route",
  ...overrides,
})
const baseRequest = (overrides = {}) => ({
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  systemPrompt: "system",
  ...overrides,
})
function sseResponse(frames, init) {
  const text = frames
    .map((frame) => (typeof frame === "string" ? frame : "data: " + JSON.stringify(frame) + "\n\n"))
    .join("")
  return new Response(text, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
    ...init,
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
function clientWith(responseOrFetch, config = {}) {
  const calls = []
  const fetch =
    typeof responseOrFetch === "function"
      ? async (url, init) => {
          calls.push({ url: String(url), init })
          return responseOrFetch(url, init)
        }
      : async (url, init) => {
          calls.push({ url: String(url), init })
          return typeof responseOrFetch === "function" ? responseOrFetch() : responseOrFetch
        }
  return { client: api.createOpenAICompatibleClient(baseConfig({ ...config, fetch })), calls }
}
async function streamClient(client, request = baseRequest()) {
  return Array.fromAsync(client.stream(request))
}

describe("Chat streaming fold", () => {
  it("streams reasoning before content, folded tool calls and trailing usage, ending after DONE", async () => {
    const { client, calls } = clientWith(
      sseResponse([
        { choices: [{ index: 1, delta: { content: "secondary" } }, { index: 0, delta: { reasoning_content: "why " } }] },
        { choices: [{ index: 0, delta: { content: "a" } }] },
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [
                  { index: 1, id: "call_b", type: "function", function: { name: "write", arguments: '{"v":2}' } },
                  { index: 0, id: "call_a", type: "function", function: { name: "read", arguments: '{"path":' } },
                ],
              },
            },
          ],
        },
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, function: { arguments: '"x"}' } }],
              },
            },
          ],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
        { choices: [], usage: { prompt_tokens: 9, completion_tokens: 4, prompt_cache_hit_tokens: 3 } },
        "data: [DONE]\n\n",
      ]),
      { promptCache: { mode: "automatic" } },
    )
    const request = baseRequest({ maxOutputTokens: 30 })
    const prepared = await client.prepare(request)
    const events = await Array.fromAsync(prepared.stream())
    expect(events).toEqual([
      { type: "reasoning", text: "why " },
      { type: "text/chunk", text: "a" },
      {
        type: "usage",
        usage: { inputTokens: 9, outputTokens: 4, cacheReadTokens: 3, inputTokenSemantics: "includes-cache" },
      },
      { type: "tool_call", call: { id: "call_a", name: "read", args: { path: "x" } } },
      { type: "tool_call", call: { id: "call_b", name: "write", args: { v: 2 } } },
      {
        type: "end",
        providerContinuation: {
          kind: "openai-compatible",
          model: "model-a",
          providerId: "route",
          reasoningContent: "why ",
        },
      },
    ])
    expect(calls).toHaveLength(1)
  })

  it.each([
    [
      "length",
      [{ index: 0, delta: { content: "x", reasoning_content: "r" }, finish_reason: "length" }],
      {
        truncated: true,
        providerContinuation: {
          kind: "openai-compatible",
          model: "model-a",
          providerId: "route",
          reasoningContent: "r",
        },
      },
    ],
    ["content filter", [{ index: 0, delta: { content: "x" }, finish_reason: "content_filter" }], { refused: true }],
    [
      "delta refusal",
      [
        { index: 0, delta: { refusal: "cannot help" } },
        { index: 0, delta: { content: "x" }, finish_reason: "stop" },
      ],
      { refused: true },
    ],
    [
      "null refusal",
      [
        { index: 0, delta: { refusal: null } },
        { index: 0, delta: { content: "x" }, finish_reason: "stop" },
      ],
      {},
    ],
  ])("records %s terminal flags without promoting refusal text", async (_name, choices, flags) => {
    const { client } = clientWith(
      sseResponse([...choices.map((choice) => ({ choices: [choice] })), "data: [DONE]\n\n"]),
    )
    const events = await streamClient(client)
    expect(events.at(-1)).toEqual({ type: "end", ...flags })
    expect(events.filter((event) => event.type === "text/chunk").map((event) => event.text)).toEqual(["x"])
    expect(events.some((event) => event.type === "tool_call")).toBe(false)
    expect(JSON.stringify(events)).not.toContain("cannot help")
  })

  it("fails insufficient system resources with its code and usage but no partial output", async () => {
    const { client } = clientWith(
      sseResponse([
        {
          choices: [
            {
              index: 0,
              delta: { content: "must not publish", reasoning_content: "secret thought" },
              finish_reason: "insufficient_system_resource",
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 0 },
        },
        "data: [DONE]\n\n",
      ]),
    )
    const events = await streamClient(client)
    expect(events).toEqual([
      { type: "usage", usage: { inputTokens: 5, outputTokens: 0, inputTokenSemantics: "includes-cache" } },
      {
        type: "error",
        error: expect.objectContaining({
          code: "insufficient_system_resource",
          message: "Provider stopped generation due to insufficient resources",
        }),
      },
    ])
  })

  it("reports an explicit stream error frame with usage and redacts provider text", async () => {
    const secret = "sk-canary-stream-secret-3b8d"
    const { client } = clientWith(
      sseResponse([
        {
          choices: [{ index: 0, delta: { content: "must not publish" } }],
          error: { message: `failed with ${secret}`, code: "server_error", type: "server_error" },
          usage: { prompt_tokens: 3, completion_tokens: 2 },
        },
        "data: [DONE]\n\n",
      ]),
    )
    const events = await streamClient(client)
    expect(events).toHaveLength(2)
    expect(events[0]).toEqual({
      type: "usage",
      usage: { inputTokens: 3, outputTokens: 2, inputTokenSemantics: "includes-cache" },
    })
    expect(events[1]).toMatchObject({
      type: "error",
      error: {
        code: "SERVER",
        message: "Model service failed.",
        modelFailure: { code: "SERVER", providerType: "server_error" },
      },
    })
    expect(events[1].error.cause).toBeUndefined()
    assertNoSecret(events[1].error, secret)
    assertNoSecret(events[1], secret)
    expect(events.some((event) => event.type === "text/chunk")).toBe(false)
  })

  it("treats error:null as non-error and processes the frame normally", async () => {
    const { client } = clientWith(
      sseResponse([
        { error: null, choices: [{ index: 0, delta: { content: "ok" } }] },
        { error: null, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      ]),
    )
    expect(await streamClient(client)).toEqual([
      { type: "text/chunk", text: "ok" },
      { type: "end" },
    ])
  })

  it.each([
    ["missing finish and DONE", [{ choices: [{ index: 0, delta: { content: "x" } }] }], "Chat stream closed before a finish reason or [DONE]"],
    ["malformed tool args", [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", type: "function", function: { name: "read", arguments: "{bad" } }] } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }, "data: [DONE]\n\n"], "openai-compatible malformed tool args"],
    ["missing tool identity", [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", type: "function", function: { name: "  ", arguments: "{}" } }] } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }], "openai-compatible malformed tool identity"],
    ["duplicate tool identity", [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "dup", type: "function", function: { name: "a", arguments: "{}" } }, { index: 1, id: "dup", type: "function", function: { name: "b", arguments: "{}" } }] } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }], "openai-compatible malformed tool identity"],
    ["tool_calls finish without calls", [{ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }, "data: [DONE]\n\n"], "openai-compatible malformed tool call"],
    ["unrecognized tool completion", [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", type: "function", function: { name: "read", arguments: "{}" } }] } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "content_filter" }] }, "data: [DONE]\n\n"], null],
    ["tool call after finish", [{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", type: "function", function: { name: "read", arguments: "{}" } }] } }] }, "data: [DONE]\n\n"], "openai-compatible malformed tool call"],
    ["non-function tool type", [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", type: "other", function: { name: "read", arguments: "{}" } }] } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }], "openai-compatible malformed tool call"],
    ["conflicting tool identity", [{ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "a", type: "function", function: { name: "read", arguments: "{}" } }] } }] }, { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "b", type: "function", function: { name: "write", arguments: "" } }] } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }], "openai-compatible malformed tool call"],
    ["non-array tool_calls", [{ choices: [{ index: 0, delta: { tool_calls: {} } }] }, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }], "openai-compatible malformed tool call"],
    ["conflicting finish reasons", [{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }, { choices: [{ index: 0, delta: {}, finish_reason: "length" }] }, "data: [DONE]\n\n"], null],
  ])("classifies malformed fold state: %s", async (_name, frames, message) => {
    const { client } = clientWith(sseResponse(frames))
    const events = await streamClient(client)
    if (message === null) {
      expect(events.at(-1)).toMatchObject({ type: "end" })
      return
    }
    expect(events.at(-1)).toMatchObject({
      type: "error",
      error: message === "Chat stream closed before a finish reason or [DONE]"
        ? { code: "TRANSPORT", message }
        : { code: "MALFORMED_RESPONSE", message },
    })
    if (message !== "Chat stream closed before a finish reason or [DONE]") {
      expect(events.some((event) => event.type === "tool_call")).toBe(false)
    }
  })

  it("publishes tools on a stop finish when the accumulated call is valid and allows missing ids", async () => {
    const { client } = clientWith(
      sseResponse([
        {
          choices: [
            {
              index: 0,
              delta: {
                tool_calls: [{ index: 0, type: "function", function: { name: "read", arguments: "{}" } }],
              },
            },
          ],
        },
        { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
      ]),
    )
    expect(await streamClient(client)).toEqual([
      { type: "tool_call", call: { name: "read", args: {} } },
      { type: "end" },
    ])
  })
})

describe("HTTP transport integration and prepared evidence", () => {
  it("requires host-injected fetch and never touches process-global fetch", async () => {
    const original = globalThis.fetch
    globalThis.fetch = () => {
      throw new Error("GLOBAL_FETCH_MUST_NOT_RUN")
    }
    try {
      expect(() => api.createOpenAICompatibleClient(baseConfig())).toThrow(
        "requires an injected fetch transport",
      )
      const injected = vi.fn(async () => sseResponse([{ choices: [{ index: 0, delta: { content: "host" }, finish_reason: "stop" }] }]))
      const client = api.createOpenAICompatibleClient(baseConfig({ fetch: injected }))
      expect(await streamClient(client).then((events) => events.find((event) => event.type === "text/chunk").text)).toBe("host")
      expect(injected).toHaveBeenCalledTimes(1)
      const [url, init] = injected.mock.calls[0]
      expect(url).toBe("https://gateway.example.test/v1/v1/chat/completions")
      expect(init.method).toBe("POST")
      expect(init.signal).toBeUndefined()
      expect(init.headers.Authorization).toBe("Bearer sk-synthetic-client-key")
    } finally {
      globalThis.fetch = original
    }
  })

  it("reports the exact prepared body, confirmation order and identity without leaking callbacks to fetch", async () => {
    const order = []
    const confirmations = []
    let capturedInit
    const fetch = async (_url, init) => {
      capturedInit = init
      return sseResponse([{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }])
    }
    const client = api.createOpenAICompatibleClient(
      baseConfig({
        fetch,
        executionIdentity: {
          version: 1,
          runtimeId: "runtime-a",
          bindingLifetimeId: "binding-a",
          authEpoch: "epoch-a",
          scope: "binding-credential",
          coldCompatible: false,
        },
        maxTokensField: "max_completion_tokens",
      }),
    )
    expect(client.executionIdentity).toEqual({
      version: 1,
      runtimeId: "runtime-a",
      bindingLifetimeId: "binding-a",
      authEpoch: "epoch-a",
      scope: "binding-credential",
      coldCompatible: false,
    })
    const messages = [{ role: "user", content: "original" }]
    const request = {
      messages,
      tools: [],
      systemPrompt: "system",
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
    expect(prepared.measurement.payloadIdentity.id).toMatch(/^[a-f0-9]{64}$/)
    expect(prepared.validation).toEqual({
      version: 1,
      route: "openai-compatible",
      contract: "chat-v1",
      status: "partial",
      coverage: "final-protocol",
      native: "absent",
      issues: [],
      gaps: ["limit-unverified"],
      omittedIssueCount: 0,
    })
    const events = await Array.fromAsync(prepared.stream())
    expect(events).toEqual([
      { type: "text/chunk", text: "ok" },
      { type: "end" },
    ])
    expect(capturedInit.body).toBe(
      '{"model":"model-a","messages":[{"role":"system","content":"system"},{"role":"user","content":"original"}],"tools":[],"stream":true,"stream_options":{"include_usage":true},"max_completion_tokens":10}',
    )
    expect(prepared.measurement.packet.bodyBytes).toBe(Buffer.byteLength(capturedInit.body))
    expect(prepared.measurement.payloadIdentity).toEqual({
      version: 2,
      kind: "http-json-body",
      id: encodedProjectionDigest("http-json-body", capturedInit.body),
    })
    expect(prepared.measurement.input.semanticIdentity.semanticId).toBe(prepared.measurement.projectionId)
    expect(order).toEqual(["confirm", "validate", "issue", "activity:response-start"])
    expect(confirmations).toHaveLength(1)
    expect(confirmations[0]).toMatchObject({
      version: 1,
      semanticId: prepared.measurement.input.semanticIdentity.semanticId,
      payloadId: prepared.measurement.payloadIdentity.id,
      payloadKind: "http-json-body",
      identity: {
        version: 1,
        runtimeId: "runtime-a",
        bindingLifetimeId: "binding-a",
        authEpoch: "epoch-a",
        scope: "binding-credential",
        coldCompatible: false,
      },
    })
    expect(capturedInit.headers.Authorization).toBe("Bearer sk-synthetic-client-key")
    expect(capturedInit.headers["Content-Type"]).toBe("application/json")
    expect(capturedInit.validateBeforeTransport).toBeUndefined()
    expect(capturedInit.confirmExecution).toBeUndefined()
    expect(capturedInit.onTransportIssue).toBeUndefined()
    expect(capturedInit.onStreamActivity).toBeUndefined()
  })

  it("stops before transport when validateBeforeTransport rejects and keeps failures out of retry classification", async () => {
    const fetch = vi.fn(async () => sseResponse([{ choices: [{ index: 0, delta: { content: "never" }, finish_reason: "stop" }] }]))
    const client = api.createOpenAICompatibleClient(baseConfig({ fetch }))
    const prepared = await client.prepare(
      baseRequest({
        validateBeforeTransport() {
          throw Object.assign(new Error("execution authority changed"), { code: "STALE_AUTHORITY" })
        },
      }),
    )
    await expect(Array.fromAsync(prepared.stream())).rejects.toMatchObject({
      code: "STALE_AUTHORITY",
    })
    expect(fetch).not.toHaveBeenCalled()
  })

  it("derives output caps with the route's max token field and validates real bodies", async () => {
    const bodies = []
    const client = api.createOpenAICompatibleClient(
      baseConfig({
        maxTokensField: "max_completion_tokens",
        options: { max_completion_tokens: 77 },
        fetch: async (_url, init) => {
          bodies.push(init.body)
          return sseResponse([{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }])
        },
      }),
    )
    const prepared = await client.prepare(baseRequest())
    expect(prepared.measurement.output).toMatchObject({
      configuredCap: 77,
      effectiveCap: 77,
      source: "route",
    })
    const capped = prepared.withOutputCap(12)
    expect(capped.measurement.output).toMatchObject({
      configuredCap: 12,
      effectiveCap: 12,
      minimumCap: 1,
      source: "request",
    })
    await Array.fromAsync(capped.stream())
    expect(JSON.parse(bodies[0]).max_completion_tokens).toBe(12)
    expect(JSON.parse(bodies[0]).max_tokens).toBeUndefined()
    expect(capped.measurement.packet.bodyBytes).toBe(Buffer.byteLength(bodies[0]))
    expect(capped.measurement.payloadIdentity.id).toBe(encodedProjectionDigest("http-json-body", bodies[0]))
    const reset = capped.withOutputCap(undefined)
    await Array.fromAsync(reset.stream())
    expect(JSON.parse(bodies[1]).max_completion_tokens).toBe(77)
    expect(JSON.parse(bodies[1]).max_tokens).toBeUndefined()
    expect(() => prepared.withOutputCap(0)).toThrow(
      expect.objectContaining({
        code: "INVALID_ARGUMENT",
        modelFailure: expect.objectContaining({ reason: "output-limit" }),
      }),
    )
  })

  it("classifies HTTP statuses, retry-after, capacity and callbacks without leaking error bodies", async () => {
    const secret = "sk-canary-secret-in-body-8e1a"
    for (const [status, headers, code, retryAfterAt] of [
      [429, { "retry-after": "2" }, "RATE_LIMIT", true],
      [500, {}, "SERVER", false],
      [503, {}, "SERVER", false],
      [401, {}, "AUTH", false],
      [403, {}, "AUTH", false],
      [402, {}, "QUOTA", false],
      [400, {}, "INVALID_ARGUMENT", false],
      [404, {}, "INVALID_ARGUMENT", false],
      [408, {}, "TIMEOUT", false],
    ]) {
      const hints = []
      const { client } = clientWith(
        new Response(JSON.stringify({ error: { message: `provider body ${secret}`, code: "unknown_thing" } }), {
          status,
          headers: { "content-type": "application/json", ...headers },
        }),
      )
      const events = await streamClient(
        client,
        baseRequest({ onTerminalResponse: (hint) => hints.push(hint) }),
      )
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        type: "error",
        error: { code, httpStatus: status, message: `openai-compatible request failed: ${status}` },
      })
      if (retryAfterAt) expect(typeof events[0].error.retryAfterAt).toBe("number")
      else expect(events[0].error.retryAfterAt).toBeUndefined()
      expect(events[0].error.cause).toBeUndefined()
      assertNoSecret(events[0].error, secret)
      assertNoSecret(events[0], secret)
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        expect(hints).toEqual([
          {
            code: status === 401 || status === 403 ? "AUTH" : status === 402 ? "QUOTA" : "INVALID_ARGUMENT",
            httpStatus: status,
          },
        ])
      } else {
        expect(hints).toEqual([])
      }
    }
    const capacity = await streamClient(
      clientWith(
        Response.json(
          { error: { code: "server_error", message: "Selected model is at capacity" } },
          { status: 500 },
        ),
      ).client,
    )
    expect(capacity[0].error).toMatchObject({
      code: "SERVER",
      capacityLimited: true,
      httpStatus: 500,
      message: "openai-compatible request failed: 500 (model is at capacity)",
    })
    const context = await streamClient(
      clientWith(
        Response.json(
          { error: { code: "context_length_exceeded", message: "too long" } },
          { status: 400 },
        ),
      ).client,
    )
    expect(context[0].error).toMatchObject({
      code: "CONTEXT_WINDOW_EXCEEDED",
      httpStatus: 400,
      modelFailure: {
        code: "CONTEXT_WINDOW_EXCEEDED",
        reason: "context-limit",
        providerCode: "context_length_exceeded",
      },
    })
  })

  it("reports transport failures as safe events and aborts as thrown cancellation", async () => {
    const secret = "sk-canary-transport-key-2a6f"
    const { client } = clientWith(async () => {
      throw Object.assign(new TypeError(`fetch failed Authorization: Bearer ${secret}`), {
        cause: Object.assign(new Error(`proxy log Authorization: Bearer ${secret}`), {
          code: "ECONNREFUSED",
        }),
      })
    })
    const events = await streamClient(client)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: "error",
      error: { code: "TRANSPORT", message: expect.stringContaining("gateway.example.test") },
    })
    expect(events[0].error.message).not.toContain("connect failed")
    expect(events[0].error.message).not.toContain(secret)
    expect(events[0].error.cause).toBeUndefined()
    assertNoSecret(events[0].error, secret)
    assertNoSecret(events[0], secret)
    assertNoSecret(String(events[0].error), secret)

    const controller = new AbortController()
    let fetchSignal
    const pendingClient = clientWith(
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
    const pending = streamClient(pendingClient, baseRequest({ signal: controller.signal }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    controller.abort(new Error(`caller abort reason ${secret}`))
    const abortFailure = await pending.then(
      () => null,
      (error) => error,
    )
    expect(abortFailure).toMatchObject({
      name: "AbortError",
      code: "ABORTED",
      message: "openai-compatible request aborted by the caller",
    })
    expect(abortFailure.cause).toBeUndefined()
    assertNoSecret(abortFailure, secret)
    expect(fetchSignal.aborted).toBe(true)

    const preAborted = new AbortController()
    preAborted.abort(new Error(`pre-abort reason ${secret}`))
    const abortClient = clientWith(sseResponse([{ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }])).client
    const prepareFailure = await abortClient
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
    const preAbortStream = await streamClient(abortClient, baseRequest({ signal: preAborted.signal })).then(
      () => null,
      (error) => error,
    )
    expect(preAbortStream).toMatchObject({
      name: "AbortError",
      code: "ABORTED",
    })
    expect(preAbortStream.cause).toBeUndefined()
    assertNoSecret(preAbortStream, secret)

    const callerAbort = clientWith(async () => {
      throw Object.assign(new Error(`upstream abort ${secret}`), {
        name: "AbortError",
        cause: new Error(secret),
      })
    }).client
    const callerAbortEvents = await streamClient(callerAbort)
    expect(callerAbortEvents[0]).toMatchObject({
      type: "error",
      error: { name: "AbortError", code: "ABORTED", message: "openai-compatible request aborted by the caller" },
    })
    expect(callerAbortEvents[0].error.cause).toBeUndefined()
    assertNoSecret(callerAbortEvents[0].error, secret)
    assertNoSecret(callerAbortEvents[0], secret)
  })

  it("reports malformed SSE as a stream error and cancels readers on early DONE", async () => {
    const canary = "sk-canary-malformed-sse-6d2a"
    const malformed = await streamClient(
      clientWith(sseResponse([`data: {"secret":"${canary}"\n\n`])).client,
    )
    expect(malformed).toEqual([
      { type: "error", error: expect.objectContaining({ name: "SSEParseError" }) },
    ])
    expect(malformed[0].error.message).toBe("malformed SSE chunk")
    expect(malformed[0].error.message).not.toContain(canary)
    expect(malformed[0].error.cause).toBeUndefined()
    assertNoSecret(malformed[0].error, canary)
    assertNoSecret(malformed[0], canary)

    let cancelled = 0
    const encoder = new TextEncoder()
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("data: [DONE]\n\n"))
        controller.enqueue(encoder.encode("data: never\n\n"))
        controller.close()
      },
      cancel() {
        cancelled++
      },
    })
    const { client } = clientWith(new Response(body, { status: 200 }))
    expect(await streamClient(client)).toEqual([
      { type: "error", error: expect.objectContaining({ code: "EMPTY_RESPONSE" }) },
    ])
    expect(cancelled).toBe(1)

    let consumerCancelled = 0
    const endless = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"choices":[{"index":0,"delta":{"content":"first"}}]}\n\n',
          ),
        )
        controller.enqueue(
          encoder.encode(
            'data: {"choices":[{"index":0,"delta":{"content":"second"}}]}\n\ndata: [DONE]\n\n',
          ),
        )
        controller.close()
      },
      cancel() {
        consumerCancelled++
      },
    })
    const early = clientWith(new Response(endless, { status: 200 })).client
    const prepared = await early.prepare(baseRequest())
    const received = []
    for await (const event of prepared.stream()) {
      received.push(event)
      break
    }
    expect(received).toEqual([{ type: "text/chunk", text: "first" }])
    expect(consumerCancelled).toBe(1)
  })

  it("normalizes raw response body read failures without copying messages or causes", async () => {
    const canary = "sk-canary-body-read-5a7c"
    const broken = () =>
      new ReadableStream({
        pull(controller) {
          controller.error(new Error(`upstream leaked Authorization: Bearer ${canary}`))
        },
      })
    const { client } = clientWith(new Response(broken(), { status: 200 }))
    const events = await streamClient(client)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: "error",
      error: {
        code: "TRANSPORT",
        message: "Model transport failed.",
        modelFailure: { code: "TRANSPORT", reason: "unknown" },
      },
    })
    expect(events[0].error.message).not.toContain(canary)
    expect(events[0].error.cause).toBeUndefined()
    assertNoSecret(events[0].error, canary)
    assertNoSecret(events[0], canary)
    assertNoSecret(String(events[0].error), canary)
  })

  it("normalizes broken non-2xx error bodies to safe status classifications", async () => {
    const canary = "sk-canary-broken-error-body-9f4b"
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
      const { client } = clientWith(response)
      const events = await streamClient(client)
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        type: "error",
        error: {
          code,
          httpStatus: status,
          message: `openai-compatible request failed: ${status}`,
        },
      })
      expect(events[0].error.cause).toBeUndefined()
      assertNoSecret(events[0].error, canary)
      assertNoSecret(events[0], canary)
      assertNoSecret(String(events[0].error), canary)
    }
  })

  it("cancels a pending response reader when the waiting guard times out", async () => {
    let cancelled = 0
    const body = new ReadableStream({
      pull() {
        return new Promise(() => {})
      },
      cancel() {
        cancelled++
      },
    })
    const raw = clientWith(new Response(body, { status: 200 })).client
    const client = createWaitingGuard(raw, { firstResponseMs: 25, progressMs: 25 })
    const events = []
    let failure
    try {
      for await (const event of client.stream(baseRequest())) events.push(event)
    } catch (error) {
      failure = error
    }
    expect(failure).toMatchObject({
      code: "TIMEOUT",
      phase: expect.stringMatching(/^(first-response|progress)$/),
    })
    expect(cancelled).toBe(1)
    expect(events.some((event) => event.type === "activity")).toBe(true)
  })
})
