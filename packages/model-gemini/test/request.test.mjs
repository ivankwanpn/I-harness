import { describe, expect, it } from "vitest"
import * as api from "@ih-neo/model-gemini"
import {
  SSEParseError,
  encodedProjectionDigest,
  resolvePromptCacheMode,
} from "@ih-neo/model-wire"
import {
  baseRequest,
  captureRequest,
  directCapture,
  jsonSnapshot,
  loadVectors,
  makePngBase64,
  normalizeCaptured,
  pngBase64,
  readTool,
  recordingFetch,
  sse,
  writeTool,
} from "./support.mjs"

const framesOk = [
  { candidates: [{ index: 0, content: { parts: [{ text: "ok" }] } }] },
  { candidates: [{ index: 0, finishReason: "STOP" }] },
]

async function runVector(vector) {
  const expected = vector.oracle
  const calls = []
  const client = api.createGeminiClient({
    ...expected.config,
    fetch: recordingFetch(vector.response, calls),
  })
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
  return { actual: jsonSnapshot(actual), calls, prepared, capped, events }
}

describe("public helpers", () => {
  it("builds the shared Gemini resource URL and strips the models/ resource prefix", () => {
    expect(api.geminiModelsURL()).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models",
    )
    expect(
      api.geminiModelsURL("https://generativelanguage.googleapis.com/"),
    ).toBe("https://generativelanguage.googleapis.com/v1beta/models")
    expect(api.geminiModelsURL("https://gateway.example.test/v1beta///")).toBe(
      "https://gateway.example.test/v1beta/models",
    )
    expect(api.geminiModelsURL("https://gateway.example.test/prefix")).toBe(
      "https://gateway.example.test/prefix/v1beta/models",
    )
    expect(() => api.geminiModelsURL("not a url")).toThrow(TypeError)
    expect(resolvePromptCacheMode({ mode: "automatic" }, { mode: "off" })).toBe("off")
  })

  it("translates generation-specific Gemini 3 levels and Gemini 2.5 budgets", () => {
    expect(api.translateReasoning("gemini-3.8-flash", undefined)).toBeUndefined()
    expect(api.translateReasoning("gemini-3.8-flash", "off")).toEqual({
      thinkingConfig: { thinkingLevel: "minimal" },
    })
    expect(api.translateReasoning("gemini-3.8-flash", "low")).toEqual({
      thinkingConfig: { thinkingLevel: "low" },
    })
    expect(api.translateReasoning("gemini-3.8-flash", "medium")).toEqual({
      thinkingConfig: { thinkingLevel: "medium" },
    })
    expect(api.translateReasoning("gemini-3.8-flash", "high")).toEqual({
      thinkingConfig: { thinkingLevel: "high" },
    })
    expect(api.translateReasoning("gemini-3.8-flash", "xhigh")).toEqual({
      thinkingConfig: { thinkingLevel: "high" },
    })
    expect(api.translateReasoning("gemini-3.8-flash", "max")).toEqual({
      thinkingConfig: { thinkingLevel: "high" },
    })
    expect(api.translateReasoning("gemini-3-pro", "medium")).toEqual({
      thinkingConfig: { thinkingLevel: "high" },
    })
    expect(api.translateReasoning("gemini-3.1-pro", "low")).toEqual({
      thinkingConfig: { thinkingLevel: "low" },
    })
    expect(() => api.translateReasoning("gemini-3-pro", "off")).toThrow(
      "gemini-3-pro cannot disable thinking",
    )
    expect(() => api.translateReasoning("gemini-2.5-pro", "off")).toThrow(
      "gemini-2.5-pro cannot disable thinking",
    )
    for (const [model, effort, budget] of [
      ["gemini-2.5-flash", "off", 0],
      ["gemini-2.5-flash", "low", 4096],
      ["gemini-2.5-flash", "medium", 8192],
      ["gemini-2.5-flash", "high", 16384],
      ["gemini-2.5-flash", "xhigh", 24576],
      ["gemini-2.5-flash", "max", 24576],
      ["gemini-2.5-pro", "xhigh", 24576],
      ["gemini-2.5-pro", "max", 32768],
    ]) {
      expect(api.translateReasoning(model, effort), `${model}:${effort}`).toEqual({
        thinkingConfig: { thinkingBudget: budget },
      })
    }
    expect(api.translateReasoning("other-model", "max")).toEqual({
      thinkingConfig: { thinkingLevel: "high" },
    })
  })

  it("parses Gemini SSE frames, events, DONE, bare JSON errors and malformed payloads safely", () => {
    const parsed = api.parseSSE(
      [
        ": keepalive",
        "data: {\"candidates\":[{\"index\":0}],",
        "data: \"usageMetadata\":{\"totalTokenCount\":1}}",
        "",
        "data: [DONE]",
        "",
        "data:   [DONE]   ",
        "",
      ].join("\r\n"),
    )
    expect(parsed).toEqual([
      { candidates: [{ index: 0 }], usageMetadata: { totalTokenCount: 1 } },
      { type: "[DONE]" },
      { type: "[DONE]" },
    ])
    expect(api.parseSSE(": comment only\n\n")).toEqual([])
    expect(api.parseSSE(' {"error":{"code":403}} ')).toEqual([
      { error: { code: 403 } },
    ])
    expect(api.parseSSE(' {"candidates":[]} ')).toEqual([])
    expect(api.parseSSE("event: error\ndata: {\"message\":\"boom\"}\n\n")).toEqual([
      { message: "boom", error: { message: "boom" } },
    ])
    expect(
      api.parseSSE('event: error\ndata: {"error":{"status":"INTERNAL"}}\n\n'),
    ).toEqual([{ error: { status: "INTERNAL" } }])
    expect(api.parseSSE('event: error\ndata: {"error":null}\n\n')).toEqual([
      { error: {} },
    ])
    expect(api.parseSSE("event: error\ndata: not-json\n\n")).toEqual([
      { error: {} },
    ])
    const secret = "sk-gemini-canary-sse-payload-7c2e"
    for (const broken of [
      `data: {"message":"${secret}"\n\n`,
      `data: ["${secret}"]\n\n`,
      `data: ${secret}\n\n`,
      `data: {"secret": }\n\n`,
    ]) {
      let failure
      try {
        api.parseSSE(broken)
      } catch (error) {
        failure = error
      }
      expect(failure).toBeInstanceOf(SSEParseError)
      expect(failure.message).toBe("malformed SSE chunk")
      expect(failure.message).not.toContain(secret)
      expect(failure.cause).toBeUndefined()
    }
  })
})

describe("frozen legacy Gemini oracle vectors", () => {
  const vectors = loadVectors()
  for (const name of Object.keys(vectors)) {
    it(`matches legacy URL, wire, stream, validation, projection and cap evidence for ${name}`, async () => {
      const vector = vectors[name]
      const { actual, calls, prepared, capped } = await runVector(vector)
      expect(actual).toEqual(vector.oracle)
      expect(calls).toHaveLength(2)
      expect(prepared.measurement.packet.bodyBytes).toBe(
        Buffer.byteLength(vector.oracle.serialized),
      )
      expect(prepared.measurement.payloadIdentity).toEqual({
        version: 2,
        kind: "http-json-body",
        id: encodedProjectionDigest("http-json-body", vector.oracle.serialized),
      })
      expect(capped.measurement.packet.bodyBytes).toBe(
        Buffer.byteLength(vector.oracle.capped.serialized),
      )
      expect(capped.measurement.payloadIdentity.id).toBe(
        encodedProjectionDigest("http-json-body", vector.oracle.capped.serialized),
      )
      expect(prepared.measurement.projectionId).toBe(
        prepared.measurement.input.inputFingerprint,
      )
    })
  }

  it("covers representative text, tools, vision, native replay, usage, errors and terminal flags", () => {
    const names = Object.keys(vectors)
    for (const name of [
      "textOfficial",
      "toolResponseOfficial",
      "nativeReplayOfficial",
      "aiVisionImage",
      "textOnlyProjection",
      "aliasGenerationCap",
      "usageInvalidAndPartial",
      "refusal",
      "truncated",
      "streamErrorFrame",
      "bareJsonError",
      "httpError",
      "malformedSse",
      "incompleteStream",
      "invalidFinish",
    ])
      expect(names, name).toContain(name)
    expect(vectors.nativeReplayOfficial.oracle.validation.native).toBe("preserved")
    expect(vectors.nativeReplayOfficial.oracle.measurement.packet.inlineBinaryBytes).toBeGreaterThan(0)
    expect(vectors.nativeReplayOfficial.oracle.measurement.packet.signatureBytes).toBeGreaterThan(0)
    expect(vectors.toolResponseOfficial.oracle.providerContinuation).toMatchObject({
      kind: "gemini",
      callSignatures: ["sig-read", "sig-write-args"],
      thoughtParts: [{ text: "Need both.", thoughtSignature: "sig-thought" }],
    })
    expect(vectors.toolResponseOfficial.oracle.providerContinuation).not.toHaveProperty(
      "contentOrder",
    )
    expect(vectors.nativeReplayOfficial.oracle.body.contents[1].parts).toEqual([
      { text: "Need both.", thought: true, thoughtSignature: "sig-thought" },
      {
        functionCall: { id: "call_read", name: "read", args: { path: "a.txt" } },
        thoughtSignature: "sig-read",
      },
      {
        functionCall: {
          id: "call_write",
          name: "write",
          args: { path: "b.txt", value: 2 },
        },
        thoughtSignature: "sig-write-args",
      },
      { text: "After tools.", thoughtSignature: "sig-after" },
    ])
    expect(vectors.textOfficial.oracle.measurement.output.reasoningBudget).toBe(1024)
    expect(vectors.textOnlyProjection.oracle.measurement.packet.inlineBinaryBytes).toBe(0)
    expect(vectors.aiVisionImage.oracle.measurement.packet.inlineBinaryBytes).toBeGreaterThan(0)
    expect(vectors.refusal.oracle.events.at(-1)).toEqual({ type: "end", refused: true })
    expect(vectors.truncated.oracle.events.at(-1)).toEqual({
      type: "end",
      truncated: true,
    })
  })
})

describe("request body and wire mapping", () => {
  it("omits generationConfig when neither route nor request asks for generation controls", async () => {
    const { body, calls } = await directCapture(
      { options: { temperature: 0.2 } },
      baseRequest(),
      framesOk,
    )
    expect(calls[0].url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    )
    expect(body).toEqual({
      contents: [{ role: "user", parts: [{ text: "hello" }] }],
      systemInstruction: { parts: [{ text: "You are concise." }] },
      temperature: 0.2,
    })
  })

  it("removes manual cachedContent only on explicit off and preserves it otherwise", async () => {
    const off = await directCapture(
      {
        promptCache: { mode: "automatic" },
        options: {
          cached_content: "projects/p/locations/l/cachedContents/alias",
          generationConfig: { temperature: 0.5 },
        },
      },
      baseRequest({ promptCache: { mode: "off" } }),
      framesOk,
    )
    expect(off.body).not.toHaveProperty("cachedContent")
    expect(off.body).not.toHaveProperty("cached_content")
    expect(off.prepared.validation.issues).toEqual([])
    expect(off.prepared.measurement.input.coverage).toBe("complete")

    const preserved = await directCapture(
      {
        options: {
          cached_content: "projects/p/locations/l/cachedContents/alias",
          generationConfig: { temperature: 0.5 },
        },
      },
      baseRequest(),
      framesOk,
    )
    expect(preserved.body.cached_content).toBe(
      "projects/p/locations/l/cachedContents/alias",
    )
    expect(preserved.body).not.toHaveProperty("cachedContent")
    expect(preserved.prepared.measurement.input.coverage).toBe("incomplete")
    expect(preserved.prepared.measurement.input.uncertainties).toContain(
      "external-cached-content",
    )
  })

  it("normalizes paths and encodes model resources safely", async () => {
    const { calls } = await directCapture(
      { baseUrl: "https://gateway.example.test/prefix///", model: "models/gemini-x/y" },
      baseRequest(),
      framesOk,
    )
    expect(calls[0].url).toBe(
      "https://gateway.example.test/prefix/v1beta/models/gemini-x%2Fy:streamGenerateContent?alt=sse",
    )
    expect(calls[0].redirect).toBe("error")
  })

  it("wraps tool results, sorts old-generation parallel results and preserves failure envelopes", async () => {
    const reverseTools = await directCapture(
      {
        systemPromptOverride: undefined,
        options: { generationConfig: { temperature: 0.1 } },
      },
      {
        systemPrompt: "",
        tools: [readTool, writeTool],
        messages: [
          { role: "user", content: "q" },
          {
            role: "assistant",
            content: "",
            toolCalls: [
              { id: "call_1", name: "read", args: { path: "a" } },
              { id: "call_2", name: "write", args: { path: "b", value: 2 } },
            ],
          },
          { role: "tool", toolCallId: "call_2", content: "plain output" },
          { role: "tool", toolCallId: "call_1", content: '{"ok":true}' },
        ],
      },
      framesOk,
    )
    expect(reverseTools.body.contents).toEqual([
      { role: "user", parts: [{ text: "q" }] },
      {
        role: "model",
        parts: [
          { functionCall: { id: "call_1", name: "read", args: { path: "a" } } },
          { functionCall: { id: "call_2", name: "write", args: { path: "b", value: 2 } } },
        ],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "call_1",
              name: "read",
              response: { ok: true },
            },
          },
          {
            functionResponse: {
              id: "call_2",
              name: "write",
              response: { output: "plain output" },
            },
          },
        ],
      },
    ])
    expect(reverseTools.prepared.validation.issues).toEqual([])

    const errors = await directCapture(
      {},
      {
        systemPrompt: "",
        tools: [readTool, writeTool],
        messages: [
          { role: "user", content: "q" },
          {
            role: "assistant",
            content: "",
            toolCalls: [
              { id: "call_1", name: "read", args: {} },
              { id: "call_2", name: "write", args: {} },
            ],
          },
          {
            role: "tool",
            toolCallId: "call_1",
            content: '{"detail":"bad"}',
            isError: true,
          },
          {
            role: "tool",
            toolCallId: "call_2",
            content: '{"error":"nested"}',
          },
        ],
      },
      framesOk,
    )
    expect(errors.body.contents[2].parts).toEqual([
      {
        functionResponse: {
          id: "call_1",
          name: "read",
          response: { error: { detail: "bad" } },
        },
      },
      {
        functionResponse: {
          id: "call_2",
          name: "write",
          response: { output: { error: "nested" } },
        },
      },
    ])
  })

  it("places old-generation tool images in a separate user message with a call label", async () => {
    const { body, prepared } = await directCapture(
      { inputModalities: ["text", "image"] },
      {
        systemPrompt: "",
        tools: [readTool],
        messages: [
          { role: "user", content: "open" },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "call_img", name: "read", args: { path: "a.png" } }],
          },
          {
            role: "tool",
            toolCallId: "call_img",
            content: [
              { type: "text", text: "read image" },
              { type: "image", image: { mediaType: "image/png", dataBase64: pngBase64 } },
            ],
          },
        ],
      },
      framesOk,
    )
    expect(body.contents).toEqual([
      { role: "user", parts: [{ text: "open" }] },
      {
        role: "model",
        parts: [{ functionCall: { id: "call_img", name: "read", args: { path: "a.png" } } }],
      },
      {
        role: "user",
        parts: [
          {
            functionResponse: {
              id: "call_img",
              name: "read",
              response: { output: "read image" },
            },
          },
        ],
      },
      {
        role: "user",
        parts: [
          { text: 'Images from tool call "call_img":' },
          { inlineData: { mimeType: "image/png", data: pngBase64 } },
        ],
      },
    ])
    expect(prepared.validation.issues).toEqual([])
    expect(prepared.measurement.packet.inlineBinaryBytes).toBeGreaterThan(0)
  })

  it("validates vision images, degrades invalid images with a bounded reference and leaves the source immutable", async () => {
    const good = makePngBase64(12, 34, 56)
    const original = [
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", image: { mediaType: "image/png", dataBase64: good } },
        ],
      },
    ]
    const vision = await directCapture(
      { inputModalities: ["text", "image"] },
      { systemPrompt: "", tools: [], messages: original },
      framesOk,
    )
    expect(vision.body.contents[0].parts[1]).toEqual({
      inlineData: { mimeType: "image/png", data: good },
    })
    expect(original[0].content[1]).toEqual({
      type: "image",
      image: { mediaType: "image/png", dataBase64: good },
    })

    const invalidBase64 = "bm90LWFuLWltYWdl"
    const invalidMessages = [
      {
        role: "user",
        content: [
          { type: "image", image: { mediaType: "image/png", dataBase64: invalidBase64 } },
        ],
      },
    ]
    const degraded = await directCapture(
      { inputModalities: ["text", "image"] },
      { systemPrompt: "", tools: [], messages: invalidMessages },
      framesOk,
    )
    expect(degraded.body.contents[0].parts[0]).toEqual({
      text: expect.stringMatching(
        /^\[Image unavailable: Invalid image: bytes do not match declared media type; reference [0-9a-f]{16}\. Original attachment is preserved in session history\. Re-read or regenerate the image\.\]$/,
      ),
    })
    expect(JSON.stringify(degraded.body)).not.toContain(invalidBase64)
    expect(invalidMessages[0].content[0].type).toBe("image")
  })

  it("replays valid native order and falls back to unsigned projections on provenance, binding or order mismatch", async () => {
    const vector = loadVectors().nativeReplayOfficial.oracle
    const baseMessages = vector.request.messages
    const toolCallOrder = (messages) =>
      messages.map((message) =>
        message.role === "assistant" || message.role === "model"
          ? message.parts.map((part) =>
              part.functionCall
                ? `tool:${part.functionCall.id ?? part.functionCall.name}`
                : part.text,
            )
          : message.parts.map((part) => part.functionResponse?.id ?? part.text),
      )
    const native = await directCapture(
      {
        apiKey: vector.config.apiKey,
        model: vector.config.model,
        providerId: vector.config.providerId,
        inputModalities: ["text", "image"],
      },
      vector.request,
      framesOk,
    )
    expect(toolCallOrder(native.body.contents)[1]).toEqual([
      "Need both.",
      "tool:call_read",
      "tool:call_write",
      "After tools.",
    ])
    expect(native.body.contents[1].parts[0].thoughtSignature).toBe("sig-thought")
    expect(native.body.contents[1].parts[1].thoughtSignature).toBe("sig-read")
    expect(native.body.contents[1].parts[2].thoughtSignature).toBe("sig-write-args")
    expect(native.body.contents[1].parts[3].thoughtSignature).toBe("sig-after")
    expect(native.prepared.validation.native).toBe("preserved")

    const changedProvider = structuredClone(vector.request)
    changedProvider.messages[1].providerContinuation.providerId = "other-route"
    const fallback = await directCapture(
      {
        apiKey: vector.config.apiKey,
        baseUrl: "https://gateway.example.test",
        model: vector.config.model,
        providerId: vector.config.providerId,
        inputModalities: ["text", "image"],
      },
      changedProvider,
      framesOk,
    )
    expect(fallback.body.contents[1].parts).toEqual([
      { functionCall: { id: "call_read", name: "read", args: { path: "a.txt" } } },
      {
        functionCall: {
          id: "call_write",
          name: "write",
          args: { path: "b.txt", value: 2 },
        },
      },
      { text: "After tools." },
    ])
    expect(fallback.prepared.validation.native).toBe("unverified")

    const changedArgs = structuredClone(vector.request)
    changedArgs.messages[1].toolCalls[0].args = { path: "changed" }
    const stale = await directCapture(
      {
        apiKey: vector.config.apiKey,
        baseUrl: "https://gateway.example.test",
        model: vector.config.model,
        providerId: vector.config.providerId,
        inputModalities: ["text", "image"],
      },
      changedArgs,
      framesOk,
    )
    expect(stale.body.contents[1].parts).toEqual([
      { text: "After tools." },
      { functionCall: { id: "call_read", name: "read", args: { path: "changed" } } },
      {
        functionCall: {
          id: "call_write",
          name: "write",
          args: { path: "b.txt", value: 2 },
        },
      },
    ])
    expect(stale.prepared.validation.native).toBe("unverified")

    const staleOrder = structuredClone(vector.request)
    staleOrder.messages[1].providerContinuation.partOrder = [
      { kind: "reasoning", index: 0 },
      { kind: "tool", index: 0 },
    ]
    const orderedFallback = await directCapture(
      {
        apiKey: vector.config.apiKey,
        baseUrl: "https://gateway.example.test",
        model: vector.config.model,
        providerId: vector.config.providerId,
        inputModalities: ["text", "image"],
      },
      staleOrder,
      framesOk,
    )
    expect(orderedFallback.body.contents[1].parts[0]).toEqual({ text: "After tools." })
    expect(orderedFallback.body.contents[1].parts).toHaveLength(3)
    expect(orderedFallback.prepared.validation.native).toBe("unverified")
  })
})
