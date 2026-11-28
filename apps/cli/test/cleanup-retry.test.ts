import { expect, it, vi } from "vitest"
import { mkdirSync, mkdtempSync } from "node:fs"
import { resolve } from "node:path"
import { createCommitCoordinator, createOwnedLegacySessionStore } from "@i-harness/session-persistence/internal/commit"
import { asSessionCoordinator } from "@i-harness/session-persistence/internal/commit-facade"
import { createJsonlBackend } from "@i-harness/session-persistence-jsonl"

const owner = vi.hoisted(() => ({ attempts: 0, failOnce: false }))
vi.mock("@i-harness/session-executor", async importOriginal => {
  const actual = await importOriginal<typeof import("@i-harness/session-executor")>()
  return { ...actual, async createSessionAssembly(...args: Parameters<typeof actual.createSessionAssembly>) {
    const assembly = await actual.createSessionAssembly(...args)
    const dispose = assembly.dispose
    assembly.dispose = async () => {
      owner.attempts++
      if (owner.failOnce) { owner.failOnce = false; throw new Error("cleanup incomplete") }
      await dispose()
    }
    return assembly
  } }
})
import { HeadlessCleanupError, runHeadless } from "../src/run.ts"

it("rejects headless cleanup with a retained explicit retry", async () => {
  const parent = resolve(".tmp"); mkdirSync(parent, { recursive: true })
  const workspace = mkdtempSync(resolve(parent, "sandbox-redesign-cli-cleanup-"))
  vi.stubEnv("IH_CONFIG_DIR", workspace)
  owner.failOnce = true
  owner.attempts = 0
  try {
    const failure = await runHeadless("hello", { workspace, modelPolicy: "test-mock", approveAll: true }).then(() => undefined, error => error)
    expect(failure).toBeInstanceOf(Error)
    expect(typeof failure.retryCleanup).toBe("function")
    await failure.retryCleanup()
    expect(owner.attempts).toBe(2)
  } finally { vi.unstubAllEnvs() }
})

it.each(["completed run", "missing session"] as const)("retains the coordinator when shutdown fails after a %s", async outcome => {
  const parent = resolve(".tmp")
  mkdirSync(parent, { recursive: true })
  const workspace = mkdtempSync(resolve(parent, "cli-coordinator-cleanup-"))
  vi.stubEnv("IH_CONFIG_DIR", workspace)
  const beforeDispose = owner.attempts
  const store = createOwnedLegacySessionStore(createJsonlBackend(resolve(workspace, "legacy"), { fixedCapabilities: true }))
  const originalFailure = new Error("fixture final backend teardown failed")
  let closeAttempts = 0
  const coordinator = asSessionCoordinator(createCommitCoordinator({
    root: resolve(workspace, "commits"),
    legacy: {
      ...store,
      async close() {
        if (++closeAttempts === 1) throw originalFailure
        await store.close?.()
      },
    },
  }))
  try {
    const { id } = await coordinator.create()
    const failure: unknown = await runHeadless("hello", {
      workspace, coordinator, codeMode: { mode: "off" },
      mockScript: [{ role: "assistant", text: "fixture answer" }, { role: "assistant", text: "fixture title" }],
      ...(outcome === "completed run" ? { sessionId: id } : { resumeSessionId: "missing" }),
    }).then(() => undefined, error => error)

    expect(failure).toBeInstanceOf(HeadlessCleanupError)
    if (!(failure instanceof HeadlessCleanupError)) throw new Error("Expected retained cleanup owner")
    expect(closeAttempts).toBe(1)
    expect(failure.cause).toBeInstanceOf(AggregateError)
    if (outcome === "missing session") {
      expect((failure.cause as AggregateError).errors).toHaveLength(2)
      expect((failure.cause as AggregateError).errors[0]).toBeInstanceOf(Error)
    }
    await Promise.all([failure.retryCleanup(), failure.retryCleanup()])
    expect(closeAttempts).toBe(2)
    expect(owner.attempts - beforeDispose).toBe(outcome === "completed run" ? 1 : 0)
  } finally { vi.unstubAllEnvs() }
})
