import * as Wire from "@ih-neo/model-wire"
import type * as Runtime from "@ih-neo/model-runtime"
import { ihTextModel, type IhStreamClient } from "@ih-neo/ih-text-model"
import {
  createOpenAICompatibleClient,
  type OpenAICompatibleConfig,
} from "@ih-neo/model-openai-compatible"

const hostFetch = async (
  _input: Parameters<typeof globalThis.fetch>[0],
  _init?: RequestInit,
  _beforeTransport?: () => Promise<(() => void) | void>,
): Promise<Response> => new Response("data: [DONE]\n\n")

const config: OpenAICompatibleConfig = {
  apiKey: "sk-synthetic",
  baseUrl: "https://gateway.example.test/v1",
  model: "model-a",
  providerId: "route",
  inputModalities: ["text", "image"],
  maxTokensField: "max_completion_tokens",
  usageInStream: false,
  promptCache: { mode: "automatic" },
  headers: { "x-fixture": "one" },
  fetch: hostFetch,
}

const raw = createOpenAICompatibleClient(config)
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
  createOpenAICompatibleClient({ ...config, model })
declare const profile: Runtime.ProviderProfile
const builtRuntime: Runtime.ModelClient = build(profile, "model-a")

const signal = new AbortController().signal
const strictRequest: Wire.LLMRequest = {
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  systemPrompt: "You are concise.",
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
  model: "model-a",
  messages: [],
  requestScope: unknownScope,
}
const loosePrepared: Promise<Wire.PreparedModelRequest> = raw.prepare!(runtimeRequest)
const runtimePrepared: Promise<Runtime.PreparedModelRequest> = raw.prepare!(runtimeRequest)
const runtimeStream: AsyncIterable<Runtime.ModelStreamEvent> = raw.stream(runtimeRequest)
const guardedRuntimePrepared: Promise<Runtime.PreparedModelRequest> = guarded.prepare!(runtimeRequest)
const retryingRuntimePrepared: Promise<Runtime.PreparedModelRequest> = retrying.prepare!(runtimeRequest)

const runtimeShape: Wire.RuntimeModelRequest = {
  model: "model-a",
  messages: [],
  requestScope: { opaque: true },
}
const shapePrepared: Promise<Wire.PreparedModelRequest> = raw.prepare!(runtimeShape)
const shapeStream: AsyncIterable<Wire.LLMStreamEvent> = raw.stream(runtimeShape)

// @ts-expect-error Strong LLMRequest still requires messages.
const missingMessages: Wire.LLMRequest = { tools: [], systemPrompt: "" }
// @ts-expect-error Strong LLMRequest still requires tools.
const missingTools: Wire.LLMRequest = { messages: [], systemPrompt: "" }
// @ts-expect-error Strong LLMRequest still requires systemPrompt.
const missingPrompt: Wire.LLMRequest = { messages: [], tools: [] }
// @ts-expect-error Strong message content is not arbitrary data.
const badContent: Wire.LLMRequest["messages"] = [{ role: "user", content: 42 }]
// @ts-expect-error The max token field vocabulary is closed.
const badField: OpenAICompatibleConfig["maxTokensField"] = "max_output_tokens"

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
  missingMessages,
  missingTools,
  missingPrompt,
  badContent,
  badField,
]
