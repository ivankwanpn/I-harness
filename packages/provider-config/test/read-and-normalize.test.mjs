import assert from "node:assert/strict"
import * as fsp from "node:fs/promises"
import { join, resolve } from "node:path"
import { describe, expect, it } from "vitest"
import {
  ProviderConfigReadError,
  createProviderConfig,
  normalizeLlm,
  resolveSettingsPath,
} from "@ih-neo/provider-config"
import { readJson, scratch, sha256, writeJson } from "./helpers.mjs"

// Frozen oracle output: legacy @i-harness/settings normalizeSettings(raw).llm
// and SettingsStore.getSectionMutationBase("llm") for the fixture below.
const oracleLlm = {
  videoAudio: { provider: "beta", model: "m2" },
  providers: {
    legacyA: {
      baseURL: "https://legacy.example.test",
      displayName: "Legacy A",
      apiKeyEnv: "LEGACY_KEY",
      modelsURL: "https://legacy.example.test/models",
      protocol: "openai-completions",
    },
    legacyB: { baseURL: "https://legacy-b.example.test", protocol: "anthropic-messages" },
    shared: {
      baseURL: "https://shared.example.test",
      displayName: "Canonical Shared",
      apiKeyEnv: "SHARED_LEGACY",
    },
    alpha: {
      apiKeyEnv: "ALPHA_KEY",
      oauthAccountId: "acct-1",
      oauthProvider: "openai-codex",
      baseURL: "https://api.example.test",
      modelsURL: "https://api.example.test/models",
      displayName: "Alpha",
      catalog: "deepseek",
      models: [
        {
          id: "m1",
          name: "Model One",
          contextWindow: 65536,
          inputTokenLimit: 60000,
          outputTokenLimit: 4096,
          maxTokens: 2048,
          protocol: "openai-completions",
          inputModalities: ["text"],
        },
        { id: "m2" },
      ],
      headers: { "x-gateway": "one" },
      inputModalities: ["image", "text"],
      maxTokensField: "max_completion_tokens",
      usageInStream: false,
      promptCache: { mode: "automatic", retention: "1h" },
      protocol: "openai-responses",
    },
    beta: { baseURL: "https://b.example.test/api" },
    gamma: { displayName: "Gamma", inputModalities: ["text"] },
  },
  defaultModel: { provider: "alpha", model: "m1", reasoningEffort: "off" },
}

const oracleCanonical = {
  providers: {
    alpha: oracleLlm.providers.alpha,
    beta: oracleLlm.providers.beta,
    gamma: oracleLlm.providers.gamma,
    shared: { displayName: "Canonical Shared" },
  },
  videoAudio: { provider: "beta", model: "m2" },
  defaultModel: { provider: "alpha", model: "m1", reasoningEffort: "off" },
}

const oracleFixture = {
  customTop: { keep: ["x", 1] },
  sandboxMode: "read-only",
  llm: {
    llmFuture: true,
    providers: {
      alpha: {
        apiKeyEnv: "ALPHA_KEY",
        oauthAccountId: "acct-1",
        oauthProvider: "openai-codex",
        catalog: "deepseek",
        baseURL: "https://api.example.test/v1/",
        modelsURL: "https://api.example.test/models",
        displayName: "Alpha",
        protocol: "openai-responses",
        headers: { "x-gateway": "one" },
        inputModalities: ["image", "text", "image"],
        maxTokensField: "max_completion_tokens",
        usageInStream: false,
        promptCache: { mode: "automatic", retention: "1h" },
        models: [
          {
            id: "m1",
            name: "Model One",
            contextWindow: 65536,
            inputTokenLimit: 60000,
            outputTokenLimit: 4096,
            maxTokens: 2048,
            protocol: "openai-completions",
            inputModalities: ["text"],
            futureModelFlag: 7,
          },
          "m2",
          { id: "" },
          42,
        ],
        futureProviderFlag: { nested: true },
      },
      beta: { protocol: "openai-compatible", baseURL: "https://b.example.test/api/v1" },
      gamma: { displayName: "Gamma", inputModalities: ["text"] },
      ghost: { futureOnly: true },
      shared: { displayName: "Canonical Shared" },
    },
    defaultModel: { provider: "alpha", model: "m1", reasoningEffort: "none", futureDm: "keep" },
    videoAudio: { provider: "beta", model: "m2", futureVa: 1 },
  },
  tui: {
    futureTui: "keep",
    providers: {
      futurePin: "keep",
      activeProviderId: "legacyA",
      providers: {
        legacyA: {
          baseUrl: "https://legacy.example.test/v1",
          name: "Legacy A",
          apiKeyRef: "LEGACY_KEY",
          modelsUrl: "https://legacy.example.test/models",
          protocol: "openai-compatible",
          futureRow: "keep",
        },
        legacyB: {
          baseUrl: "https://legacy-b.example.test",
          protocol: "anthropic",
          futureRow: 2,
        },
        ignored: { name: "No URL" },
        shared: {
          baseUrl: "https://shared.example.test/v1",
          name: "Legacy Shared",
          apiKeyRef: "SHARED_LEGACY",
        },
      },
    },
  },
}

describe("resolveSettingsPath", () => {
  it("matches legacy path precedence and resolves absolute paths", () => {
    const base = resolve("path-fixture")
    expect(resolveSettingsPath({ path: join(base, "custom.json"), configDir: join(base, "cfg"), env: { IH_CONFIG_DIR: join(base, "env") }, homeDir: join(base, "home") }))
      .toBe(join(base, "custom.json"))
    expect(resolveSettingsPath({ configDir: join(base, "cfg"), env: { IH_CONFIG_DIR: join(base, "env") }, homeDir: join(base, "home") }))
      .toBe(join(base, "cfg", "settings.json"))
    expect(resolveSettingsPath({ env: { IH_CONFIG_DIR: join(base, "env") }, homeDir: join(base, "home") }))
      .toBe(join(base, "env", "settings.json"))
    expect(resolveSettingsPath({ env: {}, homeDir: join(base, "home") }))
      .toBe(join(base, "home", ".i-harness", "settings.json"))
    // Legacy uses nullish coalescing: an explicitly empty IH_CONFIG_DIR is kept.
    expect(resolveSettingsPath({ env: { IH_CONFIG_DIR: "" }, homeDir: join(base, "home") }))
      .toBe(resolve("settings.json"))
    expect(resolveSettingsPath({ path: "relative/settings.json", env: {} })).toBe(resolve("relative/settings.json"))
  })

  it("reads IH_CONFIG_DIR from process.env when no injected env is provided", () => {
    const previous = process.env.IH_CONFIG_DIR
    const dir = resolve("path-env-fixture")
    try {
      process.env.IH_CONFIG_DIR = dir
      expect(resolveSettingsPath({ homeDir: resolve("ignored-home") })).toBe(join(dir, "settings.json"))
      delete process.env.IH_CONFIG_DIR
      expect(resolveSettingsPath({ homeDir: resolve("home-fixture") })).toBe(join(resolve("home-fixture"), ".i-harness", "settings.json"))
    } finally {
      if (previous === undefined) delete process.env.IH_CONFIG_DIR
      else process.env.IH_CONFIG_DIR = previous
    }
  })
})

describe("read compatibility", () => {
  it("matches the frozen legacy oracle for effective llm, migration base and revision", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    await writeJson(file, oracleFixture)
    const store = createProviderConfig({ path: file })
    const observed = await store.readObserved()
    expect(observed.kind).toBe("loaded")
    expect(observed.snapshot.llm).toEqual(oracleLlm)
    expect(observed.snapshot.canonicalLlm).toEqual(oracleCanonical)
    expect(observed.snapshot.revision).toBe(0)
    expect(observed.stamp).toEqual({ kind: "present", sha256: sha256(await fsp.readFile(file)) })
    expect(await store.load()).toEqual(observed.snapshot)
  })

  it("treats a missing document as normalized defaults without creating it", async () => {
    const root = await scratch()
    const file = join(root, "nested", "settings.json")
    const store = createProviderConfig({ path: file })
    const snapshot = await store.load()
    expect(snapshot).toEqual({
      llm: { providers: {}, defaultModel: { provider: "", model: "" } },
      canonicalLlm: { providers: {}, defaultModel: { provider: "", model: "" } },
      revision: 0,
      stamp: { kind: "missing" },
    })
    const observed = await store.readObserved()
    expect(observed.kind).toBe("missing")
    expect(observed.stamp).toEqual({ kind: "missing" })
    expect(observed.snapshot).toEqual(snapshot)
    await expect(fsp.stat(file)).rejects.toMatchObject({ code: "ENOENT" })
    await expect(fsp.stat(join(root, "nested"))).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("never writes or resolves credentials while reading", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    const credentials = join(root, "credentials.json")
    await writeJson(file, oracleFixture)
    await writeJson(credentials, { refs: { ALPHA_KEY: "credential-value-NEVER-EXPOSED" } })
    const before = await fsp.stat(file, { bigint: true })
    const beforeText = await fsp.readFile(file, "utf8")
    const beforeCredentials = await fsp.readFile(credentials, "utf8")
    const store = createProviderConfig({ path: file })
    const snapshot = await store.load()
    await store.readObserved()
    expect(JSON.stringify(snapshot)).not.toContain("credential-value-NEVER-EXPOSED")
    expect(JSON.stringify(snapshot)).not.toContain("futureProviderFlag")
    expect(JSON.stringify(snapshot)).not.toContain("futureOnly")
    expect(snapshot.llm.providers.alpha.apiKeyEnv).toBe("ALPHA_KEY")
    const after = await fsp.stat(file, { bigint: true })
    expect(await fsp.readFile(file, "utf8")).toBe(beforeText)
    expect(after.ino).toBe(before.ino)
    expect(after.mtimeNs).toBe(before.mtimeNs)
    expect(await fsp.readFile(credentials, "utf8")).toBe(beforeCredentials)
    expect((await fsp.readdir(root)).sort()).toEqual(["credentials.json", "settings.json"])
  })

  it("reads full-line comments transparently and keeps unknown sections unvalidated", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    const text = [
      "// leading comment",
      "{",
      "  # hash comment",
      "  \"instructions\": \"legacy-shape-not-owned\",",
      "  /* block",
      "     comment */",
      "  \"llm\": {",
      "    // provider block",
      "    \"providers\": { \"p\": { \"displayName\": \"Commented\" } },",
      "    \"defaultModel\": { \"provider\": \"p\", \"model\": \"m\" }",
      "  }",
      "}",
      "// trailing",
    ].join("\n")
    await fsp.writeFile(file, text)
    const store = createProviderConfig({ path: file })
    const observed = await store.readObserved()
    expect(observed.kind).toBe("loaded")
    expect(observed.snapshot.llm).toEqual({
      providers: { p: { displayName: "Commented" } },
      defaultModel: { provider: "p", model: "m" },
    })
    expect(await fsp.readFile(file, "utf8")).toBe(text)
  })

  it("degrades corrupt or non-object documents on tolerant load and rejects strict reads", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    const store = createProviderConfig({ path: file })
    for (const corrupt of ['{"llm": {', "[]", "null", '"text"']) {
      await fsp.writeFile(file, corrupt)
      const before = await fsp.readFile(file, "utf8")
      const snapshot = await store.load()
      expect(snapshot.llm).toEqual({ providers: {}, defaultModel: { provider: "", model: "" } })
      expect(snapshot.canonicalLlm).toEqual({ providers: {}, defaultModel: { provider: "", model: "" } })
      expect(snapshot.revision).toBe(0)
      expect(snapshot.stamp).toEqual({ kind: "present", sha256: sha256(corrupt) })
      const error = await store.readObserved().then(() => null, (caught) => caught)
      expect(error).toBeInstanceOf(ProviderConfigReadError)
      expect(error.name).toBe("ProviderConfigReadError")
      expect(error.code).toBe("provider-config-read")
      expect(error.message).toBe("invalid settings: expected a valid document object")
      expect(await fsp.readFile(file, "utf8")).toBe(before)
    }
  })

  it("reports unreadable paths distinctly on tolerant load and rejects strict reads", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    await fsp.mkdir(file)
    const store = createProviderConfig({ path: file })
    const snapshot = await store.load()
    expect(snapshot.llm).toEqual({ providers: {}, defaultModel: { provider: "", model: "" } })
    expect(snapshot.stamp.kind).toBe("unreadable")
    expect(typeof snapshot.stamp.code).toBe("string")
    const error = await store.readObserved().then(() => null, (caught) => caught)
    expect(error).toBeInstanceOf(ProviderConfigReadError)
    expect(error.code).toBe("provider-config-read")
    expect(error.message).toBe("invalid settings: cannot read document")
    expect((await fsp.stat(file)).isDirectory()).toBe(true)
  })
})

describe("normalization helpers", () => {
  it("keeps legacy aliases, invalid-field degradation and absent-vs-false distinctions", () => {
    const normalized = normalizeLlm({
      providers: {
        p: {
          baseURL: "https://example.test/openai/v1",
          protocol: "openai-compatible",
          usageInStream: false,
          promptCache: { mode: "automatic" },
          headers: { ok: "yes", empty: "", n: 1 },
          models: ["", "m1", { id: "m2", contextWindow: 0, maxTokens: 1.5, inputModalities: ["image", "audio", "image"] }],
        },
        bad: { apiKeyEnv: "", baseURL: "https://example.test/v1", protocol: "nope", promptCache: { mode: "automatic", retention: "2m" } },
        unknownOnly: { futureField: true },
      },
      defaultModel: { provider: "", model: "m1", reasoningEffort: "none" },
    })
    expect(normalized).toEqual({
      providers: {
        p: {
          baseURL: "https://example.test/openai",
          usageInStream: false,
          promptCache: { mode: "automatic" },
          headers: { ok: "yes" },
          models: [{ id: "m1" }, { id: "m2", inputModalities: ["image"] }],
        },
        bad: { baseURL: "https://example.test" },
      },
      defaultModel: { provider: "", model: "m1", reasoningEffort: "off" },
    })
  })
})
