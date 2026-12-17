import { describe, expect, it, vi } from "vitest"
import * as api from "@ih-neo/model-bedrock"
import {
  createRetryingClient,
  createWaitingGuard,
  resolveRetryPolicy,
} from "@ih-neo/model-wire"
import {
  assertNoSecret,
  baseConfig,
  baseRequest,
  recordingRuntime,
} from "./support.mjs"

const tick = () => new Promise((resolve) => setTimeout(resolve, 0))

describe("client dispose lifecycle", () => {
  it("exposes immutable idempotent dispose without destroying an injected runtime", async () => {
    const { runtime, calls } = recordingRuntime()
    const destroy = vi.spyOn(runtime, "destroy")
    const raw = api.createBedrockClient(baseConfig(), runtime)
    const guarded = createWaitingGuard(raw, { firstResponseMs: 1000, progressMs: 1000 })
    const retrying = createRetryingClient(
      guarded,
      resolveRetryPolicy({ mode: "normal", maxRetries: 1 }),
    )
    for (const [name, client] of [
      ["raw", raw],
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
      await detached()
    }
    await raw.dispose()
    expect(destroy).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })
})

describe("awaited Bedrock stream iterator cleanup", () => {
  function streamOutput(iterator) {
    return {
      stream: {
        [Symbol.asyncIterator]() {
          return iterator
        },
      },
      $metadata: { httpStatusCode: 200 },
    }
  }

  it("awaits idempotent iterator.return cleanup before early-exit generator completion", async () => {
    let returnCalls = 0
    let returnCompleted = false
    let releaseReturn
    const returnGate = new Promise((resolve) => {
      releaseReturn = resolve
    })
    let step = 0
    const iterator = {
      async next() {
        step++
        if (step === 1)
          return {
            done: false,
            value: { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "one" } } },
          }
        if (step === 2)
          return {
            done: false,
            value: { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "two" } } },
          }
        return { done: true, value: undefined }
      },
      return() {
        returnCalls++
        return returnGate.then(() => {
          returnCompleted = true
          return { done: true, value: undefined }
        })
      },
    }
    const { runtime } = recordingRuntime({ onSend: async () => streamOutput(iterator) })
    const client = api.createBedrockClient(baseConfig(), runtime)
    const seen = []
    let finished = false
    const consuming = (async () => {
      for await (const event of client.stream(baseRequest())) {
        seen.push(event)
        if (event.type === "text/chunk") break
      }
      finished = true
    })()
    await tick()
    expect(seen).toEqual([{ type: "text/chunk", text: "one" }])
    expect(returnCalls).toBe(1)
    expect(returnCompleted).toBe(false)
    expect(finished).toBe(false)
    releaseReturn()
    await consuming
    expect(finished).toBe(true)
    expect(returnCompleted).toBe(true)
    expect(returnCalls).toBe(1)
  })

  it("awaits iterator cleanup before yielding a normalized read failure event", async () => {
    const canary = "sk-bedrock-canary-read-gate-7d3a"
    let returnCalls = 0
    let returnCompleted = false
    let releaseReturn
    const returnGate = new Promise((resolve) => {
      releaseReturn = resolve
    })
    const iterator = {
      async next() {
        throw Object.assign(new Error(`read failed ${canary}`), {
          code: "ECONNRESET",
          cause: new Error(`raw cause ${canary}`),
        })
      },
      return() {
        returnCalls++
        return returnGate.then(() => {
          returnCompleted = true
          return { done: true, value: undefined }
        })
      },
    }
    const { runtime } = recordingRuntime({ onSend: async () => streamOutput(iterator) })
    const client = api.createBedrockClient(baseConfig(), runtime)
    let settled = false
    const pending = Array.fromAsync(client.stream(baseRequest())).then((events) => {
      settled = true
      return events
    })
    await tick()
    expect(returnCalls).toBe(1)
    expect(returnCompleted).toBe(false)
    expect(settled).toBe(false)
    releaseReturn()
    const events = await pending
    expect(returnCompleted).toBe(true)
    expect(returnCalls).toBe(1)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: "error",
      error: { code: "TRANSPORT", message: "bedrock request failed (TRANSPORT)" },
    })
    expect(events[0].error.cause).toBeUndefined()
    assertNoSecret(events[0], canary)
  })

  it("awaits iterator cleanup before propagating caller abort", async () => {
    const canary = "sk-bedrock-canary-abort-gate-2f4e"
    let returnCalls = 0
    let returnCompleted = false
    let releaseReturn
    const returnGate = new Promise((resolve) => {
      releaseReturn = resolve
    })
    const iterator = {
      next() {
        return new Promise(() => {})
      },
      return() {
        returnCalls++
        return returnGate.then(() => {
          returnCompleted = true
          return { done: true, value: undefined }
        })
      },
    }
    const { runtime } = recordingRuntime({ onSend: async () => streamOutput(iterator) })
    const client = api.createBedrockClient(baseConfig(), runtime)
    const controller = new AbortController()
    let settled = false
    const pending = Array.fromAsync(
      client.stream(baseRequest({ signal: controller.signal })),
    ).then(
      () => {
        settled = true
        return null
      },
      (error) => {
        settled = true
        return error
      },
    )
    await tick()
    controller.abort(new Error(`caller reason ${canary}`))
    await tick()
    expect(returnCalls).toBe(1)
    expect(returnCompleted).toBe(false)
    expect(settled).toBe(false)
    releaseReturn()
    const failure = await pending
    expect(returnCompleted).toBe(true)
    expect(returnCalls).toBe(1)
    expect(failure).toMatchObject({
      name: "AbortError",
      code: "ABORTED",
      message: "bedrock request aborted by the caller",
    })
    expect(failure.cause).toBeUndefined()
    assertNoSecret(failure, canary)
  })

  it("awaits iterator cleanup before the terminal end event on normal completion", async () => {
    let returnCalls = 0
    let returnCompleted = false
    let releaseReturn
    const returnGate = new Promise((resolve) => {
      releaseReturn = resolve
    })
    const members = [
      { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "ok" } } },
      { contentBlockStop: { contentBlockIndex: 0 } },
      { messageStop: { stopReason: "end_turn" } },
    ]
    let index = 0
    const iterator = {
      async next() {
        return index < members.length
          ? { done: false, value: members[index++] }
          : { done: true, value: undefined }
      },
      return() {
        returnCalls++
        return returnGate.then(() => {
          returnCompleted = true
          return { done: true, value: undefined }
        })
      },
    }
    const { runtime } = recordingRuntime({ onSend: async () => streamOutput(iterator) })
    const client = api.createBedrockClient(baseConfig(), runtime)
    const events = []
    let finished = false
    const consuming = (async () => {
      for await (const event of client.stream(baseRequest())) events.push(event)
      finished = true
    })()
    await tick()
    expect(events).toEqual([{ type: "text/chunk", text: "ok" }])
    expect(finished).toBe(false)
    expect(returnCalls).toBe(1)
    expect(returnCompleted).toBe(false)
    releaseReturn()
    await consuming
    expect(finished).toBe(true)
    expect(returnCompleted).toBe(true)
    expect(returnCalls).toBe(1)
    expect(events.at(-1)).toEqual({ type: "end" })
  })
})
