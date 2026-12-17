import { createHash } from "node:crypto"
import { describe, expect, it } from "vitest"
import * as api from "@ih-neo/model-bedrock"
import {
  createRetryingClient,
  createWaitingGuard,
  encodeSdkCommandData,
  prepareModelRequest,
  resolveRetryPolicy,
} from "@ih-neo/model-wire"
import { assertNoSecret, baseConfig, recordingRuntime } from "./support.mjs"

const identity = {
  version: 1,
  runtimeId: "runtime-ingress",
  bindingLifetimeId: "binding-ingress",
  authEpoch: "epoch-ingress",
  scope: "binding-credential",
  coldCompatible: false,
}

function digest(domain, value) {
  return createHash("sha256")
    .update(`i-harness:${domain}\0`)
    .update(encodeSdkCommandData(value))
    .digest("hex")
}

function makeClients() {
  const { runtime, calls } = recordingRuntime()
  const raw = api.createBedrockClient(
    {
      ...baseConfig({ executionIdentity: identity, inputModalities: ["text"] }),
    },
    runtime,
  )
  const guarded = createWaitingGuard(raw, { firstResponseMs: 5000, progressMs: 5000 })
  const retrying = createRetryingClient(
    guarded,
    resolveRetryPolicy({ mode: "normal", maxRetries: 1 }),
  )
  return { raw, guarded, retrying, calls, runtime }
}

const wrappers = (clients) => [
  ["raw", clients.raw],
  ["guarded", clients.guarded],
  ["retrying", clients.retrying],
]

const prefixMessages = [{ role: "user", content: [{ text: "q" }] }]
const witnessFor = () => ({
  version: 1,
  messagesPrefixId: digest("converse-messages-prefix-v1", prefixMessages),
  inputSurfaceId: digest("converse-input-surface-v1", {
    system: ["present", [{ text: "S" }]],
    tools: ["absent"],
  }),
  callsId: digest("converse-calls-v1", []),
  callCount: 0,
})

const baseContinuation = () => ({
  kind: "bedrock",
  model: "anthropic.claude-sonnet-4-6",
  providerId: "route",
  reasoningBlocks: [{ reasoningText: { text: "why", signature: "sig-valid-ingress" } }],
  contentOrder: [
    { kind: "reasoning", index: 0 },
    { kind: "text", text: "history" },
  ],
})
const validContinuation = () => ({ ...baseContinuation(), producerWitness: witnessFor() })

const requestWithContinuation = (continuation) => ({
  systemPrompt: "S",
  tools: [],
  messages: [
    { role: "user", content: "q" },
    {
      role: "assistant",
      content: "history",
      providerContinuation: continuation,
    },
  ],
})

const expectedRejection = {
  code: "INVALID_ARGUMENT",
  legacyErrorEvent: true,
  message: "Model request rejected locally: native-replay",
  modelFailure: {
    code: "INVALID_ARGUMENT",
    reason: "native-replay",
    validation: {
      route: "bedrock",
      contract: "bedrock-v1",
      status: "invalid",
      coverage: "final-protocol",
      native: "incompatible",
      issues: [{ rule: "native-replay", site: "native" }],
      gaps: [],
      omittedIssueCount: 0,
    },
  },
}

const rejectedVariants = [
  [
    "accessor",
    () => {
      const continuation = baseContinuation()
      Object.defineProperty(continuation, "producerWitness", {
        enumerable: true,
        configurable: true,
        get() {
          return witnessFor()
        },
      })
      return continuation
    },
  ],
  [
    "inherited",
    () => Object.assign(Object.create({ producerWitness: witnessFor() }), baseContinuation()),
  ],
  [
    "non-enumerable",
    () => {
      const continuation = baseContinuation()
      Object.defineProperty(continuation, "producerWitness", {
        enumerable: false,
        configurable: true,
        writable: true,
        value: witnessFor(),
      })
      return continuation
    },
  ],
  [
    "extra-witness-key",
    () => ({
      ...baseContinuation(),
      producerWitness: { ...witnessFor(), extra: "not-closed" },
    }),
  ],
  [
    "bad-witness-digest",
    () => ({
      ...baseContinuation(),
      producerWitness: { ...witnessFor(), callsId: "not-a-digest" },
    }),
  ],
  [
    "missing-witness-key",
    () => {
      const witness = witnessFor()
      delete witness.callCount
      return { ...baseContinuation(), producerWitness: witness }
    },
  ],
  [
    "inherited-continuation-field",
    () => {
      const continuation = validContinuation()
      delete continuation.kind
      return Object.assign(Object.create({ kind: "bedrock" }), continuation)
    },
  ],
]

describe("native witness ingress through wrappers", () => {
  it("exposes an immutable non-enumerable validateBeforeSnapshot hook on raw, guarded and retrying clients", () => {
    const clients = makeClients()
    for (const [name, client] of wrappers(clients)) {
      const descriptor = Object.getOwnPropertyDescriptor(client, "validateBeforeSnapshot")
      expect(descriptor, name).toMatchObject({
        enumerable: false,
        configurable: false,
        writable: false,
      })
      expect(typeof descriptor.value, name).toBe("function")
      expect(Object.keys(client), name).not.toContain("validateBeforeSnapshot")
      expect(() => {
        client.validateBeforeSnapshot = () => {}
      }, name).toThrow(TypeError)
      expect(client.executionIdentity, name).toEqual(identity)
    }
  })

  it("rejects accessor, inherited, non-enumerable and non-closed producer witnesses before send", async () => {
    const clients = makeClients()
    for (const [variant, makeContinuation] of rejectedVariants) {
      for (const [name, client] of wrappers(clients)) {
        clients.calls.length = 0
        const failure = await client.prepare(requestWithContinuation(makeContinuation())).then(
          () => null,
          (error) => error,
        )
        expect(failure, `${variant}/${name}`).toMatchObject(expectedRejection)
        expect(clients.calls, `${variant}/${name}`).toHaveLength(0)
        const events = await Array.fromAsync(client.stream(requestWithContinuation(makeContinuation())))
        expect(events, `${variant}/${name} stream`).toHaveLength(1)
        expect(events[0], `${variant}/${name} stream`).toMatchObject({
          type: "error",
          error: expectedRejection,
        })
        expect(clients.calls, `${variant}/${name} stream`).toHaveLength(0)
      }
    }
    const directFailure = await prepareModelRequest(
      clients.retrying,
      requestWithContinuation(rejectedVariants[0][1]()),
    ).then(
      () => null,
      (error) => error,
    )
    expect(directFailure).toMatchObject({
      code: "INVALID_ARGUMENT",
      modelFailure: expect.objectContaining({ reason: "native-replay" }),
    })
    expect(clients.calls).toHaveLength(0)
  })

  it("accepts valid Bedrock continuation data through wrappers and preserves execution behavior", async () => {
    const clients = makeClients()
    for (const [name, client] of wrappers(clients)) {
      clients.calls.length = 0
      const order = []
      const confirmations = []
      const request = requestWithContinuation(validContinuation())
      request.validateBeforeTransport = () => order.push("validate")
      request.confirmExecution = (confirmation) => {
        order.push("confirm")
        confirmations.push(confirmation)
      }
      request.onTransportIssue = () => order.push("issue")
      request.onStreamActivity = (kind) => order.push(`activity:${kind}`)
      const prepared = await client.prepare(request)
      expect(prepared.validation, name).toMatchObject({
        status: "partial",
        native: "preserved",
        issues: [],
      })
      expect(clients.calls, name).toHaveLength(0)
      const events = await Array.fromAsync(prepared.stream())
      expect(clients.calls, name).toHaveLength(1)
      expect(clients.calls[0].command).toBe("ConverseStreamCommand")
      expect(events.at(-1), name).toEqual(expect.objectContaining({ type: "end" }))
      expect(events.some((event) => event.type === "error"), name).toBe(false)
      expect(order, name).toEqual(
        expect.arrayContaining(["confirm", "validate", "issue", "activity:response-start"]),
      )
      expect(order.indexOf("confirm"), name).toBeLessThan(order.indexOf("validate"))
      expect(order.indexOf("validate"), name).toBeLessThan(order.indexOf("issue"))
      expect(order.indexOf("issue"), name).toBeLessThan(order.indexOf("activity:response-start"))
      expect(confirmations, name).toHaveLength(1)
      expect(confirmations[0], name).toMatchObject({
        payloadKind: "sdk-command-estimate",
        identity,
      })
      expect(clients.calls[0].input.messages[1].content).toEqual([
        {
          reasoningContent: {
            reasoningText: { text: "why", signature: "sig-valid-ingress" },
          },
        },
        { text: "history" },
      ])
    }
    const prepared = await prepareModelRequest(clients.retrying, requestWithContinuation(validContinuation()))
    const events = await Array.fromAsync(prepared.stream())
    expect(events.at(-1)).toEqual(expect.objectContaining({ type: "end" }))
    expect(prepared.validation.native).toBe("preserved")
  })
})

describe("stateful native carrier getters and raw descriptor gates", () => {
  const maliciousContinuation = () => {
    const continuation = baseContinuation()
    Object.defineProperty(continuation, "producerWitness", {
      value: witnessFor(),
      enumerable: false,
      configurable: true,
    })
    return continuation
  }

  it("rejects stateful providerContinuation and messages getters without invoking them across raw, guarded and retrying clients", async () => {
    const clients = makeClients()
    for (const [name, wrapped] of wrappers(clients)) {
      clients.calls.length = 0
      const providerMessage = { role: "assistant", content: "history" }
      let providerReads = 0
      Object.defineProperty(providerMessage, "providerContinuation", {
        enumerable: true,
        configurable: true,
        get() {
          providerReads++
          return providerReads === 1
            ? validContinuation()
            : maliciousContinuation()
        },
      })
      const providerRequest = {
        systemPrompt: "S",
        tools: [],
        messages: [{ role: "user", content: "q" }, providerMessage],
      }
      const providerFailure = await wrapped.prepare(providerRequest).then(
        () => null,
        (error) => error,
      )
      expect(providerFailure, `${name}/providerContinuation prepare`).toMatchObject(expectedRejection)
      expect(providerReads, `${name}/providerContinuation reads`).toBe(0)
      expect(clients.calls, `${name}/providerContinuation send`).toHaveLength(0)
      const providerEvents = await Array.fromAsync(wrapped.stream(providerRequest))
      expect(providerEvents, `${name}/providerContinuation stream`).toHaveLength(1)
      expect(providerEvents[0], `${name}/providerContinuation stream`).toMatchObject({
        type: "error",
        error: expectedRejection,
      })
      expect(providerReads, `${name}/providerContinuation stream reads`).toBe(0)
      expect(clients.calls, `${name}/providerContinuation stream send`).toHaveLength(0)

      let messagesReads = 0
      const messagesRequest = { systemPrompt: "S", tools: [] }
      Object.defineProperty(messagesRequest, "messages", {
        enumerable: true,
        configurable: true,
        get() {
          messagesReads++
          return messagesReads === 1
            ? [{ role: "user", content: "q" }]
            : [
                { role: "user", content: "q" },
                {
                  role: "assistant",
                  content: "history",
                  providerContinuation: maliciousContinuation(),
                },
              ]
        },
      })
      const messagesFailure = await wrapped.prepare(messagesRequest).then(
        () => null,
        (error) => error,
      )
      expect(messagesFailure, `${name}/messages prepare`).toMatchObject(expectedRejection)
      expect(messagesReads, `${name}/messages reads`).toBe(0)
      expect(clients.calls, `${name}/messages send`).toHaveLength(0)
      const messagesEvents = await Array.fromAsync(wrapped.stream(messagesRequest))
      expect(messagesEvents, `${name}/messages stream`).toHaveLength(1)
      expect(messagesEvents[0], `${name}/messages stream`).toMatchObject({
        type: "error",
        error: expectedRejection,
      })
      expect(messagesReads, `${name}/messages stream reads`).toBe(0)
      expect(clients.calls, `${name}/messages stream send`).toHaveLength(0)
    }
  })

  it("rejects sparse message arrays and accessor message elements without reading them", async () => {
    const clients = makeClients()
    const sparse = new Array(2)
    sparse[1] = { role: "user", content: "q" }
    const sparseFailure = await clients.raw
      .prepare({ systemPrompt: "S", tools: [], messages: sparse })
      .then(
        () => null,
        (error) => error,
      )
    expect(sparseFailure).toMatchObject(expectedRejection)

    let elementReads = 0
    const messages = []
    Object.defineProperty(messages, "0", {
      enumerable: true,
      configurable: true,
      get() {
        elementReads++
        return { role: "user", content: "q" }
      },
    })
    messages.length = 1
    const elementFailure = await clients.raw
      .prepare({ systemPrompt: "S", tools: [], messages })
      .then(
        () => null,
        (error) => error,
      )
    expect(elementFailure).toMatchObject(expectedRejection)
    expect(elementReads).toBe(0)
    expect(clients.calls).toHaveLength(0)
  })

  it("does not echo invalid native witness canaries or read poisoned getters", async () => {
    const canary = "sk-bedrock-canary-ingress-7b3e"
    const clients = makeClients()
    let reads = 0
    const witness = witnessFor()
    Object.defineProperty(witness, "callsId", {
      enumerable: true,
      configurable: true,
      get() {
        reads++
        return canary
      },
    })
    const request = requestWithContinuation({ ...baseContinuation(), producerWitness: witness })
    const failure = await clients.raw.prepare(request).then(
      () => null,
      (error) => error,
    )
    expect(failure).toMatchObject(expectedRejection)
    expect(reads).toBe(0)
    assertNoSecret(failure, canary)
    assertNoSecret(await Array.fromAsync(clients.raw.stream(request)), canary)
  })

  it("rejects stateful reasoningBlocks and contentOrder getters without invoking them across raw, guarded and retrying clients", async () => {
    const firstValues = {
      reasoningBlocks: [{ reasoningText: { text: "why", signature: "sig-valid-ingress" } }],
      contentOrder: [
        { kind: "reasoning", index: 0 },
        { kind: "text", text: "history" },
      ],
    }
    for (const [field, secondValue] of [
      ["reasoningBlocks", []],
      ["contentOrder", []],
    ]) {
      const clients = makeClients()
      for (const [name, wrapped] of wrappers(clients)) {
        let reads = 0
        const continuation = validContinuation()
        Object.defineProperty(continuation, field, {
          enumerable: true,
          configurable: true,
          get() {
            reads++
            return reads === 1 ? firstValues[field] : secondValue
          },
        })
        const request = requestWithContinuation(continuation)
        clients.calls.length = 0
        const failure = await wrapped.prepare(request).then(
          () => null,
          (error) => error,
        )
        expect(failure, `${field}/${name}/prepare`).toMatchObject(expectedRejection)
        expect(reads, `${field}/${name}/prepare reads`).toBe(0)
        expect(clients.calls, `${field}/${name}/prepare send`).toHaveLength(0)
        const events = await Array.fromAsync(wrapped.stream(request))
        const errorEvents = events.filter((event) => event.type === "error")
        expect(errorEvents, `${field}/${name}/stream`).toHaveLength(1)
        expect(errorEvents[0], `${field}/${name}/stream`).toMatchObject({
          type: "error",
          error: expectedRejection,
        })
        expect(reads, `${field}/${name}/stream reads`).toBe(0)
        expect(clients.calls, `${field}/${name}/stream send`).toHaveLength(0)
      }
    }
  })
})
