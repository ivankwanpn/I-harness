import { join } from "node:path"
import { expect, it } from "vitest"
import { createCredentialStore } from "@ih-neo/credential-refs"
import { createProviderConfig } from "@ih-neo/provider-config"
import {
  createModelRuntime,
  normalizeModelWait,
  normalizeModelRetryLimit,
  providerApiKeyRef,
  credentialSlot,
  resolveModelCard,
  resolveModelCatalogProvenance,
  listModelCatalogFamily,
  resolveEffectiveModelContextEvidence,
  resolveModelContext,
  describeRouteBudgetCapability,
  validatePromptCacheConfig,
} from "@ih-neo/model-runtime"
import { emptyRegistry, fakeClientFactory, scratch } from "./helpers.mjs"

function fixtureSettings() {
  return {
    customTop: { keep: true },
    llm: {
      futureLlm: "keep",
      providers: {
        alpha: {
          displayName: "Alpha",
          protocol: "openai-completions",
          baseURL: "https://alpha.example.test/v1",
          apiKeyEnv: "ALPHA_KEY",
          catalog: "deepseek",
          maxTokensField: "max_completion_tokens",
          usageInStream: false,
          inputModalities: ["text", "image"],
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
          futureProvider: { keep: true },
        },
        bare: {
          displayName: "Bare",
          protocol: "openai-responses",
          baseURL: "https://bare.example.test",
        },
        legacyShared: {
          displayName: "Canonical Shared",
          baseURL: "https://canonical-shared.example.test",
          protocol: "openai-responses",
        },
        oauth: {
          displayName: "Codex",
          protocol: "openai-responses",
          oauthProvider: "openai-codex",
          oauthAccountId: "acct-1",
          models: [{ id: "cedar", contextWindow: 1000 }],
        },
      },
      defaultModel: { provider: "alpha", model: "deepseek-flash", reasoningEffort: "high" },
      videoAudio: { provider: "alpha", model: "deepseek-flash" },
    },
    tui: {
      providers: {
        activeProviderId: "legacyOne",
        providers: {
          legacyOne: {
            baseUrl: "https://legacy-one.example.test/v1/",
            name: "Legacy One",
            apiKeyRef: "LEGACY_ONE_KEY",
            protocol: "openai-compatible",
            futureRow: "keep",
          },
          legacyShared: {
            baseUrl: "https://legacy-shared.example.test/v1",
            name: "Legacy Shared",
            apiKeyRef: "LEGACY_SHARED_KEY",
            protocol: "anthropic",
          },
        },
      },
    },
    _revision: { llm: 2, onboarding: 1 },
  }
}

it("builds a safe directory from templates, canonical config and legacy TUI fallback", async () => {
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  const comment = "// keep this provider comment"
  await import("node:fs/promises").then((fs) =>
    fs.writeFile(settingsPath, comment + "\n" + JSON.stringify(fixtureSettings(), null, 2) + "\n"),
  )
  await import("node:fs/promises").then((fs) =>
    fs.writeFile(
      credentialsPath,
      JSON.stringify({
        refs: {
          LEGACY_ONE_KEY: "file-legacy-secret",
          GATEWAY_KEY: "file-gateway-secret",
        },
      }),
    ),
  )
  const registry = emptyRegistry({
    profiles: [
      {
        name: "gateway",
        displayName: "Template Gateway",
        protocol: "openai-compatible",
        baseUrl: "https://template.example.test",
        apiKeyEnv: "GATEWAY_KEY",
        models: ["template-only", "alpha-model"],
        defaultModel: "template-only",
        headers: { "x-template": "yes" },
        inputModalities: ["text", "image"],
        promptCache: { mode: "off" },
        maxTokensField: "max_tokens",
        usageInStream: true,
      },
      {
        name: "bedrock",
        displayName: "Amazon Bedrock",
        protocol: "bedrock",
        models: ["anthropic.claude-3-5-sonnet-20241022"],
      },
    ],
  })
  const codexCalls = []
  const codex = {
    async state() {
      codexCalls.push("state")
      return { accountId: "acct-1", status: "connected" }
    },
    async token() {
      throw new Error("directory must not resolve a token")
    },
  }
  const factory = fakeClientFactory()
  const runtime = createModelRuntime({
    configStore: createProviderConfig({ path: settingsPath }),
    credentials: createCredentialStore(credentialsPath, {
      env: { ALPHA_KEY: "env-alpha-secret" },
      warn: () => {},
    }),
    codex,
    registry,
    buildClient: factory.buildClient,
  })
  const rows = await runtime.directory()
  const byId = Object.fromEntries(rows.map((row) => [row.id, row]))
  expect(Object.keys(byId)).toEqual([
    "gateway",
    "bedrock",
    "legacyOne",
    "legacyShared",
    "alpha",
    "bare",
    "oauth",
  ])
  expect(codexCalls).toEqual(["state"])
  expect(factory.built).toEqual([])

  expect(byId.alpha).toEqual({
    id: "alpha",
    displayName: "Alpha",
    protocol: "openai-completions",
    baseURL: "https://alpha.example.test",
    apiKeyEnv: "ALPHA_KEY",
    configured: true,
    auth: { configured: true, source: "env", writable: false },
    models: [
      {
        id: "deepseek-flash",
        name: "Flash",
        contextWindow: 65536,
        maxTokens: 4096,
        inputModalities: ["text", "image"],
      },
    ],
    selectedDefaultModel: "deepseek-flash",
    selectedDefaultReasoningEffort: "high",
    videoAudioModel: "deepseek-flash",
    discovery: "available",
    cardFamily: "deepseek",
    catalog: "deepseek",
    promptCache: { mode: "automatic", retention: "1h" },
  })

  expect(byId.legacyOne).toMatchObject({
    id: "legacyOne",
    displayName: "Legacy One",
    protocol: "openai-completions",
    baseURL: "https://legacy-one.example.test",
    apiKeyEnv: "LEGACY_ONE_KEY",
    configured: true,
    auth: { configured: true, source: "file", writable: true },
    models: [],
    discovery: "available",
    cardFamily: "legacyOne",
  })
  expect(byId.legacyOne).not.toHaveProperty("selectedDefaultModel")
  expect(byId.legacyShared).toMatchObject({
    id: "legacyShared",
    displayName: "Canonical Shared",
    protocol: "openai-responses",
    baseURL: "https://canonical-shared.example.test",
    apiKeyEnv: "LEGACY_SHARED_KEY",
    configured: true,
    auth: { configured: false, source: "file", writable: true },
    models: [],
  })
  expect(byId.bare).toMatchObject({
    id: "bare",
    displayName: "Bare",
    protocol: "openai-responses",
    baseURL: "https://bare.example.test",
    configured: true,
    auth: { configured: false, writable: true },
    models: [],
  })
  expect(byId.bare).not.toHaveProperty("apiKeyEnv")
  expect(byId.oauth).toMatchObject({
    id: "oauth",
    displayName: "Codex",
    protocol: "openai-responses",
    oauthProvider: "openai-codex",
    oauthAccountId: "acct-1",
    configured: true,
    auth: { configured: true, source: "oauth", writable: false },
    models: [{ id: "cedar", contextWindow: 1000, protocol: "openai-responses" }],
    cardFamily: "oauth",
  })
  expect(byId.gateway).toMatchObject({
    id: "gateway",
    displayName: "Template Gateway",
    protocol: "openai-completions",
    baseURL: "https://template.example.test",
    apiKeyEnv: "GATEWAY_KEY",
    configured: false,
    auth: { configured: true, source: "file", writable: true },
    models: [
      { id: "template-only", inputModalities: ["text", "image"] },
      { id: "alpha-model", inputModalities: ["text", "image"] },
    ],
    defaultModel: "template-only",
    discovery: "available",
    cardFamily: "gateway",
    promptCache: { mode: "off" },
  })
  expect(byId.gateway).not.toHaveProperty("headers")
  expect(byId.bedrock).toMatchObject({
    id: "bedrock",
    displayName: "Amazon Bedrock",
    protocol: "bedrock",
    configured: false,
    auth: { configured: true, source: "ambient", writable: false },
    models: [{ id: "anthropic.claude-3-5-sonnet-20241022" }],
    discovery: "manual-only",
    cardFamily: "bedrock",
  })

  const serialized = JSON.stringify(rows)
  for (const secret of ["env-alpha-secret", "file-legacy-secret", "file-gateway-secret"]) {
    expect(serialized).not.toContain(secret)
  }
  expect(serialized).not.toContain("futureProvider")
  expect(serialized).not.toContain("futureRow")

  const text = await import("node:fs/promises").then((fs) => fs.readFile(settingsPath, "utf8"))
  expect(text).toContain(comment)
  expect(text).toContain("futureProvider")
})

it("uses the canonical default only for directory selection and keeps legacy activeProviderId as the effective provider fallback", async () => {
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  await import("node:fs/promises").then((fs) =>
    fs.writeFile(
      settingsPath,
      JSON.stringify({
        llm: { providers: {}, defaultModel: { provider: "", model: "" } },
        tui: {
          providers: {
            activeProviderId: "legacyOnly",
            providers: {
              legacyOnly: {
                baseUrl: "https://legacy.example.test",
                name: "Legacy Only",
                protocol: "openai-compatible",
                apiKeyRef: "LEGACY_ONLY_KEY",
              },
            },
          },
        },
      }),
    ),
  )
  await import("node:fs/promises").then((fs) =>
    fs.writeFile(credentialsPath, JSON.stringify({ refs: { LEGACY_ONLY_KEY: "legacy-secret" } })),
  )
  const factory = fakeClientFactory()
  const runtime = createModelRuntime({
    configStore: createProviderConfig({ path: settingsPath }),
    credentials: createCredentialStore(credentialsPath, { env: {}, warn: () => {} }),
    registry: emptyRegistry(),
    buildClient: factory.buildClient,
  })
  const rows = await runtime.directory()
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({
    id: "legacyOnly",
    configured: true,
    auth: { configured: true, source: "file", writable: true },
  })
  expect(rows[0]).not.toHaveProperty("selectedDefaultModel")
  expect(await runtime.resolveModel({})).toEqual({
    status: "unconfigured",
    reason: "No model configured",
  })
  expect(await runtime.resolveModel({ override: "legacyOnly:any-model" })).toMatchObject({
    status: "ready",
    binding: {
      providerId: "legacyOnly",
      modelId: "any-model",
      protocol: "openai-compatible",
      label: "Legacy Only · any-model",
    },
  })
})

it("resolves the owned model-card catalog, its aliases, provenance and numeric evidence precedence", () => {
  expect(resolveModelCard("deepseek", "deepseek-flash")).toEqual({
    contextWindow: 1048576,
    maxOutputTokens: 384000,
  })
  expect(resolveModelCard("deepseek", "deepseek-v4-flash")).toEqual(
    resolveModelCard("deepseek", "deepseek-flash"),
  )
  expect(resolveModelCard("deepseek", "deepseek-v4-flash-vision-exp")).toEqual(
    resolveModelCard("deepseek", "deepseek-flash"),
  )
  expect(resolveModelCard("missing", "deepseek-flash")).toBeUndefined()
  expect(resolveModelCard("gemini", "gemini-1.5-pro")).toEqual({
    contextWindow: 2097152,
    maxOutputTokens: 8192,
  })
  expect(resolveModelCatalogProvenance()).toMatchObject({ generatedAt: "2026-09-19" })
  expect(resolveModelCatalogProvenance().families.map((entry) => entry.family)).toEqual([
    "deepseek",
    "gemini",
    "bedrock",
  ])
  expect(listModelCatalogFamily("deepseek")[0]).toMatchObject({
    modelId: "deepseek-flash",
    aliases: ["deepseek-v4-flash", "deepseek-v4-flash-vision-exp"],
  })
  expect(listModelCatalogFamily("unknown")).toEqual([])

  const profile = {
    name: "route-name",
    catalog: "deepseek",
    displayName: "Route",
    protocol: "openai-compatible",
    contextWindow: 1000,
    maxContextWindow: 2000,
    modelContexts: { "deepseek-flash": { contextWindow: 5000, maxContextWindow: 6000 } },
  }
  expect(resolveModelContext(profile, "deepseek-flash")).toEqual({
    contextWindow: 5000,
    maxContextWindow: 6000,
  })
  expect(resolveModelContext(profile, "other")).toEqual({
    contextWindow: 1000,
    maxContextWindow: 2000,
  })
  expect(resolveModelContext({ name: "x", displayName: "X", protocol: "gemini" }, "m")).toEqual({})

  expect(
    resolveEffectiveModelContextEvidence({ profile, modelId: "deepseek-flash" }),
  ).toEqual({
    contextWindow: 5000,
    maxContextWindow: 6000,
    limits: {
      contextTokens: { value: 5000, origin: "profile-model", sourceId: "profile-model-v1" },
      contextCeilingTokens: {
        value: 6000,
        origin: "profile-model",
        sourceId: "profile-model-v1",
      },
      outputTokens: {
        value: 384000,
        origin: "catalog",
        sourceId: "catalog:deepseek:2026-09-19",
      },
    },
    generation: { origin: "legacy-catalog-default" },
  })
  expect(
    resolveEffectiveModelContextEvidence({
      profile,
      modelId: "deepseek-flash",
      userModel: {
        contextWindow: 7000,
        inputTokenLimit: 6500,
        outputTokenLimit: 3000,
        maxTokens: 2048,
      },
    }),
  ).toEqual({
    contextWindow: 7000,
    maxContextWindow: 6000,
    maxOutputTokens: 2048,
    limits: {
      contextTokens: {
        value: 7000,
        origin: "configured-model-row",
        sourceId: "settings-model-row-v1",
      },
      contextCeilingTokens: {
        value: 6000,
        origin: "profile-model",
        sourceId: "profile-model-v1",
      },
      inputTokens: {
        value: 6500,
        origin: "configured-model-row",
        sourceId: "settings-model-row-v1",
      },
      outputTokens: {
        value: 3000,
        origin: "configured-model-row",
        sourceId: "settings-model-row-v1",
      },
    },
    generation: {
      origin: "configured",
      outputCap: {
        value: 2048,
        origin: "configured-model-row",
        sourceId: "settings-model-row-v1",
      },
    },
  })
  expect(
    resolveEffectiveModelContextEvidence({
      profile: { name: "unknown", displayName: "Unknown", protocol: "gemini" },
      modelId: "no-card",
    }),
  ).toBeUndefined()
  expect(() =>
    resolveEffectiveModelContextEvidence({
      profile,
      modelId: "deepseek-flash",
      userModel: { contextWindow: 0 },
    }),
  ).toThrow("model budget evidence must be a positive safe integer")
  expect(() =>
    resolveEffectiveModelContextEvidence({
      profile,
      modelId: "deepseek-flash",
      userModel: { maxTokens: 1.5 },
    }),
  ).toThrow("model budget evidence must be a positive safe integer")
})

it("keeps route-budget capability, prompt-cache validation, wait normalization and credential slot naming exact", () => {
  expect(describeRouteBudgetCapability({ protocol: "openai-compatible" })).toEqual({
    version: 1,
    route: "openai-compatible",
    evidenceId: "adapter-budget-v1:openai-compatible",
    outputParameter: "optional",
    packetKind: "http-json-body",
  })
  expect(describeRouteBudgetCapability({ protocol: "anthropic-messages" })).toMatchObject({
    outputParameter: "required",
    packetKind: "http-json-body",
  })
  expect(describeRouteBudgetCapability({ protocol: "gemini" })).toMatchObject({
    outputParameter: "optional",
    packetKind: "http-json-body",
  })
  expect(describeRouteBudgetCapability({ protocol: "bedrock" })).toMatchObject({
    outputParameter: "optional",
    packetKind: "sdk-command-estimate",
  })
  expect(
    describeRouteBudgetCapability({ protocol: "openai-responses", codexSubscription: true }),
  ).toEqual({
    version: 1,
    route: "openai-responses-subscription",
    evidenceId: "adapter-budget-v1:openai-responses-subscription",
    outputParameter: "unsupported",
    packetKind: "http-json-body",
  })
  expect(() =>
    describeRouteBudgetCapability({ protocol: "anthropic-messages", codexSubscription: true }),
  ).toThrow("Codex subscription requires Responses protocol")

  expect(() => validatePromptCacheConfig(undefined)).not.toThrow()
  expect(() => validatePromptCacheConfig({ mode: "automatic", retention: "1h" })).not.toThrow()
  expect(() => validatePromptCacheConfig("automatic")).toThrow("promptCache must be an object")
  expect(() => validatePromptCacheConfig({ mode: "always" })).toThrow(
    'promptCache.mode must be "off" or "automatic"',
  )
  expect(() => validatePromptCacheConfig({ mode: "automatic", retention: "2h" })).toThrow(
    'promptCache.retention must be "5m" or "1h"',
  )
  expect(() => validatePromptCacheConfig({ mode: "automatic", extra: true })).toThrow(
    "promptCache contains an unknown field",
  )

  expect(normalizeModelWait(undefined)).toEqual({
    firstResponseSeconds: 300,
    progressSeconds: 300,
  })
  expect(normalizeModelWait({ firstResponseSeconds: 0, progressSeconds: 30 })).toEqual({
    firstResponseSeconds: 0,
    progressSeconds: 30,
  })
  expect(normalizeModelWait({ firstResponseSeconds: 29, progressSeconds: 3601 })).toEqual({
    firstResponseSeconds: 300,
    progressSeconds: 300,
  })
  expect(normalizeModelWait({ firstResponseSeconds: 3600, progressSeconds: null })).toEqual({
    firstResponseSeconds: 3600,
    progressSeconds: 300,
  })
  expect(normalizeModelRetryLimit(undefined)).toBe(5)
  expect(normalizeModelRetryLimit(0)).toBe(0)
  expect(normalizeModelRetryLimit(100)).toBe(100)
  expect(normalizeModelRetryLimit(101)).toBe(5)
  expect(normalizeModelRetryLimit(-1)).toBe(5)
  expect(normalizeModelRetryLimit(1.5)).toBe(5)

  expect(providerApiKeyRef("alpha")).toBe("ALPHA_API_KEY")
  expect(providerApiKeyRef("7neo-alpha")).toBe("PROVIDER_7NEO_ALPHA_API_KEY")
  expect(providerApiKeyRef("neo.scope")).toBe("NEO_SCOPE_API_KEY")
  expect(providerApiKeyRef("neo-scope")).toBe("NEO_SCOPE_API_KEY")
  expect(providerApiKeyRef("___")).toBe("PROVIDER_API_KEY")
  expect(providerApiKeyRef("a__b")).toBe("A_B_API_KEY")
  expect(credentialSlot).toBe(providerApiKeyRef)
})
