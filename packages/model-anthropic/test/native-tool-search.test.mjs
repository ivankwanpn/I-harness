import { describe, expect, it } from "vitest"
import * as api from "@ih-neo/model-anthropic"
import { baseRequest, makeClient, readTool, recordingFetch, sse, writeTool } from "./support.mjs"

const official = "https://api.anthropic.com"
const model = "claude-sonnet-4-6"
const mode = "anthropic-server-regex"
const profile = (overrides = {}) => ({ mode, models: [model], ...overrides })
const requestFor = (overrides = {}) => baseRequest({
  tools: [readTool, writeTool],
  nativeToolSearch: { mode, candidates: ["read"] },
  ...overrides,
})
const config = (overrides = {}) => ({
  apiKey: "sk-ant-synthetic-native", baseUrl: official, model, providerId: "route",
  nativeToolSearch: profile(), ...overrides,
})

function searchFrames({ name = "tool_search_tool_regex", refs = ["read"], paired = true, second = false, result = {} } = {}) {
  const frames = [
    { type: "message_start", message: { usage: { input_tokens: 20, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "srvtoolu_1", name, input: {} } },
    { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"query":"read note"}' } },
    { type: "content_block_stop", index: 0 },
  ]
  let offset = 1
  if (paired) {
    frames.push(
      { type: "content_block_start", index: offset, content_block: {
        type: "tool_search_tool_result", tool_use_id: "srvtoolu_1",
        content: { type: "tool_search_tool_search_result", tool_references: refs.map(tool_name => ({ type: "tool_reference", tool_name })) },
        ...result,
      } },
      { type: "content_block_stop", index: offset },
    )
    offset++
  }
  if (second) {
    frames.push(
      { type: "content_block_start", index: offset, content_block: { type: "server_tool_use", id: "srvtoolu_2", name, input: { query: "write note" } } },
      { type: "content_block_stop", index: offset },
      { type: "content_block_start", index: offset + 1, content_block: {
        type: "tool_search_tool_result", tool_use_id: "srvtoolu_2",
        content: { type: "tool_search_tool_search_result", tool_references: [{ type: "tool_reference", tool_name: "write" }] },
      } },
      { type: "content_block_stop", index: offset + 1 },
    )
    offset += 2
  }
  frames.push(
    { type: "content_block_start", index: offset, content_block: { type: "tool_use", id: "toolu_1", name: "read", input: {} } },
    { type: "content_block_delta", index: offset, delta: { type: "input_json_delta", partial_json: '{"path":"note.txt"}' } },
    { type: "content_block_stop", index: offset },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
    { type: "message_stop" },
  )
  return frames
}

async function run(cfg, request, frames) {
  const calls = []
  const client = api.createAnthropicClient({ ...cfg, fetch: recordingFetch(frames, calls) })
  const prepared = await client.prepare(request)
  const events = await Array.fromAsync(prepared.stream())
  return { calls, events, prepared, end: events.find(event => event.type === "end") }
}

describe("Anthropic server tool search", () => {
  it("emits regex and bm25 versioned host-owned tools and defers exactly the authorized candidates", async () => {
    for (const [selected, type, name] of [
      ["anthropic-server-regex", "tool_search_tool_regex_20251119", "tool_search_tool_regex"],
      ["anthropic-server-bm25", "tool_search_tool_bm25_20251119", "tool_search_tool_bm25"],
    ]) {
      const calls = []
      const client = api.createAnthropicClient({
        ...config({ nativeToolSearch: profile({ mode: selected }) }),
        options: { tools: [{ type: "code_execution_20260120", name: "code_execution" }] },
        fetch: recordingFetch([{ type: "message_start", message: {} }, { type: "message_stop" }], calls),
      })
      const prepared = await client.prepare(requestFor({ nativeToolSearch: { mode: selected, candidates: ["read"] } }))
      expect(prepared.validation.status).not.toBe("invalid")
      await Array.fromAsync(prepared.stream())
      expect(calls[0].url).toBe(`${official}/v1/messages`)
      expect(calls[0].body.tools).toEqual([
        { type, name },
        { name: "read", description: readTool.description, input_schema: readTool.inputSchema, defer_loading: true },
        { name: "write", description: writeTool.description, input_schema: writeTool.inputSchema },
      ])
      expect(calls[0].body.tools[0].defer_loading).toBeUndefined()
      expect(calls[0].body.tools.some(tool => tool.type === "code_execution_20260120")).toBe(false)
      expect(calls[0].body.allow_callers).toBeUndefined()
      expect(calls[0].serialized).not.toContain("allowed_callers")
    }
  })

  it("is default-off and gated to the official direct route, listed model and matching host opt-in", async () => {
    const baselineCalls = []
    const baseline = api.createAnthropicClient({ ...config({ nativeToolSearch: undefined }), fetch: recordingFetch([{ type: "message_stop" }], baselineCalls) })
    await Array.fromAsync((await baseline.prepare(requestFor())).stream())
    const baselineSerialized = baselineCalls[0].serialized
    expect(baselineSerialized).not.toContain("tool_search")
    expect(baselineSerialized).not.toContain("defer_loading")
    for (const [cfg, req] of [
      [config(), requestFor({ nativeToolSearch: undefined })],
      [config({ model: "unlisted-model" }), requestFor()],
      [config({ nativeToolSearch: profile({ models: ["another-model"] }) }), requestFor()],
      [config({ baseUrl: "https://gateway.example.test" }), requestFor()],
      [config({ baseUrl: "https://api.anthropic.com/v1" }), requestFor()],
      [config({ apiKey: "" }), requestFor()],
      [config(), requestFor({ nativeToolSearch: { mode: "hosted", candidates: ["read"] } })],
    ]) {
      const calls = []
      const client = api.createAnthropicClient({ ...cfg, fetch: recordingFetch([{ type: "message_stop" }], calls) })
      await Array.fromAsync((await client.prepare(req)).stream())
      expect(calls[0].serialized).not.toContain("tool_search_tool_")
      expect(calls[0].serialized).not.toContain("defer_loading")
      if (cfg.model === model && cfg.baseUrl === official && cfg.apiKey && req.tools.length === 2)
        expect(calls[0].serialized).toBe(baselineSerialized)
      const body = calls[0].body
      if (body.tools.length) {
        expect(body.tools.every(tool => tool.defer_loading === undefined && tool.type === undefined)).toBe(true)
      }
    }
    for (const bad of [
      requestFor({ nativeToolSearch: { mode, candidates: ["missing"] } }),
      requestFor({ nativeToolSearch: { mode, candidates: ["read", "read"] } }),
      baseRequest({ tools: [{ ...readTool, allowed_callers: ["code_execution"] }, writeTool], nativeToolSearch: { mode, candidates: ["read"] } }),
    ]) {
      const calls = []
      const client = api.createAnthropicClient({ ...config(), fetch: recordingFetch([{ type: "message_stop" }], calls) })
      await expect(client.prepare(bad)).rejects.toThrow()
      expect(calls).toHaveLength(0)
    }
  })

  it("rejects unknown or malformed native configuration at construction instead of silently using the ordinary wire", () => {
    const fetch = recordingFetch([{ type: "message_stop" }], [])
    const bad = [
      { nativeToolSearch: null },
      { nativeToolSearch: [] },
      { nativeToolSearch: "anthropic-server-regex" },
      { nativeToolSearch: { mode: "hosted", models: [model] } },
      { nativeToolSearch: { mode: "disabled", models: [model] } },
      { nativeToolSearch: { mode: "anthropic-server-regex", models: [] } },
      { nativeToolSearch: { mode: "anthropic-server-regex", models: [""] } },
      { nativeToolSearch: { mode: "anthropic-server-regex", models: [model, model] } },
      { nativeToolSearch: { mode: "anthropic-server-regex", models: [model], extra: true } },
      { nativeToolSearch: { mode: "anthropic-server-regex" } },
      { nativeProgrammatic: { mode: "openai-hosted", models: [model] } },
      { nativeProgrammatic: { mode: "anthropic-hosted-code-execution", models: [] } },
      { nativeProgrammatic: { mode: "anthropic-hosted-code-execution", models: [model], extra: true } },
      // Well-formed recognized profiles on unverified routes/models stay default-off, but malformed shapes never do.
      { nativeToolSearch: { mode: "anthropic-server-regex", models: [model], extra: undefined } },
    ]
    for (const override of bad) {
      expect(() => api.createAnthropicClient({ ...config(), ...override, fetch }), JSON.stringify(override)).toThrow(/configuration is invalid/)
    }
    expect(() => api.anthropicNativeCapabilities({ apiKey: "sk-ant-synthetic-native", baseUrl: official, model, nativeToolSearch: { mode: "disabled", models: [model] } }))
      .toThrow(/configuration is invalid/)
    // Absent stays default-off and valid profiles on ineligible routes still construct.
    expect(() => api.createAnthropicClient({ ...config({ nativeToolSearch: undefined, nativeProgrammatic: undefined }), fetch })).not.toThrow()
    expect(() => api.createAnthropicClient({ ...config({ baseUrl: "https://gateway.example.test" }), fetch })).not.toThrow()
  })

  it("folds multiple paired search results as opaque provider evidence and publishes only the ordinary tool call", async () => {
    const { calls, events, prepared, end } = await run(config({ nativeToolSearch: profile({ models: [model] }) }),
      requestFor({ nativeToolSearch: { mode, candidates: ["read", "write"] } }), searchFrames({ second: true }))
    expect(calls[0].body.tools.slice(1).every(tool => tool.defer_loading === true)).toBe(true)
    expect(events.filter(event => event.type === "tool_call")).toEqual([
      { type: "tool_call", call: { id: "toolu_1", name: "read", args: { path: "note.txt" } } },
    ])
    expect(events.some(event => event.type === "tool_call" && event.call.name.startsWith("tool_search"))).toBe(false)
    const continuation = end.providerContinuation
    expect(continuation.kind).toBe("anthropic")
    expect(continuation.nativeToolSearch).toEqual({ mode })
    expect(continuation.nativeItems).toHaveLength(4)
    expect(continuation.nativeItems.map(item => item.type)).toEqual([
      "server_tool_use", "tool_search_tool_result", "server_tool_use", "tool_search_tool_result",
    ])
    expect(continuation.nativeItems[1].content.tool_references).toEqual([{ type: "tool_reference", tool_name: "read" }])
    expect(continuation.nativeItems[3].content.tool_references).toEqual([{ type: "tool_reference", tool_name: "write" }])
    expect(continuation.contentOrder).toEqual([
      { kind: "native", index: 0 }, { kind: "native", index: 1 }, { kind: "native", index: 2 },
      { kind: "native", index: 3 }, { kind: "tool", index: 0 },
    ])
    expect(prepared.validation.status).not.toBe("invalid")
  })

  it("replays opaque items in exact positions on the same route and strips them on cross-route/disabled fallback", async () => {
    const first = await run(config(), requestFor(), searchFrames())
    const assistant = {
      role: "assistant", content: "",
      toolCalls: [{ id: "toolu_1", name: "read", args: { path: "note.txt" } }],
      providerContinuation: first.end.providerContinuation,
    }
    const messages = [
      { role: "user", content: "hello" }, assistant,
      { role: "tool", toolCallId: "toolu_1", content: "note contents" },
    ]
    const replay = await run(config(), requestFor({ messages }), [{ type: "message_start", message: {} }, { type: "message_stop" }])
    expect(replay.prepared.validation.status).not.toBe("invalid")
    expect(replay.prepared.validation.native).toBe("preserved")
    expect(replay.calls[0].body.messages[1]).toEqual({
      role: "assistant",
      content: [
        ...first.end.providerContinuation.nativeItems,
        { type: "tool_use", id: "toolu_1", name: "read", input: { path: "note.txt" } },
      ],
    })
    expect(replay.calls[0].body.messages[2]).toEqual({
      role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_1", content: "note contents" }],
    })

    for (const cfg of [
      config({ baseUrl: "https://gateway.example.test" }),
      config({ nativeToolSearch: undefined }),
      config({ providerId: "other-route" }),
    ]) {
      const fallback = await run(cfg, requestFor({ messages }), [{ type: "message_stop" }])
      expect(fallback.prepared.validation.status).not.toBe("invalid")
      expect(JSON.stringify(fallback.calls[0].body.messages)).not.toContain("server_tool_use")
      expect(JSON.stringify(fallback.calls[0].body.messages)).not.toContain("tool_search_tool_result")
      expect(fallback.calls[0].body.messages[1]).toEqual({
        role: "assistant", content: [{ type: "tool_use", id: "toolu_1", name: "read", input: { path: "note.txt" } }],
      })
      if (cfg.providerId !== "other-route")
        expect(fallback.calls[0].body.tools.every(tool => tool.defer_loading === undefined && tool.type === undefined)).toBe(true)
    }
  })

  it("rejects tampered/malformed native replay before fetch and malformed/unrequested stream results without end", async () => {
    const first = await run(config(), requestFor(), searchFrames())
    const base = first.end.providerContinuation
    const assistant = continuation => ({
      role: "assistant", content: "",
      toolCalls: [{ id: "toolu_1", name: "read", args: { path: "note.txt" } }],
      providerContinuation: continuation,
    })
    const request = continuation => requestFor({ messages: [
      { role: "user", content: "hello" }, assistant(continuation),
      { role: "tool", toolCallId: "toolu_1", content: "note contents" },
    ] })
    for (const continuation of [
      { ...base, nativeItems: undefined },
      { ...base, nativeItems: [] },
      { ...base, nativeItems: [base.nativeItems[0], { ...base.nativeItems[1], tool_use_id: "wrong" }] },
      { ...base, nativeItems: [{ ...base.nativeItems[0], input: { query: "changed" } }, base.nativeItems[1]] },
      { ...base, nativeItems: [base.nativeItems[0], { ...base.nativeItems[1], content: { type: "tool_search_tool_search_result", tool_references: [{ type: "tool_reference", tool_name: "admin" }] } }] },
      { ...base, contentOrder: [base.contentOrder[1], base.contentOrder[0], base.contentOrder[2]] },
      { ...base, nativeToolSearch: { mode: "anthropic-server-bm25" } },
    ]) {
      const calls = []
      const client = api.createAnthropicClient({ ...config(), fetch: recordingFetch([{ type: "message_stop" }], calls) })
      const error = await client.prepare(request(continuation)).then(() => undefined, failure => failure)
      expect(error?.modelFailure).toMatchObject({ validation: { issues: [{ rule: "native-replay", site: "native" }] } })
      expect(calls).toHaveLength(0)
    }
    const malformed = [
      searchFrames({ name: "tool_search_tool_bm25" }),
      searchFrames({ refs: ["admin"] }),
      searchFrames({ paired: false }),
      searchFrames({ result: { unexpected: true } }),
      [{ type: "message_start", message: {} }, { type: "content_block_start", index: 0, content_block: { type: "tool_search_tool_result", tool_use_id: "srvtoolu_1", content: { type: "tool_search_tool_search_result", tool_references: [] } } }, { type: "message_stop" }],
    ]
    for (const frames of malformed) {
      const { events } = await run(config(), requestFor(), frames)
      expect(events.some(event => event.type === "error"), sse(frames).slice(0, 150)).toBe(true)
      expect(events.some(event => event.type === "end")).toBe(false)
    }
    const disabled = await run(config({ nativeToolSearch: undefined }), requestFor(), searchFrames())
    expect(disabled.events.some(event => event.type === "error")).toBe(true)
    expect(disabled.events.some(event => event.type === "end")).toBe(false)
  })
})
