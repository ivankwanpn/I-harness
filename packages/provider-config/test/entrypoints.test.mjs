import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { beforeAll, expect, it } from "vitest"
import * as fsp from "node:fs/promises"
import { scratch } from "./helpers.mjs"

const packageRoot = fileURLToPath(new URL("..", import.meta.url))
const require = createRequire(import.meta.url)

beforeAll(() => {
  const tsc = require.resolve("typescript/lib/tsc.js")
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], {
    cwd: packageRoot,
    encoding: "utf8",
    windowsHide: true,
  })
}, 30000)

it("runs from raw TypeScript source under plain Node 24", async () => {
  const root = await scratch()
  const rawEntry = pathToFileURL(join(packageRoot, "src", "index.ts")).href
  const file = join(root, "settings.json")
  const script = [
    "import assert from 'node:assert/strict'",
    "import fs from 'node:fs/promises'",
    "import path from 'node:path'",
    `const api = await import(${JSON.stringify(rawEntry)})`,
    `const file = ${JSON.stringify(file)}`,
    "const store = api.createProviderConfig({ path: file })",
    "const first = await store.setLlm({ providers: { raw: { displayName: 'Raw', apiKeyEnv: 'RAW_KEY', models: [{ id: 'm' }] } }, defaultModel: { provider: 'raw', model: 'm' } }, { expectedRevision: 0 })",
    "assert.equal(first.revision, 1)",
    "const doc = JSON.parse(await fs.readFile(file, 'utf8'))",
    "doc.customTop = { keep: true }",
    "doc.llm.providers.raw.futureProvider = 'keep'",
    "doc.llm.providers.raw.models[0].futureModel = 1",
    "await fs.writeFile(file, JSON.stringify(doc, null, 2))",
    "const observed = await store.readObserved()",
    "assert.equal(observed.snapshot.canonicalLlm.providers.raw.displayName, 'Raw')",
    "const second = await store.mutateLlm([{ op: 'set', path: ['providers', 'raw', 'models', '0', 'name'], value: 'Raw Model' }], { expectedRevision: 1 })",
    "assert.equal(second.revision, 2)",
    "const disk = JSON.parse(await fs.readFile(file, 'utf8'))",
    "assert.equal(disk.customTop.keep, true)",
    "assert.equal(disk.llm.providers.raw.futureProvider, 'keep')",
    "assert.equal(disk.llm.providers.raw.models[0].futureModel, 1)",
    "assert.equal(disk._revision.llm, 2)",
    "const stale = await store.mutateLlm([], { expectedRevision: 1 }).then(() => null, (error) => error)",
    "assert(stale instanceof api.ProviderConfigConflictError && stale.code === 'settings-section-conflict' && stale.expected === 1 && stale.actual === 2)",
    "assert.equal(api.resolveSettingsPath({ env: { IH_CONFIG_DIR: path.dirname(file) }, homeDir: '/unused' }), file)",
    "delete doc.llm.providers.raw",
    "await fs.writeFile(file, JSON.stringify(doc, null, 2))",
    "const fallback = await store.load()",
    "assert.deepEqual(fallback.llm.providers, {})",
  ].join("\n")
  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    encoding: "utf8",
    windowsHide: true,
  })
})

it("exposes the built dist entry with declarations and runtime behavior", async () => {
  const built = await import(pathToFileURL(join(packageRoot, "dist", "index.js")).href)
  for (const name of [
    "resolveSettingsPath",
    "ProviderConfigStore",
    "createProviderConfig",
    "createProviderConfigStore",
    "ProviderConfigConflictError",
    "ProviderConfigReadError",
    "ProviderConfigValidationError",
    "normalizeLlm",
    "normalizeLlmWithLegacy",
  ]) {
    expect(typeof built[name], name).toBe("function")
  }
  expect(built.PROVIDER_PROTOCOLS).toEqual([
    "openai-completions",
    "openai-responses",
    "anthropic-messages",
    "gemini",
    "bedrock",
  ])
  expect(built.INPUT_MODALITIES).toEqual(["text", "image"])
  expect(built.MAX_TOKENS_FIELDS).toEqual(["max_tokens", "max_completion_tokens"])
  expect(built.REASONING_EFFORTS).toEqual(["off", "low", "medium", "high", "xhigh", "max"])

  const root = await scratch()
  const file = join(root, "settings.json")
  await fsp.writeFile(file, JSON.stringify({ customTop: "keep", llm: { providers: { p: { displayName: "P", futureProvider: "keep" } } } }, null, 2))
  const store = built.createProviderConfig({ path: file })
  const snapshot = await store.mutateLlm([{ op: "set", path: ["providers", "p", "displayName"], value: "Dist P" }])
  expect(snapshot.revision).toBe(1)
  expect(snapshot.canonicalLlm.providers.p?.displayName).toBe("Dist P")
  const disk = JSON.parse(await fsp.readFile(file, "utf8"))
  expect(disk.customTop).toBe("keep")
  expect(disk.llm.providers.p.futureProvider).toBe("keep")
  expect(disk._revision).toEqual({ llm: 1 })
  await expect(fsp.access(join(packageRoot, "dist", "index.d.ts"))).resolves.toBeUndefined()
})
