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
    "  seen.push({ url: String(url), headers: init.headers, body: JSON.parse(init.body) })",
    "  const frames = [",
    "    { choices: [{ index: 0, delta: { reasoning_content: 'r' } }] },",
    "    { choices: [{ index: 0, delta: { content: 'raw ' }, finish_reason: 'stop' }] },",
    "    { choices: [], usage: { prompt_tokens: 4, completion_tokens: 2 } },",
    "  ]",
    "  const text = frames.map((f) => 'data: ' + JSON.stringify(f) + '\\n\\n').join('') + 'data: [DONE]\\n\\n'",
    "  return new Response(text, { status: 200 })",
    "}",
    "const client = api.createOpenAICompatibleClient({ apiKey: 'sk-synthetic-raw', baseUrl: 'https://raw.example.test', model: 'm', fetch })",
    "const prepared = await client.prepare({ messages: [{ role: 'user', content: 'hi' }], tools: [], systemPrompt: '' })",
    "assert.equal(prepared.validation.status, 'partial')",
    "assert.equal(prepared.validation.gaps.includes('limit-unverified'), true)",
    "assert.equal(prepared.measurement.input.coverage, 'complete')",
    "const events = await Array.fromAsync(prepared.stream())",
    "assert.deepEqual(events.map((e) => e.type), ['reasoning', 'text/chunk', 'usage', 'end'])",
    "assert.equal(events[1].text, 'raw ')",
    "assert.equal(seen.length, 1)",
    "assert.equal(seen[0].url, 'https://raw.example.test/v1/chat/completions')",
    "assert.equal(seen[0].headers.Authorization, 'Bearer sk-synthetic-raw')",
    "assert.equal(api.translateReasoning('m', 'off').reasoning_effort, 'none')",
    "assert.deepEqual(api.parseSSE('data: [DONE]\\n\\n'), [{ type: '[DONE]' }])",
  ].join("\n")
  execFileSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: packageRoot,
    encoding: "utf8",
    windowsHide: true,
  })
})

it("exposes the built dist entry with declarations, public behavior and no legacy imports", async () => {
  const built = await import(pathToFileURL(join(packageRoot, "dist", "index.js")).href)
  expect(typeof built.createOpenAICompatibleClient).toBe("function")
  expect(typeof built.translateReasoning).toBe("function")
  expect(typeof built.parseSSE).toBe("function")
  expect(built.translateReasoning("m", "max")).toEqual({ reasoning_effort: "max" })
  expect(built.parseSSE("data: [DONE]\n\n")).toEqual([{ type: "[DONE]" }])
  const client = built.createOpenAICompatibleClient({
    apiKey: "sk-synthetic-dist",
    baseUrl: "https://dist.example.test",
    model: "m",
    fetch: async () =>
      new Response(
        'data: {"choices":[{"index":0,"delta":{"content":"dist-ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { status: 200 },
      ),
  })
  expect(await fsp.readFile(join(packageRoot, "dist", "index.js"), "utf8")).not.toContain("@i-harness/")
  const events = await Array.fromAsync(
    client.stream({ messages: [{ role: "user", content: "hi" }], tools: [], systemPrompt: "" }),
  )
  expect(events).toEqual([
    { type: "text/chunk", text: "dist-ok" },
    { type: "end" },
  ])
  const manifest = JSON.parse(await fsp.readFile(join(packageRoot, "package.json"), "utf8"))
  expect(Object.keys(manifest.dependencies)).toEqual(["@ih-neo/model-wire"])
  expect(manifest.dependencies["@ih-neo/model-wire"]).toBe("workspace:*")
  expect(await fsp.readFile(join(packageRoot, "dist", "index.d.ts"), "utf8")).toContain(
    "createOpenAICompatibleClient",
  )
  await expect(fsp.access(join(packageRoot, "dist", "index.d.ts"))).resolves.toBeUndefined()
})
