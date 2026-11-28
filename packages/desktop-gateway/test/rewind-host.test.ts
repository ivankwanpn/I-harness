import { mkdtemp, mkdir, rm, writeFile, readFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { createSessionCoordinator } from "@i-harness/session-persistence"
import { createJsonlBackend } from "@i-harness/session-persistence-jsonl"
import { createJsonlCommitCoordinator } from "../../session-persistence-jsonl/src/commit-coordinator.ts"
import { asSessionCoordinator } from "@i-harness/session-persistence/internal/commit-facade"
import { RewindStore, sha256Hex } from "@i-harness/rewind"
import { encodeFrame, makeRequest, isRpcSuccess, type RpcMessage } from "@i-harness/sdk"
import { coldReaderFixture } from "../../session-executor/test/helpers/cold-reader.ts"
import { createDesktopHost } from "../src/host.ts"
import { createDesktopRewind } from "../src/rewind.ts"
import { createSessionManagementFence } from "../src/session-management-fence.ts"
it.each(["conversation", "all", "files"] as const)("previews and rewinds a cold session without a configured model (%s)", async (mode) => {
  const root = await mkdtemp(join(tmpdir(), "ih-rewind-host-"))
  const workspace = join(root, "workspace"); const sessionDir = join(root, "sessions")
  await mkdir(workspace); await mkdir(sessionDir)
  const backend = createJsonlBackend(sessionDir)
  const coordinator = createSessionCoordinator(backend)
  await coordinator.create({ sessionId: "s" })
  await coordinator.append("s", [{ type: "turn/start", seq: 0 }, { type: "user/message", seq: 1, text: "hello" }, { type: "turn/end", seq: 2 }])
  await coordinator.close()
  const store = new RewindStore({ root: sessionDir, sessionId: "s", workspace })
  const path = join(workspace, "tracked.txt")
  await writeFile(path, "after")
  const preBlob = await store.writeBlob(new TextEncoder().encode("before"))
  await store.appendPoint({ turnIndex: 0, anchorSeq: 0, promptPreview: "hello", files: [{ path: "tracked.txt", status: "modified", preBlob, afterHash: sha256Hex(new TextEncoder().encode("after")) }] })
  const frames: RpcMessage[] = []
  const host = await createDesktopHost({ workspace, sessionDir, settingsPath: join(root, "settings.json"), onWrite: (frame) => frames.push(frame) })
  let id = 0
  const call = async (method: string, params: unknown) => {
    const requestId = ++id
    await host.handleLine(encodeFrame(makeRequest(requestId, method, params)))
    const reply = frames.find((frame) => "id" in frame && frame.id === requestId)
    if (!isRpcSuccess(reply)) throw new Error(JSON.stringify(reply))
    return reply.result
  }
  try {
    await call("initialize", {})
    expect(await call("desktop/rewind/points", { sessionId: "s" })).toEqual([{ turnIndex: 0, preview: "hello", files: 1 }])
    const plan = await call("desktop/rewind/plan", { sessionId: "s", target: 0, mode }) as { fingerprint: string }
    expect(await call("desktop/rewind/execute", { sessionId: "s", target: 0, mode, fingerprint: plan.fingerprint })).toMatchObject({ eventAppended: true, truncated: mode !== "files" })
    expect(await readFile(path, "utf8")).toBe(mode === "conversation" ? "after" : "before")
    const events = (await backend.read("s")).events
    expect(events.slice(-2)).toMatchObject([
      { type: "agent/delivery-generation", version: 1, op: "close", recipientSessionId: "s", reason: "rewind", seq: 3, fenceId: expect.any(String) },
      { type: "rewind/point", seq: 4, anchorSeq: 0 },
    ])
  } finally { await host.close(); await rm(root, { recursive: true, force: true, maxRetries: 5 }) }
})

it.each(["jsonl", "commit-log"] as const)("keeps files and history intact while a saved input is queued (%s)", async (sessionStore) => {
  const root = await mkdtemp(join(tmpdir(), "ih-rewind-queue-"))
  const workspace = join(root, "workspace"), sessionDir = join(root, "sessions")
  await mkdir(workspace)
  await mkdir(sessionDir)
  const tracked = join(workspace, "tracked.txt")
  const sessionId = "s", inputId = "saved-input"
  try {
    const seed = sessionStore === "jsonl"
      ? createSessionCoordinator(createJsonlBackend(sessionDir))
      : asSessionCoordinator(createJsonlCommitCoordinator(sessionDir, { lock: { enabled: true, lockRoot: sessionDir } }))
    try {
      await seed.create({ sessionId })
      await seed.append(sessionId, [
        { type: "turn/start", seq: 0 }, { type: "user/message", seq: 1, text: "first turn" }, { type: "turn/end", seq: 2 },
        { type: "agent/input/admitted", version: 1, seq: 3, inputId, text: "pending", delivery: "queue", intent: "user" },
      ])
    } finally { await seed.close() }
    await writeFile(tracked, "after")
    const store = new RewindStore({ root: sessionDir, sessionId, workspace })
    await store.appendPoint({ turnIndex: 0, anchorSeq: 0, promptPreview: "first turn", files: [
      { path: "tracked.txt", status: "modified", preBlob: await store.writeBlob(Buffer.from("before")), afterHash: sha256Hex(Buffer.from("after")) },
    ] })
    const frames: RpcMessage[] = []
    const host = await createDesktopHost({ workspace, sessionDir, sessionStore, settingsPath: join(root, "settings.json"), onWrite: frame => frames.push(frame) })
    let id = 0
    async function call(method: string, params: Record<string, unknown> = {}) {
      const requestId = ++id
      await host.handleLine(encodeFrame(makeRequest(requestId, method, params)))
      const reply = frames.findLast(frame => "id" in frame && frame.id === requestId)
      if (!isRpcSuccess(reply)) throw Error(method + " " + JSON.stringify(reply))
      return reply.result
    }
    try {
      await call("initialize")
      const command = { sessionId, target: 0, mode: "all" }
      const { fingerprint } = (await call("desktop/rewind/plan", command)) as { fingerprint: string }
      const history = await call("session/history", { sessionId })
      expect(await call("session/status", { sessionId })).toEqual({ running: false, queued: 1 })
      await expect(call("desktop/rewind/execute", { ...command, fingerprint })).rejects.toThrow("Session is busy")
      expect(await readFile(tracked, "utf8")).toBe("after")
      expect(await call("session/history", { sessionId })).toEqual(history)
      expect(await call("session/queue", { sessionId })).toMatchObject({ items: [{ id: inputId, state: "queued" }] })

      expect(await call("session/queue/cancel", { sessionId, id: inputId })).toEqual({ cancelled: true })
      expect(await call("desktop/rewind/plan", command)).toMatchObject({ fingerprint })
      expect(await call("desktop/rewind/execute", { ...command, fingerprint })).toMatchObject({ eventAppended: true, revertedFiles: 1 })
      expect(await readFile(tracked, "utf8")).toBe("before")
    } finally { await host.close() }
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 5 }) }
}, 45_000)

it("waits for already admitted writes and counts the input they leave queued before rewinding", async () => {
  const f = await coldReaderFixture()
  f.releaseRead()
  const fence = createSessionManagementFence()
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const observedEmpty = Promise.withResolvers<void>()
  const service = {
    ...f.service,
    async queueAsync(id: string) {
      const rows = await f.service.queueAsync!(id)
      if (!rows.length) observedEmpty.resolve()
      return rows
    },
  }
  const rewind = createDesktopRewind(f.store, f.root, f.coordinator, service, fence)
  const tracked = join(f.root, "tracked.txt")
  let writer: Promise<unknown> | undefined, executing: Promise<unknown> | undefined
  try {
    await f.coordinator.append(f.id, [{ type: "turn/start", seq: 0 }, { type: "user/message", seq: 1, text: "first" }, { type: "turn/end", seq: 2 }])
    await writeFile(tracked, "after")
    const store = new RewindStore({ root: f.store, sessionId: f.id, workspace: f.root })
    await store.appendPoint({ turnIndex: 0, anchorSeq: 0, promptPreview: "first", files: [
      { path: "tracked.txt", status: "modified", preBlob: await store.writeBlob(Buffer.from("before")), afterHash: sha256Hex(Buffer.from("after")) },
    ] })
    const { fingerprint } = await rewind.plan(f.id, 0, "all")
    writer = fence.run(f.id, async () => {
      started.resolve()
      await release.promise
      await f.coordinator.append(f.id, [{ type: "agent/input/admitted", version: 1, seq: 3, inputId: "concurrent-input", text: "pending", delivery: "queue", intent: "user" }])
    })
    await started.promise
    executing = rewind.execute(f.id, 0, "all", fingerprint)
    const refused = expect(executing).rejects.toThrow("Session is busy")
    await Promise.race([observedEmpty.promise, executing.then(() => { throw Error("Rewind skipped the admission check") })])
    await expect(fence.run(f.id, async () => {})).rejects.toThrow("Session management is in progress")
    release.resolve()
    await writer
    await refused
    expect(await readFile(tracked, "utf8")).toBe("after")
    expect(await f.service.queueAsync!(f.id)).toMatchObject([{ id: "concurrent-input", state: "queued" }])
    expect((await f.coordinator.snapshot!(f.id)).session.events.map(event => event.type)).toEqual([
      "turn/start", "user/message", "turn/end", "agent/input/admitted",
    ])
  } finally {
    release.resolve()
    await Promise.allSettled([writer, executing])
    await f.close()
  }
}, 15_000)
