import { describe, expect, it } from "vitest"
import * as api from "@ih-neo/model-anthropic"
import { baseConfig, baseRequest, pngBase64, readTool, recordingFetch, sse, writeTool } from "./support.mjs"

const official = "https://api.anthropic.com"
const model = "claude-sonnet-4-6"
const mode = "anthropic-hosted-code-execution"
const otherTool = { name: "other", description: "Other tool", inputSchema: { type: "object", properties: {} } }
const profile = (overrides = {}) => ({ mode, models: [model], ...overrides })
const programmatic = (overrides = {}) => ({ mode, candidates: ["read", "write"], programmaticOnly: ["write"], ...overrides })
const requestFor = (overrides = {}) => baseRequest({ tools: [readTool, writeTool, otherTool], nativeProgrammatic: programmatic(), ...overrides })
const config = (overrides = {}) => ({ ...baseConfig(), apiKey: "sk-ant-synthetic-native", baseUrl: official, model, providerId: "route", nativeProgrammatic: profile(), ...overrides })
const container = { id: "container_xyz789", expires_at: "2026-01-20T14:30:00Z", skills: null }

function pauseFrames({ containerValue = container, containerOnDelta = true, text = "I'll check.", server = true, callId = "toolu_abc", name = "read", args = '{"path":"a.txt"}', caller = "default", omitCaller = false, direct = true, code = 'await read({"path":"a.txt"})' } = {}) {
  const actualCaller = caller === "default" ? { type: "code_execution_20260120", tool_id: "srvtoolu_1" } : caller
  const frames = [{ type: "message_start", message: { usage: { input_tokens: 15, output_tokens: 1 }, ...(containerValue !== undefined ? { container: containerValue } : {}) } }]
  let index = 0
  if (text) {
    frames.push(
      { type: "content_block_start", index, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index, delta: { type: "text_delta", text } },
      { type: "content_block_stop", index },
    )
    index++
  }
  if (server) {
    frames.push(
      { type: "content_block_start", index, content_block: { type: "server_tool_use", id: "srvtoolu_1", name: "code_execution", input: {} } },
      { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify({ code }) } },
      { type: "content_block_stop", index },
    )
    index++
  }
  if (callId) {
    frames.push(
      { type: "content_block_start", index, content_block: { type: "tool_use", id: callId, name, input: {}, ...(!omitCaller && actualCaller !== undefined ? { caller: actualCaller } : {}) } },
      { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: args } },
      { type: "content_block_stop", index },
    )
    index++
  }
  if (direct) {
    frames.push(
      { type: "content_block_start", index, content_block: { type: "tool_use", id: "toolu_direct", name: "other", input: {}, caller: { type: "direct" } } },
      { type: "content_block_stop", index },
    )
    index++
  }
  frames.push(
    { type: "message_delta", delta: { stop_reason: "tool_use", ...(containerOnDelta && containerValue !== undefined ? { container: containerValue } : {}) }, usage: { output_tokens: 9 } },
    { type: "message_stop" },
  )
  return frames
}

function finalFrames({ containerValue = container, result = { type: "code_execution_result", stdout: "done", stderr: "", return_code: 0, content: [] }, text = "Final answer" } = {}) {
  return [
    { type: "message_start", message: { usage: { input_tokens: 20, output_tokens: 1 }, ...(containerValue !== undefined ? { container: containerValue } : {}) } },
    { type: "content_block_start", index: 0, content_block: { type: "code_execution_tool_result", tool_use_id: "srvtoolu_1", content: result } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 1, delta: { type: "text_delta", text } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
    { type: "message_stop" },
  ]
}

async function run(cfg, request, frames) {
  const calls = []
  const client = api.createAnthropicClient({ ...cfg, fetch: recordingFetch(frames, calls) })
  const prepared = await client.prepare(request)
  const events = await Array.fromAsync(prepared.stream())
  return { calls, events, prepared, end: events.find(event => event.type === "end") }
}

async function rejection(promise) {
  try { await promise } catch (error) { return error }
  throw new Error("expected rejection")
}

describe("Anthropic hosted programmatic tool calling", () => {
  it("emits host-owned code execution tool and allowed_callers classification only behind explicit gates", async () => {
    const { calls, prepared } = await run(config(), requestFor(), [{ type: "message_start", message: {} }, { type: "message_stop" }])
    expect(prepared.validation.status).not.toBe("invalid")
    expect(calls[0].body.tools).toEqual([
      { type: "code_execution_20260120", name: "code_execution" },
      { name: "read", description: readTool.description, input_schema: readTool.inputSchema, allowed_callers: ["direct", "code_execution_20260120"] },
      { name: "write", description: writeTool.description, input_schema: writeTool.inputSchema, allowed_callers: ["code_execution_20260120"] },
      { name: "other", description: otherTool.description, input_schema: otherTool.inputSchema },
    ])
    expect(calls[0].body.container).toBeUndefined()
    expect(calls[0].body.tool_choice).toBeUndefined()

    const explicit = await run(config(), requestFor({ nativeProgrammatic: programmatic({ explicitDirect: true }) }), [{ type: "message_start", message: {} }, { type: "message_stop" }])
    expect(explicit.calls[0].body.tools.at(-1).allowed_callers).toEqual(["direct"])

    const baselineCalls = []
    const baselineClient = api.createAnthropicClient({ ...config({ nativeProgrammatic: undefined }), fetch: recordingFetch([{ type: "message_start", message: {} }, { type: "message_stop" }], baselineCalls) })
    await Array.fromAsync((await baselineClient.prepare(baseRequest({ tools: [readTool, writeTool, otherTool] }))).stream())
    const baseline = baselineCalls[0].serialized
    expect(baseline).not.toContain("code_execution")
    expect(baseline).not.toContain("allowed_callers")

    for (const [cfg, req] of [
      [config({ nativeProgrammatic: undefined }), requestFor()],
      [config(), baseRequest({ tools: [readTool, writeTool, otherTool] })],
      [config(), baseRequest({ tools: [readTool, writeTool, otherTool], nativeProgrammatic: { mode: "openai-hosted", candidates: ["read"] } })],
      [config({ model: "unverified-model" }), requestFor()],
      [config({ baseUrl: "https://gateway.example.test" }), requestFor()],
      [config({ baseUrl: "https://api.anthropic.com/v1" }), requestFor()],
      [config({ apiKey: "" }), requestFor()],
      [config({ nativeProgrammatic: { mode: "openai-hosted", models: [model] } }), requestFor()],
    ]) {
      const c = []
      const client = api.createAnthropicClient({ ...cfg, fetch: recordingFetch([{ type: "message_start", message: {} }, { type: "message_stop" }], c) })
      await Array.fromAsync((await client.prepare(req)).stream())
      expect(c[0].serialized).not.toContain("code_execution")
      expect(c[0].serialized).not.toContain("allowed_callers")
      if (cfg.model === model && cfg.baseUrl === official && cfg.apiKey)
        expect(c[0].serialized).toBe(baseline)
    }
  })

  it("rejects conflicts with native search and unsafe or unknown host classification before fetch", async () => {
    const cases = [
      [config(), requestFor({ nativeToolSearch: { mode: "anthropic-server-regex", candidates: ["read"] } })],
      [config({ nativeToolSearch: profile({ mode: "anthropic-server-regex" }) }), requestFor({ nativeToolSearch: { mode: "anthropic-server-regex", candidates: ["read"] } })],
      [config(), requestFor({ nativeProgrammatic: programmatic({ candidates: ["missing"] }) })],
      [config(), requestFor({ nativeProgrammatic: programmatic({ candidates: ["read", "read"] }) })],
      [config(), requestFor({ nativeProgrammatic: programmatic({ programmaticOnly: ["other"] }) })],
      [config(), requestFor({ nativeProgrammatic: programmatic({ programmaticOnly: ["read", "read"] }) })],
      [config(), requestFor({ tools: [{ ...readTool, allowed_callers: ["direct"] }, writeTool], nativeProgrammatic: programmatic({ candidates: ["read"] }) })],
      [config(), requestFor({ tools: [{ ...readTool, type: "code_execution" }, writeTool], nativeProgrammatic: programmatic({ candidates: ["read"] }) })],
      [config(), requestFor({ tools: [{ name: "code_execution", description: "x", inputSchema: { type: "object" } }, readTool], nativeProgrammatic: programmatic({ candidates: ["read"] }) })],
      [config({ options: { container: "container_forged" } }), requestFor()],
      [config({ options: { tool_choice: { type: "tool", name: "write" } } }), requestFor()],
      [config({ options: { tool_choice: { type: "any" } } }), requestFor()],
      [config({ options: { tool_choice: { type: "auto", disable_parallel_tool_use: true } } }), requestFor()],
    ]
    for (const [cfg, req] of cases) {
      const calls = []
      const client = api.createAnthropicClient({ ...cfg, fetch: recordingFetch([{ type: "message_start", message: {} }, { type: "message_stop" }], calls) })
      const error = await rejection(client.prepare(req))
      expect(error.code).toBe("INVALID_ARGUMENT")
      expect(calls).toHaveLength(0)
    }
  })

  it("folds code execution pause, emits ordinary calls with caller metadata, and replays raw items/container/order and tool results", async () => {
    const first = await run(config(), requestFor(), pauseFrames())
    expect(first.events.filter(event => event.type === "tool_call")).toEqual([
      { type: "tool_call", call: { id: "toolu_abc", name: "read", args: { path: "a.txt" }, caller: { type: "program", caller_id: "srvtoolu_1" } } },
      { type: "tool_call", call: { id: "toolu_direct", name: "other", args: {} } },
    ])
    const cont = first.end.providerContinuation
    expect(cont.nativeProgrammatic).toEqual({ mode })
    expect(cont.nativeItems).toEqual([{ type: "server_tool_use", id: "srvtoolu_1", name: "code_execution", input: { code: 'await read({"path":"a.txt"})' } }])
    expect(cont.programCallers).toEqual([
      { call_id: "toolu_abc", caller: { type: "code_execution_20260120", tool_id: "srvtoolu_1" } },
      { call_id: "toolu_direct", caller: { type: "direct" } },
    ])
    expect(cont.nativeContainer).toEqual(container)
    expect(cont.contentOrder).toEqual([
      { kind: "text", text: "I'll check." }, { kind: "native", index: 0 }, { kind: "tool", index: 0 }, { kind: "tool", index: 1 },
    ])
    expect(typeof cont.nativeProgrammaticFingerprint).toBe("string")
    expect(first.prepared.validation.status).not.toBe("invalid")

    const assistant = {
      role: "assistant", content: "I'll check.",
      toolCalls: [{ id: "toolu_abc", name: "read", args: { path: "a.txt" } }, { id: "toolu_direct", name: "other", args: {} }],
      providerContinuation: cont,
    }
    const messages = [
      { role: "user", content: "hello" }, assistant,
      { role: "tool", toolCallId: "toolu_abc", content: "contents" },
      { role: "tool", toolCallId: "toolu_direct", content: "ok" },
    ]
    const replayRequest = requestFor({ messages })
    const replay = await run(config(), replayRequest, finalFrames())
    expect(replay.prepared.validation.status).not.toBe("invalid")
    expect(replay.prepared.validation.native).toBe("preserved")
    expect(replay.calls[0].body.container).toBe(container.id)
    expect(replay.calls[0].body.tools).toEqual(first.calls[0].body.tools)
    expect(replay.calls[0].body.messages[1]).toEqual({
      role: "assistant",
      content: [
        { type: "text", text: "I'll check." },
        { type: "server_tool_use", id: "srvtoolu_1", name: "code_execution", input: { code: 'await read({"path":"a.txt"})' } },
        { type: "tool_use", id: "toolu_abc", name: "read", input: { path: "a.txt" }, caller: { type: "code_execution_20260120", tool_id: "srvtoolu_1" } },
        { type: "tool_use", id: "toolu_direct", name: "other", input: {}, caller: { type: "direct" } },
      ],
    })
    expect(replay.calls[0].body.messages[2]).toEqual({
      role: "user",
      content: [
        { type: "tool_result", tool_use_id: "toolu_abc", content: "contents" },
        { type: "tool_result", tool_use_id: "toolu_direct", content: "ok" },
      ],
    })
    expect(replay.calls[0].body.messages[2].content.every(block => block.type === "tool_result")).toBe(true)

    const finalCont = replay.end.providerContinuation
    expect(finalCont.nativeProgrammatic).toEqual({ mode })
    expect(finalCont.nativeItems).toEqual([
      { type: "code_execution_tool_result", tool_use_id: "srvtoolu_1", content: { type: "code_execution_result", stdout: "done", stderr: "", return_code: 0, content: [] } },
    ])
    expect(finalCont.programCallers).toEqual([])
    expect(finalCont.nativeContainer).toEqual(container)

    const follow = await run(config(), requestFor({ messages: [
      ...messages,
      { role: "assistant", content: "Final answer", providerContinuation: finalCont },
      { role: "user", content: "follow up" },
    ] }), [{ type: "message_start", message: {} }, { type: "message_stop" }])
    expect(follow.prepared.validation.status).not.toBe("invalid")
    expect(follow.prepared.validation.native).toBe("preserved")
    expect(follow.calls[0].body.container).toBe(container.id)
    expect(follow.calls[0].body.messages[3]).toEqual({
      role: "assistant",
      content: [
        { type: "code_execution_tool_result", tool_use_id: "srvtoolu_1", content: { type: "code_execution_result", stdout: "done", stderr: "", return_code: 0, content: [] } },
        { type: "text", text: "Final answer" },
      ],
    })
  })

  it("replays a second pause that references the still-open code run and accepts a provider error result", async () => {
    const first = await run(config(), requestFor(), pauseFrames({ direct: false }))
    const cont = first.end.providerContinuation
    const messages = [
      { role: "user", content: "hello" },
      { role: "assistant", content: "I'll check.", toolCalls: [{ id: "toolu_abc", name: "read", args: { path: "a.txt" } }], providerContinuation: cont },
      { role: "tool", toolCallId: "toolu_abc", content: "contents" },
    ]
    const second = await run(config(), requestFor({ messages }), pauseFrames({ text: "", server: false, callId: "toolu_second", args: '{"value":2}', name: "write", direct: false }))
    expect(second.prepared.validation.status).not.toBe("invalid")
    expect(second.events.filter(event => event.type === "tool_call")).toEqual([
      { type: "tool_call", call: { id: "toolu_second", name: "write", args: { value: 2 }, caller: { type: "program", caller_id: "srvtoolu_1" } } },
    ])
    const secondCont = second.end.providerContinuation
    expect(secondCont.nativeItems).toEqual([])
    expect(secondCont.programCallers).toEqual([{ call_id: "toolu_second", caller: { type: "code_execution_20260120", tool_id: "srvtoolu_1" } }])
    const thirdMessages = [
      ...messages,
      { role: "assistant", content: "", toolCalls: [{ id: "toolu_second", name: "write", args: { value: 2 } }], providerContinuation: secondCont },
      { role: "tool", toolCallId: "toolu_second", content: "written" },
    ]
    const third = await run(config(), requestFor({ messages: thirdMessages }), finalFrames({ result: { type: "code_execution_tool_result_error", error_code: "execution_time_exceeded" } }))
    expect(third.prepared.validation.status).not.toBe("invalid")
    expect(third.prepared.validation.native).toBe("preserved")
    expect(third.calls[0].body.container).toBe(container.id)
    expect(third.end.providerContinuation.nativeItems[0].content.type).toBe("code_execution_tool_result_error")
  })

  it("fails closed on same-route tamper/missing container but strips opaque items and caller across routes with canonical fallback", async () => {
    const first = await run(config(), requestFor(), pauseFrames())
    const base = first.end.providerContinuation
    const messages = continuation => [
      { role: "user", content: "hello" },
      { role: "assistant", content: "I'll check.", toolCalls: [{ id: "toolu_abc", name: "read", args: { path: "a.txt" } }, { id: "toolu_direct", name: "other", args: {} }], providerContinuation: continuation },
      { role: "tool", toolCallId: "toolu_abc", content: "contents" },
      { role: "tool", toolCallId: "toolu_direct", content: "ok" },
    ]
    const tampered = [
      { ...base, nativeItems: [{ ...base.nativeItems[0], input: { code: "changed()" } }] },
      { ...base, nativeItems: [] },
      { ...base, nativeProgrammatic: undefined },
      { ...base, nativeProgrammatic: { mode: "openai-hosted" } },
      { ...base, programCallers: [{ call_id: "toolu_abc", caller: { type: "code_execution_20260120", tool_id: "srvtoolu_unknown" } }, base.programCallers[1]] },
      { ...base, programCallers: [base.programCallers[0]] },
      { ...base, programCallers: [{ call_id: "toolu_abc", caller: { type: "code_execution_20260120", tool_id: "srvtoolu_1", extra: true } }, base.programCallers[1]] },
      { ...base, programCallers: [{ call_id: "toolu_abc", caller: { type: "code_execution_20260120", tool_id: "srvtoolu_1" } }, { call_id: "toolu_direct", caller: { type: "direct", extra: 1 } }] },
      { ...base, nativeContainer: undefined },
      { ...base, nativeContainer: { ...container, id: "container_other" } },
      { ...base, nativeContainer: { ...container, extra: true } },
      { ...base, nativeProgrammaticFingerprint: "tampered" },
      { ...base, contentOrder: [base.contentOrder[1], base.contentOrder[0], base.contentOrder[2], base.contentOrder[3]] },
      { ...base, nativeItems: [{ ...base.nativeItems[0], name: "tool_search_tool_regex" }] },
      { ...base, nativeItems: [{ ...base.nativeItems[0], input: { code: 42 } }] },
    ]
    for (const continuation of tampered) {
      const calls = []
      const client = api.createAnthropicClient({ ...config(), fetch: recordingFetch([{ type: "message_start", message: {} }, { type: "message_stop" }], calls) })
      const error = await rejection(client.prepare(requestFor({ messages: messages(continuation) })))
      expect(error.modelFailure).toMatchObject({ validation: { issues: [{ rule: "native-replay", site: "native" }] } })
      expect(calls).toHaveLength(0)
    }
    for (const cfg of [
      config({ baseUrl: "https://gateway.example.test" }),
      config({ nativeProgrammatic: undefined }),
      config({ providerId: "other-route" }),
    ]) {
      const fallback = await run(cfg, requestFor({ messages: messages(base) }), [{ type: "message_start", message: {} }, { type: "message_stop" }])
      expect(fallback.prepared.validation.status).not.toBe("invalid")
      expect(fallback.calls[0].body.container).toBeUndefined()
      expect(fallback.calls[0].serialized).not.toContain("server_tool_use")
      expect(fallback.calls[0].serialized).not.toContain("code_execution_tool_result")
      if (cfg.providerId !== "other-route") expect(fallback.calls[0].serialized).not.toContain("allowed_callers")
      expect(JSON.stringify(fallback.calls[0].body.messages)).not.toContain("caller")
      expect(fallback.calls[0].body.messages[1]).toEqual({
        role: "assistant",
        content: [
          { type: "text", text: "I'll check." },
          { type: "tool_use", id: "toolu_abc", name: "read", input: { path: "a.txt" } },
          { type: "tool_use", id: "toolu_direct", name: "other", input: {} },
        ],
      })
      expect(fallback.calls[0].body.messages[2]).toEqual({
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_abc", content: "contents" },
          { type: "tool_result", tool_use_id: "toolu_direct", content: "ok" },
        ],
      })
      if (cfg.baseUrl !== "https://gateway.example.test" && cfg.nativeProgrammatic === undefined)
        expect(fallback.calls[0].body.tools.every(tool => tool.type === undefined && tool.allowed_callers === undefined)).toBe(true)
    }
  })

  it("fails closed on malformed code execution blocks, callers, containers and result content without end", async () => {
    const badPause = [
      pauseFrames({ containerValue: null }),
      pauseFrames({ containerValue: { ...container, id: "" } }),
      pauseFrames({ containerValue: { ...container, extra: 1 } }),
      pauseFrames({ containerValue: { ...container, skills: "bad" } }),
      pauseFrames({ containerValue: null }),
      [{ ...pauseFrames()[0], message: { container } }, ...pauseFrames().slice(1).map(frame => frame.type === "message_delta" ? { ...frame, delta: { ...frame.delta, container: { ...container, id: "container_changed" } } } : frame)],
      pauseFrames({ omitCaller: true }),
      pauseFrames({ caller: { type: "direct", extra: 1 } }),
      pauseFrames({ caller: { type: "direct", tool_id: "srvtoolu_1" } }),
      pauseFrames({ caller: { type: "code_execution_20260120" } }),
      pauseFrames({ caller: { type: "code_execution_20260120", tool_id: "srvtoolu_missing" } }),
      pauseFrames({ caller: { type: "code_execution_20260120", tool_id: "srvtoolu_1", extra: 1 } }),
      pauseFrames({ caller: { type: "code_execution_20260301", tool_id: "srvtoolu_1" } }),
      pauseFrames({ caller: { type: "code_execution_20260120", tool_id: "srvtoolu_1" }, server: false }),
      pauseFrames({ name: "tool_search_tool_regex" }),
      pauseFrames({ server: false }),
      pauseFrames().map(frame => frame.type === "content_block_start" && frame.content_block?.type === "server_tool_use" ? { ...frame, content_block: { ...frame.content_block, extra: true } } : frame),
      pauseFrames().map(frame => frame.type === "content_block_start" && frame.content_block?.type === "server_tool_use" ? { ...frame, content_block: { ...frame.content_block, name: "tool_search_tool_regex" } } : frame),
      [{ type: "message_start", message: { container } }, { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "s1", name: "code_execution", input: { code: 42 } } }, { type: "content_block_stop", index: 0 }, { type: "message_stop" }],
      [{ type: "message_start", message: { container } }, { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "s1", name: "code_execution", input: { code: "x", extra: 1 } } }, { type: "content_block_stop", index: 0 }, { type: "message_stop" }],
      [{ type: "message_start", message: { container } }, { type: "content_block_start", index: 0, content_block: { type: "server_tool_use", id: "s1", name: "code_execution", input: { code: "x" } } }, { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"code":"y"}' } }, { type: "content_block_stop", index: 0 }, { type: "message_stop" }],
      [{ type: "message_start", message: { container } }, { type: "content_block_start", index: 0, content_block: { type: "code_execution_tool_result", tool_use_id: "srvtoolu_unknown", content: { type: "code_execution_result", stdout: "", stderr: "", return_code: 0, content: [] } } }, { type: "content_block_stop", index: 0 }, { type: "message_stop" }],
    ]
    for (const [index, frames] of badPause.entries()) {
      const { events } = await run(config(), requestFor(), frames)
      expect(events.some(event => event.type === "error"), `case ${index}: ${sse(frames).slice(0, 180)}`).toBe(true)
      expect(events.some(event => event.type === "end"), `case ${index}`).toBe(false)
    }
    // A provider caller on an ordinary legacy/search route is rejected.
    const plain = await run(config({ nativeProgrammatic: undefined }), baseRequest({ tools: [readTool, otherTool] }), pauseFrames({ server: false, code: undefined }))
    expect(plain.events.some(event => event.type === "error")).toBe(true)
    expect(plain.events.some(event => event.type === "end")).toBe(false)

    const first = await run(config(), requestFor(), pauseFrames({ direct: false }))
    const cont = first.end.providerContinuation
    const messages = [
      { role: "user", content: "hello" },
      { role: "assistant", content: "I'll check.", toolCalls: [{ id: "toolu_abc", name: "read", args: { path: "a.txt" } }], providerContinuation: cont },
      { role: "tool", toolCallId: "toolu_abc", content: "contents" },
    ]
    const badResults = [
      { type: "code_execution_result", stdout: 42, stderr: "", return_code: 0, content: [] },
      { type: "code_execution_result", stdout: "", stderr: "", return_code: 0, content: [], extra: true },
      { type: "code_execution_result", stdout: "", stderr: "", return_code: "0", content: [] },
      { type: "code_execution_result", stdout: "", stderr: "", return_code: 0, content: [{ type: "code_execution_output", file_id: "" }] },
      { type: "code_execution_result", stdout: "", stderr: "", return_code: 0, content: [{ type: "code_execution_output", file_id: "f", extra: 1 }] },
      { type: "code_execution_result", stdout: "", stderr: "", return_code: 0, content: "bad" },
      { type: "encrypted_code_execution_result", encrypted_stdout: "", stderr: "", return_code: 0, content: [], extra: 1 },
      { type: "code_execution_tool_result_error", error_code: "not_a_code" },
      { type: "code_execution_tool_result_error", error_code: "unavailable", extra: 1 },
      { type: "unknown_result" },
    ]
    for (const [index, result] of badResults.entries()) {
      const { events } = await run(config(), requestFor({ messages }), finalFrames({ result }))
      expect(events.some(event => event.type === "error"), `result ${index}`).toBe(true)
      expect(events.some(event => event.type === "end"), `result ${index}`).toBe(false)
    }
    const missingContainer = await run(config(), requestFor({ messages }), finalFrames({ containerValue: null }))
    expect(missingContainer.events.some(event => event.type === "error")).toBe(true)
    expect(missingContainer.events.some(event => event.type === "end")).toBe(false)
    // A programmatic tool result with an image part is rejected on replay.
    const imageResult = await (async () => {
      const calls = []
      const client = api.createAnthropicClient({ ...config({ inputModalities: ["image"] }), fetch: recordingFetch([{ type: "message_start", message: {} }, { type: "message_stop" }], calls) })
      return rejection(client.prepare(requestFor({ messages: [
        messages[0], messages[1],
        { role: "tool", toolCallId: "toolu_abc", content: [{ type: "image", image: { mediaType: "image/png", dataBase64: pngBase64 } }] },
      ] })))
    })()
    expect(imageResult.modelFailure).toMatchObject({ validation: { issues: [{ rule: "native-replay", site: "native" }] } })
  })
})
