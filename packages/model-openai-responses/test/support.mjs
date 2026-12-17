import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import * as api from "@ih-neo/model-openai-responses"

export const pngBase64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgljAAAABtAEyjrQGtAAAAAElFTkSuQmCC"

export const readTool = {
  name: "read",
  description: "Read file",
  inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
}
export const writeTool = {
  name: "write",
  description: "Write file",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string" }, value: { type: "number" } },
    required: ["path", "value"],
  },
}

export const baseConfig = (overrides = {}) => ({
  apiKey: "sk-openai-responses-synthetic-test-key",
  model: "gpt-5.2",
  providerId: "route",
  ...overrides,
})
export const baseRequest = (overrides = {}) => ({
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  systemPrompt: "You are concise.",
  ...overrides,
})

export function sse(frames) {
  return frames
    .map((frame) =>
      typeof frame === "string" ? frame : `data: ${JSON.stringify(frame)}\n\n`,
    )
    .join("")
}

export function responseFromSpec(spec) {
  return new Response(spec.text, {
    status: spec.status ?? 200,
    headers: spec.headers ?? {},
  })
}

export function recordingFetch(frames, calls = [], extra = {}) {
  const response =
    typeof frames === "function"
      ? undefined
      : frames && typeof frames === "object" && "text" in frames && !Array.isArray(frames)
        ? frames
        : {
            text: sse(frames),
            status: extra.status ?? 200,
            headers: { "content-type": "text/event-stream", ...(extra.headers ?? {}) },
          }
  return async (url, init) => {
    calls.push({
      url: String(url),
      method: init.method,
      headers: init.headers ? { ...init.headers } : undefined,
      redirect: init.redirect,
      serialized: init.body,
      body: typeof init.body === "string" ? JSON.parse(init.body) : init.body,
      signal: init.signal,
      init,
    })
    if (typeof frames === "function") return frames(url, init)
    return responseFromSpec(response)
  }
}

export function textFrames(text = "ok", overrides = {}) {
  const first = text.slice(0, Math.max(1, Math.ceil(text.length / 2)))
  const rest = text.slice(first.length)
  return [
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { id: "msg_1", type: "message", role: "assistant", status: "in_progress", content: [] },
    },
    {
      type: "response.output_text.delta",
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      delta: first,
    },
    ...(rest
      ? [
          {
            type: "response.output_text.delta",
            item_id: "msg_1",
            output_index: 0,
            content_index: 0,
            delta: rest,
          },
        ]
      : []),
    {
      type: "response.output_text.done",
      item_id: "msg_1",
      output_index: 0,
      content_index: 0,
      text,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: {
        id: "msg_1",
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
      },
    },
    {
      type: "response.completed",
      response: {
        status: "completed",
        output: [
          {
            id: "msg_1",
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text, annotations: [] }],
          },
        ],
        usage: overrides.usage ?? { input_tokens: 11, output_tokens: 3 },
      },
    },
  ]
}

export function makeClient(config = {}, frames = textFrames(), calls = []) {
  const fetch = recordingFetch(frames, calls)
  const client = api.createOpenAIClient({ ...baseConfig(), fetch, ...config })
  return { client, calls, fetch }
}

export async function streamClient(client, request) {
  const events = []
  for await (const event of client.stream(request)) events.push(event)
  return events
}

export async function captureRequest(config, request, frames) {
  const calls = []
  const { client } = makeClient(config, frames, calls)
  const prepared = await client.prepare(request)
  return { prepared, client, calls }
}

export function loadVectors() {
  return JSON.parse(readFileSync(new URL("./legacy-vectors.json", import.meta.url), "utf8"))
}

export function loadAffinityVectors() {
  return JSON.parse(readFileSync(new URL("./affinity-vectors.json", import.meta.url), "utf8"))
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
