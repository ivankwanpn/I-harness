import { describe, expect, it } from "vitest"
import * as api from "@ih-neo/model-openai-responses"
import { baseConfig, baseRequest, makeClient, readTool, recordingFetch, streamClient, textFrames, writeTool } from "./support.mjs"

const nativeProfile = { mode: "hosted", models: ["gpt-5.2"] }
const nativeRequest = { mode: "hosted", candidates: ["read"] }
const nativeConfig = (overrides = {}) => ({ ...baseConfig(), nativeToolSearch: nativeProfile, ...overrides })
const nativeBaseRequest = (overrides = {}) =>
  baseRequest({ tools: [readTool, writeTool], nativeToolSearch: nativeRequest, ...overrides })

const hostedCall = (overrides = {}) => ({
  type: "tool_search_call",
  id: "ts_1",
  call_id: null,
  execution: "server",
  arguments: { query: "read file" },
  status: "completed",
  ...overrides,
})
const hostedOutput = (overrides = {}) => ({
  type: "tool_search_output",
  id: "tso_1",
  call_id: null,
  execution: "server",
  status: "completed",
  tools: [{ type: "function", name: "read", description: readTool.description, parameters: readTool.inputSchema }],
  ...overrides,
})

function hostedFrames({ call = hostedCall(), output = hostedOutput(), finalText = false, callTool = true } = {}) {
  const frames = [
    { type: "response.output_item.added", output_index: 0, item: { ...call, status: "in_progress" } },
    { type: "response.output_item.done", output_index: 0, item: call },
    { type: "response.output_item.added", output_index: 1, item: { ...output, status: "in_progress", tools: [] } },
    { type: "response.output_item.done", output_index: 1, item: output },
  ]
  const snapshot = [call, output]
  if (callTool) {
    const fn = { id: "fc_1", type: "function_call", call_id: "call_1", name: "read", arguments: '{"path":"a"}', status: "completed" }
    frames.push(
      { type: "response.output_item.added", output_index: 2, item: { ...fn, arguments: "", status: "in_progress" } },
      { type: "response.function_call_arguments.delta", output_index: 2, item_id: "fc_1", delta: '{"path":"a"}' },
      { type: "response.function_call_arguments.done", output_index: 2, item_id: "fc_1", name: "read", arguments: '{"path":"a"}' },
      { type: "response.output_item.done", output_index: 2, item: fn },
    )
    snapshot.push(fn)
  }
  if (finalText) {
    const text = "Finished answer."
    frames.push(
      { type: "response.output_item.added", output_index: callTool ? 3 : 2, item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] } },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: callTool ? 3 : 2, content_index: 0, delta: text },
      { type: "response.output_item.done", output_index: callTool ? 3 : 2, item: { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] } },
    )
    snapshot.push({ id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] })
  }
  frames.push({ type: "response.completed", response: { status: "completed", output: snapshot, usage: { input_tokens: 10, output_tokens: 3 } } })
  return frames
}

async function run(config, request, frames) {
  const calls = []
  const client = api.createOpenAIClient({ ...config, fetch: recordingFetch(frames, calls) })
  const events = await streamClient(client, request)
  return { calls, events, continuation: events.find((event) => event.type === "end")?.providerContinuation }
}
async function rejection(promise) {
  try { await promise } catch (error) { return error }
  throw new Error("expected rejection")
}

describe("OpenAI Responses hosted native tool search", () => {
  it("emits the verified hosted contract only for explicit official opt-in and keeps default-off requests byte-identical", async () => {
    const calls = []
    const { client } = makeClient(nativeConfig({ options: { tools: [{ type: "raw" }] } }), textFrames(), calls)
    const prepared = await client.prepare(nativeBaseRequest())
    expect(prepared.validation.status).not.toBe("invalid")
    await Array.fromAsync(prepared.stream())
    expect(calls[0].body.tools).toEqual([
      { type: "tool_search" },
      { ...readTool, type: "function", parameters: readTool.inputSchema, defer_loading: true },
      { ...writeTool, type: "function", parameters: writeTool.inputSchema },
    ].map((tool, index) => index === 0 ? tool : { type: "function", name: tool.name, description: tool.description, parameters: tool.parameters, ...(tool.defer_loading ? { defer_loading: true } : {}) }))
    expect(calls[0].body.tool_choice).toBeUndefined()
    expect(calls[0].body.tools[1].defer_loading).toBe(true)
    expect(calls[0].body.tools[2].defer_loading).toBeUndefined()

    const baselineCalls = []
    const baseline = makeClient(baseConfig(), textFrames(), baselineCalls)
    await Array.fromAsync((await baseline.client.prepare(nativeBaseRequest())).stream())
    const oldSerialized = baselineCalls[0].serialized

    const variants = [
      { config: baseConfig(), request: nativeBaseRequest() },
      { config: nativeConfig(), request: baseRequest({ tools: [readTool, writeTool] }) },
      { config: nativeConfig({ model: "unverified-model" }), request: nativeBaseRequest() },
      { config: nativeConfig({ baseUrl: "https://gateway.example.test/v1" }), request: nativeBaseRequest() },
      { config: nativeConfig({ baseUrl: "https://api.x.ai" }), request: nativeBaseRequest() },
      { config: nativeConfig({ baseUrl: "https://api.deepseek.com/v1" }), request: nativeBaseRequest() },
      { config: nativeConfig({ baseUrl: "https://example.openai.com/v1" }), request: nativeBaseRequest() },
      {
        config: { ...baseConfig({ apiKey: "", codexSubscription: true }), nativeToolSearch: nativeProfile, resolveCodexAuth: async () => ({ accessToken: "codex-access-synthetic", accountId: "account-123", authEpoch: "epoch-1" }) },
        request: nativeBaseRequest(),
      },
    ]
    for (const variant of variants) {
      const c = []
      const { client: current } = makeClient(variant.config, textFrames(), c)
      await Array.fromAsync((await current.prepare(variant.request)).stream())
      expect(c[0].serialized).not.toContain("tool_search")
      expect(c[0].serialized).not.toContain("defer_loading")
      if (variant.config.model === "gpt-5.2" && variant.config.apiKey) {
        const reference = []
        const old = makeClient({ ...baseConfig(), ...(variant.config.baseUrl ? { baseUrl: variant.config.baseUrl } : {}) }, textFrames(), reference)
        await Array.fromAsync((await old.client.prepare(variant.request)).stream())
        expect(c[0].serialized).toBe(reference[0].serialized)
      }
    }
    expect(oldSerialized).not.toContain("tool_search")
  })

  it("rejects unknown or malformed native configuration at construction instead of silently using the ordinary wire", () => {
    const fetch = recordingFetch([{ type: "message_completed" }], [])
    const bad = [
      { nativeToolSearch: null },
      { nativeToolSearch: [] },
      { nativeToolSearch: "hosted" },
      { nativeToolSearch: { mode: "disabled", models: ["gpt-5.2"] } },
      { nativeToolSearch: { mode: "anthropic-server-regex", models: ["gpt-5.2"] } },
      { nativeToolSearch: { mode: "hosted", models: [] } },
      { nativeToolSearch: { mode: "hosted", models: [""] } },
      { nativeToolSearch: { mode: "hosted", models: ["gpt-5.2", "gpt-5.2"] } },
      { nativeToolSearch: { mode: "hosted", models: ["gpt-5.2"], extra: true } },
      { nativeToolSearch: { mode: "hosted" } },
      { nativeProgrammatic: { mode: "anthropic-hosted-code-execution", models: ["gpt-5.2"] } },
      { nativeProgrammatic: { mode: "disabled", models: ["gpt-5.2"] } },
      { nativeProgrammatic: { mode: "openai-hosted", models: [] } },
      { nativeProgrammatic: { mode: "openai-hosted", models: ["gpt-5.2"], extra: true } },
    ]
    for (const override of bad) {
      expect(() => api.createOpenAIClient({ ...baseConfig(), ...override, fetch }), JSON.stringify(override)).toThrow(/configuration is invalid/)
    }
    expect(() => api.openAIResponsesExtensionPorts({ nativeToolSearch: { mode: "disabled", models: ["gpt-5.2"] } }))
      .toThrow(/configuration is invalid/)
    // Absent stays default-off and valid profiles on ineligible routes still construct.
    expect(() => api.createOpenAIClient({ ...baseConfig(), fetch })).not.toThrow()
    expect(() => api.createOpenAIClient({ ...nativeConfig({ baseUrl: "https://gateway.example.test/v1" }), fetch })).not.toThrow()
  })

  it("streams only the ordinary function call and retains hosted items as opaque native continuation", async () => {
    const { events, continuation } = await run(nativeConfig(), nativeBaseRequest(), hostedFrames())
    expect(events.filter((event) => event.type === "tool_call")).toEqual([
      { type: "tool_call", call: { id: "call_1", name: "read", args: { path: "a" } } },
    ])
    expect(events.some((event) => event.type === "tool_call" && event.call.name === "tool_search")).toBe(false)
    expect(continuation.nativeToolSearch).toEqual({ mode: "hosted" })
    expect(continuation.nativeItems).toEqual([hostedCall(), hostedOutput()])
    expect(continuation.outputOrder).toEqual([
      { kind: "native", index: 0 },
      { kind: "native", index: 1 },
      { kind: "tool", index: 0 },
    ])
    expect(Object.getPrototypeOf(continuation.nativeItems[0])).toBe(Object.prototype)
  })

  it("replays hosted items in unchanged original positions, including hosted-search followed only by text", async () => {
    const first = await run(nativeConfig(), nativeBaseRequest(), hostedFrames())
    const assistant = { role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "read", args: { path: "a" } }], providerContinuation: first.continuation }
    const calls = []
    const { client } = makeClient(nativeConfig(), textFrames(), calls)
    await Array.fromAsync((await client.prepare(nativeBaseRequest({ messages: [
      { role: "user", content: "hello" },
      assistant,
      { role: "tool", toolCallId: "call_1", content: "contents" },
    ] }))).stream())
    expect(calls[0].body.input.map((item) => item.type ?? item.role)).toEqual(["user", "tool_search_call", "tool_search_output", "function_call", "function_call_output"])
    expect(calls[0].body.input[1]).toEqual(hostedCall())
    expect(calls[0].body.input[2]).toEqual(hostedOutput())
    expect(calls[0].body.input[3]).toMatchObject({ type: "function_call", call_id: "call_1", name: "read" })

    const hostedOnly = await run(nativeConfig(), nativeBaseRequest(), hostedFrames({ callTool: false, finalText: true }))
    expect(hostedOnly.events.filter((event) => event.type === "tool_call")).toEqual([])
    expect(hostedOnly.continuation.nativeItems).toEqual([hostedCall(), hostedOutput()])
    expect(hostedOnly.continuation.outputOrder).toEqual([
      { kind: "native", index: 0 },
      { kind: "native", index: 1 },
      { kind: "text", text: "Finished answer." },
    ])
    const nextCalls = []
    const { client: next } = makeClient(nativeConfig(), textFrames(), nextCalls)
    await Array.fromAsync((await next.prepare(nativeBaseRequest({ messages: [
      { role: "user", content: "hello" },
      { role: "assistant", content: "Finished answer.", providerContinuation: hostedOnly.continuation },
      { role: "user", content: "follow up" },
    ] }))).stream())
    expect(nextCalls[0].body.input.map((item) => item.type ?? item.role)).toEqual(["user", "tool_search_call", "tool_search_output", "assistant", "user"])
    expect(nextCalls[0].body.input[3].content).toBe("Finished answer.")
  })

  it("fails closed on malformed hosted items, pairing, status, changed arguments and ordering", async () => {
    const bad = [
      hostedFrames({ call: hostedCall({ execution: "client" }) }),
      hostedFrames({ call: hostedCall({ call_id: "call_server" }) }),
      hostedFrames({ output: hostedOutput({ execution: "client" }) }),
      hostedFrames({ call: hostedCall({ status: "in_progress" }) }),
      hostedFrames({ output: hostedOutput({ tools: [{ type: "function", name: "admin", description: "hidden", parameters: {} }] }) }),
      hostedFrames().map((frame) => frame.type === "response.output_item.done" && frame.output_index === 0 ? { ...frame, item: { ...frame.item, arguments: { query: "changed" } } } : frame),
    ]
    // remove the paired output from one otherwise valid stream
    bad.push(hostedFrames({ finalText: true, callTool: false }).filter((frame) => frame.type !== "response.output_item.done" || frame.output_index !== 1 || frame.item.type !== "tool_search_output").map((frame) => frame.type === "response.completed" ? { ...frame, response: { ...frame.response, output: frame.response.output.filter((item) => item.type !== "tool_search_output") } } : frame))
    // output before its call
    const reversed = hostedFrames()
    reversed[0] = { ...reversed[0], output_index: 0, item: { ...hostedOutput(), status: "in_progress", tools: [] } }
    reversed[1] = { ...reversed[1], output_index: 0, item: hostedOutput() }
    reversed[2] = { ...reversed[2], output_index: 1, item: { ...hostedCall(), status: "in_progress", arguments: {} } }
    reversed[3] = { ...reversed[3], output_index: 1, item: hostedCall() }
    reversed[reversed.length - 1] = { ...reversed[reversed.length - 1], response: { ...reversed.at(-1).response, output: [hostedOutput(), hostedCall(), reversed.at(-1).response.output[2]] } }
    bad.push(reversed)
    for (const frames of bad) {
      const { events, continuation } = await run(nativeConfig(), nativeBaseRequest(), frames)
      expect(events.some((event) => event.type === "error"), JSON.stringify(frames[0])).toBe(true)
      expect(events.some((event) => event.type === "end")).toBe(false)
      expect(continuation).toBeUndefined()
    }
  })

  it("fails closed when same-route native replay items are missing, reordered or tampered, but cross-route drops opaque items", async () => {
    const first = await run(nativeConfig(), nativeBaseRequest(), hostedFrames())
    const base = first.continuation
    const assistant = (continuation) => ({ role: "assistant", content: "", toolCalls: [{ id: "call_1", name: "read", args: { path: "a" } }], providerContinuation: continuation })
    const messages = (continuation) => [
      { role: "user", content: "hello" },
      assistant(continuation),
      { role: "tool", toolCallId: "call_1", content: "contents" },
    ]
    const tampered = [
      { ...base, nativeItems: undefined },
      { ...base, nativeItems: [] },
      { ...base, nativeToolSearch: undefined },
      { ...base, outputOrder: [base.outputOrder[1], base.outputOrder[0], base.outputOrder[2]] },
      { ...base, nativeItems: [base.nativeItems[0], { ...base.nativeItems[1], call_id: "x" }] },
      { ...base, outputOrder: [{ kind: "native", index: 0 }, { kind: "tool", index: 0 }] },
    ]
    for (const continuation of tampered) {
      const calls = []
      const { client } = makeClient(nativeConfig(), textFrames(), calls)
      const error = await rejection(client.prepare(nativeBaseRequest({ messages: messages(continuation) })))
      expect(error.modelFailure).toMatchObject({ validation: { issues: [{ rule: "native-replay", site: "native" }] } })
      expect(calls).toHaveLength(0)
    }
    const changedProviderCalls = []
    const { client: changedProvider } = makeClient(nativeConfig({ providerId: "other-route" }), textFrames(), changedProviderCalls)
    const mismatch = await rejection(changedProvider.prepare(nativeBaseRequest({ messages: messages(base) })))
    expect(mismatch.modelFailure).toMatchObject({ validation: { issues: [{ rule: "native-replay" }] } })
    expect(changedProviderCalls).toHaveLength(0)

    for (const config of [baseConfig(), nativeConfig({ baseUrl: "https://gateway.example.test/v1" }), nativeConfig({ nativeToolSearch: undefined })]) {
      const calls = []
      const { client } = makeClient(config, textFrames(), calls)
      await Array.fromAsync((await client.prepare(nativeBaseRequest({ messages: messages(base) }))).stream())
      expect(calls[0].body.tools.some((tool) => tool.type === "tool_search" || tool.defer_loading)).toBe(false)
      expect(JSON.stringify(calls[0].body.input)).not.toContain("tool_search")
      expect(calls[0].body.input.map((item) => item.type ?? item.role)).toEqual(["user", "function_call", "function_call_output"])
    }
  })
})
