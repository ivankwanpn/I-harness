// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { StrictMode, useLayoutEffect } from "react"
import { afterEach, expect, it, vi } from "vitest"
import type { WorkbenchProps } from "../src/renderer/shell/Workbench.tsx"
import type { WireEvent } from "../src/renderer/session/event-window.ts"
import * as eventWindow from "../src/renderer/session/event-window.ts"
import type { DesktopBridge, DesktopRequest } from "../src/shared/bridge.ts"
const captured = vi.hoisted(() => ({ props: undefined as WorkbenchProps | undefined, onLayout: undefined as ((props: WorkbenchProps) => void) | undefined }))
vi.mock("../src/renderer/shell/Workbench.tsx", () => ({ Workbench: (props: WorkbenchProps) => {
  captured.props = props
  useLayoutEffect(() => { captured.onLayout?.(props) }, [props.selectedWorkspaceId, props.selectedSessionId])
  return null
} }))
import { App } from "../src/renderer/app.tsx"
import { useUiStore } from "../src/renderer/shell/ui-store.ts"
import { Composer, captureSessionSubmission, writeDraft, readDraft } from "../src/renderer/session/Composer.tsx"
import { readImageDrafts, writeImageDrafts } from "../src/renderer/session/image-drafts.ts"
import { preparedFork, readyFork } from './helpers/fork-contract.ts'
import type { ForkOperation } from '@i-harness/sdk/fork'
afterEach(() => { cleanup(); captured.props = undefined; captured.onLayout = undefined; localStorage.removeItem("ih:last-workspace"); useUiStore.setState({ selectedWorkspaceId: undefined, selectedSessionId: undefined, providerRevision: 0, surface: "conversation" }) })

function defer() { let resolve!: (value: unknown) => void; const promise = new Promise<unknown>((done) => { resolve = done }); return { promise, resolve } }
it("validates native notification clicks, preserves later navigation and rejects missing targets", async () => {
  const listeners = new Set<Parameters<DesktopBridge["onEvent"]>[0]>()
  const pending = defer()
  const request = fixture(input => {
    if (input.kind === "workspace/list") return Promise.resolve([{ id: "w1", label: "One", path: "D:/one" }, { id: "w2", label: "Two", path: "D:/two" }])
    if (input.kind === "desktop/notifications/target") {
      if (input.sessionId === "slow") return pending.promise
      if (input.sessionId === "gone") return Promise.reject(new Error("Archived conversation"))
      return Promise.resolve({ workspaceId: input.workspaceId, sessionId: input.sessionId, projectId: "moved" })
    }
    if (input.kind === "session/dashboard") return Promise.resolve({ sessions: [{ id: "origin", live: false }] })
    return undefined
  }, listener => { listeners.add(listener); return () => { listeners.delete(listener) } })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  const click = (sessionId: string) => act(() => {
    for (const listener of listeners) listener({ kind: "notifications/open", workspaceId: "w2", sessionId, id: sessionId })
  })
  click("slow")
  click("origin")
  await waitFor(() => expect(captured.props).toMatchObject({ selectedWorkspaceId: "w2", selectedSessionId: "origin" }))
  expect(request).toHaveBeenCalledWith({ kind: "desktop/notifications/read", id: "origin" })
  await act(async () => { pending.resolve({ workspaceId: "w2", sessionId: "slow" }); await pending.promise })
  expect(captured.props?.selectedSessionId).toBe("origin")
  click("gone")
  await screen.findByRole("alert")
  expect(captured.props?.selectedSessionId).toBe("origin")
  expect(request).not.toHaveBeenCalledWith({ kind: "desktop/notifications/read", id: "gone" })
})

it("opens the owning conversation from notification history and marks only that entry read", async () => {
  const request = fixture(input => {
    if (input.kind === "projects/list") return Promise.resolve([{ id: "moved", name: "Destination", workspaceIds: ["w1"], primaryWorkspaceId: "w1" }])
    if (input.kind === "desktop/capabilities") return Promise.resolve({ "desktop-project-scope": ["1"] })
    if (input.kind === "desktop/session/project/state") return Promise.resolve({ sessionId: input.sessionId, projectId: "moved" })
    if (input.kind === "desktop/notifications/target") {
      if (input.sessionId === "archived") return Promise.reject(new Error("Archived conversation"))
      return Promise.resolve({ workspaceId: input.workspaceId, sessionId: input.sessionId, projectId: "moved" })
    }
  })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => useUiStore.getState().setSurface("settings"))
  const { signal } = new AbortController()
  await act(async () => {
    await expect(captured.props!.onOpenNotification!({ id: "archived-entry", workspaceId: "w1", sessionId: "archived" }, signal)).rejects.toThrow("Archived conversation")
  })
  expect(useUiStore.getState().surface).toBe("settings")
  expect(request).not.toHaveBeenCalledWith({ kind: "desktop/notifications/read", id: "archived-entry" })
  await act(() => captured.props!.onOpenNotification!({ id: "entry", workspaceId: "w1", sessionId: "origin" }, signal))
  await waitFor(() => expect(captured.props).toMatchObject({ selectedProjectId: "moved", selectedWorkspaceId: "w1", selectedSessionId: "origin" }))
  expect(useUiStore.getState().surface).toBe("conversation")
  expect(request.mock.calls.map(([row]) => row).filter(row => row.kind === "desktop/notifications/read")).toEqual([{ kind: "desktop/notifications/read", id: "entry" }])
})

it("discards notification history opens superseded by another surface or a newer native click", async () => {
  const listeners = new Set<Parameters<DesktopBridge["onEvent"]>[0]>()
  const departed = defer(), removed = defer(), old = defer(), latest = defer()
  const pending = { departed, removed, old, latest }
  const request = fixture(input => {
    if (input.kind === "desktop/notifications/target") return pending[input.sessionId as keyof typeof pending]?.promise
  }, listener => { listeners.add(listener); return () => { listeners.delete(listener) } })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  function open(sessionId: string, signal = new AbortController().signal) {
    let result: Promise<void>
    act(() => { result = captured.props!.onOpenNotification!({ id: sessionId, workspaceId: "w1", sessionId }, signal) })
    return result!
  }
  act(() => useUiStore.getState().setSurface("settings"))
  const first = open("departed")
  act(() => {
    useUiStore.getState().setSurface("conversation")
    useUiStore.getState().setSurface("settings")
  })
  await act(async () => { departed.resolve({ workspaceId: "w1", sessionId: "departed" }); await first })
  expect(useUiStore.getState().surface).toBe("settings")
  const subsection = new AbortController()
  const fromRemovedSubsection = open("removed", subsection.signal)
  subsection.abort()
  await act(async () => { removed.resolve({ workspaceId: "w1", sessionId: "removed" }); await fromRemovedSubsection })
  expect(useUiStore.getState().surface).toBe("settings")
  const second = open("old")
  act(() => {
    for (const listener of listeners) listener({ kind: "notifications/open", id: "latest", workspaceId: "w1", sessionId: "latest" })
  })
  await act(async () => { old.resolve({ workspaceId: "w1", sessionId: "old" }); await second })
  expect(useUiStore.getState().surface).toBe("settings")
  await act(async () => { latest.resolve({ workspaceId: "w1", sessionId: "latest" }); await latest.promise })
  expect(captured.props?.selectedSessionId).toBe("latest")
  expect(request.mock.calls.map(([row]) => row).filter(row => row.kind === "desktop/notifications/read")).toEqual([{ kind: "desktop/notifications/read", id: "latest" }])
})
it.each(['sidebar', 'conversation'] as const)('only rereads dashboard data changed by the actual %s management callback', async entry => {
  useUiStore.setState({ selectedWorkspaceId: 'w1', selectedSessionId: 'a' })
  let title = 'Original conversation'
  const requests = fixture(input => {
    if (input.kind === 'session/dashboard') return Promise.resolve({ sessions: [{ id: 'a', title, live: false }] })
    if (input.kind === 'desktop/session/manage') {
      if (input.action === 'unread') return Promise.reject(new Error('Navigation write refused'))
      if (input.action === 'rename') title = input.title!
      return Promise.resolve({ sessionId: 'a' })
    }
    return undefined
  })
  await waitFor(() => expect(captured.props?.dashboard?.sessions[0]?.title).toBe('Original conversation'))
  const manage = (action: 'read' | 'pin' | 'unread' | 'rename', title?: string) => entry === 'sidebar'
    ? captured.props!.onManageSessionInWorkspace!('w1', 'a', action, title)
    : captured.props!.onManageSession!('a', action, title)
  const dashboardReads = () => requests.mock.calls.filter(([input]) => input.kind === 'session/dashboard')
  requests.mockClear()
  await act(async () => { await manage('read'); await manage('pin') })
  expect(requests).toHaveBeenCalledWith({ kind: 'desktop/session/manage', workspaceId: 'w1', sessionId: 'a', action: 'read' })
  expect(requests).toHaveBeenCalledWith({ kind: 'desktop/session/manage', workspaceId: 'w1', sessionId: 'a', action: 'pin' })
  expect(dashboardReads()).toHaveLength(0)
  await act(async () => { await expect(manage('unread')).rejects.toThrow('Navigation write refused') })
  expect(dashboardReads()).toHaveLength(0)
  expect(captured.props?.selectedSessionId).toBe('a')

  await act(async () => { await manage('rename', 'Renamed conversation') })
  expect(requests).toHaveBeenCalledWith({ kind: 'desktop/session/manage', workspaceId: 'w1', sessionId: 'a', action: 'rename', title: 'Renamed conversation' })
  expect(dashboardReads()).toEqual([[{ kind: 'session/dashboard', workspaceId: 'w1' }]])
  expect(captured.props?.dashboard?.sessions[0]?.title).toBe('Renamed conversation')
})

it('both actual App fork callbacks join one preparation and one held operation before navigation', async () => {
  const pending = defer(), prepared = preparedFork('a')
  const requests = fixture(request => {
    const value = request as unknown as { kind: string; operation?: ForkOperation }
    if (value.kind === 'desktop/session/fork/prepare') return pending.promise
    if (value.kind === 'desktop/session/fork/begin') return Promise.resolve(readyFork(value.operation!))
    if (value.kind === 'desktop/session/manage') return Promise.resolve({ sessionId: 'raw-child' })
    return undefined
  })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe('w1'))
  act(() => captured.props!.onSelectSession('a'))
  await waitFor(() => expect(captured.props?.selectedSessionId).toBe('a'))
  let sidebar!: Promise<void>, conversation!: Promise<void>
  act(() => { sidebar = captured.props!.onManageSessionInWorkspace!('w1', 'a', 'fork'); conversation = captured.props!.onManageSession!('a', 'fork') })
  try {
    await waitFor(() => expect(requests.mock.calls.filter(([request]) => (request as { kind: string }).kind === 'desktop/session/fork/prepare')).toHaveLength(1))
    expect(requests.mock.calls.filter(([request]) => (request as { kind: string }).kind === 'desktop/session/fork/begin')).toHaveLength(0)
    expect(captured.props?.selectedSessionId).toBe('a')
  } finally { await act(async () => { pending.resolve(prepared); await Promise.all([sidebar, conversation]) }) }
  const begins = requests.mock.calls.map(([request]) => request as unknown as { kind: string; operation?: ForkOperation }).filter(request => request.kind === 'desktop/session/fork/begin')
  expect(begins).toHaveLength(1)
  expect(requests.mock.calls.some(([request]) => request.kind === 'desktop/session/manage' && (request as { action: string }).action === 'fork')).toBe(false)
  expect(captured.props?.selectedSessionId).toBe(begins[0]!.operation!.invocation.targetSessionId)
})
it.each(['sidebar', 'conversation'] as const)('actual %s fork retains refresh failure and guards retry navigation across selection ABA', async first => {
  let fail = false, operation!: ForkOperation, retries = 0
  const pending = defer()
  const requests = fixture(request => {
    if (request.kind === 'desktop/session/fork/prepare') return Promise.resolve(preparedFork('a'))
    if (request.kind === 'desktop/session/fork/begin') { operation = request.operation; fail = true; return Promise.resolve(readyFork(operation)) }
    if (request.kind === 'desktop/session/fork/retry') { expect(request.operation).toEqual(operation); return ++retries === 1 ? pending.promise : Promise.resolve(readyFork(operation, 'adopted')) }
    if (request.kind === 'session/dashboard') return fail ? Promise.reject(new Error('fork dashboard refresh failed')) : Promise.resolve({ sessions: [{ id: 'a', live: false }] })
    return undefined
  })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe('w1')); act(() => captured.props!.onSelectSession('a'))
  await waitFor(() => expect(captured.props?.selectedSessionId).toBe('a'))
  const call = (which: 'sidebar' | 'conversation') => which === 'sidebar' ? captured.props!.onManageSessionInWorkspace!('w1', 'a', 'fork') : captured.props!.onManageSession!('a', 'fork')
  await act(async () => { await expect(call(first)).rejects.toThrow('fork dashboard refresh failed') })
  expect(captured.props?.selectedSessionId).toBe('a'); expect(captured.props?.error).toBeUndefined()
  fail = false
  let running!: Promise<void>
  act(() => { running = call(first === 'sidebar' ? 'conversation' : 'sidebar') })
  await waitFor(() => expect(retries).toBe(1))
  act(() => captured.props!.onSelectSession('b')); act(() => captured.props!.onSelectSession('a'))
  await act(async () => { pending.resolve(readyFork(operation, 'adopted')); await running })
  expect(captured.props?.selectedSessionId).toBe('a')
  await act(async () => { await call(first) })
  expect(captured.props?.selectedSessionId).toBe(operation.invocation.targetSessionId)
  expect(requests.mock.calls.filter(([request]) => request.kind === 'desktop/session/fork/prepare')).toHaveLength(1)
  expect(requests.mock.calls.some(([request]) => request.kind === 'session/cancel')).toBe(false)
})
it.each(['sidebar', 'conversation'] as const)('explicit fresh from the actual %s callback replaces the shared attempt only after settlement', async freshEntry => {
  const operations: ForkOperation[] = [], retries: ForkOperation[] = []
  const requests = fixture(request => {
    if (request.kind === 'desktop/session/fork/prepare') return Promise.resolve(preparedFork('a'))
    if (request.kind === 'desktop/session/fork/begin') { operations.push(request.operation); return Promise.resolve(readyFork(request.operation)) }
    if (request.kind === 'desktop/session/fork/retry') { retries.push(request.operation); return Promise.resolve(readyFork(request.operation, 'adopted')) }
    return undefined
  })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe('w1')); act(() => captured.props!.onSelectSession('a'))
  await act(async () => { await captured.props!.onManageSessionInWorkspace!('w1', 'a', 'fork') })
  act(() => captured.props!.onSelectSession('a'))
  await act(async () => {
    if (freshEntry === 'sidebar') await captured.props!.onManageSessionInWorkspace!('w1', 'a', 'fork-fresh')
    else await captured.props!.onManageSession!('a', 'fork-fresh')
  })
  expect(operations).toHaveLength(2); expect(operations[1]!.invocation.targetSessionId).not.toBe(operations[0]!.invocation.targetSessionId)
  act(() => captured.props!.onSelectSession('a'))
  await act(async () => { await captured.props!.onManageSession!('a', 'fork') })
  expect(retries).toEqual([operations[1]])
  expect(requests.mock.calls.filter(([request]) => request.kind === 'desktop/session/fork/prepare')).toHaveLength(2)
})
it("keeps newer service state over reordered notifications and legacy completion of a preceding prompt", async () => {
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  fixture(() => undefined, listener => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props!.conversation!.queue).toEqual([]))
  const state = (running: boolean, revision: number, sessionId = "a") => emit({ kind: "sdk/notification", workspaceId: "w1", method: "session/execution-state", params: { sessionId, running, queued: 0, revision } })
  act(() => state(true, 3))
  expect(captured.props!.conversation!.running).toBe(true)
  act(() => {
    state(false, 2)
    state(false, 3)
    state(false, 4, "other")
    emit({ kind: "sdk/notification", workspaceId: "w1", method: "session/status", params: { sessionId: "a", status: "completed" } })
  })
  expect(captured.props!.conversation!.running).toBe(true)
  act(() => state(false, 4))
  expect(captured.props!.conversation!.running).toBe(false)
  act(() => {
    emit({ kind: "sdk/disconnected", workspaceId: "w1", message: "fixture disconnect" })
    state(true, 1)
  })
  expect(captured.props!.conversation!.running).toBe(true)
  act(() => captured.props!.onSelectSession("b"))
  act(() => state(true, 1, "b"))
  expect(captured.props!.conversation!.running).toBe(true)
})

it("refreshes internal execution settlement and rejects an earlier running queue snapshot", async () => {
  const stale = defer()
  let reads = 0
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  fixture(request => request.kind === "session/queue" ? (++reads === 1 ? stale.promise : Promise.resolve([])) : undefined,
    listener => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(reads).toBe(1))
  act(() => emit({ kind: "sdk/notification", workspaceId: "w1", method: "session/execution-state", params: { sessionId: "a", running: false, queued: 0, revision: 2 } }))
  await act(async () => { stale.resolve([{ id: "old", state: "running" }]); await stale.promise })
  expect(captured.props!.conversation!.running).toBe(false)
  await waitFor(() => expect(reads).toBeGreaterThan(1))
  expect(captured.props!.conversation!.queue).toEqual([])
})
it("restores running from the authoritative queue on selection and retains it until cancellation settles", async () => {
  fixture(request => request.kind === "session/cancel" ? Promise.resolve({ cancelled: true })
    : request.kind === "session/queue" ? Promise.resolve([{ id: "active", text: "active", delivery: "queue", intent: "user", state: "running", order: 1 }]) : undefined)
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props!.conversation!.queue?.[0]?.state).toBe("running"))
  expect(captured.props!.conversation!.running).toBe(true)
  await act(async () => captured.props!.conversation!.onCancel())
  expect(captured.props!.conversation!.running).toBe(true)
})

it("stops only the input owned by the clicked render when the queue has already advanced", async () => {
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  let inputId = "input-A"
  const requests = fixture(request => {
    if (request.kind === "desktop/capabilities") return Promise.resolve({ "desktop-input": ["1", "stop-running"] })
    if (request.kind === "desktop/session/input/state") return Promise.resolve({
      items: [{ id: inputId, text: inputId, delivery: "queue", intent: "user", state: "running", order: 1 }], resumable: false,
    })
    if (request.kind === "desktop/session/input/stop") return Promise.resolve(request.inputId === inputId ? { cancelled: true } : { cancelled: false, reason: "stale-input" })
    return undefined
  }, listener => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("s"))
  await waitFor(() => expect(captured.props!.conversation!.stopTarget).toEqual({ kind: "input", inputId: "input-A" }))
  const clickedStop = captured.props!.conversation!.onCancel
  inputId = "input-B"
  act(() => emit({ kind: "sdk/notification", workspaceId: "w1", method: "session/execution-state", params: { sessionId: "s", running: true, queued: 0, revision: 2 } }))
  await waitFor(() => expect(captured.props!.conversation!.stopTarget).toEqual({ kind: "input", inputId: "input-B" }))
  await act(async () => { expect(await clickedStop()).toBe(false) })
  expect(requests.mock.calls.filter(([request]) => ["desktop/session/input/stop", "desktop/session/input/cancel", "session/cancel"].includes(request.kind)))
    .toEqual([[{ kind: "desktop/session/input/stop", workspaceId: "w1", sessionId: "s", inputId: "input-A" }]])

  const selectedStop = captured.props!.conversation!.onCancel
  act(() => captured.props!.onSelectSession("other"))
  await act(async () => { expect(await selectedStop()).toBe(false) })
  expect(requests.mock.calls.filter(([request]) => request.kind === "desktop/session/input/stop")).toHaveLength(1)
})

it("keeps early admission unscoped work unstopped and cancels only the submitted compaction ID", async () => {
  const compact = defer()
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  const requests = fixture(request => {
    if (request.kind === "desktop/capabilities") return Promise.resolve({ "desktop-input": ["1", "stop-running"], "desktop-compaction": ["1", "cancel-operation"] })
    if (request.kind === "desktop/session/input/state") return Promise.resolve({ items: [{ id: "preparing", state: "queued" }], resumable: false })
    if (request.kind === "desktop/session/compact") return compact.promise
    if (request.kind === "desktop/session/compact/cancel") return Promise.resolve({ cancelled: false, reason: "stale-operation" })
    return undefined
  }, listener => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.capabilities["desktop-input"]).toContain("stop-running"))
  act(() => captured.props!.onSelectSession("s"))
  await waitFor(() => expect(captured.props!.conversation!.queue).toBeDefined())
  const executionState = (running: boolean, revision: number) => emit({ kind: "sdk/notification", workspaceId: "w1", method: "session/execution-state", params: { sessionId: "s", running, queued: 1, revision } })
  act(() => executionState(true, 1))
  expect(captured.props!.conversation!.running).toBe(true)
  expect(captured.props!.conversation!.stopTarget).toBeNull()
  await act(async () => { expect(await captured.props!.conversation!.onCancel()).toBe(false) })
  act(() => executionState(false, 2))
  let compacting!: Promise<void>
  act(() => { compacting = captured.props!.conversation!.onCompact!() })
  const sent = requests.mock.calls.map(([request]) => request).find(request => request.kind === "desktop/session/compact")
  expect(sent?.operationId).toMatch(/^[0-9a-f-]{36}$/i)
  expect(captured.props!.conversation!.stopTarget).toEqual({ kind: "compact", operationId: sent!.operationId })
  await act(async () => { expect(await captured.props!.conversation!.onCancel()).toBe(false) })
  expect(requests).toHaveBeenCalledWith({ kind: "desktop/session/compact/cancel", workspaceId: "w1", sessionId: "s", operationId: sent!.operationId })
  expect(requests.mock.calls.some(([request]) => ["session/cancel", "desktop/session/input/stop", "desktop/session/input/cancel"].includes(request.kind))).toBe(false)
  await act(async () => { compact.resolve({ compacted: false, shadowedSeqs: [] }); await compacting })
})
it.each(["queued", "idle"] as const)("does not replace a newer %s notification with an earlier queue snapshot", async status => {
  const pending = defer()
  let queueReads = 0
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  fixture(request => request.kind === "session/queue" ? (++queueReads, pending.promise) : undefined,
    listener => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(queueReads).toBeGreaterThan(0))
  act(() => emit({ kind: "sdk/notification", workspaceId: "w1", method: "session/status", params: { sessionId: "a", status } }))
  await act(async () => {
    pending.resolve(status === "queued" ? [] : [{ id: "old", state: "running" }])
    await pending.promise
  })
  expect(captured.props!.conversation!.running).toBe(status === "queued")
})
it.each(["task", "queue", "resume"] as const)("reports a rejected %s action in the selected conversation", async action => {
  fixture(request => ["session/tasks/cancel", "session/queue/cancel", "desktop/session/input/resume"].includes(request.kind) ? Promise.reject(new Error("operation unavailable")) : undefined)
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props!.conversation!.tasks).toEqual([]))
  await act(async () => {
    if (action === "task") captured.props!.conversation!.onCancelTask("t1")
    else if (action === "queue") captured.props!.conversation!.onCancelQueue("q1")
    else await captured.props!.conversation!.onResumeQueue!().catch(() => undefined)
  })
  await waitFor(() => expect(captured.props!.conversation!.taskError).toContain("operation unavailable"))
})
it("distinguishes pending capability discovery from a completed empty capability map", async () => {
  const reply = defer()
  fixture(request => request.kind === "desktop/capabilities" ? reply.promise : undefined)
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  expect(captured.props?.capabilitiesReady).toBe(false)
  await act(async () => { reply.resolve({}); await reply.promise })
  expect(captured.props?.capabilitiesReady).toBe(true)
  expect(captured.props?.capabilities).toEqual({})
})
it("binds capability readiness to the selected workspace and ignores a late earlier reply", async () => {
  const first = defer(), second = defer()
  fixture(request => request.kind === "desktop/capabilities" ? request.workspaceId === "w1" ? first.promise : second.promise : undefined)
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectWorkspace("w2"))
  expect(captured.props?.capabilitiesReady).toBe(false)
  await act(async () => { first.resolve({ "desktop-agent-settings": ["1"] }); await first.promise })
  expect(captured.props?.selectedWorkspaceId).toBe("w2")
  expect(captured.props?.capabilitiesReady).toBe(false)
  expect(captured.props?.capabilities).toEqual({})
  await act(async () => { second.resolve({ "desktop-memory": ["1"] }); await second.promise })
  expect(captured.props?.capabilitiesReady).toBe(true)
  expect(captured.props?.capabilities).toEqual({ "desktop-memory": ["1"] })
})
it("clears renderer drafts only for confirmed successful native permanent deletions", async () => {
  writeDraft("w1", "delete-ok", "delete me"); writeDraft("w1", "delete-failed", "keep failure"); writeDraft("w1", "new-task:unassigned", "keep new task")
  fixture(request => request.kind === "desktop/session/batch" ? Promise.resolve({ results: [{ sessionId: "delete-ok", ok: true }, { sessionId: "delete-failed", ok: false, sessionDeleted: true, error: "Native cleanup failed" }] }) : undefined)
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  await act(async () => { await captured.props!.onBatchSessions!("w1", { action: "delete", sessionIds: ["delete-ok", "delete-failed"] }) })
  expect(readDraft("w1", "delete-ok")).toBe(""); expect(readDraft("w1", "delete-failed")).toBe("keep failure"); expect(readDraft("w1", "new-task:unassigned")).toBe("keep new task")
})
it.each([undefined, "destination"])("settles async authoritative ownership %s despite the selected workspace grouping", async (owner) => {
  const pending: ReturnType<typeof defer>[] = []
  fixture(request => request.kind === "projects/list" ? Promise.resolve([{ id: "original", name: "Original", workspaceIds: ["w1"] }, { id: "destination", name: "Destination", workspaceIds: ["w2"] }])
    : request.kind === "desktop/capabilities" ? Promise.resolve({ "desktop-project-scope": ["1"] })
    : request.kind === "desktop/session/project/state" ? (() => { const reply = defer(); pending.push(reply); return reply.promise })() : undefined)
  await waitFor(() => expect(captured.props?.capabilities["desktop-project-scope"]).toEqual(["1"]))
  act(() => captured.props!.onSelectSessionInWorkspace!("w1", "a", "original"))
  await waitFor(() => expect(pending).toHaveLength(1))
  expect(captured.props!.conversation!.projectReady).toBe(false)
  expect(captured.props!.selectedProjectId).toBeUndefined()
  expect(captured.props!.projectContext).toEqual({ status: "loading" })
  await act(async () => { pending[0]!.resolve({ sessionId: "a", ...(owner ? { projectId: owner } : {}) }); await pending[0]!.promise })
  expect(pending).toHaveLength(1)
  expect(captured.props!.conversation!.projectReady).toBe(true)
  expect(captured.props!.selectedProjectId).toBe(owner)
  expect(captured.props!.projectContext).toMatchObject({ status: "ready", projectId: owner })
})

it("keeps a restored selection until the live workspace confirms it after a saved opening preview", async () => {
  useUiStore.setState({ selectedWorkspaceId: "w1", selectedSessionId: "returning" })
  const capabilities = defer()
  const live = defer()
  const request = fixture(input => {
    if (input.kind === "desktop/capabilities") return capabilities.promise
    if (input.kind === "session/dashboard") return input.opening
      ? Promise.resolve({ sessions: [{ id: "saved", title: "Saved conversation", live: false }], committedOnly: true })
      : live.promise
    return undefined
  })
  await waitFor(() => expect(captured.props?.dashboard?.sessions[0]?.title).toBe("Saved conversation"))
  expect(captured.props!.selectedSessionId).toBe("returning")
  await act(async () => { capabilities.resolve({}); await capabilities.promise })
  await waitFor(() => expect(request).toHaveBeenCalledWith({ kind: "session/dashboard", workspaceId: "w1" }))
  await act(async () => { live.resolve({ sessions: [{ id: "returning", title: "Original selection", live: true, running: true }] }); await live.promise })
  expect(captured.props!.dashboard?.sessions).toEqual([{ id: "returning", title: "Original selection", live: true, running: true }])
  expect(captured.props!.selectedSessionId).toBe("returning")
})

it("confirms the selected session's project while the workspace dashboard is still loading", async () => {
  const listing = Promise.withResolvers<unknown>()
  fixture(request => {
    if (request.kind === "session/dashboard") return listing.promise
    if (request.kind === "desktop/capabilities") return Promise.resolve({ "desktop-project-scope": ["1"] })
    if (request.kind === "desktop/session/project/state") return Promise.resolve({ sessionId: request.sessionId, projectId: "project" })
    if (request.kind === "projects/list") return Promise.resolve([{ id: "project", name: "Product", workspaceIds: ["w1"] }])
    if (request.kind === "session/model/state") return Promise.resolve({ status: "ready", providerId: "p", modelId: "m", label: "model" })
  })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props?.projectContext).toMatchObject({ status: "ready", projectId: "project" }))
  expect(captured.props?.conversation?.canSend).toBe(true)
  await act(async () => { listing.reject(new Error("Conversation list unavailable")) })
  expect(captured.props?.connection).toBe("online")
  expect(captured.props?.conversation?.canSend).toBe(true)
})

it("opens only the selected conversation's history when a workspace has multiple saved conversations", async () => {
  const request = fixture(input => input.kind === "session/dashboard" ? Promise.resolve({ sessions: [
    { id: "a", live: false }, { id: "b", live: false }, { id: "c", live: false },
  ] }) : undefined)
  await waitFor(() => expect(captured.props?.dashboard?.sessions).toHaveLength(3))
  expect(request).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "session/history" }))
  act(() => captured.props!.onSelectSession("b"))
  await waitFor(() => expect(request).toHaveBeenCalledWith(expect.objectContaining({ kind: "session/history", sessionId: "b" })))
  expect(request).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "session/history", sessionId: "a" }))
  expect(request).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "session/history", sessionId: "c" }))
})

it("does not replace failed saved ownership with a folder-derived project", async () => {
  fixture(request => request.kind === "projects/list" ? Promise.resolve([{ id: "A", name: "A", workspaceIds: ["w1"] }])
    : request.kind === "desktop/capabilities" ? Promise.resolve({ "desktop-project-scope": ["1"] })
    : request.kind === "desktop/session/project/state" ? Promise.reject(new Error("Owner unavailable")) : undefined)
  await waitFor(() => expect(captured.props?.capabilities["desktop-project-scope"]).toEqual(["1"]))
  act(() => captured.props!.onSelectSessionInWorkspace!("w1", "a", "A"))
  await waitFor(() => expect(captured.props!.conversation!.sendReason).toBe("Owner unavailable"))
  expect(captured.props!.projectContext).toEqual({ status: "unavailable" })
  expect(captured.props!.selectedProjectId).toBeUndefined()
  expect(captured.props!.selectedWorkspaceId).toBe("w1")
  expect(captured.props!.selectedSessionId).toBe("a")
})

it.each([{ sessionId: "other", projectId: "A" }, { sessionId: "a", projectId: null }])("rejects an invalid ownership response %j without inventing a selected project", async owner => {
  fixture(request => request.kind === "projects/list" ? Promise.resolve([{ id: "A", name: "A", workspaceIds: ["w1"] }])
    : request.kind === "desktop/capabilities" ? Promise.resolve({ "desktop-project-scope": ["1"] })
    : request.kind === "desktop/session/project/state" ? Promise.resolve(owner) : undefined)
  await waitFor(() => expect(captured.props?.capabilities["desktop-project-scope"]).toEqual(["1"]))
  act(() => captured.props!.onSelectSessionInWorkspace!("w1", "a", "A"))
  await waitFor(() => expect(captured.props!.conversation!.sendReason).toBe("Invalid conversation project owner"))
  expect(captured.props!.selectedProjectId).toBeUndefined()
  expect(captured.props!.conversation!.projectReady).toBe(false)
  expect(captured.props!.projectContext).toEqual({ status: "unavailable" })
})

it("preserves removed-owner history without presenting a missing project as selected", async () => {
  const request = fixture(request => request.kind === "projects/list" ? Promise.resolve([{ id: "A", name: "A", workspaceIds: ["w1"] }])
    : request.kind === "desktop/capabilities" ? Promise.resolve({ "desktop-project-scope": ["1"] })
    : request.kind === "desktop/session/project/state" ? Promise.resolve({ sessionId: "a", projectId: "removed" }) : undefined)
  await waitFor(() => expect(captured.props?.capabilities["desktop-project-scope"]).toEqual(["1"]))
  act(() => captured.props!.onSelectSessionInWorkspace!("w1", "a"))
  await waitFor(() => expect(captured.props!.conversation!.projectReady).toBe(true))
  expect(captured.props!.selectedProjectId).toBeUndefined()
  expect(captured.props!.selectedWorkspaceId).toBe("w1")
  expect(captured.props!.selectedSessionId).toBe("a")
  expect(request.mock.calls.some(([value]) => value.kind === "desktop/session/project/bind")).toBe(false)
  expect(captured.props!.projectContext).toMatchObject({ status: "ready", projectId: "removed", projectName: undefined })
})

const sharedProjects = [
  { id: "A", name: "A", workspaceIds: ["w1"], primaryWorkspaceId: "w1", createdAt: "2026-10-10T00:00:00Z", updatedAt: "2026-10-10T00:00:00Z" },
  { id: "B", name: "B", workspaceIds: ["w1", "w2"], primaryWorkspaceId: "w2", createdAt: "2026-10-10T00:00:00Z", updatedAt: "2026-10-10T00:00:00Z" },
]
const sharedFolders = [
  { id: "w1", path: "D:/agent-complete/playground", label: "playground" },
  { id: "w2", path: "D:/agent-complete/second", label: "second" },
]
it("keeps an explicit project selection and its primary member without guessing the first shared-folder project", async () => {
  fixture(request => request.kind === "projects/list" ? Promise.resolve(sharedProjects)
    : request.kind === "workspace/list" ? Promise.resolve(sharedFolders) : undefined)
  await waitFor(() => expect(captured.props?.projects).toEqual(sharedProjects))
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  expect(captured.props!.selectedProjectId).toBeUndefined()
  act(() => captured.props!.onSelectProject!("B"))
  expect(captured.props!.selectedProjectId).toBe("B")
  expect(captured.props!.selectedWorkspaceId).toBe("w2")
  expect(captured.props!.selectedSessionId).toBeUndefined()
})

it("clears a persisted selection that is no longer in the conversation list", async () => {
  useUiStore.setState({ selectedWorkspaceId: "w1", selectedSessionId: "old-reviewer" })
  fixture(() => undefined)
  await waitFor(() => expect(captured.props?.selectedSessionId).toBeUndefined())
})
it("reconciles the restored selection when StrictMode replays the initial effect", async () => {
  useUiStore.setState({ selectedWorkspaceId: "w1", selectedSessionId: "old-reviewer" })
  fixture(() => undefined, undefined, true)
  await waitFor(() => expect(captured.props?.selectedSessionId).toBeUndefined())
})
it("does not clear a newer selection while the initial list was still loading", async () => {
  const dashboard = defer()
  useUiStore.setState({ selectedWorkspaceId: "w1", selectedSessionId: "old-reviewer" })
  fixture((request) => request.kind === "session/dashboard" ? dashboard.promise : undefined)
  act(() => captured.props!.onSelectSession("a"))
  await act(async () => { dashboard.resolve({ sessions: [] }); await dashboard.promise })
  expect(captured.props?.selectedSessionId).toBe("a")
})
it("preserves a restored selection when a partial listing omits its session", async () => {
  useUiStore.setState({ selectedWorkspaceId: "w1", selectedSessionId: "omitted" })
  const request = fixture(input => input.kind === "session/dashboard"
    ? Promise.resolve({ sessions: [{ id: "healthy", live: false }], listingPartial: true }) : undefined)
  await waitFor(() => expect(captured.props?.dashboard?.listingPartial).toBe(true))
  expect(captured.props?.selectedSessionId).toBe("omitted")
  expect(request).toHaveBeenCalledWith({ kind: "session/dashboard", workspaceId: "w1", opening: true })
})

it("does not reconcile a later user selection when retrying an unavailable initial listing", async () => {
  let reads = 0
  useUiStore.setState({ selectedWorkspaceId: "w1", selectedSessionId: "old-reviewer" })
  fixture((request) => request.kind === "session/dashboard" ? Promise.resolve(++reads === 1 ? { sessions: [], listingUnavailable: true } : { sessions: [] }) : undefined)
  await waitFor(() => expect(captured.props?.connection).toBe("online"))
  act(() => captured.props!.onSelectSession("a"))
  act(() => captured.props!.onRetry!())
  await waitFor(() => expect(reads).toBe(2))
  await waitFor(() => expect(captured.props?.connection).toBe("online"))
  expect(captured.props?.selectedSessionId).toBe("a")
})
it("recovers the selected unconfigured session after provider settings are saved", async () => {
  let configured = false
  fixture((request) => request.kind === "session/model/state" ? Promise.resolve(configured ? { status: "ready", providerId: "p", modelId: "m", label: "Configured" } : { status: "unconfigured", reason: "missing key" }) : undefined)
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props!.conversation!.modelState?.status).toBe("unconfigured"))
  configured = true
  act(() => useUiStore.setState((state) => ({ providerRevision: state.providerRevision + 1 })))
  await waitFor(() => expect(captured.props!.conversation!.modelLabel).toBe("Configured"))
})
it("loads work state for the selected session and refreshes it after a Todo event", async () => {
  let readCount = 0
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  const request = fixture((request) => request.kind === "desktop/capabilities" ? Promise.resolve({ "desktop-work-state": ["1"] })
    : request.kind === "desktop/session/work-state" ? Promise.resolve({ todos: [{ content: ++readCount === 1 ? "First" : "Second", status: "in_progress" }], goal: null }) : undefined,
  (listener) => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.capabilities["desktop-work-state"]).toEqual(["1"]))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props!.conversation?.workState?.todos?.[0]?.content).toBe("First"))
  act(() => emit({ kind: "sdk/notification", workspaceId: "w1", method: "session/event", params: { sessionId: "a", event: { type: "todo/write", version: 1, items: [{ content: "Second", status: "in_progress" }] } } }))
  await waitFor(() => expect(captured.props!.conversation?.workState?.todos?.[0]?.content).toBe("Second"))
  expect(request.mock.calls.filter(([value]) => value.kind === "desktop/session/work-state")).toHaveLength(2)
})

it("ignores a late work-state read from the previously selected session", async () => {
  const old = defer()
  fixture((request) => request.kind === "desktop/capabilities" ? Promise.resolve({ "desktop-work-state": ["1"] })
    : request.kind === "desktop/session/work-state" ? request.sessionId === "a" ? old.promise : Promise.resolve({ todos: [{ content: "B only", status: "pending" }], goal: null }) : undefined)
  await waitFor(() => expect(captured.props?.capabilities["desktop-work-state"]).toEqual(["1"]))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props?.selectedSessionId).toBe("a"))
  act(() => captured.props!.onSelectSession("b"))
  await waitFor(() => expect(captured.props!.conversation?.workState?.todos?.[0]?.content).toBe("B only"))
  await act(async () => { old.resolve({ todos: [{ content: "A only", status: "pending" }], goal: null }); await old.promise })
  expect(captured.props!.conversation?.workState?.todos?.[0]?.content).toBe("B only")
})

it("hides an earlier snapshot while revisiting a session until its fresh read resolves", async () => {
  const returning = defer()
  const other = defer()
  let aReads = 0
  let bReads = 0
  fixture((request) => request.kind === "desktop/capabilities" ? Promise.resolve({ "desktop-work-state": ["1"] })
    : request.kind === "desktop/session/work-state" ? request.sessionId === "a"
      ? ++aReads === 1 ? Promise.resolve({ todos: [{ content: "Earlier A", status: "pending" }], goal: null }) : returning.promise
      : (bReads += 1, other.promise) : undefined)
  await waitFor(() => expect(captured.props?.capabilities["desktop-work-state"]).toEqual(["1"]))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props!.conversation?.workState?.todos?.[0]?.content).toBe("Earlier A"))
  act(() => captured.props!.onSelectSession("b"))
  await waitFor(() => expect(bReads).toBe(1))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(aReads).toBe(2))
  expect(captured.props!.conversation?.workState).toBeUndefined()
  await act(async () => { returning.resolve({ todos: [{ content: "Current A", status: "completed" }], goal: null }); await returning.promise })
  await waitFor(() => expect(captured.props!.conversation?.workState?.todos?.[0]?.content).toBe("Current A"))
  await act(async () => { other.resolve({ todos: [{ content: "B", status: "pending" }], goal: null }); await other.promise })
  expect(captured.props!.conversation?.workState?.todos?.[0]?.content).toBe("Current A")
})

it("keeps a newer Goal projection when an older same-session read resolves last", async () => {
  const old = defer()
  let reads = 0
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  fixture((request) => request.kind === "desktop/capabilities" ? Promise.resolve({ "desktop-work-state": ["1"] })
    : request.kind === "desktop/session/work-state" ? ++reads === 1 ? old.promise : Promise.resolve({ todos: null, goal: { id: "g", revision: 2, objective: "New goal", phase: "active" } }) : undefined,
  (listener) => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.capabilities["desktop-work-state"]).toEqual(["1"]))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(reads).toBe(1))
  act(() => emit({ kind: "sdk/notification", workspaceId: "w1", method: "session/event", params: { sessionId: "a", event: { type: "goal/change", version: 1, operation: "edit" } } }))
  await waitFor(() => expect(captured.props!.conversation?.workState?.goal?.objective).toBe("New goal"))
  await act(async () => { old.resolve({ todos: null, goal: { id: "g", revision: 1, objective: "Old goal", phase: "active" } }); await old.promise })
  expect(captured.props!.conversation?.workState?.goal?.objective).toBe("New goal")
})

it("shows a work-state read failure and recovers through the retry action", async () => {
  let reads = 0
  fixture((request) => request.kind === "desktop/capabilities" ? Promise.resolve({ "desktop-work-state": ["1"] })
    : request.kind === "desktop/session/work-state" ? ++reads === 1 ? Promise.reject(new Error("work state offline")) : Promise.resolve({ todos: [], goal: null }) : undefined)
  await waitFor(() => expect(captured.props?.capabilities["desktop-work-state"]).toEqual(["1"]))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props!.conversation?.workStateError).toContain("work state offline"))
  expect(captured.props!.conversation?.workState).toBeUndefined()
  act(() => captured.props!.conversation!.onRetryWorkState!())
  await waitFor(() => expect(captured.props!.conversation?.workState?.todos).toEqual([]))
  expect(captured.props!.conversation?.workStateError).toBeUndefined()
})

it("removes a stale Goal when refreshing it fails after a Goal event", async () => {
  let reads = 0
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  fixture((request) => request.kind === "desktop/capabilities" ? Promise.resolve({ "desktop-work-state": ["1"] })
    : request.kind === "desktop/session/work-state" ? ++reads === 1
      ? Promise.resolve({ todos: null, goal: { id: "g", revision: 1, objective: "Outdated goal", phase: "active" } })
      : Promise.reject(new Error("fresh goal unavailable")) : undefined,
  (listener) => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.capabilities["desktop-work-state"]).toEqual(["1"]))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props!.conversation?.workState?.goal?.objective).toBe("Outdated goal"))
  act(() => emit({ kind: "sdk/notification", workspaceId: "w1", method: "session/event", params: { sessionId: "a", event: { type: "goal/change", version: 1, operation: "edit" } } }))
  await waitFor(() => expect(captured.props!.conversation?.workStateError).toContain("fresh goal unavailable"))
  expect(captured.props!.conversation?.workState).toBeUndefined()
})
it("uses the model switch receipt after leaving and returning without a second read", async () => {
  const pending = defer()
  let modelId = "old"
  const request = fixture((request) => request.kind === "session/model/set" ? pending.promise : request.kind === "session/model/state" ? Promise.resolve({ status: "ready", providerId: "p", modelId, label: modelId }) : undefined)
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props!.conversation!.modelLabel).toBe("old"))
  let switchJob!: Promise<void>
  act(() => { switchJob = captured.props!.conversation!.onSetModel!({ provider: "p", model: "new" }) })
  act(() => captured.props!.onSelectSession("b"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props!.conversation!.modelLabel).toBe("old"))
  request.mockClear()
  modelId = "new"
  await act(async () => { pending.resolve({ status: "ready", providerId: "p", modelId, label: modelId }); await switchJob })
  await waitFor(() => expect(captured.props!.conversation!.modelLabel).toBe("new"))
  expect(request.mock.calls.some(([input]) => input.kind === "session/model/state")).toBe(false)
})

it("reconciles the persisted model when switching returns an error", async () => {
  let modelId = "old"
  const request = fixture(input => {
    if (input.kind === "session/model/set") {
      modelId = "persisted"
      return Promise.reject(new Error("Model reply was lost after saving"))
    }
    if (input.kind === "session/model/state") return Promise.resolve({ status: "ready", providerId: "p", modelId, label: modelId })
  })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props!.conversation!.modelLabel).toBe("old"))
  request.mockClear()
  await act(async () => {
    await expect(captured.props!.conversation!.onSetModel!({ provider: "p", model: "persisted" })).rejects.toThrow("Model reply was lost")
  })
  await waitFor(() => expect(captured.props!.conversation!.modelLabel).toBe("persisted"))
  expect(request.mock.calls.filter(([input]) => input.kind === "session/model/state")).toHaveLength(1)
})

function fixture(override: (request: DesktopRequest) => Promise<unknown> | undefined, onEvent: DesktopBridge["onEvent"] = () => () => {}, strict = false) {
  const request = vi.fn(async (request: DesktopRequest): Promise<unknown> => {
    const custom = override(request)
    if (custom) return custom
    switch (request.kind) {
      case "workspace/list": return [{ id: "w1", path: "D:/agent-complete/playground", label: "playground" }]
      case "session/dashboard": return { sessions: [] }
      case "desktop/capabilities": return {}
      case "workspace/sandbox/state": return { mode: "read-only", source: "settings", wired: true }
      case "session/history": return { events: [], nextSeq: 0 }
      case "session/model/state": return { status: "unconfigured", reason: "test" }
      case "desktop/review/changes": return { kind: "ok", files: [], truncated: false }
      default: return []
    }
  })
  const bridge: DesktopBridge = { request, onEvent }
  render(strict ? <StrictMode><App bridge={bridge} /></StrictMode> : <App bridge={bridge} />)
  return request
}

it("refreshes the settings catalogs without activating a workspace until the project is explicitly opened", async () => {
  let registered = false
  const folder = { id: "fresh", path: "D:/fresh", label: "Fresh" }
  const project = { id: "new-project", name: "Fresh project", workspaceIds: [folder.id], primaryWorkspaceId: folder.id }
  const request = fixture(input => {
    if (input.kind === "workspace/list") return Promise.resolve(registered ? [folder] : [])
    if (input.kind === "projects/list") return Promise.resolve(registered ? [project] : [])
  })
  await waitFor(() => expect(captured.props?.projects).toEqual([]))
  request.mockClear()
  registered = true
  await act(async () => { await captured.props!.onProjectsChanged!() })
  expect(captured.props?.workspaces).toEqual([folder])
  expect(captured.props?.projects).toEqual([project])
  expect(captured.props?.selectedWorkspaceId).toBeUndefined()
  expect(request.mock.calls.map(([input]) => input.kind).sort()).toEqual(["projects/list", "workspace/list"])
  act(() => captured.props!.onSelectProject!(project.id))
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe(folder.id))
  expect(captured.props?.selectedProjectId).toBe(project.id)
})

it("refreshes the selected queue and task list only from events that can change their rows", async () => {
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  const request = fixture(input => input.kind === "session/queue" || input.kind === "session/tasks" ? Promise.resolve([]) : undefined,
    listener => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props!.conversation?.tasks).toEqual([]))
  const records = (type: string) => emit({ kind: "sdk/notification", workspaceId: "w1", method: "session/event", params: {
    sessionId: "a", event: { type, inputId: "i", text: "hello" },
  } })
  const reads = () => request.mock.calls.map(([input]) => input.kind).filter(kind => kind === "session/tasks" || kind === "session/queue")
  request.mockClear()
  vi.useFakeTimers()
  try {
    act(() => { records("assistant/message"); records("context/budget"); records("step/start") })
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(reads()).toEqual([])
    act(() => records("agent/input/admitted"))
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(reads()).toEqual(["session/queue"])
    act(() => emit({ kind: "sdk/notification", workspaceId: "w1", method: "desktop/workflow/changed", params: { sessionId: "a" } }))
    await act(async () => { await vi.advanceTimersByTimeAsync(250) })
    expect(reads()).toEqual(["session/queue", "session/tasks"])
  } finally { vi.useRealTimers() }
})

it("refreshes a durable input on acknowledgement without polling while admission is pending", async () => {
  const admission = defer()
  const request = fixture(message => {
    if (message.kind === "desktop/capabilities") return Promise.resolve({ "desktop-input": ["1"] })
    if (message.kind === "desktop/session/input/state") return Promise.resolve({ items: [], resumable: false })
    if (message.kind === "desktop/session/input/submit") return admission.promise
    return undefined
  })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(request).toHaveBeenCalledWith({ kind: "desktop/session/input/state", workspaceId: "w1", sessionId: "a" }))
  await act(async () => {})
  request.mockClear()
  vi.useFakeTimers()
  let sending: Promise<void> | undefined
  try {
    act(() => { sending = captured.props!.conversation!.onPrompt("continue") })
    await act(async () => { await vi.advanceTimersByTimeAsync(700) })
    expect(request.mock.calls.some(([row]) => row.kind === "desktop/session/input/submit")).toBe(true)
    expect(request.mock.calls.some(([row]) => row.kind === "desktop/session/input/state")).toBe(false)
  } finally {
    await act(async () => { admission.resolve({ accepted: true, inputId: "admitted", delivery: "queue" }); await sending })
    vi.useRealTimers()
  }
  expect(request).toHaveBeenCalledWith({ kind: "desktop/session/input/state", workspaceId: "w1", sessionId: "a" })
})

it.each([
  { input: ["1"], submission: "desktop/session/input/submit" },
  { input: ["project-checked"], submission: "session/prompt" },
])("keeps the project preflight for a client using $submission without checked durable admission", async ({ input, submission }) => {
  const request = fixture(message => {
    if (message.kind === "desktop/capabilities")
      return Promise.resolve({ "desktop-project-scope": ["1"], "desktop-input": input })
    if (message.kind === "desktop/session/project/state") return Promise.resolve({ sessionId: message.sessionId })
    if (message.kind === submission) return Promise.resolve({ accepted: true, inputId: "fixture-input" })
  })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession(`preflight-${submission}`))
  await waitFor(() => expect(captured.props?.projectContext?.status).toBe("ready"))
  request.mockClear()
  await act(async () => { await captured.props!.conversation!.onPrompt("continue") })
  const operations = request.mock.calls.map(([message]) => message.kind)
  expect(operations.filter(kind => kind === "desktop/session/project/state" || kind === submission))
    .toEqual(["desktop/session/project/state", submission])
})

it("retries a checked Gateway admission with the same Composer draft, attachment and token", async () => {
  const workspaceId = "w1", sessionId = "checked-project", prompt = "keep this draft"
  const image = { id: 41, mediaType: "image/png" as const, dataBase64: "AQID", name: "draft.png" }
  const submissions: Extract<DesktopRequest, { kind: "desktop/session/input/submit" }>[] = []
  const request = fixture(message => {
    if (message.kind === "desktop/capabilities")
      return Promise.resolve({ "desktop-project-scope": ["1"], "desktop-input": ["1", "project-checked"] })
    if (message.kind === "desktop/session/project/state") return Promise.resolve({ sessionId: message.sessionId })
    if (message.kind === "desktop/session/input/submit") {
      submissions.push(message)
      if (submissions.length === 1) return Promise.reject(new Error("Session is unavailable"))
      return Promise.resolve({ accepted: true, inputId: "fixture-input" })
    }
  })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe(workspaceId))
  act(() => captured.props!.onSelectSession(sessionId))
  await waitFor(() => expect(captured.props?.projectContext?.status).toBe("ready"))
  expect(request.mock.calls.filter(([message]) => message.kind === "desktop/session/project/state")).toHaveLength(1)
  writeDraft(workspaceId, sessionId, prompt)
  writeImageDrafts(workspaceId, sessionId, [image])
  const onPrompt = captured.props!.conversation!.onPrompt
  render(<Composer workspaceId={workspaceId} sessionId={sessionId} canSend running={false} imageAttachmentsEnabled
    captureSubmission={(text, _images, delivery) => captureSessionSubmission(workspaceId, sessionId, text, delivery)}
    onPrompt={onPrompt} onCancel={() => {}} />)
  fireEvent.click(screen.getByRole("button", { name: "送出" }))
  await waitFor(() => {
    expect(submissions).toHaveLength(1)
    expect((screen.getByRole("textbox", { name: "提示" }) as HTMLTextAreaElement).value).toBe(prompt)
  })
  expect(readDraft(workspaceId, sessionId)).toBe(prompt)
  expect(readImageDrafts(workspaceId, sessionId)).toEqual([image])

  fireEvent.click(screen.getByRole("button", { name: "送出" }))
  await waitFor(() => {
    expect(submissions).toHaveLength(2)
    expect(readDraft(workspaceId, sessionId)).toBe("")
    expect(readImageDrafts(workspaceId, sessionId)).toEqual([])
  })
  expect(submissions[0]).toMatchObject({ text: prompt, images: [{ mediaType: image.mediaType, dataBase64: image.dataBase64 }] })
  expect(submissions[0]?.clientToken).toBeTruthy()
  expect(submissions[1]).toEqual(submissions[0])
  expect(request.mock.calls.filter(([message]) => message.kind === "desktop/session/project/state")).toHaveLength(1)
})

it("retries an unacknowledged input with its original token and rotates it after acceptance", async () => {
  const accepted = new Set<string>(), attempts: string[] = []
  fixture(r => {
    if (r.kind === "desktop/capabilities") return Promise.resolve({ "desktop-input": ["1"] })
    if (r.kind === "desktop/session/input/submit") {
      accepted.add(r.clientToken!)
      attempts.push(r.clientToken!)
      if (attempts.length === 1) return Promise.reject(Error("reply lost after admission"))
      return Promise.resolve({ accepted: true, inputId: r.clientToken })
    }
    return undefined
  })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("retry-input"))
  await waitFor(() => expect(captured.props!.conversation).toBeDefined())
  await act(async () => { await expect(captured.props!.conversation!.onPrompt("continue")).rejects.toThrow("reply lost") })
  act(() => captured.props!.onSelectSession("other"))
  act(() => captured.props!.onSelectSession("retry-input"))
  await act(async () => { await captured.props!.conversation!.onPrompt("continue") })
  expect(accepted.size).toBe(1)
  await act(async () => { await captured.props!.conversation!.onPrompt("continue") })
  expect(accepted.size).toBe(2)
  expect(attempts[0]).toBe(attempts[1])
  expect(attempts[2]).not.toBe(attempts[0])
})

it.each(["message", "cancellation"])("keeps repeated-text echoes until their own %s", async outcome => {
  const admission = defer()
  let token: string | undefined
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  fixture(r => {
    if (r.kind === "desktop/capabilities") return Promise.resolve({ "desktop-input": ["1"] })
    if (r.kind === "desktop/session/open") return Promise.resolve({ history: { events: [{ type: "user/message", seq: 0, text: "again" }], nextSeq: 1 } })
    if (r.kind === "desktop/session/input/state") return Promise.resolve({ items: [{ id: "someone-else", text: "again", state: "queued", delivery: "queue", intent: "user", order: 1 }] })
    if (r.kind === "desktop/session/input/submit") { token = r.clientToken; return admission.promise }
    return undefined
  }, listener => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("echo"))
  await waitFor(() => expect(captured.props!.conversation!.rows.at(0)).toMatchObject({ text: "again" }))
  let sending!: Promise<void>
  act(() => { sending = captured.props!.conversation!.onPrompt("again") })
  const echo = () => captured.props!.conversation!.rows.filter(row => row.id === `optimistic:${token}`)
  await waitFor(() => expect(echo()).toHaveLength(1))
  await act(async () => { admission.resolve({ accepted: true, inputId: "mine" }); await sending })
  await act(async () => { captured.props!.conversation!.onCancelQueue("someone-else") })
  expect(echo()).toHaveLength(1)
  const notify = (event: WireEvent) => emit({ kind: "sdk/notification", workspaceId: "w1", method: "session/event", params: { sessionId: "echo", event } })
  act(() => notify({ type: "user/message", seq: 1, text: "again", input: { inputId: "other", intent: "user" } }))
  expect(echo()).toHaveLength(1)
  if (outcome === "message") act(() => notify({ type: "user/message", seq: 2, text: "expanded prompt", input: { inputId: "mine", intent: "user" } }))
  else await act(async () => { captured.props!.conversation!.onCancelQueue("mine") })
  await waitFor(() => expect(echo()).toHaveLength(0))
})

it("starts in the remembered project without opening the first folder's runtime", async () => {
  localStorage.setItem("ih:last-workspace", JSON.stringify({ workspaceId: "w2", projectId: "p2" }))
  const request = fixture(input => {
    if (input.kind === "workspace/list") return Promise.resolve([{ id: "w1", path: "D:/a", label: "A" }, { id: "w2", path: "D:/b", label: "B" }])
    if (input.kind === "projects/list") return Promise.resolve([{ id: "p1", name: "First", workspaceIds: ["w1"] }, { id: "p2", name: "Last used", workspaceIds: ["w2"] }])
    return undefined
  })
  await waitFor(() => expect(captured.props).toMatchObject({ selectedWorkspaceId: "w2", selectedProjectId: "p2", connection: "online" }))
  expect(request.mock.calls.map(([input]) => input).filter(input => input.kind === "desktop/capabilities")).toEqual([{ kind: "desktop/capabilities", workspaceId: "w2" }])
})

const sharedStartupProjects = [
  { id: "A", name: "Project A", workspaceIds: ["w1"] },
  { id: "B", name: "Project B", workspaceIds: ["w1"] },
]

it("restores the explicit project on retry after an unavailable projects catalog", async () => {
  const saved = { workspaceId: "w1", projectId: "B" }
  localStorage.setItem("ih:last-workspace", JSON.stringify(saved))
  let attempts = 0
  fixture(input => {
    if (input.kind !== "projects/list") return
    return ++attempts === 1 ? Promise.reject(new Error("Projects temporarily unavailable")) : Promise.resolve(sharedStartupProjects)
  })
  await waitFor(() => expect(captured.props?.error).toContain("Projects temporarily unavailable"))
  act(() => captured.props!.onRetry!())
  await waitFor(() => expect(captured.props).toMatchObject({ selectedWorkspaceId: "w1", selectedProjectId: "B" }))
  expect(JSON.parse(localStorage.getItem("ih:last-workspace")!)).toEqual(saved)
})

it.each([false, true])("a newer catalog read can finish startup while the initial read is pending (manual selection=%s)", async manual => {
  const initial = defer()
  localStorage.setItem("ih:last-workspace", JSON.stringify({ workspaceId: "w1", projectId: "B" }))
  let attempts = 0
  const request = fixture(input => {
    if (input.kind === "projects/list") return ++attempts === 1 ? initial.promise : Promise.resolve(sharedStartupProjects)
  })
  await waitFor(() => expect(captured.props?.workspaces).toMatchObject([{ id: "w1" }]))
  if (manual) act(() => captured.props!.onSelectWorkspace("w1", "A"))
  else expect(request).not.toHaveBeenCalledWith({ kind: "desktop/capabilities", workspaceId: "w1" })
  await act(() => captured.props!.onProjectsChanged!())
  const selectedProjectId = manual ? "A" : "B"
  expect(captured.props).toMatchObject({ selectedWorkspaceId: "w1", selectedProjectId })
  await act(async () => initial.resolve([]))
  expect(captured.props).toMatchObject({ selectedWorkspaceId: "w1", selectedProjectId, projects: sharedStartupProjects })
  expect(JSON.parse(localStorage.getItem("ih:last-workspace")!)).toEqual({ workspaceId: "w1", projectId: selectedProjectId })
})

it("keeps the first ready event in the original bootstrap and refreshes after a real disconnect", async () => {
  const waiting = defer()
  const listeners = new Set<Parameters<DesktopBridge["onEvent"]>[0]>()
  const emit = (event: Parameters<Parameters<DesktopBridge["onEvent"]>[0]>[0]) => { for (const listener of [...listeners]) listener(event) }
  let capabilitiesReads = 0
  fixture(input => input.kind === "desktop/capabilities" && ++capabilitiesReads === 1 ? waiting.promise : undefined,
    listener => { listeners.add(listener); return () => { listeners.delete(listener) } })
  await waitFor(() => expect(capabilitiesReads).toBe(1))
  act(() => emit({ kind: "sdk/ready", method: "sdk/ready", workspaceId: "w1", runtimeGeneration: 0 }))
  expect(captured.props?.connection).toBe("online")
  expect(capabilitiesReads).toBe(1)
  await act(async () => waiting.resolve({}))
  act(() => emit({ kind: "sdk/disconnected", workspaceId: "w1", message: "Backend exited" }))
  expect(captured.props?.connection).toBe("offline")
  act(() => emit({ kind: "sdk/ready", method: "sdk/ready", workspaceId: "w1", runtimeGeneration: 1 }))
  await waitFor(() => expect(capabilitiesReads).toBe(2))
  await waitFor(() => expect(captured.props?.connection).toBe("online"))
})

it("recognizes a warm workspace while refreshing its project data", async () => {
  const delayedCapabilities = defer()
  const request = fixture(input => {
    if (input.kind === "workspace/list") return Promise.resolve([{ id: "w1", path: "D:/a", label: "A" }, { id: "w2", path: "D:/b", label: "B" }])
    if (input.kind === "projects/list") return Promise.resolve([{ id: "p1", name: "First", workspaceIds: ["w1"] }, { id: "p2", name: "Other", workspaceIds: ["w2"] }])
    if (input.kind === "desktop/runtime/status" && input.workspaceId === "w2") return Promise.resolve({ ready: true })
    if (input.kind === "desktop/capabilities" && input.workspaceId === "w2") return delayedCapabilities.promise
    return undefined
  })
  await waitFor(() => expect(captured.props).toMatchObject({ selectedWorkspaceId: "w1", connection: "online" }))
  act(() => captured.props!.onSelectProject!("p2"))
  await waitFor(() => expect(captured.props).toMatchObject({ selectedWorkspaceId: "w2", selectedProjectId: "p2", connection: "online", capabilitiesReady: false }))
  expect(request).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "desktop/runtime/recover" }))
  await act(async () => delayedCapabilities.resolve({}))
  expect(captured.props?.capabilitiesReady).toBe(true)
})

it("keeps a warm workspace online during navigation and observes a background idle retirement", async () => {
  const aCapabilities = defer(), bCapabilities = defer()
  let aReads = 0
  const listeners = new Set<Parameters<DesktopBridge["onEvent"]>[0]>()
  const emit = (event: Parameters<Parameters<DesktopBridge["onEvent"]>[0]>[0]) =>
    act(() => { for (const listener of listeners) listener(event) })
  fixture(input => {
    if (input.kind === "workspace/list") return Promise.resolve([{ id: "w1", path: "D:/a", label: "A" }, { id: "w2", path: "D:/b", label: "B" }])
    if (input.kind === "projects/list") return Promise.resolve([{ id: "p1", name: "First", workspaceIds: ["w1"] }, { id: "p2", name: "Other", workspaceIds: ["w2"] }])
    if (input.kind === "desktop/capabilities" && input.workspaceId === "w2") return bCapabilities.promise
    if (input.kind === "desktop/capabilities" && ++aReads > 1) return aCapabilities.promise
    return undefined
  }, listener => { listeners.add(listener); return () => { listeners.delete(listener) } })
  await waitFor(() => expect(captured.props).toMatchObject({ selectedWorkspaceId: "w1", connection: "online" }))
  emit({ kind: "sdk/ready", method: "sdk/ready", workspaceId: "w1", runtimeGeneration: 0 })
  emit({ kind: "sdk/ready", method: "sdk/ready", workspaceId: "w2", runtimeGeneration: 0 })
  act(() => captured.props!.onSelectProject!("p2"))
  expect(captured.props).toMatchObject({ selectedWorkspaceId: "w2", connection: "online", capabilitiesReady: false })
  await act(async () => bCapabilities.resolve({}))

  emit({ kind: "sdk/idle", method: "sdk/idle", workspaceId: "w1", runtimeGeneration: 0 })
  expect(captured.props?.connection).toBe("online")
  act(() => captured.props!.onSelectProject!("p1"))
  expect(captured.props).toMatchObject({ selectedWorkspaceId: "w1", connection: "idle" })
  emit({ kind: "sdk/ready", method: "sdk/ready", workspaceId: "w1", runtimeGeneration: 0 })
  expect(captured.props?.connection).toBe("idle")
  emit({ kind: "sdk/ready", method: "sdk/ready", workspaceId: "w1", runtimeGeneration: 1 })
  emit({ kind: "sdk/disconnected", workspaceId: "w1", message: "Old route exited", close: { generation: 0, reason: "subprocess-exited" } })
  expect(captured.props?.connection).toBe("online")
  await act(async () => aCapabilities.resolve({}))
})

it("switches between projects without scanning Git before a review is requested", async () => {
  const request = fixture(input => {
    if (input.kind === "workspace/list") return Promise.resolve([{ id: "w1", path: "D:/a", label: "A" }, { id: "w2", path: "D:/b", label: "B" }])
    if (input.kind === "projects/list") return Promise.resolve([{ id: "p1", name: "First", workspaceIds: ["w1"] }, { id: "p2", name: "Other", workspaceIds: ["w2"] }])
    return undefined
  })
  await waitFor(() => expect(captured.props).toMatchObject({ selectedWorkspaceId: "w1", connection: "online" }))
  act(() => captured.props!.onSelectProject!("p2"))
  await waitFor(() => expect(captured.props).toMatchObject({ selectedWorkspaceId: "w2", connection: "online" }))
  act(() => captured.props!.onSelectProject!("p1"))
  await waitFor(() => expect(captured.props).toMatchObject({ selectedWorkspaceId: "w1", connection: "online" }))
  expect(request.mock.calls.flatMap(([input]) => input.kind === "desktop/review/changes" ? [input.workspaceId] : [])).toEqual([])
})

it("pages back through the whole log with a bounded reading window and leaves live replay at the tail", async () => {
  const head = 2600
  const events = (from: number, to: number): WireEvent[] => Array.from({ length: to - from }, (_, offset) => ({ type: "user/message", seq: from + offset, text: `Message ${from + offset}` }))
  const request = fixture(input => {
    if (input.kind === "desktop/session/open") return Promise.resolve({ history: { events: events(2500, head), startSeq: 2500, nextSeq: head, headSeq: head } })
    if (input.kind === "session/history") {
      const before = input.beforeSeq
      if (before !== undefined) {
        const startSeq = Math.max(0, before - input.limit)
        return Promise.resolve({ events: events(startSeq, before), startSeq, nextSeq: before, headSeq: head })
      }
      const end = Math.min(head, input.afterSeq + input.limit)
      return Promise.resolve({ events: events(input.afterSeq, end), nextSeq: end, headSeq: head })
    }
    return undefined
  })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props?.conversation?.history?.earlier).toBeTypeOf("function"))
  expect(request.mock.calls.some(([input]) => input.kind === "session/history")).toBe(false)
  for (let start = 2500; start > 0; start = Math.max(0, start - 200)) {
    await act(async () => captured.props!.conversation!.history!.earlier!())
    await waitFor(() => expect(captured.props?.conversation?.history?.viewport?.startSeq).toBe(Math.max(0, start - 200)))
    expect(captured.props!.conversation!.history!.viewport!.events.length).toBeLessThanOrEqual(2000)
  }
  expect(request).toHaveBeenCalledWith({ kind: "session/history", workspaceId: "w1", sessionId: "a", afterSeq: 0, beforeSeq: 2500, limit: 200 })
  expect(captured.props!.conversation!.history!.earlier).toBeUndefined()
  expect(captured.props!.conversation!.history!.viewport!.events[0]).toMatchObject({ seq: 0 })
  await act(async () => captured.props!.conversation!.history!.later!())
  expect(captured.props!.conversation!.history!.viewport!.endSeq).toBe(2200)
  expect(captured.props!.conversation!.rows.at(-1)).toMatchObject({ text: "Message 2599" })
  act(() => captured.props!.conversation!.history!.latest!())
  expect(captured.props!.conversation!.history!.viewport).toBeUndefined()
})

it("opens the latest tail when an older gateway returns a full first page without backward metadata", async () => {
  const head = 1600
  const legacyPage = (afterSeq: number, limit: number) => {
    const start = Math.min(head, afterSeq), end = Math.min(head, start + limit)
    const events: WireEvent[] = Array.from({ length: end - start }, (_, i) => ({ type: "user/message", seq: start + i, text: `Message ${start + i}` }))
    return { events, nextSeq: end }
  }
  const request = fixture(input => {
    if (input.kind === "desktop/session/open") return Promise.resolve({ history: legacyPage(0, 500), assistantPreview: {
      type: "assistant/chunk", stepStartSeq: head + 1, offset: 0, text: "Reply in progress",
    } })
    if (input.kind === "session/history") return Promise.resolve(legacyPage(input.afterSeq, input.limit))
    return undefined
  })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props?.conversation?.rows.at(-1)).toMatchObject({ text: "Message 1599" }))
  expect(captured.props!.conversation!.rows[0]).toMatchObject({ text: "Message 1100" })
  expect(captured.props!.conversation!.assistantPreview?.text).toBe("Reply in progress")
  expect(request.mock.calls.map(([input]) => input).filter(input => input.kind === "session/history")).toEqual([
    { kind: "session/history", workspaceId: "w1", sessionId: "a", afterSeq: Number.MAX_SAFE_INTEGER, limit: 1 },
    { kind: "session/history", workspaceId: "w1", sessionId: "a", afterSeq: 1100, limit: 500 },
  ])
  await act(async () => captured.props!.conversation!.history!.earlier!())
  expect(captured.props!.conversation!.history!.viewport?.startSeq).toBe(900)
})

it.each(["switching conversations", "returning to latest", "disconnecting", "entering standby"])("cancels the legacy earlier fallback after %s", async action => {
  const backward = defer()
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  const request = fixture(input => {
    if (input.kind === "desktop/session/open" && input.sessionId === "a") return Promise.resolve({ history: {
      events: [{ type: "user/message", seq: 1000, text: "Latest A" }], startSeq: 1000, nextSeq: 1001, headSeq: 1001,
    } })
    if (input.kind === "session/history" && input.sessionId === "a" && input.beforeSeq === 1000) return backward.promise
    return undefined
  }, listener => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props?.conversation?.history?.earlier).toBeTypeOf("function"))
  act(() => captured.props!.conversation!.history!.earlier!())
  expect(request).toHaveBeenCalledWith({ kind: "session/history", workspaceId: "w1", sessionId: "a", afterSeq: 0, beforeSeq: 1000, limit: 200 })
  act(() => {
    if (action === "switching conversations") captured.props!.onSelectSession("b")
    else if (action === "returning to latest") captured.props!.conversation!.history!.latest!()
    else if (action === "disconnecting") emit({ kind: "sdk/disconnected", workspaceId: "w1", message: "Retired fixture runtime" })
    else emit({ kind: "sdk/idle", workspaceId: "w1", method: "sdk/idle", runtimeGeneration: 1 })
  })
  await act(async () => { backward.resolve({ events: [{ type: "user/message", seq: 0, text: "Legacy prefix" }], nextSeq: 1 }); await backward.promise })
  expect(request).not.toHaveBeenCalledWith({ kind: "session/history", workspaceId: "w1", sessionId: "a", afterSeq: 800, limit: 200 })
  expect(captured.props!.conversation!.history?.viewport).toBeUndefined()
  expect(captured.props!.conversation!.history?.error).toBeUndefined()
  expect(captured.props!.conversation!.history?.loading).not.toBe(true)
})

it("keeps the settled reading window while rejecting the page from a retired transport", async () => {
  const pending = defer()
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  let attempts = 0
  const page = (startSeq: number, nextSeq: number, text: string) => ({
    startSeq, nextSeq, headSeq: 1001, events: [{ type: "user/message", seq: startSeq, text }],
  })
  fixture(input => {
    if (input.kind === "desktop/session/open" && input.sessionId === "a") return Promise.resolve({ history: page(1000, 1001, "Latest A") })
    if (input.kind === "session/history" && input.beforeSeq === 1000) return Promise.resolve(page(800, 1000, "Settled page"))
    if (input.kind === "session/history" && input.beforeSeq === 800) return ++attempts === 1 ? pending.promise : Promise.resolve(page(600, 800, "Fresh page"))
    return undefined
  }, listener => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props?.conversation?.history?.earlier).toBeTypeOf("function"))
  const history = () => captured.props!.conversation!.history!
  await act(async () => history().earlier!())
  const settled = history().viewport
  expect(settled?.startSeq).toBe(800)
  act(() => history().earlier!())
  expect(history().loading).toBe(true)

  act(() => emit({ kind: "sdk/idle", workspaceId: "w1", method: "sdk/idle", runtimeGeneration: 1 }))
  await act(async () => { pending.resolve(page(600, 800, "Retired page")); await pending.promise })
  expect(history().viewport).toBe(settled)
  expect(history().loading).toBe(false)

  act(() => emit({ kind: "sdk/ready", workspaceId: "w1", method: "sdk/ready", runtimeGeneration: 2 }))
  await act(async () => history().earlier!())
  expect(history().viewport?.events[0]).toMatchObject({ seq: 600, text: "Fresh page" })
})

it.each(["reopen", "reconnect"])("pages into missing history after %s when the native tail outgrows the cache", async mode => {
  let startSeq = 0
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  const request = fixture(input => {
    if (input.kind === "desktop/session/open" && input.sessionId === "a") {
      const events = Array.from({ length: 500 }, (_, i) => ({ type: "user/message", seq: startSeq + i, text: String(startSeq + i) }))
      return Promise.resolve({ history: { startSeq, nextSeq: startSeq + events.length, events } })
    }
    if (input.kind === "session/history" && input.beforeSeq === 1000) {
      return Promise.resolve({ startSeq: 800, nextSeq: 1000, events: [{ type: "user/message", seq: 999, text: "999" }] })
    }
    return undefined
  }, listener => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props!.conversation!.rows.at(-1)).toMatchObject({ text: "499" }))
  startSeq = 1000
  if (mode === "reconnect") {
    act(() => emit({ kind: "sdk/disconnected", workspaceId: "w1", message: "fixture" }))
    act(() => emit({ kind: "sdk/ready", method: "sdk/ready", workspaceId: "w1", runtimeGeneration: 1 }))
  } else {
    act(() => captured.props!.onSelectSession("b"))
    await waitFor(() => expect(captured.props!.selectedSessionId).toBe("b"))
    act(() => captured.props!.onSelectSession("a"))
  }
  await waitFor(() => expect(captured.props!.conversation!.rows.at(-1)).toMatchObject({ text: "1499" }))
  expect(captured.props!.conversation!.rows[0]).toMatchObject({ text: "1000" })
  await act(async () => captured.props!.conversation!.history!.earlier!())
  expect(request).toHaveBeenCalledWith({ kind: "session/history", workspaceId: "w1", sessionId: "a", afterSeq: 0, beforeSeq: 1000, limit: 200 })
  expect(captured.props!.conversation!.history!.viewport!.events[0]).toMatchObject({ seq: 999 })
  expect(request.mock.calls.some(([input]) => input.kind === "session/history" && input.sessionId === "a" && input.afterSeq === 500)).toBe(false)
})

it("retains a successful initial dashboard when a newer background read fails", async () => {
  const initial = defer()
  let reads = 0
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  fixture((request) => request.kind === "session/dashboard"
    ? ++reads === 1 ? initial.promise : Promise.reject(new Error("temporary failure"))
    : undefined, (listener) => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => emit({ kind: "sdk/notification", workspaceId: "w1", method: "session/status", params: { sessionId: "a", status: "idle" } }))
  await waitFor(() => expect(reads).toBe(2))
  await act(async () => { initial.resolve({ sessions: [], marker: "initial" }); await initial.promise })
  expect(captured.props!.dashboard).toMatchObject({ marker: "initial" })
})

it.each(["standby", "reconnect"] as const)("does not replace the sidebar dashboard with a background response retired by %s", async lifecycle => {
  const retired = defer()
  const next = defer()
  const confirmed = { sessions: [{ id: "a", title: "Latest confirmed title", live: true, running: false }] }
  let reads = 0
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  fixture(input => input.kind === "session/dashboard"
    ? ++reads === 1 ? Promise.resolve(confirmed) : reads === 2 ? retired.promise : next.promise
    : undefined, listener => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.dashboard).toEqual(confirmed))
  act(() => {
    emit({ kind: "sdk/ready", method: "sdk/ready", workspaceId: "w1", runtimeGeneration: 1 })
    emit({ kind: "sdk/notification", workspaceId: "w1", method: "session/status", params: { sessionId: "a", status: "idle" } })
  })
  await waitFor(() => expect(reads).toBe(2))

  if (lifecycle === "standby") {
    act(() => emit({ kind: "sdk/idle", method: "sdk/idle", workspaceId: "w1", runtimeGeneration: 1 }))
    expect(captured.props?.connection).toBe("idle")
  } else {
    act(() => emit({ kind: "sdk/disconnected", workspaceId: "w1", close: { generation: 1, reason: "subprocess-exited" }, message: "Old host exited" }))
    act(() => emit({ kind: "sdk/ready", method: "sdk/ready", workspaceId: "w1", runtimeGeneration: 2 }))
    await waitFor(() => expect(reads).toBeGreaterThan(2))
    expect(captured.props?.connection).toBe("online")
  }
  await act(async () => { retired.resolve({ sessions: [{ id: "a", title: "Old running title", live: true, running: true }] }); await retired.promise })

  expect(captured.props?.dashboard).toEqual(confirmed)
  if (lifecycle === "standby") expect(reads).toBe(2)
  else {
    const fresh = { sessions: [{ id: "a", title: "Recognized replacement title", live: true, running: false }] }
    await act(async () => { next.resolve(fresh); await next.promise })
    expect(captured.props?.dashboard).toEqual(fresh)
  }
})

it("ignores history from a session left while loading", async () => {
  const old = defer()
  fixture((request) => request.kind === "session/history" && request.sessionId === "a" ? old.promise : undefined)
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  act(() => captured.props!.onSelectSession("b"))
  await act(async () => { old.resolve({ events: [{ type: "user/message", seq: 0, text: "old session content" }], nextSeq: 1 }); await old.promise })
  expect(captured.props!.selectedSessionId).toBe("b")
  expect(captured.props!.conversation!.rows).toEqual([])
})

it.each([false, true])("releases the displayed window on entering a draft and restores the preview only when cacheable (images=%s)", async images => {
  const reopened = defer()
  let opens = 0
  const request = fixture(input => {
    if (input.kind === "projects/list") return Promise.resolve([{ id: "p", name: "Project", workspaceIds: ["w1"], primaryWorkspaceId: "w1" }])
    if (input.kind === "desktop/notifications/target") return Promise.resolve({ workspaceId: "w1", sessionId: "a", projectId: "p" })
    if (input.kind !== "desktop/session/open") return undefined
    if (++opens !== 1) return reopened.promise
    return Promise.resolve({ history: { events: [{ type: "user/message", text: "confirmed history", seq: 0,
      ...(images ? { images: [{ mediaType: "image/png", dataBase64: "aGVsbG8=" }] } : {}) }], startSeq: 0, nextSeq: 1, headSeq: 1 } })
  })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSessionInWorkspace!("w1", "a", "p"))
  await waitFor(() => expect(captured.props?.conversation?.rows).toHaveLength(1))
  act(() => captured.props!.onSelectHistory!({ workspaceId: "w1", sessionId: "a", seq: 0 }))
  await waitFor(() => expect(captured.props?.historicalView?.selection.sessionId).toBe("a"))

  const emptied = vi.spyOn(eventWindow, "emptyEventWindow")
  try {
    request.mockClear()
    act(() => captured.props!.onSelectProject!("p"))
    expect(emptied).toHaveBeenCalled()
    expect(captured.props?.selectedSessionId).toBeUndefined()
    expect(captured.props?.conversation).toBeUndefined()
    expect(captured.props?.historicalView).toBeUndefined()
    expect(request).not.toHaveBeenCalled()

    act(() => captured.props!.onSelectSessionInWorkspace!("w1", "a", "p"))
    await waitFor(() => expect(opens).toBe(2))
    if (images) expect(captured.props?.conversation?.rows).toEqual([])
    else expect(captured.props?.conversation?.rows).toMatchObject([{ text: "confirmed history" }])
    expect(captured.props?.historicalView).toBeUndefined()
    await act(async () => {
      reopened.resolve({ history: { events: [{ type: "user/message", seq: 0, text: "freshly opened history" }], startSeq: 0, nextSeq: 1, headSeq: 1 } })
      await reopened.promise
    })
    expect(captured.props?.conversation?.rows).toMatchObject([{ text: "freshly opened history" }])
  } finally { emptied.mockRestore() }
})

it("keeps a discarded open request from replacing the same session after returning from a draft", async () => {
  const retired = defer()
  let opens = 0
  const request = fixture(input => {
    if (input.kind === "projects/list") return Promise.resolve([{ id: "p", name: "Project", workspaceIds: ["w1"], primaryWorkspaceId: "w1" }])
    if (input.kind !== "desktop/session/open") return undefined
    if (++opens === 1) return retired.promise
    return Promise.resolve({ history: { events: [{ type: "user/message", text: "current open", seq: 0 }], startSeq: 0, nextSeq: 1, headSeq: 1 } })
  })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSessionInWorkspace!("w1", "a", "p"))
  await waitFor(() => expect(opens).toBe(1))
  request.mockClear()
  act(() => captured.props!.onSelectProject!("p"))
  expect(captured.props?.conversation).toBeUndefined()
  expect(request).not.toHaveBeenCalled()

  act(() => captured.props!.onSelectSessionInWorkspace!("w1", "a", "p"))
  await waitFor(() => expect(captured.props?.conversation?.rows).toMatchObject([{ text: "current open" }]))
  await act(async () => {
    retired.resolve({ history: { events: [{ type: "user/message", seq: 23, text: "retired open" }], startSeq: 23, nextSeq: 24, headSeq: 24 } })
    await retired.promise
  })
  expect(captured.props?.conversation?.rows).toMatchObject([{ text: "current open" }])
  expect(request.mock.calls.filter(([input]) => input.kind === "desktop/session/warm")).toHaveLength(1)
  expect(request.mock.calls.filter(([input]) => input.kind === "session/history")).toHaveLength(0)
})

it("keeps a newer execution notification and queue when the opening history settles late", async () => {
  const history = defer()
  let running = false
  let notify!: Parameters<DesktopBridge["onEvent"]>[0]
  fixture(input => {
    if (input.kind === "desktop/session/open") return history.promise
    if (input.kind === "session/queue") return Promise.resolve(running ? [{ id: "active", state: "running" }] : [])
    return undefined
  }, listener => { notify = listener; return () => {} })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props?.conversation?.queue).toEqual([]))
  running = true
  act(() => notify({ kind: "sdk/notification", workspaceId: "w1", method: "session/execution-state",
    params: { sessionId: "a", running: true, queued: 0, revision: 5 } }))
  await waitFor(() => expect(captured.props!.conversation?.queue).toEqual([{ id: "active", state: "running" }]))
  await act(async () => history.resolve({ history: { events: [], nextSeq: 0 }, queue: [], running: false }))
  expect(captured.props?.conversation).toMatchObject({ running: true, queue: [{ id: "active", state: "running" }] })
})

it("receives every prefix while the visible workspace changes, even for matching session ids", async () => {
  let notify!: Parameters<DesktopBridge["onEvent"]>[0]
  fixture(input => {
    if (input.kind === "workspace/list") return Promise.resolve(["w1", "w2"].map(id => ({ id, path: "D:/" + id, label: id })))
    if (input.kind === "session/dashboard") return Promise.resolve({ sessions: [{ id: "same", live: true }] })
    return undefined
  }, listener => { notify = listener; return () => {} })
  const chunk = (workspaceId: string, offset: number, text: string) => act(() => notify({
    kind: "sdk/notification", workspaceId, method: "session/event",
    params: { sessionId: "same", event: { type: "assistant/chunk", stepStartSeq: 5, offset, text } },
  }))
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("same"))
  chunk("w1", 0, "first ")
  act(() => captured.props!.onSelectWorkspace("w2"))
  act(() => captured.props!.onSelectSession("same"))
  chunk("w2", 0, "another workspace")
  chunk("w1", 6, "middle ")
  expect(captured.props!.conversation!.assistantPreview?.text).toBe("another workspace")
  act(() => captured.props!.onSelectWorkspace("w1"))
  act(() => captured.props!.onSelectSession("same"))
  chunk("w1", 13, "tail")
  expect(captured.props!.conversation!.assistantPreview?.text).toBe("first middle tail")
})

it("joins a live suffix to its native opening snapshot on a newly attached renderer", async () => {
  const opening = defer()
  let notify!: Parameters<DesktopBridge["onEvent"]>[0]
  fixture(input => input.kind === "desktop/session/open" ? opening.promise : undefined,
    listener => { notify = listener; return () => {} })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  act(() => notify({ kind: "sdk/notification", workspaceId: "w1", method: "session/event",
    params: { sessionId: "a", event: { type: "assistant/chunk", stepStartSeq: 1, offset: 6, text: "suffix" } } }))
  expect(captured.props!.conversation!.assistantPreview).toBeUndefined()
  await act(async () => opening.resolve({ history: { events: [], nextSeq: 0 }, assistantPreview: {
    type: "assistant/chunk", stepStartSeq: 1, offset: 0, text: "first ",
  } }))
  expect(captured.props!.conversation!.assistantPreview?.text).toBe("first suffix")
})

it("streams two active sessions independently and preserves the preview on selection changes", async () => {
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  fixture(() => undefined, listener => { emit = listener; return () => {} })
  const notify = (sessionId: string, event: WireEvent) =>
    act(() => emit({ kind: "sdk/notification", workspaceId: "w1", method: "session/event", params: { sessionId, event } }))
  const chunk = (sessionId: string, offset: number, text: string) =>
    notify(sessionId, { type: "assistant/chunk", stepStartSeq: 5, offset, text })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props!.conversation?.loading).toBe(false))
  const rows = captured.props!.conversation!.rows
  chunk("a", 0, "A starts")
  chunk("b", 0, "B starts")
  expect(captured.props!.conversation!.assistantPreview?.text).toBe("A starts")
  expect(captured.props!.conversation!.rows).toBe(rows)
  act(() => captured.props!.onSelectSession("b"))
  expect(captured.props!.conversation!.assistantPreview?.text).toBe("B starts")
  chunk("a", 8, " slowly")
  chunk("b", 8, " here")
  expect(captured.props!.conversation!.assistantPreview?.text).toBe("B starts here")
  notify("b", { type: "assistant/message", text: "B starts here", seq: 6 })
  expect(captured.props!.conversation!.assistantPreview).toBeUndefined()
  expect(captured.props!.conversation!.rows).toEqual([expect.objectContaining({ text: "B starts here" })])
  act(() => captured.props!.onSelectSession("a"))
  expect(captured.props!.conversation!.assistantPreview?.text).toBe("A starts slowly")
  act(() => emit({ kind: "sdk/disconnected", workspaceId: "w1", message: "test disconnect" }))
  expect(captured.props!.conversation!.assistantPreview).toBeUndefined()
})

it("retires the selected settled reasoning packets while preserving another stream through visibility changes", async () => {
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  const request = fixture(input => input.kind === "desktop/session/open"
    ? Promise.resolve({ history: { events: [], startSeq: 0, nextSeq: 0, headSeq: 0 } }) : undefined,
  listener => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props?.conversation?.loading).toBe(false))
  const notify = (event: WireEvent, workspaceId = "w1", sessionId = "a") =>
    emit({ kind: "sdk/notification", method: "session/event", workspaceId, params: { sessionId, event } })
  vi.useFakeTimers()
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
  const scheduleFrame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1)
  const cancelFrame = vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {})
  const apply = vi.spyOn(eventWindow, "applyNotification")
  try {
    request.mockClear()
    act(() => notify({ type: "reasoning/chunk", streamId: "settled", text: "before hide", offset: 0, atSeq: 1 }))
    expect(scheduleFrame).toHaveBeenCalledTimes(1)
    visibility.mockReturnValue("hidden")
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
      notify({ type: "reasoning/chunk", streamId: "open", text: "visible", offset: 5, atSeq: 2 })
      notify({ type: "reasoning/chunk", streamId: "open", text: "keep ", offset: 0, atSeq: 2 })
      notify({ type: "reasoning", streamId: "open", text: "other workspace", seq: 3 }, "w2")
      notify({ type: "reasoning", streamId: "open", text: "other session", seq: 3 }, "w1", "b")
      notify({ type: "reasoning", streamId: "settled", text: "durable text", seq: 3 })
    })
    expect(captured.props?.conversation?.rows).toMatchObject([{ id: "reasoning:settled", detail: "durable text" }])
    expect(scheduleFrame).toHaveBeenCalledTimes(1)
    visibility.mockReturnValue("visible")
    act(() => document.dispatchEvent(new Event("visibilitychange")))

    expect(captured.props?.conversation?.rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "reasoning:open", detail: "keep visible", transient: true }),
      expect.objectContaining({ id: "reasoning:settled", detail: "durable text" }),
    ]))
    expect(apply.mock.calls.flatMap(([, event]) => event.type === "reasoning/chunk" ? [event.streamId] : [])).toEqual(["open", "open"])
    expect(cancelFrame).toHaveBeenCalledWith(1)
    expect(request).not.toHaveBeenCalled()
  } finally {
    apply.mockRestore(); cancelFrame.mockRestore(); scheduleFrame.mockRestore(); visibility.mockRestore(); vi.useRealTimers()
  }
})

it("drains a full hidden reasoning batch through the existing reducer without dropping the active text", async () => {
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  fixture(input => input.kind === "desktop/session/open"
    ? Promise.resolve({ history: { events: [], startSeq: 0, nextSeq: 0, headSeq: 0 } }) : undefined,
  listener => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props?.conversation?.loading).toBe(false))
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("hidden")
  const scheduleFrame = vi.spyOn(window, "requestAnimationFrame")
  const limit = eventWindow.MAX_RETAINED_LIVE
  try {
    act(() => {
      for (let offset = 0; offset <= limit; offset++) {
        emit({ kind: "sdk/notification", method: "session/event", workspaceId: "w1", params: {
          sessionId: "a", event: { type: "reasoning/chunk", streamId: "ongoing", text: "x", offset, atSeq: 1 },
        } })
      }
    })
    expect(scheduleFrame).not.toHaveBeenCalled()
    expect(captured.props?.conversation?.rows).toMatchObject([{ id: "reasoning:ongoing", detail: "x".repeat(limit), transient: true }])
    visibility.mockReturnValue("visible")
    act(() => document.dispatchEvent(new Event("visibilitychange")))
    const view = captured.props?.conversation
    const row = view?.rows[0]
    // Growing reasoning may update its text without rebuilding the timeline row.
    expect(row?.kind === "other" && (view?.reasoningText?.get(row.id) ?? row.detail)).toBe("x".repeat(limit + 1))
  } finally { scheduleFrame.mockRestore(); visibility.mockRestore() }
})

it("keeps the latest chosen file when an earlier diff arrives late", async () => {
  const first = defer(); const second = defer()
  fixture((request) => request.kind === "desktop/review/diff" ? request.path === "a" ? first.promise : second.promise : undefined)
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.review!.onSelect("a", "diff"))
  act(() => captured.props!.review!.onSelect("b", "diff"))
  await act(async () => { second.resolve({ kind: "text", text: "B", truncated: false, bytes: 1 }); await second.promise })
  await act(async () => { first.resolve({ kind: "text", text: "A", truncated: false, bytes: 1 }); await first.promise })
  expect(captured.props!.review!.selected?.path).toBe("b")
  expect(captured.props!.review!.diff).toMatchObject({ text: "B" })
})

it("clears a selected review detail when refresh reports no remaining changes", async () => {
  let files = [{ path: "note.txt", status: "modified", canDiff: true, canPreview: true }]
  fixture((request) => request.kind === "desktop/review/changes"
    ? Promise.resolve({ kind: "ok", files, truncated: false })
    : request.kind === "desktop/review/diff"
      ? Promise.resolve({ kind: "text", text: "+after", truncated: false, bytes: 6 })
      : undefined)
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.review!.onSelect("note.txt", "diff"))
  await waitFor(() => expect(captured.props?.review?.diff).toMatchObject({ text: "+after" }))
  files = []
  act(() => captured.props!.review!.onRefresh())
  await waitFor(() => expect(captured.props!.review!.selected).toBeUndefined())
  expect(captured.props!.review!.diff).toBeUndefined()
})

it("reloads pending interactions on retry without losing an outstanding approval", async () => {
  const approval = { requestId: "approval", sessionId: "a", kind: "approval", payload: { name: "write" }, openedAt: 1 }
  const request = fixture((value) => value.kind === "desktop/interaction/pending" ? Promise.resolve([approval]) : undefined)
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props!.conversation!.pending).toHaveLength(1))
  const reads = () => request.mock.calls.filter(([value]) => value.kind === "desktop/interaction/pending").length
  const before = reads()
  act(() => captured.props!.onRetry!())
  await waitFor(() => expect(reads()).toBeGreaterThan(before))
  expect(captured.props!.conversation!.pending).toEqual([approval])
})

it("does not carry an outstanding prompt into another session's running state", async () => {
  const old = defer()
  fixture((request) => request.kind === "session/prompt" ? old.promise : undefined)
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  let prompt!: Promise<void>
  act(() => { prompt = captured.props!.conversation!.onPrompt("test") })
  expect(captured.props!.conversation!.running).toBe(true)
  act(() => captured.props!.onSelectSession("b"))
  expect(captured.props!.conversation!.running).toBe(false)
  act(() => captured.props!.onSelectSession("a"))
  expect(captured.props!.conversation!.running).toBe(true)
  await act(async () => { old.resolve({}); await prompt })
  expect(captured.props!.conversation!.running).toBe(false)
})

it("accepts the resumed execution generation and rejects pending queue reads from before standby", async () => {
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  const oldQueue = defer()
  let queueReads = 0
  const request = fixture(input => {
    if (input.kind === "session/queue" && ++queueReads === 2) return oldQueue.promise
    return undefined
  }, listener => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props?.conversation?.queue).toEqual([]))
  const state = (running: boolean, revision: number) => emit({ kind: "sdk/notification", workspaceId: "w1", method: "session/execution-state",
    params: { sessionId: "a", running, queued: 0, revision } })
  act(() => {
    emit({ kind: "sdk/ready", method: "sdk/ready", workspaceId: "w1", runtimeGeneration: 0 })
    state(false, 20)
  })
  await waitFor(() => expect(queueReads).toBe(2))
  // Leave coalesced refresh callbacks waiting behind the retiring owner.
  act(() => state(false, 21))
  request.mockClear()
  act(() => emit({ kind: "sdk/idle", method: "sdk/idle", workspaceId: "w1", runtimeGeneration: 0 }))
  expect(captured.props?.connection).toBe("idle")
  await act(async () => {
    oldQueue.resolve([{ id: "retired", state: "running", text: "old owner" }])
    await new Promise(resolve => setTimeout(resolve, 250))
  })
  expect(captured.props?.conversation?.queue).toEqual([])
  expect(captured.props?.conversation?.running).toBe(false)
  expect(request).not.toHaveBeenCalled()

  act(() => {
    emit({ kind: "sdk/ready", method: "sdk/ready", workspaceId: "w1", runtimeGeneration: 1 })
    state(true, 1)
  })
  expect(captured.props?.connection).toBe("online")
  expect(captured.props?.conversation?.running).toBe(true)
  act(() => {
    emit({ kind: "sdk/idle", method: "sdk/idle", workspaceId: "w1", runtimeGeneration: 0 })
    emit({ kind: "sdk/ready", method: "sdk/ready", workspaceId: "w1", runtimeGeneration: 1 })
    state(false, 1)
  })
  expect(captured.props?.connection).toBe("online")
  expect(captured.props?.conversation?.running).toBe(true)
  act(() => state(false, 2))
  expect(captured.props?.conversation?.running).toBe(false)
})

it("ignores the old conversation's execution notification during same-workspace selection handoff", async () => {
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  fixture(() => undefined, listener => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props?.conversation?.queue).toEqual([]))
  const state = (sessionId: string, running: boolean, revision: number) => emit({ kind: "sdk/notification", workspaceId: "w1",
    method: "session/execution-state", params: { sessionId, running, queued: 0, revision } })
  let handoffs = 0
  captured.onLayout = props => {
    if (props.selectedSessionId !== "b") return
    handoffs++
    state("a", true, 20)
  }
  act(() => captured.props!.onSelectSession("b"))
  await waitFor(() => expect(captured.props?.conversation?.queue).toEqual([]))
  expect(handoffs).toBe(1)
  expect(captured.props?.conversation?.running).toBe(false)
  act(() => state("b", true, 1))
  expect(captured.props?.conversation?.running).toBe(true)
})

it("reports real connection bootstrap failure and a successful retry", async () => {
  let fail = true
  fixture((request) => request.kind === "desktop/capabilities" ? fail ? Promise.reject(new Error("offline")) : Promise.resolve({}) : undefined)
  await waitFor(() => expect(captured.props?.connection).toBe("offline"))
  fail = false
  act(() => captured.props!.onRetry!())
  expect(captured.props!.connection).toBe("reconnecting")
  await waitFor(() => expect(captured.props!.connection).toBe("online"))
  act(() => captured.props!.onSelectWorkspace("w1"))
  expect(captured.props!.connection).toBe("online")
  expect(captured.props!.dashboard).toBeDefined()
})

it("keeps a history failure visible even when task loading succeeds", async () => {
  fixture((request) => request.kind === "session/history" ? Promise.reject(new Error("history unavailable")) : undefined)
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props!.conversation!.queue).toEqual([]))
  expect(captured.props!.conversation!.historyError).toBe("history unavailable")
})

it("refreshes the selected file content together with the change list", async () => {
  let reads = 0
  fixture((request) => request.kind === "desktop/review/changes"
    ? Promise.resolve({ kind: "ok", files: [{ path: "file", status: "modified", canDiff: true, canPreview: true }], truncated: false })
    : request.kind === "desktop/review/diff" ? Promise.resolve({ kind: "text", text: `version${++reads}`, truncated: false, bytes: 8 }) : undefined)
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.review!.onSelect("file", "diff"))
  await waitFor(() => expect(captured.props!.review!.diff).toMatchObject({ text: "version1" }))
  act(() => captured.props!.review!.onRefresh())
  await waitFor(() => expect(captured.props!.review!.diff).toMatchObject({ text: "version2" }))
})

it("branches at the selected history point using the durable fork controller", async () => {
  const pending = defer()
  const request = fixture(input => {
    if (input.kind === "desktop/capabilities") return Promise.resolve({ "session-fork-bootstrap": ["1"] })
    if (input.kind === "desktop/notifications/target") return Promise.resolve({ workspaceId: input.workspaceId, sessionId: input.sessionId })
    if (input.kind === "desktop/session/fork/prepare") return Promise.resolve(preparedFork(input.request.sourceSessionId, input.request.selection?.atSeq))
    if (input.kind === "desktop/session/fork/begin") {
      pending.resolve(readyFork(input.operation))
      return pending.promise
    }
    return undefined
  })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  const target = { workspaceId: "w1", sessionId: "a", seq: 11 }
  act(() => captured.props!.onSelectHistory!(target))
  await waitFor(() => expect(captured.props!.historicalView?.onForkAt).toBeTypeOf("function"))
  await act(async () => captured.props!.historicalView!.onForkAt!(target))
  expect(request).toHaveBeenCalledWith({
    kind: "desktop/session/fork/prepare", workspaceId: "w1",
    request: { version: 1, sourceSessionId: "a", selection: { kind: "completed", atSeq: 11 } },
  })
  const outcome = await pending.promise as ReturnType<typeof readyFork>
  if (outcome.kind !== "ready") throw new Error("Expected the fork to be ready")
  expect(captured.props!.selectedSessionId).toBe(outcome.sessionId)
  expect(captured.props!.historicalView).toBeUndefined()
})

it("validates historical targets and keeps historical page reads separate from the live rows", async () => {
  fixture(request => request.kind === "desktop/notifications/target" ? Promise.resolve({ workspaceId: request.workspaceId, sessionId: request.sessionId })
    : request.kind === "session/dashboard" ? Promise.resolve({ sessions: [{ id: "a", live: false }] })
    : request.kind === "session/history" ? Promise.resolve({ events: [{ type: "user/message", seq: 900, text: "Live latest" }], nextSeq: 901 }) : undefined)
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props?.conversation?.rows.length).toBeGreaterThan(0))
  const rows = captured.props!.conversation!.rows
  act(() => captured.props!.onSelectHistory!({ workspaceId: "w1", sessionId: "a", seq: 300 }))
  await waitFor(() => expect(captured.props?.historicalView?.selection).toEqual({ workspaceId: "w1", sessionId: "a", seq: 300 }))
  await act(async () => { await captured.props!.historicalView!.request({ kind: "session/history", workspaceId: "w1", sessionId: "a", afterSeq: 200, limit: 200 }) })
  expect(captured.props!.conversation!.rows).toEqual(rows)
  act(() => captured.props!.historicalView!.onLatest())
  expect(captured.props!.historicalView).toBeUndefined()
  expect(captured.props!.selectedSessionId).toBe("a")
})

it("ignores a delayed historical target validation after a newer conversation selection", async () => {
  const target = defer()
  fixture(request => request.kind === "desktop/notifications/target" ? target.promise : undefined)
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectHistory!({ workspaceId: "w1", sessionId: "a", seq: 300 }))
  act(() => captured.props!.onSelectSession("b"))
  await act(async () => { target.resolve({ workspaceId: "w1", sessionId: "a" }); await target.promise })
  expect(captured.props!.selectedSessionId).toBe("b")
  expect(captured.props!.historicalView).toBeUndefined()
})

it.each(["leaving search", "reopening search", "entering standby"] as const)("retires a history target lookup after %s", async action => {
  const target = defer()
  let emit!: Parameters<DesktopBridge["onEvent"]>[0]
  const request = fixture(input => input.kind === "desktop/notifications/target" ? target.promise : undefined,
    listener => { emit = listener; return () => {} })
  await waitFor(() => expect(captured.props?.selectedWorkspaceId).toBe("w1"))
  act(() => captured.props!.onSelectSession("a"))
  await waitFor(() => expect(captured.props?.selectedSessionId).toBe("a"))
  act(() => {
    useUiStore.getState().setSurface("search")
    captured.props!.onSelectHistory!({ workspaceId: "w1", sessionId: "a", seq: 300 })
  })
  expect(request).toHaveBeenCalledWith({ kind: "desktop/notifications/target", workspaceId: "w1", sessionId: "a" })
  act(() => {
    if (action === "entering standby") emit({ kind: "sdk/idle", method: "sdk/idle", workspaceId: "w1", runtimeGeneration: 1 })
    else {
      useUiStore.getState().setSurface("conversation")
      if (action === "reopening search") useUiStore.getState().setSurface("search")
    }
  })
  await act(async () => { target.resolve({ workspaceId: "w1", sessionId: "a" }); await target.promise })
  expect(captured.props!.selectedSessionId).toBe("a")
  expect(captured.props!.historicalView).toBeUndefined()
  expect(useUiStore.getState().surface).toBe(action === "leaving search" ? "conversation" : "search")
})

it("moves the selected conversation grouping while retaining its execution workspace", async () => {
  const projects = [{ id: "original", name: "Original", workspaceIds: ["w1"], createdAt: "now", updatedAt: "now" }, { id: "destination", name: "Destination", workspaceIds: ["w2"], createdAt: "now", updatedAt: "now" }]
  let owner = "original"
  const request = fixture(request => request.kind === "projects/list" ? Promise.resolve(projects)
    : request.kind === "desktop/capabilities" ? Promise.resolve({ "desktop-project-scope": ["1"] })
    : request.kind === "desktop/session/project/state" ? Promise.resolve({ sessionId: request.sessionId, projectId: owner })
    : request.kind === "session/dashboard" ? Promise.resolve({ sessions: [{ id: "a", live: false }] })
    : request.kind === "desktop/session/batch" ? (owner = "destination", Promise.resolve({ results: [{ sessionId: "a", ok: true, projectId: "destination", executionWorkspace: "D:/agent-complete/playground" }, { sessionId: "b", ok: false, error: "Busy" }] })) : undefined)
  await waitFor(() => expect(captured.props?.capabilities["desktop-project-scope"]).toEqual(["1"]))
  act(() => captured.props!.onSelectSessionInWorkspace!("w1", "a", "original"))
  await waitFor(() => expect(captured.props?.selectedProjectId).toBe("original"))
  await act(async () => { await captured.props!.onBatchSessions!("w1", { action: "move", sessionIds: ["a", "b"], projectId: "destination", expectedOwners: { a: "original", b: "original" } }) })
  expect(request).toHaveBeenCalledWith({ kind: "desktop/session/batch", workspaceId: "w1", confirmed: true, command: { action: "move", sessionIds: ["a", "b"], projectId: "destination", expectedOwners: { a: "original", b: "original" } } })
  await waitFor(() => expect(captured.props!.selectedProjectId).toBe("destination"))
  expect(captured.props!.selectedWorkspaceId).toBe("w1")
  expect(captured.props!.selectedSessionId).toBe("a")
})
