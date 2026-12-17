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
const bedrockWitness = (overrides = {}) => ({
  version: 1,
  messagesPrefixId: hex("1"),
  inputSurfaceId: hex("2"),
  callsId: hex("3"),
  callCount: 0,
  ...overrides,
})
const bedrockContinuation = () => ({
  kind: "bedrock",
  model: "anthropic.claude-sonnet-4-6",
  providerId: "route",
  reasoningBlocks: [{ reasoningText: { text: "think", signature: "sig" } }],
  contentOrder: [
    { kind: "reasoning", index: 0 },
    { kind: "text", text: "history" },
  ],
  producerWitness: bedrockWitness(),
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

describe("raw native request ingress gate", () => {
  const routes = ["anthropic-messages", "gemini", "bedrock"]

  function expectNativeReplayFailure(action, route) {
    let failure
    try {
      action()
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
    return failure
  }

  it("accepts plain or frozen requests and preserves route-specific witness semantics", () => {
    for (const route of routes) {
      expect(() => api.assertNativeRequestIngress({}, route)).not.toThrow()
      expect(() => api.assertNativeRequestIngress(null, route)).not.toThrow()
      expect(() =>
        api.assertNativeRequestIngress(
          {
            messages: [
              { role: "user", content: "hi" },
              { role: "assistant", content: "answer" },
            ],
          },
          route,
        ),
      ).not.toThrow()
    }
    const frozenRequest = Object.freeze({
      messages: Object.freeze([
        Object.freeze({ role: "user", content: "hi" }),
        Object.freeze({
          role: "assistant",
          content: "history",
          providerContinuation: Object.freeze({
            kind: "anthropic",
            producerWitness: Object.freeze(anthropicWitness()),
          }),
        }),
      ]),
    })
    expect(() =>
      api.assertNativeRequestIngress(frozenRequest, "anthropic-messages"),
    ).not.toThrow()
    expect(() => api.assertNativeRequestIngress(frozenRequest, "gemini")).not.toThrow()

    const geminiContinuation = Object.freeze({
      kind: "gemini",
      model: "gemini-3.8-flash",
      providerId: "route",
      callSignatures: [],
      textSignature: "sig-valid",
    })
    const geminiRequest = {
      messages: [
        { role: "user", content: "hi" },
        {
          role: "assistant",
          content: "history",
          providerContinuation: geminiContinuation,
        },
      ],
    }
    expect(() =>
      api.assertNativeRequestIngress(geminiRequest, "gemini"),
    ).not.toThrow()
    expectNativeReplayFailure(
      () =>
        api.assertNativeRequestIngress(
          {
            messages: [
              { role: "user", content: "hi" },
              {
                role: "assistant",
                content: "history",
                providerContinuation: {
                  kind: "gemini",
                  callSignatures: [],
                  producerWitness: anthropicWitness(),
                },
              },
            ],
          },
          "gemini",
        ),
      "gemini",
    )
    expect(() =>
      api.assertNativeRequestIngress(
        {
          messages: [
            {
              role: "assistant",
              content: "history",
              providerContinuation: {
                kind: "openai-compatible",
                reasoningContent: "other protocol remains untouched",
              },
            },
          ],
        },
        "gemini",
      ),
    ).not.toThrow()

    const unrelatedGetterRequest = {
      messages: [],
      systemPrompt: "s",
    }
    const unrelatedMessage = { role: "user", content: "hi" }
    Object.defineProperty(unrelatedMessage, "unrelated", {
      enumerable: true,
      get() {
        throw new Error("unrelated getter must not be read")
      },
    })
    unrelatedGetterRequest.messages = [unrelatedMessage]
    Object.defineProperty(unrelatedGetterRequest, "unrelatedRequestField", {
      enumerable: true,
      get() {
        throw new Error("unrelated request getter must not be read")
      },
    })
    expect(() =>
      api.assertNativeRequestIngress(unrelatedGetterRequest, "gemini"),
    ).not.toThrow()
  })

  it("rejects stateful getters on request, array, message and continuation carriers without invoking them", () => {
    let reads = 0
    const requestGetter = { systemPrompt: "S", tools: [] }
    Object.defineProperty(requestGetter, "messages", {
      enumerable: true,
      configurable: true,
      get() {
        reads++
        return reads === 1
          ? [{ role: "user", content: "q" }]
          : [
              {
                role: "assistant",
                content: "history",
                providerContinuation: {
                  kind: "gemini",
                  callSignatures: [],
                  textSignature: "sig-late",
                },
              },
            ]
      },
    })
    expectNativeReplayFailure(
      () => api.assertNativeRequestIngress(requestGetter, "gemini"),
      "gemini",
    )
    expect(reads).toBe(0)

    let elementReads = 0
    const messageGetterArray = []
    Object.defineProperty(messageGetterArray, "0", {
      enumerable: true,
      configurable: true,
      get() {
        elementReads++
        return elementReads === 1
          ? { role: "user", content: "q" }
          : {
              role: "assistant",
              content: "history",
              providerContinuation: {
                kind: "gemini",
                callSignatures: [],
                textSignature: "sig-late",
              },
            }
      },
    })
    expectNativeReplayFailure(
      () =>
        api.assertNativeRequestIngress(
          { messages: messageGetterArray },
          "gemini",
        ),
      "gemini",
    )
    expect(elementReads).toBe(0)

    for (const [field, makeMessage] of [
      [
        "role",
        () => {
          let getterReads = 0
          const message = { content: "history" }
          Object.defineProperty(message, "role", {
            enumerable: true,
            configurable: true,
            get() {
              getterReads++
              return getterReads === 1 ? "user" : "assistant"
            },
          })
          return { message, calls: () => getterReads }
        },
      ],
      [
        "content",
        () => {
          let getterReads = 0
          const message = { role: "assistant" }
          Object.defineProperty(message, "content", {
            enumerable: true,
            configurable: true,
            get() {
              getterReads++
              return getterReads === 1 ? "benign" : "history"
            },
          })
          return { message, calls: () => getterReads }
        },
      ],
      [
        "providerContinuation",
        () => {
          let getterReads = 0
          const message = { role: "assistant", content: "history" }
          Object.defineProperty(message, "providerContinuation", {
            enumerable: true,
            configurable: true,
            get() {
              getterReads++
              return getterReads === 1
                ? { kind: "gemini", callSignatures: [] }
                : {
                    kind: "gemini",
                    callSignatures: [],
                    textSignature: "sig-late",
                  }
            },
          })
          return { message, calls: () => getterReads }
        },
      ],
    ]) {
      const stateful = makeMessage()
      expectNativeReplayFailure(
        () =>
          api.assertNativeRequestIngress(
            { messages: [{ role: "user", content: "q" }, stateful.message] },
            "gemini",
          ),
        "gemini",
      )
      expect(stateful.calls(), field).toBe(0)
    }

    let kindReads = 0
    const kindGetter = {}
    Object.defineProperty(kindGetter, "kind", {
      enumerable: true,
      configurable: true,
      get() {
        kindReads++
        return kindReads === 1 ? "user" : "gemini"
      },
    })
    expectNativeReplayFailure(
      () =>
        api.assertNativeRequestIngress(
          {
            messages: [
              {
                role: "assistant",
                content: "history",
                providerContinuation: kindGetter,
              },
            ],
          },
          "gemini",
        ),
      "gemini",
    )
    expect(kindReads).toBe(0)

    let witnessReads = 0
    const witnessGetter = { kind: "anthropic" }
    Object.defineProperty(witnessGetter, "producerWitness", {
      enumerable: true,
      configurable: true,
      get() {
        witnessReads++
        return witnessReads === 1 ? undefined : anthropicWitness()
      },
    })
    expectNativeReplayFailure(
      () =>
        api.assertNativeRequestIngress(
          {
            messages: [
              {
                role: "assistant",
                content: "history",
                providerContinuation: witnessGetter,
              },
            ],
          },
          "anthropic-messages",
        ),
      "anthropic-messages",
    )
    expect(witnessReads).toBe(0)
  })

  it("rejects inherited and non-enumerable carriers and sparse message arrays fail closed", () => {
    const inheritedRequest = Object.create({
      messages: [{ role: "user", content: "q" }],
    })
    expectNativeReplayFailure(
      () => api.assertNativeRequestIngress(inheritedRequest, "gemini"),
      "gemini",
    )
    const nonEnumerableRequest = {}
    Object.defineProperty(nonEnumerableRequest, "messages", {
      value: [{ role: "user", content: "q" }],
      enumerable: false,
    })
    expectNativeReplayFailure(
      () => api.assertNativeRequestIngress(nonEnumerableRequest, "gemini"),
      "gemini",
    )
    const inheritedRole = Object.assign(Object.create({ role: "assistant" }), {
      content: "history",
    })
    expectNativeReplayFailure(
      () =>
        api.assertNativeRequestIngress(
          { messages: [inheritedRole] },
          "gemini",
        ),
      "gemini",
    )
    const nonEnumerableProvider = { role: "assistant", content: "history" }
    Object.defineProperty(nonEnumerableProvider, "providerContinuation", {
      value: { kind: "gemini", callSignatures: [] },
      enumerable: false,
    })
    expectNativeReplayFailure(
      () =>
        api.assertNativeRequestIngress(
          { messages: [nonEnumerableProvider] },
          "gemini",
        ),
      "gemini",
    )
    const inheritedKind = Object.assign(Object.create({ kind: "anthropic" }), {
      producerWitness: anthropicWitness(),
    })
    expectNativeReplayFailure(
      () =>
        api.assertNativeRequestIngress(
          {
            messages: [
              {
                role: "assistant",
                content: "history",
                providerContinuation: inheritedKind,
              },
            ],
          },
          "anthropic-messages",
        ),
      "anthropic-messages",
    )
    const nonEnumerableWitness = { kind: "anthropic" }
    Object.defineProperty(nonEnumerableWitness, "producerWitness", {
      value: anthropicWitness(),
      enumerable: false,
    })
    expectNativeReplayFailure(
      () =>
        api.assertNativeRequestIngress(
          {
            messages: [
              {
                role: "assistant",
                content: "history",
                providerContinuation: nonEnumerableWitness,
              },
            ],
          },
          "anthropic-messages",
        ),
      "anthropic-messages",
    )
    const sparse = []
    sparse.length = 2
    sparse[1] = { role: "user", content: "q" }
    expectNativeReplayFailure(
      () => api.assertNativeRequestIngress({ messages: sparse }, "gemini"),
      "gemini",
    )
  })

  it("rejects stateful nested continuation getters without invoking them", () => {
    const requests = (continuation) => ({
      messages: [
        { role: "user", content: "q" },
        { role: "assistant", content: "history", providerContinuation: continuation },
      ],
    })
    let reasoningReads = 0
    const reasoningGetter = bedrockContinuation()
    Object.defineProperty(reasoningGetter, "reasoningBlocks", {
      enumerable: true,
      configurable: true,
      get() {
        reasoningReads++
        return reasoningReads === 1
          ? [{ reasoningText: { text: "think", signature: "sig" } }]
          : []
      },
    })
    expectNativeReplayFailure(
      () => api.assertNativeRequestIngress(requests(reasoningGetter), "bedrock"),
      "bedrock",
    )
    expect(reasoningReads).toBe(0)

    let orderReads = 0
    const orderGetter = bedrockContinuation()
    Object.defineProperty(orderGetter, "contentOrder", {
      enumerable: true,
      configurable: true,
      get() {
        orderReads++
        return orderReads === 1
          ? [
              { kind: "reasoning", index: 0 },
              { kind: "text", text: "history" },
            ]
          : []
      },
    })
    expectNativeReplayFailure(
      () => api.assertNativeRequestIngress(requests(orderGetter), "bedrock"),
      "bedrock",
    )
    expect(orderReads).toBe(0)

    let signatureReads = 0
    const signed = { text: "think" }
    Object.defineProperty(signed, "signature", {
      enumerable: true,
      configurable: true,
      get() {
        signatureReads++
        return signatureReads === 1 ? "sig" : ""
      },
    })
    const nestedGetter = bedrockContinuation()
    nestedGetter.reasoningBlocks = [{ reasoningText: signed }]
    expectNativeReplayFailure(
      () => api.assertNativeRequestIngress(requests(nestedGetter), "bedrock"),
      "bedrock",
    )
    expect(signatureReads).toBe(0)
  })

  it("rejects accessors, inherited, non-enumerable, symbol, custom-prototype and sparse nested native data", () => {
    const requests = (continuation) => ({
      messages: [
        { role: "user", content: "q" },
        { role: "assistant", content: "history", providerContinuation: continuation },
      ],
    })
    const variants = []
    {
      const continuation = bedrockContinuation()
      const block = continuation.reasoningBlocks[0]
      let reads = 0
      Object.defineProperty(block, "reasoningText", {
        enumerable: true,
        configurable: true,
        get() {
          reads++
          return { text: "think", signature: "sig" }
        },
      })
      variants.push(["nested-accessor", continuation, () => reads === 0])
    }
    {
      const continuation = bedrockContinuation()
      const block = continuation.reasoningBlocks[0]
      delete block.reasoningText
      block.reasoningText = Object.assign(Object.create({ text: "think", signature: "sig" }), {})
      variants.push(["nested-inherited-object", continuation])
    }
    {
      const continuation = bedrockContinuation()
      Object.defineProperty(continuation.reasoningBlocks[0], "hidden", {
        value: "x",
        enumerable: false,
      })
      variants.push(["nested-non-enumerable", continuation])
    }
    {
      const continuation = bedrockContinuation()
      continuation[Symbol("extra")] = "x"
      variants.push(["symbol-key", continuation])
    }
    {
      const continuation = bedrockContinuation()
      const customPrototype = [
        { kind: "reasoning", index: 0 },
        { kind: "text", text: "history" },
      ]
      Object.setPrototypeOf(customPrototype, {})
      continuation.contentOrder = customPrototype
      variants.push(["custom-array-prototype", continuation])
    }
    {
      const continuation = bedrockContinuation()
      const sparse = []
      sparse.length = 2
      sparse[0] = { kind: "reasoning", index: 0 }
      continuation.contentOrder = sparse
      variants.push(["sparse-array-hole", continuation])
    }
    {
      const continuation = bedrockContinuation()
      Object.defineProperty(continuation.contentOrder, "0", {
        enumerable: true,
        configurable: true,
        get() {
          throw new Error("array element getter must not run")
        },
      })
      variants.push(["array-element-accessor", continuation])
    }
    {
      const continuation = bedrockContinuation()
      Object.defineProperty(continuation.producerWitness, "callsId", {
        enumerable: false,
        value: hex("3"),
      })
      variants.push(["nested-non-enumerable-witness", continuation])
    }
    {
      const continuation = bedrockContinuation()
      Object.setPrototypeOf(continuation, { kind: "bedrock" })
      variants.push(["custom-object-prototype", continuation])
    }
    for (const [name, continuation, check] of variants) {
      const failure = expectNativeReplayFailure(
        () => api.assertNativeRequestIngress(requests(continuation), "bedrock"),
        "bedrock",
      )
      expect(failure.message, name).toBe("Model request rejected locally: native-replay")
      if (check) expect(check(), name).toBe(true)
    }
  })

  it("preserves frozen, plain and cyclic valid native continuation data", () => {
    const continuation = bedrockContinuation()
    continuation.self = continuation
    continuation.reasoningBlocks[0].self = continuation.reasoningBlocks
    expect(() =>
      api.assertNativeRequestIngress(
        {
          messages: [
            { role: "user", content: "q" },
            { role: "assistant", content: "history", providerContinuation: continuation },
          ],
        },
        "bedrock",
      ),
    ).not.toThrow()
    const frozen = Object.freeze({
      ...bedrockContinuation(),
      reasoningBlocks: Object.freeze([
        Object.freeze({
          reasoningText: Object.freeze({ text: "think", signature: "sig" }),
        }),
      ]),
      contentOrder: Object.freeze([
        Object.freeze({ kind: "reasoning", index: 0 }),
        Object.freeze({ kind: "text", text: "history" }),
      ]),
      producerWitness: Object.freeze(bedrockWitness()),
    })
    expect(() =>
      api.assertNativeRequestIngress(
        {
          messages: [
            { role: "user", content: "q" },
            { role: "assistant", content: "history", providerContinuation: frozen },
          ],
        },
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

describe("client dispose propagation", () => {
  it("binds immutable dispose through prepared, waiting and retry wrappers", async () => {
    let disposed = 0
    const raw = {
      async *stream() {
        yield { type: "text/chunk", text: "ok" }
        yield { type: "end" }
      },
      async dispose() {
        disposed++
        await Promise.resolve()
      },
    }
    const wrapped = api.withPreparedRequests(raw, (inner) => inner)
    const guarded = api.createWaitingGuard(raw, { firstResponseMs: 1000, progressMs: 1000 })
    const retrying = api.createRetryingClient(
      guarded,
      api.resolveRetryPolicy({ mode: "normal", maxRetries: 1 }),
    )
    for (const [name, client] of [
      ["wrapped", wrapped],
      ["guarded", guarded],
      ["retrying", retrying],
    ]) {
      const descriptor = Object.getOwnPropertyDescriptor(client, "dispose")
      expect(descriptor, name).toMatchObject({
        enumerable: false,
        configurable: false,
        writable: false,
      })
      expect(typeof descriptor.value, name).toBe("function")
      expect(() => {
        client.dispose = () => {}
      }, name).toThrow(TypeError)
      const detached = client.dispose
      await detached()
    }
    expect(disposed).toBe(3)
    const plain = {
      async *stream() {
        yield { type: "end" }
      },
    }
    const plainGuarded = api.createWaitingGuard(plain, { firstResponseMs: 1000, progressMs: 1000 })
    expect(Object.prototype.hasOwnProperty.call(plainGuarded, "dispose")).toBe(false)
    expect("dispose" in plainGuarded).toBe(false)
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
