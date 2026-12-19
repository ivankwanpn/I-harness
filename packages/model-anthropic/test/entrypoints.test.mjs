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
    "    { type: 'message_start', message: { usage: { input_tokens: 9, output_tokens: 1 } } },",
    "    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: 'raw ', signature: '' } },",
    "    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'thought' } },",
    "    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-raw' } },",
    "    { type: 'content_block_stop', index: 0 },",
    "    { type: 'content_block_start', index: 1, content_block: { type: 'text', text: 'raw-answer' } },",
    "    { type: 'content_block_stop', index: 1 },",
    "    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } },",
    "    { type: 'message_stop' },",
    "  ]",
    "  const text = frames.map((frame) => 'event: ' + frame.type + '\\ndata: ' + JSON.stringify(frame) + '\\n\\n').join('')",
    "  return new Response(text, { status: 200 })",
    "}",
    "const client = api.createAnthropicClient({ apiKey: 'sk-ant-synthetic-raw', baseUrl: 'https://raw.example.test', model: 'claude-sonnet-4-6', headers: { 'X-Raw': 'one' }, fetch })",
    "const prepared = await client.prepare({ messages: [{ role: 'user', content: 'hi' }], tools: [], systemPrompt: 'sys', reasoningEffort: 'low', maxOutputTokens: 256 })",
    "assert.equal(prepared.validation.status, 'partial')",
    "assert.equal(prepared.validation.gaps.includes('limit-unverified'), true)",
    "assert.equal(prepared.validation.native, 'absent')",
    "assert.equal(prepared.measurement.input.coverage, 'complete')",
    "const events = await Array.fromAsync(prepared.stream())",
    "assert.deepEqual(events.map((event) => event.type), ['usage', 'reasoning', 'reasoning', 'text/chunk', 'usage', 'end'])",
    "assert.equal(events.at(-1).thinkingBlocks[0].signature, 'sig-raw')",
    "assert.equal(seen.length, 1)",
    "assert.equal(seen[0].url, 'https://raw.example.test/v1/messages')",
    "assert.equal(seen[0].headers['x-api-key'], 'sk-ant-synthetic-raw')",
    "assert.equal(seen[0].headers['anthropic-version'], '2023-06-01')",
    "assert.equal(seen[0].headers['x-raw'], 'one')",
    "assert.deepEqual(seen[0].body.thinking, { type: 'adaptive' })",
    "assert.equal(seen[0].body.max_tokens, 256)",
    "assert.equal(api.translateReasoning('claude-sonnet-4-5', 'low').thinking.budget_tokens, 2048)",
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
  expect(Object.keys(built).sort()).toEqual([
    "ANTHROPIC_MESSAGES_BM25_TOOL_SEARCH",
    "ANTHROPIC_MESSAGES_PROGRAMMATIC",
    "ANTHROPIC_MESSAGES_REGEX_TOOL_SEARCH",
    "anthropicExtensionPorts",
    "anthropicNativeCapabilities",
    "createAnthropicClient",
    "parseSSE",
    "translateReasoning",
  ])
  expect(typeof built.createAnthropicClient).toBe("function")
  expect(typeof built.translateReasoning).toBe("function")
  expect(typeof built.parseSSE).toBe("function")
  expect(built.translateReasoning("claude-sonnet-4-6", "high")).toEqual({
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
  })
  expect(built.translateReasoning("claude-sonnet-4-5", "medium")).toEqual({
    thinking: { type: "enabled", budget_tokens: 8192 },
  })
  expect(built.parseSSE("data: [DONE]\n\n")).toEqual([{ type: "[DONE]" }])
  expect(() => built.createAnthropicClient({ apiKey: "k", model: "m" })).toThrow(TypeError)
  const client = built.createAnthropicClient({
    apiKey: "sk-ant-synthetic-dist",
    baseUrl: "https://dist.example.test",
    model: "claude-sonnet-4-6",
    fetch: async () =>
      new Response(
        'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":"dist-ok"}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n',
        { status: 200 },
      ),
  })
  expect(await fsp.readFile(join(packageRoot, "dist", "index.js"), "utf8")).not.toContain(
    "@i-harness/",
  )
  const events = await Array.fromAsync(
    client.stream({ messages: [{ role: "user", content: "hi" }], tools: [], systemPrompt: "" }),
  )
  expect(events).toEqual([{ type: "text/chunk", text: "dist-ok" }, { type: "end" }])
  const manifest = JSON.parse(await fsp.readFile(join(packageRoot, "package.json"), "utf8"))
  expect(Object.keys(manifest.dependencies)).toEqual(["@ih-neo/contracts", "@ih-neo/model-wire"])
  expect(manifest.dependencies["@ih-neo/contracts"]).toBe("workspace:*")
  expect(manifest.dependencies["@ih-neo/model-wire"]).toBe("workspace:*")
  const declarations = await fsp.readFile(join(packageRoot, "dist", "index.d.ts"), "utf8")
  expect(declarations).toContain("createAnthropicClient")
  expect(declarations).toContain("AnthropicConfig")
  await expect(fsp.access(join(packageRoot, "dist", "index.d.ts"))).resolves.toBeUndefined()
})
