import { describe, expect, it } from "vitest"
import * as fsp from "node:fs/promises"
import { join } from "node:path"
import {
  ProviderConfigConflictError,
  ProviderConfigReadError,
  ProviderConfigValidationError,
  createProviderConfig,
} from "@ih-neo/provider-config"
import { readJson, scratch, sha256, writeJson } from "./helpers.mjs"

function parseWritten(text) {
  const structural = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .filter((line) => {
      const trimmed = line.trim()
      return !(trimmed === "" || /^(\/\/|#|\/\*|\*|\*\/)/.test(trimmed) || /^\*\//.test(trimmed))
    })
  return JSON.parse(structural.join("\n"))
}

async function initialStore(root, path = join(root, "settings.json")) {
  const store = createProviderConfig({ path })
  const snapshot = await store.setLlm({
    providers: {
      p: {
        displayName: "P",
        protocol: "openai-completions",
        baseURL: "https://p.example.test/v1",
        apiKeyEnv: "P_KEY",
        models: [{ id: "m1", contextWindow: 4096 }],
      },
      q: { protocol: "gemini", models: [{ id: "m2" }] },
    },
    defaultModel: { provider: "p", model: "m1" },
  })
  return { store, path, snapshot }
}

// Frozen legacy oracle from mutateSection("llm", ops, store, 0) on the fixture.
const legacyFixture = {
  llm: {
    providers: {
      alpha: {
        displayName: "Alpha",
        protocol: "openai-responses",
        baseURL: "https://api.example.test/v1",
        apiKeyEnv: "ALPHA_KEY",
        headers: { "x-gateway": "one" },
        usageInStream: false,
        promptCache: { mode: "automatic", retention: "5m" },
        models: [{ id: "m1", name: "Model One", contextWindow: 65536, maxTokens: 2048 }, "m2"],
      },
      beta: { protocol: "gemini", baseURL: "https://b.example.test/api/v1" },
    },
    defaultModel: { provider: "alpha", model: "m1", reasoningEffort: "none" },
    videoAudio: { provider: "beta", model: "m2" },
  },
}
const legacyOps = [
  { op: "set", path: ["providers", "alpha", "models", "0", "name"], value: "Renamed Model" },
  { op: "set", path: ["providers", "alpha", "displayName"], value: "Alpha Two" },
  { op: "set", path: ["defaultModel", "reasoningEffort"], value: "high" },
  { op: "set", path: ["providers", "new", "protocol"], value: "bedrock" },
]
const legacyExpectedLlm = {
  videoAudio: { provider: "beta", model: "m2" },
  providers: {
    alpha: {
      apiKeyEnv: "ALPHA_KEY",
      baseURL: "https://api.example.test",
      displayName: "Alpha Two",
      models: [
        { id: "m1", name: "Renamed Model", contextWindow: 65536, maxTokens: 2048 },
        { id: "m2" },
      ],
      headers: { "x-gateway": "one" },
      usageInStream: false,
      promptCache: { mode: "automatic", retention: "5m" },
      protocol: "openai-responses",
    },
    beta: { baseURL: "https://b.example.test/api", protocol: "gemini" },
    new: { protocol: "bedrock" },
  },
  defaultModel: { provider: "alpha", model: "m1", reasoningEffort: "high" },
}

describe("setLlm", () => {
  it("creates a pretty-2 document atomically with llm and revision metadata only", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    const store = createProviderConfig({ path: file })
    const snapshot = await store.setLlm({
      providers: {
        p: {
          protocol: "openai-completions",
          baseURL: "https://p.example.test/v1/",
          displayName: "Provider P",
          apiKeyEnv: "P_KEY",
          models: [{ id: "m", contextWindow: 4096 }],
        },
      },
      defaultModel: { provider: "p", model: "m" },
    })
    const text = await fsp.readFile(file, "utf8")
    expect(text.endsWith("\n")).toBe(false)
    expect(text).toBe(JSON.stringify(JSON.parse(text), null, 2))
    const doc = JSON.parse(text)
    expect(doc.llm).toEqual({
      providers: {
        p: {
          protocol: "openai-completions",
          baseURL: "https://p.example.test",
          displayName: "Provider P",
          apiKeyEnv: "P_KEY",
          models: [{ id: "m", contextWindow: 4096 }],
        },
      },
      defaultModel: { provider: "p", model: "m" },
    })
    expect(await readJson(file)).toEqual({ llm: doc.llm, _revision: { llm: 1 } })
    expect(snapshot.revision).toBe(1)
    expect(snapshot.stamp).toEqual({ kind: "present", sha256: sha256(text) })
    expect(await store.load()).toEqual(snapshot)
    expect((await fsp.readdir(root)).sort()).toEqual(["settings.json"])
    if (process.platform !== "win32") {
      expect((await fsp.stat(file)).mode & 0o777).toBe(0o600)
    }
  })

  it("rejects stale revisions with the stable conflict class/code without touching the file", async () => {
    const root = await scratch()
    const { store, path } = await initialStore(root)
    const before = await fsp.readFile(path, "utf8")
    const staleSet = await store
      .setLlm({ providers: { p: { displayName: "Stale" } }, defaultModel: { provider: "p", model: "m1" } }, { expectedRevision: 0 })
      .then(() => null, (error) => error)
    expect(staleSet).toBeInstanceOf(ProviderConfigConflictError)
    expect(staleSet.name).toBe("ProviderConfigConflictError")
    expect(staleSet.code).toBe("settings-section-conflict")
    expect(staleSet.expected).toBe(0)
    expect(staleSet.actual).toBe(1)
    const staleMutate = await store
      .mutateLlm([{ op: "set", path: ["providers", "p", "displayName"], value: "Stale" }], { expectedRevision: 0 })
      .then(() => null, (error) => error)
    expect(staleMutate).toBeInstanceOf(ProviderConfigConflictError)
    expect(staleMutate.code).toBe("settings-section-conflict")
    expect(await fsp.readFile(path, "utf8")).toBe(before)

    await store.setLlm(
      { providers: { p: { displayName: "Fresh", protocol: "openai-completions" } }, defaultModel: { provider: "p", model: "m1" } },
      { expectedRevision: 1 },
    )
    expect((await store.load()).revision).toBe(2)
    const afterFresh = await fsp.readFile(path, "utf8")
    const oldGuard = await store
      .mutateLlm([{ op: "set", path: ["defaultModel", "model"], value: "m2" }], { expectedRevision: 1 })
      .then(() => null, (error) => error)
    expect(oldGuard).toBeInstanceOf(ProviderConfigConflictError)
    expect(oldGuard.expected).toBe(1)
    expect(oldGuard.actual).toBe(2)
    expect(await fsp.readFile(path, "utf8")).toBe(afterFresh)
  })

  it("rejects a stale guard before validating mutation ops (stale client gets conflict, not validation)", async () => {
    const root = await scratch()
    const { store, path } = await initialStore(root)
    const before = await fsp.readFile(path, "utf8")
    const error = await store
      .mutateLlm([{ op: "set", path: ["providers", "p", "unknownField"], value: 1 }], { expectedRevision: 99 })
      .then(() => null, (caught) => caught)
    expect(error).toBeInstanceOf(ProviderConfigConflictError)
    expect(error.expected).toBe(99)
    expect(error.actual).toBe(1)
    expect(await fsp.readFile(path, "utf8")).toBe(before)
  })

  it("rejects a missing-file guard mismatch without creating the document", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    const store = createProviderConfig({ path: file })
    const error = await store
      .setLlm({}, { expectedRevision: 1 })
      .then(() => null, (caught) => caught)
    expect(error).toBeInstanceOf(ProviderConfigConflictError)
    expect(error.expected).toBe(1)
    expect(error.actual).toBe(0)
    await expect(fsp.stat(file)).rejects.toMatchObject({ code: "ENOENT" })
  })

  it("rejects non-object input and bad options with stable validation errors", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    const store = createProviderConfig({ path: file })
    for (const bad of [null, [], "x", 4]) {
      await expect(store.setLlm(bad)).rejects.toBeInstanceOf(ProviderConfigValidationError)
    }
    await expect(store.setLlm({}, { expectedRevision: -1 })).rejects.toBeInstanceOf(ProviderConfigValidationError)
    await expect(store.setLlm({}, { expectedStamp: { kind: "present" } })).rejects.toBeInstanceOf(ProviderConfigValidationError)
    await expect(fsp.stat(file)).rejects.toMatchObject({ code: "ENOENT" })
  })
})

describe("mutateLlm", () => {
  it("matches the frozen legacy mutateSection llm view and advances only the llm revision", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    await writeJson(file, { ...legacyFixture, _revision: { llm: 0, onboarding: 4, instructions: 2 }, customTop: "keep" })
    const store = createProviderConfig({ path: file })
    const snapshot = await store.mutateLlm(legacyOps, { expectedRevision: 0 })
    expect(snapshot.llm).toEqual(legacyExpectedLlm)
    expect(snapshot.canonicalLlm).toEqual(legacyExpectedLlm)
    expect(snapshot.revision).toBe(1)
    expect(snapshot.stamp.sha256).toBe(sha256(await fsp.readFile(file)))
    const doc = await readJson(file)
    expect(doc.customTop).toBe("keep")
    expect(doc._revision).toEqual({ llm: 1, onboarding: 4, instructions: 2 })
    expect(doc.llm).toEqual(legacyExpectedLlm)
  })

  it("supports set/unset path ops and keeps no-op mutations write-free", async () => {
    const root = await scratch()
    const { store, path } = await initialStore(root)
    const beforeText = await fsp.readFile(path, "utf8")
    const before = await fsp.stat(path, { bigint: true })
    const noop = await store.mutateLlm([{ op: "set", path: ["providers", "p", "displayName"], value: "P" }], { expectedRevision: 1 })
    expect(noop.revision).toBe(1)
    expect(await store.mutateLlm([])).toMatchObject({ revision: 1 })
    expect(await store.mutateLlm([{ op: "unset", path: ["providers", "missing"] }])).toMatchObject({ revision: 1 })
    const afterNoop = await fsp.stat(path, { bigint: true })
    expect(await fsp.readFile(path, "utf8")).toBe(beforeText)
    expect(afterNoop.ino).toBe(before.ino)
    expect(afterNoop.mtimeNs).toBe(before.mtimeNs)

    let snapshot = await store.mutateLlm([
      { op: "set", path: ["providers", "p", "displayName"], value: "P2" },
      { op: "set", path: ["providers", "p", "models", "1"], value: { id: "m1b", name: "Second" } },
      { op: "set", path: ["providers", "q", "promptCache"], value: { mode: "automatic" } },
      { op: "set", path: ["providers", "q", "promptCache", "retention"], value: "1h" },
      { op: "unset", path: ["providers", "q", "protocol"] },
    ], { expectedRevision: 1 })
    expect(snapshot.revision).toBe(2)
    expect(snapshot.canonicalLlm.providers.p?.displayName).toBe("P2")
    expect(snapshot.canonicalLlm.providers.p?.models).toEqual([
      { id: "m1", contextWindow: 4096 },
      { id: "m1b", name: "Second" },
    ])
    expect(snapshot.canonicalLlm.providers.q).toEqual({ models: [{ id: "m2" }], promptCache: { mode: "automatic", retention: "1h" } })

    snapshot = await store.mutateLlm([
      { op: "unset", path: ["providers", "p", "models", "0"] },
      { op: "unset", path: ["providers", "q"] },
    ], { expectedRevision: 2 })
    expect(snapshot.revision).toBe(3)
    expect(snapshot.canonicalLlm.providers.p?.models).toEqual([{ id: "m1b", name: "Second" }])
    expect(snapshot.canonicalLlm.providers.q).toBeUndefined()
  })

  it("rejects invalid ops and values without writing or bumping the revision", async () => {
    const root = await scratch()
    const { store, path } = await initialStore(root)
    const beforeText = await fsp.readFile(path, "utf8")
    const cases = [
      [[{ op: "set", path: ["providers", "p", "unknownField"], value: 1 }], /unknown field/],
      [[{ op: "set", path: ["providers", "p", "protocol"], value: "openai-compatible" }], /expected one of/],
      [[{ op: "set", path: ["providers", "p", "models", "0", "contextWindow"], value: 0 }], /expected a positive integer/],
      [[{ op: "set", path: ["providers", "p", "models", "0", "contextWindow"], value: 1.5 }], /expected a positive integer/],
      [[{ op: "set", path: ["providers", "p", "models", "0", "inputModalities"], value: ["audio"] }], /expected one of/],
      [[{ op: "set", path: ["providers", "p", "promptCache", "retention"], value: "1h" }], /promptCache\.mode: required field/],
      [[{ op: "set", path: ["providers", "p", "promptCache"], value: { mode: "automatic", retention: "2m" } }], /expected one of/],
      [[{ op: "set", path: ["providers", "p", "usageInStream"], value: "false" }], /expected boolean/],
      [[{ op: "set", path: ["defaultModel", "provider"], value: "" }], /expected non-empty string/],
      [[{ op: "set", path: ["defaultModel", "reasoningEffort"], value: "turbo" }], /expected one of/],
      [[{ op: "set", path: ["providers", "p", "models", "9", "name"], value: "X" }], /out of bounds/],
      [[{ op: "set", path: ["providers", "p", "models", "x", "name"], value: "X" }], /expected array index/],
      [[{ op: "set", path: ["providers", "p", "baseURL", "nested"], value: "x" }], /cannot descend into non-object/],
      [[{ op: "set", path: ["__proto__", "polluted"], value: true }], /invalid mutation path/],
      [[{ op: "set", path: [], value: true }], /invalid mutation path/],
      [[{ op: "rename", path: ["providers", "p"] }], /expected "set" or "unset"/],
      [[{ op: "set", path: "providers.p" }], /array of strings/],
      ["not-an-array", /ops: expected array/],
    ]
    for (const [ops, pattern] of cases) {
      const error = await store.mutateLlm(ops, { expectedRevision: 1 }).then(() => null, (caught) => caught)
      expect(error, JSON.stringify(ops)).toBeInstanceOf(ProviderConfigValidationError)
      expect(error.name).toBe("ProviderConfigValidationError")
      expect(error.code).toBe("settings-section-validation")
      expect(error.message).toMatch(pattern)
    }
    expect(await fsp.readFile(path, "utf8")).toBe(beforeText)
    expect((await store.load()).revision).toBe(1)
    expect(Object.prototype.polluted).toBeUndefined()
  })
})

describe("unknown fields, comments and replacement", () => {
  const richDoc = {
    customTop: { keep: ["x", 1] },
    _revision: { llm: 0, onboarding: 7, instructions: 2 },
    llm: {
      llmFuture: { enabled: true },
      providers: {
        alpha: {
          displayName: "Alpha",
          protocol: "openai-responses",
          baseURL: "https://api.example.test/v1",
          apiKeyEnv: "ALPHA_KEY",
          headers: { "x-gateway": "one" },
          usageInStream: false,
          promptCache: { mode: "automatic", retention: "5m" },
          futureProviderFlag: { nested: true },
          models: [
            { id: "m1", name: "Model One", contextWindow: 65536, maxTokens: 2048, futureModelFlag: 7 },
            "m2",
          ],
        },
        peer: { protocol: "gemini", futurePeer: "keep" },
        gamma: { displayName: "Gamma" },
        ghost: { futureOnly: { keep: true } },
      },
      defaultModel: { provider: "alpha", model: "m1", reasoningEffort: "none", futureDm: "keep" },
      videoAudio: { provider: "peer", model: "m2", futureVa: 1 },
    },
  }

  async function commentedFixture(root) {
    const file = join(root, "settings.json")
    const lines = JSON.stringify(richDoc, null, 2).split("\n")
    const out = ["// leading comment"]
    for (const line of lines) {
      if (line.includes('"providers": {')) {
        out.push("  // providers block")
        out.push("  // repeated comment")
        out.push("  // repeated comment")
      }
      if (line.includes('"displayName": "Alpha"')) out.push("    /* inline block */")
      out.push(line)
    }
    out.push("// trailing comment")
    out.push("")
    await fsp.writeFile(file, out.join("\n"))
    return file
  }

  it("preserves unknown top-level, llm, provider, model and legacy tui fields across mutateLlm", async () => {
    const root = await scratch()
    const file = await commentedFixture(root)
    const before = await fsp.readFile(file, "utf8")
    const store = createProviderConfig({ path: file })
    const snapshot = await store.mutateLlm([
      { op: "set", path: ["providers", "alpha", "displayName"], value: "Alpha Two" },
      { op: "set", path: ["providers", "alpha", "models", "0", "name"], value: "Renamed" },
      { op: "set", path: ["providers", "alpha", "models", "0", "id"], value: "m1-renamed" },
      { op: "set", path: ["defaultModel", "reasoningEffort"], value: "high" },
      { op: "set", path: ["providers", "new", "protocol"], value: "bedrock" },
      { op: "unset", path: ["providers", "gamma"] },
    ])
    expect(snapshot.revision).toBe(1)
    expect(snapshot.llm.providers.alpha?.displayName).toBe("Alpha Two")
    expect(snapshot.llm.providers.alpha?.models?.[0]).toEqual({
      id: "m1-renamed",
      name: "Renamed",
      contextWindow: 65536,
      maxTokens: 2048,
    })
    expect(snapshot.llm.providers.ghost).toBeUndefined()
    expect(snapshot.llm.providers.gamma).toBeUndefined()
    expect(snapshot.llm.providers.new).toEqual({ protocol: "bedrock" })
    expect(snapshot.llm.defaultModel).toEqual({ provider: "alpha", model: "m1", reasoningEffort: "high" })

    const text = await fsp.readFile(file, "utf8")
    for (const comment of [
      "// leading comment",
      "// providers block",
      "// repeated comment",
      "/* inline block */",
      "// trailing comment",
    ]) {
      expect(text).toContain(comment)
    }
    expect(text.match(/\/\/ repeated comment/g)).toHaveLength(2)
    expect(before.match(/\/\/ repeated comment/g)).toHaveLength(2)
    const written = parseWritten(text)
    expect(written.customTop).toEqual(richDoc.customTop)
    expect(written._revision).toEqual({ llm: 1, onboarding: 7, instructions: 2 })
    expect(written.llm.llmFuture).toEqual({ enabled: true })
    expect(written.llm.providers.alpha.futureProviderFlag).toEqual({ nested: true })
    expect(written.llm.providers.alpha.models).toEqual([
      {
        id: "m1-renamed",
        name: "Renamed",
        contextWindow: 65536,
        maxTokens: 2048,
        futureModelFlag: 7,
      },
      { id: "m2" },
    ])
    expect(written.llm.providers.peer).toEqual({ protocol: "gemini", futurePeer: "keep" })
    expect(written.llm.providers.ghost).toEqual({ futureOnly: { keep: true } })
    expect(written.llm.providers.gamma).toBeUndefined()
    expect(written.llm.defaultModel).toEqual({
      provider: "alpha",
      model: "m1",
      reasoningEffort: "high",
      futureDm: "keep",
    })
    expect(written.llm.videoAudio).toEqual({ provider: "peer", model: "m2", futureVa: 1 })
  })

  it("preserves unknown fields across setLlm replacement and accepts unknown input extras", async () => {
    const root = await scratch()
    const file = await commentedFixture(root)
    const store = createProviderConfig({ path: file })
    await store.mutateLlm([{ op: "set", path: ["providers", "alpha", "models", "0", "id"], value: "m1-renamed" }])
    const next = await store.setLlm({
      providers: {
        alpha: {
          displayName: "Alpha Replaced",
          protocol: "openai-responses",
          models: [{ id: "m1-renamed", name: "Kept Unknown", futureInputModel: "new-model-unknown" }],
        },
        fresh: { protocol: "bedrock", inputFuture: "new-provider-unknown" },
      },
      defaultModel: { provider: "fresh", model: "fm", inputDmFuture: "dm-unknown" },
      inputLlmFuture: "new-llm-unknown",
    })
    expect(next.revision).toBe(2)
    expect(next.canonicalLlm.providers.peer).toBeUndefined()
    expect(next.canonicalLlm.providers.fresh).toEqual({ protocol: "bedrock" })
    const text = await fsp.readFile(file, "utf8")
    for (const comment of ["// leading comment", "// providers block", "// repeated comment", "/* inline block */", "// trailing comment"]) {
      expect(text).toContain(comment)
    }
    const written = parseWritten(text)
    expect(written.customTop).toEqual(richDoc.customTop)
    expect(written._revision).toEqual({ llm: 2, onboarding: 7, instructions: 2 })
    expect(written.llm.llmFuture).toEqual({ enabled: true })
    expect(written.llm.inputLlmFuture).toBe("new-llm-unknown")
    expect(written.llm.providers.alpha.futureProviderFlag).toEqual({ nested: true })
    expect(written.llm.providers.alpha.models).toEqual([
      {
        id: "m1-renamed",
        name: "Kept Unknown",
        futureModelFlag: 7,
        futureInputModel: "new-model-unknown",
      },
    ])
    expect(written.llm.providers.fresh).toEqual({ protocol: "bedrock", inputFuture: "new-provider-unknown" })
    expect(written.llm.providers.ghost).toEqual({ futureOnly: { keep: true } })
    expect(written.llm.providers.peer).toBeUndefined()
    expect(written.llm.defaultModel).toEqual({
      provider: "fresh",
      model: "fm",
      futureDm: "keep",
      inputDmFuture: "dm-unknown",
    })
    expect(written.llm.videoAudio).toEqual({ futureVa: 1 })
  })
})

describe("review regressions: videoAudio unknown fields, dirty known values, newlines", () => {
  it("preserves unknown videoAudio subfields across unrelated mutate and set even when known fields are absent or invalid", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    await writeJson(file, {
      llm: {
        videoAudio: { futureVa: { keep: true } },
        providers: { p: { displayName: "P" } },
        defaultModel: { provider: "p", model: "m" },
      },
      _revision: { llm: 0 },
    })
    const store = createProviderConfig({ path: file })
    const afterMutate = await store.mutateLlm([
      { op: "set", path: ["providers", "p", "displayName"], value: "P2" },
    ])
    expect(afterMutate.llm.videoAudio).toBeUndefined()
    expect(afterMutate.canonicalLlm.videoAudio).toBeUndefined()
    let written = await readJson(file)
    expect(written.llm.videoAudio).toEqual({ futureVa: { keep: true } })

    const afterSet = await store.setLlm({
      providers: { next: { displayName: "Next" } },
      defaultModel: { provider: "next", model: "m2" },
    })
    expect(afterSet.llm.videoAudio).toBeUndefined()
    written = await readJson(file)
    expect(written.llm.videoAudio).toEqual({ futureVa: { keep: true } })
  })

  it("preserves unknown videoAudio subfields alongside valid known fields on mutate and set", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    await writeJson(file, {
      llm: {
        videoAudio: { provider: "p", model: "v1", futureVa: 1 },
        providers: { p: { displayName: "P" } },
        defaultModel: { provider: "p", model: "m" },
      },
      _revision: { llm: 0 },
    })
    const store = createProviderConfig({ path: file })
    const mutated = await store.mutateLlm([
      { op: "set", path: ["videoAudio", "model"], value: "v2" },
    ])
    expect(mutated.llm.videoAudio).toEqual({ provider: "p", model: "v2" })
    let written = await readJson(file)
    expect(written.llm.videoAudio).toEqual({ futureVa: 1, provider: "p", model: "v2" })

    const afterSet = await store.setLlm({
      providers: { p: { displayName: "P" } },
      defaultModel: { provider: "p", model: "m" },
      videoAudio: { provider: "q", model: "v3", inputVa: "kept" },
    })
    expect(afterSet.llm.videoAudio).toEqual({ provider: "q", model: "v3" })
    written = await readJson(file)
    expect(written.llm.videoAudio).toEqual({
      futureVa: 1,
      inputVa: "kept",
      provider: "q",
      model: "v3",
    })

    await store.setLlm({
      providers: { p: { displayName: "P" } },
      defaultModel: { provider: "p", model: "m" },
    })
    written = await readJson(file)
    expect(written.llm.videoAudio).toEqual({ futureVa: 1, inputVa: "kept" })

    await writeJson(file, {
      llm: {
        videoAudio: { provider: "p", model: "", futureOnlyKnown: "drop-known-only" },
        providers: { p: { displayName: "P" } },
        defaultModel: { provider: "p", model: "m" },
      },
      _revision: { llm: 0 },
    })
    await store.mutateLlm([{ op: "set", path: ["providers", "p", "displayName"], value: "P3" }])
    written = await readJson(file)
    expect(written.llm.videoAudio).toEqual({ futureOnlyKnown: "drop-known-only" })

    await writeJson(file, {
      llm: {
        videoAudio: { provider: "p", model: "" },
        providers: { p: { displayName: "P" } },
        defaultModel: { provider: "p", model: "m" },
      },
      _revision: { llm: 0 },
    })
    await store.mutateLlm([{ op: "set", path: ["providers", "p", "displayName"], value: "P4" }])
    written = await readJson(file)
    expect(written.llm).not.toHaveProperty("videoAudio")
  })

  it("cleans dirty known provider fields on write while retaining unknown-only providers and fields", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    await writeJson(file, {
      llm: {
        providers: {
          ghost: { futureOnly: true, promptCache: { retention: "1h" } },
          dirtyOnly: { promptCache: { retention: "1h" }, apiKeyEnv: "", protocol: "bogus" },
          partial: {
            displayName: "Partial",
            protocol: "bogus",
            apiKeyEnv: "",
            promptCache: { retention: "1h" },
            futureProvider: "keep",
          },
          valid: { displayName: "Valid" },
        },
        defaultModel: { provider: "valid", model: "m" },
      },
      _revision: { llm: 0 },
    })
    const store = createProviderConfig({ path: file })
    const snapshot = await store.mutateLlm([
      { op: "set", path: ["providers", "valid", "displayName"], value: "Updated" },
    ], { expectedRevision: 0 })
    expect(snapshot.canonicalLlm.providers).toEqual({
      partial: { displayName: "Partial" },
      valid: { displayName: "Updated" },
    })
    const written = await readJson(file)
    expect(written.llm.providers).toEqual({
      ghost: { futureOnly: true },
      partial: { futureProvider: "keep", displayName: "Partial" },
      valid: { displayName: "Updated" },
    })

    // Re-dirty the unknown-only provider to verify setLlm also strips invalid
    // known fields while keeping legitimate unknown-only fields.
    const redirtied = await readJson(file)
    redirtied.llm.providers.ghost = { futureOnly: true, promptCache: { retention: "1h" } }
    await writeJson(file, redirtied)
    const replaced = await store.setLlm({
      providers: { valid: { displayName: "Set" } },
      defaultModel: { provider: "valid", model: "m" },
    }, { expectedRevision: 1 })
    expect(replaced.canonicalLlm.providers).toEqual({ valid: { displayName: "Set" } })
    const afterSet = await readJson(file)
    expect(afterSet.llm.providers).toEqual({
      ghost: { futureOnly: true },
      valid: { displayName: "Set" },
    })
  })

  it("drops invalid model rows after unsetting id without losing unknown fields on remaining valid rows", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    await writeJson(file, {
      llm: {
        providers: {
          p: {
            displayName: "P",
            futureProvider: "keep",
            models: [
              { id: "m1", name: "One", futureModel: "drop-with-row" },
              { id: "m2", name: "Two", futureModel2: "keep2" },
            ],
          },
          onlyModels: { models: [{ id: "solo", futureSolo: "drop-with-row" }] },
        },
        defaultModel: { provider: "p", model: "m1" },
      },
      _revision: { llm: 0 },
    })
    const store = createProviderConfig({ path: file })
    const snapshot = await store.mutateLlm([
      { op: "unset", path: ["providers", "p", "models", "0", "id"] },
      { op: "unset", path: ["providers", "onlyModels", "models", "0", "id"] },
    ], { expectedRevision: 0 })
    expect(snapshot.revision).toBe(1)
    expect(snapshot.canonicalLlm.providers).toEqual({
      p: { displayName: "P", models: [{ id: "m2", name: "Two" }] },
    })
    const written = await readJson(file)
    expect(written.llm.providers).toEqual({
      p: {
        futureProvider: "keep",
        displayName: "P",
        models: [{ futureModel2: "keep2", id: "m2", name: "Two" }],
      },
    })
    expect(written.llm.providers.p.models).toHaveLength(1)
    expect(JSON.stringify(written)).not.toContain("drop-with-row")
  })

  it("keeps a trailing newline on existing files while new files stay newline-free", async () => {
    const root = await scratch()
    const file = join(root, "existing.json")
    await fsp.writeFile(
      file,
      JSON.stringify(
        {
          llm: { providers: { p: { displayName: "P" } }, defaultModel: { provider: "p", model: "m" } },
          _revision: { llm: 0 },
        },
        null,
        2,
      ) + "\n",
    )
    const store = createProviderConfig({ path: file })
    await store.mutateLlm([{ op: "set", path: ["providers", "p", "displayName"], value: "P2" }])
    const mutatedText = await fsp.readFile(file, "utf8")
    expect(mutatedText.endsWith("}\n")).toBe(true)
    expect(mutatedText.endsWith("}\n\n")).toBe(false)
    expect(JSON.parse(mutatedText).llm.providers.p.displayName).toBe("P2")

    await store.setLlm({
      providers: { p: { displayName: "P3" } },
      defaultModel: { provider: "p", model: "m" },
    })
    const setText = await fsp.readFile(file, "utf8")
    expect(setText.endsWith("}\n")).toBe(true)
    expect(setText.endsWith("}\n\n")).toBe(false)
    expect(JSON.parse(setText).llm.providers.p.displayName).toBe("P3")

    const newFile = join(root, "new.json")
    const newStore = createProviderConfig({ path: newFile })
    await newStore.setLlm({ providers: { p: { displayName: "New" } }, defaultModel: { provider: "p", model: "m" } })
    const newText = await fsp.readFile(newFile, "utf8")
    expect(newText.endsWith("}")).toBe(true)
    expect(newText.endsWith("\n")).toBe(false)
  })
})

describe("concurrency, external edits and failures", () => {
  it("queues writes across two store instances so concurrent provider edits and unknown fields survive", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    await writeJson(file, {
      customTop: "keep",
      llm: {
        providers: {
          p1: { displayName: "P1", futureP1: "keep", models: [{ id: "a", futureA: 1 }] },
          p2: { displayName: "P2", futureP2: "keep" },
        },
        defaultModel: { provider: "p1", model: "a" },
        llmFuture: "keep",
      },
      tui: { keep: true },
      _revision: { llm: 0 },
    })
    const first = createProviderConfig({ path: file })
    const second = createProviderConfig({ path: file })
    const [a, b] = await Promise.all([
      first.mutateLlm([{ op: "set", path: ["providers", "p1", "displayName"], value: "One" }]),
      second.mutateLlm([
        { op: "set", path: ["providers", "p2", "displayName"], value: "Two" },
        { op: "set", path: ["providers", "p3", "displayName"], value: "Three" },
      ]),
    ])
    expect([a.revision, b.revision].sort()).toEqual([1, 2])
    const final = await first.load()
    expect(final.revision).toBe(2)
    expect(final.llm.providers).toEqual({
      p1: { displayName: "One", models: [{ id: "a" }] },
      p2: { displayName: "Two" },
      p3: { displayName: "Three" },
    })
    const doc = await readJson(file)
    expect(doc.customTop).toBe("keep")
    expect(doc.tui).toEqual({ keep: true })
    expect(doc.llm.llmFuture).toBe("keep")
    expect(doc.llm.providers.p1.futureP1).toBe("keep")
    expect(doc.llm.providers.p1.models[0].futureA).toBe(1)
    expect(doc.llm.providers.p2.futureP2).toBe("keep")
  })

  it("lets exactly one queued guarded writer win and rejects the other with conflict", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    const setup = createProviderConfig({ path: file })
    await setup.setLlm({ providers: { p: { displayName: "P" } }, defaultModel: { provider: "p", model: "m" } })
    const first = createProviderConfig({ path: file })
    const second = createProviderConfig({ path: file })
    const results = await Promise.allSettled([
      first.mutateLlm([{ op: "set", path: ["providers", "p", "displayName"], value: "First" }], { expectedRevision: 1 }),
      second.mutateLlm([{ op: "set", path: ["providers", "p", "displayName"], value: "Second" }], { expectedRevision: 1 }),
    ])
    const fulfilled = results.filter((result) => result.status === "fulfilled")
    const rejected = results.filter((result) => result.status === "rejected")
    expect(fulfilled).toHaveLength(1)
    expect(rejected).toHaveLength(1)
    expect(rejected[0].reason).toBeInstanceOf(ProviderConfigConflictError)
    expect(rejected[0].reason.code).toBe("settings-section-conflict")
    expect(rejected[0].reason.expected).toBe(1)
    expect(rejected[0].reason.actual).toBe(2)
    const final = await setup.load()
    expect(final.revision).toBe(2)
    expect(["First", "Second"]).toContain(final.llm.providers.p?.displayName)
  })

  it("detects external edits via source stamps and merges fresh state for unguarded writes", async () => {
    const root = await scratch()
    const { store, path } = await initialStore(root)
    const observed = await store.readObserved()
    expect(observed.kind).toBe("loaded")
    const originalStamp = observed.stamp

    // External writer changes content without bumping _revision.
    const doc = await readJson(path)
    doc.llm.providers.p.displayName = "Edited Outside"
    doc.llm.providers.external = { displayName: "Ghost From Outside" }
    doc.customTop = "external-change"
    await writeJson(path, doc)
    const afterEdit = await store.readObserved()
    expect(afterEdit.stamp.kind).toBe("present")
    expect(afterEdit.stamp.sha256).not.toBe(originalStamp.sha256)
    expect(afterEdit.snapshot.revision).toBe(1)

    const stampError = await store
      .mutateLlm([{ op: "set", path: ["providers", "p", "displayName"], value: "Mine" }], {
        expectedRevision: 1,
        expectedStamp: originalStamp,
      })
      .then(() => null, (error) => error)
    expect(stampError).toBeInstanceOf(ProviderConfigConflictError)
    expect(stampError.code).toBe("settings-section-conflict")
    expect((await store.load()).llm.providers.p?.displayName).toBe("Edited Outside")

    const merged = await store.mutateLlm(
      [{ op: "set", path: ["providers", "q", "displayName"], value: "Mine" }],
      { expectedRevision: 1, expectedStamp: afterEdit.stamp },
    )
    expect(merged.revision).toBe(2)
    expect(merged.llm.providers.p?.displayName).toBe("Edited Outside")
    expect(merged.llm.providers.external?.displayName).toBe("Ghost From Outside")
    expect(merged.llm.providers.q?.displayName).toBe("Mine")
    expect((await readJson(path)).customTop).toBe("external-change")
  })

  it("rejects external edits that bump the revision under a stale guard", async () => {
    const root = await scratch()
    const { store, path } = await initialStore(root)
    const before = await store.readObserved()
    const doc = await readJson(path)
    doc.llm.providers.p.displayName = "External Revision"
    doc._revision = { llm: 5 }
    await writeJson(path, doc)
    const error = await store
      .mutateLlm([{ op: "set", path: ["defaultModel", "model"], value: "m2" }], { expectedRevision: before.snapshot.revision })
      .then(() => null, (caught) => caught)
    expect(error).toBeInstanceOf(ProviderConfigConflictError)
    expect(error.expected).toBe(1)
    expect(error.actual).toBe(5)
    expect((await store.load()).llm.providers.p?.displayName).toBe("External Revision")
  })

  it("retains the old document on injected atomic-write failure and keeps later writes usable", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    const good = createProviderConfig({ path: file })
    await good.setLlm({ providers: { p: { displayName: "Original" } }, defaultModel: { provider: "p", model: "m" } })
    const seeded = await readJson(file)
    seeded.tui = {
      providers: {
        providers: { legacy: { baseUrl: "https://legacy.example.test" } },
        activeProviderId: "legacy",
      },
    }
    await writeJson(file, seeded)
    const beforeText = await fsp.readFile(file, "utf8")
    const before = await fsp.stat(file, { bigint: true })
    const failure = new Error("simulated rename failure")
    const failing = createProviderConfig({
      path: file,
      writeDocument: async () => {
        throw failure
      },
    })
    for (const attempt of [
      () => failing.setLlm({ providers: { p: { displayName: "Broken" } }, defaultModel: { provider: "p", model: "m" } }),
      () => failing.mutateLlm([{ op: "set", path: ["providers", "p", "displayName"], value: "Broken" }]),
      () => failing.dropLegacyTuiProvider("legacy"),
    ]) {
      await expect(attempt()).rejects.toBe(failure)
      expect(await fsp.readFile(file, "utf8")).toBe(beforeText)
    }
    const after = await fsp.stat(file, { bigint: true })
    expect(after.ino).toBe(before.ino)
    expect(after.mtimeNs).toBe(before.mtimeNs)
    expect((await good.load()).revision).toBe(1)
    const recovered = await good.mutateLlm([{ op: "set", path: ["providers", "p", "displayName"], value: "Recovered" }])
    expect(recovered.revision).toBe(2)
    expect(recovered.llm.providers.p?.displayName).toBe("Recovered")
    expect((await fsp.readdir(root)).sort()).toEqual(["settings.json"])
  })

  it("refuses to overwrite corrupt or unreadable documents on mutation", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    const store = createProviderConfig({ path: file })
    for (const corrupt of ['{"llm":', "[]"]) {
      await fsp.writeFile(file, corrupt)
      for (const attempt of [
        () => store.setLlm({}),
        () => store.mutateLlm([{ op: "set", path: ["defaultModel", "provider"], value: "p" }]),
        () => store.dropLegacyTuiProvider("x"),
      ]) {
        const error = await attempt().then(() => null, (caught) => caught)
        expect(error).toBeInstanceOf(ProviderConfigReadError)
        expect(error.code).toBe("provider-config-read")
        expect(error.message).toBe("invalid settings: expected a valid document object")
        expect(await fsp.readFile(file, "utf8")).toBe(corrupt)
      }
    }
    const directoryPath = join(root, "settings-dir")
    await fsp.mkdir(directoryPath)
    const dirStore = createProviderConfig({ path: directoryPath })
    const error = await dirStore.mutateLlm([{ op: "set", path: ["defaultModel", "provider"], value: "p" }]).then(() => null, (caught) => caught)
    expect(error).toBeInstanceOf(ProviderConfigReadError)
    expect(error.message).toBe("invalid settings: cannot read document")
    expect((await fsp.stat(directoryPath)).isDirectory()).toBe(true)
  })

  it("preserves an existing settings file mode on POSIX writes", async () => {
    if (process.platform === "win32") return
    const root = await scratch()
    const file = join(root, "settings.json")
    await writeJson(file, { llm: { providers: {} }, _revision: { llm: 0 } })
    await fsp.chmod(file, 0o644)
    const store = createProviderConfig({ path: file })
    await store.mutateLlm([{ op: "set", path: ["defaultModel", "provider"], value: "p" }])
    expect((await fsp.stat(file)).mode & 0o777).toBe(0o644)
  })
})
