import {executionObservationFixture,publishExecutionChange} from './helpers/execution-observation.ts'
// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest"
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import type { DesktopExecutionView, ExecutionCallView, ExecutionRequest } from "@i-harness/desktop-gateway/src/execution.ts"
import { ExecutionPane } from "../src/renderer/session/ExecutionPane.tsx"

afterEach(() => { cleanup(); vi.useRealTimers() })
const cell = { id: "owned-cell", ownerSessionId: "s", status: "running", source: "text('owned')", live: true, canTerminate: true, truncated: false, output: [{ kind: "text", text: "captured output" }], calls: [{ id: "nested", name: "read", args: '{"path":"owned.txt"}', output: "captured nested result", dispatched: true }] }
const base: DesktopExecutionView = { sessionId: "s", live: true, effectiveMode: "mixed", cells: [cell], total: 1, offset: 0, hasMore: false }

it("keeps the explicitly selected cell when a newer observation changes the order", async () => {
  const saved = { ...cell, id: "saved-cell", status: "completed", source: "saved source", live: false, canTerminate: false }
  let current = { ...base, cells: [cell, saved], total: 2 }
  const request = async () => current
  render(<ExecutionPane bridge={executionObservationFixture(request)} workspaceId="w" sessionId="s" />)
  const picker = await screen.findByRole<HTMLSelectElement>("combobox", { name: "執行記錄" })
  fireEvent.change(picker, { target: { value: saved.id } })
  expect(screen.getByText("saved source")).toBeTruthy()
  expect(screen.queryByText("text('owned')")).toBeNull()
  expect(screen.queryByRole("button", { name: "停止 cell" })).toBeNull()
  current = { ...current, cells: [{ ...cell, id: "newer-cell", source: "newer source" }, ...current.cells], total: 3 }
  await act(async () => { publishExecutionChange(request) })
  expect(picker.value).toBe(saved.id)
  expect(screen.getByText("saved source")).toBeTruthy()
  expect(screen.queryByText("newer source")).toBeNull()
})

it("bounds projected source and output, preserves their full copy and keeps technical identity in disclosure", async () => {
  const source = "s".repeat(60000), output = "o".repeat(60000), writes: string[] = []
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (value: string) => { writes.push(value) } } })
  const request = async () => ({ ...base, cells: [{ ...cell, source, output: [{ kind: "text", text: output }] }] })
  const view = render(<ExecutionPane bridge={executionObservationFixture(request)} workspaceId="w" sessionId="s" />)
  await screen.findByRole("button", { name: "複製 JavaScript 原始碼" })
  expect(view.container.textContent!.length).toBeLessThan(7000)
  expect(screen.queryByText("s")).toBeNull()
  expect(view.container.textContent).not.toContain("owner:")
  fireEvent.click(screen.getByRole("button", { name: "複製 JavaScript 原始碼" }))
  await waitFor(() => expect(writes).toEqual([source]))
  fireEvent.click(screen.getByRole("tab", { name: "輸出" }))
  expect(view.container.textContent!.length).toBeLessThan(7000)
  fireEvent.click(screen.getByRole("button", { name: "複製 執行輸出" }))
  await waitFor(() => expect(writes).toEqual([source, output]))
})

it("shows projected media as escaped recorded text and nests the complete call arguments", async () => {
  const args = '{"argument":"' + "x".repeat(60000) + '"}'
  const request = async () => ({ ...base, cells: [{ ...cell, output: [{ kind: "image", text: '{"image":"[media omitted]"}' }], calls: [{ ...cell.calls[0]!, args }] }] })
  const view = render(<ExecutionPane bridge={executionObservationFixture(request)} workspaceId="w" sessionId="s" />)
  await screen.findByText("text('owned')")
  fireEvent.click(screen.getByRole("tab", { name: "輸出" }))
  expect(screen.getByText('{"image":"[media omitted]"}')).toBeTruthy()
  expect(view.container.querySelector("img")).toBeNull()
  fireEvent.click(screen.getByRole("tab", { name: "巢狀呼叫" }))
  expect(screen.getByText("captured nested result")).toBeTruthy()
  expect(screen.queryByText(/"argument"/)).toBeNull()
  fireEvent.click(screen.getByText("呼叫參數"))
  expect(view.container.textContent!.length).toBeLessThan(7000)
  expect(screen.getByRole("region", { name: "呼叫參數" }).querySelector("pre")!.textContent).toContain('"argument"')
})

it("distinguishes saved cancellation and an unknown outcome from legacy successes and errors", async () => {
  const calls: ExecutionCallView[] = [
    { id: "canceled", name: "canceled-tool", args: "{}", output: "cancellation detail", dispatched: false, outcome: "canceled", isError: true },
    { id: "unknown", name: "unknown-tool", args: "{}", output: "unconfirmed detail", dispatched: true, outcome: "unknown", isError: true },
    { id: "legacy-success", name: "legacy-success-tool", args: "{}", output: "old saved result", dispatched: true },
    { id: "legacy-failure", name: "legacy-failure-tool", args: "{}", output: "old saved error", dispatched: true, isError: true },
    { id: "pending", name: "pending-tool", args: "{}", dispatched: true },
  ]
  const request = async (): Promise<DesktopExecutionView> => ({ ...base, live: false, cells: [{ ...cell, status: "terminated", live: false, canTerminate: false, calls }] })
  render(<ExecutionPane bridge={executionObservationFixture(request)} workspaceId="w" sessionId="s" />)
  fireEvent.click(await screen.findByRole("tab", { name: "巢狀呼叫" }))
  for (const [name, status] of [
    ["canceled-tool", "已停止"], ["unknown-tool", "狀態待確認"], ["legacy-success-tool", "已收到結果"],
    ["legacy-failure-tool", "執行失敗"], ["pending-tool", "已派發，等待結果"],
  ] as const) {
    const card = screen.getByRole("heading", { name }).closest("article")
    expect(card).not.toBeNull()
    expect(within(card!).getByText(status)).toBeTruthy()
  }
  expect(screen.getByText("cancellation detail")).toBeTruthy()
})

it("keeps a cell stop confirmation open and rechecks termination eligibility after an original source notice", async () => {
  vi.useFakeTimers()
  let current = base
  const stops: unknown[] = []
  const request = async (input: ExecutionRequest) => { if (input.kind === "desktop/session/execution/stop") { stops.push(input); return { stopped: true } } return current }
  await act(async () => { render(<ExecutionPane bridge={executionObservationFixture(request)} workspaceId="w" sessionId="s" />) })
  const trigger = screen.getByRole("button", { name: "停止 cell" }); trigger.focus(); fireEvent.click(trigger)
  const dialog = screen.getByRole("dialog", { name: "確認停止 cell" })
  expect(document.activeElement).toBe(within(dialog).getByRole("button", { name: "返回" }))
  current = { ...base, cells: [{ ...cell, canTerminate: false }] }
  await act(async () => { publishExecutionChange(request) })
  expect(within(dialog).getByRole("button", { name: "確認停止" }).hasAttribute("disabled")).toBe(true)
  expect(within(dialog).getByRole("status").textContent).toContain("執行狀態或控制權已變更")
  fireEvent.submit(dialog.querySelector("form")!)
  expect(stops).toEqual([])
  current = base
  await act(async () => { publishExecutionChange(request) })
  await act(async () => { fireEvent.submit(dialog.querySelector("form")!) })
  expect(stops).toEqual([{ kind: "desktop/session/execution/stop", workspaceId: "w", sessionId: "s", cellId: "owned-cell" }])
})

it("requires current view, cell owner and live control evidence before offering stop", async () => {
  const request = async () => ({ ...base, cells: [{ ...cell, ownerSessionId: "other", canTerminate: true }, { ...cell, id: "historical", live: false, canTerminate: true }] })
  render(<ExecutionPane bridge={executionObservationFixture(request)} workspaceId="w" sessionId="s" />)
  await screen.findAllByText("text('owned')")
  expect(screen.queryByRole("button", { name: "停止 cell" })).toBeNull()
})

it("keeps a submitted stop busy and honors composing Escape before cancellation", async () => {
  let finish: (value: unknown) => void = () => {}
  const request = (input: ExecutionRequest) => input.kind === "desktop/session/execution/stop" ? new Promise(resolve => { finish = resolve }) : Promise.resolve(base)
  render(<ExecutionPane bridge={executionObservationFixture(request)} workspaceId="w" sessionId="s" />)
  fireEvent.click(await screen.findByRole("button", { name: "停止 cell" }))
  const dialog = screen.getByRole("dialog", { name: "確認停止 cell" }), back = within(dialog).getByRole("button", { name: "返回" })
  fireEvent.compositionStart(back); fireEvent.keyDown(back, { key: "Escape" })
  expect(screen.getByRole("dialog")).toBeTruthy()
  fireEvent.compositionEnd(back); fireEvent.keyUp(back, { key: "Escape" })
  fireEvent.submit(dialog.querySelector("form")!)
  expect(dialog.getAttribute("aria-busy")).toBe("true")
  expect(back.hasAttribute("disabled")).toBe(true)
  fireEvent.keyDown(dialog, { key: "Escape" })
  expect(screen.getByRole("dialog")).toBeTruthy()
  finish({ stopped: true })
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
  expect(screen.queryByText("已停止")).toBeNull()
})
