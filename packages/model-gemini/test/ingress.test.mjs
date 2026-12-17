import { describe, expect, it } from "vitest"
import * as api from "@ih-neo/model-gemini"
import {
  createRetryingClient,
  createWaitingGuard,
  prepareModelRequest,
  resolveRetryPolicy,
} from "@ih-neo/model-wire"
import { assertNoSecret, makePngBase64, sse } from "./support.mjs"

const identity = {
  version: 1,
  runtimeId: "runtime-ingress",
  bindingLifetimeId: "binding-ingress",
  authEpoch: "epoch-ingress",
  scope: "binding-credential",
  coldCompatible: false,
}
const okText = [
  { candidates: [{ index: 0, content: { parts: [{ text: "ok" }] } }] },
  {
    candidates: [{ index: 0, finishReason: "STOP" }],
    usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1, totalTokenCount: 3 },
  },
]

function makeClients() {
  const fetchCalls = []
  const fetch = async (url, init) => {
    fetchCalls.push({
      url: String(url),
      body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
    })
    return new Response(sse(okText), {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    })
  }
  const raw = api.createGeminiClient({
    apiKey: "sk-gemini-synthetic-ingress",
    model: "gemini-3.8-flash",
    providerId: "route",
    inputModalities: ["text", "image"],
    executionIdentity: identity,
    fetch,
  })
  const guarded = createWaitingGuard(raw, { firstResponseMs: 5000, progressMs: 5000 })
  const retrying = createRetryingClient(
    guarded,
    resolveRetryPolicy({ mode: "normal", maxRetries: 1 }),
  )
  return { raw, guarded, retrying, fetchCalls }
}

const wrappers = (clients) => [
  ["raw", clients.raw],
  ["guarded", clients.guarded],
  ["retrying", clients.retrying],
]

const baseContinuation = () => ({
  kind: "gemini",
  model: "gemini-3.8-flash",
  providerId: "route",
  callSignatures: [],
})
const witness = () => ({
  version: 1,
  thinkingConfigId: "a".repeat(64),
  effortConfigId: "b".repeat(64),
  interleavedBeta: false,
  mode: "adaptive",
  interleaving: "disabled",
})

const continuationVariants = [
  [
    "accessor",
    () => {
      const continuation = baseContinuation()
      Object.defineProperty(continuation, "producerWitness", {
        enumerable: true,
        configurable: true,
        get() {
          return witness()
        },
      })
      return continuation
    },
  ],
  [
    "inherited",
    () =>
      Object.assign(Object.create({ producerWitness: witness() }), baseContinuation()),
  ],
  [
    "non-enumerable",
    () => {
      const continuation = baseContinuation()
      Object.defineProperty(continuation, "producerWitness", {
        enumerable: false,
        configurable: true,
        writable: true,
        value: witness(),
      })
      return continuation
    },
  ],
  ["own-data", () => ({ ...baseContinuation(), producerWitness: witness() })],
]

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

const validRequest = () => ({
  systemPrompt: "S",
  tools: [],
  messages: [
    { role: "user", content: "q" },
    {
      role: "assistant",
      content: "history",
      providerContinuation: {
        ...baseContinuation(),
        textSignature: "sig-valid-ingress",
      },
    },
  ],
})

const visionRequest = (dataBase64, signal) => ({
  systemPrompt: "S",
  tools: [],
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "look" },
        { type: "image", image: { mediaType: "image/png", dataBase64 } },
      ],
    },
  ],
  ...(signal ? { signal } : {}),
})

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

  it("rejects accessor, inherited, non-enumerable and closed-data producer witnesses before snapshotting", async () => {
    const clients = makeClients()
    for (const [variant, makeContinuation] of continuationVariants) {
      for (const [name, client] of wrappers(clients)) {
        clients.fetchCalls.length = 0
        const failure = await client.prepare(requestWithContinuation(makeContinuation())).then(
          () => null,
          (error) => error,
        )
        expect(failure, `${variant}/${name}`).toMatchObject({
          code: "INVALID_ARGUMENT",
          legacyErrorEvent: true,
          message: "Model request rejected locally: native-replay",
          modelFailure: {
            code: "INVALID_ARGUMENT",
            reason: "native-replay",
            validation: {
              route: "gemini",
              contract: "gemini-v1",
              status: "invalid",
              native: "incompatible",
              issues: [{ rule: "native-replay", site: "native" }],
            },
          },
        })
        expect(clients.fetchCalls, `${variant}/${name}`).toHaveLength(0)
        const events = await Array.fromAsync(
          client.stream(requestWithContinuation(makeContinuation())),
        )
        expect(events, `${variant}/${name} stream`).toHaveLength(1)
        expect(events[0], `${variant}/${name} stream`).toMatchObject({
          type: "error",
          error: {
            code: "INVALID_ARGUMENT",
            message: "Model request rejected locally: native-replay",
            modelFailure: expect.objectContaining({ reason: "native-replay" }),
          },
        })
        expect(clients.fetchCalls, `${variant}/${name} stream`).toHaveLength(0)
      }
    }
    const directFailure = await prepareModelRequest(
      clients.retrying,
      requestWithContinuation(continuationVariants[0][1]()),
    ).then(
      () => null,
      (error) => error,
    )
    expect(directFailure).toMatchObject({
      code: "INVALID_ARGUMENT",
      modelFailure: expect.objectContaining({ reason: "native-replay" }),
    })
    expect(clients.fetchCalls).toHaveLength(0)
  })

  it("accepts valid Gemini continuation data through wrappers and preserves execution behavior", async () => {
    const clients = makeClients()
    for (const [name, client] of wrappers(clients)) {
      clients.fetchCalls.length = 0
      const order = []
      const confirmations = []
      const request = validRequest()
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
      expect(clients.fetchCalls, name).toHaveLength(0)
      const events = await Array.fromAsync(prepared.stream())
      expect(clients.fetchCalls, name).toHaveLength(1)
      expect(events.at(-1), name).toEqual(
        expect.objectContaining({ type: "end" }),
      )
      expect(events.some((event) => event.type === "error"), name).toBe(false)
      expect(order, name).toEqual(
        expect.arrayContaining(["confirm", "validate", "issue", "activity:response-start"]),
      )
      expect(order.indexOf("confirm"), name).toBeLessThan(order.indexOf("validate"))
      expect(order.indexOf("validate"), name).toBeLessThan(order.indexOf("issue"))
      expect(confirmations, name).toHaveLength(1)
      expect(confirmations[0], name).toMatchObject({
        payloadKind: "http-json-body",
        identity,
      })
      expect(clients.fetchCalls[0].body.contents[1]).toEqual({
        role: "model",
        parts: [{ text: "history", thoughtSignature: "sig-valid-ingress" }],
      })
    }
    const prepared = await prepareModelRequest(clients.retrying, validRequest())
    const events = await Array.fromAsync(prepared.stream())
    expect(events.at(-1)).toEqual(
      expect.objectContaining({ type: "end" }),
    )
  })
})

describe("stateful native carrier getters", () => {
  const expectedFailure = {
    code: "INVALID_ARGUMENT",
    legacyErrorEvent: true,
    message: "Model request rejected locally: native-replay",
    modelFailure: {
      code: "INVALID_ARGUMENT",
      reason: "native-replay",
      validation: {
        route: "gemini",
        contract: "gemini-v1",
        status: "invalid",
        native: "incompatible",
        issues: [{ rule: "native-replay", site: "native" }],
      },
    },
  }
  const maliciousContinuation = () => {
    const continuation = {
      ...baseContinuation(),
      textSignature: "sig-late",
    }
    Object.defineProperty(continuation, "producerWitness", {
      value: witness(),
      enumerable: false,
      configurable: true,
    })
    return continuation
  }

  it("rejects stateful providerContinuation and messages getters without invoking them across raw, guarded and retrying clients", async () => {
    const clients = makeClients()
    for (const [name, wrapped] of wrappers(clients)) {
      clients.fetchCalls.length = 0
      const providerMessage = { role: "assistant", content: "history" }
      let providerReads = 0
      Object.defineProperty(providerMessage, "providerContinuation", {
        enumerable: true,
        configurable: true,
        get() {
          providerReads++
          return providerReads === 1
            ? { ...baseContinuation(), textSignature: "sig-benign" }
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
      expect(providerFailure, `${name}/providerContinuation prepare`).toMatchObject(
        expectedFailure,
      )
      expect(providerReads, `${name}/providerContinuation reads`).toBe(0)
      expect(clients.fetchCalls, `${name}/providerContinuation fetch`).toHaveLength(0)
      const providerEvents = await Array.fromAsync(wrapped.stream(providerRequest))
      expect(providerEvents, `${name}/providerContinuation stream`).toHaveLength(1)
      expect(providerEvents[0], `${name}/providerContinuation stream`).toMatchObject({
        type: "error",
        error: expectedFailure,
      })
      expect(providerReads, `${name}/providerContinuation stream reads`).toBe(0)
      expect(clients.fetchCalls, `${name}/providerContinuation stream fetch`).toHaveLength(0)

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
      expect(messagesFailure, `${name}/messages prepare`).toMatchObject(expectedFailure)
      expect(messagesReads, `${name}/messages reads`).toBe(0)
      expect(clients.fetchCalls, `${name}/messages fetch`).toHaveLength(0)
      const messagesEvents = await Array.fromAsync(wrapped.stream(messagesRequest))
      expect(messagesEvents, `${name}/messages stream`).toHaveLength(1)
      expect(messagesEvents[0], `${name}/messages stream`).toMatchObject({
        type: "error",
        error: expectedFailure,
      })
      expect(messagesReads, `${name}/messages stream reads`).toBe(0)
      expect(clients.fetchCalls, `${name}/messages stream fetch`).toHaveLength(0)
    }
  })
})

describe("image validation abort boundary", () => {
  it("normalizes active uncached image abort reasons through raw, guarded and retrying prepares", async () => {
    const clients = makeClients()
    for (const [index, [name, client]] of wrappers(clients).entries()) {
      const canary = `sk-gemini-canary-uncached-image-abort-${name}-${index}`
      const controller = new AbortController()
      const reason = Object.assign(new Error(`image abort reason ${canary}`), {
        cause: new Error(canary),
      })
      const pending = client.prepare(
        visionRequest(makePngBase64(60 + index, 1, 2), controller.signal),
      )
      setImmediate(() => controller.abort(reason))
      const failure = await pending.then(
        () => null,
        (error) => error,
      )
      expect(failure, name).toMatchObject({
        name: "AbortError",
        code: "ABORTED",
        message: "Model request aborted",
      })
      expect(failure.cause, name).toBeUndefined()
      expect(failure.message, name).not.toContain(canary)
      expect(String(failure), name).not.toContain(canary)
      assertNoSecret(failure, canary)
    }
    expect(clients.fetchCalls).toHaveLength(0)
  }, 30000)

  it("normalizes queued image validation abort reasons and leaves validation slots reusable", async () => {
    const clients = makeClients()
    const firstImage = makePngBase64(80, 4, 5)
    const secondImage = makePngBase64(81, 4, 5)
    const queuedImage = makePngBase64(82, 4, 5)
    const canary = "sk-gemini-canary-queued-image-abort-9c2a"
    const reason = Object.assign(new Error(`queued abort reason ${canary}`), {
      cause: new Error(canary),
    })
    const activeOne = clients.raw.prepare(visionRequest(firstImage))
    const activeTwo = clients.raw.prepare(visionRequest(secondImage))
    const controller = new AbortController()
    const queued = clients.raw.prepare(visionRequest(queuedImage, controller.signal))
    controller.abort(reason)
    const failure = await queued.then(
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
    assertNoSecret(failure, canary)
    const [first, second] = await Promise.all([activeOne, activeTwo])
    expect(first.measurement.input.components.images.imageCount).toBe(1)
    expect(second.measurement.input.components.images.imageCount).toBe(1)
    const reused = await clients.raw.prepare(visionRequest(queuedImage))
    expect(reused.measurement.input.components.images.imageCount).toBe(1)
  }, 30000)

  it("still degrades non-abort InvalidImageError to bounded text", async () => {
    const clients = makeClients()
    const invalidBase64 = Buffer.from("not-an-image-for-ingress").toString("base64")
    const request = visionRequest(invalidBase64)
    const prepared = await clients.raw.prepare(request)
    expect(prepared.validation).toMatchObject({ status: "partial", issues: [] })
    const events = await Array.fromAsync(prepared.stream())
    expect(events.at(-1)).toEqual(
      expect.objectContaining({ type: "end" }),
    )
    expect(clients.fetchCalls).toHaveLength(1)
    const content = clients.fetchCalls[0].body.contents[0].parts
    expect(content[1].type).toBeUndefined()
    expect(content[1].text).toMatch(
      /^\[Image unavailable: Invalid image: .*; reference [0-9a-f]{16}\. Original attachment is preserved in session history\. Re-read or regenerate the image\.\]$/,
    )
    expect(content[1].text).not.toContain(invalidBase64)
    expect(request.messages[0].content[1]).toEqual({
      type: "image",
      image: { mediaType: "image/png", dataBase64: invalidBase64 },
    })
  }, 30000)
})
