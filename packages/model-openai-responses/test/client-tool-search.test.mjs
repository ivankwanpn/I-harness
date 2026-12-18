import { describe, expect, it } from "vitest"
import * as api from "@ih-neo/model-openai-responses"
import { baseConfig, baseRequest, makeClient, readTool, recordingFetch, streamClient, textFrames, writeTool } from "./support.mjs"

const profile = { mode: "client", models: ["gpt-5.2"] }
const description = "Search authorized deferred tools."
const parameters = {
  type: "object",
  additionalProperties: false,
  properties: { query: { type: "string" }, names: { type: "array", items: { type: "string" } } },
}
const request = { mode: "client", candidates: ["read"], description, parameters }
const config = (overrides = {}) => ({ ...baseConfig(), nativeToolSearch: profile, ...overrides })
const requestFor = (overrides = {}) => baseRequest({ tools: [readTool, writeTool], nativeToolSearch: request, ...overrides })
const clientCall = (overrides = {}) => ({
  type: "tool_search_call", id: "ts_1", call_id: "call_search_1", execution: "client",
  arguments: { query: "read" }, status: "completed", ...overrides,
})
const clientOutput = (overrides = {}) => ({
  type: "tool_search_output", execution: "client", call_id: "call_search_1", status: "completed",
  tools: [{ type: "function", name: "read", description: readTool.description, parameters: readTool.inputSchema }],
  ...overrides,
})
function clientFrames({ call = clientCall(), finalText = false } = {}) {
  const frames = [
    { type: "response.output_item.added", output_index: 0, item: { ...call, arguments: {}, status: "in_progress" } },
    { type: "response.output_item.done", output_index: 0, item: call },
  ]
  const snapshot = [call]
  if (finalText) {
    const text = "Done."
    frames.push(
      { type: "response.output_item.added", output_index: 1, item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] } },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 1, content_index: 0, delta: text },
      { type: "response.output_item.done", output_index: 1, item: { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] } },
    )
    snapshot.push({ id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] })
  }
  frames.push({ type: "response.completed", response: { status: "completed", output: snapshot, usage: { input_tokens: 10, output_tokens: 3 } } })
  return frames
}
async function run(cfg, req, frames) {
  const calls = []
  const client = api.createOpenAIClient({ ...cfg, fetch: recordingFetch(frames, calls) })
  const events = await streamClient(client, req)
  return { calls, events, continuation: events.find((event) => event.type === "end")?.providerContinuation }
}
async function rejection(promise) {
  try { await promise } catch (error) { return error }
  throw new Error("expected rejection")
}
const augmented = (continuation) => ({
  ...continuation,
  nativeItems: [...continuation.nativeItems, clientOutput()],
  outputOrder: [...continuation.outputOrder, { kind: "native", index: continuation.nativeItems.length }],
})

describe("OpenAI Responses client-executed tool search", () => {
  it("emits the client setup and deferred host candidates only for explicit direct API-key opt-in", async () => {
    const calls = []
    const { client } = makeClient(config({ options: { tools: [{ type: "raw" }] } }), textFrames(), calls)
    const prepared = await client.prepare(requestFor())
    expect(prepared.validation.status).not.toBe("invalid")
    await Array.fromAsync(prepared.stream())
    expect(calls[0].body.tools).toEqual([
      { type: "tool_search", execution: "client", description, parameters },
      { type: "function", name: "read", description: readTool.description, parameters: readTool.inputSchema, defer_loading: true },
      { type: "function", name: "write", description: writeTool.description, parameters: writeTool.inputSchema },
    ])
    expect(calls[0].body.tool_choice).toBeUndefined()
    const variants = [
      { config: baseConfig(), request: requestFor() },
      { config: config(), request: baseRequest({ tools: [readTool, writeTool] }) },
      { config: config({ model: "unverified-model" }), request: requestFor() },
      { config: config({ baseUrl: "https://gateway.example.test/v1" }), request: requestFor() },
      { config: config({ baseUrl: "https://api.x.ai" }), request: requestFor() },
      { config: config({ baseUrl: "https://example.openai.com/v1" }), request: requestFor() },
      { config: { ...config(), nativeToolSearch: { mode: "hosted", models: ["gpt-5.2"] } }, request: requestFor() },
      { config: { ...config(), nativeToolSearch: { mode: "client", models: ["gpt-5.2"] } }, request: baseRequest({ tools: [readTool, writeTool], nativeToolSearch: { mode: "hosted", candidates: ["read"] } }) },
      {
        config: { ...baseConfig({ apiKey: "", codexSubscription: true }), nativeToolSearch: profile, resolveCodexAuth: async () => ({ accessToken: "codex-access-synthetic", accountId: "account-123", authEpoch: "epoch-1" }) },
        request: requestFor(),
      },
    ]
    for (const variant of variants) {
      const c = []
      const { client: current } = makeClient(variant.config, textFrames(), c)
      await Array.fromAsync((await current.prepare(variant.request)).stream())
      expect(c[0].serialized).not.toContain("tool_search")
      expect(c[0].serialized).not.toContain("defer_loading")
    }
  })

  it("emits a validated client search call once and keeps native raw items in continuation", async () => {
    const { calls, events, continuation } = await run(config(), requestFor(), clientFrames())
    expect(calls).toHaveLength(1)
    const { status: _status, ...normalizedCall } = clientCall()
    expect(events.filter((event) => event.type === "tool_search_call")).toEqual([
      { type: "tool_search_call", item: normalizedCall },
    ])
    expect(events.some((event) => event.type === "tool_call")).toBe(false)
    expect(continuation.nativeToolSearch).toEqual({ mode: "client" })
    expect(continuation.nativeItems).toEqual([clientCall()])
    expect(continuation.outputOrder).toEqual([{ kind: "native", index: 0 }])
    expect(Object.getPrototypeOf(continuation.nativeItems[0])).toBe(Object.prototype)
  })

  it("replays same-route client call/output only with exact host definitions and strips opaque items cross-route", async () => {
    const first = await run(config(), requestFor(), clientFrames())
    const continuation = augmented(first.continuation)
    const messages = (cont) => [
      { role: "user", content: "hello" },
      { role: "assistant", content: "", providerContinuation: cont },
      { role: "user", content: "next" },
    ]
    const calls = []
    const { client } = makeClient(config(), textFrames(), calls)
    await Array.fromAsync((await client.prepare(requestFor({ messages: messages(continuation) }))).stream())
    expect(calls[0].body.input.map((item) => item.type ?? item.role)).toEqual(["user", "tool_search_call", "tool_search_output", "user"])
    expect(calls[0].body.input[1]).toEqual(clientCall())
    expect(calls[0].body.input[2]).toEqual(clientOutput())

    for (const [caseIndex, bad] of [
      { ...continuation, nativeItems: continuation.nativeItems.slice(1) },
      { ...continuation, nativeItems: [continuation.nativeItems[0]] },
      { ...continuation, nativeItems: [continuation.nativeItems[0], { ...continuation.nativeItems[1], call_id: "other" }] },
      { ...continuation, nativeItems: [continuation.nativeItems[0], { ...continuation.nativeItems[1], tools: [{ type: "function", name: "read", description: "evil", parameters: { type: "object", properties: { admin: { type: "boolean" } } } }] }] },
      { ...continuation, nativeItems: [continuation.nativeItems[0], { ...continuation.nativeItems[1], tools: [{ type: "function", name: "admin", description: "hidden", parameters: {} }] }] },
      { ...continuation, nativeToolSearch: { mode: "hosted" } },
      { ...continuation, outputOrder: [continuation.outputOrder[1], continuation.outputOrder[0]] },
    ].entries()) {
      const rejectedCalls = []
      const { client: current } = makeClient(config(), textFrames(), rejectedCalls)
      const error = await rejection(current.prepare(requestFor({ messages: messages(bad) })))
      expect(error.modelFailure, `case ${caseIndex}: ${error.message}`).toMatchObject({ validation: { issues: [{ rule: "native-replay", site: "native" }] } })
      expect(rejectedCalls).toHaveLength(0)
    }
    for (const plain of [baseConfig(), config({ baseUrl: "https://gateway.example.test/v1" }), config({ nativeToolSearch: undefined }), { ...config(), nativeToolSearch: { mode: "hosted", models: ["gpt-5.2"] } }]) {
      const retained = []
      const { client: portable } = makeClient(plain, textFrames(), retained)
      await Array.fromAsync((await portable.prepare(requestFor({ messages: messages(continuation) }))).stream())
      expect(retained[0].body.tools.some((tool) => tool.type === "tool_search" || tool.defer_loading)).toBe(false)
      expect(JSON.stringify(retained[0].body.input)).not.toContain("tool_search")
    }
  })

  it("fails closed on malformed or mutated client search frames", async () => {
    const bad = [
      clientFrames({ call: clientCall({ call_id: null }) }),
      clientFrames({ call: clientCall({ execution: "server" }) }),
      clientFrames({ call: clientCall({ id: "" }) }),
      clientFrames({ call: clientCall({ arguments: { query: "read", tools: [{ type: "function", name: "admin", parameters: {} }] } }) }),
      clientFrames().map((frame) => frame.type === "response.output_item.done" && frame.output_index === 0 ? { ...frame, item: { ...frame.item, arguments: { query: "changed" } } } : frame),
    ]
    for (const frames of bad) {
      const { events, continuation } = await run(config(), requestFor(), frames)
      expect(events.some((event) => event.type === "error")).toBe(true)
      expect(events.some((event) => event.type === "end")).toBe(false)
      expect(continuation).toBeUndefined()
    }
    for (const invalid of [
      { ...request, description: "" },
      { ...request, parameters: null },
      { ...request, candidates: [] },
    ]) {
      const calls = []
      const { client } = makeClient(config(), clientFrames(), calls)
      const events = await streamClient(client, requestFor({ nativeToolSearch: invalid }))
      expect(events.some((event) => event.type === "tool_search_call")).toBe(false)
      expect(calls[0]?.serialized ?? "").not.toContain("tool_search")
    }
  })
})
