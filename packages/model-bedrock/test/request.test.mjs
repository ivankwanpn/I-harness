import { describe, expect, it } from "vitest"
import * as api from "@ih-neo/model-bedrock"
import {
  captureFull,
  jsonSnapshot,
  loadVectors,
  makeClient,
  makePngBase64,
  pngBase64,
  readTool,
  recordingRuntime,
  reviveEvents,
  writeTool,
} from "./support.mjs"

const jpegBase64 =
  "/9j/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAj/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAwT/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCbAFAH/9k="
const gifBase64 = "R0lGODlhAQABAIAAAExpcQoUHiH5BAUAAAAALAAAAAABAAEAAAICTAEAOw=="
const webpBase64 =
  "UklGRi4AAABXRUJQVlA4ICIAAABwAQCdASoBAAEAAUAmJZQCdAFAAAD+/DeBV/fU6D4r4AAA"

async function runVector(vector) {
  const expected = vector.oracle
  const { runtime, calls } = recordingRuntime({ events: reviveEvents(vector.response) })
  const client = api.createBedrockClient(expected.config, runtime)
  const prepared = await client.prepare(expected.request)
  const measured = {
    validation: prepared.validation,
    textOutput: prepared.textOutput,
    retryPolicy: prepared.retryPolicy,
    measurement: prepared.measurement,
  }
  const events = await Array.fromAsync(prepared.stream())
  const call = calls[0] ?? {}
  const result = {
    config: expected.config,
    request: expected.request,
    command: call.command,
    body: call.input,
    abortSignalPresent:
      call.sendOptions !== null && typeof call.sendOptions === "object" && "abortSignal" in call.sendOptions,
    ...(call.abortSignal instanceof AbortSignal ? { abortSignalAborted: call.abortSignal.aborted } : {}),
    events,
    ...measured,
  }
  const continuation = events.find((event) => event.type === "end")?.providerContinuation
  if (continuation) result.providerContinuation = continuation

  const capped = prepared.withOutputCap(expected.capped.cap)
  const start = calls.length
  const cappedEvents = await Array.fromAsync(capped.stream())
  const cappedCall = calls[start] ?? {}
  result.capped = {
    cap: expected.capped.cap,
    command: cappedCall.command,
    body: cappedCall.input,
    abortSignalPresent:
      cappedCall.sendOptions !== null &&
      typeof cappedCall.sendOptions === "object" &&
      "abortSignal" in cappedCall.sendOptions,
    events: cappedEvents,
    validation: capped.validation,
    textOutput: capped.textOutput,
    retryPolicy: capped.retryPolicy,
    measurement: capped.measurement,
  }
  const cappedContinuation = cappedEvents.find((event) => event.type === "end")?.providerContinuation
  if (cappedContinuation) result.capped.providerContinuation = cappedContinuation
  return { actual: jsonSnapshot(result), prepared, capped, events, calls }
}

describe("public helpers", () => {
  it("resolves the Bedrock region chain", () => {
    expect(api.resolveBedrockRegion("eu-west-1", { AWS_REGION: "us-east-1" })).toBe("eu-west-1")
    expect(api.resolveBedrockRegion(undefined, { AWS_REGION: "us-west-2", AWS_DEFAULT_REGION: "us-east-2" })).toBe("us-west-2")
    expect(api.resolveBedrockRegion(undefined, { AWS_DEFAULT_REGION: "eu-central-1" })).toBe("eu-central-1")
    expect(api.resolveBedrockRegion(undefined, {})).toBe("us-east-1")
  })

  it("translates generation-specific Bedrock reasoning fields", () => {
    expect(api.translateReasoning("anthropic.claude-sonnet-4-6", undefined)).toBeUndefined()
    expect(api.translateReasoning("anthropic.claude-sonnet-4-6", "off")).toBeUndefined()
    for (const model of [
      "anthropic.claude-sonnet-4-6",
      "anthropic.claude-opus-4-7",
      "anthropic.claude-opus-4.6-v1:0",
      "anthropic.claude-sonnet-4-8",
      "anthropic.claude-haiku-5-0",
    ]) {
      expect(api.translateReasoning(model, "high")).toEqual({
        thinking: { type: "adaptive" },
        output_config: { effort: "high" },
      })
    }
    expect(api.translateReasoning("anthropic.claude-opus-4-5-20251101-v1:0", "low")).toEqual({
      thinking: { type: "enabled", budget_tokens: 2048 },
    })
    expect(api.translateReasoning("anthropic.claude-sonnet-4-5-20250929-v1:0", "medium")).toEqual({
      thinking: { type: "enabled", budget_tokens: 8192 },
    })
    expect(api.translateReasoning("anthropic.claude-3-7-sonnet-20250219-v1:0", "high")).toEqual({
      thinking: { type: "enabled", budget_tokens: 16384 },
    })
    // Preserve the legacy generation regex: dated 4.x IDs are classified adaptive.
    expect(api.translateReasoning("anthropic.claude-opus-4-20250514-v1:0", "high")).toEqual({
      thinking: { type: "adaptive" },
      output_config: { effort: "high" },
    })
    expect(api.translateReasoning("anthropic.claude-3-7-sonnet-20250219-v1:0", "xhigh")).toEqual({
      thinking: { type: "enabled", budget_tokens: 32768 },
    })
    expect(api.translateReasoning("anthropic.claude-3-5-haiku-20241022-v1:0", "max")).toEqual({
      thinking: { type: "enabled", budget_tokens: 65536 },
    })
    expect(api.translateReasoning("amazon.nova-2-lite-v1:0", "low")).toEqual({
      reasoningConfig: { type: "enabled", maxReasoningEffort: "low" },
    })
    expect(api.translateReasoning("amazon.nova-premier-v1:0", "medium")).toEqual({
      reasoningConfig: { type: "enabled", maxReasoningEffort: "medium" },
    })
    expect(api.translateReasoning("amazon.nova-pro-v1:0", "max")).toEqual({
      reasoningConfig: { type: "enabled", maxReasoningEffort: "high" },
    })
    expect(() => api.translateReasoning("meta.llama3-70b-instruct-v1:0", "high")).toThrow(
      "Bedrock model does not have a known reasoning wire: meta.llama3-70b-instruct-v1:0",
    )
  })
})

describe("frozen legacy Bedrock oracle vectors", () => {
  const vectors = loadVectors()
  const names = Object.keys(vectors)
  it("freezes representative text, tools, vision, reasoning, replay and cap vectors", () => {
    expect(names).toEqual([
      "text-basic",
      "tools-reasoning-native",
      "legacy-thinking-cap",
      "nova-tool-images",
      "text-only-image-projection",
      "interleaved-tools-order",
      "truncated",
      "refused",
      "malformed-tool-args",
      "missing-terminal",
      "native-replay",
    ])
  })
  for (const name of names) {
    it(`matches legacy command, body, events, validation, measurement and capped evidence: ${name}`, async () => {
      const vector = vectors[name]
      const { actual, prepared, capped } = await runVector(vector)
      expect(actual).toEqual(vector.oracle)
      expect(prepared.measurement.packet.sizeKind).toBe("sdk-command-estimate")
      expect(prepared.measurement.packet.sdkCommandBytesEstimate).toBeGreaterThan(0)
      expect(prepared.measurement.packet.bodyBytes).toBeUndefined()
      expect(prepared.measurement.payloadIdentity.kind).toBe("sdk-command-estimate")
      expect(capped.measurement.payloadIdentity.kind).toBe("sdk-command-estimate")
      expect(capped.measurement.output.configuredCap).toBe(vector.oracle.capped.cap)
    })
  }
  it("preserves the native witness and validation on the replayed turn", () => {
    const oracle = vectors["native-replay"].oracle
    expect(oracle.validation.native).toBe("preserved")
    expect(
      oracle.request.messages[1].providerContinuation.reasoningBlocks[0].reasoningText.signature,
    ).toBe("sig-thought-1")
    expect(oracle.capped.validation.native).toBe("preserved")
  })
})

describe("request body and wire mapping", () => {
  it("maps system, tools, images, generation config and extra options", async () => {
    const png = makePngBase64(90, 10, 200)
    const { prepared, calls, events } = await captureFull(
      { model: "amazon.nova-pro-v1:0", options: { temperature: 0.7, topK: 12 }, inputModalities: ["text", "image"] },
      {
        systemPrompt: "  Be direct.  ",
        tools: [readTool],
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "inspect" },
              { type: "image", image: { mediaType: "image/png", dataBase64: png } },
            ],
          },
        ],
        maxOutputTokens: 333,
      },
    )
    expect(calls).toHaveLength(1)
    expect(calls[0].command).toBe("ConverseStreamCommand")
    const body = calls[0].input
    expect(body.modelId).toBe("amazon.nova-pro-v1:0")
    expect(body.system).toEqual([{ text: "  Be direct.  " }])
    expect(body.messages).toEqual([
      {
        role: "user",
        content: [
          { text: "inspect" },
          { image: { format: "png", source: { bytes: Buffer.from(png, "base64") } } },
        ],
      },
    ])
    expect(body.toolConfig).toEqual({
      tools: [
        {
          toolSpec: {
            name: "read",
            description: "Read file",
            inputSchema: { json: readTool.inputSchema },
          },
        },
      ],
    })
    expect(body.additionalModelRequestFields).toEqual({ temperature: 0.7, topK: 12 })
    expect(body.inferenceConfig).toEqual({ maxTokens: 333 })
    expect(events.map((event) => event.type)).toEqual(["text/chunk", "usage", "end"])
    expect(prepared.validation.status).toBe("partial")
    expect(prepared.validation.route).toBe("bedrock")
    expect(prepared.validation.contract).toBe("bedrock-v1")
    expect(prepared.validation.coverage).toBe("final-protocol")
    expect(prepared.validation.gaps).toContain("limit-unverified")
    expect(prepared.measurement.input.protocol).toBe("bedrock")
    expect(prepared.measurement.input.components.images.imageCount).toBe(1)
    expect(prepared.measurement.packet.inlineBinaryBytes).toBe(Buffer.from(png, "base64").byteLength)
  })

  it("omits empty system prompts, tools and options and degrades unsupported image media types before send", async () => {
    const { calls } = await captureFull(
      { model: "amazon.nova-lite-v1:0", inputModalities: ["text", "image"] },
      {
        systemPrompt: "   ",
        tools: [],
        messages: [
          {
            role: "user",
            content: [
              {
                type: "image",
                image: { mediaType: "image/avif", dataBase64: pngBase64 },
              },
            ],
          },
        ],
      },
    )
    const body = calls[0].input
    expect(body.modelId).toBe("amazon.nova-lite-v1:0")
    expect(body.system).toBeUndefined()
    expect(body.toolConfig).toBeUndefined()
    expect(body.additionalModelRequestFields).toBeUndefined()
    expect(body.inferenceConfig).toBeUndefined()
    expect(body.messages[0].content).toHaveLength(1)
    expect(body.messages[0].content[0].text).toContain("[Image unavailable:")
    expect(body.messages[0].content[0].text).not.toContain(pngBase64)
  })

  it("maps png, jpeg, gif and webp image formats", async () => {
    for (const [mediaType, format] of [
      ["image/png", "png"],
      ["image/jpeg", "jpeg"],
      ["image/gif", "gif"],
      ["image/webp", "webp"],
    ]) {
      const dataBase64 =
        format === "png"
          ? pngBase64
          : format === "jpeg"
            ? jpegBase64
            : format === "gif"
              ? gifBase64
              : webpBase64
      const { calls } = await captureFull(
        { model: "amazon.nova-pro-v1:0", inputModalities: ["text", "image"] },
        {
          systemPrompt: "",
          tools: [],
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "x" },
                { type: "image", image: { mediaType, dataBase64 } },
              ],
            },
          ],
        },
      )
      expect(calls[0].input.messages[0].content[1]).toEqual({
        image: { format, source: { bytes: Buffer.from(dataBase64, "base64") } },
      })
    }
  })

  it("uses request reasoning effort over config options and applies legacy thinking budgets", async () => {
    const { calls, prepared } = await captureFull(
      {
        model: "anthropic.claude-sonnet-4-5-20250929-v1:0",
        options: { temperature: 0.25, thinking: { type: "enabled", budget_tokens: 1111 } },
      },
      {
        messages: [{ role: "user", content: "think" }],
        tools: [],
        systemPrompt: "",
        reasoningEffort: "high",
      },
    )
    const body = calls[0].input
    expect(body.additionalModelRequestFields).toEqual({
      temperature: 0.25,
      thinking: { type: "enabled", budget_tokens: 8191 },
    })
    expect(body.inferenceConfig).toEqual({ maxTokens: 8192 })
    expect(prepared.measurement.output).toEqual({
      capSupport: "supported",
      configuredCap: undefined,
      effectiveCap: 8192,
      minimumCap: 1025,
      reasoningBudget: 8191,
      source: "adapter-default",
    })
    expect(prepared.withOutputCap(4096).measurement.output).toEqual({
      capSupport: "supported",
      configuredCap: 4096,
      effectiveCap: 4096,
      minimumCap: 1025,
      reasoningBudget: 4095,
      source: "request",
    })
  })

  it("rejects legacy Claude thinking with an output limit at or below 1024 before send", async () => {
    const { runtime, calls } = recordingRuntime()
    const client = api.createBedrockClient(
      { model: "anthropic.claude-sonnet-4-5-20250929-v1:0" },
      runtime,
    )
    const events = await Array.fromAsync(
      client.stream({
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        systemPrompt: "",
        reasoningEffort: "high",
        maxOutputTokens: 1024,
      }),
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: "error",
      error: { code: "INVALID_ARGUMENT", message: "Bedrock Claude thinking requires maxTokens above 1024" },
    })
    expect(calls).toEqual([])
  })

  it("does not add legacy thinking defaults for adaptive Claude or reasoning off", async () => {
    const adaptive = await captureFull(
      { model: "anthropic.claude-sonnet-4-6", options: { temperature: 0.2 } },
      {
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        systemPrompt: "",
        reasoningEffort: "medium",
      },
    )
    expect(adaptive.calls[0].input.additionalModelRequestFields).toEqual({
      temperature: 0.2,
      thinking: { type: "adaptive" },
      output_config: { effort: "medium" },
    })
    expect(adaptive.calls[0].input.inferenceConfig).toBeUndefined()
    expect(adaptive.prepared.measurement.output.source).toBe("provider-default")

    const off = await captureFull(
      { model: "anthropic.claude-sonnet-4-6" },
      {
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        systemPrompt: "",
        reasoningEffort: "off",
      },
    )
    expect(off.calls[0].input.additionalModelRequestFields).toBeUndefined()
    expect(off.calls[0].input.inferenceConfig).toBeUndefined()
  })

  it("maps Nova reasoning and rejects unknown reasoning families", async () => {
    const { calls } = await captureFull(
      { model: "amazon.nova-premier-v1:0", options: { temperature: 0.4 } },
      {
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        systemPrompt: "",
        reasoningEffort: "max",
        maxOutputTokens: 200,
      },
    )
    expect(calls[0].input.additionalModelRequestFields).toEqual({
      temperature: 0.4,
      reasoningConfig: { type: "enabled", maxReasoningEffort: "high" },
    })
    const unknownRuntime = recordingRuntime()
    const unknownClient = api.createBedrockClient(
      { model: "meta.llama3-70b-instruct-v1:0" },
      unknownRuntime.runtime,
    )
    const unknownRequest = {
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      systemPrompt: "",
      reasoningEffort: "low",
    }
    await expect(unknownClient.prepare(unknownRequest)).rejects.toThrow(
      "Bedrock model does not have a known reasoning wire: meta.llama3-70b-instruct-v1:0",
    )
    await expect(Array.fromAsync(unknownClient.stream(unknownRequest))).rejects.toThrow(
      "Bedrock model does not have a known reasoning wire: meta.llama3-70b-instruct-v1:0",
    )
    expect(unknownRuntime.calls).toEqual([])
  })
})

describe("messages, tools, images and native replay", () => {
  it("relocates tool-result images to a user companion for custom endpoints and keeps error annotations", async () => {
    const second = makePngBase64(10, 240, 20)
    const { calls } = await captureFull(
      { model: "amazon.nova-pro-v1:0", inputModalities: ["text", "image"] },
      {
        systemPrompt: "",
        tools: [readTool, writeTool],
        messages: [
          { role: "user", content: "go" },
          {
            role: "assistant",
            content: "",
            toolCalls: [
              { id: "call_read", name: "read", args: { path: "a" } },
              { id: "call_write", name: "write", args: { path: "b", value: 1 } },
            ],
          },
          {
            role: "tool",
            toolCallId: "call_read",
            content: [{ type: "image", image: { mediaType: "image/png", dataBase64: second } }],
            isError: true,
          },
          {
            role: "tool",
            toolCallId: "call_write",
            content: '{"ok":true}',
            isError: true,
          },
          { role: "user", content: "continue" },
        ],
      },
    )
    const messages = calls[0].input.messages
    expect(messages[0]).toEqual({ role: "user", content: [{ text: "go" }] })
    expect(messages[1]).toEqual({
      role: "assistant",
      content: [
        { toolUse: { toolUseId: "call_read", name: "read", input: { path: "a" } } },
        { toolUse: { toolUseId: "call_write", name: "write", input: { path: "b", value: 1 } } },
      ],
    })
    expect(messages[2]).toEqual({
      role: "user",
      content: [
        {
          toolResult: {
            toolUseId: "call_read",
            content: [
              { json: { isError: true } },
              {
                text: "[Adapter representation: image content from this tool result is supplied in the following user image companion.]",
              },
            ],
          },
        },
        {
          toolResult: {
            toolUseId: "call_write",
            content: [{ json: { isError: true } }, { json: { ok: true } }],
          },
        },
      ],
    })
    expect(messages[3]).toEqual({
      role: "user",
      content: [
        { text: 'Images from tool call "call_read":' },
        { image: { format: "png", source: { bytes: Buffer.from(second, "base64") } } },
      ],
    })
    expect(messages[4]).toEqual({ role: "user", content: [{ text: "continue" }] })
  })

  it("passes valid JSON object tool results through as json and other strings as text", async () => {
    const { calls } = await captureFull(
      { model: "amazon.nova-pro-v1:0" },
      {
        systemPrompt: "",
        tools: [readTool],
        messages: [
          { role: "user", content: "go" },
          {
            role: "assistant",
            content: "",
            toolCalls: [
              { id: "call_1", name: "read", args: { path: "a" } },
              { id: "call_2", name: "read", args: { path: "b" } },
              { id: "call_3", name: "read", args: { path: "c" } },
            ],
          },
          { role: "tool", toolCallId: "call_1", content: '[1,2,3]' },
          { role: "tool", toolCallId: "call_2", content: "plain failure" },
          { role: "tool", toolCallId: "call_3", content: JSON.stringify({ nested: { data: true } }) },
        ],
      },
    )
    const wire = calls[0].input.messages.at(-1)
    expect(wire.role).toBe("user")
    expect(wire.content.map((part) => part.toolResult.content)).toEqual([
      [{ text: "[1,2,3]" }],
      [{ text: "plain failure" }],
      [{ json: { nested: { data: true } } }],
    ])
  })

  it("replays signed native continuation blocks in recorded order and falls back on provenance mismatch", async () => {
    const continuation = {
      kind: "bedrock",
      model: "anthropic.claude-sonnet-4-6",
      providerId: "route",
      reasoningBlocks: [
        { reasoningText: { text: "think", signature: "sig" } },
        { redactedContentBase64: Buffer.from([9, 8, 7]).toString("base64") },
      ],
      contentOrder: [
        { kind: "tool", index: 0 },
        { kind: "reasoning", index: 0 },
        { kind: "text", text: "After tool." },
        { kind: "reasoning", index: 1 },
        { kind: "tool", index: 1 },
      ],
    }
    const request = {
      systemPrompt: "",
      tools: [readTool, writeTool],
      messages: [
        { role: "user", content: "go" },
        {
          role: "assistant",
          content: "After tool.",
          toolCalls: [
            { id: "call_read", name: "read", args: { path: "a" } },
            { id: "call_write", name: "write", args: { path: "b", value: 2 } },
          ],
          providerContinuation: continuation,
        },
        { role: "tool", toolCallId: "call_read", content: "ok" },
        { role: "tool", toolCallId: "call_write", content: "ok" },
      ],
    }
    const { calls } = await captureFull({}, request)
    const wire = calls[0].input.messages[1].content
    expect(wire[0]).toEqual({
      toolUse: { toolUseId: "call_read", name: "read", input: { path: "a" } },
    })
    expect(wire[1]).toEqual({
      reasoningContent: { reasoningText: { text: "think", signature: "sig" } },
    })
    expect(wire[2]).toEqual({ text: "After tool." })
    expect(wire[3]).toEqual({
      reasoningContent: { redactedContent: Buffer.from([9, 8, 7]) },
    })
    expect(wire[4]).toEqual({
      toolUse: { toolUseId: "call_write", name: "write", input: { path: "b", value: 2 } },
    })

    const mismatch = await captureFull({}, {
      ...request,
      messages: [
        request.messages[0],
        {
          ...request.messages[1],
          providerContinuation: { ...continuation, model: "another-model" },
        },
        ...request.messages.slice(2),
      ],
    })
    expect(mismatch.calls[0].input.messages[1].content).toEqual([
      { toolUse: { toolUseId: "call_read", name: "read", input: { path: "a" } } },
      { text: "After tool." },
      { toolUse: { toolUseId: "call_write", name: "write", input: { path: "b", value: 2 } } },
    ])
  })

  it("projects images out for text-only routes and masks tool-role base64 strings", async () => {
    const { calls } = await captureFull(
      { model: "amazon.nova-pro-v1:0", inputModalities: ["text"] },
      {
        systemPrompt: "",
        tools: [readTool],
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "look" },
              { type: "image", image: { mediaType: "image/png", dataBase64: pngBase64 } },
              { type: "text", text: "end" },
            ],
          },
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "call_read", name: "read", args: { path: "a" } }],
          },
          {
            role: "tool",
            toolCallId: "call_read",
            content: `prefix {"dataBase64":"${pngBase64}"} suffix`,
          },
        ],
      },
    )
    const wire = calls[0].input.messages
    expect(wire[0].content).toEqual([
      { text: "look" },
      { text: `[image omitted: model is text-only; base64:${pngBase64.slice(0, 8)}]` },
      { text: "end" },
    ])
    expect(wire[2].content[0].toolResult.content).toEqual([
      { text: `prefix {"dataBase64":"[image omitted: base64:${pngBase64.slice(0, 8)}]"} suffix` },
    ])
  })

  it("degrades an invalid vision image to bounded placeholder text without raw bytes", async () => {
    const invalid = "not-a-valid-png-but-long-enough-base64"
    const { calls } = await captureFull(
      { model: "amazon.nova-pro-v1:0", inputModalities: ["text", "image"] },
      {
        systemPrompt: "",
        tools: [],
        messages: [
          {
            role: "user",
            content: [
              { type: "image", image: { mediaType: "image/png", dataBase64: invalid } },
            ],
          },
        ],
      },
    )
    const text = calls[0].input.messages[0].content[0].text
    expect(text).toContain("[Image unavailable:")
    expect(text).toContain("reference ")
    expect(text).not.toContain(invalid)
  })
})

describe("context projection, usage and measurement", () => {
  it("accounts for images, replayed reasoning, tool results and options in projected input", async () => {
    const { prepared } = await captureFull(
      {
        model: "anthropic.claude-sonnet-4-5-20250929-v1:0",
        options: { temperature: 0.2, anthropic_beta: ["interleaved-thinking-2025-05-14"] },
        inputModalities: ["text", "image"],
      },
      {
        systemPrompt: "System text.",
        tools: [readTool],
        messages: [
          { role: "user", content: "look" },
          {
            role: "assistant",
            content: "answer",
            providerContinuation: {
              kind: "bedrock",
              reasoningBlocks: [
                { reasoningText: { text: "reasoned out loud", signature: "sig-0123456789" } },
                { redactedContentBase64: Buffer.from([1, 2, 3]).toString("base64") },
              ],
            },
          },
          { role: "user", content: "again" },
        ],
        reasoningEffort: "high",
        maxOutputTokens: 4096,
      },
    )
    const input = prepared.measurement.input
    expect(input.protocol).toBe("bedrock")
    expect(input.modelId).toBe("anthropic.claude-sonnet-4-5-20250929-v1:0")
    expect(input.expectedModelId).toBe(input.modelId)
    expect(input.components.system.structuredBytes).toBeGreaterThan(0)
    expect(input.components.toolSchemas.structuredBytes).toBeGreaterThan(0)
    expect(input.components.replayedReasoning.textUtf8Bytes).toBeGreaterThan(0)
    expect(input.components.opaqueContinuation.blockCount).toBeGreaterThan(0)
    expect(input.components.toolArguments.blockCount === 0 || input.components.toolArguments.blockCount === 1).toBe(true)
    expect(input.units.length).toBe(3)
    expect(input.units[1].role).toBe("assistant")
    expect(input.units[1].sourceAssistantOrdinal).toBe(0)
    expect(input.units[1].replayedReasoningTokens).toBeGreaterThan(0)
    expect(input.uncertainties).toEqual(
      expect.arrayContaining(["signature-token-cost", "opaque-continuation-token-cost"]),
    )
    expect(prepared.measurement.packet.signatureBytes).toBe(Buffer.byteLength("sig-0123456789"))
    expect(prepared.measurement.packet.sizeKind).toBe("sdk-command-estimate")
    expect(prepared.measurement.output.reasoningBudget).toBe(4095)
  })

  it("maps cacheDetails TTL sums and invalid usage counters", async () => {
    const runUsage = async (usage) => {
      const events = await Array.fromAsync(
        api
          .createBedrockClient(
            { model: "anthropic.claude-sonnet-4-6" },
            recordingRuntime({
              events: [
                { messageStop: { stopReason: "end_turn" } },
                { metadata: { usage } },
              ],
            }).runtime,
          )
          .stream({ messages: [{ role: "user", content: "hi" }], tools: [], systemPrompt: "" }),
      )
      return events.find((event) => event.type === "usage")?.usage
    }
    expect(await runUsage({ inputTokens: 1, outputTokens: 2, cacheDetails: [{ ttl: "5m", inputTokens: 2 }, { ttl: "1h", inputTokens: 3 }] })).toEqual({
      inputTokens: 1,
      outputTokens: 2,
      cacheCreationTokens: 5,
      inputTokenSemantics: "excludes-cache",
    })
    expect(await runUsage({ inputTokens: 1, cacheWriteInputTokens: 4, cacheDetails: [{ ttl: "5m", inputTokens: 5 }] })).toMatchObject({
      measurementValidity: "invalid",
      cacheCreationTokens: 4,
    })
    expect(await runUsage({ inputTokens: 1, outputTokens: 2, totalTokens: 2 })).toMatchObject({
      measurementValidity: "invalid",
    })
    expect(await runUsage({ inputTokens: -1, outputTokens: 1.5 })).toMatchObject({
      measurementValidity: "invalid",
    })
    expect(await runUsage({ cacheDetails: [{ ttl: "24h", inputTokens: 2 }] })).toMatchObject({
      measurementValidity: "invalid",
    })
    expect(await runUsage(null)).toBeUndefined()
  })
})
