import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { deflateSync } from "node:zlib"
import * as api from "@ih-neo/model-bedrock"

export const pngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgljAAAABtAEyjrQGtAAAAAElFTkSuQmCC"

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let index = 0; index < 256; index++) {
    let value = index
    for (let bit = 0; bit < 8; bit++)
      value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1
    table[index] = value >>> 0
  }
  return table
})()
const crc32 = (bytes) => {
  let crc = 0xffffffff
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}
const pngChunk = (type, data) => {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const tag = Buffer.from(type, "ascii")
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(Buffer.concat([tag, data])))
  return Buffer.concat([length, tag, data, crc])
}
/** Unique valid 1x1 RGB PNGs keep decoder tests independent of module caches. */
export function makePngBase64(red, green, blue) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const header = Buffer.alloc(13)
  header.writeUInt32BE(1, 0)
  header.writeUInt32BE(1, 4)
  header[8] = 8
  header[9] = 2
  const scanline = Buffer.from([0, red & 255, green & 255, blue & 255])
  return Buffer.concat([
    signature,
    pngChunk("IHDR", header),
    pngChunk("IDAT", deflateSync(scanline)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]).toString("base64")
}

export const readTool = {
  name: "read",
  description: "Read file",
  inputSchema: { type: "object", properties: { path: { type: "string" } } },
}
export const writeTool = {
  name: "write",
  description: "Write file",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" }, value: { type: "number" } },
  },
}
export const baseConfig = (overrides = {}) => ({
  model: "anthropic.claude-sonnet-4-6",
  providerId: "route",
  ...overrides,
})
export const baseRequest = (overrides = {}) => ({
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  systemPrompt: "You are concise.",
  ...overrides,
})
export const defaultEvents = () => [
  { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "ok" } } },
  { contentBlockStop: { contentBlockIndex: 0 } },
  { messageStop: { stopReason: "end_turn" } },
  { metadata: { usage: { inputTokens: 5, outputTokens: 1, totalTokens: 6 } } },
]

export function reviveEvents(events) {
  return events.map((event) => {
    const redacted = event?.contentBlockDelta?.delta?.reasoningContent?.redactedContent
    if (typeof redacted !== "string") return event
    return {
      ...event,
      contentBlockDelta: {
        ...event.contentBlockDelta,
        delta: {
          ...event.contentBlockDelta.delta,
          reasoningContent: {
            ...event.contentBlockDelta.delta.reasoningContent,
            redactedContent: Uint8Array.from(Buffer.from(redacted, "base64")),
          },
        },
      },
    }
  })
}

/**
 * Fake injected runtime: no network, no AWS credential chain. Each send
 * records the real ConverseStreamCommand input and options observed.
 */
export function recordingRuntime(options = {}) {
  const calls = options.calls ?? []
  const runtime = {
    async send(command, sendOptions) {
      const call = {
        command: command?.constructor?.name,
        input: command?.input,
        commandInstance: command,
        sendOptions,
        abortSignal: sendOptions?.abortSignal,
        optionKeys: sendOptions && typeof sendOptions === "object" ? Reflect.ownKeys(sendOptions) : [],
      }
      calls.push(call)
      if (options.onSend) return await options.onSend(command, sendOptions, call, calls.length)
      if (options.error !== undefined) throw typeof options.error === "function" ? options.error(call) : options.error
      const source = options.events ?? options.stream ?? defaultEvents()
      const stream =
        typeof source === "function"
          ? source(call, calls.length)
          : (async function* () {
              for (const event of source) yield event
            })()
      return { stream, $metadata: { httpStatusCode: 200 } }
    },
    destroy() {
      calls.push({ destroyed: true })
      options.onDestroy?.()
    },
  }
  return { runtime, calls }
}

export function makeClient(config = {}, runtimeOptions = {}) {
  const { runtime, calls } = recordingRuntime(runtimeOptions)
  const client = api.createBedrockClient({ ...baseConfig(), ...config }, runtime)
  return { client, calls, runtime }
}

export async function captureFull(config, request, runtimeOptions = {}) {
  const { runtime, calls } = recordingRuntime(runtimeOptions)
  const client = api.createBedrockClient({ ...baseConfig(), ...config }, runtime)
  const prepared = await client.prepare(request)
  const events = await Array.fromAsync(prepared.stream())
  return { prepared, client, calls, events, runtime }
}

export function loadVectors() {
  return JSON.parse(readFileSync(new URL("./legacy-vectors.json", import.meta.url), "utf8"))
}

export function normalizeCaptured(value, seen = new WeakSet()) {
  if (value instanceof Error) {
    const output = { __error: true, name: value.name, message: value.message }
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== "string" || key === "stack" || key === "name" || key === "message") continue
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (!descriptor || !("value" in descriptor)) continue
      const child = normalizeCaptured(descriptor.value, seen)
      if (child !== undefined) output[key] = child
    }
    return output
  }
  if (Array.isArray(value)) return value.map((item) => normalizeCaptured(item, seen))
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Uint8Array) return Buffer.from(value).toString("base64")
  if (value && typeof value === "object") {
    if (seen.has(value)) return "[circular]"
    seen.add(value)
    const output = {}
    for (const key of Object.keys(value)) {
      const child = normalizeCaptured(value[key], seen)
      if (child !== undefined) output[key] = child
    }
    seen.delete(value)
    return output
  }
  if (value === undefined || typeof value === "function" || typeof value === "symbol") return undefined
  if (typeof value === "number" && !Number.isFinite(value)) return String(value)
  return value
}

export function jsonSnapshot(value) {
  return JSON.parse(JSON.stringify(normalizeCaptured(value)))
}

export function assertNoSecret(value, canary, seen = new Set(), trail = "value") {
  if (typeof value === "string") {
    assert.equal(value.includes(canary), false, `${trail} leaked the secret canary`)
    return
  }
  if (value === null || value === undefined) return
  const kind = typeof value
  if (kind !== "object" && kind !== "function") return
  assert.equal(String(value).includes(canary), false, `${trail} string form leaked the secret canary`)
  if (kind === "function") return
  if (seen.has(value)) return
  seen.add(value)
  if (value instanceof Map) {
    for (const [key, child] of value) {
      assertNoSecret(key, canary, seen, `${trail}<map-key>`)
      assertNoSecret(child, canary, seen, `${trail}<map-value>`)
    }
  }
  if (value instanceof Set) {
    for (const child of value) assertNoSecret(child, canary, seen, `${trail}<set-item>`)
  }
  if (value instanceof Error) {
    assertNoSecret(value.stack ?? "", canary, seen, `${trail}.stack`)
    if (value.cause !== undefined) assertNoSecret(value.cause, canary, seen, `${trail}.cause`)
  }
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key === "string")
      assert.equal(key.includes(canary), false, `${trail} key leaked the secret canary`)
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor) continue
    if ("value" in descriptor) {
      assertNoSecret(descriptor.value, canary, seen, `${trail}.${String(key)}`)
    } else {
      if (descriptor.get) assertNoSecret(descriptor.get, canary, seen, `${trail}.get ${String(key)}`)
      if (descriptor.set) assertNoSecret(descriptor.set, canary, seen, `${trail}.set ${String(key)}`)
    }
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype && prototype !== Object.prototype && prototype !== Error.prototype && !Array.isArray(value))
    assertNoSecret(prototype, canary, seen, `${trail}.__proto__`)
}
