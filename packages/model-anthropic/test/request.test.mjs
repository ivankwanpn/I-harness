import { describe, expect, it } from "vitest"
import * as api from "@ih-neo/model-anthropic"
import { SSEParseError, encodedProjectionDigest } from "@ih-neo/model-wire"
import {
  baseRequest,
  directCapture,
  fixtureFrames,
  loadVectors,
  pngBase64,
  readTool,
  recordingFetch,
  captureFull,
} from "./support.mjs"

const countKey = (value, key, seen = new Set(), found = []) => {
  if (!value || typeof value !== "object" || seen.has(value)) return found
  seen.add(value)
  for (const name of Object.keys(value)) {
    if (name === key) found.push(value[name])
    countKey(value[name], key, seen, found)
  }
  return found
}
const direct = directCapture

describe("public helpers", () => {
  it("translates adaptive and legacy reasoning generations with explicit off and unset", () => {
    expect(api.translateReasoning("claude-sonnet-4-6", undefined)).toBeUndefined()
    expect(api.translateReasoning("claude-sonnet-4-6", "off")).toBeUndefined()
    expect(api.translateReasoning("claude-sonnet-4-5", "off")).toBeUndefined()
    expect(api.translateReasoning("other-model", undefined)).toBeUndefined()
    for (const model of [
      "claude-sonnet-4-6",
      "claude-opus-4-6",
      "claude-opus-4-7",
      "claude-opus-4-8",
      "claude-sonnet-4.7",
      "claude-opus-4.9",
      "claude-opus-4-10",
      "claude-sonnet-4-6-20260101",
      "claude-sonnet-5",
      "claude-opus-5-5",
      "claude-sonnet-5-5",
    ]) {
      expect(api.translateReasoning(model, "low"), model).toEqual({
        thinking: { type: "adaptive" },
        output_config: { effort: "low" },
      })
      expect(api.translateReasoning(model, "max"), model).toEqual({
        thinking: { type: "adaptive" },
        output_config: { effort: "max" },
      })
    }
    for (const [model, effort, budget] of [
      ["claude-sonnet-4-5", "low", 2048],
      ["claude-sonnet-4-5", "medium", 8192],
      ["claude-haiku-4-5-20251001", "high", 16384],
      ["claude-sonnet-4-5-20250929", "xhigh", 32768],
      ["other-model", "medium", 8192],
    ]) {
      expect(api.translateReasoning(model, effort), `${model}:${effort}`).toEqual({
        thinking: { type: "enabled", budget_tokens: budget },
      })
    }
  })

  it("parses Anthropic SSE blocks, multiline data and DONE without exposing malformed text", () => {
    const parsed = api.parseSSE(
      [
        ": keepalive",
        "event: content_block_delta",
        'data: {"type":"content_block_delta",',
        'data: "index":0}',
        "",
        "event: ping",
        "",
        "data: [DONE]",
        "",
        "data:   [DONE]   ",
        "",
      ].join("\r\n"),
    )
    expect(parsed).toEqual([
      { type: "content_block_delta", index: 0 },
      { type: "[DONE]" },
      { type: "[DONE]" },
    ])
    expect(api.parseSSE(": comment only\n\n")).toEqual([])
    const secret = "sk-ant-canary-sse-payload-7c2e"
    for (const broken of [
      `data: {"message":"${secret}"\n\n`,
      `data: ["${secret}"\n\n`,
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

describe("frozen legacy Anthropic oracle vectors", () => {
  for (const [name, key] of [
    ["adaptivePromptCache", "adaptivePromptCache"],
    ["nativeReplay", "nativeReplay"],
    ["manualReorderedTools", "manualReorderedTools"],
    ["manualReplay", "manualReplay"],
  ]) {
    it(`matches legacy URL, headers, serialized body, events, validation and measurement for ${name}`, async () => {
      const expected = loadVectors()[key]
      const calls = []
      const client = api.createAnthropicClient({
        ...expected.config,
        fetch: recordingFetch(fixtureFrames[name], calls),
      })
      const prepared = await client.prepare(expected.request)
      expect(calls).toHaveLength(0)
      const events = await Array.fromAsync(prepared.stream())
      const capped = prepared.withOutputCap(12000)
      expect(calls).toHaveLength(1)
      expect(calls[0].url).toBe(expected.url)
      expect(calls[0].method).toBe("POST")
      expect(calls[0].headers).toEqual(expected.headers)
      expect(calls[0].serialized).toBe(expected.serialized)
      expect(calls[0].body).toEqual(expected.body)
      expect(JSON.parse(JSON.stringify(events))).toEqual(expected.events)
      expect(JSON.parse(JSON.stringify(prepared.validation))).toEqual(expected.validation)
      expect(JSON.parse(JSON.stringify(prepared.textOutput))).toEqual(expected.textOutput)
      expect(JSON.parse(JSON.stringify(prepared.retryPolicy))).toEqual(expected.retryPolicy)
      expect(JSON.parse(JSON.stringify(prepared.measurement))).toEqual(expected.measurement)
      expect(JSON.parse(JSON.stringify(capped.validation))).toEqual(expected.capped.validation)
      expect(JSON.parse(JSON.stringify(capped.measurement))).toEqual(expected.capped.measurement)
      expect(prepared.measurement.packet.bodyBytes).toBe(
        Buffer.byteLength(expected.serialized),
      )
      expect(prepared.measurement.payloadIdentity.id).toBe(
        encodedProjectionDigest("http-json-body", expected.serialized),
      )
    })
  }

  it("replays native thinking in the recorded order and projects tool-result images", () => {
    const vectors = loadVectors()
    const replay = vectors.nativeReplay.request
    const assistant = replay.messages[1]
    expect(assistant.thinkingBlocks).toEqual([
      { type: "thinking", thinking: "Let me check.", signature: "sig_new_1" },
    ])
    expect(assistant.providerContinuation.contentOrder).toEqual([
      { kind: "reasoning", index: 0 },
      { kind: "tool", index: 0 },
      { kind: "text", text: "Hello world" },
    ])
    expect(assistant.providerContinuation.producerWitness).toMatchObject({
      mode: "adaptive",
      interleavedBeta: false,
    })
    expect(assistant.providerContinuation.producerWitness).not.toHaveProperty(
      "budgetTokens",
    )
    const resultContent =
      vectors.nativeReplay.body.messages[2].content[0].content
    expect(resultContent).toEqual([
      { type: "text", text: "file body" },
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: pngBase64 },
      },
    ])
    expect(vectors.nativeReplay.validation.native).toBe("preserved")
    expect(vectors.manualReplay.body.messages[1].content).toEqual([
      { type: "redacted_thinking", data: "opaque-redacted" },
      { type: "tool_use", id: "toolu_b", name: "read", input: { path: "d.txt" } },
      {
        type: "tool_use",
        id: "toolu_a",
        name: "write",
        input: { path: "c.txt", value: 2 },
      },
      { type: "text", text: "after tools" },
    ])
  })
})

describe("request body and wire mapping", () => {
  it("merges route options under adapter-owned fields and configured headers under owned headers", async () => {
    const { calls, body, prepared } = await direct(
      {
        apiKey: "sk-ant-synthetic-options",
        baseUrl: "https://gateway.example.test/prefix",
        model: "claude-sonnet-4-5",
        providerId: "route",
        options: {
          model: "must-not-win",
          system: "must-not-win",
          messages: [],
          tools: [],
          stream: false,
          temperature: 0.4,
          top_p: 0.9,
          top_k: 10,
          metadata: { user_id: "user_abc" },
          max_tokens: 5000,
          stop_sequences: ["END"],
          service_tier: "auto",
          output_config: { effort: "low" },
          tool_choice: { type: "auto", disable_parallel_tool_use: true },
          thinking: { type: "disabled" },
        },
        headers: {
          "X-Custom": "yes",
          "x-api-key": "must-not-win",
          "anthropic-version": "1999-01-01",
          "content-type": "text/plain",
        },
      },
      baseRequest({ tools: [readTool] }),
    )
    expect(calls[0].url).toBe("https://gateway.example.test/prefix/v1/messages")
    expect(calls[0].headers).toEqual({
      "x-custom": "yes",
      "Content-Type": "application/json",
      "x-api-key": "sk-ant-synthetic-options",
      "anthropic-version": "2023-06-01",
    })
    expect(body).toEqual({
      temperature: 0.4,
      top_p: 0.9,
      top_k: 10,
      metadata: { user_id: "user_abc" },
      stop_sequences: ["END"],
      service_tier: "auto",
      output_config: { effort: "low" },
      tool_choice: { type: "auto", disable_parallel_tool_use: true },
      thinking: { type: "disabled" },
      model: "claude-sonnet-4-5",
      system: "You are concise.",
      messages: [{ role: "user", content: "hello" }],
      tools: [
        {
          name: "read",
          description: "Read file",
          input_schema: {
            type: "object",
            properties: { path: { type: "string" } },
          },
        },
      ],
      stream: true,
      max_tokens: 5000,
    })
    expect(prepared.validation).toMatchObject({
      status: "partial",
      gaps: ["limit-unverified", "protocol-contract-unavailable"],
      issues: [],
    })
    expect(prepared.measurement.output).toMatchObject({
      capSupport: "supported",
      configuredCap: 5000,
      effectiveCap: 5000,
      minimumCap: 1,
      source: "route",
    })
  })

  it("uses the official endpoint by default and resolves the max_tokens chain", async () => {
    const capture = async (config, request) => {
      const calls = []
      const client = api.createAnthropicClient({
        apiKey: "sk-ant-synthetic-chain",
        model: "claude-sonnet-4-5",
        fetch: recordingFetch([{ type: "message_stop" }], calls),
        ...config,
      })
      const prepared = await client.prepare(request)
      await Array.fromAsync(prepared.stream())
      return { call: calls[0], prepared }
    }
    const fallback = await capture({}, baseRequest())
    expect(fallback.call.url).toBe("https://api.anthropic.com/v1/messages")
    expect(fallback.call.body.max_tokens).toBe(128_000)
    expect(fallback.prepared.measurement.output).toMatchObject({
      capSupport: "supported",
      configuredCap: undefined,
      effectiveCap: 128_000,
      minimumCap: 1,
      source: "adapter-default",
    })
    expect(fallback.prepared.measurement.output.reasoningBudget).toBeUndefined()

    const route = await capture({ options: { max_tokens: 3000 } }, baseRequest())
    expect(route.call.body.max_tokens).toBe(3000)
    expect(route.prepared.measurement.output).toMatchObject({
      configuredCap: 3000,
      effectiveCap: 3000,
      source: "route",
    })

    const request = await capture(
      { options: { max_tokens: 3000 } },
      baseRequest({ maxOutputTokens: 900 }),
    )
    expect(request.call.body.max_tokens).toBe(900)
    expect(request.prepared.measurement.output).toMatchObject({
      configuredCap: 900,
      effectiveCap: 900,
      source: "request",
    })
  })

  it("builds adaptive and manual thinking bodies and clamps managed budgets", async () => {
    const adaptive = await direct(
      { model: "claude-sonnet-4-6" },
      baseRequest({ reasoningEffort: "high", maxOutputTokens: 2048, tools: [readTool] }),
    )
    expect(adaptive.body.thinking).toEqual({ type: "adaptive" })
    expect(adaptive.body.output_config).toEqual({ effort: "high" })
    expect(adaptive.body.max_tokens).toBe(2048)
    expect(adaptive.prepared.measurement.output).toMatchObject({
      configuredCap: 2048,
      effectiveCap: 2048,
      minimumCap: 1,
      source: "request",
    })
    expect(adaptive.prepared.validation).toMatchObject({
      status: "partial",
      native: "absent",
      gaps: ["limit-unverified"],
    })

    const manual = await direct(
      { model: "claude-sonnet-4-5" },
      baseRequest({ reasoningEffort: "medium", maxOutputTokens: 4096, tools: [readTool] }),
    )
    expect(manual.body.thinking).toEqual({ type: "enabled", budget_tokens: 4095 })
    expect(manual.body.output_config).toBeUndefined()
    expect(manual.prepared.measurement.output).toEqual({
      capSupport: "supported",
      configuredCap: 4096,
      effectiveCap: 4096,
      minimumCap: 1025,
      reasoningBudget: 4095,
      source: "request",
    })
    expect(manual.prepared.validation).toMatchObject({
      status: "partial",
      issues: [],
    })

    const manualRoute = {
      model: "claude-sonnet-4-5",
      options: { thinking: { type: "enabled", budget_tokens: 1024 }, max_tokens: 2000 },
    }
    const plain = await direct(manualRoute, baseRequest())
    expect(plain.body.thinking).toEqual({ type: "enabled", budget_tokens: 1024 })
    expect(plain.prepared.measurement.output).toEqual({
      capSupport: "supported",
      configuredCap: 2000,
      effectiveCap: 2000,
      minimumCap: 1025,
      reasoningBudget: 1024,
      source: "route",
    })
    const interleaved = await direct(
      { ...manualRoute, headers: { "Anthropic-Beta": "interleaved-thinking-2025-05-14" } },
      baseRequest(),
    )
    expect(interleaved.prepared.measurement.output).toMatchObject({
      configuredCap: 2000,
      effectiveCap: 2000,
      minimumCap: 1,
      reasoningBudget: 1024,
      source: "route",
    })
    expect(interleaved.prepared.validation).toMatchObject({ status: "partial", issues: [] })
  })

  it("omits thinking for off and unset effort", async () => {
    for (const [model, reasoningEffort] of [
      ["claude-sonnet-4-6", "off"],
      ["claude-sonnet-4-5", "off"],
      ["claude-sonnet-4-6", undefined],
      ["claude-sonnet-4-5", undefined],
    ]) {
      const { body } = await direct(
        { model },
        baseRequest({ ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }),
      )
      expect(body).not.toHaveProperty("thinking")
      expect(body).not.toHaveProperty("output_config")
    }
  })

  it("applies prompt cache modes, retention, slot limits and removes markers for off", async () => {
    const autoConfig = {
      model: "claude-sonnet-4-5",
      promptCache: { mode: "automatic", retention: "1h" },
    }
    const cacheRequest = baseRequest({
      systemPrompt: "Cached system.",
      tools: [readTool],
      messages: [{ role: "user", content: [{ type: "text", text: "tail" }] }],
      maxOutputTokens: 1000,
    })
    const automatic = await direct(autoConfig, cacheRequest)
    const marker = { type: "ephemeral", ttl: "1h" }
    const markers = countKey(automatic.body, "cache_control")
    expect(markers).toEqual([marker, marker, marker])
    expect(automatic.body.system).toEqual([
      { type: "text", text: "Cached system.", cache_control: marker },
    ])
    expect(automatic.body.tools[0].cache_control).toEqual(marker)
    expect(automatic.body.messages[0].content[0].cache_control).toEqual(marker)
    expect(automatic.prepared.measurement.packet.cacheMetadataBytes).toBe(
      3 * Buffer.byteLength(JSON.stringify(marker)),
    )
    expect(automatic.prepared.validation).toMatchObject({ status: "partial", issues: [] })

    const disabled = await direct(
      { ...autoConfig, promptCache: { mode: "automatic", retention: "1h" } },
      { ...cacheRequest, promptCache: { mode: "off" } },
    )
    expect(countKey(disabled.body, "cache_control")).toEqual([])
    expect(disabled.prepared.measurement.projectionId).toBe(
      automatic.prepared.measurement.projectionId,
    )
    expect(disabled.prepared.measurement.payloadIdentity.id).not.toBe(
      automatic.prepared.measurement.payloadIdentity.id,
    )
    expect(disabled.prepared.measurement.packet.cacheMetadataBytes).toBe(0)
    expect(disabled.prepared.measurement.input.inputFingerprint).toBe(
      automatic.prepared.measurement.input.inputFingerprint,
    )

    const manual = await direct(
      {
        model: "claude-sonnet-4-5",
        promptCache: { mode: "automatic", retention: "1h" },
        options: { cache_control: { type: "ephemeral", ttl: "5m" } },
      },
      cacheRequest,
    )
    const manualMarker = { type: "ephemeral", ttl: "5m" }
    expect(manual.body.cache_control).toEqual(manualMarker)
    expect(countKey(manual.body, "cache_control")).toEqual([
      manualMarker,
      manualMarker,
      manualMarker,
      manualMarker,
    ])
    expect(manual.prepared.measurement.packet.cacheMetadataBytes).toBe(
      4 * Buffer.byteLength(JSON.stringify(manualMarker)),
    )

    const toolsLoop = await direct(
      {
        model: "claude-sonnet-4-5",
        promptCache: { mode: "automatic", retention: "5m" },
      },
      baseRequest({
        systemPrompt: "",
        tools: [],
        messages: [
          { role: "user", content: "question" },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "call_1", name: "read", args: { path: "a" } }],
          },
          { role: "tool", toolCallId: "call_1", content: "result text" },
        ],
      }),
    )
    expect(toolsLoop.body.messages.at(-1)).toEqual({
      role: "user",
      content: [
        {
          type: "tool_result",
          tool_use_id: "call_1",
          content: "result text",
          cache_control: { type: "ephemeral", ttl: "5m" },
        },
      ],
    })
    expect(toolsLoop.prepared.measurement.packet.cacheMetadataBytes).toBe(
      Buffer.byteLength(JSON.stringify({ type: "ephemeral", ttl: "5m" })),
    )
    expect(toolsLoop.prepared.validation).toMatchObject({ status: "partial", issues: [] })

    const cleared = await direct(
      {
        model: "claude-sonnet-4-5",
        promptCache: { mode: "off" },
        options: { cache_control: { type: "ephemeral", ttl: "1h" } },
      },
      baseRequest({ promptCache: { mode: "default" } }),
    )
    expect(countKey(cleared.body, "cache_control")).toEqual([])

    const kept = await direct(
      {
        model: "claude-sonnet-4-5",
        options: { cache_control: { type: "ephemeral" } },
      },
      baseRequest({ promptCache: { mode: "default" } }),
    )
    expect(kept.body.cache_control).toEqual({ type: "ephemeral" })
  })

  it("projects images for vision and text-only routes and replaces invalid vision images", async () => {
    const visionRequest = baseRequest({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "see" },
            { type: "image", image: { mediaType: "image/png", dataBase64: pngBase64 } },
          ],
        },
      ],
    })
    const vision = await direct(
      { model: "claude-sonnet-4-6", inputModalities: ["text", "image"] },
      visionRequest,
    )
    expect(vision.body.messages[0].content).toEqual([
      { type: "text", text: "see" },
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: pngBase64 },
      },
    ])
    expect(vision.prepared.measurement.input.components.images).toMatchObject({
      imageCount: 1,
      binaryBytes: Buffer.byteLength(pngBase64, "base64"),
    })
    expect(vision.prepared.measurement.input.uncertainties).toContain("image-token-cost")
    expect(vision.prepared.measurement.input.coverage).toBe("complete")
    expect(vision.prepared.measurement.packet.inlineBinaryBytes).toBe(
      Buffer.byteLength(pngBase64, "base64"),
    )
    expect(vision.prepared.validation).toMatchObject({ status: "partial", issues: [] })

    const textOnly = await direct(
      { model: "claude-sonnet-4-6", inputModalities: ["text"] },
      visionRequest,
    )
    expect(textOnly.body.messages[0].content).toEqual([
      { type: "text", text: "see" },
      {
        type: "text",
        text: `[image omitted: model is text-only; base64:${pngBase64.slice(0, 8)}]`,
      },
    ])
    expect(textOnly.serialized).not.toContain(pngBase64)
    expect(textOnly.prepared.measurement.input.components.images).toMatchObject({
      imageCount: 0,
      binaryBytes: 0,
    })
    expect(textOnly.prepared.measurement.packet.inlineBinaryBytes).toBe(0)
    expect(textOnly.prepared.validation).toMatchObject({ status: "partial", issues: [] })

    const masked = await direct(
      { model: "claude-sonnet-4-6", inputModalities: ["text"] },
      baseRequest({
        messages: [
          { role: "user", content: "use tool" },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "call_1", name: "read", args: {} }],
          },
          {
            role: "tool",
            toolCallId: "call_1",
            content: `prefix {"dataBase64":"${pngBase64}"} suffix`,
          },
        ],
        tools: [readTool],
      }),
    )
    expect(masked.body.messages[2].content[0].content).toBe(
      `prefix {"dataBase64":"[image omitted: base64:${pngBase64.slice(0, 8)}]"} suffix`,
    )
    expect(masked.serialized).not.toContain(pngBase64)

    const invalidRequest = baseRequest({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "bad" },
            {
              type: "image",
              image: { mediaType: "image/png", dataBase64: "c2VjcmV0LXNlY3JldA==" },
            },
          ],
        },
      ],
    })
    const invalid = await direct(
      { model: "claude-sonnet-4-6", inputModalities: ["text", "image"] },
      invalidRequest,
    )
    expect(invalid.body.messages[0].content[1].type).toBe("text")
    expect(invalid.body.messages[0].content[1].text).toMatch(
      /^\[Image unavailable: .*reference [0-9a-f]{16}\. Original attachment is preserved in session history\. Re-read or regenerate the image\.\]$/,
    )
    expect(invalidRequest.messages[0].content[1]).toEqual({
      type: "image",
      image: { mediaType: "image/png", dataBase64: "c2VjcmV0LXNlY3JldA==" },
    })
    expect(invalid.prepared.measurement.input.components.images.imageCount).toBe(0)
    expect(invalid.prepared.validation).toMatchObject({ status: "partial", issues: [] })
  })

  it("groups tool results, keeps tool-result images and maps assistant history", async () => {
    const { body, prepared } = await direct(
      { model: "claude-sonnet-4-6", inputModalities: ["text", "image"] },
      baseRequest({
        systemPrompt: "S",
        tools: [readTool],
        messages: [
          { role: "user", content: "run" },
          {
            role: "assistant",
            content: "",
            toolCalls: [
              { id: "c1", name: "read", args: { path: "a" } },
              { id: "c2", name: "read", args: { path: "b" } },
            ],
          },
          { role: "tool", toolCallId: "c1", content: "one" },
          {
            role: "tool",
            toolCallId: "c2",
            content: [
              { type: "text", text: "two" },
              { type: "image", image: { mediaType: "image/png", dataBase64: pngBase64 } },
            ],
            isError: true,
          },
          { role: "user", content: "next" },
        ],
      }),
    )
    expect(body.messages).toEqual([
      { role: "user", content: "run" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "c1", name: "read", input: { path: "a" } },
          { type: "tool_use", id: "c2", name: "read", input: { path: "b" } },
        ],
      },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "c1", content: "one" },
          {
            type: "tool_result",
            tool_use_id: "c2",
            content: [
              { type: "text", text: "two" },
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: pngBase64 },
              },
            ],
            is_error: true,
          },
        ],
      },
      { role: "user", content: "next" },
    ])
    expect(prepared.validation).toMatchObject({ status: "partial", issues: [] })
  })

  it("counts thinking, redacted blocks and signatures from assistant history", async () => {
    const { body, prepared } = await direct(
      { model: "claude-sonnet-4-5" },
      baseRequest({
        tools: [readTool],
        messages: [
          { role: "user", content: "q" },
          {
            role: "assistant",
            content: "Visible",
            thinkingBlocks: [
              { type: "thinking", thinking: "reasoned", signature: "sig_abc" },
              { type: "redacted_thinking", data: "opaque_payload" },
            ],
            toolCalls: [{ id: "c1", name: "read", args: { path: "a" } }],
          },
          { role: "tool", toolCallId: "c1", content: "result" },
        ],
      }),
    )
    expect(body.messages[1]).toEqual({
      role: "assistant",
      content: [
        { type: "thinking", thinking: "reasoned", signature: "sig_abc" },
        { type: "redacted_thinking", data: "opaque_payload" },
        { type: "text", text: "Visible" },
        { type: "tool_use", id: "c1", name: "read", input: { path: "a" } },
      ],
    })
    expect(prepared.validation).toMatchObject({
      status: "partial",
      native: "unverified",
      issues: [],
    })
    expect(prepared.validation.gaps).toEqual(
      expect.arrayContaining(["native-origin-unknown", "limit-unverified"]),
    )
    const components = prepared.measurement.input.components
    expect(components.replayedReasoning.textUtf8Bytes).toBe(8)
    expect(components.replayedReasoning.heuristicTokens).toBeGreaterThan(0)
    expect(components.opaqueContinuation.binaryBytes).toBe("opaque_payload".length)
    expect(components.opaqueContinuation.textUtf8Bytes).toBe("sig_abc".length)
    expect(components.opaqueContinuation.blockCount).toBe(2)
    expect(prepared.measurement.packet.signatureBytes).toBe("sig_abc".length)
    expect(prepared.measurement.input.uncertainties).toEqual(
      expect.arrayContaining(["signature-token-cost", "opaque-continuation-token-cost"]),
    )
    const assistantUnit = prepared.measurement.input.units.find(
      (unit) => unit.role === "assistant",
    )
    expect(assistantUnit).toMatchObject({ sourceAssistantOrdinal: 0 })
    expect(assistantUnit.replayedReasoningTokens).toBeGreaterThan(0)
  })

  it("drops thinking on provider mismatch but preserves visible reordered tool order", async () => {
    const vectors = loadVectors()
    const manual = vectors.manualReplay
    const { body, prepared } = await direct(
      { ...manual.config, providerId: "different-route" },
      { ...manual.request, reasoningEffort: "off" },
    )
    const assistant = body.messages[1]
    expect(assistant.role).toBe("assistant")
    expect(assistant.content.map((block) => block.type)).toEqual([
      "tool_use",
      "tool_use",
      "text",
    ])
    expect(assistant.content).toEqual([
      { type: "tool_use", id: "toolu_b", name: "read", input: { path: "d.txt" } },
      {
        type: "tool_use",
        id: "toolu_a",
        name: "write",
        input: { path: "c.txt", value: 2 },
      },
      { type: "text", text: "after tools" },
    ])
    expect(prepared.validation).toMatchObject({
      status: "partial",
      native: "unverified",
      issues: [],
    })
    expect(prepared.validation.gaps).toEqual(
      expect.arrayContaining(["native-origin-unknown", "limit-unverified"]),
    )
    expect(prepared.measurement.input.components.replayedReasoning.heuristicTokens).toBe(0)
    expect(prepared.measurement.input.components.opaqueContinuation.blockCount).toBe(0)
    expect(prepared.measurement.packet.signatureBytes).toBe(0)
  })

  it("drops thinking when the prefix fingerprint no longer matches", async () => {
    const vectors = loadVectors()
    const native = vectors.nativeReplay
    const { body, prepared } = await direct(native.config, {
      ...native.request,
      systemPrompt: "Changed system.",
    })
    const assistant = body.messages[1]
    expect(assistant.role).toBe("assistant")
    expect(assistant.content.map((block) => block.type)).toEqual(["tool_use", "text"])
    expect(assistant.content[0]).toEqual({
      type: "tool_use",
      id: "toolu_1",
      name: "read",
      input: { path: "b.txt" },
    })
    expect(assistant.content[1]).toEqual({ type: "text", text: "Hello world" })
    expect(prepared.validation).toMatchObject({
      status: "partial",
      native: "unverified",
      issues: [],
    })
    expect(prepared.validation.gaps).toContain("native-origin-unknown")
  })
})
