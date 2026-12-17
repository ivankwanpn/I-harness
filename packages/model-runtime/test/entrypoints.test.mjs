import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { beforeAll, expect, it } from "vitest"
import * as fsp from "node:fs/promises"
import { createCredentialStore } from "@ih-neo/credential-refs"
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

it("runs from raw TypeScript source under plain Node 24 without legacy packages", async () => {
  const root = await scratch()
  const rawEntry = pathToFileURL(join(packageRoot, "src", "index.ts")).href
  const script = [
    "import assert from 'node:assert/strict'",
    "import fs from 'node:fs/promises'",
    "import path from 'node:path'",
    "const { createCredentialStore } = await import('@ih-neo/credential-refs')",
    `const api = await import(${JSON.stringify(rawEntry)})`,
    `const root = ${JSON.stringify(root)}`,
    "const settingsPath = path.join(root, 'settings.json')",
    "const credentialsPath = path.join(root, 'credentials.json')",
    "await fs.writeFile(settingsPath, '// raw comment\\n' + JSON.stringify({ llm: { providers: { raw: { displayName: 'Raw', protocol: 'openai-completions', baseURL: 'https://raw.example.test/v1', models: [{ id: 'm', contextWindow: 2048 }] } }, defaultModel: { provider: 'raw', model: 'm' } } }))",
    "const registry = { list: () => [], get: () => undefined }",
    "const built = []",
    "const buildClient = (profile, model) => { built.push({ profile, model }); return { async *stream() { yield { type: 'text/chunk', text: 'raw-ok' }; yield { type: 'end' } } } }",
    "const runtime = api.createModelRuntime({ configStore: api.createProviderConfig({ path: settingsPath }), credentials: createCredentialStore(credentialsPath), registry, buildClient })",
    "assert.deepEqual((await runtime.directory()).map((row) => row.id), ['raw'])",
    "await runtime.setApiKey('raw', 'raw-secret')",
    "assert.equal(built.length, 0)",
    "const state = await runtime.resolveModel({})",
    "assert.equal(state.status, 'ready')",
    "assert.equal(state.binding.protocol, 'openai-compatible')",
    "assert.equal(state.binding.contextWindow, 2048)",
    "assert.equal(state.binding.contextMetadata.identityCoverage, 'complete')",
    "assert.match(state.binding.contextMetadata.bindingConfigFingerprint, /^[0-9a-f]{64}$/)",
    "assert.equal(built.length, 1)",
    "assert.equal(built[0].profile.apiKey, 'raw-secret')",
    "const prepared = await state.binding.client.prepare({ messages: [], tools: [], systemPrompt: '' })",
    "assert.equal(prepared.measurement.input.coverage, 'neutral-only')",
    "let text = ''",
    "for await (const event of state.binding.client.stream({ messages: [], tools: [], systemPrompt: '' })) if (event.type === 'text/chunk') text += event.text",
    "assert.equal(text, 'raw-ok')",
    "assert.equal(JSON.stringify(await runtime.directory()).includes('raw-secret'), false)",
    "assert.equal(JSON.parse(await fs.readFile(credentialsPath, 'utf8')).refs.RAW_API_KEY, 'raw-secret')",
    "assert.ok((await fs.readFile(settingsPath, 'utf8')).includes('// raw comment'))",
    "assert.equal(api.providerApiKeyRef('7neo-alpha'), 'PROVIDER_7NEO_ALPHA_API_KEY')",
    "assert.deepEqual(api.REASONING_EFFORTS_BY_PROTOCOL['openai-compatible'], ['off', 'low', 'medium', 'high', 'xhigh', 'max'])",
  ].join("\n")
  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: packageRoot,
    encoding: "utf8",
    windowsHide: true,
  })
})

it("exposes the built dist entry with declarations and runtime behavior", async () => {
  const built = await import(pathToFileURL(join(packageRoot, "dist", "index.js")).href)
  for (const name of [
    "createModelRuntime",
    "createFileModelRuntime",
    "providerApiKeyRef",
    "normalizeModelWait",
    "normalizeModelRetryLimit",
    "resolveModelCard",
    "describeSelection",
    "describeRouteBudgetCapability",
    "validatePromptCacheConfig",
    "snapshotModelData",
  ]) {
    expect(typeof built[name], name).toBe("function")
  }
  expect(built.REASONING_EFFORTS_BY_PROTOCOL["anthropic-messages"]).toEqual([
    "off",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ])
  expect(built.REASONING_EFFORTS).toEqual(["off", "low", "medium", "high", "xhigh", "max"])
  expect(built.PROVIDER_PROTOCOLS).toEqual([
    "openai-completions",
    "openai-responses",
    "anthropic-messages",
    "gemini",
    "bedrock",
  ])
  expect(built.resolveModelCard("gemini", "gemini-2.5-pro")).toEqual({
    contextWindow: 1048576,
    maxOutputTokens: 65536,
  })
  expect(built.providerApiKeyRef("neo.scope")).toBe("NEO_SCOPE_API_KEY")

  const root = await scratch()
  const settingsPath = join(root, "settings.json")
  const credentialsPath = join(root, "credentials.json")
  await fsp.writeFile(
    settingsPath,
    JSON.stringify({
      customTop: "keep",
      llm: {
        providers: {
          p: { displayName: "P", protocol: "openai-completions", baseURL: "https://p.example.test" },
        },
        defaultModel: { provider: "", model: "" },
      },
    }),
  )
  const factoryCalls = []
  const registry = {
    list: () => [],
    get: () => undefined,
    buildClient(profile, model) {
      factoryCalls.push({ profile, model })
      return {
        async *stream() {
          yield { type: "text/chunk", text: "dist-ok" }
          yield { type: "end" }
        },
      }
    },
  }
  const runtime = built.createModelRuntime({
    configStore: built.createProviderConfig({ path: settingsPath }),
    credentials: createCredentialStore(credentialsPath, { env: {}, warn: () => {} }),
    registry,
  })
  await runtime.setApiKey("p", "dist-secret")
  await runtime.setDefaultModel({ provider: "p", model: "m" })
  const state = await runtime.resolveModel({})
  expect(state.status).toBe("ready")
  expect(state.binding.protocol).toBe("openai-compatible")
  expect(factoryCalls).toHaveLength(1)
  let text = ""
  for await (const event of state.binding.client.stream({ messages: [], tools: [], systemPrompt: "" })) {
    if (event.type === "text/chunk") text += event.text
  }
  expect(text).toBe("dist-ok")
  const disk = JSON.parse(await fsp.readFile(settingsPath, "utf8"))
  expect(disk.customTop).toBe("keep")
  expect(disk.llm.providers.p.apiKeyEnv).toBe("P_API_KEY")
  expect(disk.llm.defaultModel).toEqual({ provider: "p", model: "m" })
  await expect(fsp.access(join(packageRoot, "dist", "index.d.ts"))).resolves.toBeUndefined()
})
