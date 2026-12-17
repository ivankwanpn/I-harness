import { expect, it } from "vitest"
import { createModelRuntime } from "@ih-neo/model-runtime"
import {
  emptyRegistry,
  memoryConfigStore,
  memoryCredentials,
} from "./helpers.mjs"

function settings() {
  return {
    providers: {
      alpha: {
        displayName: "Alpha",
        protocol: "openai-completions",
        baseURL: "https://alpha.example.test",
        apiKeyEnv: "ALPHA_KEY",
        models: [{ id: "m" }],
      },
    },
    defaultModel: { provider: "alpha", model: "m" },
  }
}

function requestWithAccessor() {
  const continuation = {}
  Object.defineProperty(continuation, "producerWitness", {
    enumerable: true,
    configurable: true,
    get: () => ({ version: 1 }),
  })
  const message = { role: "assistant", content: "history", providerContinuation: continuation }
  return {
    systemPrompt: "S",
    tools: [],
    messages: [{ role: "user", content: "q" }, message],
    signal: new AbortController().signal,
  }
}

it("forwards validateBeforeSnapshot on the original request before snapshotting and across rebuilt binding clients", async () => {
  const built = []
  const hookCalls = []
  const prepares = []
  const streams = []
  let wait = { firstResponseSeconds: 300, progressSeconds: 300 }
  function buildClient(profile, model) {
    const buildNo = built.length + 1
    const client = {
      get executionIdentity() {
        return profile.executionIdentity
      },
      async prepare(request) {
        prepares.push({ buildNo, request, profile })
        return {
          measurement: { marker: "measurement" },
          validation: { marker: "validation" },
          async *stream() {
            yield { type: "text/chunk", text: "ok-" + buildNo }
            yield { type: "end" }
          },
        }
      },
      stream(request) {
        streams.push({ buildNo, request })
        return (async function* () {
          yield { type: "end" }
        })()
      },
    }
    Object.defineProperty(client, "validateBeforeSnapshot", {
      value: (request) => {
        const continuation = request.messages?.[1]?.providerContinuation
        hookCalls.push({
          buildNo,
          request,
          descriptor: continuation
            ? Object.getOwnPropertyDescriptor(continuation, "producerWitness")
            : undefined,
        })
      },
      enumerable: false,
      configurable: false,
      writable: false,
    })
    built.push({ profile, model, client })
    return client
  }
  const runtime = createModelRuntime({
    configStore: memoryConfigStore(settings()),
    credentials: memoryCredentials({ ALPHA_KEY: "secret" }),
    registry: emptyRegistry(),
    buildClient,
    readModelWait: async () => wait,
    readModelRetryLimit: async () => 5,
  })
  const state = await runtime.resolveModel({})
  expect(state.status).toBe("ready")
  const bindingClient = state.binding.client
  expect(Object.getOwnPropertyDescriptor(bindingClient, "validateBeforeSnapshot")).toMatchObject({
    enumerable: false,
    configurable: false,
    writable: false,
  })
  expect(typeof bindingClient.validateBeforeSnapshot).toBe("function")
  expect(() => {
    bindingClient.validateBeforeSnapshot = () => {}
  }).toThrow(TypeError)

  const first = requestWithAccessor()
  const prepared = await bindingClient.prepare(first)
  expect(prepared.measurement).toEqual({ marker: "measurement" })
  expect(prepared.validation).toEqual({ marker: "validation" })
  expect(hookCalls).toHaveLength(1)
  expect(hookCalls[0].buildNo).toBe(1)
  expect(hookCalls[0].request).toBe(first)
  expect(hookCalls[0].descriptor.get).toBeTypeOf("function")
  expect(prepares).toHaveLength(1)
  expect(prepares[0].buildNo).toBe(1)
  expect(prepares[0].request).not.toBe(first)
  const snapshotted = Object.getOwnPropertyDescriptor(
    prepares[0].request.messages[1].providerContinuation,
    "producerWitness",
  )
  expect(snapshotted).toMatchObject({ value: { version: 1 }, enumerable: true })
  expect(snapshotted.get).toBeUndefined()

  wait = { firstResponseSeconds: 60, progressSeconds: 60 }
  const second = requestWithAccessor()
  await bindingClient.prepare(second)
  expect(built).toHaveLength(2)
  expect(hookCalls.map((call) => call.buildNo)).toEqual([1, 1, 2])
  expect(hookCalls[2].request).toBe(second)
  expect(hookCalls[2].descriptor.get).toBeTypeOf("function")
  expect(prepares[1].buildNo).toBe(2)
  expect(prepares[1].profile.modelWait).toEqual({ firstResponseMs: 60000, progressMs: 60000 })

  const third = requestWithAccessor()
  const events = []
  for await (const event of bindingClient.stream(third)) events.push(event)
  expect(events).toEqual([{ type: "text/chunk", text: "ok-2" }, { type: "end" }])
  expect(hookCalls.at(-1).buildNo).toBe(2)
  expect(hookCalls.at(-1).request).toBe(third)
  expect(hookCalls.at(-1).descriptor.get).toBeTypeOf("function")
  expect(streams).toEqual([])
})

it("keeps binding wrappers compatible with injected clients that do not expose an ingress hook", async () => {
  const runtime = createModelRuntime({
    configStore: memoryConfigStore(settings()),
    credentials: memoryCredentials({ ALPHA_KEY: "secret" }),
    registry: emptyRegistry(),
    buildClient: () => ({
      async *stream() {
        yield { type: "end" }
      },
    }),
    readModelWait: async () => ({ firstResponseSeconds: 300, progressSeconds: 300 }),
    readModelRetryLimit: async () => 5,
  })
  const state = await runtime.resolveModel({})
  expect(state.status).toBe("ready")
  expect(Object.getOwnPropertyDescriptor(state.binding.client, "validateBeforeSnapshot")).toMatchObject({
    enumerable: false,
    configurable: false,
    writable: false,
  })
  expect(() => state.binding.client.validateBeforeSnapshot({ messages: [] })).not.toThrow()
  const prepared = await state.binding.client.prepare({ messages: [] })
  expect(prepared.measurement.input.coverage).toBe("neutral-only")
})
it("keeps previous client and wait policy intact when a rebuilt client rejects ingress", async () => {
  const built = []
  const prepares = []
  let wait = { firstResponseSeconds: 300, progressSeconds: 300 }
  const buildClient = (profile) => {
    const buildNo = built.length + 1
    const client = {
      validateBeforeSnapshot() {
        if (buildNo === 2) throw new Error("candidate-rejected")
      },
      async prepare(request) {
        prepares.push({ buildNo, request, profile })
        return {
          measurement: { marker: "measurement" },
          validation: { marker: "validation" },
          async *stream() {
            yield { type: "end" }
          },
        }
      },
      async *stream() {
        yield { type: "end" }
      },
    }
    built.push({ profile, client })
    return client
  }
  const runtime = createModelRuntime({
    configStore: memoryConfigStore(settings()),
    credentials: memoryCredentials({ ALPHA_KEY: "secret" }),
    registry: emptyRegistry(),
    buildClient,
    readModelWait: async () => wait,
    readModelRetryLimit: async () => 5,
  })
  const state = await runtime.resolveModel({})
  expect(state.status).toBe("ready")
  const client = state.binding.client
  await client.prepare({ messages: [] })
  expect(built).toHaveLength(1)
  expect(prepares[0].buildNo).toBe(1)

  wait = { firstResponseSeconds: 120, progressSeconds: 120 }
  await expect(client.prepare({ messages: [] })).rejects.toThrow("candidate-rejected")
  expect(built).toHaveLength(2)
  expect(prepares).toHaveLength(1)

  // Live wait returns to the original value. If the failed rebuild had already
  // replaced activeClient, no rebuild would occur and build 2's 120s policy
  // would leak into this successful request.
  wait = { firstResponseSeconds: 300, progressSeconds: 300 }
  await client.prepare({ messages: [] })
  expect(built).toHaveLength(2)
  expect(prepares).toHaveLength(2)
  expect(prepares[1].buildNo).toBe(1)
  expect(prepares[1].profile.modelWait).toEqual({ firstResponseMs: 300000, progressMs: 300000 })
})

