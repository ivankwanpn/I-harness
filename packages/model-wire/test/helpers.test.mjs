import { describe, expect, it } from "vitest"
import * as api from "@ih-neo/model-wire"

const hex = (digit) => digit.repeat(64)
const anthropicWitness = (overrides = {}) => ({
  version: 1,
  thinkingConfigId: hex("a"),
  effortConfigId: hex("b"),
  interleavedBeta: false,
  mode: "adaptive",
  interleaving: "disabled",
  ...overrides,
})
const manualWitness = (overrides = {}) => ({
  version: 1,
  thinkingConfigId: hex("c"),
  effortConfigId: hex("d"),
  interleavedBeta: true,
  mode: "manual",
  budgetTokens: 4096,
  interleaving: "enabled",
  ...overrides,
})

describe("native producer witness contracts", () => {
  it("fixes the Anthropic output budget fallback used by route evidence and adapters", () => {
    expect(api.ANTHROPIC_MAX_TOKENS_FALLBACK).toBe(128_000)
  })

  it("accepts historical absence and closed Anthropic witness shapes", () => {
    expect(api.validNativeProducerWitness(undefined, "text")).toBe(true)
    expect(api.validNativeProducerWitness({}, "text")).toBe(true)
    expect(api.validNativeProducerWitness({ kind: "anthropic" }, "text")).toBe(true)
    expect(
      api.validNativeProducerWitness(
        { kind: "anthropic", producerWitness: anthropicWitness() },
        "text",
      ),
    ).toBe(true)
    expect(
      api.validNativeProducerWitness(
        { kind: "anthropic", producerWitness: manualWitness() },
        "text",
      ),
    ).toBe(true)
    expect(
      api.validNativeProducerWitness(
        {
          kind: "anthropic",
          producerWitness: anthropicWitness({
            mode: "absent",
            interleaving: "unknown",
            interleavedBeta: false,
          }),
        },
        "text",
      ),
    ).toBe(true)
  })

  it("rejects open, inherited, accessor and inconsistent witness data", () => {
    const cases = [
      { kind: "anthropic", producerWitness: null },
      { kind: "anthropic", producerWitness: { ...anthropicWitness(), extra: "value" } },
      { kind: "anthropic", producerWitness: anthropicWitness({ thinkingConfigId: hex("x") }) },
      { kind: "anthropic", producerWitness: anthropicWitness({ effortConfigId: "a".repeat(63) }) },
      { kind: "anthropic", producerWitness: anthropicWitness({ version: 2 }) },
      { kind: "anthropic", producerWitness: anthropicWitness({ interleavedBeta: 1 }) },
      { kind: "anthropic", producerWitness: anthropicWitness({ mode: "between-tools" }) },
      { kind: "anthropic", producerWitness: anthropicWitness({ interleaving: "maybe" }) },
      { kind: "anthropic", producerWitness: anthropicWitness({ budgetTokens: 100 }) },
      { kind: "anthropic", producerWitness: manualWitness({ budgetTokens: 0 }) },
      { kind: "anthropic", producerWitness: manualWitness({ budgetTokens: 1.5 }) },
      { kind: "anthropic", producerWitness: manualWitness({ budgetTokens: undefined }) },
      { kind: "gemini", producerWitness: anthropicWitness() },
      { kind: "unknown", producerWitness: anthropicWitness() },
    ]
    for (const continuation of cases)
      expect(
        api.validNativeProducerWitness(continuation, "text"),
        JSON.stringify(continuation),
      ).toBe(false)
    const inherited = { kind: "anthropic" }
    Object.setPrototypeOf(inherited, { producerWitness: anthropicWitness() })
    expect(api.validNativeProducerWitness(inherited, "text")).toBe(false)
    const nonEnumerable = { kind: "anthropic" }
    Object.defineProperty(nonEnumerable, "producerWitness", {
      value: anthropicWitness(),
      enumerable: false,
    })
    expect(api.validNativeProducerWitness(nonEnumerable, "text")).toBe(false)
    const accessor = { kind: "anthropic" }
    Object.defineProperty(accessor, "producerWitness", {
      enumerable: true,
      get: () => anthropicWitness(),
    })
    expect(api.validNativeProducerWitness(accessor, "text")).toBe(false)
    const prototypeWitness = Object.assign(Object.create({ marker: true }), anthropicWitness())
    expect(
      api.validNativeProducerWitness(
        { kind: "anthropic", producerWitness: prototypeWitness },
        "text",
      ),
    ).toBe(false)
    const frozen = Object.freeze({
      kind: "anthropic",
      producerWitness: Object.freeze(anthropicWitness()),
    })
    expect(api.validNativeProducerWitness(frozen, "text")).toBe(true)
  })

  it("validates Bedrock witness order coverage and text", () => {
    const base = {
      kind: "bedrock",
      reasoningBlocks: [{ reasoningText: { text: "why" } }],
      contentOrder: [
        { kind: "reasoning", index: 0 },
        { kind: "tool", index: 0 },
        { kind: "text", text: "hello " },
        { kind: "text", text: "world" },
      ],
      producerWitness: {
        version: 1,
        messagesPrefixId: hex("1"),
        inputSurfaceId: hex("2"),
        callsId: hex("3"),
        callCount: 1,
      },
    }
    expect(api.validNativeProducerWitness(base, "hello world")).toBe(true)
    const bad = [
      { ...base, contentOrder: base.contentOrder.slice(0, 2) },
      {
        ...base,
        contentOrder: [...base.contentOrder, { kind: "tool", index: 0 }],
      },
      { ...base, contentOrder: [...base.contentOrder, { kind: "reasoning", index: 0 }] },
      { ...base, contentOrder: [{ kind: "tool", index: 1 }, ...base.contentOrder.slice(2)] },
      { ...base, producerWitness: { ...base.producerWitness, callCount: 2 } },
      { ...base, producerWitness: { ...base.producerWitness, version: 2 } },
      { ...base, reasoningBlocks: [] },
      { ...base, contentOrder: undefined },
    ]
    expect(api.validNativeProducerWitness(base, "different")).toBe(false)
    for (const continuation of bad)
      expect(api.validNativeProducerWitness(continuation, "hello world")).toBe(false)
  })

  it("asserts route-specific ingress metadata before transport with safe validation errors", () => {
    const valid = {
      role: "assistant",
      content: "text",
      providerContinuation: { kind: "anthropic", producerWitness: anthropicWitness() },
    }
    expect(() =>
      api.assertNativeProducerWitnesses([{ role: "user", content: "hi" }, valid], "anthropic-messages"),
    ).not.toThrow()
    const canary = "sk-canary-witness-extra-3e1c"
    const invalid = {
      role: "assistant",
      content: "text",
      providerContinuation: {
        kind: "anthropic",
        producerWitness: { ...anthropicWitness(), [canary]: canary },
      },
    }
    for (const route of ["anthropic-messages", "bedrock", "gemini"]) {
      let failure
      try {
        const message =
          route === "bedrock"
            ? {
                ...invalid,
                providerContinuation: {
                  kind: "bedrock",
                  reasoningBlocks: [],
                  contentOrder: [],
                  producerWitness: { version: 1 },
                },
              }
            : route === "gemini"
              ? { ...invalid, providerContinuation: { kind: "gemini", producerWitness: {} } }
              : invalid
        api.assertNativeProducerWitnesses([message], route)
      } catch (error) {
        failure = error
      }
      expect(failure).toMatchObject({
        code: "INVALID_ARGUMENT",
        legacyErrorEvent: true,
        message: "Model request rejected locally: native-replay",
        modelFailure: {
          code: "INVALID_ARGUMENT",
          reason: "native-replay",
          validation: {
            route,
            status: "invalid",
            native: "incompatible",
            issues: [{ rule: "native-replay", site: "native" }],
          },
        },
      })
      expect(JSON.stringify(failure)).not.toContain(canary)
      expect(String(failure)).not.toContain(canary)
    }
    expect(() =>
      api.assertNativeProducerWitnesses(
        [
          {
            role: "assistant",
            content: "x",
            providerContinuation: {
              kind: "bedrock",
              reasoningBlocks: [],
              contentOrder: [{ kind: "text", text: "x" }],
              producerWitness: {
                version: 1,
                messagesPrefixId: hex("4"),
                inputSurfaceId: hex("5"),
                callsId: hex("6"),
                callCount: 0,
              },
            },
          },
        ],
        "bedrock",
      ),
    ).not.toThrow()
  })
})

describe("client ingress validation hook", () => {
  it("invokes validateBeforeSnapshot on the original request and forwards it through waiting and retry wrappers", async () => {
    const hookSeen = []
    const executed = []
    const client = {
      validateBeforeSnapshot(request) {
        hookSeen.push(request)
        const descriptor = Object.getOwnPropertyDescriptor(request, "ingressAccessor")
        if (descriptor && !Object.hasOwn(descriptor, "value"))
          throw Object.assign(new Error("ingress rejected accessor metadata"), {
            code: "INGRESS_ACCESSOR",
          })
      },
      async *stream(request) {
        executed.push(request)
        yield { type: "text/chunk", text: "ok" }
        yield { type: "end" }
      },
    }
    const guarded = api.createWaitingGuard(client, {
      firstResponseMs: 1000,
      progressMs: 1000,
    })
    const retrying = api.createRetryingClient(
      guarded,
      api.resolveRetryPolicy({ mode: "normal", maxRetries: 1 }),
    )
    for (const [name, wrapper] of [
      ["guarded", guarded],
      ["retrying", retrying],
    ]) {
      const descriptor = Object.getOwnPropertyDescriptor(wrapper, "validateBeforeSnapshot")
      expect(descriptor, name).toMatchObject({
        enumerable: false,
        configurable: false,
        writable: false,
      })
      expect(typeof descriptor.value, name).toBe("function")
      expect(Object.keys(wrapper), name).not.toContain("validateBeforeSnapshot")
      expect(() => {
        wrapper.validateBeforeSnapshot = () => {}
      }, name).toThrow(TypeError)
    }
    const requestWithAccessor = () => {
      const request = {
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        systemPrompt: "s",
      }
      Object.defineProperty(request, "ingressAccessor", {
        enumerable: true,
        configurable: true,
        get() {
          return "private"
        },
      })
      return request
    }
    for (const [name, wrapper] of [
      ["guarded", guarded],
      ["retrying", retrying],
    ]) {
      const rejected = requestWithAccessor()
      const failure = await wrapper.prepare(rejected).then(
        () => null,
        (error) => error,
      )
      expect(failure, name).toMatchObject({
        code: "INGRESS_ACCESSOR",
        message: "ingress rejected accessor metadata",
      })
      expect(executed, name).toEqual([])
      const directRejected = requestWithAccessor()
      expect(() => wrapper.validateBeforeSnapshot(directRejected), name).toThrow(
        expect.objectContaining({ code: "INGRESS_ACCESSOR" }),
      )
    }

    const directSeen = []
    const direct = {
      validateBeforeSnapshot(request) {
        directSeen.push(request)
        const descriptor = Object.getOwnPropertyDescriptor(request, "ingressAccessor")
        if (descriptor && !Object.hasOwn(descriptor, "value"))
          throw Object.assign(new Error("ingress rejected accessor metadata"), {
            code: "INGRESS_ACCESSOR",
          })
      },
      async *stream(request) {
        executed.push(request)
        yield { type: "text/chunk", text: "direct-ok" }
        yield { type: "end" }
      },
    }
    const directInvalid = requestWithAccessor()
    const directFailure = await api.prepareModelRequest(direct, directInvalid).then(
      () => null,
      (error) => error,
    )
    expect(directFailure).toMatchObject({ code: "INGRESS_ACCESSOR" })
    expect(directSeen[0]).toBe(directInvalid)
    expect(executed).toEqual([])

    const directValid = {
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      systemPrompt: "s",
    }
    directSeen.length = 0
    const directPrepared = await api.prepareModelRequest(direct, directValid)
    expect(directSeen[0]).toBe(directValid)
    expect(await Array.fromAsync(directPrepared.stream())).toEqual([
      { type: "text/chunk", text: "direct-ok" },
      { type: "end" },
    ])

    hookSeen.length = 0
    const valid = {
      messages: [{ role: "user", content: "valid" }],
      tools: [],
      systemPrompt: "s",
    }
    const prepared = await retrying.prepare(valid)
    expect(hookSeen[0]).toBe(valid)
    expect(hookSeen.length).toBeGreaterThanOrEqual(1)
    expect(hookSeen.length).toBeLessThanOrEqual(8)
    const events = await Array.fromAsync(prepared.stream())
    expect(events.some((event) => event.type === "text/chunk" && event.text === "ok")).toBe(
      true,
    )
    expect(events.at(-1)).toEqual({ type: "end" })
    expect(executed.some((request) => request.messages?.[0]?.content === "valid")).toBe(true)
  })
})

describe("image projection abort boundary", () => {
  it("normalizes caller abort reasons to a fixed safe AbortError while retaining invalid-image degradation", async () => {
    const canary = "sk-ant-canary-image-abort-reason-2d6f"
    const controller = new AbortController()
    controller.abort(
      Object.assign(new Error(`caller reason ${canary}`), {
        cause: new Error(canary),
      }),
    )
    const messages = [
      {
        role: "user",
        content: [{ type: "image", image: { mediaType: "image/png", dataBase64: "AAAA" } }],
      },
    ]
    const failure = await api
      .projectImagesForProvider(messages, true, controller.signal)
      .then(
        () => null,
        (error) => error,
      )
    expect(failure).toMatchObject({
      name: "AbortError",
      code: "ABORTED",
      message: "Model request aborted",
    })
    expect(failure.cause).toBeUndefined()
    expect(failure.message).not.toContain(canary)
    expect(String(failure)).not.toContain(canary)
    expect(JSON.stringify(failure)).not.toContain(canary)

    const invalidBase64 = "bm90LWFuLWltYWdl"
    const degraded = await api.projectImagesForProvider(
      [
        {
          role: "user",
          content: [
            { type: "image", image: { mediaType: "image/png", dataBase64: invalidBase64 } },
          ],
        },
      ],
      true,
    )
    expect(degraded[0].content[0]).toMatchObject({ type: "text" })
    expect(degraded[0].content[0].text).toMatch(
      /^\[Image unavailable: Invalid image: bytes do not match declared media type; reference [0-9a-f]{16}\. Original attachment is preserved in session history\. Re-read or regenerate the image\.\]$/,
    )
    expect(degraded[0].content[0].text).not.toContain(invalidBase64)
  })
})
