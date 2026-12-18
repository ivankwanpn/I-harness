import { describe, expect, it } from "vitest"
import * as api from "@ih-neo/model-openai-responses"
import { baseConfig, baseRequest, makeClient, readTool, recordingFetch, streamClient, textFrames, writeTool } from "./support.mjs"

const otherTool = { name: "other", description: "Other tool", inputSchema: { type: "object", properties: {} } }
const profile = { mode: "openai-hosted", models: ["gpt-5.2"] }
const programmatic = (overrides = {}) => ({ mode: "openai-hosted", candidates: ["read", "write"], programmaticOnly: ["write"], ...overrides })
const request = (overrides = {}) => baseRequest({
  tools: [readTool, writeTool, otherTool],
  nativeProgrammatic: programmatic(),
  ...overrides,
})
const config = (overrides = {}) => ({ ...baseConfig(), nativeProgrammatic: profile, ...overrides })

const program = (overrides = {}) => ({
  type: "program",
  id: "pr_1",
  call_id: "call_prog",
  code: "const r = await tools.read({path:'a'}); return r;",
  fingerprint: "fp_opaque_provider_1",
  ...overrides,
})
const programOutput = (overrides = {}) => ({
  type: "program_output",
  id: "po_1",
  call_id: "call_prog",
  result: "contents",
  status: "completed",
  ...overrides,
})
const fn = (overrides = {}) => ({
  id: "fc_prog",
  type: "function_call",
  call_id: "call_p_1",
  name: "read",
  arguments: '{"path":"a"}',
  status: "completed",
  caller: { type: "program", caller_id: "call_prog" },
  ...overrides,
})

function frames({ programItem = program(), output = programOutput(), call = fn(), includeOutput = true, finalText = true } = {}) {
  const list = [
    { type: "response.output_item.added", output_index: 0, item: { ...programItem, code: undefined, fingerprint: undefined } },
    { type: "response.output_item.done", output_index: 0, item: programItem },
  ]
  const snapshot = [{ ...programItem, code: undefined, fingerprint: undefined }, programItem]
  // Final response snapshot contains completed items only.
  snapshot.splice(0, 1)
  if (includeOutput) {
    list.push(
      { type: "response.output_item.added", output_index: 1, item: { ...output, result: undefined, status: "in_progress" } },
      { type: "response.output_item.done", output_index: 1, item: output },
    )
    snapshot.push(output)
  }
  list.push(
    { type: "response.output_item.added", output_index: 2, item: { ...call, arguments: "", status: "in_progress" } },
    { type: "response.function_call_arguments.delta", output_index: 2, item_id: call.id, delta: call.arguments },
    { type: "response.function_call_arguments.done", output_index: 2, item_id: call.id, name: call.name, arguments: call.arguments },
    { type: "response.output_item.done", output_index: 2, item: call },
  )
  snapshot.push(call)
  if (finalText) {
    const text = "done"
    list.push(
      { type: "response.output_item.added", output_index: 3, item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] } },
      { type: "response.output_text.delta", item_id: "msg_1", output_index: 3, content_index: 0, delta: text },
      { type: "response.output_item.done", output_index: 3, item: { id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] } },
    )
    snapshot.push({ id: "msg_1", type: "message", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] })
  }
  list.push({ type: "response.completed", response: { status: "completed", output: snapshot, usage: { input_tokens: 10, output_tokens: 3 } } })
  return list
}

async function run(cfg, req, f = frames()) {
  const calls = []
  const client = api.createOpenAIClient({ ...cfg, fetch: recordingFetch(f, calls) })
  const events = await streamClient(client, req)
  return { calls, events, continuation: events.find((event) => event.type === "end")?.providerContinuation }
}
async function rejection(promise) {
  try { await promise } catch (error) { return error }
  throw new Error("expected rejection")
}

describe("OpenAI hosted programmatic tool calling", () => {
  it("is default off and emits host-owned hosted flag and all allowed_callers classifications only behind gates", async () => {
    const calls = []
    const { client } = makeClient(config({ options: { tools: [{ type: "raw" }] } }), textFrames(), calls)
    const prepared = await client.prepare(request())
    expect(prepared.validation.status).not.toBe("invalid")
    await Array.fromAsync(prepared.stream())
    expect(calls[0].body.tools).toEqual([
      { type: "programmatic_tool_calling" },
      { type: "function", name: "read", description: readTool.description, parameters: readTool.inputSchema, allowed_callers: ["direct", "programmatic"] },
      { type: "function", name: "write", description: writeTool.description, parameters: writeTool.inputSchema, allowed_callers: ["programmatic"] },
      { type: "function", name: "other", description: otherTool.description, parameters: otherTool.inputSchema },
    ])
    expect(calls[0].body.tool_choice).toBeUndefined()

    const explicitCalls = []
    const { client: explicit } = makeClient(config(), textFrames(), explicitCalls)
    await Array.fromAsync((await explicit.prepare(request({ nativeProgrammatic: programmatic({ explicitDirect: true }) }))).stream())
    expect(explicitCalls[0].body.tools.at(-1).allowed_callers).toEqual(["direct"])

    const baselineCalls = []
    const baseline = makeClient(baseConfig(), textFrames(), baselineCalls)
    await Array.fromAsync((await baseline.client.prepare(baseRequest({ tools: [readTool, writeTool, otherTool] }))).stream())
    const baseSerialized = baselineCalls[0].serialized

    const variants = [
      { config: baseConfig(), request: request() },
      { config: config(), request: baseRequest({ tools: [readTool, writeTool, otherTool] }) },
      { config: config({ model: "unverified-model" }), request: request() },
      { config: config({ baseUrl: "https://gateway.example.test/v1" }), request: request() },
      { config: config({ baseUrl: "https://api.x.ai" }), request: request() },
      { config: config({ baseUrl: "https://api.deepseek.com/v1" }), request: request() },
      { config: config({ baseUrl: "https://example.openai.com/v1" }), request: request() },
      { config: config({ nativeProgrammatic: undefined }), request: request() },
      { config: { ...baseConfig({ apiKey: "", codexSubscription: true }), nativeProgrammatic: profile, resolveCodexAuth: async () => ({ accessToken: "synthetic", accountId: "acct", authEpoch: "e1" }) }, request: request() },
    ]
    for (const variant of variants) {
      const c = []
      const { client: current } = makeClient(variant.config, textFrames(), c)
      await Array.fromAsync((await current.prepare(variant.request)).stream())
      expect(c[0].serialized).not.toContain("programmatic_tool_calling")
      expect(c[0].serialized).not.toContain("allowed_callers")
      if (variant.config.model === "gpt-5.2" && variant.config.apiKey) {
        const reference = []
        const old = makeClient({ ...baseConfig(), ...(variant.config.baseUrl ? { baseUrl: variant.config.baseUrl } : {}) }, textFrames(), reference)
        await Array.fromAsync((await old.client.prepare(baseRequest({ tools: variant.request.tools }))).stream())
        expect(c[0].serialized).toBe(reference[0].serialized)
      }
    }
    expect(baseSerialized).not.toContain("programmatic")
  })

  it("rejects unverified candidate classification and conflict with native tool search", async () => {
    for (const bad of [
      request({ nativeProgrammatic: programmatic({ programmaticOnly: ["other"] }) }),
      request({ nativeProgrammatic: programmatic({ candidates: ["missing"] }) }),
      baseRequest({ tools: [readTool, writeTool], nativeProgrammatic: { mode: "openai-hosted", candidates: ["read"], programmaticOnly: ["read", "read"] } }),
    ]) {
      const c = []
      const { client } = makeClient(config(), textFrames(), c)
      await Array.fromAsync((await client.prepare(bad)).stream())
      expect(c[0].body.tools.some((tool) => tool.type === "programmatic_tool_calling")).toBe(false)
    }
    const c = []
    const { client } = makeClient(config({ nativeToolSearch: { mode: "hosted", models: ["gpt-5.2"] } }), textFrames(), c)
    const error = await rejection(client.prepare({ ...request(), nativeToolSearch: { mode: "hosted", candidates: ["read"] } }))
    expect(error.code).toBe("INVALID_ARGUMENT")
    expect(c).toHaveLength(0)
  })

  it("folds program/program_output/caller, emits only the ordinary host call, and replays raw items + caller-aware outputs", async () => {
    const first = await run(config(), request(), frames({ finalText: false }))
    expect(first.events.filter((event) => event.type === "tool_call")).toEqual([
      { type: "tool_call", call: { id: "call_p_1", name: "read", args: { path: "a" }, caller: { type: "program", caller_id: "call_prog" } } },
    ])
    const cont = first.continuation
    expect(cont.nativeProgrammatic).toEqual({ mode: "openai-hosted" })
    expect(cont.nativeItems).toEqual([program(), programOutput()])
    expect(cont.programCallers).toEqual([{ call_id: "call_p_1", caller: { type: "program", caller_id: "call_prog" } }])
    expect(typeof cont.nativeProgrammaticFingerprint).toBe("string")
    expect(cont.outputOrder).toEqual([
      { kind: "native", index: 0 }, { kind: "native", index: 1 }, { kind: "tool", index: 0 },
    ])

    const replayMessages = [
      { role: "user", content: "hello" },
      { role: "assistant", content: "", toolCalls: [{ id: "call_p_1", name: "read", args: { path: "a" } }], providerContinuation: cont },
      { role: "tool", toolCallId: "call_p_1", content: "contents" },
      { role: "user", content: "continue" },
    ]
    const replayRequest = request({ messages: replayMessages })
    const calls = []
    const { client } = makeClient(config(), textFrames(), calls)
    await Array.fromAsync((await client.prepare(replayRequest)).stream())
    const input = calls[0].body.input
    expect(input.map((item) => item.type ?? item.role)).toEqual([
      "user", "program", "program_output", "function_call", "function_call_output", "user",
    ])
    expect(input[1]).toEqual(program())
    expect(input[2]).toEqual(programOutput())
    expect(input[3]).toMatchObject({ type: "function_call", call_id: "call_p_1", caller: { type: "program", caller_id: "call_prog" } })
    expect(input[4]).toMatchObject({ type: "function_call_output", call_id: "call_p_1", output: "contents", caller: { type: "program", caller_id: "call_prog" } })
    expect(calls[0].body.tools[0]).toEqual({ type: "programmatic_tool_calling" })
  })

  it("fails closed on same-route tamper/reorder but cross-route strips provider opaque items and caller while preserving portable calls and results", async () => {
    const first = await run(config(), request(), frames({ finalText: false }))
    const base = first.continuation
    const messages = (continuation) => [
      { role: "user", content: "hello" },
      { role: "assistant", content: "", toolCalls: [{ id: "call_p_1", name: "read", args: { path: "a" } }], providerContinuation: continuation },
      { role: "tool", toolCallId: "call_p_1", content: "contents" },
    ]
    const tampered = [
      { ...base, nativeItems: undefined },
      { ...base, nativeItems: [] },
      { ...base, nativeProgrammatic: undefined },
      { ...base, nativeProgrammatic: { mode: "hosted" } },
      { ...base, nativeItems: [base.nativeItems[1], base.nativeItems[0]] },
      { ...base, nativeItems: [base.nativeItems[0], { ...base.nativeItems[1], result: "changed" }] },
      { ...base, nativeItems: [{ ...base.nativeItems[0], fingerprint: "changed" }, base.nativeItems[1]] },
      { ...base, programCallers: [{ call_id: "call_p_1", caller: { type: "program", caller_id: "call_unknown" } }] },
      { ...base, programCallers: [] },
      { ...base, nativeProgrammaticFingerprint: "tampered" },
      { ...base, outputOrder: [{ kind: "native", index: 1 }, { kind: "native", index: 0 }, { kind: "tool", index: 0 }] },
    ]
    for (const [ti, continuation] of tampered.entries()) {
      const calls = []
      const { client } = makeClient(config(), textFrames(), calls)
      const error = await rejection(client.prepare(request({ messages: messages(continuation) })))
      expect(error.modelFailure).toMatchObject({ validation: { issues: [{ rule: "native-replay", site: "native" }] } })
      expect(calls).toHaveLength(0)
    }
    const otherCalls = []
    const { client: otherRoute } = makeClient(config({ providerId: "other-route" }), textFrames(), otherCalls)
    expect((await rejection(otherRoute.prepare(request({ messages: messages(base) })))).modelFailure).toMatchObject({ validation: { issues: [{ rule: "native-replay" }] } })

    for (const cfg of [baseConfig(), config({ baseUrl: "https://gateway.example.test/v1" }), config({ nativeProgrammatic: undefined })]) {
      const calls = []
      const { client } = makeClient(cfg, textFrames(), calls)
      await Array.fromAsync((await client.prepare(request({ messages: messages(base) }))).stream())
      expect(calls[0].body.tools.some((tool) => tool.type === "programmatic_tool_calling" || tool.allowed_callers)).toBe(false)
      expect(calls[0].body.input.map((item) => item.type ?? item.role)).toEqual(["user", "function_call", "function_call_output"])
      expect(JSON.stringify(calls[0].body.input)).not.toContain("program")
      expect(JSON.stringify(calls[0].body.input)).not.toContain("caller")
      expect(calls[0].body.input[2].output).toBe("contents")
    }
  })

  it("fails closed on malformed program items, caller shapes, unknown references, and unsafe ordering", async () => {
    const bad = [
      frames({ programItem: program({ fingerprint: undefined }) }),
      frames({ programItem: program({ extra: true }) }),
      frames({ programItem: program({ type: "program", status: "completed" }) }),
      frames({ output: programOutput({ status: "in_progress" }) }),
      frames({ output: programOutput({ result: 42 }) }),
      frames({ output: programOutput({ call_id: "other" }) }),
      frames({ includeOutput: false, finalText: false }),
      frames({ call: fn({ caller: { type: "program", caller_id: "missing" } }) }),
      frames({ call: fn({ caller: { type: "program", caller_id: "call_prog", extra: 1 } }) }),
      frames({ call: fn({ caller: { type: "direct", caller_id: "call_prog" } }) }),
      frames({ call: fn({ caller: undefined }) }).map((frame) => frame.type === "response.completed"
        ? { ...frame, response: { ...frame.response, output: frame.response.output.map((item) => item.type === "function_call" ? { ...item, caller: { type: "program", caller_id: "call_prog" } } : item) } }
        : frame),
    ]
    for (const f of bad) {
      const { events, continuation } = await run(config(), request(), f)
      expect(events.some((event) => event.type === "error")).toBe(true)
      expect(events.some((event) => event.type === "end")).toBe(false)
      expect(continuation).toBeUndefined()
    }
    // Provider caller fields are rejected unless hosted programmatic mode is explicit and active.
    const plain = await run(baseConfig(), baseRequest({ tools: [readTool] }), frames())
    expect(plain.events.some((event) => event.type === "tool_call" && event.call.caller !== undefined)).toBe(false)
  })
})
