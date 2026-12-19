import * as Wire from "@ih-neo/model-wire"
import type * as Runtime from "@ih-neo/model-runtime"
import { ihTextModel, type IhStreamClient } from "@ih-neo/ih-text-model"
import {
  createAnthropicClient,
  type AnthropicConfig,
} from "@ih-neo/model-anthropic"

const hostFetch = async (
  _input: Parameters<typeof globalThis.fetch>[0],
  _init?: RequestInit,
  _beforeTransport?: () => Promise<(() => void) | void>,
): Promise<Response> => new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n')

const config: AnthropicConfig = {
  apiKey: "sk-ant-synthetic",
  baseUrl: "https://api.anthropic.com",
  model: "claude-sonnet-4-6",
  providerId: "route",
  inputModalities: ["text", "image"],
  promptCache: { mode: "automatic", retention: "1h" },
  headers: { "anthropic-beta": "interleaved-thinking-2025-05-14" },
  options: { temperature: 0.2, max_tokens: 4096, metadata: { user_id: "acct" } },
  fetch: hostFetch,
}

const raw = createAnthropicClient(config)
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
  createAnthropicClient({ ...config, model })
declare const profile: Runtime.ProviderProfile
const builtRuntime: Runtime.ModelClient = build(profile, "claude-sonnet-4-6")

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
  model: "claude-sonnet-4-6",
  messages: [],
  requestScope: unknownScope,
}
const loosePrepared: Promise<Wire.PreparedModelRequest> = raw.prepare!(runtimeRequest)
const runtimePrepared: Promise<Runtime.PreparedModelRequest> = raw.prepare!(runtimeRequest)
const runtimeStream: AsyncIterable<Runtime.ModelStreamEvent> = raw.stream(runtimeRequest)
const guardedRuntimePrepared: Promise<Runtime.PreparedModelRequest> = guarded.prepare!(runtimeRequest)
const retryingRuntimePrepared: Promise<Runtime.PreparedModelRequest> = retrying.prepare!(runtimeRequest)

const runtimeShape: Wire.RuntimeModelRequest = {
  model: "claude-sonnet-4-6",
  messages: [],
  requestScope: { opaque: true },
}
const shapePrepared: Promise<Wire.PreparedModelRequest> = raw.prepare!(runtimeShape)
const shapeStream: AsyncIterable<Wire.LLMStreamEvent> = raw.stream(runtimeShape)

const witness: Wire.AnthropicProducerWitnessV1 = {
  version: 1,
  thinkingConfigId: "a".repeat(64),
  effortConfigId: "b".repeat(64),
  interleavedBeta: false,
  mode: "manual",
  budgetTokens: 2048,
  interleaving: "enabled",
}
const continuation: Wire.ProviderContinuation = {
  kind: "anthropic",
  model: "claude-sonnet-4-6",
  providerId: "route",
  producerWitness: witness,
}

// @ts-expect-error Strong LLMRequest still requires messages.
const missingMessages: Wire.LLMRequest = { tools: [], systemPrompt: "" }
// @ts-expect-error Strong LLMRequest still requires tools.
const missingTools: Wire.LLMRequest = { messages: [], systemPrompt: "" }
// @ts-expect-error Strong LLMRequest still requires systemPrompt.
const missingPrompt: Wire.LLMRequest = { messages: [], tools: [] }
// @ts-expect-error Strong message content is not arbitrary data.
const badContent: Wire.LLMRequest["messages"] = [{ role: "user", content: 42 }]
// @ts-expect-error Input modalities are closed to text and image.
const badModality: AnthropicConfig["inputModalities"] = ["audio"]
// @ts-expect-error The injected transport must be a callable fetch-shaped function.
const badFetch: AnthropicConfig = { ...config, fetch: "fetch" }
// @ts-expect-error Prompt cache retention is a closed TTL union.
const badRetention: AnthropicConfig["promptCache"] = { mode: "automatic", retention: "24h" }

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
  witness,
  continuation,
  missingMessages,
  missingTools,
  missingPrompt,
  badContent,
  badModality,
  badFetch,
  badRetention,
]
