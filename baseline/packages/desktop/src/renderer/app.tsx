import { safeCompactionBlockedReason } from "@i-harness/desktop-gateway/src/context-diagnostics.ts"
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { captureSessionSubmission, consumeSessionSubmission, ComposerPreparationError, retireSessionDraft, type ComposerProps } from "./session/Composer.tsx"
import type { HistorySelection } from "./session/SessionSearch.tsx"
import type { HistoryRequest } from "./session/SessionHistoryView.tsx"
import type { ProjectFilesRequest } from "@i-harness/desktop-gateway/src/project-files.ts"
import type { ExternalFileTarget, ProjectFileTarget } from "./session/file-navigation.ts"
import type {
  AgentTaskView,
  HistoryRange,
  SessionDashboardResult,
  SessionModelState,
  SessionModelSelection,
  SessionQueueItem,
  SessionExecutionStateNotification,
  StartNewTurnInputResult, ResendInputResult,
} from "@i-harness/sdk"
import type { SandboxState } from "../main/sdk-runtime.ts"
import type { WorkspaceEntry } from "../main/workspaces.ts"
import type { ProjectEntry } from "../main/projects.ts"
import type { DesktopBridge, DesktopEvent, DesktopSessionDashboard, NotificationOpenTarget } from "../shared/bridge.ts"
import type { DesktopWorkStateView } from "@i-harness/desktop-gateway/src/work-state.ts"
import {
  applyHistory,
  applyNotification,
  emptyEventWindow,
  createHistoryPreviewCache,
  RECENT_HISTORY_LIMIT,
  markDisconnected,
  isAssistantPreview,
  updateAssistantPreview,
  MAX_RETAINED_EVENTS,
  MAX_RETAINED_LIVE,
  type AssistantPreview,
  type EventWindow,
  type WireEvent,
} from "./session/event-window.ts"
import { loadHistory, loadRecentHistory, requiresHistoryTailProbe, type HistoryPageRequest } from "./session/history.ts"
import { useHistoryScroll } from "./session/use-history-scroll.ts"
import type { InteractionReply } from "./interaction/PendingPanel.tsx"
import type { ReviewChanges, ReviewText } from "./review/ReviewPane.tsx"
import { pendingForSession, type PendingInteraction } from "./interaction/pending.ts"
import { usePendingInteractions } from "./interaction/use-pending-interactions.ts"
import { affectsSessionDashboard, affectsSessionQueue, affectsSessionTasks, classifyNotification } from "./session/notifications.ts"
import { createLiveTimelineProjection } from "./session/live-timeline.ts"
import { inputLifecycle, observeInputSettlements, reconcileInputQueue, resumableInputIds, type InputSettlements } from "./session/queue-view.ts"
import { sendGate } from "./session/send-gate.ts"
import { createWorkspaceConnections } from "./session/workspace-connections.ts"
import { Workbench } from "./shell/Workbench.tsx"
import type { SessionAction } from "./shell/SessionActions.tsx"
import { operationKey, useSessionOperation } from "./session/use-session-operation.ts"
import { useLocale, useText } from "./design/i18n.ts"
import { useUiStore } from "./shell/ui-store.ts"
import { createRefreshScheduler } from "./session/refresh-scheduler.ts"
import { RuntimeFeedback } from "./session/RuntimeFeedback.tsx"
import { createForkOperationController, createForkCallbackAdapters } from './session/fork-operation.ts'

const HISTORY_MAX_PAGES = 40
const LAST_WORKSPACE = "ih:last-workspace"
const EMPTY_WORKSPACES: WorkspaceEntry[] = []

interface CatalogSnapshot<T> { rows: T[]; version: number }

function changesSessionDashboard(action: SessionAction): boolean {
  return action === "rename" || action === "archive" || action === "restore"
}

function projectWorkspace(project: ProjectEntry, workspaces: readonly WorkspaceEntry[]): string | undefined {
  return [project.primaryWorkspaceId, ...project.workspaceIds].find(id => id !== undefined && project.workspaceIds.includes(id) && workspaces.some(workspace => workspace.id === id))
}

function startupWorkspace(workspaces: WorkspaceEntry[], projects: ProjectEntry[]): { workspaceId?: string; projectId?: string } {
  try {
    const saved = JSON.parse(localStorage.getItem(LAST_WORKSPACE) ?? "null") as { workspaceId?: unknown; projectId?: unknown } | null
    const workspace = workspaces.find(row => row.id === saved?.workspaceId)
    if (workspace) {
      const project = projects.find(row => row.id === saved?.projectId
        && (row.workspaceIds.includes(workspace.id) || workspace.worktree?.projectId === row.id))
      return { workspaceId: workspace.id, projectId: project?.id }
    }
  } catch { /* A damaged or disabled preference still permits normal startup. */ }
  for (const project of projects) {
    const workspaceId = projectWorkspace(project, workspaces)
    if (workspaceId) {
      // A shared folder does not identify a project unless the user chose one.
      const shared = projects.some(row => row.id !== project.id && row.workspaceIds.includes(workspaceId))
      return { workspaceId, projectId: shared ? undefined : project.id }
    }
  }
  return { workspaceId: workspaces[0]?.id }
}

/** The renderer data layer: it owns the bridge, selection and refresh rules;
 * the workbench below renders exactly what it is told. */
interface PendingEcho { scope: string; token: string; text: string; inputId?: string }

function pendingEchoes(rows: PendingEcho[], scope: string, events: readonly WireEvent[], settled: InputSettlements): PendingEcho[] {
  if (!rows.length) return rows
  const admissions = new Map<string, string>()
  for (const event of events) {
    if (event.type === "agent/input/admitted" && event.clientToken) admissions.set(event.clientToken, event.inputId)
  }
  const remaining: PendingEcho[] = []
  for (const row of rows) {
    const inputId = row.inputId ?? admissions.get(row.token)
    if (row.scope !== scope || (inputId && settled.has(inputId))) continue
    remaining.push(inputId && !row.inputId ? { ...row, inputId } : row)
  }
  return remaining.length === rows.length && remaining.every((row, i) => row === rows[i]) ? rows : remaining
}

export function App({ bridge }: { bridge: DesktopBridge }) {
  const t = useText()
  const locale = useLocale((state) => state.locale)
  const providerRevision = useUiStore((state) => state.providerRevision)
  useEffect(() => {
    void bridge.request({ kind: "desktop/local/configure", locale }).catch(() => undefined)
  }, [bridge, locale])
  const textRef = useRef(t)
  textRef.current = t
  const workStateSupported = useRef(false)
  const [workspaceCatalog, setWorkspaceCatalog] = useState<CatalogSnapshot<WorkspaceEntry>>()
  const workspaces = workspaceCatalog?.rows ?? EMPTY_WORKSPACES
  const [workspaceCatalogError, setWorkspaceCatalogError] = useState<string>()
  const selectedWorkspaceId = useUiStore((state) => state.selectedWorkspaceId)
  const selectedSessionId = useUiStore((state) => state.selectedSessionId)
  const setSelectedWorkspaceId = useUiStore((state) => state.setSelectedWorkspaceId)
  const setSelectedSessionId = useUiStore((state) => state.setSelectedSessionId)
  const [dashboard, setDashboard] = useState<SessionDashboardResult>()
  const [projectCatalog, setProjectCatalog] = useState<CatalogSnapshot<ProjectEntry>>()
  const projects = projectCatalog?.rows
  const [projectError, setProjectError] = useState<string>()
  const [selectedProjectId, setSelectedProjectId] = useState<string>()
  const [projectBinding, setProjectBinding] = useState<{ workspaceId: string; sessionId: string; projectId?: string; error?: string }>()
  const [capabilitySnapshot, setCapabilitySnapshot] = useState<{ workspaceId: string; value: Record<string, string[]> }>()
  const capabilitiesReady = selectedWorkspaceId !== undefined && capabilitySnapshot?.workspaceId === selectedWorkspaceId
  const capabilities = capabilitiesReady ? capabilitySnapshot.value : {}
  const inputCapabilities = capabilities["desktop-input"]
  const usesDurableInput = inputCapabilities?.includes("1") === true
  const supportsInputStop = usesDurableInput && inputCapabilities.includes("stop-running")
  const compactCapabilities = capabilities["desktop-compaction"]
  const supportsCompactStop = compactCapabilities?.includes("1") === true && compactCapabilities.includes("cancel-operation")
  const checksProjectOnAdmission = usesDurableInput && inputCapabilities.includes("project-checked")
  const durableInputSupported = useRef(false)
  durableInputSupported.current = usesDurableInput
  workStateSupported.current = capabilities["desktop-work-state"]?.includes("1") === true
  const [sandbox, setSandbox] = useState<SandboxState>()
  const [error, setError] = useState<string>()
  const [notificationUnavailable, setNotificationUnavailable] = useState(false)
  const [eventWindow, setEventWindow] = useState<EventWindow>(() => emptyEventWindow())
  const [windowKey, setWindowKey] = useState<string>()
  const [historyLoading, setHistoryLoading] = useState(false)
  const eventWindowCache = useMemo(createHistoryPreviewCache, [bridge])
  const resendTokens = useRef(new Map<string, string>())
  const assistantPreviews = useRef(new Map<string, AssistantPreview>())
  const [optimistic, setOptimistic] = useState<PendingEcho[]>([])
  const [model, setModel] = useState<SessionModelState>()
  const [tasks, setTasks] = useState<AgentTaskView[]>()
  const [taskError, setTaskError] = useState<string>()
  const [queueError, setQueueError] = useState<string>()
  const [taskActionFailure, setTaskActionFailure] = useState<{ scope: { workspaceId?: string; sessionId?: string }; message: string }>()
  const [historyError, setHistoryError] = useState<string>()
  const [historyCount, setHistoryCount] = useState<number>()
  const [workStateResult, setWorkStateResult] = useState<{ scope: { workspaceId?: string; sessionId?: string }; view: DesktopWorkStateView }>()
  const [workStateFailure, setWorkStateFailure] = useState<{ scope: { workspaceId?: string; sessionId?: string }; message: string }>()
  const [running, setRunning] = useState(false)
  const runningRevision = useRef(0)
  const executionRevision = useRef<number | undefined>(undefined)
  const operations = useSessionOperation(bridge, durableInputSupported.current)
  const operation = selectedWorkspaceId && selectedSessionId ? operations.states[operationKey(selectedWorkspaceId, selectedSessionId)] : undefined
  const sending = operation?.busy === true && operation.kind !== "model"
  const workspaceConnections = useMemo(createWorkspaceConnections, [bridge])
  const connections = useSyncExternalStore(workspaceConnections.subscribe, workspaceConnections.snapshot)
  const connection = (selectedWorkspaceId ? connections.get(selectedWorkspaceId)?.phase : undefined) ?? "connecting"
  const selectedWorkspaceEvents = useRef<((event: DesktopEvent) => void) | undefined>(undefined)
  const interactions = usePendingInteractions(bridge, selectedWorkspaceId)
  const pending = interactions.pending
  const [reviewError, setReviewError] = useState<string>()
  const [reviewSelected, setReviewSelected] = useState<{ path: string; mode: "diff" | "preview" }>()
  const [reviewDiff, setReviewDiff] = useState<ReviewText>()
  const [reviewPreview, setReviewPreview] = useState<ReviewText>()
  const [historyTarget, setHistoryTarget] = useState<HistorySelection>()
  const [projectOpenFile, setProjectOpenFile] = useState<ProjectFileTarget>()
  const [externalOpenFile, setExternalOpenFile] = useState<ExternalFileTarget>()
  useEffect(() => { setProjectOpenFile(undefined); setExternalOpenFile(undefined) }, [selectedWorkspaceId, selectedSessionId, selectedProjectId])
  const projectFileRequest = useCallback((request: ProjectFilesRequest) => bridge.request(request), [bridge])
  const historyRequest = useCallback((request: HistoryRequest) => bridge.request(request) as Promise<HistoryRange>, [bridge])
  useEffect(() => {
    if (historyTarget && (historyTarget.workspaceId !== selectedWorkspaceId || historyTarget.sessionId !== selectedSessionId)) setHistoryTarget(undefined)
  }, [selectedWorkspaceId, selectedSessionId, historyTarget])
  const [retryNonce, setRetryNonce] = useState(0)
  const cursorRef = useRef(0)
  const selection = useRef({ workspaceId: selectedWorkspaceId, sessionId: selectedSessionId })
  const restoredSelections = useRef(new Map<string, { workspaceId: string | undefined; sessionId: string | undefined }>())
  if (selection.current.workspaceId !== selectedWorkspaceId || selection.current.sessionId !== selectedSessionId) {
    selection.current = { workspaceId: selectedWorkspaceId, sessionId: selectedSessionId }
    executionRevision.current = undefined
  }
  const [queueSnapshot, setQueueSnapshot] = useState<{ scope: typeof selection.current; items: SessionQueueItem[]; resumable: boolean }>()
  const currentQueue = queueSnapshot?.scope === selection.current ? queueSnapshot : undefined
  const [settledInputs, setSettledInputs] = useState<{ scope: typeof selection.current; entries: InputSettlements }>()
  const reviewRequest = useRef(0)
  const navigationVersion = useRef(0)
  const startupNavigation = useRef<number | undefined>(navigationVersion.current)
  const historySurfaceRevision = useRef(0)
  useEffect(() => {
    const unsubscribe = useUiStore.subscribe((current, previous) => {
      if (current.surface !== previous.surface) historySurfaceRevision.current++
    })
    return () => { historySurfaceRevision.current++; unsubscribe() }
  }, [])
  const selectSessionInWorkspace = useCallback((workspaceId: string, sessionId: string, projectId?: string) => {
    navigationVersion.current++
    setHistoryTarget(undefined)
    if (workspaceId !== selection.current.workspaceId) setDashboard(undefined)
    setSelectedProjectId(projectId)
    setSelectedWorkspaceId(workspaceId); setSelectedSessionId(sessionId)
  }, [setSelectedWorkspaceId, setSelectedSessionId])
  const openNotification = useCallback(async ({ workspaceId, sessionId, id }: NotificationOpenTarget, signal?: AbortSignal) => {
    if (signal?.aborted) return
    setNotificationUnavailable(false)
    const version = ++navigationVersion.current
    const surface = historySurfaceRevision.current
    const current = () => !signal?.aborted && version === navigationVersion.current && historySurfaceRevision.current === surface
    try {
      const target = await bridge.request({ kind: "desktop/notifications/target", workspaceId, sessionId }) as { workspaceId: string; sessionId: string; projectId?: string } | undefined
      if (!current()) return
      if (target?.workspaceId !== workspaceId || target.sessionId !== sessionId) throw new Error("Invalid notification target")
      selectSessionInWorkspace(workspaceId, sessionId, target.projectId)
      useUiStore.getState().setSurface("conversation")
      void bridge.request({ kind: "desktop/notifications/read", id }).catch(() => {})
    } catch (error) {
      if (!current()) return
      if (signal) throw error
      setNotificationUnavailable(true)
    }
  }, [bridge, selectSessionInWorkspace])
  useEffect(() => {
    const off = bridge.onEvent(event => {
      if (event.kind === "notifications/open") void openNotification(event)
    })
    return () => { historySurfaceRevision.current++; off() }
  }, [bridge, openNotification])
  const modelRequest = useRef(0)
  const dashboardRequest = useRef(0)
  const dashboardApplied = useRef(0)
  const reconciledWorkspaces = useRef(new Set<string>())
  const tasksRequest = useRef(0)
  const queueRequest = useRef(0)
  const workStateRequest = useRef(0)
  const workspaceSelection = useRef({ workspaceId: selectedWorkspaceId })
  if (workspaceSelection.current.workspaceId !== selectedWorkspaceId) workspaceSelection.current = { workspaceId: selectedWorkspaceId }
  const disconnected = useRef<typeof workspaceSelection.current | undefined>(undefined)
  // Invalidate reads when the selected transport closes, including standby.
  const disconnectRevision = useRef(0)
  // The project tree can reuse the selected workspace's original opening list.
  const openingDashboard = useRef<{
    bridge: DesktopBridge
    workspace: typeof workspaceSelection.current
    generation: number
    request: number
    result: Promise<unknown>
  } | undefined>(undefined)
  const readOpeningDashboard = useCallback((workspaceId: string) => {
    const opening = openingDashboard.current
    if (opening?.bridge === bridge && opening.workspace === workspaceSelection.current && opening.workspace.workspaceId === workspaceId
      && opening.generation === disconnectRevision.current && opening.request === dashboardRequest.current) return opening.result
  }, [bridge])

  useEffect(() => {
    cursorRef.current = eventWindow.cursor
  }, [eventWindow.cursor])

  const workspaceCatalogVersion = useRef(0)
  const projectCatalogVersion = useRef(0)
  const refreshWorkspaces = useCallback(async () => {
    const version = ++workspaceCatalogVersion.current
    try {
      const value = await bridge.request({ kind: "workspace/list" })
      if (!Array.isArray(value)) throw new Error("Invalid workspace catalog")
      if (version === workspaceCatalogVersion.current) {
        setWorkspaceCatalog({ rows: value as WorkspaceEntry[], version })
        setWorkspaceCatalogError(undefined)
      }
    } catch (error) {
      if (version === workspaceCatalogVersion.current) setWorkspaceCatalogError(error instanceof Error ? error.message : String(error))
      throw error
    }
  }, [bridge])

  const refreshProjects = useCallback(async () => {
    const version = ++projectCatalogVersion.current
    try {
      const value = await bridge.request({ kind: "projects/list" })
      if (!Array.isArray(value)) throw new Error("Invalid project catalog")
      if (version === projectCatalogVersion.current) {
        setProjectCatalog({ rows: value as ProjectEntry[], version })
        setProjectError(undefined)
      }
    } catch (error) {
      if (version === projectCatalogVersion.current) setProjectError(error instanceof Error ? error.message : String(error))
      throw error
    }
  }, [bridge])
  const refreshCatalogs = useCallback(async () => {
    await Promise.all([refreshWorkspaces(), refreshProjects()])
  }, [refreshWorkspaces, refreshProjects])

  useEffect(() => {
    let active = true
    void bridge.request({ kind: "desktop/local/state" }).then((value) => {
      if (active && value && typeof value === "object") useUiStore.getState().setFollowupDelivery((value as { followupDelivery?: unknown }).followupDelivery === "steer" ? "steer" : "queue")
    }).catch(() => undefined)
    return () => { active = false }
  }, [bridge])

  const currentBinding = projectBinding?.workspaceId === selectedWorkspaceId && projectBinding?.sessionId === selectedSessionId ? projectBinding : undefined
  const selectedBinding = currentBinding?.error ? undefined : currentBinding
  const activeProjectId = selectedSessionId
    ? projects?.find(project => project.id === selectedBinding?.projectId)?.id
    : projects?.find(project => project.id === selectedProjectId)?.id
  const projectScopeSupported = capabilities["desktop-project-scope"]?.includes("1") === true
  const projectReady = capabilitiesReady && (!projectScopeSupported || selectedBinding !== undefined)
  useEffect(() => {
    if (!projects || !selectedWorkspaceId || !workspaces.some(workspace => workspace.id === selectedWorkspaceId)) return
    if (selectedSessionId && (!capabilitiesReady || projectScopeSupported && !selectedBinding)) return
    const project = projects.find(row => row.id === activeProjectId)
    const workspace = workspaces.find(row => row.id === selectedWorkspaceId)
    const workspaceId = project && !project.workspaceIds.includes(selectedWorkspaceId) && !workspace?.worktree
      ? projectWorkspace(project, workspaces) : selectedWorkspaceId
    if (!workspaceId) return
    try { localStorage.setItem(LAST_WORKSPACE, JSON.stringify({ workspaceId, projectId: project?.id })) }
    catch { /* The current selection still works in memory. */ }
  }, [activeProjectId, capabilitiesReady, projects, projectScopeSupported, selectedBinding, selectedSessionId, selectedWorkspaceId, workspaces])
  useEffect(() => {
    if (!projectScopeSupported || !selectedWorkspaceId || !selectedSessionId) return
    let active = true
    const workspaceId = selectedWorkspaceId, sessionId = selectedSessionId
    setProjectBinding(undefined)
    void bridge.request({ kind: "desktop/session/project/state", workspaceId, sessionId }).then((value) => {
      if (!active) return
      if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid conversation project owner")
      const owner = value as { sessionId?: unknown; projectId?: unknown }
      if (owner.sessionId !== sessionId || owner.projectId !== undefined && (typeof owner.projectId !== "string" || owner.projectId === "")) throw new Error("Invalid conversation project owner")
      setProjectBinding({ workspaceId, sessionId, ...(typeof owner.projectId === "string" ? { projectId: owner.projectId } : {}) })
    }).catch((error) => { if (active) setProjectBinding({ workspaceId, sessionId, error: error instanceof Error ? error.message : String(error) }) })
    return () => { active = false }
  }, [bridge, projectScopeSupported, selectedWorkspaceId, selectedSessionId, retryNonce])

  const applyDashboard = useCallback((workspaceId: string, request: number, result: DesktopSessionDashboard) => {
    if (request < dashboardApplied.current) return
    dashboardApplied.current = request
    setDashboard(result)
    if (result.committedOnly || result.listingUnavailable || result.listingPartial || reconciledWorkspaces.current.has(workspaceId)) return
    const restored = restoredSelections.current.get(workspaceId)
    if (!restored) return
    if (selection.current === restored && restored.sessionId && !result.sessions.some(row => row.id === restored.sessionId)) setSelectedSessionId(undefined)
    reconciledWorkspaces.current.add(workspaceId)
  }, [setSelectedSessionId])
  const refreshDashboard = useCallback(async (workspaceId: string): Promise<void> => {
    const scope = workspaceSelection.current
    if (scope.workspaceId !== workspaceId) return
    const generation = disconnectRevision.current
    const current = () => workspaceSelection.current === scope && disconnectRevision.current === generation
    if (openingDashboard.current?.workspace === scope) openingDashboard.current = undefined
    const request = ++dashboardRequest.current
    const result = await bridge.request({ kind: "session/dashboard", workspaceId }).catch(reason => {
      if (current()) throw reason
    })
    if (current()) applyDashboard(workspaceId, request, result as DesktopSessionDashboard)
  }, [applyDashboard, bridge])
  const forkDependencies = useRef({ bridge, refreshDashboard })
  const forkOperations = useRef<ReturnType<typeof createForkOperationController> | undefined>(undefined)
  if (forkDependencies.current.bridge !== bridge) forkOperations.current?.retireNavigation()
  forkDependencies.current = { bridge, refreshDashboard }
  if (!forkOperations.current) forkOperations.current = createForkOperationController({
    bridge: { request: request => forkDependencies.current.bridge.request(request) },
    selection: () => selection.current, navigationVersion: () => navigationVersion.current,
    refresh: workspaceId => forkDependencies.current.refreshDashboard(workspaceId),
    navigate(workspaceId, sessionId) {
      navigationVersion.current++
      if (workspaceId !== selection.current.workspaceId) setDashboard(undefined)
      setHistoryTarget(undefined); setSelectedWorkspaceId(workspaceId); setSelectedSessionId(sessionId)
      useUiStore.getState().setSurface('conversation')
    },
  })
  const forkCallbacks = useRef<ReturnType<typeof createForkCallbackAdapters> | undefined>(undefined)
  if (!forkCallbacks.current) forkCallbacks.current = createForkCallbackAdapters(forkOperations.current)
  useEffect(() => () => forkOperations.current?.retireNavigation(), [])

  const refreshQueue = useCallback(async (workspaceId: string, sessionId: string): Promise<void> => {
    const scope = selection.current
    if (scope.workspaceId !== workspaceId || scope.sessionId !== sessionId) return
    const request = ++queueRequest.current
    const statusRevision = runningRevision.current
    try {
      const queueRows = await bridge.request({ kind: durableInputSupported.current ? "desktop/session/input/state" : "session/queue", workspaceId, sessionId })
      if (selection.current !== scope || request !== queueRequest.current) return
      const items = Array.isArray(queueRows) ? queueRows as SessionQueueItem[] : (queueRows as { items: SessionQueueItem[] }).items
      setQueueSnapshot({ scope, items, resumable: !Array.isArray(queueRows) && (queueRows as { resumable?: boolean }).resumable === true })
      // A status notification received during this read is newer than its snapshot.
      if (executionRevision.current === undefined && statusRevision === runningRevision.current) setRunning(items.some(row => row.state === "running"))
      setQueueError(undefined)
    } catch (reason) {
      if (selection.current === scope && request === queueRequest.current) setQueueError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [bridge])

  const refreshTasks = useCallback(async (workspaceId: string, sessionId: string): Promise<void> => {
    const scope = selection.current
    if (scope.workspaceId !== workspaceId || scope.sessionId !== sessionId) return
    const request = ++tasksRequest.current
    try {
      const taskRows = await bridge.request({ kind: "session/tasks", workspaceId, sessionId })
      if (selection.current !== scope || request !== tasksRequest.current) return
      setTasks(taskRows as AgentTaskView[])
      setTaskError(undefined)
    } catch (reason) {
      if (selection.current === scope && request === tasksRequest.current) setTaskError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [bridge])

  const refreshWorkState = useCallback(async (workspaceId: string, sessionId: string): Promise<void> => {
    const scope = selection.current
    if (scope.workspaceId !== workspaceId || scope.sessionId !== sessionId) return
    const request = ++workStateRequest.current
    try {
      const view = await bridge.request({ kind: "desktop/session/work-state", workspaceId, sessionId }) as DesktopWorkStateView
      if (selection.current !== scope || request !== workStateRequest.current) return
      setWorkStateResult({ scope, view })
      setWorkStateFailure(undefined)
    } catch (reason) {
      if (selection.current === scope && request === workStateRequest.current) {
        setWorkStateResult(undefined)
        setWorkStateFailure({ scope, message: reason instanceof Error ? reason.message : String(reason) })
      }
    }
  }, [bridge])

  const pageHistory = useCallback(async (
    workspaceId: string,
    sessionId: string,
    afterSeq: number,
    opening?: { history: HistoryRange; assistantPreview?: AssistantPreview },
  ): Promise<void> => {
    const scope = selection.current
    if (scope.workspaceId !== workspaceId || scope.sessionId !== sessionId) return
    const generation = disconnectRevision.current
    const stillSelected = () => selection.current === scope && disconnectRevision.current === generation
    const request = async (params: HistoryPageRequest) => {
      if (!stillSelected()) throw new Error("History selection changed")
      return bridge.request({
        kind: "session/history", workspaceId, sessionId, afterSeq: params.afterSeq, ...(params.beforeSeq === undefined ? {} : { beforeSeq: params.beforeSeq }), limit: params.limit,
      }) as Promise<HistoryRange>
    }
    try {
      const load = afterSeq === 0
        ? await loadRecentHistory(request, { limit: RECENT_HISTORY_LIMIT, maxEvents: opening ? RECENT_HISTORY_LIMIT : MAX_RETAINED_EVENTS, initialPage: opening?.history })
        : await loadHistory(request, { afterSeq, limit: RECENT_HISTORY_LIMIT, maxPages: HISTORY_MAX_PAGES })
      if (!stillSelected()) return
      setEventWindow((current) => {
        if (!stillSelected()) return current
        const key = JSON.stringify([workspaceId, sessionId])
        const next = applyHistory(current, { events: load.events, nextSeq: load.cursor, ...(afterSeq === 0 ? { startSeq: load.startSeq } : {}) })
        eventWindowCache.set(key, next)
        const baseline = opening?.assistantPreview
        const seeded = baseline && isAssistantPreview(baseline) ? applyNotification(next, baseline) : next
        const preview = assistantPreviews.current.get(key)
        return preview ? applyNotification(seeded, preview) : seeded
      })
      setHistoryLoading(false)
      setHistoryError(undefined)
      if (afterSeq === 0 || !load.exhausted) setHistoryCount((load.startSeq ?? 0) > 0 || !load.exhausted ? load.events.length : undefined)
    } catch (reason) {
      if (stillSelected()) { setHistoryLoading(false); setHistoryError(reason instanceof Error ? reason.message : String(reason)) }
    }
  }, [bridge, eventWindowCache])

  useEffect(() => {
    void refreshCatalogs().catch(() => { /* The individual reads own their catalog errors. */ })
  }, [refreshCatalogs, retryNonce])
  useEffect(() => {
    const navigation = startupNavigation.current
    if (navigation === undefined || workspaceCatalog?.version !== workspaceCatalogVersion.current || projectCatalog?.version !== projectCatalogVersion.current) return
    // An authoritative empty catalog also settles startup. Later settings
    // edits should only update the list, leaving the user's selection alone.
    startupNavigation.current = undefined
    if (navigationVersion.current !== navigation || useUiStore.getState().selectedWorkspaceId !== undefined) return
    const selected = startupWorkspace(workspaceCatalog.rows, projectCatalog.rows)
    setSelectedProjectId(selected.projectId)
    setSelectedWorkspaceId(selected.workspaceId)
  }, [workspaceCatalog, projectCatalog, setSelectedWorkspaceId])

  useEffect(() => {
    if (selectedWorkspaceId === undefined) return
    let active = true
    const capabilityScope = workspaceSelection.current
    const lastDisconnect = disconnectRevision.current
    const current = () => active && workspaceSelection.current === capabilityScope && disconnectRevision.current === lastDisconnect
    setCapabilitySnapshot(undefined)
    setSandbox(undefined)
    setError(undefined)
    // A status response only describes the lifecycle observed at the start of this read.
    const observed = workspaceConnections.get(selectedWorkspaceId)
    void bridge.request({ kind: "desktop/runtime/status", workspaceId: selectedWorkspaceId }).then(value => {
      if (!current()) return
      const status = value as { ready?: boolean; generation?: number } | undefined
      if (status?.ready === true && observed?.phase !== "offline" && observed?.phase !== "reconnecting")
        workspaceConnections.setIfCurrent(selectedWorkspaceId, observed, "online", status.generation)
      else if (status?.ready === false && observed?.phase === "online")
        workspaceConnections.setIfCurrent(selectedWorkspaceId, observed, "connecting")
    }).catch(() => undefined)
    // Keep the first selection across failed bootstrap attempts and StrictMode
    // effect replay. A retry may reconcile that restored selection, never a
    // newer selection made by the user after the original attempt started.
    const restoredSelection = restoredSelections.current.get(selectedWorkspaceId) ?? selection.current
    restoredSelections.current.set(selectedWorkspaceId, restoredSelection)
    const reportFailure = (reason: unknown) => { if (current()) setError(reason instanceof Error ? reason.message : String(reason)) }
    // Capability negotiation enables the selected conversation's owner read.
    // The workspace listing can independently replay large saved histories.
    const connected = bridge.request({ kind: "desktop/capabilities", workspaceId: selectedWorkspaceId }).then(value => {
      if (!current()) return false
      const confirmed = (value ?? {}) as Record<string, string[]>
      setCapabilitySnapshot({ workspaceId: selectedWorkspaceId, value: confirmed })
      if (workspaceConnections.get(selectedWorkspaceId)?.phase !== "online")
        workspaceConnections.set(selectedWorkspaceId, "online")
      if (confirmed["desktop-interaction"]?.includes("1")) void interactions.refresh().catch(reportFailure)
      return true
    }).catch(reason => {
      if (current() && workspaceConnections.get(selectedWorkspaceId)?.phase !== "online")
        workspaceConnections.set(selectedWorkspaceId, "offline")
      reportFailure(reason)
      return false
    })
    void bridge.request({ kind: "workspace/sandbox/state", workspaceId: selectedWorkspaceId }).then(value => {
      if (current()) setSandbox(value as SandboxState | undefined)
    }).catch(reportFailure)
    let openingRead: typeof openingDashboard.current
    const readDashboard = (opening: boolean) => {
      const read = { bridge, workspace: capabilityScope, generation: lastDisconnect, request: ++dashboardRequest.current,
        result: bridge.request({ kind: "session/dashboard", workspaceId: selectedWorkspaceId, ...(opening ? { opening: true as const } : {}) }) }
      openingDashboard.current = openingRead = read
      return read
    }
    void (async () => {
      let read = readDashboard(true)
      const result = await read.result as DesktopSessionDashboard
      if (!current() || read.request < dashboardApplied.current) return
      applyDashboard(selectedWorkspaceId, read.request, result)
      if (!result.committedOnly || !await connected || !current() || read.request < dashboardApplied.current) return
      read = readDashboard(false)
      const liveDashboard = await read.result as DesktopSessionDashboard
      if (current()) applyDashboard(selectedWorkspaceId, read.request, liveDashboard)
    })().catch(reportFailure)
    return () => {
      active = false
      if (openingDashboard.current === openingRead) openingDashboard.current = undefined
    }
  }, [applyDashboard, bridge, interactions.refresh, retryNonce, selectedWorkspaceId, workspaceConnections])

  useEffect(() => {
    const previews = assistantPreviews.current
    return () => previews.clear()
  }, [bridge])

  // Subscribe BEFORE the first history read (spec §6): a live event that lands
  // during the read must not be lost.
  useEffect(() => {
    if (selectedWorkspaceId === undefined) return
    const scope = selection.current
    const workspace = workspaceSelection.current
    let chunkBuffer: WireEvent[] = []
    let chunkFrame: number | undefined
    const clearChunks = () => {
      if (chunkFrame !== undefined) cancelAnimationFrame(chunkFrame)
      chunkFrame = undefined
      chunkBuffer = []
    }
    const flushChunks = () => {
      const buffered = chunkBuffer
      clearChunks()
      if (buffered.length === 0 || selection.current !== scope) return
      const generation = disconnectRevision.current
      setEventWindow(current => selection.current === scope && disconnectRevision.current === generation
        ? buffered.reduce((next, item) => applyNotification(next, item), current) : current)
    }
    const flushVisibleChunks = () => { if (document.visibilityState !== "hidden") flushChunks() }
    const runtimeAvailable = () => workspaceConnections.get(selectedWorkspaceId)?.phase !== "idle"
    const refreshList = createRefreshScheduler(async () => { if (runtimeAvailable()) await refreshDashboard(selectedWorkspaceId) })
    const refreshTaskList = selectedSessionId ? createRefreshScheduler(async () => {
      if (runtimeAvailable()) await refreshTasks(selectedWorkspaceId, selectedSessionId)
    }) : undefined
    const refreshInput = selectedSessionId ? createRefreshScheduler(async () => {
      if (runtimeAvailable()) await refreshQueue(selectedWorkspaceId, selectedSessionId)
    }) : undefined
    const handle = (event: DesktopEvent) => {
      if (event.kind !== "sdk/disconnected" && !("method" in event)) return
      // Notifications for all workspaces arrive on this bridge. Keep unfinished
      // prefixes between selections, and discard previews when their owner retires.
      let preview: AssistantPreview | undefined
      if (event.kind === "sdk/disconnected" || event.kind === "sdk/idle") {
        const prefix = JSON.stringify([event.workspaceId]).slice(0, -1) + ","
        for (const key of assistantPreviews.current.keys()) if (key.startsWith(prefix)) assistantPreviews.current.delete(key)
      } else if (event.kind === "sdk/notification" && event.method === "session/execution-state") {
        const state = event.params as { sessionId?: string; running?: boolean }
        if (state?.running === false && typeof state.sessionId === "string") {
          assistantPreviews.current.delete(JSON.stringify([event.workspaceId, state.sessionId]))
        }
      } else if (event.kind === "sdk/notification" && event.method === "session/event") {
        const params = event.params as { sessionId?: string; event?: WireEvent }
        if (params?.event && typeof params.sessionId === "string") {
          const key = JSON.stringify([event.workspaceId, params.sessionId])
          const previous = assistantPreviews.current.get(key)
          preview = updateAssistantPreview(previous, params.event)
          if (preview !== previous) {
            if (preview) assistantPreviews.current.set(key, preview)
            else assistantPreviews.current.delete(key)
          }
        }
      }
      if (workspaceSelection.current !== workspace || event.workspaceId !== selectedWorkspaceId) return
      if (event.kind === "sdk/ready") {
        setError(undefined)
        if (disconnected.current === workspace) {
          disconnected.current = undefined
          // Reopening fetches the authoritative tail. A concurrent forward
          // replay could splice an older disjoint page back into that window.
          setRetryNonce(value => value + 1)
          executionRevision.current = undefined
          refreshList.schedule()
          refreshInput?.schedule()
          refreshTaskList?.schedule()
        }
        return
      }
      if (event.kind === "sdk/disconnected" || event.kind === "sdk/idle") {
        disconnectRevision.current++
        clearChunks()
        // The new service starts its own execution revisions. Any pending
        // queue read was made by the retiring service.
        executionRevision.current = undefined
        runningRevision.current++
        tasksRequest.current++
        queueRequest.current++
        setRunning(false)
        setQueueSnapshot(snapshot => snapshot && { ...snapshot, items: snapshot.items.filter(row => row.state !== "running") })
        if (event.kind === "sdk/idle") {
          setHistoryLoading(false)
          return
        }
        disconnected.current = workspace
        setCapabilitySnapshot(undefined)
        setSandbox(undefined)
        setEventWindow((current) => markDisconnected(current))
        return
      }
      // The workspace observer can still be installed for the old session
      // until passive effects run. Its preview updates above remain global.
      if (selection.current !== scope && (event.method === "session/execution-state" || event.method === "session/event" || event.method === "session/status")) return
      if (event.method === "session/execution-state") {
        const state = event.params as Partial<Record<keyof SessionExecutionStateNotification, unknown>> | undefined
        if (!state || typeof state.sessionId !== "string" || typeof state.running !== "boolean"
          || typeof state.queued !== "number" || !Number.isSafeInteger(state.queued) || state.queued < 0
          || typeof state.revision !== "number" || !Number.isSafeInteger(state.revision) || state.revision < 1) return
        if (state.sessionId !== selectedSessionId) { refreshList.schedule(); return }
        if (!runtimeAvailable()) return
        if (executionRevision.current !== undefined && state.revision <= executionRevision.current) return
        executionRevision.current = state.revision
        runningRevision.current++
        // A previous input snapshot cannot identify the new running input.
        queueRequest.current++
        setRunning(state.running)
        refreshList.schedule()
        refreshInput?.schedule()
        return
      }
      if (event.method === "desktop/interaction/request") {
        const view = event.params as PendingInteraction | undefined
        if (view === undefined || typeof view.requestId !== "string" || typeof view.sessionId !== "string") return
        interactions.update(view.requestId, view)
        return
      }
      if (event.method === "desktop/interaction/closed") {
        const params = event.params as { requestId?: unknown } | undefined
        const requestId = params?.requestId
        if (typeof requestId !== "string") return
        interactions.update(requestId)
        return
      }
      if (event.method === "desktop/session/navigation/changed") { refreshList.schedule(); return }
      if (event.method === "desktop/session/subagents/changed" || event.method === "desktop/workflow/changed" || event.method === "desktop/tasks/projection") {
        if (selection.current === scope && (event.params as { sessionId?: unknown } | undefined)?.sessionId === selectedSessionId) refreshTaskList?.schedule()
        return
      }
      if (event.method !== "session/event" && event.method !== "session/status") return
      const info = classifyNotification(event.method, event.params)
      if (info.kind === "ignore") return
      const record = event.method === "session/event" ? (event.params as { event?: WireEvent }).event : undefined
      if (record) {
        if (isAssistantPreview(record)) {
          if (preview && info.sessionId === selectedSessionId && selection.current === scope) {
            setEventWindow(current => selection.current === scope ? applyNotification(current, preview) : current)
          }
          return
        }
      }
      if (info.sessionId !== selectedSessionId) {
        if (affectsSessionDashboard(event.method, event.params)) refreshList.schedule()
        return
      }
      if (info.kind === "chunk") {
        if (!record) return
        chunkBuffer.push(record)
        // Animation frames can stop while the window is hidden. The normal
        // reducer drains a bounded queue without losing an unfinished stream.
        if (chunkBuffer.length >= MAX_RETAINED_LIVE) flushChunks()
        else if (chunkFrame === undefined && document.visibilityState !== "hidden") chunkFrame = requestAnimationFrame(flushChunks)
        return
      }
      if (info.kind === "durable") {
        if (record) {
          if (record.type === "reasoning" && record.streamId && record.seq !== undefined && Number.isSafeInteger(record.seq) && record.seq >= 0 && chunkBuffer.length) {
            const through = record.seq
            chunkBuffer = chunkBuffer.filter(item => item.type !== "reasoning/chunk" || item.streamId !== record.streamId || item.atSeq > through)
            if (chunkBuffer.length === 0) clearChunks()
          }
          setEventWindow(current => selection.current === scope ? applyNotification(current, record) : current)
          if ((record.type === "todo/write" || record.type === "goal/change") && workStateSupported.current) void refreshWorkState(selectedWorkspaceId, selectedSessionId)
        }
        if (record && affectsSessionQueue(record.type)) refreshInput?.schedule()
        if (record && affectsSessionTasks(record.type)) refreshTaskList?.schedule()
        if (affectsSessionDashboard(event.method, event.params)) refreshList.schedule()
        return
      }
      if (!runtimeAvailable()) return
      runningRevision.current++
      // Legacy transport status describes one request; service state describes
      // every submission, including a following turn already running.
      if (executionRevision.current === undefined) setRunning(info.status === "queued")
      refreshList.schedule()
      refreshInput?.schedule()
      if (info.status !== "queued" && info.status !== "running") refreshTaskList?.schedule()
    }
    document.addEventListener("visibilitychange", flushVisibleChunks)
    selectedWorkspaceEvents.current = handle
    return () => {
      if (selectedWorkspaceEvents.current === handle) selectedWorkspaceEvents.current = undefined
      document.removeEventListener("visibilitychange", flushVisibleChunks)
      refreshList.dispose(); refreshInput?.dispose(); refreshTaskList?.dispose(); clearChunks()
    }
  }, [bridge, interactions.update, refreshDashboard, refreshQueue, refreshTasks, refreshWorkState, selectedSessionId, selectedWorkspaceId, workspaceConnections])

  // A background runtime can become ready, disconnect or go idle while it is unselected.
  useEffect(() => bridge.onEvent(event => {
    if (workspaceConnections.observe(event)) selectedWorkspaceEvents.current?.(event)
  }), [bridge, workspaceConnections])

  const workStateEnabled = capabilities["desktop-work-state"]?.includes("1") === true
  useEffect(() => {
    if (!workStateEnabled || !selectedWorkspaceId || !selectedSessionId) return
    void refreshWorkState(selectedWorkspaceId, selectedSessionId)
  }, [workStateEnabled, selectedWorkspaceId, selectedSessionId, retryNonce, refreshWorkState])

  useEffect(() => {
    reviewRequest.current++
    setReviewSelected(undefined)
    setReviewDiff(undefined)
    setReviewPreview(undefined)
    setReviewError(undefined)
  }, [bridge, selectedWorkspaceId])

  const selectReview = useCallback(async (path: string, mode: "diff" | "preview"): Promise<void> => {
    if (selectedWorkspaceId === undefined) return
    const scope = workspaceSelection.current
    const request = ++reviewRequest.current
    setReviewError(undefined)
    setReviewSelected({ path, mode })
    setReviewDiff(undefined)
    setReviewPreview(undefined)
    setReviewError(undefined)
    try {
      const result = await bridge.request({
        kind: mode === "diff" ? "desktop/review/diff" : "desktop/review/file",
        workspaceId: selectedWorkspaceId,
        path,
      })
      if (workspaceSelection.current !== scope || reviewRequest.current !== request) return
      if (mode === "diff") setReviewDiff(result as ReviewText)
      else setReviewPreview(result as ReviewText)
    } catch (reason) {
      if (workspaceSelection.current === scope && reviewRequest.current === request) setReviewError(reason instanceof Error ? reason.message : String(reason))
    }
  }, [bridge, selectedWorkspaceId])

  useEffect(() => {
    if (selectedWorkspaceId === undefined || selectedSessionId === undefined) {
      // A new draft owns no displayed conversation. Reopening uses the
      // bounded preview cache and then reads the original session again.
      setWindowKey(undefined)
      setEventWindow(emptyEventWindow())
      return
    }
    let active = true
    const scope = selection.current
    const generation = disconnectRevision.current
    const stillOpen = () => active && selection.current === scope && generation === disconnectRevision.current
    const selectionKey = JSON.stringify([selectedWorkspaceId, selectedSessionId])
    const cached = eventWindowCache.get(selectionKey)
    const window = cached ?? emptyEventWindow()
    const preview = assistantPreviews.current.get(selectionKey)
    setWindowKey(selectionKey)
    setEventWindow(preview ? applyNotification(window, preview) : window)
    setHistoryLoading(cached === undefined)
    setModel(undefined)
    setQueueSnapshot(undefined)
    setSettledInputs(undefined)
    setTasks(undefined)
    setTaskError(undefined)
    setQueueError(undefined)
    setHistoryError(undefined)
    setHistoryCount(undefined)
    if (executionRevision.current === undefined) setRunning(false)
    runningRevision.current++
    // Start every selection read together. Waiting for history before the
    // model/interaction/task reads added their latencies to one another.
    const fail = (reason: unknown) => { if (stillOpen()) setTaskError(reason instanceof Error ? reason.message : String(reason)) }
    type OpenResult = {
      history?: HistoryRange
      historyError?: string
      assistantPreview?: AssistantPreview
    }
    void (async () => {
      const raw = await bridge.request({ kind: "desktop/session/open", workspaceId: selectedWorkspaceId, sessionId: selectedSessionId })
        .catch(() => undefined)
      const opened = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? raw as OpenResult : undefined
      if (!stillOpen()) return
      const history = Array.isArray(opened?.history?.events) ? opened.history : undefined
      if (history && !requiresHistoryTailProbe(history, RECENT_HISTORY_LIMIT)) {
        setEventWindow((current) => {
          if (!stillOpen()) return current
          const next = applyHistory(current, history)
          eventWindowCache.set(selectionKey, next)
          const baseline = opened?.assistantPreview
          const seeded = baseline && isAssistantPreview(baseline) ? applyNotification(next, baseline) : next
          const live = assistantPreviews.current.get(selectionKey)
          return live ? applyNotification(seeded, live) : seeded
        })
        setHistoryLoading(false)
        if (opened?.historyError) setHistoryError(opened.historyError)
      } else {
        if (opened?.historyError) setHistoryError(opened.historyError)
        await pageHistory(selectedWorkspaceId, selectedSessionId, 0, history ? { history, assistantPreview: opened?.assistantPreview } : undefined)
      }
      if (!stillOpen()) return
      // Join preparation when the execution mode is already known. A deferred
      // reply leaves that choice to the next real input.
      if (opened) void bridge.request({ kind: "desktop/session/warm", workspaceId: selectedWorkspaceId, sessionId: selectedSessionId })
        .then((warm: unknown) => { const result = warm as { ready?: boolean; deferred?: boolean; error?: string } | undefined; if (result?.ready === false && !result.deferred) console.warn("session warm failed", result.error) })
        .catch((error: unknown) => console.warn("session warm failed", error))
    })().catch(fail)
    const version = ++modelRequest.current
    void bridge.request({ kind: "session/model/state", workspaceId: selectedWorkspaceId, sessionId: selectedSessionId })
      .then(value => { if (stillOpen() && version === modelRequest.current) setModel(value as SessionModelState) }).catch(fail)
    void interactions.refresh(selectedSessionId).catch(fail)
    return () => { active = false }
  }, [bridge, eventWindowCache, interactions.refresh, pageHistory, retryNonce, selectedSessionId, selectedWorkspaceId])

  // Select the authoritative queue surface only after this workspace has
  // negotiated its capabilities. History loading does not own execution state.
  useEffect(() => {
    if (capabilitiesReady && selectedWorkspaceId && selectedSessionId) {
      void refreshQueue(selectedWorkspaceId, selectedSessionId)
      void refreshTasks(selectedWorkspaceId, selectedSessionId)
    }
  }, [capabilitiesReady, capabilities, refreshQueue, refreshTasks, selectedSessionId, selectedWorkspaceId])

  useEffect(() => {
    if (!providerRevision || !selectedWorkspaceId || !selectedSessionId || !model || model.status === "ready") return
    const scope = selection.current
    const version = ++modelRequest.current
    let active = true
    void bridge.request({ kind: "session/model/state", workspaceId: selectedWorkspaceId, sessionId: selectedSessionId }).then((result) => {
      if (active && selection.current === scope && version === modelRequest.current) setModel(result as SessionModelState)
    }).catch((reason: unknown) => { if (active && selection.current === scope) setTaskError(String(reason)) })
    return () => { active = false }
  }, [bridge, providerRevision, selectedWorkspaceId, selectedSessionId, model?.status])

  const gate = sendGate({ model, sandbox, connection }, t)
  const currentScope = JSON.stringify([selectedWorkspaceId, selectedSessionId])
  const { events, live } = eventWindow
  const historySelection = selection.current
  const historyRevision = disconnectRevision.current
  const historyReadScope = useMemo(() => ({
    isCurrent: () => selection.current === historySelection && disconnectRevision.current === historyRevision,
  }), [historySelection, historyRevision])
  const scrollHistory = useHistoryScroll(historySelection, historyReadScope, windowKey === currentScope ? events : [], eventWindow.cursor, historyRequest)
  const observedEvents = windowKey === currentScope ? events : undefined
  const knownSettlements = settledInputs?.scope === historySelection ? settledInputs.entries : undefined
  const settlements = useMemo(() => observeInputSettlements(observedEvents ?? [], currentQueue?.items, knownSettlements), [observedEvents, currentQueue, knownSettlements])
  useEffect(() => {
    if (settlements !== knownSettlements && settlements.size && selection.current === historySelection) {
      setSettledInputs(current => {
        const previous = current?.scope === historySelection ? current.entries : undefined
        const entries = !previous || previous === knownSettlements ? settlements : new Map([...settlements, ...previous])
        return { scope: historySelection, entries }
      })
    }
  }, [historySelection, knownSettlements, settlements])
  const queue = useMemo(() => reconcileInputQueue(currentQueue?.items, settlements), [currentQueue, settlements])
  const visibleEchoes = useMemo(() => pendingEchoes(optimistic, currentScope, observedEvents ?? [], settlements), [optimistic, currentScope, observedEvents, settlements])
  useEffect(() => {
    if (visibleEchoes !== optimistic) setOptimistic(current => current === optimistic ? visibleEchoes : current)
  }, [optimistic, visibleEchoes])
  const projectLive = useMemo(createLiveTimelineProjection, [currentScope])
  const projection = useMemo(() => windowKey === currentScope ? projectLive({events, live}) : {rows: []}, [currentScope, events, live, projectLive, windowKey])
  const conversationRows = useMemo(() => visibleEchoes.length ? [...projection.rows, ...visibleEchoes.map(echo => ({
    id: `optimistic:${echo.token}`, kind: "message" as const, role: "user" as const, text: echo.text,
  }))] : projection.rows, [projection.rows, visibleEchoes])
  function sendInput(delivery: "queue" | "steer"): ComposerProps["onPrompt"] {
    return async (text, context, images, onAdmitted, captured) => {
      if (!selectedWorkspaceId || !selectedSessionId) throw new Error("No conversation selected")
      const owner = selection.current
      const submission = captured && "delivery" in captured ? captured : captureSessionSubmission(selectedWorkspaceId, selectedSessionId, text, delivery)
      const { token } = submission
      const showEcho = submission.delivery === "queue"
      const ownsEcho = (row: PendingEcho) => row.scope === currentScope && row.token === token
      const removeEcho = () => setOptimistic(current => current.filter(row => !ownsEcho(row)))
      if (showEcho) setOptimistic(current => [...current.filter(row => !ownsEcho(row)), { scope: currentScope, token, text }])
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        if (projectScopeSupported && !checksProjectOnAdmission) {
          await bridge.request({ kind: "desktop/session/project/state", workspaceId: selectedWorkspaceId, sessionId: selectedSessionId })
            .catch(() => { throw new ComposerPreparationError(t("無法確認會話專案；草稿仍保留。")) })
        }
        if (selection.current === owner) scrollHistory.latest?.()
        // The durable RPC acknowledges admission and refreshes below. Its
        // execution notifications already cover changes before that reply.
        // Legacy prompt RPCs stay open until the end of the turn.
        if (!usesDurableInput) timer = setTimeout(() => { if (selection.current === owner) void refreshQueue(selectedWorkspaceId, selectedSessionId) }, 500)
        const accepted = (inputId?: string) => {
          if (showEcho && inputId) setOptimistic(current => current.map(row => ownsEcho(row) ? { ...row, inputId } : row))
          const consume = () => consumeSessionSubmission(selectedWorkspaceId, selectedSessionId, token)
          if (onAdmitted) void onAdmitted(consume)
          else consume()
        }
        await operations.run(selectedWorkspaceId, selectedSessionId, { kind: "prompt", token, text, context, images, delivery: submission.delivery, onAdmitted: accepted })
        if (!usesDurableInput) removeEcho()
      } catch (error) { removeEcho(); throw error }
      finally { clearTimeout(timer) }
      if (selection.current !== owner) return
      if (workspaceConnections.get(selectedWorkspaceId)?.phase === "online")
        void pageHistory(selectedWorkspaceId, selectedSessionId, cursorRef.current)
      void refreshQueue(selectedWorkspaceId, selectedSessionId)
      if (!usesDurableInput) void refreshTasks(selectedWorkspaceId, selectedSessionId)
      void refreshDashboard(selectedWorkspaceId)
    }
  }
  const runningInputId = currentQueue?.items.find(row => row.state === "running")?.id
  const hasPendingQueue = queue?.some(row => {
    const state = row.lifecycle?.state
    // Terminal history is not work. Keep the existing compaction guard for
    // live work and system input, even though they are not in the human queue.
    return row.state === "running" || (state !== "claimed" && state !== "cancelled" && state !== "rejected")
  }) ?? false
  const compacting = operation?.kind === "compact" && operation.busy
  let stopTarget: ComposerProps["stopTarget"] = null
  if (capabilitiesReady) {
    if (compacting && supportsCompactStop && operation.operationId) stopTarget = { kind: "compact", operationId: operation.operationId }
    else if (!compacting && supportsInputStop && running && runningInputId) stopTarget = { kind: "input", inputId: runningInputId }
    else if (!supportsInputStop && (!compacting || !supportsCompactStop)) stopTarget = { kind: "legacy", inputId: compacting ? undefined : runningInputId }
  }
  const stopScope = selection.current, stopGeneration = disconnectRevision.current
  const conversation = selectedWorkspaceId === undefined || selectedSessionId === undefined
    ? undefined
    : {
        rows: conversationRows,
        reasoningText: projection.reasoningText,
        recentEvents: windowKey === currentScope ? events : undefined,
        history: scrollHistory.earlier || scrollHistory.viewport || scrollHistory.loading || scrollHistory.error ? scrollHistory : undefined,
        assistantPreview: windowKey === currentScope && eventWindow.assistantPreview?.offset === 0 ? eventWindow.assistantPreview : undefined,
        loading: historyLoading,
        canSend: gate.canSend && projectReady && !(operation?.busy && operation.kind !== "prompt"),
        projectReady,
        sendReason: !projectReady ? currentBinding?.error ?? t("正在套用專案資料夾…") : operation?.kind === "compact" && operation.busy ? t("正在壓縮上下文") : gate.reason,
        running: running || sending,
        stopTarget,
        modelLabel: model?.status === "ready" ? model.label : undefined,
        modelState: model,
        onSetModel: async (selectionValue: SessionModelSelection) => {
          const transport = disconnectRevision.current
          const current = () => selection.current.workspaceId === selectedWorkspaceId &&
            selection.current.sessionId === selectedSessionId && disconnectRevision.current === transport
          let result: SessionModelState
          try { result = await operations.changeModel(selectedWorkspaceId, selectedSessionId, selectionValue) }
          catch (reason) {
            // A failed request may have crossed the persistence boundary.
            if (current()) {
              const version = ++modelRequest.current
              void bridge.request({ kind: "session/model/state", workspaceId: selectedWorkspaceId, sessionId: selectedSessionId })
                .then(value => { if (current() && version === modelRequest.current) setModel(value as SessionModelState) })
                .catch(error => { if (current() && version === modelRequest.current) setTaskError(String(error)) })
            }
            throw reason
          }
          if (!current()) return
          // The switch receipt already contains the new model. It supersedes
          // any model read started before the write completed.
          modelRequest.current++
          setModel(result)
          void refreshDashboard(selectedWorkspaceId)
        },
        operation,
        canCompact: gate.canSend && !running && !operation?.busy && !hasPendingQueue,
        onCompact: async (instructions?: string): Promise<void> => {
          const scope = selection.current
          const result = await operations.run(selectedWorkspaceId, selectedSessionId, { kind: "compact", instructions, ...(supportsCompactStop ? { operationId: crypto.randomUUID() } : {}) })
          if (selection.current === scope && (result?.outcome === 'blocked' || result?.outcome === 'reduced-over-target')) setTaskActionFailure({ scope, message: [result.outcome === 'reduced-over-target' ? t('壓縮後的完整請求仍超過目標。') : t('壓縮未完成。'), safeCompactionBlockedReason(result.blockedReason)].filter(Boolean).join(' ') })
          if (selection.current === scope) await pageHistory(selectedWorkspaceId, selectedSessionId, cursorRef.current)
        },
        queue,
        queueResumable: currentQueue?.resumable,
        onResumeQueue: usesDurableInput ? async (requested: readonly string[]) => {
          const current = () => selection.current === stopScope && disconnectRevision.current === stopGeneration
          if (!current() || running || sending || !currentQueue?.resumable || !projectReady) return
          const selected = new Set(requested)
          const inputIds = resumableInputIds(queue).filter(id => selected.has(id))
          if (!inputIds.length) return
          try {
            const result = await bridge.request({ kind: "desktop/session/input/resume-selected", workspaceId: selectedWorkspaceId, sessionId: selectedSessionId, inputIds }) as { resumed: boolean }
            if (result?.resumed !== true) throw new Error(t("目前無法繼續佇列。"))
            if (current()) setTaskActionFailure(undefined)
          } catch (reason) {
            if (current()) setTaskActionFailure({ scope: stopScope, message: reason instanceof Error ? reason.message : String(reason) })
            throw reason
          } finally {
            if (current()) await refreshQueue(selectedWorkspaceId, selectedSessionId)
          }
        } : undefined,
        onStartNewTurn: usesDurableInput ? async (inputId: string) => {
          const current = () => selection.current === stopScope && disconnectRevision.current === stopGeneration
          const row = queue?.find(r => r.id === inputId), lifecycle = row && inputLifecycle(row)
          if (!current() || lifecycle?.state !== 'needs-confirmation' || lifecycle.reason === 'preparation-unconfirmed') return
          if (running || sending) throw new Error(t("目前仍有回合在執行，結束後才能另開回合。"))
          if (!projectReady) throw new Error(t("目前無法另開回合。"))
          try {
            const result = await bridge.request({ kind: "desktop/session/input/start-new-turn", workspaceId: selectedWorkspaceId, sessionId: selectedSessionId, inputId }) as StartNewTurnInputResult
            if (result?.started === true || (result?.started === false && result.reason === "already-settled")) return
            if (result?.started === false && result.reason === 'preparation-unconfirmed') throw new Error(t('待確認：準備已開始，但這段話尚未納入回合。'))
            throw new Error(t(result?.started === false && result.reason === "not-idle"
              ? "目前仍有回合在執行，結束後才能另開回合。" : "目前無法另開回合。"))
          } finally {
            if (current()) await refreshQueue(selectedWorkspaceId, selectedSessionId)
          }
        } : undefined,
        onResendNewInput: usesDurableInput ? async (inputId: string) => {
          const current = () => selection.current === stopScope && disconnectRevision.current === stopGeneration
          const row = queue?.find(r => r.id === inputId), state = row && inputLifecycle(row)
          if (!current() || !projectReady || state?.state !== 'needs-confirmation' || state.reason !== 'preparation-unconfirmed') return
          const key = 'ih:resend:' + JSON.stringify([selectedWorkspaceId, selectedSessionId, inputId])
          let token = resendTokens.current.get(key)
          try { token ??= sessionStorage.getItem(key) ?? undefined } catch { /* storage may be unavailable */ }
          token ??= crypto.randomUUID(); resendTokens.current.set(key, token)
          try { sessionStorage.setItem(key, token) } catch { /* keep it for this mounted window */ }
          try {
            const result = await bridge.request({ kind: 'desktop/session/input/resend-new-input', workspaceId: selectedWorkspaceId, sessionId: selectedSessionId, inputId, clientToken: token }) as ResendInputResult
            if (!result?.accepted || typeof result.inputId !== 'string' || !result.inputId || result.inputId === inputId) throw new Error(t('目前無法另開回合。'))
            resendTokens.current.delete(key)
            try { sessionStorage.removeItem(key) } catch { /* no stored token */ }
          } finally { if (current()) await refreshQueue(selectedWorkspaceId, selectedSessionId) }
        } : undefined,
        onSteer: sendInput("steer"),
        tasks,
        workState: workStateResult?.scope === selection.current ? workStateResult.view : undefined,
        workStateError: workStateFailure?.scope === selection.current ? workStateFailure.message : undefined,
        onRetryWorkState: () => { void refreshWorkState(selectedWorkspaceId, selectedSessionId) },
        onReloadSession: async () => {
          const scope = selection.current
          if (!scope.workspaceId || !scope.sessionId) return
          try {
            await bridge.request({ kind: "desktop/session/reload", workspaceId: scope.workspaceId, sessionId: scope.sessionId })
            await refreshWorkState(scope.workspaceId, scope.sessionId)
          } catch (reason) {
            setWorkStateFailure({ scope, message: reason instanceof Error ? reason.message : String(reason) })
          }
        },
        onWriteTodos: async (input: import("@i-harness/desktop-gateway/src/work-state.ts").DesktopTodoWriteInput) => {
          const scope = selection.current
          try {
            const view = await bridge.request({ kind: "desktop/session/todo/write", workspaceId: selectedWorkspaceId, sessionId: selectedSessionId, input }) as DesktopWorkStateView
            if (selection.current === scope) setWorkStateResult({ scope, view })
          } catch (error) { await refreshWorkState(selectedWorkspaceId, selectedSessionId); throw error }
        },
        taskError: taskActionFailure?.scope === selection.current ? taskActionFailure.message : queueError ?? taskError,
        historyError,
        historyNotice: historyCount === undefined ? undefined : t("歷史視窗已載入 {count} 筆；可使用會話搜尋查找其他內容。", { count: historyCount }),
        pending: pendingForSession(pending, selectedSessionId),
        onPrompt: sendInput("queue"),
        onCancel: async () => {
          const current = () => selection.current === stopScope && disconnectRevision.current === stopGeneration
          if (!stopTarget || !current()) return false
          try {
            const scope = { workspaceId: selectedWorkspaceId, sessionId: selectedSessionId }
            const request = stopTarget.kind === "input" ? { kind: "desktop/session/input/stop" as const, ...scope, inputId: stopTarget.inputId }
              : stopTarget.kind === "compact" ? { kind: "desktop/session/compact/cancel" as const, ...scope, operationId: stopTarget.operationId }
              : { kind: "session/cancel" as const, ...scope }
            let result = await bridge.request(request) as { cancelled?: boolean; reason?: string }
            if (stopTarget.kind === "legacy" && stopTarget.inputId && current() && result?.cancelled !== true && result?.reason === "not-found") {
              result = await bridge.request({ kind: "desktop/session/input/cancel", ...scope, inputId: stopTarget.inputId }) as { cancelled?: boolean; reason?: string }
            }
            if (current()) { setTaskActionFailure(undefined); void refreshQueue(selectedWorkspaceId, selectedSessionId) }
            return result?.cancelled === true
          } catch (reason) {
            if (current()) setTaskActionFailure({ scope: stopScope, message: reason instanceof Error ? reason.message : String(reason) })
            return false
          }
        },
        onCancelTask: (taskId: string) => {
          const scope = selection.current
          void bridge.request({ kind: "session/tasks/cancel", workspaceId: selectedWorkspaceId, sessionId: selectedSessionId, id: taskId })
            .then(() => { if (selection.current === scope) setTaskActionFailure(undefined); return refreshTasks(selectedWorkspaceId, selectedSessionId) })
            .catch((reason: unknown) => { if (selection.current === scope) setTaskActionFailure({ scope, message: reason instanceof Error ? reason.message : String(reason) }) })
        },
        onCancelQueue: (queueId: string) => {
          const current = () => selection.current === stopScope && disconnectRevision.current === stopGeneration
          if (!current()) return
          void (async () => {
            try {
              const reply = usesDurableInput
                ? await bridge.request({ kind: "desktop/session/input/cancel", workspaceId: selectedWorkspaceId, sessionId: selectedSessionId, inputId: queueId })
                : await bridge.request({ kind: "session/queue/cancel", workspaceId: selectedWorkspaceId, sessionId: selectedSessionId, id: queueId })
              if (!current()) return
              if ((reply as { cancelled?: boolean } | undefined)?.cancelled === true) {
                setSettledInputs(previous => {
                  const entries = previous?.scope === stopScope ? previous.entries : undefined
                  if (entries?.has(queueId)) return previous
                  return { scope: stopScope, entries: new Map(entries).set(queueId, { state: "cancelled" }) }
                })
              }
              setTaskActionFailure(undefined)
            } catch (reason) {
              if (current()) setTaskActionFailure({ scope: stopScope, message: reason instanceof Error ? reason.message : String(reason) })
            } finally {
              if (current()) await refreshQueue(selectedWorkspaceId, selectedSessionId)
            }
          })()
        },
        onReply: async ({ requestId, decision }: InteractionReply) => {
          const row = pending.find((candidate) => candidate.requestId === requestId)
          const sessionId = row?.sessionId ?? selectedSessionId
          await bridge.request({
            kind: "desktop/interaction/reply",
            workspaceId: selectedWorkspaceId,
            requestId,
            sessionId,
            decision,
          })
          // Deferral keeps the gateway's interrupted card. Only a final answer
          // closes it; a later cancel/expiry notification still owns removal.
          if (!(decision.kind === "question" && "deferred" in decision)) interactions.update(requestId)
          void refreshQueue(selectedWorkspaceId, sessionId)
          void refreshTasks(selectedWorkspaceId, sessionId)
        },
      }

  return (<>
    <Workbench
      onSandboxChange={(mode) => { if (selectedWorkspaceId === workspaceSelection.current.workspaceId) setSandbox({ mode, source: "settings", wired: true }) }}
      bridge={bridge}
      workspaces={workspaces}
      projects={projects}
      selectedProjectId={activeProjectId}
      projectContext={selectedSessionId
        ? !capabilitiesReady ? { status: "loading" }
          : !projectScopeSupported || projectError || currentBinding?.error ? { status: "unavailable" }
          : !selectedBinding || projects === undefined ? { status: "loading" }
          : { status: "ready", projectId: selectedBinding.projectId, projectName: projects.find(project => project.id === selectedBinding.projectId)?.name }
        : projects === undefined ? { status: projectError ? "unavailable" : "loading" }
          : { status: "ready", projectId: activeProjectId, projectName: projects.find(project => project.id === activeProjectId)?.name }}
      onProjectsChanged={refreshCatalogs}
      onSelectProject={(id) => {
        navigationVersion.current++
        setSelectedProjectId(id)
        const project = projects?.find((row) => row.id === id)
        const workspaceId = project && projectWorkspace(project, workspaces)
        if (workspaceId !== selection.current.workspaceId) setDashboard(undefined)
        setSelectedWorkspaceId(workspaceId); setSelectedSessionId(undefined)
        useUiStore.getState().setSurface(workspaceId ? "conversation" : "projects")
      }}
      onSelectSessionInWorkspace={selectSessionInWorkspace}
      onOpenNotification={openNotification}
      onManageSessionInWorkspace={async (workspaceId, sessionId, action, title) => {
        if (action === 'fork' || action === 'fork-fresh') {
          await forkCallbacks.current!.inWorkspace(workspaceId, sessionId, action); return
        }
        await bridge.request({ kind: "desktop/session/manage", workspaceId, sessionId, action, ...(title !== undefined ? { title } : {}) })
        if (selection.current.workspaceId === workspaceId) {
          if (changesSessionDashboard(action)) await refreshDashboard(workspaceId)
          if (action === "archive" && selection.current.workspaceId === workspaceId && selection.current.sessionId === sessionId) setSelectedSessionId(undefined)
        }
      }}
      dashboard={dashboard}
      readOpeningDashboard={readOpeningDashboard}
      attentionBySession={pending.reduce<Record<string, number>>((counts, row) => { counts[row.sessionId] = (counts[row.sessionId] ?? 0) + 1; return counts }, {})}
      capabilities={capabilities}
      capabilitiesReady={capabilitiesReady}
      sandbox={sandbox}
      error={(connection === "online" || connection === "idle") && /SdkConnectionError|sdk subprocess exited|sdk-connection/i.test(error ?? workspaceCatalogError ?? projectError ?? "") ? undefined : error ?? workspaceCatalogError ?? projectError}
      selectedWorkspaceId={selectedWorkspaceId}
      selectedSessionId={selectedSessionId}
      connection={selectedWorkspaceId ? connection : undefined}
      conversation={conversation}
      onSelectHistory={(target) => {
        const scope = selection.current
        const version = ++navigationVersion.current
        const surface = historySurfaceRevision.current
        const current = () => historyReadScope.isCurrent() && navigationVersion.current === version
          && historySurfaceRevision.current === surface
        if (!current()) return
        if (!Number.isSafeInteger(target.seq) || target.seq < 0) { setError("Invalid history position"); return }
        void bridge.request({ kind: "desktop/notifications/target", workspaceId: target.workspaceId, sessionId: target.sessionId }).then(value => {
          if (!current()) return
          const validated = value as { workspaceId: string; sessionId: string; projectId?: string }
          if (validated.workspaceId !== target.workspaceId || validated.sessionId !== target.sessionId) throw new Error("Invalid history target")
          if (target.workspaceId !== scope.workspaceId) setDashboard(undefined)
          setSelectedProjectId(validated.projectId); setHistoryTarget({ ...target }); setSelectedWorkspaceId(target.workspaceId); setSelectedSessionId(target.sessionId)
          useUiStore.getState().setSurface("conversation")
        }).catch(reason => { if (current()) setError(String(reason)) })
      }}
      onOpenProjectFile={(ref) => setProjectOpenFile({ ...ref })}
      onOpenExternalFile={(target) => setExternalOpenFile({ ...target, reference: { ...target.reference } })}
      onBatchSessions={async (workspaceId, command) => {
        const scope = selection.current
        const result = await bridge.request({ kind: "desktop/session/batch", workspaceId, command, confirmed: true }) as import("./session/SessionManager.tsx").ManageSessionBatchResult
        const successes = result.results.filter(row => row.ok)
        if (command.action === "delete") for (const row of successes) retireSessionDraft(workspaceId, row.sessionId)
        if (successes.length) {
          await Promise.all([refreshProjects(), refreshDashboard(workspaceId)])
          if (selection.current === scope && scope.workspaceId === workspaceId) {
            const current = successes.find(row => row.sessionId === scope.sessionId)
            if (current) {
              if (command.action === "archive" || command.action === "delete") { setHistoryTarget(undefined); setSelectedSessionId(undefined) }
              else if (command.action === "move") { setSelectedProjectId(command.projectId); setProjectBinding(undefined) }
            }
            setRetryNonce(value => value + 1)
          }
        }
        return result
      }}
      historicalView={historyTarget && historyTarget.workspaceId === selectedWorkspaceId && historyTarget.sessionId === selectedSessionId ? {
        selection: historyTarget, request: historyRequest, readScope: historyReadScope,
        onLatest: () => { navigationVersion.current++; scrollHistory.latest?.(); setHistoryTarget(undefined) },
        onForkAt: capabilities["session-fork-bootstrap"]?.includes("1") ? async target => {
          const scope = selection.current
          if (scope.workspaceId !== target.workspaceId || scope.sessionId !== target.sessionId) return
          await forkOperations.current!.run(target.workspaceId, target.sessionId, target.seq)
        } : undefined,
      } : undefined}
      review={{
        projectFiles: selectedWorkspaceId && capabilities["desktop-project-files"]?.includes("1") ? { selection: { workspaceId: selectedWorkspaceId, ...(selectedSessionId ? { sessionId: selectedSessionId } : {}), ...(selectedBinding?.projectId ? { projectId: selectedBinding.projectId } : activeProjectId ? { projectId: activeProjectId } : {}) }, request: projectFileRequest, openFile: projectOpenFile, externalOpenFile } : undefined,
        onSaveFile: async (path, text, expectedRevision) => {
          if (!selectedWorkspaceId) throw new Error("No workspace selected")
          return await bridge.request({ kind: "desktop/review/file/save", workspaceId: selectedWorkspaceId, path, text, expectedRevision }) as import("./review/SourceFileEditor.tsx").ReviewSaveResult
        },
        error: reviewError,
        selected: reviewSelected,
        diff: reviewDiff,
        preview: reviewPreview,
        onSelect: (path, mode) => { void selectReview(path, mode) },
        onRefresh: () => {
          if (!selectedWorkspaceId || !reviewSelected) return
          const { path, mode } = reviewSelected
          if (mode === "preview") { void selectReview(path, mode); return }
          const scope = workspaceSelection.current
          const ticket = ++reviewRequest.current
          void bridge.request({ kind: "desktop/review/changes", workspaceId: selectedWorkspaceId }).then(value => {
            const changes = value as ReviewChanges
            if (workspaceSelection.current !== scope || reviewRequest.current !== ticket) return
            if (changes.kind === "ok" && changes.files.some(file => file.path === path && file.canDiff)) {
              void selectReview(path, mode)
              return
            }
            setReviewError(undefined)
            setReviewSelected(undefined)
            setReviewDiff(undefined)
            setReviewPreview(undefined)
          }).catch(reason => {
            if (workspaceSelection.current === scope && reviewRequest.current === ticket) setReviewError(reason instanceof Error ? reason.message : String(reason))
          })
        },
      }}
      onSelectWorkspace={(workspaceId, projectId) => {
        navigationVersion.current++
        setHistoryTarget(undefined)
        setSelectedProjectId(projectId)
        if (workspaceId !== selectedWorkspaceId) {
          setSelectedWorkspaceId(workspaceId)
          setDashboard(undefined)
        }
        setSelectedSessionId(undefined)
      }}
      onSelectSession={(id) => { navigationVersion.current++; setHistoryTarget(undefined); setSelectedSessionId(id) }}
      onRewindComplete={(workspaceId, sessionId) => {
        if (selection.current.workspaceId !== workspaceId) return
        void refreshDashboard(workspaceId)
        if (selection.current.sessionId === sessionId) setRetryNonce((value) => value + 1)
      }}
      onManageSession={async (sessionId, action, title) => {
        if (!selectedWorkspaceId) return
        if (action === 'fork' || action === 'fork-fresh') {
          await forkCallbacks.current!.inSelection(selectedWorkspaceId, sessionId, action); return
        }
        const scope = selection.current
        await bridge.request({ kind: "desktop/session/manage", workspaceId: selectedWorkspaceId, sessionId, action, ...(title !== undefined ? { title } : {}) })
        if (changesSessionDashboard(action)) await refreshDashboard(selectedWorkspaceId)
        if (selection.current !== scope) return
        if (action === "archive" && selectedSessionId === sessionId) setSelectedSessionId(undefined)
      }}
      onRetry={() => {
        forkOperations.current!.retireNavigation()
        setError(undefined)
        if (selectedWorkspaceId === undefined) { setRetryNonce(current => current + 1); return }
        const reconnecting = workspaceConnections.set(selectedWorkspaceId, "reconnecting")
        const recoveryScope = workspaceSelection.current, recoveryNonce = retryNonce
        void bridge.request({ kind: 'desktop/runtime/recover', workspaceId: selectedWorkspaceId }).then(
          () => { if (workspaceSelection.current === recoveryScope) setRetryNonce(current => current === recoveryNonce ? current + 1 : current) },
          reason => { if (workspaceSelection.current === recoveryScope && workspaceConnections.get(selectedWorkspaceId) === reconnecting) {
            workspaceConnections.setIfCurrent(selectedWorkspaceId, reconnecting, "offline")
            setError(reason instanceof Error ? reason.message : String(reason))
          } },
        )
      }}
      onSessionsChanged={(createdWorkspaceId) => {
        if (createdWorkspaceId) void refreshWorkspaces().catch(() => {})
        if (selectedWorkspaceId !== undefined) void forkOperations.current!.refresh(selectedWorkspaceId)
      }}
    />
    {notificationUnavailable ? <div role="alert" className="notification-target-error">
      <span>{locale === "en" ? "This conversation could not be opened. Check whether it was archived or its workspace was removed." : "無法開啟通知中的會話。請確認會話是否已封存，或工作區是否已移除。"}</span>
      <button type="button" className="link-button" onClick={() => setNotificationUnavailable(false)}>{locale === "en" ? "Dismiss" : "關閉"}</button>
    </div> : null}
    <RuntimeFeedback bridge={bridge} workspaceId={selectedWorkspaceId} sessionId={selectedSessionId} onOpenLog={useUiStore.getState().openRuntimeLog} />
    </>
  )
}
