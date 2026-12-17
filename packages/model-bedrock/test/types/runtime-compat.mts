import * as Wire from "@ih-neo/model-wire"
import type * as Runtime from "@ih-neo/model-runtime"
import { ihTextModel, type IhStreamClient } from "@ih-neo/ih-text-model"
import {
  createBedrockClient,
  resolveBedrockRegion,
  translateReasoning,
  type BedrockConfig,
  type BedrockReasoningFields,
  type BedrockRuntimeFace,
} from "@ih-neo/model-bedrock"

const config: BedrockConfig = {
  model: "anthropic.claude-sonnet-4-6",
  providerId: "route",
  region: "us-east-1",
  profile: "neo-profile",
  options: { temperature: 0.2, anthropic_beta: ["interleaved-thinking-2025-05-14"] },
  inputModalities: ["text", "image"],
  executionIdentity: {
    version: 1,
    runtimeId: "runtime",
    bindingLifetimeId: "binding",
    authEpoch: "epoch",
    scope: "binding-credential",
    coldCompatible: false,
  },
  runtimeOptions: {
    credentials: { accessKeyId: "synthetic-access", secretAccessKey: "synthetic-secret" },
    endpoint: "https://bedrock.example.test",
  },
}

const fakeRuntime = {
  async send() {
    return {
      stream: (async function* () {
        yield { messageStop: { stopReason: "end_turn" } }
      })(),
    }
  },
  destroy() {},
} as unknown as BedrockRuntimeFace

const raw = createBedrockClient(config, fakeRuntime)
const rawWire: Wire.ModelClient = raw
const rawRuntime: Runtime.ModelClient = raw
const rawIh: IhStreamClient = raw
const textModel = ihTextModel(raw)
const maybeDispose: (() => Promise<void> | void) | undefined = raw.dispose
const disposed: Promise<void> | void | undefined = raw.dispose?.()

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
  createBedrockClient({ ...config, model }, fakeRuntime)
declare const profile: Runtime.ProviderProfile
const builtRuntime: Runtime.ModelClient = build(profile, "anthropic.claude-sonnet-4-6")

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
  model: "anthropic.claude-sonnet-4-6",
  messages: [],
  requestScope: unknownScope,
}
const loosePrepared: Promise<Wire.PreparedModelRequest> = raw.prepare!(runtimeRequest)
const runtimePrepared: Promise<Runtime.PreparedModelRequest> = raw.prepare!(runtimeRequest)
const runtimeStream: AsyncIterable<Runtime.ModelStreamEvent> = raw.stream(runtimeRequest)
const guardedRuntimePrepared: Promise<Runtime.PreparedModelRequest> = guarded.prepare!(runtimeRequest)
const retryingRuntimePrepared: Promise<Runtime.PreparedModelRequest> = retrying.prepare!(runtimeRequest)

const runtimeShape: Wire.RuntimeModelRequest = {
  model: "anthropic.claude-sonnet-4-6",
  messages: [],
  requestScope: { opaque: true },
}
const shapePrepared: Promise<Wire.PreparedModelRequest> = raw.prepare!(runtimeShape)
const shapeStream: AsyncIterable<Wire.LLMStreamEvent> = raw.stream(runtimeShape)

const continuation: Wire.ProviderContinuation = {
  kind: "bedrock",
  model: "anthropic.claude-sonnet-4-6",
  providerId: "route",
  reasoningBlocks: [
    { reasoningText: { text: "Need a tool.", signature: "sig-read" } },
    { redactedContentBase64: "AQID" },
  ],
  contentOrder: [
    { kind: "reasoning", index: 0 },
    { kind: "tool", index: 0 },
    { kind: "text", text: "After tool." },
    { kind: "reasoning", index: 1 },
  ],
  producerWitness: {
    version: 1,
    messagesPrefixId: "a".repeat(64),
    inputSurfaceId: "b".repeat(64),
    callsId: "c".repeat(64),
    callCount: 1,
  },
}
const continuationMessage: Wire.LLMMessage = {
  role: "assistant",
  content: "After tool.",
  toolCalls: [{ id: "call_read", name: "read", args: { path: "a.txt" } }],
  providerContinuation: continuation,
}
const reasoning: BedrockReasoningFields | undefined = translateReasoning(
  "anthropic.claude-sonnet-4-6",
  "high",
)
const region: string = resolveBedrockRegion(undefined, { AWS_REGION: "us-east-1" })
const bare = createBedrockClient({ model: "amazon.nova-pro-v1:0" }, fakeRuntime)
const bareRuntime: Runtime.ModelClient = bare

// @ts-expect-error Strong LLMRequest still requires messages.
const missingMessages: Wire.LLMRequest = { tools: [], systemPrompt: "" }
// @ts-expect-error Strong LLMRequest still requires tools.
const missingTools: Wire.LLMRequest = { messages: [], systemPrompt: "" }
// @ts-expect-error Strong LLMRequest still requires systemPrompt.
const missingPrompt: Wire.LLMRequest = { messages: [], tools: [] }
// @ts-expect-error Strong message content is not arbitrary data.
const badContent: Wire.LLMRequest["messages"] = [{ role: "user", content: 42 }]
// @ts-expect-error Input modalities are closed to text and image.
const badModality: BedrockConfig["inputModalities"] = ["audio"]
// @ts-expect-error The injected runtime must expose send and destroy.
const badRuntime: BedrockRuntimeFace = { send: "send", destroy() {} }
// @ts-expect-error Legacy Claude thinking requires budget_tokens.
const badReasoning: BedrockReasoningFields = { thinking: { type: "enabled" } }
// @ts-expect-error The Bedrock model field is required.
const badConfig: BedrockConfig = { providerId: "route" }
// @ts-expect-error Bedrock continuation reasoning blocks are a closed union.
const badContinuation: Wire.ProviderContinuation = { kind: "bedrock", reasoningBlocks: [{ text: "x" }] }

void [
  rawWire,
  rawRuntime,
  rawIh,
  textModel,
  maybeDispose,
  disposed,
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
  region,
  bareRuntime,
  missingMessages,
  missingTools,
  missingPrompt,
  badContent,
  badModality,
  badRuntime,
  badReasoning,
  badConfig,
  badContinuation,
]
