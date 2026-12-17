import * as Wire from "@ih-neo/model-wire"
import type * as Runtime from "@ih-neo/model-runtime"
import { ihTextModel, type IhStreamClient } from "@ih-neo/ih-text-model"
import {
  createGeminiClient,
  geminiModelsURL,
  parseSSE,
  translateReasoning,
  type GeminiConfig,
} from "@ih-neo/model-gemini"

const hostFetch = async (
  _input: Parameters<typeof globalThis.fetch>[0],
  _init?: RequestInit,
  _beforeTransport?: () => Promise<(() => void) | void>,
): Promise<Response> =>
  new Response(
    'data: {"candidates":[{"index":0,"finishReason":"STOP"}]}\n\n',
  )

const config: GeminiConfig = {
  apiKey: "sk-gemini-synthetic",
  baseUrl: "https://generativelanguage.googleapis.com",
  model: "gemini-3.8-flash",
  providerId: "route",
  inputModalities: ["text", "image"],
  promptCache: { mode: "off" },
  headers: { "x-gateway-feature": "one" },
  options: {
    generationConfig: { temperature: 0.2, topK: 32 },
    cachedContent: "projects/demo/locations/global/cachedContents/c1",
  },
  fetch: hostFetch,
}

const raw = createGeminiClient(config)
const rawWire: Wire.ModelClient = raw
const rawRuntime: Runtime.ModelClient = raw
const rawIh: IhStreamClient = raw
const textModel = ihTextModel(raw)

const guarded: Wire.ModelClient = Wire.createWaitingGuard(raw, {
  firstResponseMs: 1000,
  progressMs: 1000,
})
const guardedRuntime: Runtime.ModelClient = guarded
const retrying: Wire.ModelClient = Wire.createRetryingClient(
  guarded,
  Wire.resolveRetryPolicy({ mode: "normal", maxRetries: 1 }),
)
const retryingRuntime: Runtime.ModelClient = retrying

const build: Runtime.BuildModelClient = (_profile, model) =>
  createGeminiClient({ ...config, model })
declare const profile: Runtime.ProviderProfile
const builtRuntime: Runtime.ModelClient = build(profile, "gemini-3.8-flash")

const signal = new AbortController().signal
const strictRequest: Wire.LLMRequest = {
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  systemPrompt: "You are concise.",
  reasoningEffort: "high",
  maxOutputTokens: 2048,
  signal,
}
const prepared: Promise<Wire.PreparedModelRequest> = raw.prepare!(strictRequest)
const preparedRuntime: Promise<Runtime.PreparedModelRequest> = raw.prepare!(strictRequest)
const events: AsyncIterable<Wire.LLMStreamEvent> = raw.stream(strictRequest)
const runtimeEvents: AsyncIterable<Runtime.ModelStreamEvent> = raw.stream(strictRequest)
const eventList: Wire.LLMStreamEvent[] = []
const runtimeEventList: Runtime.ModelStreamEvent[] = eventList

declare const unknownScope: unknown
const runtimeRequest: Runtime.ModelRequest = {
  model: "gemini-3.8-flash",
  messages: [],
  requestScope: unknownScope,
}
const loosePrepared: Promise<Wire.PreparedModelRequest> = raw.prepare!(runtimeRequest)
const runtimePrepared: Promise<Runtime.PreparedModelRequest> = raw.prepare!(runtimeRequest)
const runtimeStream: AsyncIterable<Runtime.ModelStreamEvent> = raw.stream(runtimeRequest)
const guardedRuntimePrepared: Promise<Runtime.PreparedModelRequest> = guarded.prepare!(runtimeRequest)
const retryingRuntimePrepared: Promise<Runtime.PreparedModelRequest> = retrying.prepare!(runtimeRequest)

const runtimeShape: Wire.RuntimeModelRequest = {
  model: "gemini-3.8-flash",
  messages: [],
  requestScope: { opaque: true },
}
const shapePrepared: Promise<Wire.PreparedModelRequest> = raw.prepare!(runtimeShape)
const shapeStream: AsyncIterable<Wire.LLMStreamEvent> = raw.stream(runtimeShape)

const continuation: Wire.ProviderContinuation = {
  kind: "gemini",
  model: "gemini-3.8-flash",
  providerId: "route",
  callSignatures: ["sig-read", null],
  thoughtParts: [{ text: "Need both.", thoughtSignature: "sig-thought" }],
  textSignature: "sig-after",
  emptyTextSignatures: ["sig-empty"],
  partOrder: [
    { kind: "reasoning", index: 0 },
    { kind: "tool", index: 0 },
    { kind: "text", text: "After tools.", thoughtSignature: "sig-after" },
  ],
  callBindings: [{ id: "call_read", name: "read", argsJson: '{"path":"a.txt"}' }],
}
const continuationMessage: Wire.LLMMessage = {
  role: "assistant",
  content: "After tools.",
  toolCalls: [{ id: "call_read", name: "read", args: { path: "a.txt" } }],
  providerContinuation: continuation,
}
const translated: ReturnType<typeof translateReasoning> = translateReasoning(
  "gemini-3.8-flash",
  "high",
)
const parsed: Record<string, unknown>[] = parseSSE("data: [DONE]\n\n")
const url: string = geminiModelsURL("https://gateway.example.test/v1beta")

// @ts-expect-error Strong LLMRequest still requires messages.
const missingMessages: Wire.LLMRequest = { tools: [], systemPrompt: "" }
// @ts-expect-error Strong LLMRequest still requires tools.
const missingTools: Wire.LLMRequest = { messages: [], systemPrompt: "" }
// @ts-expect-error Strong LLMRequest still requires systemPrompt.
const missingPrompt: Wire.LLMRequest = { messages: [], tools: [] }
// @ts-expect-error Strong message content is not arbitrary data.
const badContent: Wire.LLMRequest["messages"] = [{ role: "user", content: 42 }]
// @ts-expect-error Input modalities are closed to text and image.
const badModality: GeminiConfig["inputModalities"] = ["audio"]
// @ts-expect-error The injected transport must be a callable fetch-shaped function.
const badFetch: GeminiConfig = { ...config, fetch: "fetch" }
// @ts-expect-error Prompt cache retention is a closed TTL union.
const badRetention: GeminiConfig["promptCache"] = { mode: "automatic", retention: "24h" }

void [
  rawWire,
  rawRuntime,
  rawIh,
  textModel,
  guardedRuntime,
  retryingRuntime,
  builtRuntime,
  prepared,
  preparedRuntime,
  events,
  runtimeEvents,
  runtimeEventList,
  loosePrepared,
  runtimePrepared,
  runtimeStream,
  guardedRuntimePrepared,
  retryingRuntimePrepared,
  shapePrepared,
  shapeStream,
  continuation,
  continuationMessage,
  translated,
  parsed,
  url,
  missingMessages,
  missingTools,
  missingPrompt,
  badContent,
  badModality,
  badFetch,
  badRetention,
]
