import { expect, it, vi } from "vitest"
import { commitModelSwitch, switchJsonlModel, withSessionModelTransition } from "../src/model-switch.ts"
import { createSessionManagementFence } from "../src/session-management-fence.ts"
import { coldReaderFixture } from "../../session-executor/test/helpers/cold-reader.ts"
it("evicts a transient binding if durable selection persistence fails", async () => {
  const service = { rebindModel: vi.fn(), closeSession: vi.fn().mockResolvedValue(undefined) }
  const binding = {} as Parameters<typeof commitModelSwitch>[2]
  await expect(commitModelSwitch(service, "s", binding, async () => { throw new Error("disk failed") })).rejects.toThrow("disk failed")
  expect(service.rebindModel).toHaveBeenCalledWith("s", binding)
  expect(service.closeSession).toHaveBeenCalledWith("s")
})
it("does not persist when the service refuses a busy live rebind", async () => {
  const persist = vi.fn()
  const service = { rebindModel: vi.fn(() => { throw new Error("busy") }), closeSession: vi.fn() }
  await expect(commitModelSwitch(service, "s", {} as Parameters<typeof commitModelSwitch>[2], persist)).rejects.toThrow("busy")
  expect(persist).not.toHaveBeenCalled()
  expect(service.closeSession).not.toHaveBeenCalled()
})

it("preserves active resources and publishes a changed JSONL selection only after its durable write succeeds", async () => {
  let active = true, activeWorkflow = false
  const operations: string[] = []
  const service = {
    inspectActivity: () => ({ live: true, running: false, tasks: 1, queued: 0, active }),
    closeSession: async () => { operations.push("close") },
    rebindModel: () => { operations.push("bind"); return true },
  }
  const binding = {} as Parameters<typeof switchJsonlModel>[2]
  const apply = (fail = false) => switchJsonlModel(service, "s", binding, {
    hasDocument: () => true, hasActiveWorkflow: () => activeWorkflow,
    async persist() {
      operations.push("persist")
      if (fail) throw new Error("disk failed")
    },
  })
  await expect(apply()).rejects.toThrow("busy")
  expect(operations).toEqual([])
  active = false
  activeWorkflow = true
  await expect(apply()).rejects.toThrow("busy")
  expect(operations).toEqual([])
  activeWorkflow = false
  await expect(apply(true)).rejects.toThrow("disk failed")
  expect(operations).toEqual(["close", "persist"])
  await apply()
  expect(operations).toEqual(["close", "persist", "close", "persist", "bind"])
})

it("lets an earlier durable admission settle before applying a new model", async () => {
  const f = await coldReaderFixture()
  f.releaseRead()
  const fence = createSessionManagementFence()
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const before = (await f.coordinator.profile(f.id)).meta.modelSelection
  const mutate = vi.fn(async () => {
    await f.coordinator.updateMeta(f.id, { modelSelection: { provider: "replacement", model: "fixture" } })
  })
  let admitted: Promise<unknown> | undefined, switching: Promise<unknown> | undefined
  try {
    admitted = fence.run(f.id, async () => {
      entered.resolve()
      await release.promise
      await f.coordinator.append(f.id, [{ type: "agent/input/admitted", version: 1, seq: 0, inputId: "admitted-input", text: "pending", delivery: "queue", intent: "user" }])
    })
    await entered.promise
    switching = withSessionModelTransition(f.service, fence, f.id, mutate)
    const refused = expect(switching).rejects.toThrow(/session is busy/i)
    await expect(fence.run(f.id, async () => {})).rejects.toThrow("Session management is in progress")
    release.resolve()
    await admitted
    await refused
    expect(mutate).not.toHaveBeenCalled()
    expect((await f.coordinator.profile(f.id)).meta.modelSelection).toEqual(before)
    expect(await f.service.queueAsync!(f.id)).toMatchObject([{ id: "admitted-input", state: "queued" }])
  } finally {
    release.resolve()
    await Promise.allSettled([admitted, switching])
    await f.close()
  }
})
