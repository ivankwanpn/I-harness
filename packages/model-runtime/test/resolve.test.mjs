import * as fsp from "node:fs/promises"
import { join } from "node:path"
import { expect, it } from "vitest"
import { createCredentialStore } from "@ih-neo/credential-refs"
import { createProviderConfig } from "@ih-neo/provider-config"
import {
  createModelRuntime,
} from "@ih-neo/model-runtime"
import {
  emptyRegistry,
  fakeClientFactory,
  memoryConfigStore,
  memoryCredentials,
  readJson,
  scratch,
} from "./helpers.mjs"

const ALL_EFFORTS = ["off", "low", "medium", "high", "xhigh", "max"]

async function fixture({
  settings,
  refs = {},
  env = {},
  profiles = [],
  factory = fakeClientFactory(),
  buildClient,
  registryExtra = {},
  runtimeOptions = {},
}) {
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  await fsp.writeFile(settingsPath, JSON.stringify(settings, null, 2))
  await fsp.writeFile(credentialsPath, JSON.stringify({ refs }, null, 2))
  const registry = emptyRegistry({ profiles, ...registryExtra })
  const runtime = createModelRuntime({
    configStore: createProviderConfig({ path: settingsPath }),
    credentials: createCredentialStore(credentialsPath, { env, warn: () => {} }),
    registry,
    ...(buildClient ? { buildClient } : factory ? { buildClient: factory.buildClient } : {}),
    ...runtimeOptions,
  })
  return { root, settingsPath, credentialsPath, runtime, factory, registry }
}

function alphaSettings() {
  return {
    llm: {
      providers: {
        alpha: {
          displayName: "Alpha",
          protocol: "openai-completions",
          baseURL: "https://alpha.example.test",
          apiKeyEnv: "ALPHA_KEY",
          catalog: "deepseek",
          maxTokensField: "max_completion_tokens",
          usageInStream: false,
          promptCache: { mode: "automatic", retention: "1h" },
          models: [
            {
              id: "deepseek-flash",
              name: "Flash",
              contextWindow: 65536,
              maxTokens: 4096,
              inputModalities: ["text", "image"],
            },
          ],
        },
        gem: {
          displayName: "Gem",
          protocol: "openai-completions",
          baseURL: "https://gem.example.test",
          apiKeyEnv: "GEM_KEY",
          models: [{ id: "g1", protocol: "gemini" }],
        },
      },
      defaultModel: {
        provider: "alpha",
        model: "deepseek-flash",
        reasoningEffort: "high",
      },
    },
  }
}

it("resolves a ready API-key binding with complete fingerprint, budget evidence and forwarded prepared requests", async () => {
  const factory = fakeClientFactory()
  const { runtime, credentialsPath } = await fixture({
    settings: alphaSettings(),
    refs: { ALPHA_KEY: "api-key-secret", GEM_KEY: "gem-secret" },
    factory,
  })
  const first = await runtime.resolveModel({})
  expect(first.status).toBe("ready")
  const { binding } = first
  expect(binding.providerId).toBe("alpha")
  expect(binding.modelId).toBe("deepseek-flash")
  expect(binding.label).toBe("Alpha · deepseek-flash")
  expect(binding.protocol).toBe("openai-compatible")
  expect(binding.reasoningEffort).toBe("high")
  expect(binding.reasoningEfforts).toEqual(ALL_EFFORTS)
  expect(binding.contextWindow).toBe(65536)
  expect(binding.maxOutputTokens).toBe(4096)
  expect(binding.imageInput).toBe(true)
  expect(binding.contextMetadata).toEqual({
    version: 1,
    providerId: "alpha",
    modelId: "deepseek-flash",
    protocol: "openai-compatible",
    contextWindow: 65536,
    maxOutputTokens: 4096,
    reasoningEffort: "high",
    identityCoverage: "complete",
    bindingConfigFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/),
  })
  expect(binding.budgetBinding).toMatchObject({
    version: 1,
    metadata: binding.contextMetadata,
    limits: {
      contextTokens: {
        value: 65536,
        origin: "configured-model-row",
        sourceId: "settings-model-row-v1",
      },
      outputTokens: {
        value: 384000,
        origin: "catalog",
        sourceId: "catalog:deepseek:2026-09-19",
      },
    },
    generation: {
      origin: "configured",
      outputCap: {
        value: 4096,
        origin: "configured-model-row",
        sourceId: "settings-model-row-v1",
      },
    },
    capability: {
      version: 1,
      route: "openai-compatible",
      evidenceId: "adapter-budget-v1:openai-compatible",
      outputParameter: "optional",
      packetKind: "http-json-body",
    },
    capacityDomain: { kind: "unknown", reason: "coupling-unverified" },
    reasoningEffort: "high",
  })
  expect(binding.budgetBinding.limits).not.toHaveProperty("inputTokens")
  expect(await runtime.describeModelBindingMetadata({})).toEqual(binding.contextMetadata)
  expect(JSON.stringify(binding.contextMetadata)).not.toContain("api-key-secret")
  expect(JSON.stringify(await runtime.directory())).not.toContain("api-key-secret")

  expect(factory.built).toHaveLength(1)
  const entry = factory.built[0]
  expect(entry.model).toBe("deepseek-flash")
  expect(entry.profile).toMatchObject({
    name: "alpha",
    displayName: "Alpha",
    catalog: "deepseek",
    protocol: "openai-compatible",
    baseUrl: "https://alpha.example.test",
    apiKey: "api-key-secret",
    apiKeyEnv: "ALPHA_KEY",
    models: ["deepseek-flash"],
    inputModalities: ["text", "image"],
    maxTokensField: "max_completion_tokens",
    usageInStream: false,
    promptCache: { mode: "automatic", retention: "1h" },
    retryPolicy: { mode: "normal", maxRetries: 5 },
    modelWait: { firstResponseMs: 300000, progressMs: 300000 },
  })
  expect(entry.profile).not.toHaveProperty("apiKeySecret")
  expect(entry.profile.executionIdentity).toMatchObject({
    version: 1,
    runtimeId: expect.any(String),
    bindingLifetimeId: expect.any(String),
    authEpoch: expect.any(String),
    scope: "binding-credential",
    coldCompatible: false,
  })
  expect(binding.client.executionIdentity).toBe(entry.profile.executionIdentity)
  expect(typeof binding.client.prepare).toBe("function")
  expect(typeof binding.client.stream).toBe("function")

  const controller = new AbortController()
  const request = {
    messages: [{ role: "user", content: "original" }],
    tools: [],
    systemPrompt: "system",
    signal: controller.signal,
    requestScope: { sessionId: "s", turnId: "t" },
    generation: { reserve: () => {}, signal: new AbortController().signal },
  }
  const pending = binding.client.prepare(request)
  request.messages[0].content = "mutated-after-call"
  const prepared = await pending
  expect(prepared.marker).toBe("fake-prepared")
  expect(prepared.clientEntry).toBe(entry)
  expect(factory.preparedCalls).toHaveLength(1)
  expect(factory.preparedCalls[0].request).toMatchObject({
    messages: [{ role: "user", content: "original" }],
    tools: [],
    systemPrompt: "system",
  })
  expect(factory.preparedCalls[0].request.signal).toBe(controller.signal)
  expect(factory.preparedCalls[0].request.requestScope).toEqual({ sessionId: "s", turnId: "t" })
  expect(factory.preparedCalls[0].request.generation).toBe(request.generation)
  expect(factory.preparedCalls[0].request).not.toBe(request)
  expect(factory.built).toHaveLength(1)
  const streamed = []
  for await (const event of binding.client.stream({ messages: [], tools: [], systemPrompt: "", signal: controller.signal })) {
    streamed.push(event)
  }
  expect(streamed).toEqual([
    { type: "text/chunk", text: "fake-ok" },
    { type: "end" },
  ])
  expect(factory.preparedCalls).toHaveLength(2)
  expect(factory.built).toHaveLength(1)

  const second = await runtime.resolveModel({})
  expect(second.binding.contextMetadata).toEqual(binding.contextMetadata)
  expect(second.binding.client.executionIdentity).not.toBe(binding.client.executionIdentity)
  expect(second.binding.client.executionIdentity.runtimeId).toBe(
    binding.client.executionIdentity.runtimeId,
  )
  expect(second.binding.client.executionIdentity.bindingLifetimeId).not.toBe(
    binding.client.executionIdentity.bindingLifetimeId,
  )
  expect(second.binding.client.executionIdentity.authEpoch).not.toBe(
    binding.client.executionIdentity.authEpoch,
  )
  const low = await runtime.resolveModel({
    sessionSelection: { provider: "alpha", model: "deepseek-flash", reasoningEffort: "low" },
  })
  expect(low.binding.reasoningEffort).toBe("low")
  expect(low.binding.contextMetadata.reasoningEffort).toBe("low")
  expect(low.binding.contextMetadata.bindingConfigFingerprint).not.toBe(
    binding.contextMetadata.bindingConfigFingerprint,
  )
  const overridden = await runtime.resolveModel({ override: "alpha:deepseek-flash" })
  expect(overridden.binding.reasoningEffort).toBeUndefined()
  expect(overridden.binding.contextMetadata).not.toHaveProperty("reasoningEffort")
  expect(overridden.binding.contextMetadata.bindingConfigFingerprint).not.toBe(
    binding.contextMetadata.bindingConfigFingerprint,
  )
  expect(await readJson(credentialsPath)).toEqual({
    refs: { ALPHA_KEY: "api-key-secret", GEM_KEY: "gem-secret" },
  })
})

it("honors model-row and selection protocol overrides, reasoning aliases, card aliases and no-membership resolution", async () => {
  const factory = fakeClientFactory()
  const { runtime } = await fixture({
    settings: alphaSettings(),
    refs: { ALPHA_KEY: "key", GEM_KEY: "gem" },
    factory,
  })
  const gem = await runtime.resolveModel({ sessionSelection: { provider: "gem", model: "g1" } })
  expect(gem.status).toBe("ready")
  expect(gem.binding.protocol).toBe("gemini")
  expect(gem.binding.reasoningEfforts).toEqual(ALL_EFFORTS)
  expect(gem.binding.contextMetadata.protocol).toBe("gemini")
  expect(gem.binding.budgetBinding.capability).toEqual({
    version: 1,
    route: "gemini",
    evidenceId: "adapter-budget-v1:gemini",
    outputParameter: "optional",
    packetKind: "http-json-body",
  })
  expect(gem.binding.budgetBinding.generation).toEqual({ origin: "unspecified" })
  expect(gem.binding).not.toHaveProperty("contextWindow")
  expect(gem.binding).not.toHaveProperty("maxOutputTokens")
  expect(factory.built.at(-1).profile.protocol).toBe("gemini")

  const selectionOverride = await runtime.resolveModel({
    sessionSelection: { provider: "gem", model: "g1", protocol: "anthropic-messages" },
  })
  expect(selectionOverride.binding.protocol).toBe("anthropic-messages")
  expect(selectionOverride.binding.maxOutputTokens).toBe(128000)
  expect(selectionOverride.binding.budgetBinding.generation).toEqual({
    origin: "adapter-default",
    outputCap: {
      value: 128000,
      origin: "adapter-default",
      sourceId: "anthropic-fallback-v1",
    },
  })
  expect(selectionOverride.binding.budgetBinding.capability).toMatchObject({
    route: "anthropic-messages",
    outputParameter: "required",
  })
  expect(selectionOverride.binding.contextMetadata.protocol).toBe("anthropic-messages")

  const alias = await runtime.resolveModel({
    sessionSelection: { provider: "alpha", model: "deepseek-v4-flash" },
  })
  expect(alias.status).toBe("ready")
  expect(alias.binding.contextWindow).toBe(1048576)
  expect(alias.binding).not.toHaveProperty("maxOutputTokens")
  expect(alias.binding.budgetBinding.limits).toEqual({
    contextTokens: {
      value: 1048576,
      origin: "catalog",
      sourceId: "catalog:deepseek:2026-09-19",
    },
    outputTokens: {
      value: 384000,
      origin: "catalog",
      sourceId: "catalog:deepseek:2026-09-19",
    },
  })
  expect(alias.binding.budgetBinding.generation).toEqual({ origin: "unspecified" })
  expect(alias.binding.contextMetadata).toMatchObject({
    contextWindow: 1048576,
    identityCoverage: "complete",
  })
  expect(alias.binding.contextMetadata).not.toHaveProperty("maxOutputTokens")
  expect(factory.built.at(-1).model).toBe("deepseek-v4-flash")
  expect(factory.built.at(-1).profile.models).toEqual(["deepseek-flash"])

  const invalidReasoning = await runtime.resolveModel({
    sessionSelection: { provider: "alpha", model: "deepseek-flash", reasoningEffort: "ultra" },
  })
  expect(invalidReasoning).toEqual({
    status: "invalid",
    reason: 'Invalid reasoning effort "ultra"',
    providerId: "alpha",
    modelId: "deepseek-flash",
  })
  await runtime.setDefaultModel({
    provider: "alpha",
    model: "deepseek-flash",
    reasoningEffort: "none",
  })
  const aliasOff = await runtime.resolveModel({})
  expect(aliasOff.binding.reasoningEffort).toBe("off")
})

it("normalizes default reasoning aliases and rejects invalid persisted default efforts", async () => {
  const settings = alphaSettings()
  settings.llm.defaultModel.reasoningEffort = "none"
  const { runtime } = await fixture({
    settings,
    refs: { ALPHA_KEY: "key", GEM_KEY: "gem" },
  })
  const ready = await runtime.resolveModel({})
  expect(ready.binding.reasoningEffort).toBe("off")
  expect(ready.binding.contextMetadata.reasoningEffort).toBe("off")
  await runtime.setDefaultModel({
    provider: "alpha",
    model: "deepseek-flash",
    reasoningEffort: "ultra",
  })
  expect(await runtime.resolveModel({})).toEqual({
    status: "invalid",
    reason: 'Invalid reasoning effort "ultra"',
    providerId: "alpha",
    modelId: "deepseek-flash",
  })
  expect(await runtime.describeModelBindingMetadata({})).toBeUndefined()
})

it("reports unconfigured, invalid, ambient and auth resolution failures honestly", async () => {
  const settings = {
    llm: {
      providers: {
        nokey: {
          displayName: "No Key",
          protocol: "openai-completions",
          baseURL: "https://nokey.example.test",
          models: [{ id: "m" }],
        },
        keymissing: {
          displayName: "Key Missing",
          protocol: "openai-completions",
          baseURL: "https://missing.example.test",
          apiKeyEnv: "MISSING_KEY",
          models: [{ id: "m" }],
        },
        noproto: {
          displayName: "No Protocol",
          baseURL: "https://noproto.example.test",
          apiKeyEnv: "NOPROTO_KEY",
          models: [{ id: "m" }],
        },
        bedrock: {
          displayName: "Bedrock",
          protocol: "bedrock",
          models: [{ id: "anthropic.claude-3-5-sonnet-20241022" }],
        },
      },
      defaultModel: { provider: "", model: "" },
    },
  }
  const factory = fakeClientFactory()
  const { runtime } = await fixture({
    settings,
    refs: { NOPROTO_KEY: "present", MISSING_KEY_UNUSED: "x" },
    factory,
  })
  expect(await runtime.resolveModel({})).toEqual({
    status: "unconfigured",
    reason: "No model configured",
  })
  expect(await runtime.resolveModel({ override: "bad" })).toEqual({
    status: "invalid",
    reason: 'Invalid model override "bad"; expected provider:model',
  })
  expect(await runtime.resolveModel({ override: "nocolon" })).toMatchObject({ status: "invalid" })
  expect(await runtime.resolveModel({ override: ":m" })).toEqual({
    status: "invalid",
    reason: 'Invalid model override ":m"; expected provider:model',
  })
  expect(
    await runtime.resolveModel({ sessionSelection: { provider: "", model: "m" } }),
  ).toEqual({
    status: "invalid",
    reason: "Session model selection requires provider and model",
  })
  expect(
    await runtime.resolveModel({ sessionSelection: { provider: "nokey", model: "" } }),
  ).toEqual({
    status: "invalid",
    reason: "Session model selection requires provider and model",
  })
  expect(
    await runtime.resolveModel({ sessionSelection: { provider: "ghost", model: "m" } }),
  ).toEqual({
    status: "invalid",
    reason: 'Unknown provider "ghost"',
    providerId: "ghost",
    modelId: "m",
  })
  expect(
    await runtime.resolveModel({ sessionSelection: { provider: "nokey", model: "m" } }),
  ).toEqual({
    status: "unconfigured",
    reason: 'No API key configured for provider "nokey"',
  })
  expect(
    await runtime.resolveModel({ sessionSelection: { provider: "keymissing", model: "m" } }),
  ).toEqual({
    status: "unconfigured",
    reason: 'No API key configured for provider "keymissing"',
  })
  expect(
    await runtime.resolveModel({ sessionSelection: { provider: "noproto", model: "m" } }),
  ).toEqual({
    status: "invalid",
    reason:
      'provider "noproto" declares no protocol, so "m" cannot be sent; set one with: i-harness provider set noproto --protocol <one of: openai-completions | openai-responses | anthropic-messages | gemini | bedrock>',
    providerId: "noproto",
    modelId: "m",
  })
  expect(await runtime.describeModelBindingMetadata({ override: "noproto:m" })).toBeUndefined()

  const bedrock = await runtime.resolveModel({
    sessionSelection: { provider: "bedrock", model: "anthropic.claude-3-5-sonnet-20241022" },
  })
  expect(bedrock.status).toBe("ready")
  expect(bedrock.binding.budgetBinding.capability).toEqual({
    version: 1,
    route: "bedrock",
    evidenceId: "adapter-budget-v1:bedrock",
    outputParameter: "optional",
    packetKind: "sdk-command-estimate",
  })
  expect(bedrock.binding.contextWindow).toBe(200000)
  expect(bedrock.binding.budgetBinding.limits.outputTokens).toEqual({
    value: 8192,
    origin: "catalog",
    sourceId: "catalog:bedrock:2026-09-19",
  })
  expect(bedrock.binding.budgetBinding.generation).toEqual({ origin: "unspecified" })
  const bedrockProfile = factory.built.at(-1).profile
  expect(bedrockProfile.protocol).toBe("bedrock")
  expect(bedrockProfile).not.toHaveProperty("apiKey")
  expect(bedrockProfile).not.toHaveProperty("executionIdentity")
  expect(bedrock.binding.client.executionIdentity).toBeUndefined()

  // Custom auth resolver branches.
  let authBehavior = async () => undefined
  const roots = await scratch()
  const settingsPath = join(roots, "settings.json")
  await fsp.writeFile(settingsPath, JSON.stringify(settings))
  const factory2 = fakeClientFactory()
  const authRuntime = createModelRuntime({
    configStore: createProviderConfig({ path: settingsPath }),
    credentials: memoryCredentials({}),
    auth: {
      async describe() {
        return { configured: false, source: "file", writable: true }
      },
      async resolve() {
        return authBehavior()
      },
    },
    registry: emptyRegistry(),
    buildClient: factory2.buildClient,
  })
  authBehavior = async () => undefined
  settings.llm.providers.nokey.apiKeyEnv = "CUSTOM_KEY"
  await fsp.writeFile(settingsPath, JSON.stringify(settings))
  expect(
    await authRuntime.resolveModel({ sessionSelection: { provider: "nokey", model: "m" } }),
  ).toEqual({
    status: "unconfigured",
    reason: 'No API key configured for provider "nokey"',
  })
  authBehavior = async () => ({ kind: "api-key", value: "   " })
  expect(
    await authRuntime.resolveModel({ sessionSelection: { provider: "nokey", model: "m" } }),
  ).toEqual({
    status: "unconfigured",
    reason: 'No usable credential configured for provider "nokey"',
  })
  authBehavior = async () => {
    throw new Error("vault offline")
  }
  expect(
    await authRuntime.resolveModel({ sessionSelection: { provider: "nokey", model: "m" } }),
  ).toEqual({
    status: "invalid",
    reason: 'Failed to resolve authentication for provider "nokey": vault offline',
    providerId: "nokey",
    modelId: "m",
  })
  authBehavior = async () => ({ kind: "ambient" })
  expect(
    await authRuntime.resolveModel({ sessionSelection: { provider: "nokey", model: "m" } }),
  ).toEqual({
    status: "invalid",
    reason: 'Ambient authentication is only supported for Bedrock provider "nokey"',
    providerId: "nokey",
    modelId: "m",
  })
  authBehavior = async () => ({ kind: "bearer", accessToken: "bearer-secret", authEpoch: "epoch-9" })
  const bearer = await authRuntime.resolveModel({
    sessionSelection: { provider: "nokey", model: "m" },
  })
  expect(bearer.status).toBe("ready")
  expect(bearer.binding.client.executionIdentity).toMatchObject({
    scope: "managed-subscription",
    authEpoch: "epoch-9",
    coldCompatible: false,
  })
  const bearerProfile = factory2.built.at(-1).profile
  expect(bearerProfile.apiKey).toBe("bearer-secret")
  expect(bearerProfile.executionIdentity).toMatchObject({
    scope: "managed-subscription",
    authEpoch: "epoch-9",
  })
  expect(JSON.stringify(bearer.binding.contextMetadata)).not.toContain("bearer-secret")
})

it("marks metadata partial for headers, credential-bearing endpoints and unknown template fields", async () => {
  const settings = {
    llm: {
      providers: {
        header: {
          displayName: "Header",
          protocol: "openai-completions",
          baseURL: "https://header.example.test",
          apiKeyEnv: "KEY",
          headers: { "x-tenant": "local" },
          models: [{ id: "m", contextWindow: 1000 }],
        },
        query: {
          displayName: "Query",
          protocol: "openai-completions",
          baseURL: "https://query.example.test?x=1",
          apiKeyEnv: "KEY",
          models: [{ id: "m", contextWindow: 1000 }],
        },
        templated: {
          displayName: "Templated",
          apiKeyEnv: "KEY",
          models: [{ id: "m", contextWindow: 1000 }],
        },
      },
      defaultModel: { provider: "", model: "" },
    },
  }
  const factory = fakeClientFactory()
  const { runtime } = await fixture({
    settings,
    refs: { KEY: "key" },
    factory,
    profiles: [
      {
        name: "templated",
        displayName: "Template",
        protocol: "openai-compatible",
        baseUrl: "https://template.example.test",
        customOpaque: { secret: "must-not-hash" },
      },
    ],
  })
  for (const provider of ["header", "query", "templated"]) {
    const state = await runtime.resolveModel({
      sessionSelection: { provider, model: "m", reasoningEffort: "low" },
    })
    expect(state.status).toBe("ready")
    expect(state.binding.contextMetadata.identityCoverage).toBe("partial")
    expect(state.binding.contextMetadata).not.toHaveProperty("bindingConfigFingerprint")
    expect(state.binding.budgetBinding.metadata).toEqual(state.binding.contextMetadata)
    expect(await runtime.describeModelBindingMetadata({ sessionSelection: { provider, model: "m", reasoningEffort: "low" } })).toEqual(
      state.binding.contextMetadata,
    )
  }
  expect(factory.built.at(-1).profile).toMatchObject({ customOpaque: { secret: "must-not-hash" } })
})

it("injects Codex subscription state/token as a managed binding without leaking bearer values", async () => {
  const id = "codex-sub-0123456789abcdef"
  const settings = {
    llm: {
      providers: {
        [id]: {
          displayName: "ChatGPT 訂閱",
          protocol: "openai-responses",
          oauthProvider: "openai-codex",
          oauthAccountId: "acct-1",
          models: [{ id: "cedar", name: "Cedar", contextWindow: 272000 }],
        },
      },
      defaultModel: { provider: id, model: "cedar", reasoningEffort: "high" },
    },
  }
  const factory = fakeClientFactory()
  let connectedAccount = "acct-1"
  let tokenError
  const tokenCalls = []
  const tokenValue = "short-lived-bearer-value"
  const codex = {
    async state() {
      return connectedAccount
        ? { status: "connected", accountId: connectedAccount }
        : { status: "disconnected" }
    },
    async token(accountId, signal) {
      tokenCalls.push({ accountId, signal })
      if (tokenError) throw tokenError
      return { accessToken: tokenValue, accountId, authEpoch: "epoch-live" }
    },
  }
  const { runtime } = await fixture({
    settings,
    refs: {},
    factory,
    runtimeOptions: { codex },
  })
  let rows = await runtime.directory()
  expect(rows[0]).toMatchObject({
    id,
    displayName: "ChatGPT 訂閱",
    protocol: "openai-responses",
    oauthProvider: "openai-codex",
    oauthAccountId: "acct-1",
    auth: { configured: true, source: "oauth", writable: false },
    models: [{ id: "cedar", name: "Cedar", contextWindow: 272000, protocol: "openai-responses" }],
    cardFamily: id,
    selectedDefaultModel: "cedar",
    selectedDefaultReasoningEffort: "high",
  })
  expect(tokenCalls).toEqual([])
  expect(JSON.stringify(rows)).not.toContain(tokenValue)

  const state = await runtime.resolveModel({})
  expect(state.status).toBe("ready")
  expect(state.binding).toMatchObject({
    providerId: id,
    modelId: "cedar",
    label: "ChatGPT 訂閱 · cedar",
    protocol: "openai-responses",
    reasoningEffort: "high",
    reasoningEfforts: ALL_EFFORTS,
    contextWindow: 272000,
  })
  expect(state.binding).not.toHaveProperty("maxOutputTokens")
  expect(state.binding).not.toHaveProperty("imageInput")
  expect(state.binding.contextMetadata).toEqual({
    version: 1,
    providerId: id,
    modelId: "cedar",
    protocol: "openai-responses-subscription",
    contextWindow: 272000,
    reasoningEffort: "high",
    identityCoverage: "partial",
  })
  expect(state.binding.budgetBinding).toMatchObject({
    version: 1,
    metadata: state.binding.contextMetadata,
    limits: {
      contextTokens: {
        value: 272000,
        origin: "configured-model-row",
        sourceId: "settings-model-row-v1",
      },
    },
    generation: { origin: "provider-managed" },
    capability: {
      version: 1,
      route: "openai-responses-subscription",
      evidenceId: "adapter-budget-v1:openai-responses-subscription",
      outputParameter: "unsupported",
      packetKind: "http-json-body",
    },
    capacityDomain: { kind: "unknown", reason: "coupling-unverified" },
    reasoningEffort: "high",
  })
  expect(state.binding.budgetBinding.generation).not.toHaveProperty("outputCap")
  expect(state.binding.budgetBinding.limits).not.toHaveProperty("outputTokens")
  expect(JSON.stringify(state.binding)).not.toContain(tokenValue)
  expect(JSON.stringify(state.binding)).not.toContain("acct-1")
  expect(tokenCalls).toHaveLength(1)
  expect(tokenCalls[0]).toEqual({ accountId: "acct-1", signal: undefined })
  expect(factory.built).toHaveLength(1)
  const profile = factory.built[0].profile
  expect(profile).toMatchObject({
    name: id,
    displayName: "ChatGPT 訂閱",
    protocol: "openai-responses",
    baseUrl: "https://chatgpt.com/backend-api/codex",
    codexSubscription: true,
    apiKey: tokenValue,
    catalog: id,
    models: ["cedar"],
    retryPolicy: { mode: "normal", maxRetries: 5 },
    modelWait: { firstResponseMs: 300000, progressMs: 300000 },
  })
  expect(profile.executionIdentity).toMatchObject({
    scope: "managed-subscription",
    authEpoch: "epoch-live",
    coldCompatible: false,
  })
  expect(state.binding.client.executionIdentity).toBe(profile.executionIdentity)
  const signal = new AbortController().signal
  expect(await profile.resolveCodexAuth(signal)).toEqual({
    accessToken: tokenValue,
    accountId: "acct-1",
    authEpoch: "epoch-live",
  })
  expect(tokenCalls.at(-1)).toEqual({ accountId: "acct-1", signal })

  tokenError = new Error("OpenAI management is temporarily unavailable. Try again.")
  const failed = await runtime.resolveModel({})
  expect(failed).toEqual({
    status: "invalid",
    reason:
      'Failed to resolve authentication for provider "codex-sub-0123456789abcdef": OpenAI management is temporarily unavailable. Try again.',
    providerId: id,
    modelId: "cedar",
  })
  expect(JSON.stringify(failed)).not.toContain(tokenValue)
  tokenError = undefined

  connectedAccount = undefined
  rows = await runtime.directory()
  expect(rows[0].auth).toEqual({ configured: false, source: "oauth", writable: false })
  connectedAccount = "acct-1"

  await expect(
    runtime.probeModels(id),
  ).rejects.toThrow(
    "Codex subscription model discovery is unavailable in this account service; refresh the linked Coding Plans catalog instead",
  )
  await expect(runtime.discoverModels(id)).rejects.toThrow(
    "Codex subscription model discovery is unavailable in this account service",
  )
})

it("rejects invalid Codex routes and catalog membership before resolving any bearer", async () => {
  const tokenCalls = []
  const codex = {
    async state() {
      return { status: "connected", accountId: "acct-bad" }
    },
    async token(accountId) {
      tokenCalls.push(accountId)
      return { accessToken: "never-used", accountId, authEpoch: "epoch" }
    },
  }
  const factory = fakeClientFactory()
  const { runtime } = await fixture({
    settings: {
      llm: {
        providers: {
          oauthbad: {
            displayName: "Bad Endpoint",
            protocol: "openai-responses",
            oauthProvider: "openai-codex",
            oauthAccountId: "acct-bad",
            baseURL: "https://evil.example.test",
            models: [{ id: "cedar" }],
          },
          oauthmismatch: {
            displayName: "Mismatch",
            protocol: "openai-responses",
            oauthProvider: "openai-codex",
            oauthAccountId: "acct-bad",
            models: [{ id: "cedar", protocol: "openai-completions" }],
          },
        },
        defaultModel: { provider: "", model: "" },
      },
    },
    refs: {},
    factory,
    runtimeOptions: { codex },
  })
  expect(
    await runtime.resolveModel({ sessionSelection: { provider: "oauthbad", model: "cedar" } }),
  ).toEqual({
    status: "invalid",
    reason:
      "ChatGPT Codex subscription requires its Codex Responses endpoint and account authorization",
    providerId: "oauthbad",
    modelId: "cedar",
  })
  expect(
    await runtime.resolveModel({
      sessionSelection: { provider: "oauthbad", model: "unlisted" },
    }),
  ).toEqual({
    status: "invalid",
    reason:
      "ChatGPT Codex subscription requires its Codex Responses endpoint and account authorization",
    providerId: "oauthbad",
    modelId: "unlisted",
  })
  expect(
    await runtime.resolveModel({ sessionSelection: { provider: "oauthmismatch", model: "cedar" } }),
  ).toEqual({
    status: "invalid",
    reason:
      "ChatGPT Codex subscription requires its Codex Responses endpoint and account authorization",
    providerId: "oauthmismatch",
    modelId: "cedar",
  })
  await expect(
    runtime.probeModels("oauthbad", { protocol: "openai-completions" }),
  ).rejects.toThrow(
    "ChatGPT Codex subscription requires its Codex Responses endpoint and account authorization",
  )
  expect(tokenCalls).toEqual([])
  expect(factory.built).toEqual([])

  const { runtime: listRuntime, factory: listFactory } = await fixture({
    settings: {
      llm: {
        providers: {
          oauthlist: {
            displayName: "Listed",
            protocol: "openai-responses",
            oauthProvider: "openai-codex",
            oauthAccountId: "acct-bad",
            models: [{ id: "listed" }],
          },
        },
        defaultModel: { provider: "", model: "" },
      },
    },
    refs: {},
    factory: fakeClientFactory(),
    runtimeOptions: { codex },
  })
  expect(
    await listRuntime.resolveModel({ sessionSelection: { provider: "oauthlist", model: "cedar" } }),
  ).toEqual({
    status: "invalid",
    reason:
      "Codex subscription model is not in this account's current catalog. Refresh Coding Plans models.",
    providerId: "oauthlist",
    modelId: "cedar",
  })
  expect(tokenCalls).toEqual([])
  expect(listFactory.built).toEqual([])

  const codexWithModels = {
    ...codex,
    async models(accountId) {
      return [{ id: "listed", name: "From Account", contextWindow: 1200, accountId }]
    },
  }
  const { runtime: probeRuntime } = await fixture({
    settings: {
      llm: {
        providers: {
          oauthprobe: {
            displayName: "Probe",
            protocol: "openai-responses",
            oauthProvider: "openai-codex",
            oauthAccountId: "acct-bad",
            models: [{ id: "listed" }],
          },
        },
        defaultModel: { provider: "", model: "" },
      },
    },
    refs: {},
    runtimeOptions: { codex: codexWithModels },
  })
  expect(await probeRuntime.probeModels("oauthprobe")).toEqual([
    { id: "listed", name: "From Account", contextWindow: 1200, accountId: "acct-bad" },
  ])
  expect(tokenCalls).toEqual([])
})

it("refreshes modelWait and retry policy live per prepared request and honors template retry overrides", async () => {
  const factory = fakeClientFactory()
  const { runtime, settingsPath, credentialsPath, registry } = await fixture({
    settings: {
      llm: {
        providers: {
          live: {
            displayName: "Live",
            protocol: "openai-completions",
            baseURL: "https://live.example.test",
            apiKeyEnv: "LIVE_KEY",
            models: [{ id: "m" }],
          },
          templated: {
            displayName: "Templated",
            apiKeyEnv: "TEMPLATED_KEY",
            models: [{ id: "m" }],
          },
        },
        defaultModel: { provider: "live", model: "m" },
      },
    },
    refs: { LIVE_KEY: "live-secret", TEMPLATED_KEY: "template-secret" },
    factory,
    profiles: [
      {
        name: "templated",
        displayName: "Template",
        protocol: "openai-compatible",
        baseUrl: "https://template.example.test",
        retryPolicy: {
          mode: "always",
          backoff: { initialDelayMs: 10, maxDelayMs: 20, jitterRatio: 0 },
        },
      },
    ],
  })
  let liveWait = { firstResponseSeconds: 30, progressSeconds: 45 }
  let liveLimit = 2
  let waitReads = 0
  let limitReads = 0
  let abortOnRead
  const readModelWait = async () => {
    waitReads += 1
    if (abortOnRead) abortOnRead.abort()
    return liveWait
  }
  const readModelRetryLimit = async () => {
    limitReads += 1
    return liveLimit
  }
  const root2 = await scratch()
  const settings2 = join(root2, "settings.json")
  const credentials2 = join(root2, "credentials.json")
  await fsp.writeFile(settings2, await fsp.readFile(settingsPath))
  await fsp.writeFile(credentials2, await fsp.readFile(credentialsPath))
  const factory2 = fakeClientFactory()
  const registry2 = emptyRegistry({ profiles: registry.list() })
  const liveRuntime = createModelRuntime({
    configStore: createProviderConfig({ path: settings2 }),
    credentials: createCredentialStore(credentials2, { env: {}, warn: () => {} }),
    registry: registry2,
    buildClient: factory2.buildClient,
    readModelWait,
    readModelRetryLimit,
    modelWait: { firstResponseSeconds: 300, progressSeconds: 300 },
    modelRetryLimit: 5,
  })
  const state = await liveRuntime.resolveModel({})
  expect(state.status).toBe("ready")
  expect(waitReads).toBe(1)
  expect(limitReads).toBe(1)
  expect(factory2.built).toHaveLength(1)
  expect(factory2.built[0].profile.modelWait).toEqual({
    firstResponseMs: 30000,
    progressMs: 45000,
  })
  expect(factory2.built[0].profile.retryPolicy).toEqual({ mode: "normal", maxRetries: 2 })

  await state.binding.client.prepare({ messages: [], tools: [], systemPrompt: "" })
  expect(waitReads).toBe(2)
  expect(limitReads).toBe(2)
  expect(factory2.built).toHaveLength(1)
  expect(factory2.preparedCalls.at(-1).entry).toBe(factory2.built[0])

  liveWait = { firstResponseSeconds: 60, progressSeconds: 45 }
  await state.binding.client.prepare({ messages: [], tools: [], systemPrompt: "" })
  expect(factory2.built).toHaveLength(2)
  expect(factory2.built[1].profile.modelWait).toEqual({
    firstResponseMs: 60000,
    progressMs: 45000,
  })
  expect(factory2.built[1].profile.retryPolicy).toEqual({ mode: "normal", maxRetries: 2 })
  expect(factory2.preparedCalls.at(-1).entry).toBe(factory2.built[1])
  expect(factory2.built[1].profile.executionIdentity).toEqual(
    factory2.built[0].profile.executionIdentity,
  )
  expect(state.binding.client.executionIdentity).toEqual(
    factory2.built[0].profile.executionIdentity,
  )

  liveLimit = 3
  await state.binding.client.prepare({ messages: [], tools: [], systemPrompt: "" })
  expect(factory2.built).toHaveLength(3)
  expect(factory2.built[2].profile.retryPolicy).toEqual({ mode: "normal", maxRetries: 3 })
  expect(factory2.built[2].profile.modelWait).toEqual({
    firstResponseMs: 60000,
    progressMs: 45000,
  })

  liveWait = { firstResponseSeconds: 70, progressSeconds: 80 }
  liveLimit = 4
  await state.binding.client.prepare({ messages: [], tools: [], systemPrompt: "" })
  expect(factory2.built).toHaveLength(4)
  expect(factory2.built[3].profile.modelWait).toEqual({
    firstResponseMs: 70000,
    progressMs: 80000,
  })
  expect(factory2.built[3].profile.retryPolicy).toEqual({ mode: "normal", maxRetries: 4 })

  // Pre-aborted and aborted-during-read requests never build or prepare a client.
  const builtBeforeAbort = factory2.built.length
  const preparedBeforeAbort = factory2.preparedCalls.length
  const controller = new AbortController()
  controller.abort()
  await expect(
    state.binding.client.prepare({ messages: [], tools: [], systemPrompt: "", signal: controller.signal }),
  ).rejects.toMatchObject({ name: "AbortError" })
  expect(factory2.built).toHaveLength(builtBeforeAbort)
  expect(factory2.preparedCalls).toHaveLength(preparedBeforeAbort)
  const controller2 = new AbortController()
  abortOnRead = controller2
  await expect(
    state.binding.client.prepare({ messages: [], tools: [], systemPrompt: "", signal: controller2.signal }),
  ).rejects.toMatchObject({ name: "AbortError" })
  abortOnRead = undefined
  expect(factory2.built).toHaveLength(builtBeforeAbort)
  expect(factory2.preparedCalls).toHaveLength(preparedBeforeAbort)

  // A template retryPolicy wins over the live retry limit; wait changes still rebuild.
  limitReads = 0
  waitReads = 0
  const templateState = await liveRuntime.resolveModel({
    sessionSelection: { provider: "templated", model: "m" },
  })
  expect(templateState.status).toBe("ready")
  const templateEntry = factory2.built.at(-1)
  expect(templateEntry.profile.retryPolicy).toEqual({
    mode: "always",
    backoff: { initialDelayMs: 10, maxDelayMs: 20, jitterRatio: 0 },
  })
  const limitsBeforeTemplatePrepare = limitReads
  const builtBeforeTemplate = factory2.built.length - 1
  liveWait = { firstResponseSeconds: 90, progressSeconds: 90 }
  await templateState.binding.client.prepare({ messages: [], tools: [], systemPrompt: "" })
  expect(limitReads).toBe(limitsBeforeTemplatePrepare)
  expect(factory2.built).toHaveLength(builtBeforeTemplate + 2)
  expect(factory2.built.at(-1).profile.retryPolicy).toEqual({
    mode: "always",
    backoff: { initialDelayMs: 10, maxDelayMs: 20, jitterRatio: 0 },
  })
  expect(factory2.built.at(-1).profile.modelWait).toEqual({
    firstResponseMs: 90000,
    progressMs: 90000,
  })
})

it("returns invalid state when the injected client builder throws and uses registry.buildClient when supplied", async () => {
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  await fsp.writeFile(settingsPath, JSON.stringify(alphaSettings()))
  await fsp.writeFile(credentialsPath, JSON.stringify({ refs: { ALPHA_KEY: "key" } }))
  const throwing = createModelRuntime({
    configStore: createProviderConfig({ path: settingsPath }),
    credentials: createCredentialStore(credentialsPath, { env: {} }),
    registry: emptyRegistry(),
    buildClient() {
      throw new Error("factory exploded")
    },
  })
  expect(await throwing.resolveModel({})).toEqual({
    status: "invalid",
    reason: 'Failed to build model "alpha:deepseek-flash": factory exploded',
    providerId: "alpha",
    modelId: "deepseek-flash",
  })
  const factory = fakeClientFactory()
  const fromRegistry = createModelRuntime({
    configStore: createProviderConfig({ path: settingsPath }),
    credentials: createCredentialStore(credentialsPath, { env: {} }),
    registry: emptyRegistry({ buildClient: factory.buildClient }),
  })
  const ready = await fromRegistry.resolveModel({})
  expect(ready.status).toBe("ready")
  expect(factory.built).toHaveLength(1)
  expect(() =>
    createModelRuntime({
      configStore: createProviderConfig({ path: settingsPath }),
      credentials: createCredentialStore(credentialsPath, { env: {} }),
      registry: emptyRegistry(),
    }),
  ).toThrow("createModelRuntime requires buildClient or registry.buildClient")
  expect(() => createModelRuntime()).toThrow("createModelRuntime requires an options object")
  expect(() => createModelRuntime({})).toThrow("configStore with readObserved and setLlm")
  expect(() =>
    createModelRuntime({ configStore: {}, credentials: {}, registry: {} }),
  ).toThrow("configStore with readObserved and setLlm")
})

it("provides an honest neutral-only prepared fallback for stream-only injected clients", async () => {
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  await fsp.writeFile(settingsPath, JSON.stringify({
    llm: {
      providers: {
        simple: {
          displayName: "Simple",
          protocol: "openai-completions",
          baseURL: "https://simple.example.test",
          apiKeyEnv: "SIMPLE_KEY",
          models: [{ id: "m" }],
        },
      },
      defaultModel: { provider: "simple", model: "m" },
    },
  }))
  await fsp.writeFile(credentialsPath, JSON.stringify({ refs: { SIMPLE_KEY: "simple-secret" } }))
  const streamedRequests = []
  const client = {
    async *stream(request) {
      streamedRequests.push(request)
      yield { type: "text/chunk", text: "fallback-ok" }
      yield { type: "end" }
    },
  }
  const runtime = createModelRuntime({
    configStore: createProviderConfig({ path: settingsPath }),
    credentials: createCredentialStore(credentialsPath, { env: {} }),
    registry: emptyRegistry(),
    buildClient() {
      return client
    },
  })
  const state = await runtime.resolveModel({})
  expect(state.status).toBe("ready")
  expect(typeof state.binding.client.prepare).toBe("function")
  const signal = new AbortController().signal
  const prepared = await state.binding.client.prepare({
    messages: [{ role: "user", content: "hello" }],
    maxOutputTokens: 50,
    signal,
  })
  expect(prepared.measurement.input).toMatchObject({
    version: 1,
    protocol: "custom",
    modelId: "unknown",
    coverage: "neutral-only",
    uncertainties: ["custom-client-projection-unavailable"],
  })
  expect(prepared.validation).toEqual({
    version: 1,
    route: "custom",
    contract: "neutral-only-v1",
    status: "partial",
    coverage: "neutral-only",
    native: "unverified",
    issues: [],
    gaps: ["custom-client"],
    omittedIssueCount: 0,
  })
  expect(prepared.measurement.output).toEqual({
    capSupport: "unknown",
    configuredCap: 50,
    minimumCap: 1,
    source: "request",
  })
  expect(prepared.measurement.packet).toMatchObject({ sizeKind: "neutral-envelope-estimate" })
  expect(streamedRequests).toEqual([])
  const capped = prepared.withOutputCap(128)
  const events = []
  for await (const event of capped.stream()) events.push(event)
  expect(events).toEqual([
    { type: "text/chunk", text: "fallback-ok" },
    { type: "end" },
  ])
  expect(streamedRequests).toHaveLength(1)
  expect(streamedRequests[0]).toMatchObject({
    messages: [{ role: "user", content: "hello" }],
    maxOutputTokens: 128,
  })
  expect(streamedRequests[0].signal).toBe(signal)
  expect(streamedRequests[0]).not.toBe(prepared)
  expect(() => prepared.withOutputCap(0)).toThrow(
    "Prepared output cap is below the adapter minimum or is not a positive safe integer",
  )
  const streamed = []
  for await (const event of state.binding.client.stream({ messages: [], maxOutputTokens: 60 })) {
    streamed.push(event)
  }
  expect(streamed.map((event) => event.type)).toEqual(["text/chunk", "end"])
  expect(streamedRequests.at(-1).maxOutputTokens).toBe(60)
})

it("changes fingerprints with promptCache/usageInStream and keeps complete metadata deterministic", async () => {
  const settings = alphaSettings()
  const { runtime } = await fixture({ settings, refs: { ALPHA_KEY: "key", GEM_KEY: "gem" } })
  const base = await runtime.resolveModel({})
  expect(base.binding.contextMetadata.identityCoverage).toBe("complete")
  const fingerprint = base.binding.contextMetadata.bindingConfigFingerprint
  expect(fingerprint).toMatch(/^[0-9a-f]{64}$/)
  expect((await runtime.resolveModel({})).binding.contextMetadata.bindingConfigFingerprint).toBe(
    fingerprint,
  )
  await runtime.patchProvider("alpha", { promptCache: { mode: "off" } })
  const off = await runtime.resolveModel({})
  expect(off.binding.contextMetadata.bindingConfigFingerprint).not.toBe(fingerprint)
  expect(off.binding.budgetBinding.generation).toEqual(base.binding.budgetBinding.generation)
  await runtime.patchProvider("alpha", { promptCache: { mode: "automatic", retention: "1h" } })
  expect((await runtime.resolveModel({})).binding.contextMetadata.bindingConfigFingerprint).toBe(
    fingerprint,
  )
  await runtime.patchProvider("alpha", {
    promptCache: { mode: "automatic", retention: "1h" },
  })
  const withoutUsage = await runtime.resolveModel({})
  expect(withoutUsage.binding.contextMetadata.bindingConfigFingerprint).toBe(fingerprint)
  const alphaProvider = {
    displayName: "Alpha",
    protocol: "openai-completions",
    baseURL: "https://alpha.example.test",
    apiKeyEnv: "ALPHA_KEY",
    catalog: "deepseek",
    maxTokensField: "max_completion_tokens",
    usageInStream: true,
    promptCache: { mode: "automatic", retention: "1h" },
    models: [
      {
        id: "deepseek-flash",
        name: "Flash",
        contextWindow: 65536,
        maxTokens: 4096,
        inputModalities: ["text", "image"],
      },
    ],
  }
  await runtime.upsertProvider("alpha", alphaProvider)
  const toggled = await runtime.resolveModel({})
  expect(toggled.binding.contextMetadata.bindingConfigFingerprint).not.toBe(fingerprint)
  await runtime.upsertProvider("alpha", { ...alphaProvider, usageInStream: false })
  const restored = await runtime.resolveModel({})
  expect(restored.binding.contextMetadata.bindingConfigFingerprint).toBe(fingerprint)
  await runtime.patchProvider("alpha", { promptCache: { mode: "automatic", retention: "5m" } })
  const retentionChanged = await runtime.resolveModel({})
  expect(retentionChanged.binding.contextMetadata.bindingConfigFingerprint).not.toBe(fingerprint)
  await runtime.upsertProvider("alpha", {
    displayName: "Alpha",
    protocol: "openai-completions",
    baseURL: "https://alpha.example.test",
    apiKeyEnv: "ALPHA_KEY",
    catalog: "deepseek",
    maxTokensField: "max_completion_tokens",
    usageInStream: false,
    promptCache: { mode: "automatic", retention: "1h" },
    models: [
      {
        id: "deepseek-flash",
        name: "Flash",
        contextWindow: 65536,
        maxTokens: 4096,
        inputModalities: ["text", "image"],
      },
    ],
  })
  expect((await runtime.resolveModel({})).binding.contextMetadata.bindingConfigFingerprint).toBe(
    fingerprint,
  )
})

it("probes without writing and discovers models with existing-row precedence, memoization and invalidation", async () => {
  const probeCalls = []
  let probeResult = [
    { id: "m1", name: "Probe Name", contextWindow: 999 },
    { id: "m3", name: "Three", contextWindow: 3000 },
  ]
  const settings = {
    llm: {
      providers: {
        disc: {
          displayName: "Disc",
          protocol: "openai-completions",
          baseURL: "https://disc.example.test",
          apiKeyEnv: "DISC_KEY",
          headers: { "x-probe": "yes" },
          models: [{ id: "m1", name: "Manual", contextWindow: 8192 }],
        },
        empty: {
          displayName: "Empty",
          protocol: "openai-completions",
          baseURL: "https://empty.example.test",
          apiKeyEnv: "DISC_KEY",
          models: [{ id: "e1" }],
        },
        bedrock: { displayName: "Bedrock", protocol: "bedrock", models: [{ id: "b1" }] },
        noproto: {
          displayName: "No Protocol",
          baseURL: "https://noproto.example.test",
          apiKeyEnv: "DISC_KEY",
        },
        nokey: {
          displayName: "No Key",
          protocol: "openai-completions",
          baseURL: "https://nokey.example.test",
        },
      },
      defaultModel: { provider: "", model: "" },
    },
  }
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  await fsp.writeFile(settingsPath, JSON.stringify(settings, null, 2))
  await fsp.writeFile(credentialsPath, JSON.stringify({ refs: { DISC_KEY: "disc-secret" } }))
  const registry = {
    list: () => [],
    get: () => undefined,
    async probeModels(id, request) {
      probeCalls.push({ id, request })
      return probeResult
    },
  }
  const runtime = createModelRuntime({
    configStore: createProviderConfig({ path: settingsPath }),
    credentials: createCredentialStore(credentialsPath, { env: {}, warn: () => {} }),
    registry,
    buildClient: fakeClientFactory().buildClient,
  })
  const revision = async () =>
    (await createProviderConfig({ path: settingsPath }).readObserved()).snapshot.revision
  const before = await revision()
  const probed = await runtime.probeModels("disc")
  expect(probed).toEqual(probeResult)
  expect(probed).not.toBe(probeResult)
  expect(probeCalls).toEqual([
    {
      id: "disc",
      request: {
        baseURL: "https://disc.example.test",
        apiKey: "disc-secret",
        protocol: "openai-completions",
        headers: { "x-probe": "yes" },
      },
    },
  ])
  expect(await revision()).toBe(before)
  probeResult = [{ id: "override", protocol: "gemini" }]
  await runtime.probeModels("disc", { protocol: "gemini" })
  expect(probeCalls.at(-1).request).toMatchObject({ protocol: "gemini" })
  probeResult = [
    { id: "m1", name: "Probe Name", contextWindow: 999 },
    { id: "m3", name: "Three", contextWindow: 3000 },
  ]
  const controller = new AbortController()
  await expect(
    runtime.probeModels("disc", { signal: controller.signal }),
  ).resolves.toHaveLength(2)
  expect(probeCalls.at(-1).request.signal).toBe(controller.signal)
  controller.abort()
  await expect(runtime.probeModels("disc", { signal: controller.signal })).rejects.toMatchObject({
    name: "AbortError",
  })
  expect(await revision()).toBe(before)

  await expect(runtime.probeModels("bedrock")).rejects.toThrow(
    "Discovery is not available for this provider; add a model ID manually.",
  )
  await expect(runtime.probeModels("noproto")).rejects.toThrow(
    'provider "noproto" declares no protocol, so its models cannot be discovered; set one with: i-harness provider set noproto --protocol <one of: openai-completions | openai-responses | anthropic-messages | gemini | bedrock>',
  )
  await expect(runtime.probeModels("nokey")).rejects.toThrow(
    'No API key configured for provider "nokey"',
  )
  await expect(runtime.probeModels("ghost")).rejects.toThrow(
    'provider "ghost" is not configured',
  )
  await expect(runtime.probeModels(" ")).rejects.toThrow("provider id is required")
  probeCalls.length = 0
  const merged = await runtime.discoverModels("disc")
  expect(probeCalls).toHaveLength(1)
  expect(merged).toEqual([
    { id: "m1", name: "Manual", contextWindow: 8192 },
    { id: "m3", name: "Three", contextWindow: 3000 },
  ])
  expect(await revision()).toBe(before + 1)
  const stored = await readJson(settingsPath)
  expect(stored.llm.providers.disc.models).toEqual(merged)
  const cached = await runtime.discoverModels("disc")
  expect(probeCalls).toHaveLength(1)
  expect(await revision()).toBe(before + 1)
  expect(cached).toEqual(merged)
  cached[0].name = "mutated-copy"
  expect((await runtime.discoverModels("disc"))[0].name).toBe("Manual")
  const forced = await runtime.discoverModels("disc", { force: true })
  expect(probeCalls).toHaveLength(2)
  expect(forced).toEqual(merged)
  expect(await revision()).toBe(before + 2)
  await runtime.patchProvider("disc", { displayName: "Disc Renamed" })
  const afterPatch = await runtime.discoverModels("disc")
  expect(probeCalls).toHaveLength(3)
  expect(afterPatch).toEqual(merged)
  probeCalls.length = 0
  probeResult = []
  const revisionBeforeEmpty = await revision()
  expect(await runtime.discoverModels("empty")).toEqual([{ id: "e1" }])
  expect(await revision()).toBe(revisionBeforeEmpty)
  expect(probeCalls).toHaveLength(1)
  expect(await runtime.discoverModels("empty")).toEqual([{ id: "e1" }])
  expect(probeCalls).toHaveLength(1)

  const noProbe = createModelRuntime({
    configStore: createProviderConfig({ path: settingsPath }),
    credentials: createCredentialStore(credentialsPath, { env: {}, warn: () => {} }),
    registry: emptyRegistry(),
    buildClient: fakeClientFactory().buildClient,
  })
  await expect(noProbe.probeModels("disc")).rejects.toThrow(
    'No model probe available for provider "disc"',
  )
})

it("uses only the injected in-memory store and credentials for a pure engine without touching disk", async () => {
  const store = memoryConfigStore({
    providers: {
      mem: {
        displayName: "Memory",
        protocol: "openai-completions",
        baseURL: "https://mem.example.test",
        models: [{ id: "m", contextWindow: 4096 }],
      },
    },
    defaultModel: { provider: "mem", model: "m" },
  })
  const credentials = memoryCredentials({}, {})
  const factory = fakeClientFactory()
  const runtime = createModelRuntime({
    configStore: store,
    credentials,
    registry: emptyRegistry(),
    buildClient: factory.buildClient,
  })
  expect(await runtime.resolveModel({})).toEqual({
    status: "unconfigured",
    reason: 'No API key configured for provider "mem"',
  })
  await runtime.setApiKey("mem", "memory-secret")
  expect(credentials.refs.MEM_API_KEY).toBe("memory-secret")
  expect(store.readCount).toBeGreaterThanOrEqual(2)
  const state = await runtime.resolveModel({})
  expect(state.status).toBe("ready")
  expect(state.binding.client.executionIdentity).toBe(factory.built[0].profile.executionIdentity)
  const rows = await runtime.directory()
  expect(rows[0].auth).toEqual({ configured: true, source: "file", writable: true })
  expect(JSON.stringify(rows)).not.toContain("memory-secret")
  const brokenFactory = fakeClientFactory()
  const broken = createModelRuntime({
    configStore: store,
    credentials,
    registry: emptyRegistry(),
    buildClient: brokenFactory.buildClient,
    modelWait: { firstResponseSeconds: 12, progressSeconds: 12 },
    modelRetryLimit: 999,
  })
  expect((await broken.resolveModel({})).status).toBe("ready")
  expect(brokenFactory.built[0].profile.modelWait).toEqual({
    firstResponseMs: 300000,
    progressMs: 300000,
  })
  expect(brokenFactory.built[0].profile.retryPolicy).toEqual({ mode: "normal", maxRetries: 5 })
})

it("stream-only fallback composes and isolates request/control callbacks, forwards confirmation only, and counts inline image bytes", async () => {
  const factory = fakeClientFactory({ withPrepare: false })
  const { runtime } = await fixture({
    settings: alphaSettings(),
    refs: { ALPHA_KEY: "api-key-secret" },
    factory,
  })
  const state = await runtime.resolveModel({})
  expect(state.status).toBe("ready")
  const calls = []
  const request = {
    systemPrompt: "system",
    messages: [
      {
        role: "user",
        content: [
          { type: "image", image: { dataBase64: Buffer.from([1, 2, 3, 4]).toString("base64") } },
        ],
      },
    ],
    validateBeforeTransport: () => calls.push("request-validate"),
    onTransportIssue: () => {
      calls.push("request-issue")
      throw new Error("liveness observer must not refuse")
    },
    confirmExecution: () => calls.push("request-confirm"),
  }
  const prepared = await state.binding.client.prepare(request)
  expect(prepared.validation).toMatchObject({ route: "custom", coverage: "neutral-only", status: "partial" })
  expect(prepared.measurement.packet).toEqual({
    sizeKind: "neutral-envelope-estimate",
    inlineBinaryBytes: 4,
    cacheMetadataBytes: 0,
    signatureBytes: 0,
  })
  const control = {
    retryBudget: { retriesUsed: 1, maxRetries: 2 },
    validateBeforeTransport: () => calls.push("control-validate"),
    onTransportIssue: () => {
      calls.push("control-issue")
      throw new Error("second liveness observer is isolated too")
    },
    confirmExecution: () => calls.push("control-confirm"),
  }
  for await (const _event of prepared.stream(control)) {
    /* fake stream yields no events */
  }
  expect(calls).toEqual(["request-validate", "control-validate", "request-issue", "control-issue"])
  const raw = factory.streamCalls[0].request
  expect(raw.validateBeforeTransport).toBeUndefined()
  expect(raw).not.toHaveProperty("retryBudget")
  expect(raw.onTransportIssue).toBeUndefined()
  expect(typeof raw.confirmExecution).toBe("function")
  raw.confirmExecution({ approved: true })
  expect(calls).toEqual([
    "request-validate",
    "control-validate",
    "request-issue",
    "control-issue",
    "request-confirm",
    "control-confirm",
  ])

  const cyclicMessage = {
    role: "user",
    content: [
      { type: "image", image: { dataBase64: Buffer.from([9, 8, 7]).toString("base64") } },
    ],
  }
  cyclicMessage.self = cyclicMessage
  const cyclic = await state.binding.client.prepare({ messages: [cyclicMessage], tools: [], systemPrompt: "" })
  expect(cyclic.measurement.packet.inlineBinaryBytes).toBe(3)
  for await (const _event of cyclic.stream()) {
    /* cyclic non-JSON test doubles still terminate with a conservative estimate */
  }
  expect(factory.streamCalls).toHaveLength(2)

  const failing = await state.binding.client.prepare({
    messages: [],
    tools: [],
    systemPrompt: "",
    onTransportIssue: () => {
      throw new Error("a lone observer still cannot alter execution")
    },
  })
  for await (const _event of failing.stream()) {
    /* observer failure is swallowed */
  }
  expect(factory.streamCalls).toHaveLength(3)
})

