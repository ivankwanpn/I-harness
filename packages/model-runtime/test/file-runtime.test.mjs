import * as fsp from "node:fs/promises"
import { join } from "node:path"
import { expect, it } from "vitest"
import { CredentialShadowedError } from "@ih-neo/credential-refs"
import { acquireSessionLock } from "@ih-neo/fs-lock"
import {
  createFileModelRuntime,
  ProviderConfigReadError,
} from "@ih-neo/model-runtime"
import { emptyRegistry, fakeClientFactory, readJson, scratch } from "./helpers.mjs"

async function readSettingsJson(file) {
  const text = await fsp.readFile(file, "utf8")
  return JSON.parse(
    text
      .split("\n")
      .filter((line) => !line.trim().startsWith("//"))
      .join("\n"),
  )
}

function healthySettings(extraProviders = {}) {
  return {
    customTop: { keep: true },
    llm: {
      futureLlm: "keep",
      providers: {
        fileone: {
          displayName: "File One",
          protocol: "openai-completions",
          baseURL: "https://file.example.test",
          models: [{ id: "m1", contextWindow: 1000, futureModel: 7 }],
          futureProvider: "keep",
        },
        ...extraProviders,
      },
      defaultModel: { provider: "fileone", model: "m1" },
    },
    _revision: { llm: 2 },
  }
}

it("uses Neo provider-config/credential-refs, serializes with fs-lock and preserves comments and unknown fields", async () => {
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  const comment = "// file runtime comment"
  await fsp.writeFile(
    settingsPath,
    comment + "\n" + JSON.stringify(healthySettings(), null, 2) + "\n",
  )
  const factory = fakeClientFactory()
  const runtime = createFileModelRuntime({
    settingsPath,
    credentialsPath,
    registry: emptyRegistry(),
    buildClient: factory.buildClient,
    credentialOptions: { env: {}, warn: () => {} },
    codexOptions: {
      trustedTestDependencies: {
        fetch: async () => {
          throw new Error("unexpected network in file runtime test")
        },
      },
    },
  })
  let rows = await runtime.directory()
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({
    id: "fileone",
    configured: true,
    auth: { configured: false, writable: true },
  })
  const lockPaths = [settingsPath, credentialsPath].map((value) =>
    (process.platform === "win32" ? value.toLowerCase() : value) + ".provider.lock",
  )
  for (const lockPath of lockPaths.sort()) {
    const lease = await acquireSessionLock({ lockPath, deadlineMs: 100 })
    await lease.release()
  }
  await expect(fsp.access(credentialsPath)).rejects.toMatchObject({ code: "ENOENT" })

  await expect(runtime.setApiKey("ghost", "nope")).rejects.toThrow('No provider route "ghost"')
  await expect(fsp.access(credentialsPath)).rejects.toMatchObject({ code: "ENOENT" })
  await runtime.setApiKey("fileone", "file-secret")
  expect(await readJson(credentialsPath)).toEqual({
    refs: { FILEONE_API_KEY: "file-secret" },
  })
  let stored = await readSettingsJson(settingsPath)
  expect(stored.llm.providers.fileone.apiKeyEnv).toBe("FILEONE_API_KEY")
  expect(stored.llm.futureLlm).toBe("keep")
  expect(stored.llm.providers.fileone.futureProvider).toBe("keep")
  expect(stored.llm.providers.fileone.models[0].futureModel).toBe(7)
  expect(stored.customTop).toEqual({ keep: true })
  expect(stored._revision.llm).toBe(3)
  expect(await fsp.readFile(settingsPath, "utf8")).toContain(comment)
  rows = await runtime.directory()
  expect(rows[0].auth).toEqual({ configured: true, source: "file", writable: true })
  expect(JSON.stringify(rows)).not.toContain("file-secret")

  const state = await runtime.resolveModel({})
  expect(state.status).toBe("ready")
  expect(state.binding).toMatchObject({
    providerId: "fileone",
    modelId: "m1",
    protocol: "openai-compatible",
    contextWindow: 1000,
  })
  expect(state.binding.client.executionIdentity.scope).toBe("binding-credential")
  expect(JSON.stringify(state.binding)).not.toContain("file-secret")
  expect(factory.built).toHaveLength(1)
  expect(factory.built[0].profile.apiKey).toBe("file-secret")
  const prepared = await state.binding.client.prepare({ messages: [], tools: [], systemPrompt: "" })
  expect(prepared.marker).toBe("fake-prepared")

  // Two independent file runtimes serialize through the same ordered file leases.
  const peer = createFileModelRuntime({
    settingsPath,
    credentialsPath,
    registry: emptyRegistry(),
    buildClient: fakeClientFactory().buildClient,
    credentialOptions: { env: {}, warn: () => {} },
    codexOptions: { trustedTestDependencies: { fetch: async () => { throw new Error("no") } } },
  })
  await Promise.all([
    runtime.addModels("fileone", [{ id: "from-a", name: "A" }]),
    peer.addModels("fileone", [{ id: "from-b", name: "B" }]),
    runtime.patchProvider("fileone", { displayName: "Concurrent Name" }),
  ])
  stored = await readSettingsJson(settingsPath)
  expect(stored.llm.providers.fileone.models.map((model) => model.id).sort()).toEqual([
    "from-a",
    "from-b",
    "m1",
  ])
  expect(stored.llm.providers.fileone.futureProvider).toBe("keep")
  expect(await fsp.readFile(settingsPath, "utf8")).toContain(comment)
  await runtime.close()
  await runtime.close()
  await peer.close()
})

it("reports strict Neo config read errors, tolerates and recovers corrupt credential docs without leaking secrets", async () => {
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  const runtime = createFileModelRuntime({
    settingsPath,
    credentialsPath,
    registry: emptyRegistry(),
    buildClient: fakeClientFactory().buildClient,
    credentialOptions: { env: {}, warn: () => {} },
    codex: {
      async state() {
        throw new Error("codex should not be called for API-key routes")
      },
      async token() {
        throw new Error("codex should not be called for API-key routes")
      },
    },
  })
  expect(await runtime.directory()).toEqual([])
  expect(await runtime.resolveModel({})).toEqual({
    status: "unconfigured",
    reason: "No model configured",
  })
  await expect(fsp.access(settingsPath)).rejects.toMatchObject({ code: "ENOENT" })
  await expect(fsp.access(credentialsPath)).rejects.toMatchObject({ code: "ENOENT" })

  await fsp.writeFile(settingsPath, "{not-json")
  for (const operation of [
    () => runtime.directory(),
    () => runtime.resolveModel({}),
    () => runtime.describeModelBindingMetadata({}),
    () => runtime.probeModels("anything"),
    () => runtime.patchProvider("fileone", { displayName: "x" }),
  ]) {
    const failure = await operation().then(() => null, (error) => error)
    expect(failure).toBeInstanceOf(ProviderConfigReadError)
    expect(failure.code).toBe("provider-config-read")
  }
  expect(await fsp.readFile(settingsPath, "utf8")).toBe("{not-json")

  await fsp.writeFile(
    settingsPath,
    JSON.stringify(
      healthySettings({
        filetwo: {
          displayName: "File Two",
          protocol: "openai-responses",
          apiKeyEnv: "FILETWO_API_KEY",
        },
      }),
    ),
  )
  await fsp.writeFile(credentialsPath, "{broken-credentials")
  const warnings = []
  const tolerant = createFileModelRuntime({
    settingsPath,
    credentialsPath,
    registry: emptyRegistry(),
    buildClient: fakeClientFactory().buildClient,
    credentialOptions: { env: {}, warn: (message) => warnings.push(message) },
    codex: {
      async state() {
        throw new Error("unused")
      },
      async token() {
        throw new Error("unused")
      },
    },
  })
  const rows = await tolerant.directory()
  expect(rows.find((row) => row.id === "filetwo").auth).toEqual({
    configured: false,
    source: "file",
    writable: true,
  })
  expect(warnings.length).toBeGreaterThanOrEqual(1)
  expect(warnings.join("\n")).toContain("credentials.json")
  await tolerant.setApiKey("filetwo", "recovered-secret")
  expect(await readJson(credentialsPath)).toEqual({
    refs: { FILETWO_API_KEY: "recovered-secret" },
  })
  expect(warnings.join("\n")).not.toContain("recovered-secret")
  expect((await tolerant.directory()).find((row) => row.id === "filetwo").auth).toEqual({
    configured: true,
    source: "file",
    writable: true,
  })
  expect(await fsp.readFile(credentialsPath, "utf8")).toContain("recovered-secret")
  await tolerant.close()
  await runtime.close()
})

it("rejects environment-shadowed key writes in the file runtime and reports env auth read-only", async () => {
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  await fsp.writeFile(
    settingsPath,
    JSON.stringify({
      llm: {
        providers: {
          fileenv: {
            displayName: "File Env",
            protocol: "openai-completions",
            baseURL: "https://env.example.test",
            apiKeyEnv: "FILEENV_API_KEY",
          },
        },
        defaultModel: { provider: "", model: "" },
      },
    }),
  )
  const runtime = createFileModelRuntime({
    settingsPath,
    credentialsPath,
    registry: emptyRegistry(),
    buildClient: fakeClientFactory().buildClient,
    credentialOptions: { env: { FILEENV_API_KEY: "env-secret" }, warn: () => {} },
    codex: {
      async state() {
        throw new Error("unused")
      },
      async token() {
        throw new Error("unused")
      },
    },
  })
  const rows = await runtime.directory()
  expect(rows[0].auth).toEqual({ configured: true, source: "env", writable: false })
  expect(JSON.stringify(rows)).not.toContain("env-secret")
  const before = await fsp.readFile(settingsPath, "utf8")
  await expect(runtime.setApiKey("fileenv", "ignored")).rejects.toBeInstanceOf(
    CredentialShadowedError,
  )
  expect(await fsp.readFile(settingsPath, "utf8")).toBe(before)
  await runtime.close()
})

it("re-reads modelWait/modelRetryLimit live from the settings document after binding creation", async () => {
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  await fsp.writeFile(settingsPath, JSON.stringify(healthySettings()))
  await fsp.writeFile(credentialsPath, JSON.stringify({ refs: { FILEONE_API_KEY: "secret" } }))
  await fsp.writeFile(
    settingsPath,
    JSON.stringify({ ...healthySettings(), llm: { ...healthySettings().llm, providers: { fileone: { ...healthySettings().llm.providers.fileone, apiKeyEnv: "FILEONE_API_KEY" } } } }),
  )
  const factory = fakeClientFactory()
  const runtime = createFileModelRuntime({
    settingsPath,
    credentialsPath,
    registry: emptyRegistry(),
    buildClient: factory.buildClient,
    credentialOptions: { env: {}, warn: () => {} },
    codex: {
      async state() {
        throw new Error("unused")
      },
      async token() {
        throw new Error("unused")
      },
    },
  })
  const state = await runtime.resolveModel({})
  expect(state.status).toBe("ready")
  expect(factory.built[0].profile.modelWait).toEqual({
    firstResponseMs: 300000,
    progressMs: 300000,
  })
  expect(factory.built[0].profile.retryPolicy).toEqual({ mode: "normal", maxRetries: 5 })
  const document = await readJson(settingsPath)
  document.modelWait = { firstResponseSeconds: 60, progressSeconds: 70 }
  document.modelRetryLimit = 2
  await fsp.writeFile(settingsPath, JSON.stringify(document))
  await state.binding.client.prepare({ messages: [], tools: [], systemPrompt: "" })
  expect(factory.built).toHaveLength(2)
  expect(factory.built[1].profile.modelWait).toEqual({
    firstResponseMs: 60000,
    progressMs: 70000,
  })
  expect(factory.built[1].profile.retryPolicy).toEqual({ mode: "normal", maxRetries: 2 })
  await fsp.writeFile(settingsPath, "{corrupt-after-binding")
  await expect(
    state.binding.client.prepare({ messages: [], tools: [], systemPrompt: "" }),
  ).rejects.toThrow("Invalid provider configuration document")
  await runtime.close()
})

it("releases file locks before a probe awaits its endpoint and probes the captured snapshot", async () => {
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  await fsp.writeFile(
    settingsPath,
    JSON.stringify({
      llm: {
        providers: {
          slow: {
            displayName: "Slow",
            protocol: "openai-completions",
            baseURL: "https://slow.example.test",
            apiKeyEnv: "SLOW_KEY",
            models: [],
          },
        },
        defaultModel: { provider: "", model: "" },
      },
    }),
  )
  await fsp.writeFile(credentialsPath, JSON.stringify({ refs: { SLOW_KEY: "slow-secret" } }))
  const started = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const probeCalls = []
  const registry = emptyRegistry({
    probeModels: async (id, request) => {
      probeCalls.push({ id, request })
      started.resolve()
      await finish.promise
      return [{ id: "probed-model" }]
    },
  })
  const runtime = createFileModelRuntime({
    settingsPath,
    credentialsPath,
    registry,
    buildClient: fakeClientFactory().buildClient,
    credentialOptions: { env: {}, warn: () => {} },
    codex: {
      async state() {
        throw new Error("unused")
      },
      async token() {
        throw new Error("unused")
      },
    },
  })
  const probing = runtime.probeModels("slow")
  await started.promise
  // If the probe held the file leases this mutation would wait for its completion.
  await runtime.patchProvider("slow", { displayName: "Renamed During Probe" })
  const patched = await readSettingsJson(settingsPath)
  expect(patched.llm.providers.slow.displayName).toBe("Renamed During Probe")
  finish.resolve()
  expect(await probing).toEqual([{ id: "probed-model" }])
  expect(probeCalls).toHaveLength(1)
  expect(probeCalls[0].request).toMatchObject({
    baseURL: "https://slow.example.test",
    apiKey: "slow-secret",
    protocol: "openai-completions",
  })
  // The captured snapshot sees the pre-patch displayName (not observable in the
  // request, but the route still resolved and the mutation ran while probing).
  await runtime.close()
})

it("composes the real Neo codex-subscription service safely when no adapter is injected", async () => {
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  const id = "codex-sub-aaaaaaaaaaaaaaaa"
  await fsp.writeFile(
    settingsPath,
    JSON.stringify({
      llm: {
        providers: {
          [id]: {
            displayName: "ChatGPT 訂閱",
            protocol: "openai-responses",
            oauthProvider: "openai-codex",
            oauthAccountId: "acct-real-service",
            models: [{ id: "cedar", contextWindow: 272000 }],
          },
        },
        defaultModel: { provider: id, model: "cedar" },
      },
    }),
  )
  const fetchCalls = []
  const runtime = createFileModelRuntime({
    settingsPath,
    credentialsPath,
    registry: emptyRegistry(),
    buildClient: fakeClientFactory().buildClient,
    credentialOptions: { env: {}, warn: () => {} },
    codexOptions: {
      trustedTestDependencies: {
        fetch: async (url) => {
          fetchCalls.push(String(url))
          throw new Error("unexpected network")
        },
      },
    },
  })
  const rows = await runtime.directory()
  expect(rows[0].auth).toEqual({ configured: false, source: "oauth", writable: false })
  const state = await runtime.resolveModel({})
  expect(state).toEqual({
    status: "invalid",
    reason:
      'Failed to resolve authentication for provider "codex-sub-aaaaaaaaaaaaaaaa": Connect an OpenAI management account first',
    providerId: id,
    modelId: "cedar",
  })
  expect(fetchCalls).toEqual([])
  expect(await fsp.readFile(settingsPath, "utf8")).not.toContain("accessToken")
  await runtime.close()
  await runtime.close()
})

it("does not close an injected codex adapter owned by the caller", async () => {
  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  await fsp.writeFile(settingsPath, JSON.stringify(healthySettings()))
  let closed = 0
  const codex = {
    async state() {
      return { status: "disconnected" }
    },
    async token() {
      throw new Error("no token")
    },
    async close() {
      closed += 1
    },
  }
  const runtime = createFileModelRuntime({
    settingsPath,
    credentialsPath,
    registry: emptyRegistry(),
    buildClient: fakeClientFactory().buildClient,
    codex,
    credentialOptions: { env: {}, warn: () => {} },
  })
  await runtime.close()
  await runtime.close()
  expect(closed).toBe(0)
  await codex.close()
  expect(closed).toBe(1)
})
