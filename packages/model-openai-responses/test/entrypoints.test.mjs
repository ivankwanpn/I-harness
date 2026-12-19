import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as fsp from "node:fs/promises"
import { beforeAll, expect, it } from "vitest"

const packageRoot = fileURLToPath(new URL("..", import.meta.url))
const require = createRequire(import.meta.url)

const rawSse =
  `data: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "raw-ok" })}\n\n` +
  `data: ${JSON.stringify({ type: "response.output_text.done", item_id: "msg_1", output_index: 0, content_index: 0, text: "raw-ok" })}\n\n` +
  `data: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 3, output_tokens: 1 } } })}\n\n`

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
    "let globalCalls = 0",
    "globalThis.fetch = async () => { globalCalls++; throw new Error('global fetch must not be used') }",
    "const calls = []",
    "const fetch = async (url, init) => {",
    "  calls.push({ url: String(url), headers: { ...init.headers }, body: JSON.parse(init.body), redirect: init.redirect, signal: init.signal })",
    `  return new Response(${JSON.stringify(rawSse)}, { status: 200, headers: { 'content-type': 'text/event-stream', 'x-codex-turn-state': 'raw-turn-token' } })`,
    "}",
    "const apiClient = api.createOpenAIClient({ apiKey: 'sk-raw-synthetic', model: 'gpt-5.2', fetch })",
    "const prepared = await apiClient.prepare({ messages: [{ role: 'user', content: 'hi' }], tools: [], systemPrompt: 'sys', promptCache: { key: 'raw-cache' } })",
    "assert.equal(prepared.validation.route, 'openai-responses')",
    "assert.equal(prepared.validation.status, 'checked')",
    "assert.equal(prepared.measurement.input.coverage, 'complete')",
    "assert.equal(prepared.measurement.packet.sizeKind, 'http-json-body')",
    "assert.equal(prepared.measurement.payloadIdentity.kind, 'http-json-body')",
    "const events = await Array.fromAsync(prepared.stream())",
    "assert.deepEqual(events.map((event) => event.type), ['text/chunk', 'usage', 'end'])",
    "assert.equal(events[0].text, 'raw-ok')",
    "assert.equal(calls.length, 1)",
    "assert.equal(calls[0].url, 'https://api.openai.com/v1/responses')",
    "assert.equal(calls[0].headers.Authorization, 'Bearer sk-raw-synthetic')",
    "assert.equal(calls[0].headers['Content-Type'], 'application/json')",
    "assert.equal(calls[0].redirect, undefined)",
    "assert(calls[0].signal === undefined)",
    "assert.equal(calls[0].body.prompt_cache_key, undefined)",
    "const subscription = api.createOpenAIClient({",
    "  apiKey: '', codexSubscription: true, model: 'gpt-5.1-codex', baseUrl: 'https://chatgpt.com/backend-api/codex', fetch,",
    "  resolveCodexAuth: async () => ({ accessToken: 'codex-raw-access', accountId: 'acct-raw', authEpoch: 'epoch-raw' }),",
    "})",
    "const scope = { sessionId: 'session-raw', turnId: 'turn-1' }",
    "const request = { messages: [{ role: 'user', content: 'hi' }], tools: [], systemPrompt: 'sys', requestScope: scope }",
    "await Array.fromAsync(subscription.stream(request))",
    "await Array.fromAsync(subscription.stream(request))",
    "assert.equal(calls.length, 3)",
    "assert.equal(calls[1].url, 'https://chatgpt.com/backend-api/codex/responses')",
    "assert.equal(calls[1].redirect, 'error')",
    "assert.equal(calls[1].headers.Authorization, 'Bearer codex-raw-access')",
    "assert.equal(calls[1].headers['ChatGPT-Account-Id'], 'acct-raw')",
    "assert.equal(calls[1].headers['thread-id'], 'session-raw')",
    "assert.match(calls[1].headers['session-id'], /^ih_[0-9a-f]{48}$/)",
    "assert.match(calls[1].body.prompt_cache_key, /^ih_[0-9a-f]{48}$/)",
    "assert.equal(calls[1].headers['x-codex-turn-state'], undefined)",
    "assert.equal(calls[2].headers['x-codex-turn-state'], 'raw-turn-token')",
    "assert.equal(globalCalls, 0)",
    "assert.deepEqual(api.translateReasoning('any-model', 'off'), { reasoning: { effort: 'none' } })",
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
    "OPENAI_RESPONSES_CLIENT_TOOL_SEARCH",
    "OPENAI_RESPONSES_HOSTED_TOOL_SEARCH",
    "OPENAI_RESPONSES_PROGRAMMATIC",
    "createOpenAIClient",
    "openAIResponsesExtensionPorts",
    "parseSSE",
    "retainOpenAIResponsesProviderContinuation",
    "translateReasoning",
  ])
  expect(typeof built.createOpenAIClient).toBe("function")
  expect(typeof built.translateReasoning).toBe("function")
  expect(typeof built.parseSSE).toBe("function")
  expect(built.translateReasoning("gpt-5.2", "high")).toEqual({
    reasoning: { effort: "high", summary: "auto" },
  })
  expect(built.parseSSE('data: {"type":"response.completed"}\n\n')).toEqual([
    { type: "response.completed" },
  ])
  expect(() => built.createOpenAIClient({ apiKey: "k", model: "m" })).toThrow(/injected fetch/)

  const calls = []
  let authCalls = 0
  const client = built.createOpenAIClient({
    apiKey: "sk-dist-synthetic",
    model: "gpt-5.2",
    fetch: async (url, init) => {
      calls.push({ url: String(url), headers: { ...init.headers }, body: JSON.parse(init.body) })
      return new Response(rawSse, {
        status: 200,
        headers: { "content-type": "text/event-stream", "x-codex-turn-state": "dist-turn-token" },
      })
    },
  })
  const events = await Array.fromAsync(
    client.stream({
      messages: [{ role: "user", content: "hi" }],
      tools: [],
      systemPrompt: "sys",
    }),
  )
  expect(events.map((event) => event.type)).toEqual(["text/chunk", "usage", "end"])
  expect(events[0].text).toBe("raw-ok")
  expect(calls).toHaveLength(1)
  expect(calls[0].url).toBe("https://api.openai.com/v1/responses")
  expect(calls[0].headers.Authorization).toBe("Bearer sk-dist-synthetic")

  const subscription = built.createOpenAIClient({
    apiKey: "",
    codexSubscription: true,
    model: "gpt-5.1-codex",
    fetch: async (url, init) => {
      calls.push({ url: String(url), headers: { ...init.headers }, body: JSON.parse(init.body) })
      return new Response(rawSse, {
        status: 200,
        headers: { "content-type": "text/event-stream", "x-codex-turn-state": "dist-turn-token" },
      })
    },
    resolveCodexAuth: async () => {
      authCalls++
      return { accessToken: "codex-dist-access", accountId: "acct-dist", authEpoch: "epoch-dist" }
    },
  })
  const scope = { sessionId: "session-dist", turnId: "turn-1" }
  const request = {
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    systemPrompt: "sys",
    requestScope: scope,
  }
  await Array.fromAsync(subscription.stream(request))
  await Array.fromAsync(subscription.stream(request))
  expect(authCalls).toBe(2)
  expect(calls).toHaveLength(3)
  expect(calls[1].url).toBe("https://chatgpt.com/backend-api/codex/responses")
  expect(calls[1].headers.Authorization).toBe("Bearer codex-dist-access")
  expect(calls[1].headers["x-codex-turn-state"]).toBeUndefined()
  expect(calls[2].headers["x-codex-turn-state"]).toBe("dist-turn-token")

  const files = await fsp.readdir(join(packageRoot, "dist"), {
    recursive: true,
    withFileTypes: true,
  })
  for (const file of files) {
    if (!file.isFile() || !/\.(?:js|d\.ts)$/.test(file.name)) continue
    const text = await fsp.readFile(join(file.parentPath, file.name), "utf8")
    expect(text, file.name).not.toContain("@i-harness/")
    expect(text, file.name).not.toMatch(/globalThis\.fetch|systemFetch/)
  }
  const manifest = JSON.parse(await fsp.readFile(join(packageRoot, "package.json"), "utf8"))
  expect(Object.keys(manifest.dependencies).sort()).toEqual(["@ih-neo/contracts", "@ih-neo/model-wire"])
  expect(manifest.dependencies["@ih-neo/contracts"]).toBe("workspace:*")
  expect(manifest.dependencies["@ih-neo/model-wire"]).toBe("workspace:*")
  expect(Object.keys(manifest.devDependencies).sort()).toEqual([
    "@types/node",
    "typescript",
    "vitest",
  ])
  const declarations = await fsp.readFile(join(packageRoot, "dist", "index.d.ts"), "utf8")
  expect(declarations).toContain("createOpenAIClient")
  expect(declarations).toContain("OpenAIConfig")
  expect(declarations).toContain("translateReasoning")
  expect(declarations).toContain("parseSSE")
  const typesFile = await fsp.readFile(join(packageRoot, "dist", "types.d.ts"), "utf8")
  expect(typesFile).toContain("ModelFetch")
  expect(typesFile).toContain("resolveCodexAuth")
  expect(typesFile).toContain("codexSubscription?: boolean")
  await expect(fsp.access(join(packageRoot, "dist", "index.d.ts"))).resolves.toBeUndefined()
})
