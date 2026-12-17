import { describe, expect, it } from "vitest"
import * as api from "@ih-neo/model-openai-responses"
import { SSEParseError, encodedProjectionDigest } from "@ih-neo/model-wire"
import {
  baseConfig,
  baseRequest,
  captureRequest,
  jsonSnapshot,
  loadVectors,
  makeClient,
  readTool,
  recordingFetch,
  sse,
  streamClient,
  textFrames,
  writeTool,
} from "./support.mjs"

const subscriptionAuth = async () => ({
  accessToken: "codex-access-synthetic",
  accountId: "account-123",
  authEpoch: "epoch-1",
})

function clientConfig(config, calls, frames) {
  const copy = { ...config, fetch: recordingFetch(frames, calls) }
  if (copy.codexSubscription) copy.resolveCodexAuth = subscriptionAuth
  return copy
}

async function runVector(vector) {
  const expected = vector.oracle
  const calls = []
  const client = api.createOpenAIClient(
    clientConfig(expected.config, calls, vector.response),
  )
  const prepared = await client.prepare(expected.request)
  const measured = {
    validation: prepared.validation,
    textOutput: prepared.textOutput,
    retryPolicy: prepared.retryPolicy,
    measurement: prepared.measurement,
  }
  const events = await Array.fromAsync(prepared.stream())
  const call = calls[0] ?? {}
  const actual = {
    config: expected.config,
    request: expected.request,
    url: call.url,
    method: call.method,
    headers: call.headers,
    redirect: call.redirect,
    serialized: call.serialized,
    body: call.body,
    events,
    ...measured,
  }
  const continuation = events.find((event) => event.type === "end")?.providerContinuation
  if (continuation) actual.providerContinuation = continuation
  const capped = prepared.withOutputCap(expected.capped.cap)
  const cappedEvents = await Array.fromAsync(capped.stream())
  const cappedCall = calls[1] ?? {}
  actual.capped = {
    cap: expected.capped.cap,
    url: cappedCall.url,
    method: cappedCall.method,
    headers: cappedCall.headers,
    redirect: cappedCall.redirect,
    serialized: cappedCall.serialized,
    body: cappedCall.body,
    events: cappedEvents,
    validation: capped.validation,
    textOutput: capped.textOutput,
    retryPolicy: capped.retryPolicy,
    measurement: capped.measurement,
  }
  const cappedContinuation = cappedEvents.find((event) => event.type === "end")
    ?.providerContinuation
  if (cappedContinuation) actual.capped.providerContinuation = cappedContinuation
  return { actual: jsonSnapshot(actual), calls, prepared, capped, events, cappedEvents }
}

describe("public helpers", () => {
  it("translates reasoning effort into the Responses reasoning envelope", () => {
    expect(api.translateReasoning("gpt-5.2", undefined)).toBeUndefined()
    expect(api.translateReasoning("gpt-5.2", "off")).toEqual({
      reasoning: { effort: "none" },
    })
    for (const effort of ["low", "medium", "high", "xhigh", "max"]) {
      expect(api.translateReasoning("any-model", effort)).toEqual({
        reasoning: { effort, summary: "auto" },
      })
    }
  })

  it("parses SSE frames, comments, multiline data, [DONE] and malformed payloads safely", () => {
    expect(
      api.parseSSE(
        [
          ": keep-alive",
          "event: response.output_text.delta",
          'data: {"type":"response.output_text.delta","delta":"hi"}',
          "",
          "data: [DONE]",
          "",
        ].join("\n"),
      ),
    ).toEqual([{ type: "response.output_text.delta", delta: "hi" }, { type: "[DONE]" }])
    expect(api.parseSSE('data: {"a":1}\r\n\r\ndata: {"b":2}\r\n\r\n')).toEqual([
      { a: 1 },
      { b: 2 },
    ])
    expect(api.parseSSE("data: [DONE]\n\n")).toEqual([{ type: "[DONE]" }])
    expect(api.parseSSE("data:   [DONE]\t\n\n")).toEqual([{ type: "[DONE]" }])
    for (const bad of [
      'data: {"type":"response.output_text.delta",\n\n',
      "data: first\ndata: second\n\n",
      "data: null\n\n",
      "data: []\n\n",
      "data: 42\n\n",
    ]) {
      let failure
      try {
        api.parseSSE(bad)
      } catch (error) {
        failure = error
      }
      expect(failure).toBeInstanceOf(SSEParseError)
      expect(failure.message).toBe("malformed SSE chunk")
      expect(failure.message).not.toContain("response.output_text")
    }
  })
})

describe("frozen legacy OpenAI Responses oracle vectors", () => {
  const vectors = loadVectors()
  const redactedProviderErrors = new Set(["providerStreamError", "bareStreamError"])
  for (const name of Object.keys(vectors)) {
    it(`matches the legacy gateway wire, stream and prepared evidence for ${name}`, async () => {
      const vector = vectors[name]
      const { actual, calls, prepared, capped } = await runVector(vector)
      if (redactedProviderErrors.has(name)) {
        const withoutRawError = (events) =>
          events.map((event) => (event.type === "error" ? { type: "error" } : event))
        const normalize = (value) => ({
          ...value,
          events: withoutRawError(value.events),
          capped: { ...value.capped, events: withoutRawError(value.capped.events) },
        })
        expect(normalize(actual)).toEqual(normalize(vector.oracle))
        for (const event of [...actual.events, ...actual.capped.events]) {
          if (event.type !== "error") continue
          expect(event.error.name).toBe("Error")
          expect(event.error.message).toBe(
            name === "providerStreamError"
              ? "Model service failed."
              : "Model request was rate limited.",
          )
          expect(event.error.code).toBe(name === "providerStreamError" ? "SERVER" : "RATE_LIMIT")
          expect(event.error.modelFailure.message).toBe(event.error.message)
          const serialized = JSON.stringify(event.error)
          expect(serialized).not.toContain("sk-synthetic-provider-secret")
          expect(serialized).not.toContain("sk-synthetic-bare-secret")
          expect(serialized).not.toContain("canary")
        }
      } else {
        expect(actual).toEqual(vector.oracle)
      }
      expect(calls).toHaveLength(2)
      expect(prepared.measurement.packet.bodyBytes).toBe(
        Buffer.byteLength(vector.oracle.serialized),
      )
      expect(prepared.measurement.payloadIdentity).toEqual({
        version: 2,
        kind: "http-json-body",
        id: encodedProjectionDigest("http-json-body", vector.oracle.serialized),
      })
      if (vector.oracle.capped.serialized !== undefined) {
        expect(capped.measurement.packet.bodyBytes).toBe(
          Buffer.byteLength(vector.oracle.capped.serialized),
        )
        expect(capped.measurement.payloadIdentity.id).toBe(
          encodedProjectionDigest("http-json-body", vector.oracle.capped.serialized),
        )
      }
    })
  }

  it("covers official, DeepSeek, xAI, custom and subscription routes plus stream/error variants", () => {
    const names = Object.keys(vectors)
    expect(names).toEqual(
      expect.arrayContaining([
        "officialText",
        "officialPromptCache",
        "officialCacheOff",
        "deepSeekResponses",
        "xaiResponses",
        "customVision",
        "textOnlyProjection",
        "toolsParallel",
        "multiTurnReplayOfficial",
        "toolImageOutput",
        "subscription",
        "providerStreamError",
        "bareStreamError",
        "httpAuthError",
        "httpRateLimitError",
        "malformedSse",
        "malformedToolArgs",
        "truncated",
        "refusedIncomplete",
        "refusedPartCompleted",
        "incompleteUnknown",
        "missingTerminal",
        "publicDoneMarker",
        "codexIncomplete",
        "codexDoneMarker",
        "usageInvalid",
      ]),
    )
  })
})

describe("request planning, routing and headers", () => {
  it("routes each documented Responses endpoint and applies the native redirect policy", async () => {
    const cases = [
      [{}, "https://api.openai.com/v1/responses", undefined],
      [{ baseUrl: "https://api.openai.com" }, "https://api.openai.com/v1/responses", undefined],
      [{ baseUrl: "https://api.openai.com/v1/" }, "https://api.openai.com/v1/responses", undefined],
      [{ baseUrl: "https://api.deepseek.com" }, "https://api.deepseek.com/v1/responses", "error"],
      [{ baseUrl: "https://api.deepseek.com/v1" }, "https://api.deepseek.com/v1/responses", "error"],
      [{ baseUrl: "https://api.x.ai" }, "https://api.x.ai/v1/responses", "error"],
      [{ baseUrl: "https://api.x.ai/v1/" }, "https://api.x.ai/v1/responses", "error"],
      [{ baseUrl: "https://us.api.x.ai" }, "https://us.api.x.ai/v1/responses", "error"],
      [{ baseUrl: "https://gateway.example.test" }, "https://gateway.example.test/v1/responses", undefined],
      [{ baseUrl: "https://gateway.example.test/v1/" }, "https://gateway.example.test/v1/responses", undefined],
      [
        { baseUrl: "https://chatgpt.com/backend-api/codex", codexSubscription: true },
        "https://chatgpt.com/backend-api/codex/responses",
        "error",
      ],
    ]
    for (const [config, url, redirect] of cases) {
      const calls = []
      const client = api.createOpenAIClient({
        ...baseConfig(),
        fetch: recordingFetch(textFrames(), calls),
        ...config,
        ...(config.codexSubscription ? { resolveCodexAuth: subscriptionAuth } : {}),
      })
      await streamClient(client, baseRequest())
      expect(calls).toHaveLength(1)
      expect(calls[0].url).toBe(url)
      expect(calls[0].redirect).toBe(redirect)
    }
    const calls = []
    const { client } = makeClient(
      { baseUrl: "https://gateway.example.test/v1" },
      textFrames(),
      calls,
    )
    await streamClient(
      client,
      baseRequest({
        messages: [
          { role: "user", content: "continue" },
          {
            role: "assistant",
            content: "prior",
            providerContinuation: {
              kind: "openai-responses",
              reasoningItems: [
                {
                  id: "rs_1",
                  type: "reasoning",
                  summary: [{ type: "summary_text", text: "prior thought" }],
                  encrypted_content: "enc-prior",
                  status: "completed",
                },
              ],
            },
          },
        ],
      }),
    )
    expect(calls[0].redirect).toBe("error")
  })

  it("merges configured headers case-insensitively under adapter-owned headers", async () => {
    const calls = []
    const { client } = makeClient(
      {
        apiKey: "sk-synthetic-header-key",
        headers: {
          authorization: "Bearer configured-must-not-win",
          "Content-Type": "text/plain",
          "X-Tenant": "alpha",
          "x-extra": "kept",
        },
      },
      textFrames(),
      calls,
    )
    await streamClient(client, baseRequest())
    const headers = calls[0].headers
    expect(headers.Authorization).toBe("Bearer sk-synthetic-header-key")
    expect(headers["Content-Type"]).toBe("application/json")
    expect(headers["x-tenant"]).toBe("alpha")
    expect(headers["x-extra"]).toBe("kept")
    expect(headers.authorization).toBeUndefined()
    expect(headers["content-type"]).toBeUndefined()
  })

  it("keeps options/request precedence for reasoning and output caps without mutating prepared handles", async () => {
    const calls = []
    const { client } = makeClient(
      {
        options: { reasoning: { effort: "low", summary: "detailed" }, max_output_tokens: 128, temperature: 0.4 },
      },
      textFrames(),
      calls,
    )
    const prepared = await client.prepare(
      baseRequest({ reasoningEffort: "high", maxOutputTokens: 400 }),
    )
    expect(prepared.measurement.output).toMatchObject({
      configuredCap: 400,
      effectiveCap: 400,
      minimumCap: 16,
      source: "request",
    })
    await Array.fromAsync(prepared.stream())
    expect(calls[0].body).toMatchObject({
      max_output_tokens: 400,
      temperature: 0.4,
      reasoning: { effort: "high", summary: "auto" },
    })
    const capped = prepared.withOutputCap(256)
    const reset = capped.withOutputCap(undefined)
    await Array.fromAsync(capped.stream())
    await Array.fromAsync(reset.stream())
    expect(calls[1].body.max_output_tokens).toBe(256)
    expect(calls[1].body.reasoning).toEqual({ effort: "high", summary: "auto" })
    expect(calls[2].body.max_output_tokens).toBe(128)
    expect(calls[2].body.reasoning).toEqual({ effort: "high", summary: "auto" })
    expect(prepared.measurement.output.configuredCap).toBe(400)
    expect(capped.measurement.output.configuredCap).toBe(256)
    expect(() => prepared.withOutputCap(15)).toThrow(
      expect.objectContaining({
        code: "INVALID_ARGUMENT",
        modelFailure: expect.objectContaining({ reason: "output-limit" }),
      }),
    )
  })

  it("uses request effort over configured reasoning and sends the translated envelope", async () => {
    const calls = []
    const { client } = makeClient(
      { options: { reasoning: { effort: "low" } } },
      textFrames(),
      calls,
    )
    await streamClient(client, baseRequest({ reasoningEffort: undefined }))
    expect(calls[0].body.reasoning).toEqual({ effort: "low" })
    await streamClient(client, baseRequest({ reasoningEffort: "off" }))
    expect(calls[1].body.reasoning).toEqual({ effort: "none" })
  })

  it("splits base developer instructions only for first-party models without explicit native bodies", async () => {
    const calls = []
    const { client } = makeClient(
      { model: "gpt-6.2-astra" },
      textFrames(),
      calls,
    )
    await streamClient(
      client,
      baseRequest({
        systemPrompt: "Base developer.\n\nTask tail.",
        baseInstructions: "Base developer.",
      }),
    )
    expect(calls[0].body.instructions).toBe("Task tail.")
    expect(calls[0].body.input[0]).toEqual({
      role: "developer",
      content: [{ type: "input_text", text: "Base developer." }],
    })
    await streamClient(
      client,
      baseRequest({
        systemPrompt: "Base developer.\n\nTask tail.",
        baseInstructions: "Base developer.",
        promptCache: { mode: "off" },
      }),
    )
    expect(calls[1].body.instructions).toBe("Base developer.\n\nTask tail.")
    expect(calls[1].body.input[0]).toEqual({ role: "user", content: "hello" })
    const nativeCalls = []
    const { client: nativeClient } = makeClient(
      { model: "gpt-6.2-sol", options: { instructions: "native instructions", input: "native input" } },
      textFrames(),
      nativeCalls,
    )
    await streamClient(
      nativeClient,
      baseRequest({
        systemPrompt: "Base developer.\n\nTask tail.",
        baseInstructions: "Base developer.",
      }),
    )
    expect(nativeCalls[0].body.instructions).toBe("native instructions")
    expect(nativeCalls[0].body.input).toBe("native input")
  })

  it("projects images to bounded text on text-only routes and keeps image bytes on vision routes", async () => {
    const request = baseRequest({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "look" },
            { type: "image", image: { mediaType: "image/png", dataBase64: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgljAAAABtAEyjrQGtAAAAAElFTkSuQmCC" } },
          ],
        },
      ],
    })
    const textCalls = []
    const { client: textClient } = makeClient({ inputModalities: ["text"] }, textFrames(), textCalls)
    await streamClient(textClient, request)
    expect(JSON.stringify(textCalls[0].body)).not.toContain("iVBORw0KGgo")
    expect(textCalls[0].body.input[0].content[1]).toMatchObject({
      type: "input_text",
      text: expect.stringContaining("[image omitted: model is text-only; base64:iVBORw0K]"),
    })
    const visionCalls = []
    const { client: visionClient } = makeClient(
      { inputModalities: ["text", "image"] },
      textFrames(),
      visionCalls,
    )
    const visionPrepared = await visionClient.prepare(request)
    await Array.fromAsync(visionPrepared.stream())
    expect(visionCalls[0].body.input[0].content[1]).toEqual({
      type: "input_image",
      image_url: expect.stringContaining("data:image/png;base64,"),
    })
    expect(visionPrepared.measurement.packet.inlineBinaryBytes).toBeGreaterThan(0)
    expect(visionPrepared.measurement.input.components.images.imageCount).toBe(1)
  })

  it("builds Codex subscription tools, include flags and cache metadata from the neutral request", async () => {
    const calls = []
    const client = api.createOpenAIClient(
      {
        ...baseConfig(),
        apiKey: "",
        codexSubscription: true,
        resolveCodexAuth: subscriptionAuth,
        fetch: recordingFetch(textFrames(), calls),
        model: "gpt-5.1-codex",
        options: {
          tool_choice: "required",
          parallel_tool_calls: false,
          store: true,
          include: ["reasoning.encrypted_content", "reasoning.encrypted_content"],
          max_output_tokens: 999,
          unknown_field: "dropped",
        },
      },
    )
    const prepared = await client.prepare(
      baseRequest({
        tools: [readTool, writeTool],
        requestScope: { sessionId: "session-tools", turnId: "turn-1" },
      }),
    )
    await Array.fromAsync(prepared.stream())
    const body = calls[0].body
    expect(body.tools).toEqual([
      {
        type: "namespace",
        name: "ih",
        description: "I-harness local tools",
        tools: [
          { type: "function", name: "read", description: "Read file", parameters: readTool.inputSchema },
          { type: "function", name: "write", description: "Write file", parameters: writeTool.inputSchema },
        ],
      },
    ])
    expect(body).toMatchObject({
      tool_choice: "required",
      parallel_tool_calls: false,
      store: false,
      stream: true,
      include: ["reasoning.encrypted_content"],
    })
    expect(body.max_output_tokens).toBeUndefined()
    expect(body.unknown_field).toBeUndefined()
    expect(body.prompt_cache_key).toMatch(/^ih_[0-9a-f]{48}$/)
    expect(prepared.measurement.output).toMatchObject({
      capSupport: "unsupported",
      configuredCap: 999,
      effectiveCap: undefined,
      minimumCap: 1,
      source: "route",
    })
    expect(prepared.validation).toMatchObject({
      route: "openai-responses-subscription",
      contract: "subscription-v1",
      status: "checked",
      coverage: "final-protocol",
      native: "absent",
    })
    expect(prepared.measurement.input.overriddenInputFields).toEqual([])
  })
})
