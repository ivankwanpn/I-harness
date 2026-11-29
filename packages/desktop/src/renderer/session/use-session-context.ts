import { useEffect, useMemo, useRef, useState } from "react"
import { readSessionContextState, type SessionContextState } from "@i-harness/sdk/context"
import type { DesktopBridge } from "../../shared/bridge.ts"
import { useWindowVisibility } from "../window-visibility.tsx"

const refreshDelay = 250
const refreshInterval = 1000
const contextEvents = new Set(["turn/end", "compaction/end", "context/budget", "context/usage", "context/recovery"])
const legacyEvents = new Set(["user/message", "assistant/message", "tool/call", "tool/result", "step/end"])
const settledStatuses = new Set(["completed", "error", "cancelled", "idle", "failed", "canceled"])
const historyRewrites = new Set(["compaction/summary", "compaction/replacement", "compaction/reset", "compaction/prune", "rewind/point"])
type Estimate = { owner: object; refreshKey?: string; state?: SessionContextState; error?: string; loading: boolean; stale?: true; previousProjection?: true }
type RefreshControl = { key?: string; setKey(key: string | undefined): void; setVisible(visible: boolean): void; retry(): void }

export function useSessionContext(bridge: DesktopBridge, workspaceId?: string, sessionId?: string, refreshKey?: string) {
  const refresh = useRef<RefreshControl | undefined>(undefined)
  const visible = useWindowVisibility()
  const latestVisibility = useRef(visible)
  latestVisibility.current = visible
  const latestKey = useRef(refreshKey)
  latestKey.current = refreshKey
  const [estimate, setEstimate] = useState<Estimate>()
  const owner = useMemo(() => ({ bridge, workspaceId, sessionId }), [bridge, workspaceId, sessionId])
  useEffect(() => {
    const { bridge, workspaceId, sessionId } = owner
    if (!workspaceId || !sessionId) { setEstimate(undefined); return }
    let active = true
    let running = false
    let dirty = false
    let immediate = false
    let revision = 0
    let historyVersion = 0
    let rewritePending = false
    let lastStarted = 0
    let shown = latestVisibility.current
    let pause: { generation?: number; error?: string } | undefined
    let generation: number | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let accepted: SessionContextState | undefined
    let fingerprint: string | undefined
    function cancelTimer() { clearTimeout(timer); timer = undefined }
    const control: RefreshControl = {
      key: latestKey.current,
      setKey(key) {
        if (!active || key === control.key) return
        control.key = key
        revision++
        accepted = undefined; fingerprint = undefined
        rewritePending = false
        setEstimate({ owner, refreshKey: key, error: pause?.error, loading: !pause })
        schedule()
      },
      setVisible(next) {
        if (shown === next) return
        shown = next
        if (next) schedule()
        else cancelTimer()
      },
      retry() {
        if (!active || !shown) return
        pause = undefined
        revision++
        setEstimate(previous => previous?.owner === owner && previous.refreshKey === control.key
          ? { ...previous, loading: true } : { owner, refreshKey: control.key, loading: true })
        schedule(true)
      },
    }
    const read = async () => {
      if (!active || !shown || pause || running) return
      cancelTimer()
      running = true; dirty = false; immediate = false; lastStarted = Date.now()
      const ticket = revision
      const observedHistory = historyVersion
      const key = control.key
      const scope = { owner, refreshKey: key }
      try {
        const value = await bridge.request({ kind: "session/context", workspaceId, sessionId })
        if (!active || ticket !== revision) return
        const result = readSessionContextState(value, sessionId)
        const next = JSON.stringify(result)
        if (fingerprint !== next) { accepted = result; fingerprint = next }
        const state = accepted
        const stale = observedHistory !== historyVersion ? true : undefined
        rewritePending = false
        setEstimate(previous => previous?.owner === owner && previous.refreshKey === key &&
          previous.state === state && !previous.loading && !previous.error && !previous.previousProjection && previous.stale === stale
            ? previous : { ...scope, state, stale, loading: false })
      } catch (reason) {
        if (!active || ticket !== revision) return
        const error = reason instanceof Error ? reason.message : String(reason)
        if (rewritePending) {
          accepted = undefined; fingerprint = undefined
          setEstimate({ ...scope, error, loading: false })
          return
        }
        setEstimate(previous => previous?.owner === owner && previous.refreshKey === key
          ? previous.error === error && !previous.loading ? previous
            : { ...previous, error, stale: previous.state ? true : undefined, loading: false }
          : { ...scope, error, loading: false })
      } finally {
        running = false
        if (active && dirty) schedule()
      }
    }
    function schedule(urgent = false) {
      if (!active || !shown || pause) return
      dirty = true; immediate ||= urgent
      if (running) return
      if (immediate) { cancelTimer(); void read(); return }
      if (timer !== undefined) return
      timer = setTimeout(() => { timer = undefined; void read() }, Math.max(refreshDelay, refreshInterval - (Date.now() - lastStarted)))
    }
    refresh.current = control
    const mountRevision = revision
    const unsubscribe = bridge.onEvent(message => {
      if (!active || !("workspaceId" in message) || message.workspaceId !== workspaceId) return
      if (message.kind === "sdk/ready") {
        if (generation !== undefined && message.runtimeGeneration < generation ||
          pause?.generation !== undefined && message.runtimeGeneration <= pause.generation) return
        generation = message.runtimeGeneration
        if (pause) { pause = undefined; schedule() }
        return
      }
      if (message.kind === "sdk/disconnected" || message.kind === "sdk/idle") {
        const closingGeneration = message.kind === "sdk/idle" ? message.runtimeGeneration : message.close?.generation
        if (closingGeneration !== undefined && generation !== undefined && closingGeneration < generation) return
        pause = { generation: closingGeneration, error: message.kind === "sdk/disconnected" ? message.message : undefined }
        revision++; dirty = false; immediate = false
        cancelTimer()
        if (pause.error) {
          accepted = undefined; fingerprint = undefined
          rewritePending = false
          setEstimate({ owner, refreshKey: control.key, error: pause.error, loading: false })
        }
        return
      }
      if (pause || message.kind !== "sdk/notification") return
      const params = message.params as { sessionId?: unknown; status?: unknown; event?: { type?: unknown } } | undefined
      if (params?.sessionId !== sessionId) return
      if (message.method === "session/status" && typeof params.status === "string" && settledStatuses.has(params.status)) schedule()
      if (message.method === "session/event" && typeof params.event?.type === "string") {
        const type = params.event.type
        const legacy = !accepted || accepted.kind === "ready" && !accepted.snapshot && !accepted.observation
        if (historyRewrites.has(type)) {
          revision++
          rewritePending = true
          markPrevious(true)
          schedule()
        } else if (contextEvents.has(type) || legacy && legacyEvents.has(type)) schedule()
        else if (type === "user/message" || type === "assistant/message" || type === "tool/result") markPrevious()
      }
    })
    function markPrevious(rewrite = false) {
      historyVersion++
      setEstimate(previous => {
        if (previous?.owner !== owner || previous.refreshKey !== control.key || !previous.state) return previous
        if (rewrite) return { ...previous, stale: true, previousProjection: true, error: undefined }
        return previous.stale ? previous : { ...previous, stale: true }
      })
    }
    // StrictMode tears down its first effect before this read; a disconnect or
    // model change can also invalidate the mount request before it starts.
    void Promise.resolve().then(() => { if (revision === mountRevision) return read() })
    return () => { active = false; cancelTimer(); unsubscribe(); if (refresh.current === control) refresh.current = undefined }
  }, [owner])
  useEffect(() => {
    refresh.current?.setKey(refreshKey)
    refresh.current?.setVisible(visible)
  }, [owner, refreshKey, visible])
  const current = estimate?.owner === owner && estimate.refreshKey === refreshKey ? estimate : undefined
  return useMemo(() => ({ current, retry: () => refresh.current?.retry() }), [current, owner])
}
