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
    "const calls = []",
    "const runtime = {",
    "  async send(command, options) {",
    "    calls.push({ command: command?.constructor?.name, input: command?.input, options })",
    "    return { stream: (async function* () {",
    "      yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: 'raw-answer' } } }",
    "      yield { contentBlockStop: { contentBlockIndex: 0 } }",
    "      yield { messageStop: { stopReason: 'end_turn' } }",
    "      yield { metadata: { usage: { inputTokens: 5, outputTokens: 2, totalTokens: 7 } } }",
    "    })() }",
    "  },",
    "  destroy() {}",
    "}",
    "const client = api.createBedrockClient({ model: 'anthropic.claude-sonnet-4-6', providerId: 'raw', region: 'us-west-2', options: { temperature: 0.2 }, inputModalities: ['text'] }, runtime)",
    "const prepared = await client.prepare({ messages: [{ role: 'user', content: 'hi' }], tools: [], systemPrompt: 'sys', reasoningEffort: 'high', maxOutputTokens: 256 })",
    "assert.equal(prepared.validation.status, 'partial')",
    "assert.equal(prepared.validation.gaps.includes('limit-unverified'), true)",
    "assert.equal(prepared.validation.native, 'absent')",
    "assert.equal(prepared.measurement.input.coverage, 'complete')",
    "assert.equal(prepared.measurement.output.effectiveCap, 256)",
    "assert.equal(prepared.measurement.output.reasoningBudget, undefined)",
    "assert.equal(prepared.measurement.packet.sizeKind, 'sdk-command-estimate')",
    "const events = await Array.fromAsync(prepared.stream())",
    "assert.deepEqual(events.map((event) => event.type), ['text/chunk', 'usage', 'end'])",
    "assert.equal(events[0].text, 'raw-answer')",
    "assert.equal(calls.length, 1)",
    "assert.equal(calls[0].command, 'ConverseStreamCommand')",
    "assert.equal(calls[0].input.modelId, 'anthropic.claude-sonnet-4-6')",
    "assert.deepEqual(calls[0].input.additionalModelRequestFields, { temperature: 0.2, thinking: { type: 'adaptive' }, output_config: { effort: 'high' } })",
    "assert.deepEqual(calls[0].input.inferenceConfig, { maxTokens: 256 })",
    "assert.deepEqual(api.translateReasoning('amazon.nova-pro-v1:0', 'low'), { reasoningConfig: { type: 'enabled', maxReasoningEffort: 'low' } })",
    "assert.equal(api.resolveBedrockRegion(undefined, { AWS_DEFAULT_REGION: 'eu-west-1' }), 'eu-west-1')",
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
    "createBedrockClient",
    "resolveBedrockRegion",
    "translateReasoning",
  ])
  expect(typeof built.createBedrockClient).toBe("function")
  expect(typeof built.translateReasoning).toBe("function")
  expect(typeof built.resolveBedrockRegion).toBe("function")
  expect(
    built.translateReasoning("anthropic.claude-sonnet-4-6", "high"),
  ).toEqual({
    thinking: { type: "adaptive" },
    output_config: { effort: "high" },
  })
  expect(built.resolveBedrockRegion(undefined, { AWS_REGION: "ap-southeast-2" })).toBe(
    "ap-southeast-2",
  )
  const calls = []
  const client = built.createBedrockClient(
    { model: "anthropic.claude-sonnet-4-6", region: "us-east-1" },
    {
      async send(command, options) {
        calls.push({ command: command?.constructor?.name, input: command?.input, options })
        return {
          stream: (async function* () {
            yield { contentBlockDelta: { contentBlockIndex: 0, delta: { text: "dist-ok" } } }
            yield { contentBlockStop: { contentBlockIndex: 0 } }
            yield { messageStop: { stopReason: "end_turn" } }
          })(),
        }
      },
      destroy() {},
    },
  )
  const events = await Array.fromAsync(
    client.stream({ messages: [{ role: "user", content: "hi" }], tools: [], systemPrompt: "" }),
  )
  expect(events).toEqual([{ type: "text/chunk", text: "dist-ok" }, { type: "end" }])
  expect(calls).toHaveLength(1)
  expect(calls[0].command).toBe("ConverseStreamCommand")
  expect(calls[0].input.modelId).toBe("anthropic.claude-sonnet-4-6")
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
  expect(Object.keys(manifest.dependencies).sort()).toEqual([
    "@aws-sdk/client-bedrock-runtime",
    "@ih-neo/model-wire",
  ])
  expect(manifest.dependencies["@aws-sdk/client-bedrock-runtime"]).toBe("3.1123.0")
  expect(manifest.dependencies["@ih-neo/model-wire"]).toBe("workspace:*")
  const declarations = await fsp.readFile(join(packageRoot, "dist", "index.d.ts"), "utf8")
  expect(declarations).toContain("createBedrockClient")
  expect(declarations).toContain("BedrockConfig")
  expect(declarations).toContain("BedrockRuntimeFace")
  expect(declarations).toContain("resolveBedrockRegion")
  expect(declarations).toContain("translateReasoning")
  await expect(fsp.access(join(packageRoot, "dist", "index.d.ts"))).resolves.toBeUndefined()
  const sdk = JSON.parse(
    await fsp.readFile(
      join(packageRoot, "node_modules", "@aws-sdk", "client-bedrock-runtime", "package.json"),
      "utf8",
    ),
  )
  expect(sdk.name).toBe("@aws-sdk/client-bedrock-runtime")
  expect(sdk.version).toBe("3.1123.0")
})
