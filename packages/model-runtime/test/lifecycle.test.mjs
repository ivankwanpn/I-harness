import { expect, it, vi } from "vitest"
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

function fixture(builder) {
  const runtime = createModelRuntime({
    configStore: memoryConfigStore(settings()),
    credentials: memoryCredentials({ ALPHA_KEY: "secret" }),
    registry: emptyRegistry(),
    buildClient: builder.buildClient,
    readModelWait: async () => builder.wait,
    readModelRetryLimit: async () => 5,
  })
  return runtime
}

function ownedBuilder(descriptor = {}) {
  const built = []
  const events = []
  let wait = { firstResponseSeconds: 300, progressSeconds: 300 }
  function buildClient(profile, model) {
    const buildNo = built.length + 1
    let release
    const gate = new Promise((resolve) => {
      release = resolve
    })
    const client = {
      get executionIdentity() {
        return profile.executionIdentity
      },
      dispose: vi.fn(async () => {
        events.push(`dispose-${buildNo}`)
      }),
      async prepare(request) {
        return {
          marker: `prepared-${buildNo}`,
          measurement: { marker: "measurement" },
          validation: { marker: "validation" },
          async *stream() {
            events.push(`stream-${buildNo}`)
            if (descriptor.slow) {
              yield { type: "text/chunk", text: `first-${buildNo}` }
              await gate
              yield { type: "end" }
            } else {
              yield { type: "text/chunk", text: `ok-${buildNo}` }
              yield { type: "end" }
            }
          },
          withOutputCap(cap) {
            return { ...this, cap }
          },
        }
      },
      async *stream(request) {
        events.push(`direct-${buildNo}`)
        yield { type: "end" }
      },
    }
    built.push({ profile, model, client, release })
    return client
  }
  const builder = {
    get wait() {
      return wait
    },
    setWait(next) {
      wait = next
    },
    built,
    events,
    buildClient,
  }
  return builder
}

it("exposes immutable idempotent dispose on the binding client and destroys the owned client once", async () => {
  const builder = ownedBuilder()
  const runtime = fixture(builder)
  const state = await runtime.resolveModel({})
  expect(state.status).toBe("ready")
  const client = state.binding.client
  expect(Object.getOwnPropertyDescriptor(client, "dispose")).toMatchObject({
    enumerable: false,
    configurable: false,
    writable: false,
  })
  expect(() => {
    client.dispose = () => {}
  }).toThrow(TypeError)
  const prepared = await client.prepare({ messages: [] })
  expect(prepared.marker).toBe("prepared-1")
  const events = []
  for await (const event of prepared.stream()) events.push(event)
  expect(events.map((event) => event.type)).toEqual(["text/chunk", "end"])
  expect(builder.built[0].client.dispose).not.toHaveBeenCalled()
  await Promise.all([client.dispose(), client.dispose()])
  await client.dispose()
  expect(builder.built[0].client.dispose).toHaveBeenCalledTimes(1)
  await expect(client.prepare({ messages: [] })).rejects.toMatchObject({
    code: "MODEL_CLIENT_DISPOSED",
  })
})

it("rebuilds on live wait changes, disposes the retired client once, and reacquires fresh for an old prepared handle", async () => {
  const builder = ownedBuilder()
  const runtime = fixture(builder)
  const state = await runtime.resolveModel({})
  expect(state.status).toBe("ready")
  const binding = state.binding.client
  const oldPrepared = await binding.prepare({ messages: [] })
  expect(oldPrepared.marker).toBe("prepared-1")

  builder.setWait({ firstResponseSeconds: 60, progressSeconds: 60 })
  const nextPrepared = await binding.prepare({ messages: [] })
  expect(builder.built).toHaveLength(2)
  expect(builder.built[0].client.dispose).toHaveBeenCalledTimes(1)
  expect(nextPrepared.marker).toBe("prepared-2")

  // The prepared request captured before the rebuild must not use the disposed
  // client; the binding transparently re-prepares it on the current generation.
  const oldEvents = []
  for await (const event of oldPrepared.stream()) oldEvents.push(event)
  expect(oldEvents).toEqual([
    { type: "text/chunk", text: "ok-2" },
    { type: "end" },
  ])
  const nextEvents = []
  for await (const event of nextPrepared.stream()) nextEvents.push(event)
  expect(nextEvents).toEqual([
    { type: "text/chunk", text: "ok-2" },
    { type: "end" },
  ])
  expect(builder.built[0].client.dispose).toHaveBeenCalledTimes(1)
  expect(builder.built[1].client.dispose).not.toHaveBeenCalled()
  await binding.dispose()
  expect(builder.built[1].client.dispose).toHaveBeenCalledTimes(1)
})

it("waits for an in-flight retired stream before disposing the old client", async () => {
  const builder = ownedBuilder({ slow: true })
  const runtime = fixture(builder)
  const state = await runtime.resolveModel({})
  const binding = state.binding.client
  const first = await binding.prepare({ messages: [] })
  const iterator = first.stream()[Symbol.asyncIterator]()
  expect(await iterator.next()).toEqual({
    done: false,
    value: { type: "text/chunk", text: "first-1" },
  })
  expect(builder.built[0].client.dispose).not.toHaveBeenCalled()

  builder.setWait({ firstResponseSeconds: 120, progressSeconds: 120 })
  const second = await binding.prepare({ messages: [] })
  expect(builder.built).toHaveLength(2)
  expect(builder.built[0].client.dispose).not.toHaveBeenCalled()
  expect(builder.built[1].client.dispose).not.toHaveBeenCalled()

  builder.built[0].release()
  const rest = []
  for (;;) {
    const next = await iterator.next()
    if (next.done) break
    rest.push(next.value)
  }
  expect(rest).toEqual([{ type: "end" }])
  expect(builder.built[0].client.dispose).toHaveBeenCalledTimes(1)
  expect(second.marker).toBe("prepared-2")
  // Build 2 from the original binding is still live and disposed exactly once.
  await binding.dispose()
  expect(builder.built[1].client.dispose).toHaveBeenCalledTimes(1)
})

it("rejects a rebuild candidate after disposing it and keeps the previous generation usable", async () => {
  const built = []
  let wait = { firstResponseSeconds: 300, progressSeconds: 300 }
  function buildClient(profile) {
    const buildNo = built.length + 1
    const client = {
      dispose: vi.fn(async () => {}),
      async prepare() {
        return {
          measurement: { buildNo },
          stream: () => (async function* () {
            yield { type: "end" }
          })(),
        }
      },
      async *stream() {
        yield { type: "end" }
      },
    }
    Object.defineProperty(client, "validateBeforeSnapshot", {
      value() {
        if (buildNo === 2) throw new Error("candidate-rejected")
      },
      enumerable: false,
      configurable: false,
      writable: false,
    })
    built.push(client)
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
  const binding = state.binding.client
  wait = { firstResponseSeconds: 60, progressSeconds: 60 }
  await expect(binding.prepare({ messages: [] })).rejects.toThrow("candidate-rejected")
  expect(built).toHaveLength(2)
  expect(built[1].dispose).toHaveBeenCalledTimes(1)
  expect(built[0].dispose).not.toHaveBeenCalled()
  wait = { firstResponseSeconds: 300, progressSeconds: 300 }
  const prepared = await binding.prepare({ messages: [] })
  expect(prepared.measurement).toEqual({ buildNo: 1 })
  expect(built).toHaveLength(2)
  await binding.dispose()
  expect(built[0].dispose).toHaveBeenCalledTimes(1)
  expect(built[1].dispose).toHaveBeenCalledTimes(1)
})

function scriptedBuilder() {
  const built = []
  const gates = new Map()
  const prepareCalls = []
  let wait = { firstResponseSeconds: 300, progressSeconds: 300 }
  function deferGate(key) {
    const gate = {}
    gate.promise = new Promise((resolve) => {
      gate.resolve = resolve
    })
    gate.started = new Promise((resolve) => {
      gate.markStarted = resolve
    })
    gates.set(key, gate)
    return gate
  }
  function buildClient() {
    const buildNo = built.length + 1
    let prepares = 0
    const capCalls = []
    const streamCalls = []
    let disposed = false
    const client = {
      dispose: vi.fn(async () => {
        disposed = true
      }),
      async prepare(request) {
        prepares += 1
        const callNo = prepares
        const entry = { buildNo, callNo, request, capCalls, streamCalls, get disposed() { return disposed } }
        prepareCalls.push(entry)
        const gate = gates.get(`${buildNo}:${callNo}`)
        if (gate) {
          gate.markStarted()
          await gate.promise
        }
        const prepared = {
          marker: `prepared-${buildNo}-${callNo}`,
          measurement: { buildNo, callNo },
          validation: { buildNo, callNo },
          async *stream() {
            streamCalls.push(`${buildNo}:${callNo}`)
            yield { type: "text/chunk", text: `events-${buildNo}-${callNo}` }
            yield { type: "end" }
          },
          withOutputCap(cap) {
            capCalls.push({ callNo, cap, hasArg: arguments.length > 0 })
            return {
              ...prepared,
              cap,
              marker: `prepared-${buildNo}-${callNo}-cap`,
            }
          },
        }
        return prepared
      },
      async *stream() {
        streamCalls.push(`${buildNo}:direct`)
        yield { type: "end" }
      },
    }
    built.push({ client, buildNo, capCalls, streamCalls })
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
  return {
    runtime,
    built,
    gates,
    prepareCalls,
    deferGate,
    setWait(next) {
      wait = next
    },
  }
}

async function collectEvents(stream) {
  const events = []
  for await (const event of stream) events.push(event)
  return events
}

it("never streams a generation retired during reacquisition and disposes it after release", async () => {
  const builder = scriptedBuilder()
  const state = await builder.runtime.resolveModel({})
  const binding = state.binding.client
  const old = await binding.prepare({ messages: [] })
  builder.setWait({ firstResponseSeconds: 60, progressSeconds: 60 })
  const current = await binding.prepare({ messages: [] })
  expect(current.marker).toBe("prepared-2-1")

  const gate = builder.deferGate("2:2")
  const pending = collectEvents(old.stream())
  await gate.started
  expect(builder.built[1].client.dispose).not.toHaveBeenCalled()

  builder.setWait({ firstResponseSeconds: 30, progressSeconds: 30 })
  const newest = await binding.prepare({ messages: [] })
  expect(newest.marker).toBe("prepared-3-1")
  // The reacquisition reservation keeps build 2 alive while its prepare is
  // parked, even though build 2 is already retired by the new generation.
  expect(builder.built[1].client.dispose).not.toHaveBeenCalled()
  expect(builder.built[0].client.dispose).toHaveBeenCalledTimes(1)
  gate.resolve()

  const events = await pending
  expect(events).toEqual([
    { type: "text/chunk", text: "events-3-2" },
    { type: "end" },
  ])
  expect(builder.built[1].streamCalls).toEqual([])
  expect(builder.built[1].client.dispose).toHaveBeenCalledTimes(1)
  expect(builder.built[2].client.dispose).not.toHaveBeenCalled()
  await binding.dispose()
  expect(builder.built[2].client.dispose).toHaveBeenCalledTimes(1)
})

it("rejects a prepared stream when binding disposal happens during reacquisition and waits for its reservation", async () => {
  const builder = scriptedBuilder()
  const state = await builder.runtime.resolveModel({})
  const binding = state.binding.client
  const old = await binding.prepare({ messages: [] })
  builder.setWait({ firstResponseSeconds: 60, progressSeconds: 60 })
  await binding.prepare({ messages: [] })
  const gate = builder.deferGate("2:2")
  const pending = collectEvents(old.stream()).then(
    (events) => ({ events }),
    (error) => ({ error }),
  )
  await gate.started
  let closed = false
  const closing = binding.dispose().then(() => {
    closed = true
  })
  await Promise.resolve()
  expect(closed).toBe(false)
  expect(builder.built[1].client.dispose).not.toHaveBeenCalled()
  gate.resolve()
  const result = await pending
  expect(result.error).toMatchObject({ code: "MODEL_CLIENT_DISPOSED" })
  expect(result.events).toBeUndefined()
  await closing
  expect(closed).toBe(true)
  expect(builder.built[1].streamCalls).toEqual([])
  expect(builder.built[1].client.dispose).toHaveBeenCalledTimes(1)
  await binding.dispose()
  expect(builder.built[1].client.dispose).toHaveBeenCalledTimes(1)
})

it("reapplies withOutputCap(undefined) explicitly when reacquiring a prepared handle", async () => {
  const builder = scriptedBuilder()
  const state = await builder.runtime.resolveModel({})
  const binding = state.binding.client
  const original = await binding.prepare({ messages: [], maxOutputTokens: 64 })
  const cleared = original.withOutputCap(undefined)
  expect(builder.built[0].capCalls).toEqual([
    { callNo: 1, cap: undefined, hasArg: true },
  ])
  builder.setWait({ firstResponseSeconds: 60, progressSeconds: 60 })
  await binding.prepare({ messages: [] })
  expect(builder.built[0].client.dispose).toHaveBeenCalledTimes(1)
  const events = await collectEvents(cleared.stream())
  expect(events.at(-1)).toEqual({ type: "end" })
  expect(builder.built[1].capCalls).toEqual([
    { callNo: 2, cap: undefined, hasArg: true },
  ])
  expect(builder.built[1].streamCalls).toEqual(["2:2"])
  await binding.dispose()
  expect(builder.built[1].client.dispose).toHaveBeenCalledTimes(1)
})

it("keeps non-disposable clients compatible without exposing disposal or retaining old generations", async () => {
  const built = []
  let wait = { firstResponseSeconds: 300, progressSeconds: 300 }
  function buildClient() {
    const buildNo = built.length + 1
    const client = {
      async prepare() {
        return {
          measurement: { buildNo },
          async *stream() {
            yield { type: "text/chunk", text: `ok-${buildNo}` }
            yield { type: "end" }
          },
          withOutputCap() {
            return this
          },
        }
      },
      async *stream() {
        yield { type: "end" }
      },
    }
    built.push(client)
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
  const binding = state.binding.client
  expect(Object.prototype.hasOwnProperty.call(binding, "dispose")).toBe(false)
  const first = await binding.prepare({ messages: [] })
  expect(first.measurement).toEqual({ buildNo: 1 })
  wait = { firstResponseSeconds: 60, progressSeconds: 60 }
  const second = await binding.prepare({ messages: [] })
  expect(second.measurement).toEqual({ buildNo: 2 })
  expect(await collectEvents(first.stream())).toEqual([
    { type: "text/chunk", text: "ok-1" },
    { type: "end" },
  ])
  expect(built).toHaveLength(2)
})

it("reserves the generation during a slow top-level prepare so dispose waits and rejects without leaking", async () => {
  const builder = scriptedBuilder()
  const state = await builder.runtime.resolveModel({})
  const binding = state.binding.client
  const gate = builder.deferGate("1:1")
  const pending = binding.prepare({ messages: [] }).then(
    (prepared) => ({ prepared }),
    (error) => ({ error }),
  )
  await gate.started
  let closed = false
  const disposing = binding.dispose().then(() => {
    closed = true
  })
  await Promise.resolve()
  expect(closed).toBe(false)
  expect(builder.built[0].client.dispose).not.toHaveBeenCalled()
  gate.resolve()
  const result = await pending
  expect(result.error).toMatchObject({ code: "MODEL_CLIENT_DISPOSED" })
  expect(result.prepared).toBeUndefined()
  await disposing
  expect(closed).toBe(true)
  expect(builder.built[0].client.dispose).toHaveBeenCalledTimes(1)
  expect(builder.built[0].streamCalls).toEqual([])
})

it("retries a top-level prepare on the new generation when rebuild happens during slow prepare", async () => {
  const builder = scriptedBuilder()
  const state = await builder.runtime.resolveModel({})
  const binding = state.binding.client
  const gate = builder.deferGate("1:1")
  const oldPending = binding.prepare({ messages: [] })
  await gate.started
  builder.setWait({ firstResponseSeconds: 60, progressSeconds: 60 })
  const newer = await binding.prepare({ messages: [] })
  expect(newer.marker).toBe("prepared-2-1")
  expect(builder.built).toHaveLength(2)
  expect(builder.built[0].client.dispose).not.toHaveBeenCalled()
  gate.resolve()
  const old = await oldPending
  expect(old.marker).toBe("prepared-2-2")
  expect(builder.built[0].client.dispose).toHaveBeenCalledTimes(1)
  expect(builder.built[0].streamCalls).toEqual([])
  expect(await collectEvents(old.stream())).toEqual([
    { type: "text/chunk", text: "events-2-2" },
    { type: "end" },
  ])
  expect(await collectEvents(newer.stream())).toEqual([
    { type: "text/chunk", text: "events-2-1" },
    { type: "end" },
  ])
  await binding.dispose()
  expect(builder.built[1].client.dispose).toHaveBeenCalledTimes(1)
})
