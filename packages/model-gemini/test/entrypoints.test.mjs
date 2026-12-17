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
    "const seen = []",
    "const fetch = async (url, init) => {",
    "  seen.push({ url: String(url), method: init.method, redirect: init.redirect, headers: init.headers, body: JSON.parse(init.body) })",
    "  const frames = [",
    "    { candidates: [{ index: 0, content: { parts: [{ text: 'raw-answer' }] } }] },",
    "    { candidates: [{ index: 0, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 2, totalTokenCount: 7 } },",
    "  ]",
    "  const text = frames.map((frame) => 'data: ' + JSON.stringify(frame) + '\\n\\n').join('')",
    "  return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } })",
    "}",
    "const client = api.createGeminiClient({ apiKey: 'sk-gemini-synthetic-raw', baseUrl: 'https://raw.example.test', model: 'gemini-2.5-flash', providerId: 'raw', headers: { 'X-Raw': 'one', 'x-goog-api-key': 'must-not-win' }, fetch })",
    "const prepared = await client.prepare({ messages: [{ role: 'user', content: 'hi' }], tools: [], systemPrompt: 'sys', reasoningEffort: 'low', maxOutputTokens: 256 })",
    "assert.equal(prepared.validation.status, 'partial')",
    "assert.equal(prepared.validation.gaps.includes('limit-unverified'), true)",
    "assert.equal(prepared.validation.native, 'absent')",
    "assert.equal(prepared.measurement.input.coverage, 'complete')",
    "assert.equal(prepared.measurement.output.effectiveCap, 256)",
    "assert.equal(prepared.measurement.output.reasoningBudget, 4096)",
    "const events = await Array.fromAsync(prepared.stream())",
    "assert.deepEqual(events.map((event) => event.type), ['text/chunk', 'usage', 'end'])",
    "assert.equal(events[0].text, 'raw-answer')",
    "assert.equal(seen.length, 1)",
    "assert.equal(seen[0].url, 'https://raw.example.test/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse')",
    "assert.equal(seen[0].method, 'POST')",
    "assert.equal(seen[0].redirect, 'error')",
    "assert.equal(seen[0].headers['x-goog-api-key'], 'sk-gemini-synthetic-raw')",
    "assert.equal(seen[0].headers['Content-Type'], 'application/json')",
    "assert.equal(seen[0].headers['x-raw'], 'one')",
    "assert.equal(seen[0].body.contents[0].parts[0].text, 'hi')",
    "assert.deepEqual(seen[0].body.generationConfig, { thinkingConfig: { thinkingBudget: 4096, includeThoughts: true }, maxOutputTokens: 256 })",
    "assert.deepEqual(api.translateReasoning('gemini-2.5-flash', 'low'), { thinkingConfig: { thinkingBudget: 4096 } })",
    "assert.deepEqual(api.parseSSE('data: [DONE]\\n\\n'), [{ type: '[DONE]' }])",
    "assert.equal(api.geminiModelsURL(), 'https://generativelanguage.googleapis.com/v1beta/models')",
  ].join("\n")
  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: packageRoot,
    encoding: "utf8",
    windowsHide: true,
  })
})

it("exposes the built dist entry with declarations, public behavior and no legacy imports", async () => {
  const built = await import(pathToFileURL(join(packageRoot, "dist", "index.js")).href)
  expect(Object.keys(built).sort()).toEqual([
    "createGeminiClient",
    "geminiModelsURL",
    "parseSSE",
    "translateReasoning",
  ])
  expect(typeof built.createGeminiClient).toBe("function")
  expect(typeof built.translateReasoning).toBe("function")
  expect(typeof built.parseSSE).toBe("function")
  expect(typeof built.geminiModelsURL).toBe("function")
  expect(built.geminiModelsURL("https://gateway.example.test/v1beta")).toBe(
    "https://gateway.example.test/v1beta/models",
  )
  expect(built.translateReasoning("gemini-3.8-flash", "max")).toEqual({
    thinkingConfig: { thinkingLevel: "high" },
  })
  expect(built.parseSSE("data: [DONE]\n\n")).toEqual([{ type: "[DONE]" }])
  expect(() => built.createGeminiClient({ apiKey: "k", model: "m" })).toThrow(TypeError)
  const client = built.createGeminiClient({
    apiKey: "sk-gemini-synthetic-dist",
    baseUrl: "https://dist.example.test",
    model: "gemini-2.5-flash",
    fetch: async () =>
      new Response(
        'data: {"candidates":[{"index":0,"content":{"parts":[{"text":"dist-ok"}]}}]}\n\ndata: {"candidates":[{"index":0,"finishReason":"STOP"}]}\n\n',
        { status: 200 },
      ),
  })
  const events = await Array.fromAsync(
    client.stream({ messages: [{ role: "user", content: "hi" }], tools: [], systemPrompt: "" }),
  )
  expect(events).toEqual([{ type: "text/chunk", text: "dist-ok" }, { type: "end" }])
  const files = await fsp.readdir(join(packageRoot, "dist"), {
    recursive: true,
    withFileTypes: true,
  })
  for (const file of files) {
    if (!file.isFile() || !/\.(?:js|d\.ts)$/.test(file.name)) continue
    const text = await fsp.readFile(join(file.parentPath, file.name), "utf8")
    expect(text, file.name).not.toContain("@i-harness/")
  }
  const manifest = JSON.parse(await fsp.readFile(join(packageRoot, "package.json"), "utf8"))
  expect(Object.keys(manifest.dependencies)).toEqual(["@ih-neo/model-wire"])
  expect(manifest.dependencies["@ih-neo/model-wire"]).toBe("workspace:*")
  const declarations = await fsp.readFile(join(packageRoot, "dist", "index.d.ts"), "utf8")
  expect(declarations).toContain("createGeminiClient")
  expect(declarations).toContain("GeminiConfig")
  expect(declarations).toContain("geminiModelsURL")
  await expect(fsp.access(join(packageRoot, "dist", "index.d.ts"))).resolves.toBeUndefined()
})
