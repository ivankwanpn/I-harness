import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as fsp from "node:fs/promises"
import { beforeAll, expect, it } from "vitest"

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

it("runs from raw TypeScript under plain Node 24 without legacy packages", async () => {
  const rawEntry = pathToFileURL(join(packageRoot, "src", "index.ts")).href
  const script = [
    "import assert from 'node:assert/strict'",
    `const api = await import(${JSON.stringify(rawEntry)})`,
    "assert.equal(api.canonicalJsonData({ b: 1, a: 2 }), '{\"a\":2,\"b\":1}')",
    "const counter = new api.ProjectionCounter('projected-pricing-v2', 'one-unit-per-assistant')",
    "counter.text('visibleText', 'raw node 24')",
    "const facts = counter.finish({ protocol: 'demo', modelId: 'm' }, { text: 'raw node 24' }, { text: 'raw node 24' })",
    "assert.equal(facts.coverage, 'complete')",
    "assert.match(facts.inputFingerprint, /^[a-f0-9]{64}$/)",
    "const shared = () => {}; const seen = []",
    "const control = api.preparedControls({ onTransportIssue: shared }, { onTransportIssue: () => seen.push('second') })",
    "control.onTransportIssue(); assert.equal(seen.length, 1)",
    "const prepared = api.createPreparedPayload({",
    "  body: { value: 'raw' },",
    "  request: { messages: [], tools: [], systemPrompt: '' },",
    "  validate: () => { const check = api.validationCollector('openai-compatible'); check.gap('limit-unverified'); return check.finish() },",
    "  describe: (body) => ({ input: facts, packet: { sizeKind: 'http-json-body', inlineBinaryBytes: 0, cacheMetadataBytes: 0, signatureBytes: 0 } }),",
    "  output: () => ({ capSupport: 'unknown', minimumCap: 1, source: 'request' }),",
    "  cap: (body) => body,",
    "  async *execute() { yield { type: 'end' } },",
    "})",
    "assert.equal(prepared.validation.status, 'partial')",
    "assert.ok(prepared.measurement.payloadIdentity.id)",
    "assert.deepEqual(await Array.fromAsync(prepared.stream()), [{ type: 'end' }])",
    "assert.equal(api.modelFailureFacts({ code: 'rate_limit_exceeded' }).message, 'Model request was rate limited.')",
  ].join("\n")
  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: packageRoot,
    encoding: "utf8",
    windowsHide: true,
  })
})

it("exposes the built dist entry with declarations, public behavior and no legacy imports", async () => {
  const built = await import(pathToFileURL(join(packageRoot, "dist", "index.js")).href)
  for (const name of [
    "createPreparedHttpPayload",
    "createPreparedPayload",
    "preparedModelClient",
    "preparedControls",
    "snapshotModelData",
    "ProjectionCounter",
    "createWaitingGuard",
    "createRetryingClient",
    "describeHttpError",
    "describeChatStreamError",
    "projectImagesForProvider",
    "decodeModelSse",
    "assertNativeRequestIngress",
    "assertNativeProducerWitnesses",
    "validNativeProducerWitness",
    "officialXaiRoute",
    "resolvePromptCacheMode",
  ]) {
    expect(typeof built[name], name).toBe("function")
  }
  expect(built.ANTHROPIC_MAX_TOKENS_FALLBACK).toBe(128_000)
  expect(built.officialXaiRoute("https://api.x.ai/v1")).toEqual({
    origin: "xai-api",
    url: "https://api.x.ai",
  })
  expect(built.resolvePromptCacheMode({ mode: "automatic" }, { mode: "off" })).toBe("off")
  expect(await built.projectImagesForProvider([{ role: "user", content: "dist" }], false)).toEqual([
    { role: "user", content: "dist" },
  ])
  expect(await fsp.readFile(join(packageRoot, "dist", "index.js"), "utf8")).not.toContain("@i-harness/")
  expect(await fsp.readFile(join(packageRoot, "dist", "index.d.ts"), "utf8")).toContain(
    "createPreparedHttpPayload",
  )
  const manifest = JSON.parse(await fsp.readFile(join(packageRoot, "package.json"), "utf8"))
  expect(Object.keys(manifest.dependencies)).toEqual(["@ih-neo/image-validation"])
  expect(manifest.dependencies["@ih-neo/image-validation"]).toBe("workspace:*")
  await expect(fsp.access(join(packageRoot, "dist", "index.d.ts"))).resolves.toBeUndefined()
})
