import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { deflateSync } from "node:zlib"
import * as api from "@ih-neo/model-anthropic"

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
/** Unique valid 1x1 RGB PNGs make decoder tests independent of the module cache. */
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
  apiKey: "sk-ant-synthetic-test-key",
  baseUrl: "https://gateway.example.test",
  model: "claude-sonnet-4-6",
  providerId: "route",
  ...overrides,
})
export const baseRequest = (overrides = {}) => ({
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  systemPrompt: "You are concise.",
  ...overrides,
})
export const toolDefinition = (overrides = {}) => ({
  name: "read",
  description: "Read file",
  inputSchema: { type: "object", properties: { path: { type: "string" } } },
  ...overrides,
})

export function sse(frames) {
  return frames
    .map((frame) =>
      typeof frame === "string"
        ? frame
        : `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`,
    )
    .join("")
}

export function recordingFetch(frames, calls = [], extra = {}) {
  return async (url, init) => {
    calls.push({
      url: String(url),
      method: init.method,
      headers: init.headers ? { ...init.headers } : undefined,
      serialized: init.body,
      body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
      signal: init.signal,
      init,
    })
    if (typeof frames === "function") return frames(url, init)
    return new Response(sse(frames), {
      status: extra.status ?? 200,
      headers: { "content-type": "text/event-stream", ...(extra.headers ?? {}) },
    })
  }
}

export function makeClient(config = {}, frames = [{ type: "message_stop" }], calls = []) {
  const fetch = recordingFetch(frames, calls)
  const client = api.createAnthropicClient({ ...baseConfig(), fetch, ...config })
  return { client, calls, fetch }
}

export async function captureRequest(config, request, frames = [{ type: "message_stop" }]) {
  const calls = []
  const { client } = makeClient(config, frames, calls)
  const prepared = await client.prepare(request)
  return { prepared, client, calls }
}

export async function captureFull(config, request, frames) {
  const calls = []
  const { client } = makeClient(config, frames, calls)
  const prepared = await client.prepare(request)
  const events = await Array.fromAsync(prepared.stream())
  return { prepared, client, calls, events }
}

export async function directCapture(
  config,
  request,
  frames = [{ type: "message_stop" }],
) {
  const calls = []
  const client = api.createAnthropicClient({
    apiKey: "sk-ant-synthetic-direct",
    model: "claude-sonnet-4-6",
    fetch: recordingFetch(frames, calls),
    ...config,
  })
  const prepared = await client.prepare(request)
  const events = await Array.fromAsync(prepared.stream())
  return {
    prepared,
    events,
    calls,
    client,
    body: calls[0]?.body,
    serialized: calls[0]?.serialized,
  }
}

export function loadVectors() {
  return JSON.parse(readFileSync(new URL("./legacy-vectors.json", import.meta.url), "utf8"))
}

const frame = (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
export const fixtureFrames = {
  adaptivePromptCache: [
    { type: "message_start", message: { usage: { input_tokens: 120, output_tokens: 1, cache_read_input_tokens: 30, cache_creation_input_tokens: 20, cache_creation: { ephemeral_5m_input_tokens: 12, ephemeral_1h_input_tokens: 8 } } } },
    { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Let me " } },
    { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "check." } },
    { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "sig_new_1" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_1", name: "read", input: {} } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":' } },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '"b.txt"}' } },
    { type: "content_block_stop", index: 1 },
    { type: "content_block_start", index: 2, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "Hel" } },
    { type: "content_block_delta", index: 2, delta: { type: "text_delta", text: "lo world" } },
    { type: "content_block_stop", index: 2 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 45 } },
    { type: "message_stop" },
  ],
  nativeReplay: [
    { type: "message_start", message: { usage: { input_tokens: 200, output_tokens: 1, cache_read_input_tokens: 50, cache_creation_input_tokens: null } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Done." } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 7 } },
    { type: "message_stop" },
  ],
  manualReorderedTools: [
    { type: "message_start", message: { usage: { input_tokens: 50, output_tokens: 1, cache_read_input_tokens: null, cache_creation_input_tokens: null, cache_creation: { ephemeral_5m_input_tokens: null } } } },
    { type: "content_block_start", index: 0, content_block: { type: "redacted_thinking", data: "opaque-redacted" } },
    { type: "content_block_stop", index: 0 },
    { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_b", name: "read", input: {} } },
    { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "toolu_a", name: "write", input: {} } },
    { type: "content_block_start", index: 3, content_block: { type: "text", text: "after tools" } },
    { type: "content_block_stop", index: 3 },
    { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"path":"c.txt","value":2}' } },
    { type: "content_block_stop", index: 2 },
    { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"path":"d.txt"}' } },
    { type: "content_block_stop", index: 1 },
    { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 33 } },
    { type: "message_stop" },
  ],
  manualReplay: [
    { type: "message_start", message: { usage: { input_tokens: 80, output_tokens: 1 } } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "ok" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 2 } },
    { type: "message_stop" },
  ],
}

export function responseFramesText(frames) {
  return frames.map(frame).join("")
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
