import { execFileSync } from "node:child_process"
import { createRequire } from "node:module"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { beforeAll, expect, it } from "vitest"
import * as fsp from "node:fs/promises"

const packageRoot = fileURLToPath(new URL("..", import.meta.url))
const require = createRequire(import.meta.url)

beforeAll(() => {
  const tsc = require.resolve("typescript/lib/tsc.js")
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json"], {
    cwd: packageRoot,
    encoding: "utf8",
    windowsHide: true,
  })
}, 60000)

const rawScript = [
  "import assert from 'node:assert/strict'",
  "import fs from 'node:fs/promises'",
  "import os from 'node:os'",
  "import path from 'node:path'",
  `const api = await import(${JSON.stringify(pathToFileURL(join(packageRoot, "src", "index.ts")).href)})`,
  "assert.equal(typeof api.createCodexSubscription, 'function')",
  "assert.equal(api.createCodexManagement, api.createCodexSubscription)",
  "assert.equal(typeof api.CodexSubscriptionError, 'function')",
  "const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'neo-codex-raw-'))",
  "let calls = 0",
  "const fakeFetch = async (url, init) => {",
  "  calls++",
  "  assert.ok(init.signal instanceof AbortSignal)",
  "  if (String(url).endsWith('/api/accounts/deviceauth/usercode')) return Response.json({ device_auth_id: 'raw-device', user_code: 'RAW-CODE', expires_in: 60, interval: 1 })",
  "  if (String(url).endsWith('/api/accounts/deviceauth/token')) return new Response(null, { status: 403 })",
  "  throw new Error('unexpected raw request')",
  "}",
  "const service = api.createCodexSubscription({ directory, fetch: fakeFetch, now: () => 1_800_000_000_000, pollIntervalMs: 20, attemptTimeoutMs: 60000 })",
  "try {",
  "  assert.deepEqual(await service.state(), { status: 'disconnected' })",
  "  await service.start()",
  "  let pending",
  "  for (let attempt = 0; attempt < 100; attempt++) {",
  "    pending = await service.state()",
  "    if (pending.login) break",
  "    await new Promise((resolve) => setTimeout(resolve, 10))",
  "  }",
  "  assert.equal(pending.status, 'pending')",
  "  assert.deepEqual(pending.login, { userCode: 'RAW-CODE', verificationUrl: 'https://auth.openai.com/codex/device' })",
  "  assert.equal(JSON.stringify(pending).includes('raw-device'), false)",
  "  await service.cancel()",
  "  assert.equal(service.hasActiveLogin(), false)",
  "  assert.deepEqual(await service.state(), { status: 'disconnected' })",
  "  const doc = JSON.parse(await fs.readFile(path.join(directory, 'management.json'), 'utf8'))",
  "  assert.deepEqual(doc, { version: 1, redemptions: [] })",
  "  assert.ok(calls >= 1)",
  "} finally {",
  "  await service.close()",
  "  await service.close()",
  "  await fs.rm(directory, { recursive: true, force: true })",
  "}",
].join("\n")

it("runs from raw TypeScript source under plain Node 24 without flags", () => {
  const output = execFileSync(process.execPath, ["--input-type=module", "-e", rawScript], {
    cwd: packageRoot,
    encoding: "utf8",
    windowsHide: true,
  })
  expect(output).toBe("")
})

it("exposes the built dist entry with declarations and offline behavior", async () => {
  const built = await import(pathToFileURL(join(packageRoot, "dist", "index.js")).href)
  expect(typeof built.createCodexSubscription).toBe("function")
  expect(built.createCodexManagement).toBe(built.createCodexSubscription)
  expect(typeof built.CodexSubscriptionError).toBe("function")
  const declarations = await fsp.readFile(join(packageRoot, "dist", "index.d.ts"), "utf8")
  expect(declarations).toContain("createCodexSubscription")
  expect(declarations).toContain("createCodexManagement")

  const directory = await fsp.mkdtemp(join((await import("node:os")).tmpdir(), "neo-codex-dist-"))
  let calls = 0
  const fakeFetch = async (url) => {
    calls += 1
    if (String(url).endsWith("/api/accounts/deviceauth/usercode"))
      return Response.json({ device_auth_id: "dist-device", user_code: "DIST-CODE", expires_in: 60, interval: 1 })
    return new Response(null, { status: 403 })
  }
  const service = built.createCodexManagement({
    directory,
    trustedTestDependencies: {
      fetch: fakeFetch,
      now: () => 1_800_000_000_000,
      pollIntervalMs: 20,
      attemptTimeoutMs: 60_000,
    },
  })
  try {
    expect(await service.state()).toEqual({ status: "disconnected" })
    await service.start()
    let pending
    for (let attempt = 0; attempt < 100; attempt++) {
      pending = await service.state()
      if (pending.login) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(pending.login?.userCode).toBe("DIST-CODE")
    await service.cancel()
    expect(service.hasActiveLogin()).toBe(false)
    expect(await service.state()).toEqual({ status: "disconnected" })
    expect(calls).toBeGreaterThanOrEqual(1)
    const bad = new built.CodexSubscriptionError("fixed")
    expect(bad.name).toBe("CodexSubscriptionError")
  } finally {
    await service.close()
    await fsp.rm(directory, { recursive: true, force: true })
  }
})
