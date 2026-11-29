// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { StrictMode } from "react"
import { contextStateFromObservation } from "../../core-session/src/context.ts"
import type { RequestBudgetSnapshotV2 } from "@i-harness/sdk/context"
import { afterEach, expect, it, vi } from "vitest"
import type { DesktopBridge, DesktopEvent } from "../src/shared/bridge.ts"
import { ContextComposerUsage, ContextUsage, ContextUsagePage, ContextUsageSidebar } from "../src/renderer/session/ContextUsage.tsx"
import { WindowVisibilityProvider } from "../src/renderer/window-visibility.tsx"

function deferred() {
  let resolve!: (value: unknown) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<unknown>((accept, fail) => { resolve = accept; reject = fail })
  return { promise, resolve, reject }
}

function connection(request: DesktopBridge["request"]) {
  const listeners = new Set<(event: DesktopEvent) => void>()
  const bridge: DesktopBridge = {
    request,
    onEvent(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  }
  return { bridge, listeners, emit(event: DesktopEvent) { for (const listener of listeners) listener(event) } }
}

function event(record: { type: string; [key: string]: unknown }, workspaceId = "w", sessionId = "s"): DesktopEvent {
  return { kind: "sdk/notification", workspaceId, method: "session/event", params: { sessionId, event: record } }
}

const ready = (estimatedTokens: number, contextWindow = 100) => ({ kind: "ready", estimatedTokens, contextWindow })

function observation(overrides: Partial<RequestBudgetSnapshotV2> = {}): RequestBudgetSnapshotV2 {
  const digest = "a".repeat(64)
  return {
    version: 2, ownerSessionId: "s", providerId: "fixture-provider", modelId: "fixture-model", protocol: "openai-responses",
    bindingFingerprint: digest, bindingRevision: 1, projectionRevision: 2, neutralFingerprint: digest, identityCoverage: "complete",
    bindingConfigFingerprint: digest, selectedSemanticId: digest, selectedPayloadId: digest,
    purpose: "main", estimate: { kind: "estimated", value: 49000, source: "provider-anchor-plus-projection" },
    disposition: "admit", dimensions: [{ dimension: "context", state: "pass", limit: 1000000, sourceId: "fixture-window" }],
    pressure: { kind: "known", basis: "shared-context", input: 49000, inputBudget: 900000,
      trigger: 880000, target: 800000, hardFits: true, softNeeded: false, targetReady: true },
    components: { kind: "estimated", source: "projected-heuristic", system: 4014, schema: 298, user: 900, assistant: 450, tool: 150, reasoning: 44 },
    output: { capSupport: "supported", minimumCap: 1, effectiveCap: 1024 },
    recoveryRequired: false, fullByProvider: false, freshness: "current",
    requestContext: { version: 1, semanticRevision: digest, protectionRevision: digest, branchId: digest, contextEpoch: digest, surfaceRevision: digest },
    ...overrides,
  }
}
const trigger = () => screen.getByRole("button", { name: "上下文容量" })

it("keeps the composer control ring-only and shows its current reading on hover or keyboard focus", () => {
  vi.useFakeTimers()
  const state = contextStateFromObservation(observation())
  const usage = { current: { owner: {}, state, loading: false }, retry: vi.fn() }
  const onToggle = vi.fn()
  const { container, rerender } = render(<ContextComposerUsage usage={usage} expanded={false} onToggle={onToggle} />)
  const button = trigger()
  expect(button.textContent).toBe("")
  expect(button.querySelector(".context-usage-gauge-fill")).toBeTruthy()
  expect(screen.queryByRole("tooltip")).toBeNull()

  fireEvent.pointerEnter(button, { pointerType: "mouse" })
  const tooltip = screen.getByRole("tooltip")
  expect(container.contains(tooltip)).toBe(false)
  expect(button.getAttribute("aria-describedby")).toBe(tooltip.id)
  expect(within(tooltip).getByText("4.9%")).toBeTruthy()
  expect(within(tooltip).getByText("49,000 / 1,000,000 Token")).toBeTruthy()
  expect(within(tooltip).getByText(/本次請求估算.*估算輸入/)).toBeTruthy()
  expect(onToggle).not.toHaveBeenCalled()

  fireEvent.pointerLeave(button, { pointerType: "mouse" })
  fireEvent.pointerEnter(tooltip, { pointerType: "mouse" })
  act(() => vi.advanceTimersByTime(200))
  expect(screen.getByRole("tooltip")).toBe(tooltip)
  fireEvent.pointerLeave(tooltip, { pointerType: "mouse" })
  act(() => vi.advanceTimersByTime(200))
  expect(screen.queryByRole("tooltip")).toBeNull()

  act(() => button.focus())
  expect(screen.getByRole("tooltip")).toBe(tooltip)
  fireEvent.keyDown(button, { key: "Escape" })
  expect(screen.queryByRole("tooltip")).toBeNull()
  expect(document.activeElement).toBe(button)

  fireEvent.click(button)
  expect(onToggle).toHaveBeenCalledOnce()
  rerender(<ContextComposerUsage usage={usage} expanded onToggle={onToggle} />)
  fireEvent.pointerEnter(button, { pointerType: "mouse" })
  expect(button.getAttribute("aria-expanded")).toBe("true")
  expect(screen.queryByRole("tooltip")).toBeNull()
  expect(usage.retry).not.toHaveBeenCalled()
})

it("shows the composer context state before a reading without inventing a percentage", () => {
  render(<ContextComposerUsage usage={{ current: undefined, retry() {} }} expanded={false} onToggle={() => {}} />)
  act(() => trigger().focus())
  const tooltip = screen.getByRole("tooltip")
  expect(within(tooltip).getByText("讀取上下文容量中…")).toBeTruthy()
  expect(within(tooltip).queryByText(/%/)).toBeNull()
})

it.each([[undefined, "支援，未記錄上限數值"], [4096, "已套用 · 4,096"]] as const)("reports the output cap actually recorded for the request (%s)", (cap, label) => {
  const state = contextStateFromObservation(observation({
    disposition: "compatibility", output: { capSupport: "supported", minimumCap: 1, ...(cap === undefined ? {} : { effectiveCap: cap }) },
  }))
  render(<ContextUsagePage usage={{ current: { owner: {}, state, loading: false }, retry() {} }} onBack={() => {}} />)
  const limits = screen.getByRole("region", { name: "請求限制" })
  expect(within(limits).getByText("請求輸出上限").nextElementSibling?.textContent).toBe(label)
})
const flush = () => act(async () => {})

it.each([undefined, 2048])("shows measured input against a known independent limit when projected cost is unavailable, with output cap %s", async requestedCap => {
  const state = {
    ...contextStateFromObservation(observation({
      estimate: { kind: "unknown", reason: "token-cost-unavailable" }, pressure: { kind: "unavailable", reason: "token-cost-unavailable" },
      disposition: "compatibility", reason: "capacity-unknown", freshness: "awaiting-projection",
      dimensions: [{ dimension: "input", state: "unchecked", limit: 65536, sourceId: "input-limit" },
        { dimension: "output", state: "unchecked", limit: 8192, sourceId: "output-limit" }],
      output: { capSupport: "supported", minimumCap: 1, ...(requestedCap !== undefined ? { effectiveCap: requestedCap } : {}) },
    })), lastReportedInputTokens: 321, lastReportedUsage: { inputTokens: 321, outputTokens: 8, cacheReadTokens: 64 },
  }
  const { bridge } = connection(vi.fn().mockResolvedValue(state))
  render(<><ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />
    <ContextUsagePage usage={{ current: { owner: {}, state, loading: false }, retry() {} }} onBack={() => {}} /></>)
  await flush()
  expect(trigger().textContent).toBe("0.5%")
  expect(trigger().title).toContain("上次實測輸入 / 模型輸入上限")
  expect(screen.getByText("模型輸入上限", { selector: "dt" }).nextElementSibling?.textContent).toBe("65,536")
  expect(screen.getByText("模型輸出上限", { selector: "dt" }).nextElementSibling?.textContent).toBe("8,192")
  expect(screen.getByText("請求輸出上限", { selector: "dt" }).nextElementSibling?.textContent).toBe(requestedCap === undefined ? "支援，未記錄上限數值" : "已套用 · 2,048")
  expect(screen.queryByText("模型上下文視窗", { selector: "dt" })).toBeNull()
})

it("uses the tighter input ceiling for the circle while preserving a larger shared window in the inspector", async () => {
  const state = contextStateFromObservation(observation({
    dimensions: [{ dimension: "context", state: "pass", limit: 1000000, sourceId: "window" },
      { dimension: "input", state: "pass", limit: 65536, sourceId: "input-limit" }],
    pressure: { kind: "known", basis: "shared-context", input: 49000, inputBudget: 65536,
      trigger: 60000, target: 55000, hardFits: true, softNeeded: false, targetReady: true },
  }))
  const { bridge } = connection(vi.fn().mockResolvedValue(state))
  render(<><ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />
    <ContextUsageSidebar usage={{ current: { owner: {}, state, loading: false }, retry() {} }} onOpenPage={() => {}} /></>)
  await flush()
  expect(trigger().textContent).toBe("74.8%")
  expect(trigger().title).toContain("估算輸入 / 模型輸入上限")
  expect(screen.getByText("模型上下文視窗", { selector: "dt" }).nextElementSibling?.textContent).toBe("1,000,000")
})

it.each(["docked", "expanded"] as const)("keeps matched provider counts distinct from local estimates in the %s inspector", layout => {
  const state = {
    ...contextStateFromObservation(observation({ freshness: "awaiting-projection" })),
    lastReportedInputTokens: 47000,
    lastReportedUsage: { inputTokens: 47000, outputTokens: 82, cacheReadTokens: 1200, cacheCreationTokens: 0 },
  }
  const props = { usage: { current: { owner: {}, state, loading: false }, retry() {} }, sessionTitle: "Scanned project", turnCount: 2 }
  const view = (changed: boolean) => {
    const modelState = changed ? { status: "ready" as const, providerId: "other", modelId: "different", label: "Different" } : undefined
    return layout === "docked" ? <ContextUsageSidebar {...props} modelState={modelState} onOpenPage={() => {}} />
      : <ContextUsagePage {...props} modelState={modelState} onBack={() => {}} />
  }
  const rendered = render(view(false))
  const content = within(screen.getByRole("region", { name: "上下文詳情" }))
  const stat = (name: string) => content.getByText(name, { selector: "dt" }).nextElementSibling?.textContent
  expect(stat("上次請求輸入（供應商回報）")).toBe("47,000")
  expect(stat("上下文用量")).toBe("4.7%")
  expect(stat("上次輸出 Token")).toBe("82")
  expect(stat("其中快取讀取 Token")).toBe("1,200")
  expect(stat("其中快取寫入 Token")).toBe("0")
  expect(stat("上次估算輸入")).toBe("~49,000")
  expect(stat("使用者訊息")).toBe("~900")
  rendered.rerender(view(true))
  expect(stat("上下文用量")).toBe("—")
  expect(content.queryByText("其中快取讀取 Token")).toBeNull()
  expect(content.queryByText("上次輸出 Token")).toBeNull()
})
const advance = (milliseconds: number) => act(async () => { await vi.advanceTimersByTimeAsync(milliseconds) })

afterEach(() => { cleanup(); vi.useRealTimers() })

it("loads a scoped estimate on mount and keeps its percentage accessible before opening details", async () => {
  const pending = deferred()
  const request = vi.fn(() => pending.promise)
  const { bridge } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  expect(trigger().textContent).toBe("—")
  await flush()
  expect(request).toHaveBeenCalledExactlyOnceWith({ kind: "session/context", workspaceId: "w", sessionId: "s" })
  await act(async () => { pending.resolve(ready(8100, 100000)) })
  expect(trigger().textContent).toBe("8.1%")
  expect(screen.getByRole("button", { name: "上下文容量", description: "8.1% 估算輸入 / 模型上下文視窗" })).toBe(trigger())
  expect(trigger().getAttribute("title")).toContain("8.1%")
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("makes one initial read when StrictMode replays mount effects", async () => {
  const pending = deferred()
  const request = vi.fn(() => pending.promise)
  const { bridge, listeners } = connection(request)
  render(<StrictMode><ContextUsage bridge={bridge} workspaceId="w" sessionId="s" /></StrictMode>)
  await flush()
  expect(request).toHaveBeenCalledTimes(1)
  expect(listeners.size).toBe(1)
  await act(async () => { pending.resolve(ready(8)) })
  expect(trigger().textContent).toBe("8.0%")
})

it("keeps prepared token totals, system/tool/message breakdown, and the estimate disclaimer in the popup", async () => {
  const snapshot = {
    version: 1, ownerSessionId: "s", modelId: "fixture", protocol: "anthropic-messages",
    bindingFingerprint: "a".repeat(64), neutralFingerprint: "b".repeat(64), identityCoverage: "complete",
    bindingRevision: 0, projectionRevision: 0, estimatedInputTokens: 49000, admissionInputTokens: 49000,
    contextWindow: 1000000, outputReserve: 10000, effectiveOutputCap: 10000, safetyMargin: 1000,
    estimateSource: "provider-anchor-plus-projection", confidence: "calibrated-mixed", coverage: "complete",
    roleTokens: { user: 10000, assistant: 9000, tool: 11000 }, systemTokens: 10000, schemaTokens: 9000, reasoningTokens: 0,
    capSupport: "supported", admission: "fit", recoveryRequired: false, fullByProvider: false,
  }
  const request = vi.fn().mockResolvedValue({ ...ready(49000, 1000000), snapshot })
  const { bridge } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  expect(trigger().textContent).toBe("4.9%")
  fireEvent.click(trigger())
  const dialog = screen.getByRole("dialog", { name: "上下文容量" })
  expect(within(dialog).getByText("49,000 / 1,000,000 (4.9%)")).toBeTruthy()
  expect(within(dialog).getByText("~10,000")).toBeTruthy()
  expect(within(dialog).getByText("~9,000")).toBeTruthy()
  expect(within(dialog).getByText("~30,000")).toBeTruthy()
  expect(within(dialog).getByText("根據已準備的供應商輸入估算，包含系統提示與工具定義；與帳單和快取計數分開。")).toBeTruthy()
  expect(dialog.querySelectorAll('.context-usage-segment')).toHaveLength(3)
  expect(request).toHaveBeenCalledTimes(1)
})

it("keeps the context total visible when a running gateway has no role breakdown", async () => {
  const { bridge } = connection(vi.fn().mockResolvedValue(ready(12)))
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  fireEvent.click(trigger())
  expect(screen.getByText("12 / 100 (12.0%)")).toBeTruthy()
  expect(screen.queryByText("使用者訊息")).toBeNull()
})

it("uses the matched completed request for the badge and keeps its earlier estimate in the popup", async () => {
  const state = contextStateFromObservation(observation({ freshness: "awaiting-projection" }))
  expect(state).toMatchObject({ kind: "unavailable", reason: "Prepared admission is historical" })
  const { bridge } = connection(vi.fn().mockResolvedValue({ ...state, lastReportedInputTokens: 47200 }))
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  expect(trigger().textContent).toBe("4.7%")
  expect(screen.getByRole("button", { name: "上下文容量", description: "4.7% 上次實測輸入 / 模型上下文視窗 · 上次請求輸入（供應商回報）" })).toBe(trigger())
  expect(trigger().getAttribute("title")).toContain("上次實測輸入 / 模型上下文視窗")
  fireEvent.click(trigger())
  const dialog = screen.getByRole("dialog", { name: "上下文容量" })
  expect(within(dialog).getByText("47,200 / 1,000,000 (4.7%)")).toBeTruthy()
  expect(within(dialog).getByText("上次估算輸入")).toBeTruthy()
  expect(within(dialog).queryByRole("button", { name: "刷新狀態" })).toBeNull()
  expect(within(dialog).queryByText("顯示上一次請求的估算；下一次請求準備完成後會更新。")).toBeNull()
  expect(within(dialog).getByText("上次實測輸入 / 模型上下文視窗", { selector: "small" })).toBeTruthy()
  const budget = within(dialog).getByText("可用輸入預算", { selector: "dt" })
  expect(within(budget.parentElement!).getByRole("definition").textContent).toBe("900,000 Token")
  expect(within(dialog).getByText("fixture-provider / fixture-model")).toBeTruthy()
  expect(within(dialog).getByText("上次請求的分項估算")).toBeTruthy()
  expect(within(dialog).getByText("分項依內容估算，合計可能與供應商實測的總數不同。")).toBeTruthy()
  expect(within(dialog).getByText("上次請求輸入（供應商回報）")).toBeTruthy()
  expect(within(dialog).getByText("~49,000")).toBeTruthy()
  expect(within(dialog).getByText("~4,014")).toBeTruthy()
  expect(within(dialog).getByText("~298")).toBeTruthy()
  expect(within(dialog).getByText("~1,500")).toBeTruthy()
  expect(within(dialog).queryByText("~44,688")).toBeNull()
})

it.each([47200, 0])("shows the verified previous input %s with its own label when a new estimate is unavailable", async reported => {
  const state = contextStateFromObservation(observation({
    freshness: "awaiting-projection", estimate: { kind: "unknown", reason: "token-cost-unavailable" },
    pressure: { kind: "unavailable", reason: "token-cost-unavailable" }, disposition: "compatibility", reason: "capacity-unknown",
  }))
  const { bridge } = connection(vi.fn().mockResolvedValue({ ...state, lastReportedInputTokens: reported }))
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  const percent = reported ? "4.7%" : "0.0%"
  expect(trigger().textContent).toBe(percent)
  fireEvent.click(trigger())
  const dialog = screen.getByRole("dialog")
  expect(within(dialog).getByText("上次請求輸入（供應商回報）")).toBeTruthy()
  expect(within(dialog).getByText(`${reported.toLocaleString("en-US")} / 1,000,000 (${percent})`)).toBeTruthy()
  expect(within(dialog).getByText("fixture-provider / fixture-model")).toBeTruthy()
  expect(within(dialog).getByRole("progressbar", { name: "上次實測輸入 / 模型上下文視窗" })).toBeTruthy()
  expect(within(dialog).queryByRole("button", { name: "刷新狀態" })).toBeNull()
})

it("does not attribute an older gateway's reading to the newly selected model", async () => {
  const old = contextStateFromObservation(observation({ freshness: "awaiting-projection" }))
  const { bridge } = connection(vi.fn().mockResolvedValue({ ...old, lastReportedInputTokens: 47200 }))
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" modelState={{ status: "ready", providerId: "new", modelId: "new-small", label: "Small" }} />)
  await flush()
  expect(trigger().textContent).toBe("—")
  fireEvent.click(trigger())
  expect(within(screen.getByRole("dialog")).getByText("模型設定已變更，等待下一次請求的容量估算。")).toBeTruthy()
  expect(screen.queryByRole("progressbar")).toBeNull()
})

it("drops a pre-rewind read that returns after history was replaced", async () => {
  vi.useFakeTimers()
  const old = deferred()
  const request = vi.fn().mockResolvedValueOnce(ready(12)).mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce({ kind: "unavailable", reason: "Conversation history changed since the last prepared budget" })
  const { bridge, emit } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  expect(trigger().textContent).toBe("12.0%")
  act(() => emit(event({ type: "context/budget" })))
  await advance(1000)
  act(() => emit(event({ type: "rewind/point" })))
  expect(trigger().textContent).toBe("12.0%")
  expect(trigger().getAttribute("title")).toContain("上次請求估算")
  await act(async () => { old.resolve(ready(95)); await old.promise })
  expect(trigger().textContent).toBe("12.0%")
  await advance(1000)
  expect(trigger().textContent).toBe("—")
  fireEvent.click(trigger())
  expect(within(screen.getByRole("dialog")).getByText("會話內容已重整，等待下一次請求的容量估算。")).toBeTruthy()
})

it("uses the configured 128k model window when admission has an unverified output reserve", async () => {
  const state = contextStateFromObservation(observation({
    disposition: "compatibility", reason: "capacity-unknown",
    dimensions: [{ dimension: "context", state: "unchecked", limit: 128000, sourceId: "fixture-context" }],
    pressure: { kind: "known", basis: "legacy-shared-assumption", input: 49000, inputBudget: 115200,
      trigger: 110000, target: 100000, hardFits: true, softNeeded: false, targetReady: true },
    output: { capSupport: "unknown", minimumCap: 1 },
  }))
  const { bridge } = connection(vi.fn().mockResolvedValue(state))
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  expect(trigger().textContent).toBe("38.3%")
  fireEvent.click(trigger())
  const dialog = screen.getByRole("dialog")
  expect(within(dialog).getByText("49,000 / 128,000 (38.3%)")).toBeTruthy()
  expect(within(dialog).getByRole("progressbar", { name: "估算輸入 / 模型上下文視窗" }).getAttribute("max")).toBe("128000")
  expect(within(dialog).queryByText("可用輸入預算")).toBeNull()
})

it.each(["missing input budget", "conflicting model limits", "conflict with a more specific output error"])("shows known v2 counts with %s and avoids displaying a percentage", async missing => {
  const conflict = missing === "conflicting model limits"
  const outputError = missing === "conflict with a more specific output error"
  const state = contextStateFromObservation(observation({
    disposition: conflict || outputError ? "blocked" : "compatibility",
    dimensions: conflict || outputError ? [{ dimension: "context", state: "fail", actual: 200000, limit: 128000, sourceId: "fixture-ceiling" }]
      : [{ dimension: "input", state: "unchecked" }],
    pressure: { kind: "unavailable", reason: "unconfigured" },
    output: { capSupport: "unknown", minimumCap: 1 },
    reason: conflict ? "capacity-conflict" : outputError ? "output-floor" : "capacity-unknown",
  }))
  const { bridge } = connection(vi.fn().mockResolvedValue(state))
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  expect(trigger().textContent).toBe("—")
  fireEvent.click(trigger())
  const dialog = screen.getByRole("dialog")
  expect(within(dialog).getByText("49,000 Token")).toBeTruthy()
  expect(within(dialog).queryByText("模型上下文視窗")).toBeNull()
  expect(within(dialog).queryByRole("progressbar")).toBeNull()
  expect(within(dialog).queryByText(/\d+\.\d+%/)).toBeNull()
})

it("keeps known v2 overflow and provider recovery visible alongside the historical number", async () => {
  const state = contextStateFromObservation(observation({
    freshness: "stale", recoveryRequired: true, fullByProvider: true, disposition: "reduce", reason: "input-overflow",
    dimensions: [{ dimension: "input", state: "fail", actual: 49000, limit: 40000 }],
    pressure: { kind: "known", basis: "input-only", input: 49000, inputBudget: 40000, trigger: 38000,
      target: 36000, hardFits: false, softNeeded: true, targetReady: false },
  }))
  const { bridge } = connection(vi.fn().mockResolvedValue(state))
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  expect(trigger().textContent).toBe("122.5%")
  expect(trigger().getAttribute("title")).toContain("估算輸入 / 可用輸入預算")
  fireEvent.click(trigger())
  const dialog = screen.getByRole("dialog")
  expect(within(dialog).getByText("49,000 / 40,000 (122.5%)")).toBeTruthy()
  expect(within(dialog).getByRole("progressbar", { name: "估算輸入 / 可用輸入預算" }).getAttribute("max")).toBe("40000")
  expect(within(dialog).getByText("供應商拒絕了目前上下文，需先壓縮或更換模型。")).toBeTruthy()
  expect(within(dialog).getByText("上次請求估算")).toBeTruthy()
  expect(within(dialog).getByRole("button", { name: "刷新狀態" })).toBeTruthy()
})

it.each([
  ["unavailable", { kind: "unavailable", reason: "No model context window" }],
  ["unknown", { kind: "unknown" }],
  ["missing", undefined],
  ["null", null],
  ["zero capacity", ready(0, 0)],
  ["negative capacity", ready(0, -100)],
  ["negative usage", ready(-1)],
  ["nonfinite usage", ready(Number.NaN)],
  ["nonfinite capacity", ready(10, Number.POSITIVE_INFINITY)],
  ["missing usage", { kind: "ready", contextWindow: 100 }],
])("shows an em dash for %s rather than reporting zero usage", async (_name, response) => {
  const { bridge } = connection(vi.fn().mockResolvedValue(response))
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  expect(trigger().textContent).toBe("—")
  fireEvent.click(trigger())
  expect(screen.queryByRole("progressbar")).toBeNull()
  expect(screen.queryByText("讀取上下文容量中…")).toBeNull()
  expect(screen.queryByText(/0\.0%/)).toBeNull()
})

it.each([
  [0, 100, "0.0%"],
  [1, 100000, "<0.1%"],
  [Number.MIN_VALUE, 100000, "<0.1%"],
  [120, 100, "120.0%"],
])("formats a known estimate of %s / %s as %s", async (used, capacity, reading) => {
  const { bridge } = connection(vi.fn().mockResolvedValue(ready(used, capacity)))
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  expect(trigger().textContent).toBe(reading)
})

it("keeps a failed estimate explicit and retries from the popup", async () => {
  const request = vi.fn().mockRejectedValueOnce(new Error("Meter unavailable")).mockResolvedValueOnce(ready(23))
  const { bridge } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  expect(trigger().textContent).toBe("—")
  fireEvent.click(trigger())
  expect(screen.getByRole("alert").textContent).toBe("Meter unavailable")
  fireEvent.click(screen.getByRole("button", { name: "刷新狀態" }))
  await flush()
  expect(trigger().textContent).toBe("23.0%")
  expect(screen.queryByRole("alert")).toBeNull()
  expect(request).toHaveBeenCalledTimes(2)
})

it("preserves the reason and allows retry when the estimate is unavailable", async () => {
  const request = vi.fn().mockResolvedValueOnce({ kind: "unavailable", reason: "No configured model" }).mockResolvedValueOnce(ready(10))
  const { bridge } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  fireEvent.click(trigger())
  expect(screen.getByText("No configured model")).toBeTruthy()
  fireEvent.click(screen.getByRole("button", { name: "刷新狀態" }))
  await flush()
  expect(trigger().textContent).toBe("10.0%")
})

it("keeps an empty failure retryable rather than leaving the popup loading forever", async () => {
  const request = vi.fn().mockRejectedValueOnce(new Error("")).mockResolvedValueOnce(ready(23))
  const { bridge } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  fireEvent.click(trigger())
  expect(screen.getByRole("alert").textContent).toBe("無法取得上下文容量。")
  fireEvent.click(screen.getByRole("button", { name: "刷新狀態" }))
  await flush()
  expect(trigger().textContent).toBe("23.0%")
})

it("keeps the previous displayed estimate marked historical when revalidation fails", async () => {
  vi.useFakeTimers()
  const request = vi.fn().mockResolvedValueOnce(ready(50)).mockRejectedValueOnce(new Error("Meter unavailable"))
  const { bridge, emit } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  expect(trigger().textContent).toBe("50.0%")
  act(() => { emit(event({ type: "assistant/message", text: "completed" })) })
  await advance(2000)
  expect(trigger().textContent).toBe("50.0%")
  expect(trigger().getAttribute("title")).toContain("上次請求估算")
  fireEvent.click(trigger())
  expect(screen.getByRole("alert").textContent).toBe("Meter unavailable")
})

it("refreshes durable session activity in a coalesced burst and ignores chunks or other scopes", async () => {
  vi.useFakeTimers()
  const request = vi.fn().mockResolvedValueOnce(ready(10)).mockResolvedValue(ready(20))
  const { bridge, emit } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  await advance(10000)
  expect(request).toHaveBeenCalledTimes(1)
  act(() => {
    emit(event({ type: "user/message", text: "unrelated" }, "other", "s"))
    emit(event({ type: "user/message", text: "unrelated" }, "w", "other"))
    for (let index = 0; index < 100; index++) {
      emit(event({ type: "assistant/chunk", text: "chunk" }))
      emit(event({ type: "reasoning/chunk", text: "chunk", streamId: "r", offset: index, atSeq: 0 }))
    }
  })
  await advance(2000)
  expect(request).toHaveBeenCalledTimes(1)
  act(() => {
    emit(event({ type: "user/message", text: "added" }))
    emit(event({ type: "tool/call", callId: "call", name: "read", args: {} }))
    emit(event({ type: "tool/result", callId: "call", name: "read", output: "result" }))
    emit(event({ type: "assistant/message", text: "completed" }))
    emit({ kind: "sdk/notification", workspaceId: "w", method: "session/status", params: { sessionId: "s", status: "completed" } })
  })
  expect(request).toHaveBeenCalledTimes(1)
  await advance(2000)
  expect(request).toHaveBeenCalledTimes(2)
  expect(trigger().textContent).toBe("20.0%")
  await advance(10000)
  expect(request).toHaveBeenCalledTimes(2)
})

it("coalesces activity received before the mount read into that initial read", async () => {
  vi.useFakeTimers()
  const request = vi.fn().mockResolvedValue(ready(20))
  const { bridge, emit } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  act(() => { emit(event({ type: "user/message", text: "added" })) })
  await flush()
  expect(trigger().textContent).toBe("20.0%")
  await advance(2000)
  expect(request).toHaveBeenCalledTimes(1)
})

it("keeps the last versioned estimate visible during tool traffic and refreshes on a new budget", async () => {
  vi.useFakeTimers()
  const pending = deferred()
  const saved = contextStateFromObservation(observation())
  const request = vi.fn().mockResolvedValueOnce(saved).mockReturnValueOnce(pending.promise)
  const { bridge, emit } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  expect(trigger().textContent).toBe("4.9%")
  for (let index = 0; index < 4; index++) {
    act(() => { emit(event({ type: "tool/result", callId: `call-${index}` })) })
    await advance(1100)
  }
  expect(request).toHaveBeenCalledTimes(1)
  expect(trigger().textContent).toBe("4.9%")
  fireEvent.click(trigger())
  expect(within(screen.getByRole("dialog")).getByText("上次請求估算")).toBeTruthy()
  act(() => { emit(event({ type: "context/budget" })) })
  await advance(1100)
  expect(request).toHaveBeenCalledTimes(2)
  expect(trigger().textContent).toBe("4.9%")
  await act(async () => { pending.resolve(saved) })
  expect(within(screen.getByRole("dialog")).getByText("本次請求估算")).toBeTruthy()
})

it("retains the previous reading until a changed history has been read", async () => {
  vi.useFakeTimers()
  const pending = deferred()
  const saved = contextStateFromObservation(observation())
  const request = vi.fn().mockResolvedValueOnce(saved).mockReturnValueOnce(pending.promise)
  const { bridge, emit } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  act(() => { emit(event({ type: "compaction/reset" })) })
  expect(trigger().textContent).toBe("4.9%")
  await advance(1100)
  expect(trigger().textContent).toBe("4.9%")
  await act(async () => { pending.resolve({ kind: "unavailable", reason: "No saved prepared budget is available" }) })
  expect(trigger().textContent).toBe("—")
})

it("retires superseded pressure and drops a historical placeholder if the rewrite read fails", async () => {
  vi.useFakeTimers()
  const original = contextStateFromObservation(observation({
    freshness: "stale", recoveryRequired: true, fullByProvider: true, disposition: "reduce", reason: "input-overflow",
    dimensions: [{ dimension: "input", state: "fail", actual: 49000, limit: 40000 }],
    pressure: { kind: "known", basis: "input-only", input: 49000, inputBudget: 40000, trigger: 38000,
      target: 36000, hardFits: false, softNeeded: true, targetReady: false },
  }))
  const pending = deferred()
  const request = vi.fn().mockResolvedValueOnce(original).mockReturnValueOnce(pending.promise)
    .mockResolvedValueOnce(contextStateFromObservation(observation()))
  const { bridge, emit } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  fireEvent.click(trigger())
  const dialog = within(screen.getByRole("dialog"))
  const warning = "供應商拒絕了目前上下文，需先壓縮或更換模型。"
  expect(dialog.getByText(warning)).toBeTruthy()

  act(() => { emit(event({ type: "rewind/point", version: 1, targetTurn: 1, anchorSeq: 0, mode: "conversation", fileOps: [] })) })
  expect(trigger().textContent).toBe("122.5%")
  expect(dialog.getByText("上次請求估算")).toBeTruthy()
  expect(dialog.queryByText(warning)).toBeNull()
  expect(dialog.queryByLabelText("已準備的上下文")).toBeNull()
  expect(trigger().classList.contains("context-usage-trigger-warning")).toBe(false)
  await advance(1100)
  expect(request).toHaveBeenCalledTimes(2)

  await act(async () => { pending.reject(new Error("Meter read failed")) })
  expect(trigger().textContent).toBe("—")
  expect(dialog.getByRole("alert").textContent).toBe("Meter read failed")
  fireEvent.click(dialog.getByRole("button", { name: "刷新狀態" }))
  await flush()
  expect(trigger().textContent).toBe("4.9%")
  expect(dialog.queryByText(warning)).toBeNull()
})

it("pauses while hidden and refreshes once after visibility returns or the Gateway recovers", async () => {
  vi.useFakeTimers()
  const read = vi.fn().mockResolvedValue(ready(12))
  const { bridge, emit } = connection(input => input.kind === "window/state" ? Promise.resolve({ visible: true }) : read(input))
  render(<WindowVisibilityProvider bridge={bridge}><ContextUsage bridge={bridge} workspaceId="w" sessionId="s" /></WindowVisibilityProvider>)
  await flush()
  act(() => { emit({ kind: "window/state", visible: false, maximized: false }); emit(event({ type: "context/budget" })) })
  await advance(3000)
  expect(read).toHaveBeenCalledTimes(1)
  expect(trigger().textContent).toBe("12.0%")
  act(() => { emit({ kind: "window/state", visible: true, maximized: false }) })
  await advance(3000)
  expect(read).toHaveBeenCalledTimes(2)
  act(() => {
    emit({ kind: "sdk/idle", method: "sdk/idle", workspaceId: "w", runtimeGeneration: 1 })
    emit(event({ type: "context/usage" }))
    emit({ kind: "sdk/ready", method: "sdk/ready", workspaceId: "w", runtimeGeneration: 1 })
  })
  await advance(3000)
  expect(read).toHaveBeenCalledTimes(2)
  act(() => { emit({ kind: "sdk/ready", method: "sdk/ready", workspaceId: "w", runtimeGeneration: 2 }) })
  await advance(3000)
  expect(read).toHaveBeenCalledTimes(3)
  await advance(5000)
  expect(read).toHaveBeenCalledTimes(3)
})

it.each([
  { type: "compaction/end" },
  { type: "compaction/summary", text: "summary", shadowedSeqs: [0] },
  { type: "compaction/reset", removedSeqs: [0] },
  { type: "compaction/prune", version: 1, pruned: [] },
  { type: "rewind/point", version: 1, targetTurn: 1, anchorSeq: 0, mode: "conversation", fileOps: [] },
])("refreshes changed model context after $type", async (record) => {
  vi.useFakeTimers()
  const request = vi.fn().mockResolvedValueOnce(ready(90)).mockResolvedValueOnce(ready(8))
  const { bridge, emit } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  act(() => { emit(event(record)) })
  await advance(2000)
  expect(trigger().textContent).toBe("8.0%")
  expect(request).toHaveBeenCalledTimes(2)
})

it("bounds requests to one in flight and one follow-up when events arrive during a read", async () => {
  vi.useFakeTimers()
  const first = deferred()
  const second = deferred()
  const request = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  const { bridge, emit } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  fireEvent.click(trigger())
  act(() => { for (let index = 0; index < 100; index++) emit(event({ type: "assistant/message", text: "message" })) })
  await advance(2000)
  expect(request).toHaveBeenCalledTimes(1)
  await act(async () => { first.resolve(ready(10)) })
  await advance(2000)
  expect(request).toHaveBeenCalledTimes(2)
  expect(trigger().textContent).toBe("10.0%")
  await act(async () => { second.resolve(ready(20)) })
  expect(trigger().textContent).toBe("20.0%")
  await advance(10000)
  expect(request).toHaveBeenCalledTimes(2)
})

it.each(["workspace", "session", "bridge"])("ignores a late estimate after the %s scope changes", async (scope) => {
  const first = deferred()
  const second = deferred()
  const request = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
  const original = connection(request)
  const replacement = scope === "bridge" ? connection(request) : original
  const { rerender } = render(<ContextUsage bridge={original.bridge} workspaceId="w" sessionId="s" />)
  await flush()
  const workspaceId = scope === "workspace" ? "other" : "w"
  const sessionId = scope === "session" ? "other" : "s"
  rerender(<ContextUsage bridge={replacement.bridge} workspaceId={workspaceId} sessionId={sessionId} />)
  await act(async () => { first.resolve(ready(91)) })
  expect(trigger().textContent).toBe("—")
  await act(async () => { second.resolve(ready(22)) })
  expect(trigger().textContent).toBe("22.0%")
  expect(request).toHaveBeenNthCalledWith(2, { kind: "session/context", workspaceId, sessionId })
})

it("ignores a late failure from the previous session", async () => {
  const pending = deferred()
  const request = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(ready(22))
  const { bridge } = connection(request)
  const { rerender } = render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  rerender(<ContextUsage bridge={bridge} workspaceId="w" sessionId="next" />)
  await flush()
  await act(async () => { pending.reject(new Error("Old session unavailable")) })
  expect(trigger().textContent).toBe("22.0%")
  fireEvent.click(trigger())
  expect(screen.queryByRole("alert")).toBeNull()
})

it("clears the previous session's visible value while the next estimate loads", async () => {
  const pending = deferred()
  const request = vi.fn().mockResolvedValueOnce(ready(91)).mockReturnValueOnce(pending.promise)
  const { bridge } = connection(request)
  const { rerender } = render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  expect(trigger().textContent).toBe("91.0%")
  rerender(<ContextUsage bridge={bridge} workspaceId="w" sessionId="next" />)
  expect(trigger().textContent).toBe("—")
  await act(async () => { pending.resolve(ready(22)) })
  expect(trigger().textContent).toBe("22.0%")
})

it("coalesces model refresh keys and rejects a read from the old model", async () => {
  vi.useFakeTimers()
  const first = deferred()
  const request = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(ready(25))
  const { bridge } = connection(request)
  const { rerender } = render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" refreshKey="model-a" />)
  await flush()
  rerender(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" refreshKey="model-b" />)
  rerender(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" refreshKey="model-c" />)
  await advance(2000)
  expect(request).toHaveBeenCalledTimes(1)
  await act(async () => { first.resolve(ready(91)) })
  expect(trigger().textContent).toBe("—")
  await advance(2000)
  expect(trigger().textContent).toBe("25.0%")
  expect(request).toHaveBeenCalledTimes(2)
  rerender(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" refreshKey="model-c" />)
  await advance(10000)
  expect(request).toHaveBeenCalledTimes(2)
})

it("invalidates pending estimates when the workspace disconnects", async () => {
  const pending = deferred()
  const request = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(ready(22))
  const { bridge, emit } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  act(() => { emit({ kind: "sdk/disconnected", workspaceId: "w", message: "SDK disconnected" }) })
  await act(async () => { pending.resolve(ready(91)) })
  expect(trigger().textContent).toBe("—")
  fireEvent.click(trigger())
  expect(screen.getByRole("alert").textContent).toBe("SDK disconnected")
  fireEvent.click(screen.getByRole("button", { name: "刷新狀態" }))
  await flush()
  expect(trigger().textContent).toBe("22.0%")
})

it("preserves a disconnect before the initial mount read starts", async () => {
  const request = vi.fn().mockResolvedValue(ready(22))
  const { bridge, emit } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  act(() => { emit({ kind: "sdk/disconnected", workspaceId: "w", message: "SDK disconnected" }) })
  await flush()
  expect(request).not.toHaveBeenCalled()
  expect(trigger().textContent).toBe("—")
  fireEvent.click(trigger())
  expect(screen.getByRole("alert").textContent).toBe("SDK disconnected")
  fireEvent.click(screen.getByRole("button", { name: "刷新狀態" }))
  await flush()
  expect(trigger().textContent).toBe("22.0%")
})

it("keeps a disconnected scope offline across refresh keys and session events until retry", async () => {
  vi.useFakeTimers()
  const request = vi.fn().mockResolvedValueOnce(ready(10)).mockResolvedValueOnce(ready(22)).mockResolvedValue(ready(33))
  const { bridge, emit } = connection(request)
  const { rerender } = render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" refreshKey="busy" />)
  await flush()
  expect(trigger().textContent).toBe("10.0%")
  act(() => { emit({ kind: "sdk/disconnected", workspaceId: "w", message: "Gateway exited" }) })
  rerender(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" refreshKey="idle" />)
  act(() => {
    emit(event({ type: "assistant/message", text: "last buffered message" }))
    emit({ kind: "sdk/notification", workspaceId: "w", method: "session/status", params: { sessionId: "s", status: "failed" } })
  })
  await advance(10000)
  expect(request).toHaveBeenCalledTimes(1)
  expect(trigger().textContent).toBe("—")
  fireEvent.click(trigger())
  expect(screen.getByRole("alert").textContent).toBe("Gateway exited")
  fireEvent.click(screen.getByRole("button", { name: "刷新狀態" }))
  await flush()
  expect(request).toHaveBeenCalledTimes(2)
  expect(trigger().textContent).toBe("22.0%")
  expect(screen.queryByRole("alert")).toBeNull()
  act(() => { emit(event({ type: "assistant/message", text: "completed after retry" })) })
  await advance(2000)
  expect(request).toHaveBeenCalledTimes(3)
  expect(trigger().textContent).toBe("33.0%")
})

it("keeps explicit retry bounded while an invalidated disconnected read is still pending", async () => {
  vi.useFakeTimers()
  const pending = deferred()
  const request = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(ready(22))
  const { bridge, emit } = connection(request)
  const { rerender } = render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" refreshKey="busy" />)
  await flush()
  act(() => { emit({ kind: "sdk/disconnected", workspaceId: "w", message: "Gateway exited" }) })
  rerender(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" refreshKey="idle" />)
  await advance(2000)
  expect(request).toHaveBeenCalledTimes(1)
  fireEvent.click(trigger())
  expect(screen.getByRole("alert").textContent).toBe("Gateway exited")
  fireEvent.click(screen.getByRole("button", { name: "刷新狀態" }))
  await flush()
  expect(request).toHaveBeenCalledTimes(1)
  await act(async () => { pending.resolve(ready(91)) })
  expect(request).toHaveBeenCalledTimes(2)
  expect(trigger().textContent).toBe("22.0%")
  await advance(10000)
  expect(request).toHaveBeenCalledTimes(2)
})

it("removes its event listener and cancels scheduled reads on teardown", async () => {
  vi.useFakeTimers()
  const request = vi.fn().mockResolvedValue(ready(10))
  const { bridge, emit, listeners } = connection(request)
  const { unmount } = render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  act(() => { emit(event({ type: "user/message", text: "added" })) })
  unmount()
  await advance(10000)
  expect(listeners.size).toBe(0)
  expect(request).toHaveBeenCalledTimes(1)
})

it.each(["click", "keyboard"])("moves focus into details on %s activation and returns it on Escape", async (activation) => {
  const { bridge } = connection(vi.fn().mockResolvedValue(ready(12)))
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  const button = trigger()
  button.focus()
  fireEvent.click(button, { detail: activation === "keyboard" ? 0 : 1 })
  const dialog = screen.getByRole("dialog", { name: "上下文容量" })
  expect(document.activeElement).toBe(dialog)
  fireEvent.keyDown(document, { key: "Escape" })
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(document.activeElement).toBe(button)
})

it("opens hover details without stealing editor focus and closes after mouse departure", async () => {
  vi.useFakeTimers()
  const request = vi.fn().mockResolvedValue(ready(12))
  const { bridge } = connection(request)
  render(<><textarea aria-label="Editor" /><ContextUsage bridge={bridge} workspaceId="w" sessionId="s" /></>)
  await flush()
  const editor = screen.getByRole("textbox", { name: "Editor" })
  editor.focus()
  fireEvent.mouseEnter(trigger())
  expect(screen.getByRole("dialog", { name: "上下文容量" })).toBeTruthy()
  expect(trigger().getAttribute("title")).toBeNull()
  expect(screen.getByText("12 / 100 (12.0%)")).toBeTruthy()
  expect(document.activeElement).toBe(editor)
  fireEvent.mouseLeave(trigger())
  await advance(200)
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(trigger().getAttribute("title")).toContain("12.0%")
  expect(document.activeElement).toBe(editor)
  expect(request).toHaveBeenCalledTimes(1)
})

it("supports pointer hover without changing keyboard focus", async () => {
  vi.useFakeTimers()
  const { bridge } = connection(vi.fn().mockResolvedValue(ready(12)))
  render(<><textarea aria-label="Editor" /><ContextUsage bridge={bridge} workspaceId="w" sessionId="s" /></>)
  await flush()
  const editor = screen.getByRole("textbox", { name: "Editor" })
  editor.focus()
  fireEvent.pointerEnter(trigger(), { pointerType: "mouse" })
  expect(screen.getByRole("dialog", { name: "上下文容量" })).toBeTruthy()
  expect(document.activeElement).toBe(editor)
  fireEvent.pointerLeave(trigger(), { pointerType: "mouse" })
  await advance(200)
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("allows crossing into the hover popup to cancel dismissal and use Retry", async () => {
  vi.useFakeTimers()
  const request = vi.fn().mockRejectedValueOnce(new Error("Meter unavailable")).mockResolvedValueOnce(ready(22))
  const { bridge } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  fireEvent.mouseEnter(trigger())
  const dialog = screen.getByRole("dialog", { name: "上下文容量" })
  expect(screen.getByRole("alert").textContent).toBe("Meter unavailable")
  fireEvent.mouseLeave(trigger())
  await advance(50)
  expect(screen.getByRole("dialog")).toBe(dialog)
  fireEvent.mouseEnter(dialog)
  await advance(200)
  expect(screen.getByRole("dialog")).toBe(dialog)
  fireEvent.click(screen.getByRole("button", { name: "刷新狀態" }))
  await flush()
  expect(screen.getByText("22 / 100 (22.0%)")).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(2)
  fireEvent.mouseLeave(dialog)
  await advance(200)
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("upgrades a hover preview on click and keeps explicit click toggling", async () => {
  const { bridge } = connection(vi.fn().mockResolvedValue(ready(12)))
  render(<><textarea aria-label="Editor" /><ContextUsage bridge={bridge} workspaceId="w" sessionId="s" /></>)
  await flush()
  screen.getByRole("textbox", { name: "Editor" }).focus()
  fireEvent.mouseEnter(trigger())
  const dialog = screen.getByRole("dialog", { name: "上下文容量" })
  fireEvent.click(trigger())
  expect(screen.getByRole("dialog")).toBe(dialog)
  expect(document.activeElement).toBe(dialog)
  fireEvent.click(trigger())
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(document.activeElement).toBe(trigger())
})

it("dismisses a passive hover preview with Escape while preserving editor focus", async () => {
  const { bridge } = connection(vi.fn().mockResolvedValue(ready(12)))
  render(<><textarea aria-label="Editor" /><ContextUsage bridge={bridge} workspaceId="w" sessionId="s" /></>)
  await flush()
  const editor = screen.getByRole("textbox", { name: "Editor" })
  editor.focus()
  fireEvent.mouseEnter(trigger())
  expect(screen.getByRole("dialog")).toBeTruthy()
  fireEvent.keyDown(document, { key: "Escape" })
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(document.activeElement).toBe(editor)
})

it("does not request another estimate for repeated hover previews", async () => {
  vi.useFakeTimers()
  const request = vi.fn().mockResolvedValue(ready(12))
  const { bridge } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  for (let index = 0; index < 5; index++) {
    fireEvent.mouseEnter(trigger())
    expect(screen.getByRole("dialog")).toBeTruthy()
    fireEvent.mouseLeave(trigger())
    await advance(200)
    expect(screen.queryByRole("dialog")).toBeNull()
  }
  expect(request).toHaveBeenCalledTimes(1)
})

it.each(["workspace", "session", "bridge"])("resets hover details and old dismissal timers when the %s scope changes", async (scope) => {
  vi.useFakeTimers()
  const request = vi.fn().mockResolvedValue(ready(12))
  const original = connection(request)
  const replacement = scope === "bridge" ? connection(request) : original
  const { rerender } = render(<ContextUsage bridge={original.bridge} workspaceId="w" sessionId="s" />)
  await flush()
  fireEvent.mouseEnter(trigger())
  expect(screen.getByRole("dialog")).toBeTruthy()
  fireEvent.mouseLeave(trigger())
  rerender(<ContextUsage bridge={replacement.bridge} workspaceId={scope === "workspace" ? "other" : "w"} sessionId={scope === "session" ? "other" : "s"} />)
  expect(screen.queryByRole("dialog")).toBeNull()
  fireEvent.mouseEnter(trigger())
  await advance(200)
  expect(screen.getByRole("dialog")).toBeTruthy()
  expect(vi.getTimerCount()).toBe(0)
  expect(request).toHaveBeenCalledTimes(2)
})

it("cancels hover dismissal timers on unmount", async () => {
  vi.useFakeTimers()
  const { bridge } = connection(vi.fn().mockResolvedValue(ready(12)))
  const { unmount } = render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  fireEvent.mouseEnter(trigger())
  expect(screen.getByRole("dialog")).toBeTruthy()
  fireEvent.mouseLeave(trigger())
  expect(vi.getTimerCount()).toBe(1)
  unmount()
  expect(vi.getTimerCount()).toBe(0)
  await advance(200)
  expect(screen.queryByRole("dialog")).toBeNull()
})

it("returns focus on Escape after explicit Retry replaces the focused popup button", async () => {
  const request = vi.fn().mockRejectedValueOnce(new Error("Meter unavailable")).mockResolvedValueOnce(ready(22))
  const { bridge } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  fireEvent.click(trigger(), { detail: 0 })
  const retry = screen.getByRole("button", { name: "刷新狀態" })
  retry.focus()
  fireEvent.click(retry)
  await flush()
  expect(screen.getByRole("dialog")).toBeTruthy()
  fireEvent.keyDown(document, { key: "Escape" })
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(document.activeElement).toBe(trigger())
})

it("returns focus on pointer departure after explicit Retry removes the focused button", async () => {
  vi.useFakeTimers()
  const request = vi.fn().mockRejectedValueOnce(new Error("Meter unavailable")).mockResolvedValueOnce(ready(22))
  const { bridge } = connection(request)
  render(<ContextUsage bridge={bridge} workspaceId="w" sessionId="s" />)
  await flush()
  fireEvent.click(trigger(), { detail: 0 })
  const dialog = screen.getByRole("dialog")
  const retry = screen.getByRole("button", { name: "刷新狀態" })
  retry.focus()
  fireEvent.click(retry)
  await flush()
  expect(document.activeElement).toBe(document.body)
  fireEvent.mouseLeave(dialog)
  await advance(200)
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(document.activeElement).toBe(trigger())
})

it("preserves intentional external focus when pointer departure closes explicit details", async () => {
  vi.useFakeTimers()
  const { bridge } = connection(vi.fn().mockResolvedValue(ready(22)))
  render(<><textarea aria-label="Editor" /><ContextUsage bridge={bridge} workspaceId="w" sessionId="s" /></>)
  await flush()
  fireEvent.click(trigger(), { detail: 0 })
  const dialog = screen.getByRole("dialog")
  const editor = screen.getByRole("textbox", { name: "Editor" })
  editor.focus()
  fireEvent.mouseLeave(dialog)
  await advance(200)
  expect(screen.queryByRole("dialog")).toBeNull()
  expect(document.activeElement).toBe(editor)
})
