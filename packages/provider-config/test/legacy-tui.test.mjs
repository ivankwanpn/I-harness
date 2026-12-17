import { describe, expect, it } from "vitest"
import * as fsp from "node:fs/promises"
import { join } from "node:path"
import {
  ProviderConfigConflictError,
  ProviderConfigValidationError,
  createProviderConfig,
} from "@ih-neo/provider-config"
import { readJson, scratch, writeJson } from "./helpers.mjs"

const legacyDoc = {
  customTop: "keep",
  _revision: { llm: 2, onboarding: 1 },
  llm: {
    providers: {
      canonicalA: { displayName: "Canonical A" },
      shared: { displayName: "Canonical Shared" },
    },
    defaultModel: { provider: "", model: "m" },
  },
  tui: {
    futureTui: "keep",
    prefs: { compact: true, futurePref: 1 },
    providers: {
      futurePin: "keep",
      activeProviderId: "legacyA",
      providers: {
        legacyA: {
          baseUrl: "https://legacy-a.example.test/v1",
          name: "Legacy A",
          apiKeyRef: "LEGACY_A_KEY",
          modelsUrl: "https://legacy-a.example.test/models",
          protocol: "openai-compatible",
          futureRow: "keepA",
        },
        legacyB: {
          baseUrl: "https://legacy-b.example.test",
          protocol: "anthropic",
          futureRow: 2,
        },
        shared: {
          baseUrl: "https://shared.example.test/v1",
          name: "Legacy Shared",
          apiKeyRef: "SHARED_KEY",
        },
        ignored: { name: "No URL", futureIgnored: true },
      },
    },
  },
}

describe("legacy tui provider fallback", () => {
  it("exposes migrated tui rows and activeProviderId only in the effective view", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    await writeJson(file, legacyDoc)
    const store = createProviderConfig({ path: file })
    const snapshot = await store.load()
    expect(snapshot.canonicalLlm).toEqual({
      providers: {
        canonicalA: { displayName: "Canonical A" },
        shared: { displayName: "Canonical Shared" },
      },
      defaultModel: { provider: "", model: "m" },
    })
    expect(snapshot.llm.providers).toEqual({
      legacyA: {
        baseURL: "https://legacy-a.example.test",
        displayName: "Legacy A",
        apiKeyEnv: "LEGACY_A_KEY",
        modelsURL: "https://legacy-a.example.test/models",
        protocol: "openai-completions",
      },
      legacyB: {
        baseURL: "https://legacy-b.example.test",
        protocol: "anthropic-messages",
      },
      shared: {
        baseURL: "https://shared.example.test",
        displayName: "Canonical Shared",
        apiKeyEnv: "SHARED_KEY",
      },
      canonicalA: { displayName: "Canonical A" },
    })
    expect(snapshot.llm.providers.ignored).toBeUndefined()
    expect(snapshot.llm.providers.legacyA).not.toHaveProperty("futureRow")
    expect(snapshot.llm.defaultModel).toEqual({ provider: "legacyA", model: "m" })
    expect(snapshot.canonicalLlm.defaultModel).toEqual({ provider: "", model: "m" })
    expect(snapshot.revision).toBe(2)
    expect(JSON.stringify(snapshot)).not.toContain("futurePin")
    expect(JSON.stringify(snapshot)).not.toContain("futureTui")
  })
})

describe("dropLegacyTuiProvider", () => {
  it("removes one legacy row with CAS while preserving other rows, unknown tui/pin fields and canonical llm", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    await writeJson(file, legacyDoc)
    const store = createProviderConfig({ path: file })
    const beforeText = await fsp.readFile(file, "utf8")

    const stale = await store.dropLegacyTuiProvider("legacyA", { expectedRevision: 1 }).then(() => null, (error) => error)
    expect(stale).toBeInstanceOf(ProviderConfigConflictError)
    expect(stale.code).toBe("settings-section-conflict")
    expect(stale.expected).toBe(1)
    expect(stale.actual).toBe(2)
    expect(await fsp.readFile(file, "utf8")).toBe(beforeText)

    const snapshot = await store.dropLegacyTuiProvider("legacyA", { expectedRevision: 2 })
    expect(snapshot.revision).toBe(3)
    expect(snapshot.llm.providers.legacyA).toBeUndefined()
    expect(snapshot.llm.providers.legacyB).toBeDefined()
    expect(snapshot.llm.providers.shared).toEqual({
      baseURL: "https://shared.example.test",
      displayName: "Canonical Shared",
      apiKeyEnv: "SHARED_KEY",
    })
    expect(snapshot.llm.defaultModel).toEqual({ provider: "", model: "m" })
    expect(snapshot.canonicalLlm).toEqual({
      providers: {
        canonicalA: { displayName: "Canonical A" },
        shared: { displayName: "Canonical Shared" },
      },
      defaultModel: { provider: "", model: "m" },
    })

    const written = await readJson(file)
    expect(written.customTop).toBe("keep")
    expect(written._revision).toEqual({ llm: 3, onboarding: 1 })
    expect(written.llm).toEqual(legacyDoc.llm)
    expect(written.tui.futureTui).toBe("keep")
    expect(written.tui.prefs).toEqual({ compact: true, futurePref: 1 })
    expect(written.tui.providers.futurePin).toBe("keep")
    expect(written.tui.providers.activeProviderId).toBe("")
    expect(written.tui.providers.providers.legacyA).toBeUndefined()
    expect(written.tui.providers.providers.legacyB).toEqual({
      baseUrl: "https://legacy-b.example.test",
      protocol: "anthropic",
      futureRow: 2,
    })
    expect(written.tui.providers.providers.shared).toEqual({
      baseUrl: "https://shared.example.test/v1",
      name: "Legacy Shared",
      apiKeyRef: "SHARED_KEY",
    })
    expect(written.tui.providers.providers.ignored).toEqual({ name: "No URL", futureIgnored: true })

    const second = await store.dropLegacyTuiProvider("legacyB", { expectedRevision: 3 })
    expect(second.revision).toBe(4)
    expect(second.llm.providers.legacyB).toBeUndefined()
    const afterSecond = await readJson(file)
    expect(afterSecond.tui.providers.futurePin).toBe("keep")
    expect(afterSecond.tui.providers.activeProviderId).toBe("")
    expect(afterSecond.tui.providers.providers.shared).toEqual({
      baseUrl: "https://shared.example.test/v1",
      name: "Legacy Shared",
      apiKeyRef: "SHARED_KEY",
    })
    expect(afterSecond.tui.providers.providers.ignored).toEqual({ name: "No URL", futureIgnored: true })
    expect(afterSecond.tui.futureTui).toBe("keep")
    expect(afterSecond.tui.prefs).toEqual({ compact: true, futurePref: 1 })
    expect(afterSecond.llm.providers.shared).toEqual({ displayName: "Canonical Shared" })

    await store.dropLegacyTuiProvider("ignored", { expectedRevision: 4 })
    const fourth = await store.dropLegacyTuiProvider("shared", { expectedRevision: 5 })
    expect(fourth.revision).toBe(6)
    expect(fourth.llm.providers.shared).toEqual({ displayName: "Canonical Shared" })
    const afterFourth = await readJson(file)
    // Unknown pin fields keep the pin alive without a rows map, so fallback stays off.
    expect(afterFourth.tui.providers).toEqual({ futurePin: "keep", activeProviderId: "" })
    expect(afterFourth.tui.futureTui).toBe("keep")
    expect(afterFourth.tui.prefs).toEqual({ compact: true, futurePref: 1 })
  })

  it("matches legacy deletion of an emptied pin when it has no unknown fields", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    await writeJson(file, {
      customTop: "keep",
      llm: { providers: {}, defaultModel: { provider: "", model: "" } },
      tui: {
        futureTui: "keep",
        providers: {
          activeProviderId: "only",
          providers: {
            only: { baseUrl: "https://only.example.test/v1", name: "Only" },
          },
        },
      },
    })
    const store = createProviderConfig({ path: file })
    const snapshot = await store.dropLegacyTuiProvider("only")
    expect(snapshot.revision).toBe(1)
    expect(snapshot.llm.providers).toEqual({})
    expect(snapshot.llm.defaultModel).toEqual({ provider: "", model: "" })
    const written = await readJson(file)
    expect(written.tui).toEqual({ futureTui: "keep" })
    expect(written._revision).toEqual({ llm: 1 })
  })

  it("clears activeProviderId only when it names the removed legacy row", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    await writeJson(file, {
      llm: { providers: {}, defaultModel: { provider: "", model: "" } },
      tui: {
        providers: {
          activeProviderId: "other",
          providers: {
            one: { baseUrl: "https://one.example.test" },
            other: { baseUrl: "https://other.example.test" },
          },
        },
      },
    })
    const store = createProviderConfig({ path: file })
    await store.dropLegacyTuiProvider("one")
    const written = await readJson(file)
    expect(written.tui.providers.activeProviderId).toBe("other")
    expect(written.tui.providers.providers).toEqual({ other: { baseUrl: "https://other.example.test" } })
  })

  it("is a write-free no-op for absent rows/files after checking the guard", async () => {
    const root = await scratch()
    const file = join(root, "settings.json")
    await writeJson(file, legacyDoc)
    const store = createProviderConfig({ path: file })
    const beforeText = await fsp.readFile(file, "utf8")
    const before = await fsp.stat(file, { bigint: true })
    const absentRow = await store.dropLegacyTuiProvider("not-there", { expectedRevision: 2 })
    expect(absentRow.revision).toBe(2)
    const beforeAfter = await fsp.stat(file, { bigint: true })
    expect(await fsp.readFile(file, "utf8")).toBe(beforeText)
    expect(beforeAfter.mtimeNs).toBe(before.mtimeNs)
    const absentSection = await store.dropLegacyTuiProvider("canonicalA")
    expect(absentSection.revision).toBe(2)
    expect(await fsp.readFile(file, "utf8")).toBe(beforeText)
    const staleAbsent = await store.dropLegacyTuiProvider("not-there", { expectedRevision: 0 }).then(() => null, (error) => error)
    expect(staleAbsent).toBeInstanceOf(ProviderConfigConflictError)
    expect(staleAbsent.expected).toBe(0)
    expect(staleAbsent.actual).toBe(2)
    expect(await fsp.readFile(file, "utf8")).toBe(beforeText)

    const missingFile = join(root, "missing.json")
    const missingStore = createProviderConfig({ path: missingFile })
    const missing = await missingStore.dropLegacyTuiProvider("anything")
    expect(missing.stamp).toEqual({ kind: "missing" })
    await expect(fsp.stat(missingFile)).rejects.toMatchObject({ code: "ENOENT" })
    const missingStale = await missingStore.dropLegacyTuiProvider("anything", { expectedRevision: 1 }).then(() => null, (error) => error)
    expect(missingStale).toBeInstanceOf(ProviderConfigConflictError)
    expect(missingStale.expected).toBe(1)
    expect(missingStale.actual).toBe(0)

    await expect(store.dropLegacyTuiProvider("")).rejects.toBeInstanceOf(ProviderConfigValidationError)
    await expect(store.dropLegacyTuiProvider(42)).rejects.toBeInstanceOf(ProviderConfigValidationError)
  })
})
