import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import * as api from "@ih-neo/model-openai-compatible"
import {
  deepSeekCallFingerprint,
  projectionFingerprint,
  responsesEndpoint,
  responsesEndpointFingerprint,
  SSEParseError,
} from "@ih-neo/model-wire"

const pngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgljAAAABtAEyjrQGtAAAAAElFTkSuQmCC"
const tool = {
  name: "read",
  description: "Read file",
  inputSchema: { type: "object", properties: { path: { type: "string" } } },
}

async function capture(config, request, responseText = "data: [DONE]\n\n") {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({
      url: String(url),
      headers: init.headers ? { ...init.headers } : undefined,
      redirect: init.redirect,
      method: init.method,
      body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
      serialized: init.body,
      signal: init.signal,
    })
    return new Response(responseText, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    })
  }
  const client = api.createOpenAICompatibleClient({ ...config, fetch })
  const prepared = await client.prepare(request)
  const events = await Array.fromAsync(prepared.stream())
  return { client, prepared, events, calls }
}

describe("public helpers", () => {
  it("translates reasoning efforts verbatim with off mapped to none", () => {
    expect(api.translateReasoning("model", undefined)).toBeUndefined()
    expect(api.translateReasoning("model", "off")).toEqual({ reasoning_effort: "none" })
    for (const effort of ["minimal", "low", "medium", "high", "xhigh", "max"]) {
      expect(api.translateReasoning("model", effort)).toEqual({ reasoning_effort: effort })
    }
  })

  it("parses SSE data frames, DONE sentinels and named error carriers", () => {
    const parsed = api.parseSSE(
      [
        ": keepalive",
        'data: {"choices":[{"delta":{"content":"hi"}}]}',
        "",
        "event: ignored",
        'data: {"message":',
        'data: "joined"}',
        "",
        "data: [DONE]",
        "",
        "event: error",
        'data: {"message":"bad","code":"server_error"}',
        "",
        "event: error",
        'data: {"error":null,"extra":1}',
        "",
        "event: error",
        'data: "flat"',
        "",
      ].join("\r\n"),
    )
    expect(parsed).toEqual([
      { choices: [{ delta: { content: "hi" } }] },
      { message: "joined" },
      { type: "[DONE]" },
      {
        message: "bad",
        code: "server_error",
        error: { message: "bad", code: "server_error" },
      },
      { error: {}, extra: 1 },
      { error: "flat" },
    ])
    expect(api.parseSSE("data: [DONE]\n\n")[0]).toEqual({ type: "[DONE]" })
    expect(api.parseSSE("data:\n\n")).toEqual([])
    expect(() => api.parseSSE("event: error\ndata: [DONE]\n\n")).toThrow(SSEParseError)
    for (const text of ["data: {broken\n\n", "data: []\n\n", "data: null\n\n"]) {
      expect(() => api.parseSSE(text)).toThrow(SSEParseError)
      try {
        api.parseSSE("data: secret-payload-that-must-not-leak\n\n")
      } catch (error) {
        expect(error.message).toBe("malformed SSE chunk")
        expect(error.message).not.toContain("secret")
      }
    }
  })
})

describe("OpenAI-compatible request wire vectors", () => {
  it("matches the frozen legacy oracle for body, headers, events, validation and measurement", async () => {
    const calls = []
    const sseFrames = [
      { choices: [{ index: 0, delta: { reasoning_content: "think " } }] },
      { choices: [{ index: 0, delta: { content: "Hel" } }] },
      { choices: [{ index: 0, delta: { content: "lo" } }] },
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_out",
                  type: "function",
                  function: { name: "read", arguments: '{"path":' },
                },
              ],
            },
          },
        ],
      },
      {
        choices: [
          {
            index: 0,
            delta: { tool_calls: [{ index: 0, function: { arguments: '"b.txt"}' } }] },
          },
        ],
      },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
      {
        choices: [],
        usage: { prompt_tokens: 20, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 5 } },
      },
      "data: [DONE]\n\n",
    ]
    const responseText = sseFrames
      .map((frame) => (typeof frame === "string" ? frame : "data: " + JSON.stringify(frame) + "\n\n"))
      .join("")
    const fakeFetch = async (url, init) => {
      calls.push({
        url: String(url),
        headers: { ...init.headers },
        redirect: init.redirect,
        body: JSON.parse(init.body),
      })
      return new Response(responseText, { status: 200 })
    }
    const client = api.createOpenAICompatibleClient({
      apiKey: "sk-synthetic-key",
      baseUrl: "https://gateway.example.test/v1",
      model: "model-a",
      providerId: "route",
      fetch: fakeFetch,
    })
    const prepared = await client.prepare({
      messages: [
        { role: "user", content: "Hello 世界" },
        {
          role: "assistant",
          content: "Calling tool",
          toolCalls: [{ id: "call_1", name: "read", args: { path: "a.txt" } }],
          providerContinuation: {
            kind: "openai-compatible",
            reasoningContent: "need file",
            model: "model-a",
            providerId: "route",
          },
        },
        { role: "tool", toolCallId: "call_1", content: "file body" },
      ],
      tools: [tool],
      systemPrompt: "You are concise.",
      maxOutputTokens: 128,
    })
    expect(calls).toHaveLength(0)
    const events = await Array.fromAsync(prepared.stream())
    expect(calls).toEqual([
      {
        url: "https://gateway.example.test/v1/v1/chat/completions",
        headers: {
          "Content-Type": "application/json",
          Authorization: "Bearer sk-synthetic-key",
        },
        redirect: undefined,
        body: {
          model: "model-a",
          messages: [
            { role: "system", content: "You are concise." },
            { role: "user", content: "Hello 世界" },
            {
              role: "assistant",
              content: "Calling tool",
              reasoning_content: "need file",
              tool_calls: [
                {
                  id: "call_1",
                  type: "function",
                  function: { name: "read", arguments: '{"path":"a.txt"}' },
                },
              ],
            },
            { role: "tool", tool_call_id: "call_1", content: "file body" },
          ],
          tools: [
            {
              type: "function",
              function: {
                name: "read",
                description: "Read file",
                parameters: {
                  type: "object",
                  properties: { path: { type: "string" } },
                },
              },
            },
          ],
          stream: true,
          stream_options: { include_usage: true },
          max_tokens: 128,
        },
      },
    ])
    expect(events).toEqual([
      { type: "reasoning", text: "think " },
      { type: "text/chunk", text: "Hel" },
      { type: "text/chunk", text: "lo" },
      {
        type: "usage",
        usage: {
          inputTokens: 20,
          outputTokens: 7,
          cacheReadTokens: 5,
          inputTokenSemantics: "includes-cache",
        },
      },
      { type: "tool_call", call: { id: "call_out", name: "read", args: { path: "b.txt" } } },
      {
        type: "end",
        providerContinuation: {
          kind: "openai-compatible",
          model: "model-a",
          providerId: "route",
          reasoningContent: "think ",
        },
      },
    ])
    // Frozen legacy @i-harness/llm-openai-compatible outputs (baseline gateway).
    expect(prepared.validation).toEqual({
      version: 1,
      route: "openai-compatible",
      contract: "chat-v1",
      status: "partial",
      coverage: "final-protocol",
      native: "unverified",
      issues: [],
      gaps: ["limit-unverified", "native-origin-unknown"],
      omittedIssueCount: 0,
    })
    expect(prepared.textOutput).toEqual({ status: "allowed", reason: "ordinary-text" })
    expect(prepared.retryPolicy).toEqual({ mode: "off", maxRetries: 0 })
    expect(prepared.measurement.packet.bodyBytes).toBe(596)
    expect(prepared.measurement.payloadIdentity).toEqual({
      version: 2,
      kind: "http-json-body",
      id: "bb8a88d0e5119ca56a5c35c8fe62e125ad098f788b3f5e0d7b221ad338e97f14",
    })
    expect(prepared.measurement.projectionId).toBe(
      "dd1ceead2fa66113a8771b4209324c3ac38a780fd7c73057b4d7553f038e3151",
    )
    expect(
      createHash("sha256").update(JSON.stringify(prepared.measurement)).digest("hex"),
    ).toBe("474e758bfeb61202b774e71384da7733d114e26aa6d752072605c341afb7c478")
    expect(
      Object.fromEntries(
        Object.entries(prepared.measurement.input.components).map(([name, facts]) => [
          name,
          facts.heuristicTokens,
        ]),
      ),
    ).toEqual({
      system: 10,
      toolSchemas: 53,
      visibleText: 16,
      toolArguments: 37,
      toolResults: 7,
      replayedReasoning: 7,
      opaqueContinuation: 0,
      images: 0,
      otherInput: 5,
      framing: 64,
    })
    expect(prepared.measurement.input.coverage).toBe("complete")
    expect(prepared.measurement.input.uncertainties).toEqual([])
    const capped = prepared.withOutputCap(256)
    expect(capped.measurement.output).toEqual({
      capSupport: "supported",
      configuredCap: 256,
      effectiveCap: 256,
      minimumCap: 1,
      source: "request",
    })
    expect(capped.measurement.payloadIdentity).toEqual({
      version: 2,
      kind: "http-json-body",
      id: "fc52c82d84a04f36f20cf95b77f06835592074305317609c5af1fffad6817111",
    })
  })

  it("routes official DeepSeek and XAI hosts with redirect refusal and exact headers", async () => {
    const request = {
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      systemPrompt: "   ",
    }
    for (const baseUrl of [
      "https://api.deepseek.com",
      "https://api.deepseek.com/v1",
      "https://api.deepseek.com/",
    ]) {
      const { calls } = await capture(
        { apiKey: "sk-deepseek-synthetic", baseUrl, model: "deepseek-chat", providerId: "p" },
        request,
      )
      expect(calls[0].url).toBe("https://api.deepseek.com/v1/chat/completions")
      expect(calls[0].redirect).toBe("error")
      expect(calls[0].headers).toEqual({
        "Content-Type": "application/json",
        Authorization: "Bearer sk-deepseek-synthetic",
      })
      expect(calls[0].body.messages).toEqual([{ role: "user", content: "hi" }])
    }
    for (const [baseUrl, url] of [
      ["https://api.x.ai", "https://api.x.ai/v1/chat/completions"],
      ["https://api.x.ai/v1/", "https://api.x.ai/v1/chat/completions"],
      ["https://us.api.x.ai", "https://us.api.x.ai/v1/chat/completions"],
    ]) {
      const { calls } = await capture(
        { apiKey: "sk-xai-synthetic", baseUrl, model: "grok-4.6", providerId: "p" },
        request,
      )
      expect(calls[0].url).toBe(url)
      expect(calls[0].redirect).toBe("error")
    }
    const generic = await capture(
      {
        apiKey: "sk-generic-synthetic",
        baseUrl: "https://gateway.example.test/v1",
        model: "model-a",
        headers: {
          "X-Custom": "one",
          authorization: "bad-override",
          "CONTENT-TYPE": "custom/type",
          "x-mixed": "two",
        },
      },
      request,
    )
    expect(generic.calls[0].url).toBe("https://gateway.example.test/v1/v1/chat/completions")
    expect(generic.calls[0].redirect).toBeUndefined()
    expect(generic.calls[0].headers).toEqual({
      "x-custom": "one",
      "x-mixed": "two",
      "Content-Type": "application/json",
      Authorization: "Bearer sk-generic-synthetic",
    })
    const defaults = await capture({ apiKey: "sk-default-synthetic", model: "model-a" }, request)
    expect(defaults.calls[0].url).toBe("https://api.openai.com/v1/chat/completions")
    expect(defaults.calls[0].redirect).toBeUndefined()
  })

  it("honours maxTokensField, usageInStream, raw options precedence and prompt-cache opt-out", async () => {
    const request = { messages: [{ role: "user", content: "hi" }], tools: [], systemPrompt: "" }
    const completion = await capture(
      {
        apiKey: "sk-synthetic",
        baseUrl: "https://gateway.example.test",
        model: "model-b",
        maxTokensField: "max_completion_tokens",
        usageInStream: false,
        options: { temperature: 0.2 },
      },
      { ...request, maxOutputTokens: 64 },
    )
    expect(completion.calls[0].body).toMatchObject({
      max_completion_tokens: 64,
      temperature: 0.2,
      stream: true,
    })
    expect(completion.calls[0].body.max_tokens).toBeUndefined()
    expect(completion.calls[0].body.stream_options).toBeUndefined()

    const rawOptions = await capture(
      {
        apiKey: "sk-synthetic",
        baseUrl: "https://gateway.example.test",
        model: "model-b",
        options: {
          stream_options: { include_usage: false },
          max_tokens: 999,
          prompt_cache_key: "manual-key",
          prompt_cache_retention: "24h",
          prompt_cache_options: { mode: "auto" },
        },
      },
      { ...request, maxOutputTokens: 25 },
    )
    expect(rawOptions.calls[0].body).toMatchObject({
      stream_options: { include_usage: false },
      max_tokens: 25,
      prompt_cache_key: "manual-key",
      prompt_cache_retention: "24h",
      prompt_cache_options: { mode: "auto" },
    })

    const automatic = await capture(
      {
        apiKey: "sk-synthetic",
        baseUrl: "https://gateway.example.test",
        model: "model-b",
        promptCache: { mode: "automatic" },
      },
      { ...request, promptCache: { key: "session-key" } },
    )
    expect(automatic.calls[0].body.prompt_cache_key).toBeUndefined()
    expect(automatic.calls[0].body.prompt_cache_retention).toBeUndefined()
    expect(automatic.calls[0].body.prompt_cache_options).toBeUndefined()

    for (const [config, intent] of [
      [{ mode: "off" }, undefined],
      [{ mode: "automatic" }, { mode: "off" }],
    ]) {
      const off = await capture(
        {
          apiKey: "sk-synthetic",
          baseUrl: "https://gateway.example.test",
          model: "model-b",
          promptCache: config,
          options: {
            prompt_cache_key: "manual-key",
            prompt_cache_retention: "24h",
            prompt_cache_options: { mode: "auto" },
          },
        },
        { ...request, ...(intent ? { promptCache: intent } : {}) },
      )
      expect(off.calls[0].body.prompt_cache_key).toBeUndefined()
      expect(off.calls[0].body.prompt_cache_retention).toBeUndefined()
      expect(off.calls[0].body.prompt_cache_options).toBeUndefined()
    }
    const automaticDefault = await capture(
      {
        apiKey: "sk-synthetic",
        baseUrl: "https://gateway.example.test",
        model: "model-b",
        promptCache: { mode: "automatic" },
        options: {
          prompt_cache_key: "manual-key",
          prompt_cache_retention: "24h",
          prompt_cache_options: { mode: "auto" },
        },
      },
      { ...request, promptCache: { mode: "default" } },
    )
    expect(automaticDefault.calls[0].body).toMatchObject({
      prompt_cache_key: "manual-key",
      prompt_cache_retention: "24h",
      prompt_cache_options: { mode: "auto" },
    })
  })

  it("applies reasoning precedence and official XAI effort mapping", async () => {
    const request = { messages: [{ role: "user", content: "hi" }], tools: [], systemPrompt: "" }
    const configured = await capture(
      {
        apiKey: "sk-synthetic",
        baseUrl: "https://gateway.example.test",
        model: "model-a",
        options: { reasoning_effort: "low" },
      },
      request,
    )
    expect(configured.calls[0].body.reasoning_effort).toBe("low")
    for (const [requested, expected] of [
      ["high", "high"],
      ["off", "none"],
      ["xhigh", "xhigh"],
    ]) {
      const result = await capture(
        {
          apiKey: "sk-synthetic",
          baseUrl: "https://gateway.example.test",
          model: "model-a",
          options: { reasoning_effort: "low" },
        },
        { ...request, reasoningEffort: requested },
      )
      expect(result.calls[0].body.reasoning_effort).toBe(expected)
    }
    const xai = await capture(
      {
        apiKey: "sk-xai-synthetic",
        baseUrl: "https://api.x.ai/v1",
        model: "grok-4.6",
        options: { reasoning_effort: "low" },
      },
      { ...request, reasoningEffort: "max" },
    )
    expect(xai.calls[0].body.reasoning_effort).toBe("xhigh")
    const xaiOff = await capture(
      { apiKey: "sk-xai-synthetic", baseUrl: "https://api.x.ai", model: "grok-4.3" },
      { ...request, reasoningEffort: "off" },
    )
    expect(xaiOff.calls[0].body.reasoning_effort).toBe("none")
    await expect(
      capture(
        { apiKey: "sk-xai-synthetic", baseUrl: "https://api.x.ai", model: "grok-4.3" },
        { ...request, reasoningEffort: "high" },
      ),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      modelFailure: {
        code: "INVALID_ARGUMENT",
        reason: "unsupported-parameter",
        message: "grok-4.3 supports reasoning efforts: none, low, medium.",
      },
    })
    await expect(
      capture(
        {
          apiKey: "sk-xai-synthetic",
          baseUrl: "https://api.x.ai",
          model: "grok-4.3",
          options: { reasoning_effort: "high" },
        },
        request,
      ),
    ).rejects.toMatchObject({ code: "INVALID_ARGUMENT" })
  })
})

describe("message, tool and image projection", () => {
  it("preserves tool errors, tool images, empty tool-call lists and reasoning continuation scope", async () => {
    const continuation = {
      kind: "openai-compatible",
      reasoningContent: "prior thought",
      model: "model-a",
      providerId: "route",
    }
    const { calls } = await capture(
      {
        apiKey: "sk-synthetic",
        baseUrl: "https://gateway.example.test",
        model: "model-a",
        providerId: "route",
        inputModalities: ["text", "image"],
      },
      {
        systemPrompt: "",
        tools: [],
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "look" },
              { type: "image", image: { mediaType: "image/png", dataBase64: pngBase64 } },
            ],
          },
          {
            role: "assistant",
            content: "calling",
            toolCalls: [{ id: "call_1", name: "read", args: { path: "a.txt" } }],
            providerContinuation: continuation,
          },
          {
            role: "tool",
            toolCallId: "call_1",
            isError: true,
            content: "missing",
          },
          {
            role: "assistant",
            content: "no tools here",
            toolCalls: [],
            providerContinuation: { ...continuation, providerId: "other-route" },
          },
          {
            role: "assistant",
            content: "wrong model",
            providerContinuation: { ...continuation, model: "model-other" },
          },
          {
            role: "assistant",
            content: "calling x and y",
            toolCalls: [
              { id: "call_x", name: "read", args: {} },
              { id: "call_y", name: "read", args: {} },
            ],
          },
          { role: "tool", toolCallId: "call_x", content: "plain" },
          {
            role: "tool",
            toolCallId: "call_y",
            content: [
              { type: "text", text: "see image" },
              { type: "image", image: { mediaType: "image/png", dataBase64: pngBase64 } },
            ],
          },
        ],
      },
    )
    const messages = calls[0].body.messages
    expect(messages[0]).toEqual({
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image_url", image_url: { url: `data:image/png;base64,${pngBase64}` } },
      ],
    })
    expect(messages[1]).toEqual({
      role: "assistant",
      content: "calling",
      reasoning_content: "prior thought",
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "read", arguments: '{"path":"a.txt"}' },
        },
      ],
    })
    expect(messages[2]).toEqual({
      role: "tool",
      tool_call_id: "call_1",
      content: "Tool returned an error.\nmissing",
    })
    expect(messages[3]).toEqual({ role: "assistant", content: "no tools here" })
    expect(messages[4]).toEqual({ role: "assistant", content: "wrong model" })
    expect(messages[5]).toEqual({
      role: "assistant",
      content: "calling x and y",
      tool_calls: [
        { id: "call_x", type: "function", function: { name: "read", arguments: "{}" } },
        { id: "call_y", type: "function", function: { name: "read", arguments: "{}" } },
      ],
    })
    expect(messages[6]).toEqual({ role: "tool", tool_call_id: "call_x", content: "plain" })
    expect(messages[7]).toEqual({
      role: "tool",
      tool_call_id: "call_y",
      content: [{ type: "text", text: "see image" }],
    })
    expect(messages[8]).toEqual({
      role: "user",
      content: [
        { type: "text", text: 'Images from tool call "call_y":' },
        { type: "image_url", image_url: { url: `data:image/png;base64,${pngBase64}` } },
      ],
    })
  })

  it("replays only verified plain DeepSeek Responses reasoning into Chat history", async () => {
    const calls = [{ id: "call_1", name: "read", args: { path: "a.txt" } }]
    const baseContinuation = () => ({
      kind: "openai-responses",
      reasoningItems: [
        {
          type: "reasoning",
          summary: [],
          content: [
            { type: "reasoning_text", text: "deep " },
            { type: "reasoning_text", text: "thought" },
          ],
        },
      ],
      model: "deepseek-chat",
      providerId: "route",
      outputOrder: [
        { kind: "reasoning", index: 0 },
        { kind: "tool", index: 0, id: "call_1" },
      ],
      deepSeekReplayFingerprint: projectionFingerprint([
        "",
        calls.map(deepSeekCallFingerprint),
      ]),
      replayEndpointFingerprint: responsesEndpointFingerprint(
        responsesEndpoint("https://api.deepseek.com", false),
        false,
      ),
    })
    const config = {
      apiKey: "sk-deepseek-synthetic",
      baseUrl: "https://api.deepseek.com",
      model: "deepseek-chat",
      providerId: "route",
    }
    const replayMessage = (continuation) => ({
      messages: [
        {
          role: "assistant",
          content: "",
          toolCalls: calls,
          providerContinuation: continuation,
        },
        { role: "tool", toolCallId: "call_1", content: "ok" },
      ],
      tools: [],
      systemPrompt: "",
    })
    const positive = await capture(config, replayMessage(baseContinuation()))
    expect(positive.calls[0].body.messages[0].reasoning_content).toBe("deep thought")

    const variations = [
      { ...baseContinuation(), origin: "xai-api" },
      { ...baseContinuation(), providerId: "other" },
      { ...baseContinuation(), model: "other-model" },
      { ...baseContinuation(), deepSeekReplayFingerprint: "0".repeat(64) },
      { ...baseContinuation(), replayEndpointFingerprint: "1".repeat(64) },
      {
        ...baseContinuation(),
        reasoningItems: [
          {
            type: "reasoning",
            summary: [],
            encrypted_content: 5,
            content: [{ type: "reasoning_text", text: "deep thought" }],
          },
        ],
      },
      {
        ...baseContinuation(),
        reasoningItems: [
          {
            type: "reasoning",
            summary: [{ type: "summary_text", text: "hidden" }],
            content: [{ type: "reasoning_text", text: "deep thought" }],
          },
        ],
      },
      {
        ...baseContinuation(),
        reasoningItems: [
          {
            type: "reasoning",
            summary: [],
            content: [{ type: "text", text: "deep thought" }],
          },
        ],
      },
      { ...baseContinuation(), outputOrder: [{ kind: "reasoning", index: 1 }] },
    ]
    for (const continuation of variations) {
      const negative = await capture(config, replayMessage(continuation))
      expect(negative.calls[0].body.messages[0].reasoning_content).toBeUndefined()
    }
    const wrongRoute = await capture(
      { ...config, baseUrl: "https://gateway.example.test" },
      replayMessage(baseContinuation()),
    )
    expect(wrongRoute.calls[0].body.messages[0].reasoning_content).toBeUndefined()
  })

  it("projects images for text-only routes, vision routes and tool result companions", async () => {
    const messages = [
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "image", image: { mediaType: "image/png", dataBase64: pngBase64 } },
        ],
      },
    ]
    const textOnly = await capture(
      { apiKey: "sk-synthetic", baseUrl: "https://gateway.example.test", model: "text-model" },
      { messages, tools: [], systemPrompt: "", maxOutputTokens: 32 },
    )
    expect(textOnly.calls[0].body.messages).toEqual([
      {
        role: "user",
        content: [
          { type: "text", text: "look" },
          { type: "text", text: "[image omitted: model is text-only; base64:iVBORw0K]" },
        ],
      },
    ])
    expect(textOnly.prepared.measurement.input.components.images.imageCount).toBe(0)
    expect(textOnly.prepared.measurement.input.coverage).toBe("complete")

    const vision = await capture(
      {
        apiKey: "sk-synthetic",
        baseUrl: "https://gateway.example.test",
        model: "vision-model",
        inputModalities: ["text", "image"],
      },
      { messages, tools: [], systemPrompt: "", maxOutputTokens: 32 },
    )
    expect(vision.calls[0].body.messages[0].content[1]).toEqual({
      type: "image_url",
      image_url: { url: `data:image/png;base64,${pngBase64}` },
    })
    const input = vision.prepared.measurement.input
    expect(input.components.images.imageCount).toBe(1)
    expect(input.components.images.binaryBytes).toBe(Buffer.from(pngBase64, "base64").byteLength)
    expect(vision.prepared.measurement.packet.inlineBinaryBytes).toBe(
      Buffer.from(pngBase64, "base64").byteLength,
    )
    expect(input.coverage).toBe("complete")
    expect(input.uncertainties).toContain("image-token-cost")
    expect(input.lastUnpricedUnit).toBe(0)
    expect(vision.prepared.measurement.packet.bodyBytes).toBe(
      Buffer.byteLength(vision.calls[0].serialized),
    )

    const invalidBase64 = "not-a-png"
    const invalid = await capture(
      {
        apiKey: "sk-synthetic",
        baseUrl: "https://gateway.example.test",
        model: "vision-model",
        inputModalities: ["text", "image"],
      },
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "image", image: { mediaType: "image/png", dataBase64: invalidBase64 } },
            ],
          },
        ],
        tools: [],
        systemPrompt: "",
      },
    )
    const hash = createHash("sha256").update(invalidBase64).digest("hex").slice(0, 16)
    expect(invalid.calls[0].body.messages[0].content).toEqual([
      {
        type: "text",
        text: `[Image unavailable: Invalid image: noncanonical base64; reference ${hash}. Original attachment is preserved in session history. Re-read or regenerate the image.]`,
      },
    ])
    expect(invalid.calls[0].serialized).not.toContain(invalidBase64)
  })
})

describe("final request validation", () => {
  it("rejects malformed body/options at preparation and through the stream error channel", async () => {
    const client = api.createOpenAICompatibleClient({
      apiKey: "sk-synthetic",
      baseUrl: "https://gateway.example.test",
      model: "model-a",
      options: { max_tokens: 0 },
      fetch: async () => {
        throw new Error("must not fetch")
      },
    })
    const request = { messages: [{ role: "user", content: "hi" }], tools: [], systemPrompt: "" }
    await expect(client.prepare(request)).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      legacyErrorEvent: true,
      message: "Model request rejected locally: output-limit",
      modelFailure: {
        code: "INVALID_ARGUMENT",
        reason: "output-limit",
        validation: {
          status: "invalid",
          issues: [{ rule: "output-range", site: "generation" }],
        },
      },
    })
    const events = await Array.fromAsync(client.stream(request))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: "error",
      error: {
        code: "INVALID_ARGUMENT",
        legacyErrorEvent: true,
        modelFailure: { reason: "output-limit" },
      },
    })
  })

  it("rejects open tool groups and mismatched bindings with structured validation evidence", async () => {
    const client = api.createOpenAICompatibleClient({
      apiKey: "sk-synthetic",
      baseUrl: "https://gateway.example.test",
      model: "model-a",
      fetch: async () => {
        throw new Error("must not fetch")
      },
    })
    await expect(
      client.prepare({
        messages: [
          {
            role: "assistant",
            content: "",
            toolCalls: [{ id: "call_1", name: "read", args: {} }],
          },
        ],
        tools: [],
        systemPrompt: "",
      }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      modelFailure: {
        reason: "message-order",
        validation: {
          status: "invalid",
          issues: [{ rule: "tool-group", site: "messages" }],
        },
      },
    })
    await expect(
      api.createOpenAICompatibleClient({
        apiKey: "sk-synthetic",
        baseUrl: "https://gateway.example.test",
        model: "model-a",
        options: { model: "other-model" },
        fetch: async () => new Response("data: [DONE]\n\n"),
      }).prepare({ messages: [], tools: [], systemPrompt: "" }),
    ).rejects.toMatchObject({
      code: "INVALID_ARGUMENT",
      modelFailure: {
        reason: "binding",
        validation: { status: "invalid", issues: [{ rule: "binding", site: "model" }] },
      },
    })
    // options.model replaces the body model after defaults; the validator
    // reports the selected-binding mismatch instead of accepting it.
  })
})
