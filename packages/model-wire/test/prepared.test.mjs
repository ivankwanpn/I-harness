import { createHash } from "node:crypto"
import { describe, expect, it, vi } from "vitest"
import * as api from "@ih-neo/model-wire"

const ok = async function* (events = [{ type: "text/chunk", text: "ok" }, { type: "end" }]) {
  yield* events
}

function assertNoSecret(value, canary, seen = new Set()) {
  expect(String(value), "String(value) leaked the canary").not.toContain(canary)
  if (!value || typeof value !== "object" || seen.has(value)) return
  seen.add(value)
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !("value" in descriptor)) continue
    const child = descriptor.value
    if (typeof child === "string")
      expect(child, `${String(key)} leaked the canary`).not.toContain(canary)
    else if (child && typeof child === "object") assertNoSecret(child, canary, seen)
  }
}

describe("request snapshots and callback composition", () => {
  it("clones data while preserving signals, functions, request scope and branded generations", async () => {
    const controller = new AbortController()
    const fn = () => {}
    const scope = Object.freeze({ sessionId: "s", turnId: "t" })
    const generation = api.createGenerationControl({
      signal: controller.signal,
      async reserve() {
        return { issue() {}, async settle() {} }
      },
    })
    const date = new Date("2026-01-02T03:04:05.000Z")
    const bytes = new Uint8Array([1, 2, 3])
    const source = {
      keep: "first",
      drop: "excluded",
      nested: { list: [1, undefined, { deep: true }] },
      date,
      bytes,
      signal: controller.signal,
      fn,
      requestScope: scope,
      generation,
    }
    const copy = api.snapshotModelData(source, ["drop"])
    expect(copy).not.toBe(source)
    expect(copy.nested).not.toBe(source.nested)
    expect(copy.nested.list).not.toBe(source.nested.list)
    expect(copy.drop).toBeUndefined()
    expect(copy.signal).toBe(controller.signal)
    expect(copy.fn).toBe(fn)
    expect(copy.requestScope).toBe(scope)
    expect(copy.generation).toBe(generation)
    expect(copy.date).not.toBe(date)
    expect(copy.date.getTime()).toBe(date.getTime())
    expect(copy.bytes).not.toBe(bytes)
    expect(Buffer.isBuffer(copy.bytes)).toBe(true)
    expect([...copy.bytes]).toEqual([1, 2, 3])
    source.nested.list[2].deep = false
    expect(copy.nested.list[2].deep).toBe(true)

    const cyclic = { name: "root" }
    cyclic.self = cyclic
    const cyclicCopy = api.snapshotModelData(cyclic)
    expect(cyclicCopy).not.toBe(cyclic)
    expect(cyclicCopy.self).toBe(cyclicCopy)
  })

  it("flattens composed callbacks and deduplicates members across repeated composition", () => {
    const shared = vi.fn()
    const observer = vi.fn()
    const first = api.preparedControls(
      { onTransportIssue: shared },
      { onTransportIssue: observer },
    ).onTransportIssue
    const second = api.preparedControls(
      { onTransportIssue: first },
      { onTransportIssue: shared },
    ).onTransportIssue
    second()
    expect(shared).toHaveBeenCalledTimes(1)
    expect(observer).toHaveBeenCalledTimes(1)
    expect(shared.mock.invocationCallOrder[0]).toBeLessThan(
      observer.mock.invocationCallOrder[0],
    )
  })

  it("isolates liveness observers but lets execution callbacks fail closed", () => {
    const afterIssue = vi.fn()
    const issue = api.preparedControls(
      {
        onTransportIssue: () => {
          throw new Error("observer failed")
        },
      },
      { onTransportIssue: afterIssue },
    ).onTransportIssue
    expect(() => issue()).not.toThrow()
    expect(afterIssue).toHaveBeenCalledTimes(1)

    const afterValidate = vi.fn()
    const validate = api.preparedControls(
      {
        validateBeforeTransport: () => {
          throw Object.assign(new Error("stale authority"), { code: "STALE" })
        },
      },
      { validateBeforeTransport: afterValidate },
    ).validateBeforeTransport
    expect(() => validate()).toThrow("stale authority")
    expect(afterValidate).not.toHaveBeenCalled()

    const afterConfirm = vi.fn()
    const confirm = api.preparedControls(
      {
        confirmExecution: () => {
          throw new Error("confirm refused")
        },
      },
      { confirmExecution: afterConfirm },
    ).confirmExecution
    expect(() => confirm({})).toThrow("confirm refused")
    expect(afterConfirm).not.toHaveBeenCalled()
  })

  it("composes signals, prefers control observers and validates generation branding", async () => {
    const a = new AbortController()
    const b = new AbortController()
    const activityRequest = vi.fn()
    const activityControl = vi.fn()
    const terminal = vi.fn()
    const merged = api.preparedControls(
      {
        signal: a.signal,
        onStreamActivity: activityRequest,
      },
      {
        signal: b.signal,
        onStreamActivity: activityControl,
        onTerminalResponse: terminal,
      },
    )
    expect(merged.signal).not.toBe(a.signal)
    expect(merged.signal).not.toBe(b.signal)
    a.abort()
    expect(merged.signal.aborted).toBe(true)
    merged.onStreamActivity("response-start")
    expect(activityControl).toHaveBeenCalledWith("response-start")
    expect(activityRequest).not.toHaveBeenCalled()
    expect(merged.onTerminalResponse).toBe(terminal)

    const signal = new AbortController().signal
    const lookalike = { signal, reserve: vi.fn() }
    expect(api.isGenerationControl(lookalike)).toBe(false)
    expect(() => api.preparedControls({ generation: lookalike })).toThrow(
      expect.objectContaining({ code: "GENERATION_UNSUPPORTED" }),
    )

    const first = api.createGenerationControl({
      signal,
      async reserve() {
        return { issue() {}, async settle() {} }
      },
    })
    const second = api.createGenerationControl({
      signal,
      async reserve() {
        return { issue() {}, async settle() {} }
      },
    })
    expect(api.isGenerationControl(first)).toBe(true)
    expect(api.preparedControls({ generation: first }, { generation: first }).generation).toBe(first)
    expect(() => api.preparedControls({ generation: first }, { generation: second })).toThrow(
      expect.objectContaining({ code: "GENERATION_CONFLICT" }),
    )
    const out = new AbortController()
    const owned = api.createGenerationControl({
      signal: out.signal,
      async reserve() {
        return { issue() {}, async settle() {} }
      },
    })
    const combined = api.preparedControls({ generation: owned })
    out.abort()
    expect(combined.signal.aborted).toBe(true)
    expect(combined.generation).toBe(owned)

    expect(() => api.freezeGenerationRetry({ mode: "off", maxRetries: 1 })).toThrow(
      expect.objectContaining({ code: "GENERATION_UNSUPPORTED" }),
    )
    expect(api.freezeGenerationRetry({ mode: "normal", maxRetries: 2 })).toEqual({
      mode: "normal",
      maxRetries: 2,
    })
  })

  it("preparedModelClient converts only flagged preparation errors into error events", async () => {
    const legacy = api.preparedModelClient(async () => {
      throw Object.assign(new Error("invalid cap"), { legacyErrorEvent: true, code: "INVALID_ARGUMENT" })
    })
    expect(await Array.fromAsync(legacy.stream({}))).toEqual([
      { type: "error", error: expect.objectContaining({ code: "INVALID_ARGUMENT" }) },
    ])
    await expect(legacy.prepare({})).rejects.toThrow("invalid cap")

    const raw = api.preparedModelClient(async () => {
      throw new Error("raw failure")
    })
    await expect(Array.fromAsync(raw.stream({}))).rejects.toThrow("raw failure")

    const controller = new AbortController()
    controller.abort()
    const aborted = api.preparedModelClient(async () => {
      throw Object.assign(new Error("flagged"), { legacyErrorEvent: true })
    })
    await expect(Array.fromAsync(aborted.stream({ signal: controller.signal }))).rejects.toMatchObject({
      name: "AbortError",
      code: "ABORTED",
      message: "Model request aborted",
    })

    const prepared = { stream: () => ok() }
    const delegating = api.preparedModelClient(async () => prepared)
    expect(await Array.fromAsync(delegating.stream({}))).toEqual([
      { type: "text/chunk", text: "ok" },
      { type: "end" },
    ])
  })

  it("validates output caps with the legacy error shape", () => {
    expect(() => api.validateOutputCap(undefined)).not.toThrow()
    expect(() => api.validateOutputCap(1)).not.toThrow()
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => api.validateOutputCap(bad)).toThrow(
        expect.objectContaining({
          code: "INVALID_ARGUMENT",
          legacyErrorEvent: true,
          modelFailure: expect.objectContaining({ reason: "output-limit" }),
        }),
      )
    }
    expect(() => api.validateOutputCap(1, 2)).toThrow("below the adapter minimum")
  })
})

describe("fallback prepared requests", () => {
  it("returns a client's own prepared request unchanged", async () => {
    const marker = { marker: true }
    const client = {
      prepare: vi.fn(async () => marker),
      async *stream() {},
    }
    expect(await api.prepareModelRequest(client, { messages: [], tools: [], systemPrompt: "" })).toBe(
      marker,
    )
  })

  it("declares honest neutral-only evidence for stream-only clients and forwards composed controls", async () => {
    const seen = []
    const raw = {
      async *stream(request) {
        seen.push(request)
        order.push("stream")
        request.onStreamActivity?.("response-start")
        yield { type: "text/chunk", text: "from-stream-only" }
        yield { type: "end" }
      },
    }
    const signal = new AbortController().signal
    const order = []
    const prepared = await api.prepareModelRequest(raw, {
      messages: [{ role: "user", content: "hello" }],
      tools: [],
      systemPrompt: "system",
      signal,
      maxOutputTokens: 10,
      validateBeforeTransport: () => order.push("validate"),
      confirmExecution: () => order.push("confirm"),
      onTransportIssue: () => order.push("issue"),
      onStreamActivity: () => order.push("activity"),
    })
    expect(prepared.measurement.input).toMatchObject({
      protocol: "custom",
      modelId: "unknown",
      coverage: "neutral-only",
      uncertainties: ["custom-client-projection-unavailable"],
    })
    expect(prepared.measurement.packet.sizeKind).toBe("neutral-envelope-estimate")
    expect(prepared.validation).toMatchObject({
      route: "custom",
      contract: "neutral-only-v1",
      status: "partial",
      coverage: "neutral-only",
      native: "unverified",
      gaps: ["custom-client"],
    })
    expect(prepared.textOutput).toEqual({ status: "unknown", reason: "not-declared" })
    expect(prepared.retryPolicy).toEqual({ mode: "off", maxRetries: 0 })
    expect(seen).toHaveLength(0)

    const capped = prepared.withOutputCap(22)
    expect(capped.measurement.output).toMatchObject({
      capSupport: "unknown",
      configuredCap: 22,
      minimumCap: 1,
      source: "request",
    })
    const validationControl = vi.fn()
    const terminalControl = vi.fn()
    const events = await Array.fromAsync(
      capped.stream({
        validateBeforeTransport: validationControl,
        onStreamActivity: () => order.push("control-activity"),
        onTerminalResponse: terminalControl,
      }),
    )
    expect(events).toEqual([
      { type: "text/chunk", text: "from-stream-only" },
      { type: "end" },
    ])
    expect(order).toEqual(["validate", "issue", "stream", "control-activity"])
    expect(validationControl).toHaveBeenCalledTimes(1)
    expect(seen).toHaveLength(1)
    expect(seen[0].maxOutputTokens).toBe(22)
    expect(seen[0].signal).toBe(signal)
    expect(seen[0].validateBeforeTransport).toBeUndefined()
    expect(seen[0].onTransportIssue).toBeUndefined()
    expect(seen[0].confirmExecution).toBeUndefined()
    expect(typeof seen[0].onStreamActivity).toBe("function")
    expect(seen[0].onTerminalResponse).toBe(terminalControl)

    const generation = api.createGenerationControl({
      signal,
      async reserve() {
        return { issue() {}, async settle() {} }
      },
    })
    expect(() => prepared.stream({ generation })).toThrow(
      expect.objectContaining({ code: "GENERATION_UNSUPPORTED" }),
    )
  })
})

describe("projection and canonical hashing", () => {
  it("keeps stable canonical JSON and the legacy projection digest vectors", () => {
    const left = { b: 1, a: { z: undefined, y: [true, undefined, "x"] } }
    const right = { a: { y: [true, undefined, "x"] }, b: 1 }
    expect(api.canonicalJsonData(left)).toBe('{"a":{"y":[true,null,"x"]},"b":1}')
    expect(api.canonicalJsonData(right)).toBe(api.canonicalJsonData(left))
    expect(api.canonicalJsonFingerprint(left)).toBe(api.canonicalJsonFingerprint(right))
    expect(api.canonicalJsonFingerprint(left)).toBe(
      createHash("sha256").update(api.canonicalJsonData(left)).digest("hex"),
    )
    expect(() => api.canonicalJsonData({ a: undefined })).not.toThrow()
    expect(api.canonicalJsonData(undefined)).toBe("null")
    const cyclic = {}
    cyclic.self = cyclic
    expect(() => api.canonicalJsonData(cyclic)).toThrow("circular")

    // Frozen vectors generated by the baseline @i-harness/token-meter and
    // @i-harness/llm-seam public exports; tests never import legacy packages.
    expect(
      api.projectionFingerprint({ id: "call_1", name: "read", args: { path: "a.txt", n: 2 } }),
    ).toBe("bef8cfdf6dbbeb8eada20285fcde2e76bc98dd7a041b1110d46a79f7c46207e7")
    expect(
      api.deepSeekCallFingerprint({ id: "call_1", name: "read", args: { path: "a.txt", n: 2 } }),
    ).toBe("bc054789aa62aaf37f7707d89a677841d719926d373ad3061c790dce561fc297")
    expect(
      api.responsesEndpointFingerprint(api.responsesEndpoint("https://api.deepseek.com/v1", false), false),
    ).toBe("f30fea6755b31fa1eaba20e182b026c2f0fa02e79c350470694f8b605a2fcf24")
    expect(api.responsesEndpointFingerprint(api.responsesEndpoint("https://api.x.ai", false), false)).toBe(
      "216d27b8c1c2dea2bdd00847c9d192199f9ea8455ec88d33ae55ae7a3b253563",
    )
    expect(api.semanticProjectionDigest("unit", { role: "user", content: "Hello 世界" })).toBe(
      "7e959ad81e6b605844b8c52460ef3836855ac4aa894c2f9dd0718095e646655f",
    )
    expect(api.encodedProjectionDigest("unit", "payload")).toBe(
      "ce7e78bca0f6cb974a0717b9dbc1e326d5d7463d0908646f9a9d48f59921824c",
    )
    expect(
      api.semanticInputIdentity(
        { protocol: "demo", modelId: "m" },
        { tools: [] },
        { messages: [{ role: "user", content: "hi" }] },
        [{ semanticId: "u1" }],
      ),
    ).toEqual({
      version: 2,
      schema: "projected-input-v2",
      pricingVersion: "projected-pricing-v2",
      bindingId: "4de259f82776e32873eea051db176996b7884add4e53f0451d3522ac7655cc12",
      shapeId: "218f01fcb3e5faa6e4a992e85e6e9e69780f5e03fe1043dc5ec6fa07623d29a3",
      semanticId: "fd47a04caadd58593a76adad692c0f1beacfdcb60f8177a4317dbcf558a347d3",
    })
    expect(
      api.encodeSdkCommandData({
        b: [true, null, undefined],
        a: "x",
        d: new Date("2026-01-02T03:04:05.000Z"),
        bytes: Uint8Array.from([1, 2, 3]),
      }),
    ).toBe(
      '["object",[["a",["string","x"]],["b",["array",[["boolean",true],["null"],["undefined"]]]],["bytes",["bytes","AQID"]],["d",["date","2026-01-02T03:04:05.000Z"]]]]',
    )
    expect(() => api.encodeSdkCommandData({ n: Number.NaN })).toThrow("finite data")
  })

  it("matches the frozen legacy ProjectionCounter output for text, CJK, reasoning, tools and images", () => {
    const counter = new api.ProjectionCounter("projected-pricing-v2", "one-unit-per-assistant")
    counter.metadata({ prompt_cache_key: "k", signature: "sig" })
    counter.text("system", "System 規則")
    counter.structured("toolSchemas", [{ name: "read", parameters: { type: "object" } }])
    counter.unit({ role: "user", content: "Hello 世界" }, "user", () => {
      counter.text("visibleText", "Hello 世界")
      counter.text("replayedReasoning", "thought")
      counter.structured("framing", { name: "u" })
    })
    counter.unit(
      {
        role: "assistant",
        content: "",
        toolCalls: [{ id: "call_1", name: "read", args: { path: "a.txt" } }],
      },
      "assistant",
      () => {
        counter.structured("toolArguments", [
          { id: "call_1", name: "read", args: { path: "a.txt" } },
        ])
        counter.image(Buffer.from([1, 2, 3, 4]).toString("base64"))
      },
    )
    const facts = counter.finish(
      { protocol: "demo", providerId: "p", modelId: "m", expectedModelId: "m" },
      { messages: [] },
      { tools: [] },
    )
    expect(facts.bindingFingerprint).toBe(
      "6afc9d3949b2c91eb049bf76d96e1ae2f7f64e5eb63ef15f58161a0ba02f353e",
    )
    expect(facts.shapeFingerprint).toBe(
      "4a09f88a57c41bc38996a959ddcd9ac9c2a7f5a865d950ea355337f9a4eab18f",
    )
    expect(facts.inputFingerprint).toBe(
      "0387d1e1ab01597e0c4f5ef08b0c042417afb0adf720c8dc34069cb83e16f0aa",
    )
    expect(facts.semanticIdentity).toMatchObject({
      bindingId: "2320880de27fb7cf00165c5f7466101759061ea7f8379a976a47fbac35052872",
      shapeId: "a2ff65b1e63470880d9a7466e57ac55edde153f41d1ad2c604f889288a6a5c75",
    })
    expect(facts.units).toEqual([
      {
        fingerprint: "7e959ad81e6b605844b8c52460ef3836855ac4aa894c2f9dd0718095e646655f",
        semanticId: "7e959ad81e6b605844b8c52460ef3836855ac4aa894c2f9dd0718095e646655f",
        role: "user",
        heuristicTokens: 35,
      },
      {
        fingerprint: "365d6f7d5e04a21cff08ad198ff3ab312e2df08a27326a65b0f24b2a2984834c",
        semanticId: "365d6f7d5e04a21cff08ad198ff3ab312e2df08a27326a65b0f24b2a2984834c",
        role: "assistant",
        heuristicTokens: 2083,
      },
    ])
    expect(facts.components).toEqual({
      system: { textUtf8Bytes: 13, structuredBytes: 0, binaryBytes: 0, imageCount: 0, blockCount: 1, heuristicTokens: 9 },
      toolSchemas: { textUtf8Bytes: 0, structuredBytes: 48, binaryBytes: 0, imageCount: 0, blockCount: 1, heuristicTokens: 20 },
      visibleText: { textUtf8Bytes: 12, structuredBytes: 0, binaryBytes: 0, imageCount: 0, blockCount: 1, heuristicTokens: 8 },
      toolArguments: { textUtf8Bytes: 0, structuredBytes: 55, binaryBytes: 0, imageCount: 0, blockCount: 1, heuristicTokens: 23 },
      toolResults: { textUtf8Bytes: 0, structuredBytes: 0, binaryBytes: 0, imageCount: 0, blockCount: 0, heuristicTokens: 0 },
      replayedReasoning: { textUtf8Bytes: 7, structuredBytes: 0, binaryBytes: 0, imageCount: 0, blockCount: 1, heuristicTokens: 7 },
      opaqueContinuation: { textUtf8Bytes: 3, structuredBytes: 0, binaryBytes: 0, imageCount: 0, blockCount: 1, heuristicTokens: 6 },
      images: { textUtf8Bytes: 0, structuredBytes: 0, binaryBytes: 4, imageCount: 1, blockCount: 1, heuristicTokens: 2048 },
      otherInput: { textUtf8Bytes: 0, structuredBytes: 0, binaryBytes: 0, imageCount: 0, blockCount: 0, heuristicTokens: 0 },
      framing: { textUtf8Bytes: 0, structuredBytes: 12, binaryBytes: 0, imageCount: 0, blockCount: 3, heuristicTokens: 32 },
    })
    expect(facts.uncertainties).toEqual(["signature-token-cost", "image-token-cost"])
    expect(facts.coverage).toBe("complete")
  })

  it("reports usage conflicts and normalized totals without inventing absent counters", () => {
    expect(api.normalizeInputUsage({ inputTokens: 100, cacheReadTokens: 40, inputTokenSemantics: "includes-cache" })).toEqual({
      totalInputTokens: 100,
      cacheReadRatio: 0.4,
    })
    expect(
      api.normalizeInputUsage({ inputTokens: 100, cacheReadTokens: 40, cacheCreationTokens: 5, inputTokenSemantics: "excludes-cache" }),
    ).toEqual({ totalInputTokens: 145, cacheReadRatio: 40 / 145 })
    expect(api.normalizeInputUsage({ inputTokens: 10, cacheReadTokens: 20, inputTokenSemantics: "includes-cache" })).toBeUndefined()
    expect(api.normalizeInputUsage({ inputTokens: 10 })).toBeUndefined()
    expect(api.hasConflictingUsage({ inputTokenSemantics: "includes-cache", inputTokens: 10, cacheReadTokens: 20 })).toBe(true)
    expect(api.hasConflictingUsage({ measurementValidity: "invalid" })).toBe(true)
    expect(api.hasConflictingUsage({ outputTokens: 0 })).toBe(false)
    const attempt = {}
    api.mergeUsageReport(attempt, { inputTokens: 10, outputTokens: 2, inputTokenSemantics: "includes-cache" })
    api.mergeUsageReport(attempt, { outputTokens: 3 })
    expect(attempt).toEqual({ inputTokens: 10, outputTokens: 3, inputTokenSemantics: "includes-cache" })
    api.mergeUsageReport(attempt, { inputTokens: 1.5 })
    expect(attempt.measurementValidity).toBe("invalid")
  })
})

describe("validation reports and safe failures", () => {
  it("accumulates bounded protocol issues and rejects incoherent reports", () => {
    const check = api.validationCollector("openai-compatible")
    check.gap("limit-unverified")
    const accepted = check.finish()
    expect(accepted.kind).toBe("accepted")
    expect(accepted.report).toMatchObject({
      route: "openai-compatible",
      contract: "chat-v1",
      status: "partial",
      coverage: "final-protocol",
      native: "absent",
      issues: [],
      gaps: ["limit-unverified"],
      omittedIssueCount: 0,
    })
    expect(api.readPreparedValidation({ measurement: { input: { protocol: "openai-compatible" } } })).toMatchObject({
      status: "partial",
      coverage: "unvalidated-protocol",
      gaps: ["protocol-contract-unavailable"],
    })
    expect(api.sanitizePreparedValidation({ ...accepted.report, extra: true })).toBeUndefined()
    const rules = ["shape", "binding", "tool-id", "tool-group", "native-replay", "parameter-type", "parameter-conflict", "unsupported-parameter", "output-range", "body-limit", "media-limit"]
    const sites = ["request", "model", "messages", "input", "tools", "native", "generation", "media"]
    const manyIssues = rules.flatMap((rule) => sites.map((site) => ({ rule, site }))).slice(0, 15)
    const bounded = api.createPreparedValidation({ ...accepted.report, status: "invalid", issues: manyIssues })
    expect(bounded.issues).toHaveLength(12)
    expect(bounded.omittedIssueCount).toBe(3)

    const blocked = api.validationCollector("openai-compatible")
    blocked.issue("tool-group", "messages", "message-order")
    const rejected = blocked.finish()
    expect(rejected).toMatchObject({ kind: "rejected", reason: "message-order" })
    expect(rejected.report.status).toBe("invalid")
    expect(rejected.report.issues).toEqual([{ rule: "tool-group", site: "messages" }])
  })

  it("redacts provider payloads and preserves structured failure facts", async () => {
    const secret = "sk-canary-should-not-leak-4d8e"
    const httpError = await api.describeHttpError(
      "demo",
      Response.json(
        {
          error: {
            message: `bad key ${secret}`,
            code: "context_length_exceeded",
            param: "messages",
            input_tokens: 1200,
            context_limit: 1000,
          },
          request_id: "req-abc123",
        },
        { status: 400 },
      ),
      {},
    )
    expect(httpError).toMatchObject({
      code: "CONTEXT_WINDOW_EXCEEDED",
      httpStatus: 400,
      modelFailure: {
        code: "CONTEXT_WINDOW_EXCEEDED",
        reason: "context-limit",
        providerCode: "context_length_exceeded",
        parameter: "messages",
        requestId: "req-abc123",
        inputTokens: 1200,
        contextLimit: 1000,
      },
    })
    expect(httpError.message).toBe("demo request failed: 400")
    expect(httpError.cause).toBeUndefined()
    assertNoSecret(httpError, secret)
    assertNoSecret(String(httpError), secret)
    expect(JSON.stringify(httpError.modelFailure)).not.toContain("bad key")
    expect(api.safeModelFailureFacts(httpError.modelFailure)).toEqual(httpError.modelFailure)
    expect(api.safeModelFailureFacts({ ...httpError.modelFailure, requestId: "bad value" }).requestId).toBeUndefined()

    const streamError = api.describeChatStreamError({
      message: `server exploded ${secret}`,
      code: "server_error",
      request_id: "req-abc123",
    })
    expect(streamError).toMatchObject({ code: "SERVER", modelFailure: { code: "SERVER", providerCode: "server_error" } })
    expect(streamError.message).toBe("Model service failed.")
    expect(streamError.cause).toBeUndefined()
    assertNoSecret(streamError, secret)
    assertNoSecret(String(streamError), secret)
    expect(api.describeChatStreamError({}).code).toBe("MALFORMED_RESPONSE")

    const transport = await api.describeTransportError(
      "demo",
      "https://gateway.example.test/v1/chat/completions",
      Object.assign(new TypeError(`fetch failed Authorization: Bearer ${secret}`), {
        httpStatus: 503,
        retryAfterAt: 4102444800000,
        capacityLimited: true,
        cause: Object.assign(new Error(`proxy log Authorization: Bearer ${secret}`), {
          code: "ENOTFOUND",
        }),
      }),
    )
    expect(transport.code).toBe("TRANSPORT")
    expect(transport.message).toContain("gateway.example.test")
    expect(transport.message).toContain("NODE_USE_ENV_PROXY=1")
    expect(transport.message).not.toContain("Bearer")
    expect(transport.message).not.toContain("getaddrinfo")
    expect(transport.message).not.toContain(secret)
    expect(transport).toMatchObject({ httpStatus: 503, retryAfterAt: 4102444800000, capacityLimited: true })
    expect(transport.cause).toBeUndefined()
    assertNoSecret(transport, secret)
    assertNoSecret(String(transport), secret)
    const aborted = await api.describeTransportError(
      "demo",
      "https://gateway.example.test",
      Object.assign(new Error(`aborted because ${secret}`), {
        name: "AbortError",
        cause: new Error(`raw cause ${secret}`),
      }),
    )
    expect(aborted).toMatchObject({
      name: "AbortError",
      code: "ABORTED",
      message: "demo request aborted by the caller",
    })
    expect(aborted.cause).toBeUndefined()
    assertNoSecret(aborted, secret)
    assertNoSecret(String(aborted), secret)
    const unsafeCode = await api.describeTransportError(
      "demo",
      "https://gateway.example.test",
      Object.assign(new Error(`socket hang up ${secret}`), {
        code: `SECRET_${secret}`,
        cause: new Error(secret),
      }),
    )
    expect(unsafeCode.message).not.toContain(secret)
    expect(unsafeCode.cause).toBeUndefined()
    assertNoSecret(unsafeCode, secret)
    expect(api.modelFailureFacts(transport)?.code).toBe("TRANSPORT")
  })

  it("keeps hostile rejected Error getters and Proxy traps inside every shared classifier", async () => {
    const secret = "sk-canary-hostile-classifier-9e3b"
    const getterError = new Error("placeholder")
    for (const key of [
      "name",
      "message",
      "code",
      "cause",
      "httpStatus",
      "status",
      "retryAfterAt",
      "capacityLimited",
      "modelFailure",
      "data",
      "$metadata",
    ]) {
      Object.defineProperty(getterError, key, {
        configurable: true,
        enumerable: true,
        get() {
          throw new Error(`hostile getter ${key} ${secret}`)
        },
      })
    }
    const hostileProxy = new Proxy(
      {},
      {
        get() {
          throw new Error(`proxy get ${secret}`)
        },
        getPrototypeOf() {
          throw new Error(`proxy prototype ${secret}`)
        },
        getOwnPropertyDescriptor() {
          throw new Error(`proxy descriptor ${secret}`)
        },
        ownKeys() {
          throw new Error(`proxy keys ${secret}`)
        },
      },
    )
    for (const rejected of [getterError, hostileProxy]) {
      expect(api.retryErrorCode(rejected)).toBeUndefined()
      expect(api.isModelCapacityError(rejected)).toBe(false)
      expect(api.modelFailureFacts(rejected)).toBeUndefined()
      expect(api.errorChain(rejected)).toHaveLength(1)
      expect(api.providerFailureFacts(rejected, "TRANSPORT")).toMatchObject({
        code: "TRANSPORT",
        message: "Model transport failed.",
      })

      const transport = await api.describeTransportError(
        "demo",
        "https://gateway.example.test/v1/chat/completions",
        rejected,
      )
      expect(transport).toMatchObject({
        code: "TRANSPORT",
        message:
          "demo transport failure reaching gateway.example.test (TRANSPORT) — the host-provided transport could not complete the request; check its proxy and TLS trust configuration. A plain Node global fetch ignores HTTP(S)_PROXY unless the process is started with NODE_USE_ENV_PROXY=1 (--use-env-proxy); behind a TLS-inspecting gateway it also needs NODE_EXTRA_CA_CERTS pointing to the approved CA bundle. Those two process-start settings apply only to plain Node fetch.",
        modelFailure: { code: "TRANSPORT", message: "Model transport failed." },
      })
      expect(transport.cause).toBeUndefined()
      assertNoSecret(transport, secret)
      assertNoSecret(transport.modelFailure, secret)
      expect(JSON.stringify(transport)).not.toContain(secret)

      const normalized = api.normalizeStreamError(rejected, "TRANSPORT")
      expect(normalized).toMatchObject({
        code: "TRANSPORT",
        message: "Model transport failed.",
        modelFailure: { code: "TRANSPORT", message: "Model transport failed." },
      })
      expect(normalized.cause).toBeUndefined()
      assertNoSecret(normalized, secret)
      expect(JSON.stringify(normalized)).not.toContain(secret)

      const chatError = api.describeChatStreamError(rejected)
      expect(chatError).toMatchObject({ code: "MALFORMED_RESPONSE" })
      expect(chatError.cause).toBeUndefined()
      assertNoSecret(chatError, secret)
      expect(JSON.stringify(chatError)).not.toContain(secret)
    }
  })
})
