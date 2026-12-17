import * as fsp from "node:fs/promises"
import { join } from "node:path"
import { expect, it } from "vitest"
import { createCredentialStore, CredentialShadowedError } from "@ih-neo/credential-refs"
import {
  createProviderConfig,
  ProviderConfigConflictError,
} from "@ih-neo/provider-config"
import {
  createModelRuntime,
  providerApiKeyRef,
} from "@ih-neo/model-runtime"
import { emptyRegistry, fakeClientFactory, readJson, scratch } from "./helpers.mjs"

async function diskJson(file) {
  const text = await fsp.readFile(file, "utf8")
  return JSON.parse(
    text
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n"),
  )
}

function seededSettings() {
  return {
    customTop: { keep: true },
    llm: {
      futureLlm: "keep",
      providers: {
        seed: {
          displayName: "Seed",
          protocol: "openai-completions",
          baseURL: "https://seed.example.test",
          apiKeyEnv: "SEED_KEY",
          models: [
            { id: "m1", name: "Original", contextWindow: 8192, maxTokens: 4096, futureModel: 7 },
          ],
          futureProvider: "keep",
        },
        legacyShared: { displayName: "Canonical shared" },
      },
      defaultModel: { provider: "seed", model: "m1", futureDefault: "keep" },
    },
    tui: {
      futureTui: "keep",
      providers: {
        futurePin: "keep",
        activeProviderId: "legacyPin",
        providers: {
          legacyPin: {
            baseUrl: "https://legacy-pin.example.test",
            name: "Legacy Pin",
            protocol: "openai-compatible",
            apiKeyRef: "LEGACY_PIN_KEY",
            futureRow: "keep",
          },
          legacyShared: {
            baseUrl: "https://legacy-shared.example.test",
            name: "Legacy Shared",
            protocol: "anthropic",
            apiKeyRef: "LEGACY_SHARED_KEY",
          },
        },
      },
    },
    _revision: { llm: 4, onboarding: 2 },
  }
}

it("creates, upserts, patches, edits, removes routes/models/defaults and preserves unknown fields and comments", async () => {
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  const comment = "// leading provider comment"
  const trailing = "// trailing provider comment"
  await fsp.writeFile(
    settingsPath,
    comment + "\n" + JSON.stringify(seededSettings(), null, 2) + "\n" + trailing + "\n",
  )
  const factory = fakeClientFactory()
  const registry = emptyRegistry({
    profiles: [
      {
        name: "templated",
        displayName: "Templated",
        protocol: "openai-compatible",
        baseUrl: "https://templated.example.test",
        apiKeyEnv: "TEMPLATED_KEY",
        models: ["template-model"],
      },
    ],
  })
  const runtime = createModelRuntime({
    configStore: createProviderConfig({ path: settingsPath }),
    credentials: createCredentialStore(credentialsPath, { env: {}, warn: () => {} }),
    registry,
    buildClient: factory.buildClient,
  })
  const revision = async () =>
    (await createProviderConfig({ path: settingsPath }).readObserved()).snapshot.revision

  await expect(runtime.patchProvider("missing", { displayName: "X" })).rejects.toThrow(
    'provider "missing" is not configured',
  )
  await runtime.createProvider("alpha", {
    displayName: "Alpha",
    protocol: "openai-completions",
    baseURL: "https://alpha.example.test/v1",
    models: [{ id: "m1", name: "Alpha One" }],
  })
  expect(await revision()).toBe(5)
  let disk = await diskJson(settingsPath)
  expect(disk.llm.providers.alpha).toMatchObject({
    displayName: "Alpha",
    protocol: "openai-completions",
    baseURL: "https://alpha.example.test",
    models: [{ id: "m1", name: "Alpha One" }],
  })
  expect(disk.customTop).toEqual({ keep: true })
  expect(disk.llm.futureLlm).toBe("keep")
  expect(disk.llm.providers.seed.futureProvider).toBe("keep")
  expect(disk.llm.providers.seed.models[0].futureModel).toBe(7)
  expect(disk.llm.defaultModel.futureDefault).toBe("keep")
  expect(disk._revision).toEqual({ llm: 5, onboarding: 2 })
  expect(disk.tui).toEqual(seededSettings().tui)
  let text = await fsp.readFile(settingsPath, "utf8")
  expect(text).toContain(comment)
  expect(text).toContain(trailing)

  await expect(
    runtime.createProvider("alpha", {
      displayName: "Again",
      protocol: "openai-responses",
    }),
  ).rejects.toThrow('provider "alpha" already exists')
  await expect(
    runtime.createProvider("bad-modalities", {
      displayName: "Bad",
      protocol: "openai-responses",
      inputModalities: ["text"],
    }),
  ).rejects.toThrow("Input modality belongs to a model")
  await expect(
    runtime.createProvider("bad-cache", {
      displayName: "Bad",
      protocol: "openai-responses",
      promptCache: { mode: "always" },
    }),
  ).rejects.toThrow('promptCache.mode must be "off" or "automatic"')
  await expect(
    runtime.createProvider("bad-oauth", {
      displayName: "Bad OAuth",
      protocol: "openai-completions",
      oauthProvider: "openai-codex",
      oauthAccountId: "acct-1",
    }),
  ).rejects.toThrow(
    "ChatGPT Codex subscription requires its Codex Responses endpoint and account authorization",
  )
  expect(await revision()).toBe(5)

  await runtime.upsertProvider("seed", {
    displayName: "Seed Upserted",
    protocol: "openai-completions",
    baseURL: "https://seed2.example.test/v1",
    apiKeyEnv: "SEED_KEY",
    models: [{ id: "m1", name: "Upserted" }],
  })
  expect(await revision()).toBe(6)
  disk = await diskJson(settingsPath)
  expect(disk.llm.providers.seed.displayName).toBe("Seed Upserted")
  expect(disk.llm.providers.seed.baseURL).toBe("https://seed2.example.test")
  expect(disk.llm.providers.seed.futureProvider).toBe("keep")
  expect(disk.llm.providers.seed.models[0].futureModel).toBe(7)
  expect(disk.customTop).toEqual({ keep: true })
  expect(disk.llm.futureLlm).toBe("keep")

  await runtime.patchProvider("seed", {
    displayName: "Patched",
    baseURL: "https://patched.example.test/v1",
    catalog: "deepseek",
    promptCache: { mode: "automatic", retention: "5m" },
    models: [{ id: "must-not-replace" }],
    unknownPatchField: "ignored",
  })
  expect(await revision()).toBe(7)
  disk = await diskJson(settingsPath)
  expect(disk.llm.providers.seed).toMatchObject({
    displayName: "Patched",
    baseURL: "https://patched.example.test",
    catalog: "deepseek",
    promptCache: { mode: "automatic", retention: "5m" },
    futureProvider: "keep",
  })
  expect(disk.llm.providers.seed.models.map((model) => model.id)).toEqual(["m1"])
  expect(disk.llm.providers.seed.models[0].futureModel).toBe(7)
  await runtime.patchProvider("seed", { displayName: null, promptCache: null })
  expect(await revision()).toBe(8)
  disk = await diskJson(settingsPath)
  expect(disk.llm.providers.seed).not.toHaveProperty("displayName")
  expect(disk.llm.providers.seed).not.toHaveProperty("promptCache")
  expect(disk.llm.providers.seed.futureProvider).toBe("keep")
  await expect(
    runtime.patchProvider("seed", { promptCache: { mode: "bad" } }),
  ).rejects.toThrow('promptCache.mode must be "off" or "automatic"')
  await expect(
    runtime.patchProvider("seed", { inputModalities: ["text"] }),
  ).rejects.toThrow("Input modality belongs to a model")
  expect(await revision()).toBe(8)

  const added = await runtime.addModels("seed", [
    { id: " m2 ", name: "Two" },
    { id: "m1", name: "Probe Name", contextWindow: 999, maxTokens: 100 },
  ])
  expect(added).toEqual([
    { id: "m1", name: "Upserted", contextWindow: 999, maxTokens: 100 },
    { id: "m2", name: "Two" },
  ])
  expect(await revision()).toBe(9)
  disk = await diskJson(settingsPath)
  expect(disk.llm.providers.seed.models[0].futureModel).toBe(7)
  await expect(runtime.addModels("seed", [])).rejects.toThrow(
    "addModels needs at least one row",
  )
  await expect(runtime.addModels("seed", [{ id: "  " }])).rejects.toThrow(
    "a model row needs a non-empty id",
  )
  await expect(runtime.addModels("ghost", [{ id: "m" }])).rejects.toThrow(
    'provider "ghost" is not configured',
  )
  expect(await revision()).toBe(9)

  await expect(
    runtime.setModel("templated", "template-model", { name: "Nope" }),
  ).rejects.toThrow('provider "templated" has no model "template-model"; add it first')
  await runtime.addModels("templated", [{ id: "template-model", name: "Now editable" }])
  await runtime.setModel("templated", "template-model", { name: "Edited template" })
  expect(await runtime.setModel("templated", "template-model", { contextWindow: 1234 })).toEqual([
    { id: "template-model", name: "Edited template", contextWindow: 1234 },
  ])
  await expect(
    runtime.setModel("seed", "missing", { name: "X" }),
  ).rejects.toThrow('provider "seed" has no model "missing"; add it first')
  const set = await runtime.setModel("seed", "m1", {
    name: "Renamed",
    contextWindow: 65536,
    maxTokens: null,
  })
  expect(set).toEqual([
    { id: "m1", name: "Renamed", contextWindow: 65536 },
    { id: "m2", name: "Two" },
  ])
  disk = await diskJson(settingsPath)
  expect(disk.llm.providers.seed.models[0]).not.toHaveProperty("maxTokens")
  expect(disk.llm.providers.seed.models[0].futureModel).toBe(7)

  await runtime.setDefaultModel({ provider: "seed", model: "m2", reasoningEffort: "high" })
  const beforeRemoveModel = await revision()
  expect(await runtime.removeModel("seed", "m2")).toEqual([
    { id: "m1", name: "Renamed", contextWindow: 65536 },
  ])
  expect(await revision()).toBe(beforeRemoveModel + 1)
  const afterRemoveModel = await diskJson(settingsPath)
  expect(afterRemoveModel.llm.defaultModel).toMatchObject({
    provider: "seed",
    model: "m2",
    reasoningEffort: "high",
  })
  await expect(runtime.removeModel("seed", "m2")).rejects.toThrow(
    'provider "seed" has no model "m2"',
  )
  await expect(runtime.removeModel("ghost", "m")).rejects.toThrow(
    'provider "ghost" is not configured',
  )

  await runtime.setDefaultModel({ provider: "alpha", model: "m1" })
  const beforeRemoveLegacyPin = await revision()
  await runtime.removeProvider("legacyPin")
  expect(await revision()).toBe(beforeRemoveLegacyPin + 1)
  expect((await runtime.directory()).some((row) => row.id === "legacyPin")).toBe(false)
  let rows = await runtime.directory()
  expect(rows.find((row) => row.id === "legacyShared")).toMatchObject({
    configured: true,
    displayName: "Canonical shared",
    baseURL: "https://legacy-shared.example.test",
    protocol: "anthropic-messages",
  })

  await runtime.removeProvider("legacyShared")
  rows = await runtime.directory()
  expect(rows.find((row) => row.id === "legacyShared")).toBeUndefined()
  disk = await diskJson(settingsPath)
  expect(disk.tui.providers.futurePin).toBe("keep")
  expect(disk.tui.futureTui).toBe("keep")
  expect(disk.tui.providers.providers).toBeUndefined()
  expect(disk.tui.providers.activeProviderId).toBe("")

  await runtime.removeProvider("alpha")
  disk = await diskJson(settingsPath)
  expect(disk.llm.providers.alpha).toBeUndefined()
  expect(disk.llm.defaultModel).toMatchObject({ provider: "", model: "" })
  expect(disk.llm.defaultModel.futureDefault).toBe("keep")
  const afterRemove = await revision()
  await runtime.removeProvider("seed")
  expect((await runtime.directory()).some((row) => row.id === "seed")).toBe(false)
  expect(await revision()).toBe(afterRemove + 1)
  const stable = await revision()
  await runtime.removeProvider("seed")
  expect(await revision()).toBe(stable)
  disk = await diskJson(settingsPath)
  expect(disk.customTop).toEqual({ keep: true })
  expect(disk.llm.futureLlm).toBe("keep")
  expect(disk.llm.defaultModel.futureDefault).toBe("keep")
  text = await fsp.readFile(settingsPath, "utf8")
  expect(text).toContain(comment)
  expect(text).toContain(trailing)
  expect(factory.built).toEqual([])
})

it("stores API keys through Neo credential refs with shared-slot, shadowed and OAuth semantics", async () => {
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  await fsp.writeFile(
    settingsPath,
    JSON.stringify({
      llm: {
        providers: {
          alpha: {
            displayName: "Alpha",
            protocol: "openai-completions",
            baseURL: "https://alpha.example.test",
          },
          oauth: {
            displayName: "Codex",
            protocol: "openai-responses",
            oauthProvider: "openai-codex",
            oauthAccountId: "acct-1",
            models: [{ id: "cedar", contextWindow: 1000 }],
          },
        },
        defaultModel: { provider: "", model: "" },
      },
    }),
  )
  const created = []
  const runtime = createModelRuntime({
    configStore: createProviderConfig({ path: settingsPath }),
    credentials: createCredentialStore(credentialsPath, { env: {}, warn: () => {} }),
    registry: emptyRegistry(),
    buildClient: fakeClientFactory().buildClient,
  })
  await expect(runtime.setApiKey("ghost", "hidden-secret")).rejects.toThrow(
    'No provider route "ghost"',
  )
  await expect(fsp.access(credentialsPath)).rejects.toMatchObject({ code: "ENOENT" })
  await expect(runtime.setApiKey("oauth", "hidden-secret")).rejects.toThrow(
    "ChatGPT plan routes use account authorization, not API keys",
  )
  await expect(runtime.clearApiKey("oauth")).rejects.toThrow(
    "Sign out of the ChatGPT account in Coding Plans",
  )

  await runtime.setApiKey("alpha", "secret-one")
  expect(await readJson(credentialsPath)).toEqual({ refs: { ALPHA_API_KEY: "secret-one" } })
  let stored = await readJson(settingsPath)
  expect(stored.llm.providers.alpha.apiKeyEnv).toBe("ALPHA_API_KEY")
  let rows = await runtime.directory()
  expect(rows.find((row) => row.id === "alpha").auth).toEqual({
    configured: true,
    source: "file",
    writable: true,
  })
  expect(JSON.stringify(rows)).not.toContain("secret-one")
  await runtime.setApiKey("alpha", "secret-two")
  expect(await readJson(credentialsPath)).toEqual({ refs: { ALPHA_API_KEY: "secret-two" } })
  expect(JSON.stringify(await runtime.directory())).not.toContain("secret-two")

  await runtime.createProvider("7neo-alpha", {
    displayName: "Seven",
    protocol: "openai-completions",
  })
  await runtime.createProvider("neo.scope", {
    displayName: "Dot Scope",
    protocol: "openai-completions",
  })
  await runtime.setApiKey("7neo-alpha", "seven-secret")
  await runtime.setApiKey("neo.scope", "dot-secret")
  stored = await readJson(credentialsPath)
  expect(stored.refs).toEqual({
    ALPHA_API_KEY: "secret-two",
    PROVIDER_7NEO_ALPHA_API_KEY: "seven-secret",
    NEO_SCOPE_API_KEY: "dot-secret",
  })
  expect(providerApiKeyRef("7neo-alpha")).toBe("PROVIDER_7NEO_ALPHA_API_KEY")
  expect(providerApiKeyRef("neo.scope")).toBe("NEO_SCOPE_API_KEY")

  // Distinct IDs normalizing to the same slot are visible to the host's shared-slot
  // conflict check through the same public slot helper and auth projection.
  await runtime.createProvider("neo-scope", {
    displayName: "Dash Scope",
    protocol: "openai-completions",
  })
  expect(providerApiKeyRef("neo-scope")).toBe(providerApiKeyRef("neo.scope"))
  rows = await runtime.directory()
  expect(rows.find((row) => row.id === "neo-scope")).toMatchObject({
    auth: { configured: false, writable: true },
  })
  expect(rows.find((row) => row.id === "neo-scope")).not.toHaveProperty("apiKeyEnv")
  await runtime.setApiKey("neo-scope", "replacement-secret")
  rows = await runtime.directory()
  expect(rows.find((row) => row.id === "neo.scope")).toMatchObject({
    apiKeyEnv: "NEO_SCOPE_API_KEY",
    auth: { configured: true, source: "file", writable: true },
  })
  expect(rows.find((row) => row.id === "neo-scope")).toMatchObject({
    apiKeyEnv: "NEO_SCOPE_API_KEY",
    auth: { configured: true, source: "file", writable: true },
  })
  expect((await readJson(credentialsPath)).refs.NEO_SCOPE_API_KEY).toBe("replacement-secret")

  // Rejected writes must not alter the bound config.
  const beforeReject = await readJson(settingsPath)
  await expect(runtime.setApiKey("alpha", "   ")).rejects.toThrow(
    "invalid credential value: expected a non-empty string",
  )
  expect(await readJson(settingsPath)).toEqual(beforeReject)

  await runtime.clearApiKey("alpha")
  stored = await readJson(settingsPath)
  expect(stored.llm.providers.alpha).not.toHaveProperty("apiKeyEnv")
  expect((await readJson(credentialsPath)).refs).not.toHaveProperty("ALPHA_API_KEY")

  await runtime.upsertProvider("onlykey", { apiKeyEnv: "ONLYKEY_API_KEY" })
  await runtime.setApiKey("onlykey", "only-secret")
  expect((await runtime.directory()).find((row) => row.id === "onlykey").apiKeyEnv).toBe(
    "ONLYKEY_API_KEY",
  )
  await runtime.clearApiKey("onlykey")
  expect((await runtime.directory()).some((row) => row.id === "onlykey")).toBe(false)
  expect(await runtime.clearApiKey("ghost-id")).toBeUndefined()
  expect(created).toEqual([])
})

it("rejects environment-shadowed key writes and reflects read-only env auth in the directory", async () => {
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  await fsp.writeFile(
    settingsPath,
    JSON.stringify({
      llm: {
        providers: {
          envBound: {
            displayName: "Env Bound",
            protocol: "openai-completions",
            baseURL: "https://env.example.test",
            apiKeyEnv: "ENVBOUND_API_KEY",
          },
          envOther: {
            displayName: "Env Other",
            protocol: "openai-responses",
            baseURL: "https://other.example.test",
          },
        },
        defaultModel: { provider: "", model: "" },
      },
    }),
  )
  await fsp.writeFile(credentialsPath, JSON.stringify({ refs: {} }))
  const warnings = []
  const runtime = createModelRuntime({
    configStore: createProviderConfig({ path: settingsPath }),
    credentials: createCredentialStore(credentialsPath, {
      env: { ENVBOUND_API_KEY: "environment-secret" },
      warn: (message) => warnings.push(message),
    }),
    registry: emptyRegistry(),
    buildClient: fakeClientFactory().buildClient,
  })
  let rows = await runtime.directory()
  expect(rows.find((row) => row.id === "envBound").auth).toEqual({
    configured: true,
    source: "env",
    writable: false,
  })
  expect(JSON.stringify(rows)).not.toContain("environment-secret")
  const before = await readJson(settingsPath)
  await expect(runtime.setApiKey("envBound", "ignored-secret")).rejects.toBeInstanceOf(
    CredentialShadowedError,
  )
  await expect(runtime.clearApiKey("envBound")).rejects.toMatchObject({
    code: "credential-rejected",
  })
  expect(await readJson(settingsPath)).toEqual(before)
  expect(await readJson(credentialsPath)).toEqual({ refs: {} })

  await runtime.setApiKey("envOther", "file-secret")
  rows = await runtime.directory()
  expect(rows.find((row) => row.id === "envOther").auth).toEqual({
    configured: true,
    source: "file",
    writable: true,
  })
  await runtime.clearApiKey("envOther")
  expect(await readJson(credentialsPath)).toEqual({ refs: {} })
  expect(warnings).toEqual([])
})

it("rejects stale CAS writers with ProviderConfigConflictError and leaves the file unchanged", async () => {
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  await fsp.writeFile(
    settingsPath,
    JSON.stringify({
      llm: {
        providers: {
          alpha: {
            displayName: "Initial",
            protocol: "openai-completions",
            baseURL: "https://alpha.example.test",
          },
        },
        defaultModel: { provider: "", model: "" },
      },
      _revision: { llm: 1 },
    }),
  )
  const real = createProviderConfig({ path: settingsPath })
  const stale = await real.readObserved()
  const external = await real.mutateLlm(
    [{ op: "set", path: ["providers", "alpha", "displayName"], value: "External" }],
    { expectedRevision: 1 },
  )
  expect(external.revision).toBe(2)
  const staleStore = {
    readObserved: async () => stale,
    setLlm: (input, options) => real.setLlm(input, options),
    dropLegacyTuiProvider: (id, options) => real.dropLegacyTuiProvider(id, options),
  }
  const runtime = createModelRuntime({
    configStore: staleStore,
    credentials: createCredentialStore(join(root, "credentials.json"), { env: {}, warn: () => {} }),
    registry: emptyRegistry(),
    buildClient: fakeClientFactory().buildClient,
  })
  const before = await fsp.readFile(settingsPath, "utf8")
  const conflict = await runtime
    .patchProvider("alpha", { displayName: "Stale writer" })
    .then(() => null, (error) => error)
  expect(conflict).toBeInstanceOf(ProviderConfigConflictError)
  expect(conflict.code).toBe("settings-section-conflict")
  expect(conflict.expected).toBe(1)
  expect(conflict.actual).toBe(2)
  expect(await fsp.readFile(settingsPath, "utf8")).toBe(before)
  expect((await real.load()).canonicalLlm.providers.alpha.displayName).toBe("External")
  expect((await real.load()).revision).toBe(2)
})

it("validates and persists the videoAudio selection with canonical CAS writes", async () => {
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  await fsp.writeFile(
    settingsPath,
    JSON.stringify({
      llm: {
        providers: {
          alpha: {
            displayName: "Alpha",
            protocol: "openai-completions",
            baseURL: "https://alpha.example.test",
            models: [{ id: "m1" }],
          },
          ant: {
            displayName: "Anthropic",
            protocol: "anthropic-messages",
            baseURL: "https://ant.example.test",
            models: [{ id: "a1" }],
          },
          oauth: {
            displayName: "OAuth",
            protocol: "openai-responses",
            oauthProvider: "openai-codex",
            oauthAccountId: "acct-1",
            models: [{ id: "cedar" }],
          },
        },
        defaultModel: { provider: "", model: "" },
        videoAudio: { provider: "old", model: "old-model", futureVideoField: "keep" },
      },
    }),
  )
  const runtime = createModelRuntime({
    configStore: createProviderConfig({ path: settingsPath }),
    credentials: createCredentialStore(credentialsPath, { env: {}, warn: () => {} }),
    registry: emptyRegistry(),
    buildClient: fakeClientFactory().buildClient,
  })
  await expect(
    runtime.setVideoAudioModel({ provider: "ant", model: "a1" }),
  ).rejects.toThrow("Select an OpenAI Chat-compatible provider for video audio")
  await expect(
    runtime.setVideoAudioModel({ provider: "oauth", model: "cedar" }),
  ).rejects.toThrow("ChatGPT plan does not support direct audio input")
  await expect(
    runtime.setVideoAudioModel({ provider: "alpha", model: "   " }),
  ).rejects.toThrow("Invalid video audio model")
  await expect(
    runtime.setVideoAudioModel({ provider: "alpha", model: "x".repeat(257) }),
  ).rejects.toThrow("Invalid video audio model")
  const beforeInvalid = await readJson(settingsPath)
  expect(beforeInvalid.llm.videoAudio).toEqual({
    provider: "old",
    model: "old-model",
    futureVideoField: "keep",
  })

  await runtime.setVideoAudioModel({ provider: "alpha", model: "m1" })
  let disk = await diskJson(settingsPath)
  expect(disk.llm.videoAudio).toEqual({
    provider: "alpha",
    model: "m1",
    futureVideoField: "keep",
  })
  expect((await runtime.directory()).find((row) => row.id === "alpha").videoAudioModel).toBe("m1")
  await runtime.setVideoAudioModel(null)
  disk = await diskJson(settingsPath)
  expect(disk.llm.videoAudio).toEqual({ futureVideoField: "keep" })
  expect((await runtime.directory()).find((row) => row.id === "alpha").videoAudioModel).toBeUndefined()
})

it("persists valid Codex subscription routes and replaces account catalogs under CAS guards", async () => {
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  await fsp.writeFile(
    settingsPath,
    "// codex catalog comment\n" +
      JSON.stringify({
        llm: {
          providers: {},
          defaultModel: { provider: "", model: "" },
        },
        _revision: { llm: 1 },
      }),
  )
  const runtime = createModelRuntime({
    configStore: createProviderConfig({ path: settingsPath }),
    credentials: createCredentialStore(credentialsPath, { env: {}, warn: () => {} }),
    registry: emptyRegistry(),
    buildClient: fakeClientFactory().buildClient,
  })
  const id = "codex-sub-0123456789abcdef"
  await runtime.createProvider(id, {
    displayName: "ChatGPT 訂閱",
    protocol: "openai-responses",
    oauthProvider: "openai-codex",
    oauthAccountId: "acct-1",
    models: [{ id: "cedar", contextWindow: 272000 }],
  })
  let disk = await diskJson(settingsPath)
  expect(disk.llm.providers[id]).toMatchObject({
    protocol: "openai-responses",
    oauthProvider: "openai-codex",
    oauthAccountId: "acct-1",
    models: [{ id: "cedar", contextWindow: 272000 }],
  })
  expect(disk._revision.llm).toBe(2)
  const beforeReplace = disk._revision.llm
  await runtime.replaceSubscriptionModels(id, "acct-1", [
    { id: "cedar", name: "Cedar", contextWindow: 8192 },
    { id: "birch", maxTokens: 1024 },
  ])
  disk = await diskJson(settingsPath)
  expect(disk._revision.llm).toBe(beforeReplace + 1)
  expect(disk.llm.defaultModel).toEqual({ provider: "", model: "" })
  expect(disk.llm.providers[id].models).toEqual([
    { id: "cedar", name: "Cedar", contextWindow: 8192 },
    { id: "birch", maxTokens: 1024 },
  ])
  const rows = await runtime.directory()
  expect(rows.find((row) => row.id === id).models).toEqual([
    { id: "cedar", name: "Cedar", contextWindow: 8192, protocol: "openai-responses" },
    { id: "birch", maxTokens: 1024, protocol: "openai-responses" },
  ])
  expect(await fsp.readFile(settingsPath, "utf8")).toContain("// codex catalog comment")
  const stable = disk._revision.llm
  await expect(
    runtime.replaceSubscriptionModels(id, "other-account", [{ id: "cedar" }]),
  ).rejects.toThrow("Subscription account route did not match")
  await expect(
    runtime.replaceSubscriptionModels(id, "acct-1", [{ id: "   " }]),
  ).rejects.toThrow("Invalid subscription model catalog")
  await expect(
    runtime.setModel(id, "cedar", { protocol: "openai-completions" }),
  ).rejects.toThrow(
    "ChatGPT Codex subscription requires its Codex Responses endpoint and account authorization",
  )
  await expect(
    runtime.addModels(id, [{ id: "bad", protocol: "openai-completions" }]),
  ).rejects.toThrow(
    "ChatGPT Codex subscription requires its Codex Responses endpoint and account authorization",
  )
  await expect(
    runtime.patchProvider(id, { baseURL: "https://custom.example.test" }),
  ).rejects.toThrow(
    "ChatGPT Codex subscription requires its Codex Responses endpoint and account authorization",
  )
  expect((await diskJson(settingsPath))._revision.llm).toBe(stable)
  await runtime.createProvider("plain", {
    displayName: "Plain",
    protocol: "openai-responses",
    models: [{ id: "m" }],
  })
  await expect(
    runtime.replaceSubscriptionModels("plain", "acct-1", [{ id: "m" }]),
  ).rejects.toThrow("Subscription account route did not match")
})
