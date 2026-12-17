import * as Wire from "@ih-neo/model-wire"
import type * as Runtime from "@ih-neo/model-runtime"
import { ihTextModel, type IhStreamClient } from "@ih-neo/ih-text-model"
import {
  createOpenAIClient,
  parseSSE,
  translateReasoning,
  type OpenAIConfig,
} from "@ih-neo/model-openai-responses"

const streamResponse = () =>
  new Response(
    'data: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":1,"output_tokens":1}}}\n\n',
    { status: 200, headers: { "content-type": "text/event-stream" } },
  )

const config: OpenAIConfig = {
  apiKey: "sk-synthetic-type-key",
  fetch: async () => streamResponse(),
  baseUrl: "https://chatgpt.com/backend-api/codex",
  model: "gpt-5.1-codex",
  providerId: "route",
  codexSubscription: true,
  resolveCodexAuth: async (signal?: AbortSignal) => {
    void signal
    return { accessToken: "synthetic-access", accountId: "synthetic-account", authEpoch: "synthetic-epoch" }
  },
  options: { reasoning: { effort: "high" }, temperature: 0.2 },
  promptCache: { mode: "automatic" },
  inputModalities: ["text", "image"],
  headers: { "x-extra": "synthetic" },
  executionIdentity: {
    version: 1,
    runtimeId: "runtime",
    bindingLifetimeId: "binding",
    authEpoch: "epoch",
    scope: "managed-subscription",
    coldCompatible: false,
  },
}

const raw = createOpenAIClient(config)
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
  createOpenAIClient({ ...config, model })
declare const profile: Runtime.ProviderProfile
const builtRuntime: Runtime.ModelClient = build(profile, "gpt-5.1-codex")

const signal = new AbortController().signal
const strictRequest: Wire.LLMRequest = {
  messages: [{ role: "user", content: "hello" }],
  tools: [],
  systemPrompt: "You are concise.",
  reasoningEffort: "high",
  maxOutputTokens: 2048,
  signal,
  requestScope: { sessionId: "session", turnId: "turn" },
}
const prepared: Promise<Wire.PreparedModelRequest> = raw.prepare!(strictRequest)
const preparedRuntime: Promise<Runtime.PreparedModelRequest> = raw.prepare!(strictRequest)
const events: AsyncIterable<Wire.LLMStreamEvent> = raw.stream(strictRequest)
const runtimeEvents: AsyncIterable<Runtime.ModelStreamEvent> = raw.stream(strictRequest)
const eventList: Wire.LLMStreamEvent[] = []
const runtimeEventList: Runtime.ModelStreamEvent[] = eventList

declare const unknownScope: unknown
const runtimeRequest: Runtime.ModelRequest = {
  model: "gpt-5.1-codex",
  messages: [],
  requestScope: unknownScope,
}
const loosePrepared: Promise<Wire.PreparedModelRequest> = raw.prepare!(runtimeRequest)
const runtimePrepared: Promise<Runtime.PreparedModelRequest> = raw.prepare!(runtimeRequest)
const runtimeStream: AsyncIterable<Runtime.ModelStreamEvent> = raw.stream(runtimeRequest)
const guardedRuntimePrepared: Promise<Runtime.PreparedModelRequest> = guarded.prepare!(runtimeRequest)
const retryingRuntimePrepared: Promise<Runtime.PreparedModelRequest> = retrying.prepare!(runtimeRequest)

const runtimeShape: Wire.RuntimeModelRequest = {
  model: "gpt-5.1-codex",
  messages: [],
  requestScope: { opaque: true },
}
const shapePrepared: Promise<Wire.PreparedModelRequest> = raw.prepare!(runtimeShape)
const shapeStream: AsyncIterable<Wire.LLMStreamEvent> = raw.stream(runtimeShape)

const continuation: Wire.ProviderContinuation = {
  kind: "openai-responses",
  model: "gpt-5.1-codex",
  providerId: "route",
  reasoningItems: [
    {
      id: "rs_1",
      type: "reasoning",
      summary: [{ type: "summary_text", text: "thought" }],
      encrypted_content: "encrypted",
      status: "completed",
    },
  ],
  outputOrder: [
    { kind: "reasoning", index: 0 },
    { kind: "tool", index: 0, id: "call_read" },
    { kind: "text", text: "After tool." },
  ],
  replayEndpointFingerprint: "a".repeat(64),
  deepSeekReplayFingerprint: "b".repeat(64),
  origin: "xai-api",
}
const continuationMessage: Wire.LLMMessage = {
  role: "assistant",
  content: "After tool.",
  toolCalls: [{ id: "call_read", name: "read", args: { path: "a.txt" } }],
  providerContinuation: continuation,
}
const reasoning = translateReasoning("gpt-5.2", "high")
const parsed: Record<string, unknown>[] = parseSSE("data: [DONE]\n\n")
const bare: OpenAIConfig = {
  apiKey: "sk-synthetic",
  fetch: async () => streamResponse(),
  model: "gpt-5.2",
}
const bareWire: Wire.ModelClient = createOpenAIClient(bare)
const bareRuntime: Runtime.ModelClient = createOpenAIClient(bare)

// @ts-expect-error Strong LLMRequest still requires messages.
const missingMessages: Wire.LLMRequest = { tools: [], systemPrompt: "" }
// @ts-expect-error Strong LLMRequest still requires tools.
const missingTools: Wire.LLMRequest = { messages: [], systemPrompt: "" }
// @ts-expect-error Strong LLMRequest still requires systemPrompt.
const missingPrompt: Wire.LLMRequest = { messages: [], tools: [] }
// @ts-expect-error Strong message content is not arbitrary data.
const badContent: Wire.LLMRequest["messages"] = [{ role: "user", content: 42 }]
// @ts-expect-error Input modalities are closed to text and image.
const badModality: OpenAIConfig["inputModalities"] = ["audio"]
// @ts-expect-error The injected fetch must be callable.
const badFetch: OpenAIConfig = { apiKey: "k", model: "m", fetch: "fetch" }
// @ts-expect-error OpenAI Responses config requires a model id.
const badConfig: OpenAIConfig = { apiKey: "k" }
// @ts-expect-error Codex auth resolver requires nonempty accessToken and accountId strings.
const badResolver: OpenAIConfig = { apiKey: "", model: "m", resolveCodexAuth: async () => ({ accessToken: 1 }) }
// @ts-expect-error Continuation reasoningItems are records, not a string.
const badContinuation: Wire.ProviderContinuation = { kind: "openai-responses", reasoningItems: "bad" }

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
  reasoning,
  parsed,
  bareWire,
  bareRuntime,
  missingMessages,
  missingTools,
  missingPrompt,
  badContent,
  badModality,
  badFetch,
  badConfig,
  badResolver,
  badContinuation,
]
