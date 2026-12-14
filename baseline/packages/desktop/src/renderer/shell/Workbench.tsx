import { useEffect, useMemo, useId, useRef, useState, useCallback, lazy, Suspense, type CSSProperties, type ReactNode } from "react"
import { Activity, ArrowLeft, Bell, Brain, Code2, Command, FileDiff, FileText, FolderOpen, GitBranch, Globe, ListTodo, PanelLeft, PanelRight, Search, ShieldCheck, Target, TerminalSquare, UsersRound, Wrench, type LucideIcon } from "lucide-react"
import { BrowserPane } from "../browser/BrowserPane.tsx"
import { ContextComposerUsage, ContextUsageSidebar, ContextUsagePage } from "../session/ContextUsage.tsx"
import { ContextSessionRecords } from "../session/ContextSessionRecords.tsx"
import type { WireEvent } from "../session/history-events.ts"
import { SessionContextScope, WithSessionContext } from "../session/SessionContextScope.tsx"
import { WorkbenchTools, type WorkbenchTool } from "./WorkbenchTools.tsx"
import { CommandPalette } from "./CommandPalette.tsx"
import { useUiStore } from "./ui-store.ts"
import { displayError } from "../design/error-display.ts"
import { useText, useLocale } from "../design/i18n.ts"
import { MemoryPane } from "../memory/MemoryPane.tsx"
import { SessionSearch } from "../session/SessionSearch.tsx"
import { SessionHistoryView, type SessionHistoryViewProps } from "../session/SessionHistoryView.tsx"
import { ConversationBranches } from "../session/ConversationBranches.tsx"
import type { HistorySelection } from "../session/SessionSearch.tsx"
import { SettingsPane } from "../settings/SettingsPane.tsx"
const TerminalPane = lazy(() => import("../terminal/TerminalPane.tsx").then((module) => ({ default: module.TerminalPane })))
import { useAppearance, usePreferences } from "../design/preferences.ts"
import type { SessionOperation } from "../session/use-session-operation.ts"
import type { RecordedResultReader } from "../session/result-pages.ts"
import type { ResultPageResult } from "@i-harness/sdk"
import type { AgentTaskView, SessionDashboardResult, SessionQueueItem } from "@i-harness/sdk"
import type { SandboxState } from "../../main/sdk-runtime.ts"
import type { WorkspaceEntry } from "../../main/workspaces.ts"
import type { ProjectEntry } from "../../main/projects.ts"
import { ProjectSidebar, type ProjectSidebarProps } from "./ProjectSidebar.tsx"
import { SettingsDialog } from "../settings/SettingsDialog.tsx"
import type { DesktopBridge, NotificationOpenTarget, WorkspaceConnection } from "../../shared/bridge.ts"
import { Composer, NewTaskComposer, captureSessionSubmission, readDraft, writeDraft, boundedDraft, useComposerSending, type ComposerProps } from "../session/Composer.tsx"
import { pendingUserQueue } from "../session/queue-view.ts"
import { InputConfirmations, PendingInputStatus, UnsentInputHistory } from "../session/InputQueue.tsx"
import { WorktreeIndicator } from "../session/WorktreePicker.tsx"
import { ComposerProjectContext, type ComposerProjectState } from "../session/ComposerProjectContext.tsx"
import { projectHistoryTimeline, type TimelineRow } from "../session/project.ts"
import type { HistoryScroll } from "../session/use-history-scroll.ts"
import { ExecutionPane } from "../session/ExecutionPane.tsx"
import { InstructionsPane } from '../session/InstructionsPane.tsx'
import { AgentProcessesPane } from "../session/AgentProcessesPane.tsx"
import { DiagnosticsPane } from "../settings/DiagnosticsPane.tsx"
import type { ExternalFileTarget, FileNavigation, ProjectFileTarget } from "../session/file-navigation.ts"
import { TaskPane } from "../session/TaskPane.tsx"
import { TodoProgress } from "../session/TodoProgress.tsx"
import { WorkflowPane } from "../session/WorkflowPane.tsx"
import { SubagentPane } from "../session/SubagentPane.tsx"
import { SchedulePane } from "../session/SchedulePane.tsx"
import { Timeline } from "../session/Timeline.tsx"
import { PendingPanel, type InteractionReply } from "../interaction/PendingPanel.tsx"
import type { PendingInteraction } from "../interaction/pending.ts"
import { ReviewPane, type ReviewText } from "../review/ReviewPane.tsx"
import { ProjectFilesPane } from "../review/ProjectFilesPane.tsx"
import { SessionChangesPane } from "../review/SessionChangesPane.tsx"
import { ProjectGitPane } from "../review/ProjectGitPane.tsx"
import { NavigationRail } from "./NavigationRail.tsx"
import { TitleBar } from "./TitleBar.tsx"
import { useSidebarNavigation } from "./use-sidebar-navigation.ts"
import { ReviewResizeHandle } from "../review/ReviewResizeHandle.tsx"
import { PaneResizeHandle } from "./PaneResizeHandle.tsx"
import { PaneTabs } from "../vendor/zcode/PaneTabs.tsx"
import { SessionModelPicker } from "../session/SessionModelPicker.tsx"
import { SessionManager, type ManageSession } from "../session/SessionManager.tsx"
import type { SessionModelSelection, SessionModelState } from "@i-harness/sdk"
import type { DesktopWorkStateView } from "@i-harness/desktop-gateway/src/work-state.ts"

const primaryPaneIds = ["files", "changes", "tasks", "context"] as const
type PrimaryPaneId = typeof primaryPaneIds[number]
type WorkPaneId = PrimaryPaneId | "browser" | "terminal" | "diagnostics" | "execution" | "processes" | "instructions" | "subagents" | "workflow" | "reminders"
function isPrimaryPane(id: WorkPaneId): id is PrimaryPaneId {
  return primaryPaneIds.some(pane => pane === id)
}

function contextModelKey(model: SessionModelState | undefined, revision: number): string {
  return JSON.stringify(model?.status === "ready"
    ? [revision, model.providerId, model.modelId, model.protocol, model.reasoningEffort]
    : [revision, model?.status])
}

export interface ConversationView {
  rows: TimelineRow[]
  recentEvents?: readonly WireEvent[]
  history?: HistoryScroll
  assistantPreview?: import("../session/event-window.ts").AssistantPreview
  reasoningText?: ReadonlyMap<string, string>
  loading?: boolean
  canSend: boolean
  projectReady?: boolean
  sendReason?: string
  executionError?: string
  running: boolean
  stopTarget?: ComposerProps["stopTarget"]
  modelLabel?: string
  modelState?: SessionModelState
  onSetModel?(selection: SessionModelSelection): Promise<void>
  operation?: SessionOperation
  canCompact?: boolean
  onCompact?(instructions?: string): Promise<void>
  queue?: SessionQueueItem[]
  queueResumable?: boolean
  onResumeQueue?(inputIds: readonly string[]): Promise<void>
  onStartNewTurn?(inputId: string): Promise<void>
  onResendNewInput?(inputId: string): Promise<void>
  onSteer?: ComposerProps["onSteer"]
  tasks?: AgentTaskView[]
  workState?: DesktopWorkStateView
  workStateError?: string
  onRetryWorkState?(): void
  onReloadSession?(): Promise<void>
  onWriteTodos?(input: import("@i-harness/desktop-gateway/src/work-state.ts").DesktopTodoWriteInput): Promise<void>
  taskError?: string
  historyError?: string
  historyNotice?: string
  pending: PendingInteraction[]
  onPrompt: ComposerProps["onPrompt"]
  onCancel: ComposerProps["onCancel"]
  onCancelTask(taskId: string): void
  onCancelQueue(queueId: string): void
  onReply(reply: InteractionReply): Promise<void>
}

export interface ReviewView {
  projectFiles?: import("../review/ProjectFilesPane.tsx").ProjectFilesPaneProps
  onSaveFile?: import("../review/ReviewPane.tsx").ReviewPaneProps["onSaveFile"]
  error?: string
  selected?: { path: string; mode: "diff" | "preview" }
  diff?: ReviewText
  preview?: ReviewText
  onSelect(path: string, mode: "diff" | "preview"): void
  onRefresh(): void
}

export interface WorkbenchProps {
  onSelectHistory?(selection: HistorySelection): void
  historicalView?: SessionHistoryViewProps
  onOpenProjectFile?(ref: ProjectFileTarget): void
  onOpenExternalFile?(target: ExternalFileTarget): void
  onBatchSessions?(workspaceId: string, command: import("../session/SessionManager.tsx").ManageSessionBatchCommand): Promise<import("../session/SessionManager.tsx").ManageSessionBatchResult>
  bridge: DesktopBridge
  workspaces: WorkspaceEntry[]
  projects?: ProjectEntry[]
  selectedProjectId?: string
  projectContext?: ComposerProjectState
  onProjectsChanged?(): Promise<void>
  onSelectProject?(id: string): void
  onSelectSessionInWorkspace?(workspaceId: string, sessionId: string, projectId?: string): void
  onOpenNotification?(target: NotificationOpenTarget, signal: AbortSignal): Promise<void>
  onManageSessionInWorkspace?(workspaceId: string, sessionId: string, action: Parameters<ManageSession>[1], title?: string): Promise<void>
  dashboard?: SessionDashboardResult
  readOpeningDashboard?: ProjectSidebarProps["readOpeningDashboard"]
  attentionBySession?: Record<string, number>
  connection?: WorkspaceConnection
  capabilities: Record<string, string[]>
  capabilitiesReady?: boolean
  sandbox?: SandboxState
  error?: string
  selectedWorkspaceId?: string
  selectedSessionId?: string
  conversation?: ConversationView
  review?: ReviewView
  onRetry?(): void
  onSelectWorkspace(workspaceId: string, projectId?: string): void
  onSelectSession(sessionId: string): void
  onManageSession?: ManageSession
  onRewindComplete?: (workspaceId: string, sessionId: string) => void
  onSessionsChanged?(createdWorkspaceId?: string): void
  onSandboxChange?(mode: SandboxState["mode"]): void
}

export function Workbench({
  bridge,
  workspaces,
  projects,
  selectedProjectId,
  projectContext,
  onProjectsChanged,
  onSelectProject,
  onSelectSessionInWorkspace,
  onOpenNotification,
  onManageSessionInWorkspace,
  dashboard,
  readOpeningDashboard,
  attentionBySession,
  connection,
  capabilities,
  capabilitiesReady,
  error,
  selectedWorkspaceId,
  selectedSessionId,
  onSelectWorkspace,
  onSelectSession,
  onSelectHistory,
  historicalView,
  onOpenProjectFile,
  onOpenExternalFile,
  onBatchSessions,
  onManageSession,
  onRewindComplete,
  onSessionsChanged,
  onSandboxChange,
  conversation,
  review,
  onRetry,
}: WorkbenchProps) {
  const t = useText()
  const canReadResults = capabilities["session-result-read"]?.includes("1") === true
  const resultReader = useMemo<RecordedResultReader | undefined>(() => canReadResults && selectedWorkspaceId && selectedSessionId ? {
    workspaceId:selectedWorkspaceId, sessionId:selectedSessionId,
    readPage: query => bridge.request({kind:"session/result/read",workspaceId:selectedWorkspaceId,sessionId:selectedSessionId,...query}) as Promise<ResultPageResult>,
  } : undefined, [bridge,canReadResults,selectedWorkspaceId,selectedSessionId])
  const historyWorkspaceId = historicalView?.selection.workspaceId, historySessionId = historicalView?.selection.sessionId
  const historyResultReader = useMemo<RecordedResultReader | undefined>(() => canReadResults && historyWorkspaceId === selectedWorkspaceId && historySessionId && historyWorkspaceId ? {
    workspaceId:historyWorkspaceId, sessionId:historySessionId,
    readPage: query => bridge.request({kind:"session/result/read",workspaceId:historyWorkspaceId,sessionId:historySessionId,...query}) as Promise<ResultPageResult>,
  } : undefined, [bridge,canReadResults,historyWorkspaceId,historySessionId,selectedWorkspaceId])
  const english = useLocale(state => state.locale) === "en"
  const draftRequest = useCallback((request: import("../../shared/attachment-drafts.ts").DraftRequest) => bridge.request(request) as Promise<import("../../shared/attachment-drafts.ts").DurableDraft>, [bridge])
  const authoringRequest = useCallback((request: import("../../shared/bridge.ts").DesktopRequest) => bridge.request(request), [bridge])
  const [manager, setManager] = useState<{ workspaceId: string; archived?: boolean; sessionId?: string }>()
  const drawer = useSidebarNavigation(manager !== undefined && !!(onManageSessionInWorkspace || manager.workspaceId === selectedWorkspaceId && onManageSession))
  useAppearance()
  const sidebarCollapsed = usePreferences((state) => state.sidebarCollapsed)
  const preferredSidebarWidth = useUiStore(state => state.sidebarWidth)
  const setSidebarWidth = useUiStore(state => state.setSidebarWidth)
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth)
  useEffect(() => {
    const resized = () => setViewportWidth(window.innerWidth)
    window.addEventListener("resize", resized)
    return () => window.removeEventListener("resize", resized)
  }, [])
  const [managerBusy, setManagerBusy] = useState(false)
  const managerOwner = useRef(manager)
  managerOwner.current = manager
  const [sessionRevisionsByWorkspace, setSessionRevisionsByWorkspace] = useState<ReadonlyMap<string, number>>(() => new Map())
  const refreshWorkspaceSessions = useCallback((workspaceId: string) => {
    setSessionRevisionsByWorkspace(previous => {
      const next = new Map(previous)
      next.set(workspaceId, (previous.get(workspaceId) ?? 0) + 1)
      return next
    })
  }, [])
  const manageSourceSession = useCallback(async (workspaceId: string, sessionId: string, action: Parameters<ManageSession>[1], title?: string) => {
    if (onManageSessionInWorkspace) {
      if (title === undefined) await onManageSessionInWorkspace(workspaceId, sessionId, action)
      else await onManageSessionInWorkspace(workspaceId, sessionId, action, title)
    } else if (workspaceId === selectedWorkspaceId && onManageSession) {
      if (title === undefined) await onManageSession(sessionId, action)
      else await onManageSession(sessionId, action, title)
    }
    else throw new Error("Conversation management unavailable")
    refreshWorkspaceSessions(workspaceId)
  }, [onManageSessionInWorkspace, onManageSession, selectedWorkspaceId, refreshWorkspaceSessions])
  const [managerOwners, setManagerOwners] = useState<Record<string, string | undefined>>()
  const workspaceScope = useRef({ id: selectedWorkspaceId, sessionId: selectedSessionId, projectId: selectedProjectId })
  if (workspaceScope.current.id !== selectedWorkspaceId || workspaceScope.current.sessionId !== selectedSessionId || workspaceScope.current.projectId !== selectedProjectId) workspaceScope.current = { id: selectedWorkspaceId, sessionId: selectedSessionId, projectId: selectedProjectId }
  const contextModelOwner = useRef({ bridge, scope: workspaceScope.current })
  if (contextModelOwner.current.bridge !== bridge || contextModelOwner.current.scope !== workspaceScope.current) contextModelOwner.current = { bridge, scope: workspaceScope.current }
  const currentContextModelOwner = contextModelOwner.current
  const [contextModelRevision, setContextModelRevision] = useState(0)
  const [paneSelection, setPaneSelection] = useState<{ id: WorkPaneId; unavailable?: true }>({ id: "files" })
  const lastPrimaryPane = useRef<PrimaryPaneId>("files")
  const hasWorkspace = selectedWorkspaceId !== undefined
  const hasSession = hasWorkspace && selectedSessionId !== undefined
  const supports = (name: string) => capabilities[name]?.includes("1") === true
  const panes: Record<WorkPaneId, { label: string; icon: LucideIcon; available: boolean }> = {
    files: { label: t("檔案"), icon: FolderOpen, available: true },
    changes: { label: t("變更"), icon: FileDiff, available: hasSession },
    tasks: { label: t("工作"), icon: ListTodo, available: hasSession },
    context: { label: t("上下文"), icon: Brain, available: hasSession && supports("session-context") && !!conversation },
    browser: { label: t("瀏覽器"), icon: Globe, available: hasWorkspace },
    terminal: { label: t("終端"), icon: TerminalSquare, available: hasWorkspace && supports("desktop-terminal") },
    diagnostics: { label: english ? "Tool diagnostics" : "工具與環境診斷", icon: Wrench, available: hasWorkspace && supports("desktop-environment-diagnostics") },
    execution: { label: "Code Mode", icon: Code2, available: hasSession && supports("desktop-execution") },
    processes: { label: english ? "Agent processes" : "Agent 程序", icon: Activity, available: hasSession && supports("desktop-agent-processes") },
    instructions: { label: english ? "Instructions" : "指令來源", icon: FileText, available: hasSession && supports("desktop-instructions") },
    subagents: { label: t("子代理"), icon: UsersRound, available: hasSession && supports("desktop-subagent-catalog") },
    workflow: { label: t("工作流程"), icon: Target, available: hasSession && supports("desktop-workflow") },
    reminders: { label: t("提醒"), icon: Bell, available: hasSession && supports("desktop-schedule") },
  }
  const fallbackPane = panes[lastPrimaryPane.current].available ? lastPrimaryPane.current : "files"
  const workPaneTab = panes[paneSelection.id].available ? paneSelection.id : fallbackPane
  const primaryPaneOpen = isPrimaryPane(workPaneTab)
  const hasWork = !!(conversation?.workState?.goal || conversation?.workState?.todos?.length || conversation?.tasks?.length
    || conversation?.queue?.length || conversation?.taskError || conversation?.workStateError)
  const primaryTabs = primaryPaneIds
    .filter(id => panes[id].available && (id !== "tasks" || hasWork || workPaneTab === "tasks"))
    .map(id => ({ id, label: panes[id].label }))
  const [gitOpen, setGitOpen] = useState(false)
  const [gitMode, setGitMode] = useState<"review">()
  const [branchesOpen, setBranchesOpen] = useState(false)
  const [gitBusy, setGitBusy] = useState(false)
  const [paletteOpen, setPaletteOpen] = useState(false)
  useEffect(() => { setBranchesOpen(false) }, [selectedWorkspaceId, selectedSessionId])
  useEffect(() => {
    function openPalette(event: KeyboardEvent) {
      if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229
        || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "k") return
      if (event.target instanceof Element && event.target.closest(".terminal-pane, .cm-editor, [role=dialog]")) return
      if (document.querySelector(".settings-dialog-backdrop:not([hidden]):not([inert])")) return
      event.preventDefault()
      setPaletteOpen(true)
    }
    window.addEventListener("keydown", openPalette)
    return () => window.removeEventListener("keydown", openPalette)
  }, [])
  useEffect(() => { setGitOpen(false) }, [selectedProjectId])
  const [workflowSection, setWorkflowSection] = useState<"goal" | "jobs" | "reviews">("goal")
  useEffect(() => {
    if (workPaneTab !== paneSelection.id) setPaneSelection({ id: workPaneTab, unavailable: true })
  }, [workPaneTab, paneSelection.id])
  const managerWorkspaceId = manager?.workspaceId
  const managerWorkspaceRevision = managerWorkspaceId === undefined ? undefined : sessionRevisionsByWorkspace.get(managerWorkspaceId)
  useEffect(() => {
    const workspaceId = managerWorkspaceId
    setManagerOwners(undefined)
    if (!workspaceId) return
    let active = true
    void bridge.request({ kind: "desktop/session/navigation/state", workspaceId }).then(value => {
      if (active && value && typeof value === "object") setManagerOwners(Object.fromEntries(Object.entries(value).map(([id, row]) => [id, (row as { projectId?: string }).projectId])))
    }).catch(() => undefined)
    return () => { active = false }
  }, [bridge, managerWorkspaceId, managerWorkspaceRevision])
  const openManager = (workspaceId: string, sessionId?: string, archived = false) => { setManagerBusy(false); setManager({ workspaceId, sessionId, archived }) }
  const managerManage = manager ? onManageSessionInWorkspace ? (id: string, action: Parameters<ManageSession>[1], title?: string) => onManageSessionInWorkspace(manager.workspaceId, id, action, title) : manager.workspaceId === selectedWorkspaceId ? onManageSession : undefined : undefined
  const batchRequest = useCallback(async (workspaceId: string, command: import("../session/SessionManager.tsx").ManageSessionBatchCommand) => {
    if (!onBatchSessions) throw new Error("Session batch management unavailable")
    const result = await onBatchSessions(workspaceId, command)
    if (result.results.some(row => row.ok)) refreshWorkspaceSessions(workspaceId)
    return result
  }, [onBatchSessions, refreshWorkspaceSessions])
  const workPaneId = useId()
  const surface = useUiStore((state) => state.surface)
  const setSurface = useUiStore((state) => state.setSurface)
  const contextPageOpen = surface === "context" && panes.context.available
  useEffect(() => {
    if (surface === "context" && !panes.context.available) setSurface("conversation")
  }, [surface, panes.context.available, setSurface])
  const memoryOpen = surface === "memory"
  const setMemoryOpen = (open: boolean | ((current: boolean) => boolean)) => setSurface((typeof open === "function" ? open(memoryOpen) : open) ? "memory" : "conversation")
  const reviewOpen = useUiStore((state) => state.reviewOpen)
  const reviewWidth = useUiStore((state) => state.reviewWidth)
  const setReviewWidth = useUiStore((state) => state.setReviewWidth)
  const [contextWidth, setContextWidth] = useState<number>()
  const toggleReview = useUiStore((state) => state.toggleReview)
  function selectPane(id: WorkPaneId) {
    if (isPrimaryPane(id)) lastPrimaryPane.current = id
    setPaneSelection({ id })
  }
  function openPane(id: WorkPaneId) {
    if (!panes[id].available) return
    setSurface("conversation")
    if (!reviewOpen) toggleReview()
    selectPane(id)
  }
  function backToReview() {
    selectPane(fallbackPane)
    requestAnimationFrame(() => document.getElementById(`${workPaneId}-${fallbackPane}`)?.focus())
  }
  function paneTools(ids: readonly WorkPaneId[]): WorkbenchTool[] {
    return ids.filter(id => panes[id].available).map(id => {
      const { label, icon: Icon } = panes[id]
      return { id, label, icon: <Icon size={16} />, selected: reviewOpen && workPaneTab === id, open: () => openPane(id) }
    })
  }
  const todoFocusScope = useRef<{ workspaceId?: string; sessionId?: string } | undefined>(undefined)
  function focusTodoEditor() {
    const panel = document.getElementById(`${workPaneId}-panel`)
    const target = panel?.querySelector<HTMLElement>(".todo-edit-input") ?? panel?.querySelector<HTMLElement>(".todo-add-button:not(:disabled)") ?? panel?.querySelector<HTMLElement>(".task-pane button:not(:disabled)")
    target?.focus()
  }
  function openTodoEditor() {
    if (reviewOpen && workPaneTab === "tasks") { focusTodoEditor(); return }
    todoFocusScope.current = { workspaceId: selectedWorkspaceId, sessionId: selectedSessionId }
    openPane("tasks")
  }
  useEffect(() => {
    const requested = todoFocusScope.current
    if (!requested) return
    if (requested.workspaceId !== selectedWorkspaceId || requested.sessionId !== selectedSessionId) { todoFocusScope.current = undefined; return }
    if (reviewOpen && workPaneTab === "tasks") { todoFocusScope.current = undefined; focusTodoEditor() }
  }, [reviewOpen, workPaneTab, selectedWorkspaceId, selectedSessionId])
  const sessionRow = dashboard?.sessions.find(row => row.id === selectedSessionId)
  const sessionTitle = sessionRow?.title ?? t("未命名會話")
  function openWorkflow(name: string) {
    if (name === "settings") { setSurface("settings"); return }
    if (!panes.workflow.available) return
    setWorkflowSection(name === "jobs" || name === "reviews" ? name : "goal")
    openPane("workflow")
  }
  const workspaceTitle = selectedWorkspaceId ? t("未分類會話") : t("尚未選擇會話")
  const selectedProject = projects?.find((project) => project.id === selectedProjectId)
  const composerSending = useComposerSending(selectedWorkspaceId, selectedSessionId ?? `new-task:${selectedProjectId ?? "unassigned"}`)
  const displayProject = selectedProject
  const selectedWorkspace = workspaces.find(folder => folder.id === selectedWorkspaceId)
  const isolatedSession = selectedWorkspace?.worktree && selectedSessionId ? { workspaceId: selectedWorkspace.id, sessionId: selectedSessionId } : undefined
  const newSessionWorkspaceId = selectedProject
    ? [selectedProject.primaryWorkspaceId, ...selectedProject.workspaceIds].find(id => id !== undefined && selectedProject.workspaceIds.includes(id) && workspaces.some(folder => folder.id === id))
    : selectedProjectId === undefined ? selectedWorkspaceId : undefined
  const canCreate = capabilities["session-create"]?.includes("1") === true
  const fileProjectMembers = projects?.find(project => project.id === review?.projectFiles?.selection.projectId)?.workspaceIds
  const fileProjectRoots = review?.projectFiles ? workspaces.filter(row => isolatedSession || !review.projectFiles?.selection.projectId
    ? row.id === selectedWorkspaceId : fileProjectMembers?.includes(row.id)).map(row => ({ workspaceId: row.id, path: row.path })) : undefined
  const fileMembershipRevision = fileProjectRoots ? JSON.stringify(fileProjectRoots.map(root => [root.workspaceId, root.path] as const).sort((left, right) => left[0].localeCompare(right[0]))) : undefined
  const fileNavigation: FileNavigation | undefined = review && selectedWorkspaceId && (capabilities["desktop-review"]?.includes("1") || review.projectFiles) ? {
    workspaceId: selectedWorkspaceId, workspacePath: workspaces.find(row => row.id === selectedWorkspaceId)?.path ?? "",
    projectRoots: fileProjectRoots,
    onOpenProjectFile: review.projectFiles && onOpenProjectFile ? ref => { openPane("files"); onOpenProjectFile({ ...ref }) } : undefined,
    onOpenExternalFile: review.projectFiles && onOpenExternalFile && capabilities["desktop-project-content-search"]?.includes("1") ? target => { openPane("files"); onOpenExternalFile({ ...target, reference: { ...target.reference } }) } : undefined,
    onOpenFile: path => { openPane("files"); review.onSelect(path, "preview") },
  } : undefined

  function createSession(workspaceId: string | undefined, projectId?: string) {
    if (!canCreate || workspaceId === undefined) return
    drawer.closeTemporary()
    drawer.setOpen(false)
    setSurface("conversation")
    onSelectWorkspace(workspaceId, projectId)
  }
  const toolGroups = [
    { label: english ? "Project" : "專案", items: [
      ...paneTools(["files", "browser", "terminal"]),
      ...(supports("desktop-memory") ? [{ id: "memory", label: t(memoryOpen ? "返回會話" : "工作區記憶"), icon: <Brain size={16} />, selected: memoryOpen, open: () => setMemoryOpen(open => !open) }] : []),
    ] },
    { label: english ? "Conversation" : "會話", items: paneTools(["context", "changes", "instructions", "reminders"]) },
    { label: english ? "Work and collaboration" : "工作與協作", items: [
      ...paneTools(["tasks", "subagents"]),
      ...(panes.workflow.available ? ([["goal", "Goal / Plan", Target], ["jobs", t("背景工作"), ListTodo], ["reviews", t("代審"), ShieldCheck]] as const)
        .map(([id, label, Icon]) => ({ id, label, icon: <Icon size={16} />, open: () => openWorkflow(id) })) : []),
    ] },
    { label: english ? "Diagnostics and execution" : "診斷與執行", items: paneTools(["diagnostics", "execution", "processes"]) },
  ]

  const settingsVisited = useRef(surface === "settings")
  if (surface === "settings") settingsVisited.current = true
  const settingsPane = settingsVisited.current ? <SettingsPane catalog={projects && onProjectsChanged ? { projects, workspaces, onChanged: onProjectsChanged } : undefined}
    onOpenProject={onSelectProject ? project => { onSelectProject(project.id); setSurface("conversation"); drawer.openProject() } : undefined} active={surface === "settings"} sessionId={selectedSessionId} onOpenNotification={onOpenNotification} capabilitiesReady={capabilitiesReady} onSandboxChange={onSandboxChange} onUseResource={selectedWorkspaceId && selectedSessionId ? (prefix) => {
    const draft = readDraft(selectedWorkspaceId, selectedSessionId)
    const next = draft.startsWith(prefix) ? draft : prefix + draft
    if (boundedDraft(next) !== next) throw new Error(t("草稿已達上限，請先整理內容。"))
    writeDraft(selectedWorkspaceId, selectedSessionId, next)
    setSurface("conversation")
  } : undefined} capabilities={capabilities} bridge={bridge} workspace={workspaces.find((row) => row.id === selectedWorkspaceId)} onClose={() => setSurface("conversation")} /> : null

  const pageOpen = surface === "settings"
  const workScope = JSON.stringify([selectedWorkspaceId, selectedSessionId])
  const visitedWork = useRef({ scope: workScope, tabs: new Set<string>() })
  const visitedWorkspacePanes = useRef({ scope: selectedWorkspaceId, tabs: new Set<string>() })
  if (visitedWorkspacePanes.current.scope !== selectedWorkspaceId) visitedWorkspacePanes.current = { scope: selectedWorkspaceId, tabs: new Set() }
  if (visitedWork.current.scope !== workScope) visitedWork.current = { scope: workScope, tabs: new Set() }
  const workVisible = reviewOpen && !pageOpen && !contextPageOpen
  if (workVisible && selectedWorkspaceId && selectedSessionId && (workPaneTab === "workflow" || workPaneTab === "reminders" || workPaneTab === "changes")) visitedWork.current.tabs.add(workPaneTab)
  if (workVisible && selectedWorkspaceId && (workPaneTab === "browser" || workPaneTab === "terminal" || workPaneTab === "files")) visitedWorkspacePanes.current.tabs.add(workPaneTab)
  const showContext = panes.context.available && ((surface === "conversation" && !historicalView) || contextPageOpen || (workVisible && workPaneTab === "context"))
  const historyViewport = conversation?.history?.viewport
  const olderRows = useMemo(() => historyViewport ? projectHistoryTimeline(historyViewport.events) : undefined, [historyViewport])
  const toggleSidebar = drawer.toggle
  const navigate = (next: "settings" | "projects" | "plugins" | "search") => { drawer.closeTemporary(); setSurface(next) }
  const contextState: ComposerProjectState = projectContext ?? (conversation?.projectReady === false ? { status: "loading" }
    : projects === undefined ? { status: "unavailable" } : { status: "ready", ...(selectedProject ? { projectId: selectedProject.id, projectName: selectedProject.name } : {}) })
  const renderProjectPicker = (worktrees?: ReactNode) => <ComposerProjectContext context={contextState} projects={projects} workspaces={workspaces} editable={!selectedSessionId} disabled={composerSending}
    onSelect={onSelectProject ? id => { drawer.closeTemporary(); onSelectProject(id) } : undefined}
    onUnassign={selectedWorkspaceId ? () => onSelectWorkspace(selectedWorkspaceId, undefined) : undefined}
    onManage={onProjectsChanged ? () => navigate("projects") : undefined}>{worktrees}</ComposerProjectContext>
  const sidebarVisible = !pageOpen && (drawer.narrow ? drawer.open : !sidebarCollapsed || drawer.preview)
  const rightDocked = workVisible && viewportWidth >= 1180
  const sidebarMax = Math.max(200, Math.min(520, viewportWidth - 48 - (drawer.narrow ? 16 : 8 + 400 + (rightDocked ? 280 : 0))))
  const sidebarWidth = Math.min(preferredSidebarWidth, sidebarMax)
  const visibleSidebarWidth = pageOpen || drawer.narrow || sidebarCollapsed ? 0 : sidebarWidth
  const reviewMax = Math.max(1, Math.min(1200, viewportWidth - 48 - (rightDocked ? 8 + visibleSidebarWidth + 400 : 24)))
  const reviewMin = Math.min(280, reviewMax)
  const preferredReviewWidth = workPaneTab === "context" ? contextWidth ?? Math.round((viewportWidth - visibleSidebarWidth - 56) * 0.6) : reviewWidth
  const actualReviewWidth = Math.min(reviewMax, Math.max(reviewMin, preferredReviewWidth))
  const contextRecords = selectedWorkspaceId && selectedSessionId && conversation?.recentEvents
    ? <ContextSessionRecords key={workScope} bridge={bridge} workspaceId={selectedWorkspaceId} sessionId={selectedSessionId}
        recent={conversation.recentEvents} instructions={panes.instructions.available} /> : null

  return (
    <SessionContextScope bridge={bridge} workspaceId={showContext ? selectedWorkspaceId : undefined} sessionId={showContext ? selectedSessionId : undefined}
      refreshKey={contextModelKey(conversation?.modelState, contextModelRevision)}>
    <div className={workVisible ? "workbench review-open" : "workbench"} data-sidebar-collapsed={pageOpen || drawer.narrow || sidebarCollapsed} style={{ "--sidebar-width": `${sidebarWidth}px`, "--review-width": `${actualReviewWidth}px` } as CSSProperties}>
      <NavigationRail surface={surface} homeOpen={sidebarVisible} homeButtonRef={drawer.homeButton} onHome={drawer.homeClick} onHomePointerEnter={drawer.enterHome} onHomePointerLeave={drawer.leaveRegion}
        onCreate={() => createSession(newSessionWorkspaceId, selectedProject?.id)} canCreate={canCreate && newSessionWorkspaceId !== undefined}
        onProjects={onProjectsChanged ? () => navigate("projects") : undefined}
        onPlugins={() => navigate("plugins")}
        onSearch={selectedWorkspaceId && capabilities["desktop-session-search"]?.includes("1") ? () => navigate("search") : undefined}
        onSettings={() => navigate("settings")} />
      {drawer.narrow && drawer.open && !pageOpen ? <button type="button" className="sidebar-scrim" tabIndex={-1} aria-label={t("關閉側欄")} onClick={drawer.closeTemporary} /> : null}
      <div id="navigation-sidebar" ref={drawer.container} className={drawer.narrow ? "sidebar-container sidebar-drawer" : drawer.preview ? "sidebar-container sidebar-preview" : "sidebar-container"}
        hidden={!sidebarVisible} role={drawer.temporary && sidebarVisible ? "dialog" : undefined} aria-modal={drawer.narrow && drawer.open && sidebarVisible ? true : undefined} aria-label={drawer.temporary ? t("專案") : undefined}
        onPointerEnter={drawer.enterPanel} onPointerLeave={drawer.leaveRegion} onFocusCapture={drawer.enterPanel} onBlurCapture={drawer.preview ? drawer.leaveRegion : undefined}>
        {drawer.narrow ? <button type="button" className="drawer-close primary-button" onClick={drawer.closeTemporary}>{t("關閉側欄")}</button> : null}
        <div className="sidebar-view">
          {projects === undefined ? <nav className="sidebar" aria-label={t("專案")}><div className="brand">I-harness</div><p role="status" className="notice">{english ? "Loading projects…" : "正在讀取專案…"}</p><button type="button" className="link-button" onClick={() => { void onProjectsChanged?.().catch(() => undefined) }}>{t("重試")}</button></nav> : <ProjectSidebar
            bridge={bridge} sessionRevisionsByWorkspace={sessionRevisionsByWorkspace} onManageSessions={capabilities["desktop-sessions"]?.includes("1") && (onManageSessionInWorkspace || onManageSession) ? (workspaceId, sessionId) => openManager(workspaceId, sessionId) : undefined} projects={projects} workspaces={workspaces} selectedProjectId={selectedProjectId} selectedWorkspaceId={selectedWorkspaceId} selectedSessionId={selectedSessionId}
            visible={sidebarVisible} dashboard={dashboard} readOpeningDashboard={readOpeningDashboard} attentionBySession={attentionBySession} projectSelectionPending={!!selectedSessionId && contextState.status !== "ready"}
            onSelectProject={(id) => { drawer.closeTemporary(); onSelectProject?.(id) }}
            onSelectWorkspace={(id, projectId) => { drawer.closeTemporary(); setSurface("conversation"); onSelectWorkspace(id, projectId) }}
            onSelectSession={(workspaceId, sessionId, projectId) => { drawer.closeTemporary(); setMemoryOpen(false); setSurface("conversation"); if (onSelectSessionInWorkspace) onSelectSessionInWorkspace(workspaceId, sessionId, projectId); else if (workspaceId === selectedWorkspaceId) onSelectSession(sessionId) }}
            onManageSession={async (workspaceId, sessionId, action, title) => { if (action === "delete") throw new Error("Session deletion unavailable"); await manageSourceSession(workspaceId, sessionId, action, title) }} onManageArchived={(workspaceId) => openManager(workspaceId, undefined, true)}
            onProjects={() => navigate("projects")} onCreateSession={createSession} canCreate={canCreate}
          />}
        </div>
        {!drawer.temporary ? <PaneResizeHandle side="left" label={t("調整側欄寬度")} width={sidebarWidth} min={200} max={sidebarMax} defaultWidth={240} onResize={setSidebarWidth} /> : null}
      </div>
      {settingsPane ? <div className="settings-retained-host" hidden={surface !== "settings"}>{settingsPane}</div> : null}
      {surface === "settings" ? null : <>
      <main className="center-pane">
        <TitleBar bridge={bridge} title={surface === "memory" ? t("工作區記憶") : surface === "search" ? t("搜尋會話") : selectedSessionId === undefined ? displayProject?.name ?? workspaceTitle : sessionTitle}
          leading={<button type="button" className="icon-button" aria-label={t("顯示側欄")} aria-expanded={drawer.narrow ? drawer.open : !sidebarCollapsed} onClick={toggleSidebar}><PanelLeft size={18} /></button>}>
          <button type="button" className="icon-button review-toggle" aria-label={t("成果檢查")} aria-expanded={workVisible} onClick={() => {
            if (contextPageOpen) { openPane("context"); return }
            if (!reviewOpen) selectPane(fallbackPane)
            toggleReview()
          }}>
            <PanelRight size={18} />
          </button>
          {displayProject && capabilities["desktop-review"]?.includes("1") ? <button type="button" className="header-action project-git-trigger" aria-label={t("專案 Git")} title={displayProject.name + " · Git"} onClick={() => { setGitMode(undefined); setGitOpen(true) }}><GitBranch size={16} aria-hidden="true" /><span>Git</span></button> : null}
          {selectedSessionId && dashboard?.sessions.some(row => row.forkParentId === selectedSessionId || (row.id === selectedSessionId && row.forkParentId)) ?
            <button type="button" className="icon-button header-action" onClick={() => setBranchesOpen(true)}
              aria-label={english ? "Conversation branches" : "會話分支"} title={english ? "Conversation branches" : "會話分支"}><GitBranch size={16} /></button> : null}
          {connection ? <span className={`connection-state connection-${connection}`} role="status">{t(connection === "online" ? "已連線" : connection === "idle" ? "待命" : connection === "offline" ? "連線已中斷" : connection === "reconnecting" ? "重新連線中…" : "正在開啟工作區…")}</span> : null}
          {selectedWorkspaceId ? <WorkbenchTools key={`${selectedWorkspaceId}:${selectedSessionId ?? ""}`} groups={toolGroups} /> : null}
          <button type="button" className="icon-button header-action" aria-label={english ? "Command center" : "命令中心"}
            title={english ? "Command center (Ctrl+K)" : "命令中心 (Ctrl+K)"} aria-keyshortcuts="Control+K Meta+K"
            onClick={() => setPaletteOpen(true)}><Command size={16} aria-hidden="true" /></button>
          {selectedWorkspaceId !== undefined && capabilities["desktop-session-search"]?.includes("1") ? <button type="button" className="primary-button header-action" aria-label={t(surface === "search" ? "返回會話" : "搜尋會話")} title={t(surface === "search" ? "返回會話" : "搜尋會話")} onClick={() => setSurface(surface === "search" ? "conversation" : "search")}>{surface === "search" ? <ArrowLeft size={16} aria-hidden="true" /> : <Search size={16} aria-hidden="true" />}<span className="header-action-label">{t(surface === "search" ? "返回會話" : "搜尋會話")}</span></button> : null}
        </TitleBar>
        <p data-testid="session-announcer" aria-live="polite" className="visually-hidden">
          {selectedSessionId === undefined ? "" : t("已選擇會話 {title}", { title: sessionTitle })}
        </p>
        {error === undefined
          ? null
          : (
            <p className="notice error-text" title={error}>
              {displayError(error, { english }).summary}
              {onRetry === undefined ? null : (
                <button type="button" className="link-button" onClick={onRetry}>{t("重試")}</button>
              )}
            </p>
          )}
        {contextPageOpen ? <WithSessionContext>{usage => <ContextUsagePage usage={usage} modelState={conversation?.modelState} sessionTitle={sessionTitle}
          turnCount={sessionRow?.turnCount} updatedAt={sessionRow?.updatedAt}
          onBack={() => {
            const owner = workspaceScope.current
            setSurface("conversation")
            requestAnimationFrame(() => { if (workspaceScope.current === owner) document.querySelector<HTMLElement>("[data-context-open-page]")?.focus() })
          }}>{contextRecords}</ContextUsagePage>}</WithSessionContext> : null}
        {surface === "search" && selectedWorkspaceId !== undefined && capabilities["desktop-session-search"]?.includes("1") ? <SessionSearch key={`${selectedWorkspaceId}:${selectedSessionId ?? ""}`} bridge={bridge} workspaceId={selectedWorkspaceId} sessionId={selectedSessionId} titles={Object.fromEntries((dashboard?.sessions ?? []).filter((row) => row.title).map((row) => [row.id, row.title!]))} onSelect={(target) => { if (onSelectHistory) onSelectHistory(target); else { setSurface("conversation"); onSelectSession(target.sessionId) } }} /> : memoryOpen && selectedWorkspaceId !== undefined && capabilities["desktop-memory"]?.includes("1") ? <MemoryPane key={selectedWorkspaceId} bridge={bridge} workspaceId={selectedWorkspaceId} onAuthoringRequest={capabilities["desktop-memory-authoring"]?.includes("1") ? authoringRequest : undefined} /> : historicalView && !contextPageOpen ? <SessionHistoryView {...historicalView} resultReader={historyResultReader} navigation={fileNavigation} /> : <section className="session-body" hidden={contextPageOpen} aria-label={t("會話")}>
          {selectedSessionId !== undefined && selectedWorkspaceId !== undefined && conversation !== undefined
            ? (
              <>
                {conversation.historyError ? <p role="alert" className="notice error-text" title={conversation.historyError}>{displayError(conversation.historyError, { english }).summary}<button type="button" className="link-button" onClick={onRetry}>{t("重試")}</button></p> : null}
                {capabilities["desktop-work-state"]?.includes("1") && conversation.workStateError ? <p role="alert" className="notice error-text">{t("工作狀態讀取失敗")}：{displayError(conversation.workStateError).summary}{conversation.onRetryWorkState ? <button type="button" className="link-button" onClick={conversation.onRetryWorkState}>{t("重試")}</button> : null}{conversation.onReloadSession ? <button type="button" className="link-button" onClick={() => { void conversation.onReloadSession?.() }}>{t("重新載入會話")}</button> : null}</p> : null}
                {capabilities["desktop-work-state"]?.includes("1") && !conversation.workStateError && conversation.workState?.goal ? <div className="conversation-goal" title={conversation.workState.goal.objective}>
                  <span className="conversation-goal-label">{t("目前目標")}</span><span className="conversation-goal-objective">{conversation.workState.goal.objective}</span>
                  <span className="conversation-goal-phase">{t(conversation.workState.goal.phase === "paused" ? "已暫停" : conversation.workState.goal.phase === "complete" ? "已完成" : "進行中")}</span>
                </div> : null}
                <div className="todo-progress-host">
                  {supports("desktop-work-state") ? <TodoProgress key={JSON.stringify([selectedWorkspaceId, selectedSessionId])} todos={conversation.workState?.todos} error={conversation.workStateError} onOpenTasks={openTodoEditor} /> : null}
                  {conversation.rows.length === 0 && !conversation.assistantPreview && !conversation.history
                    ? conversation.loading
                      ? <div className="conversation-skeleton" role="status" aria-label={t("正在載入會話…")}>
                          <div className="skeleton-line skeleton-line-user" />
                          <div className="skeleton-line skeleton-line-assistant" />
                          <div className="skeleton-line skeleton-line-user skeleton-line-short" />
                          <div className="skeleton-line skeleton-line-assistant" />
                        </div>
                      : <div className="empty-conversation"><div className="empty-introduction"><h1>{t("今天想完成甚麼？")}</h1><p>{t(displayProject ? "描述你的目標，從這個專案開始。" : "延續左側的會話，或開始一項新任務。")}</p></div></div>
                    : <Timeline resultReader={resultReader} key={`${selectedWorkspaceId}:${selectedSessionId}`} rows={olderRows ?? conversation.rows}
                        assistantPreview={olderRows ? undefined : conversation.assistantPreview} reasoningText={olderRows ? undefined : conversation.reasoningText}
                        running={conversation.running} historical={olderRows !== undefined}
                        history={conversation.history} navigation={fileNavigation} />}
                </div>
                <div className="conversation-dock">
                <div className="conversation-dock-notices">
                  {conversation.taskError && !(reviewOpen && workPaneTab === "tasks") ? <p role="alert" className="notice error-text" title={conversation.taskError}>{displayError(conversation.taskError).summary}</p> : null}
                  {(() => {
                    const queued = pendingUserQueue(conversation.queue, conversation.running === true)
                    if (queued.length === 0) return null
                    return <div className="composer-queue" aria-label={t("待送出訊息")}>
                      <span className="composer-queue-label">{t("佇列")} {queued.length}</span>
                      {queued.slice(0, 3).map(row => <span className="composer-queue-item" key={row.id} title={row.text}>
                        <span className="composer-queue-copy"><PendingInputStatus row={row} /><span className="composer-queue-text">{row.text}</span></span>
                        <button type="button" aria-label={`${t("取消佇列訊息")} ${row.text}`} onClick={() => conversation.onCancelQueue(row.id)}>×</button>
                      </span>)}
                      {queued.length > 3 ? <span className="composer-queue-more">+{queued.length - 3}</span> : null}
                    </div>
                  })()}
                  <InputConfirmations key={JSON.stringify([selectedWorkspaceId, selectedSessionId])} queue={conversation.queue} running={conversation.running}
                    onStartNewTurn={conversation.onStartNewTurn} onResendNewInput={conversation.onResendNewInput} onCancel={conversation.onCancelQueue} />
                  <UnsentInputHistory workspaceId={selectedWorkspaceId} sessionId={selectedSessionId} queue={conversation.queue} collapsible />
                </div>
                <PendingPanel key={JSON.stringify([selectedWorkspaceId, selectedSessionId, conversation.stopTarget])} draftOwner={bridge} workspaceId={selectedWorkspaceId} pending={conversation.pending} onReply={conversation.onReply} onStop={conversation.running && conversation.stopTarget !== null ? conversation.onCancel : undefined} />
                <div hidden={conversation.pending.length > 0}>
                  {renderProjectPicker()}
                  {isolatedSession && selectedWorkspace ? <WorktreeIndicator key={selectedWorkspace.id} bridge={bridge} workspaceId={selectedWorkspace.id} path={selectedWorkspace.path}
                    onRelink={() => onSessionsChanged?.(selectedWorkspace.id)} /> : null}
                <Composer
                  onOpenHistory={onSelectHistory}
                  onOpenProjectFile={fileNavigation?.onOpenProjectFile}
                  draftRequest={capabilities["desktop-drafts"]?.includes("1") ? draftRequest : undefined}
                  projectId={selectedProjectId}
                  permissionsEnabled={capabilities["desktop-agent-settings"]?.includes("1")}
                  onPermissionsChanged={onSandboxChange}
                  onWorkflow={openWorkflow}
                  workflowEnabled={capabilities["desktop-workflow"]?.includes("1")}
                  fileReferencesEnabled={capabilities["prompt-context"]?.includes("1") && capabilities["desktop-review"]?.includes("1")}
                  imageAttachmentsEnabled={capabilities["prompt-images"]?.includes("1") && conversation.modelState?.status === "ready" && conversation.modelState.imageInput === true}
                  canCompact={conversation.canCompact}
                  contextUsage={panes.context.available && !contextPageOpen ? <WithSessionContext>{usage =>
                    <ContextComposerUsage usage={usage} modelState={conversation.modelState} expanded={workVisible && workPaneTab === "context"}
                      onToggle={() => { if (workVisible && workPaneTab === "context") toggleReview(); else openPane("context") }} />}</WithSessionContext> : undefined}
                  onCompact={capabilities["desktop-compaction"]?.includes("1") ? conversation.onCompact : undefined}
                  bridge={bridge}
                  workspaceId={selectedWorkspaceId}
                  sessionId={selectedSessionId}
                  canSend={conversation.canSend}
                  sendReason={conversation.sendReason}
                  executionError={conversation.executionError}
                  running={conversation.running}
                  stopTarget={conversation.stopTarget}
                  modelLabel={conversation.modelLabel}
                  modelControl={bridge && conversation.onSetModel ? <SessionModelPicker key={`${selectedWorkspaceId}:${selectedSessionId}`} bridge={bridge} workspaceId={selectedWorkspaceId} current={conversation.modelState} disabled={conversation.running || Boolean(conversation.queue?.length) || conversation.operation?.busy === true} onSelect={async selection => { await conversation.onSetModel!(selection); if (contextModelOwner.current === currentContextModelOwner) setContextModelRevision(value => value + 1) }} /> : undefined}
                  captureSubmission={(text, _images, delivery) => captureSessionSubmission(selectedWorkspaceId, selectedSessionId, text, delivery)}
                  onPrompt={conversation.onPrompt}
                  steeringEnabled={capabilities["desktop-input"]?.includes("1")}
                  onSteer={conversation.onSteer}
                  onCancel={conversation.onCancel}
                />
                </div>
                </div>
              </>
            )
            : <>
                <div className="empty-conversation">
                  <div className="empty-introduction">
                    {selectedWorkspaceId === undefined ? <>
                      <span className="welcome-mark">I</span>
                      <h1>{t("讓想法成為成果")}</h1>
                      <p>{t("建立專案，集中管理資料夾與會話。")}</p>
                      <button type="button" className="welcome-action" onClick={() => navigate("projects")} disabled={!onProjectsChanged}><FolderOpen size={17} />{t("專案")}</button>
                    </> : <>
                      <h1>{t("今天想完成甚麼？")}</h1>
                      <p>{t(displayProject ? "描述你的目標，從這個專案開始。" : "延續左側的會話，或開始一項新任務。")}</p>
                    </>}
                  </div>
                </div>
                <div className="conversation-dock">
                  {selectedWorkspaceId === undefined ? (
                    <>{renderProjectPicker()}<div className="project-required-composer">{t("先選擇專案以開始會話。")}</div></>
                  ) : selectedProject && !selectedProject.workspaceIds.includes(selectedWorkspaceId) ? (
                    <>
                      {renderProjectPicker()}
                      <p className="notice">{english ? "Choose a project folder to create a conversation. This folder retains moved conversation storage." : "選擇專案資料夾以建立會話；此資料夾保留已移動會話的儲存資料。"}</p>
                      <button type="button" className="primary-button" onClick={() => {
                        if (newSessionWorkspaceId) onSelectWorkspace(newSessionWorkspaceId, selectedProject.id)
                      }}>{t("選擇資料夾")}</button>
                    </>
                  ) : (
                    <NewTaskComposer
                      renderProjectPicker={renderProjectPicker}
                      bridge={bridge}
                      draftRequest={capabilities["desktop-drafts"]?.includes("1") ? draftRequest : undefined}
                      workspaceId={selectedWorkspaceId}
                      projectId={selectedProjectId}
                      capabilities={capabilities}
                      onOpenHistory={onSelectHistory}
                      onOpenProjectFile={fileNavigation?.onOpenProjectFile}
                      onPermissionsChanged={onSandboxChange}
                      onSubmitted={(id, targetWorkspaceId) => {
                        const scope = workspaceScope.current
                        if (scope.id === selectedWorkspaceId && scope.sessionId === undefined && scope.projectId === selectedProjectId) {
                          if (targetWorkspaceId && targetWorkspaceId !== selectedWorkspaceId) onSelectSessionInWorkspace?.(targetWorkspaceId, id, selectedProjectId)
                          else onSelectSession(id)
                          onSessionsChanged?.(targetWorkspaceId)
                        }
                      }}
                      onDraftCreated={(_id, targetWorkspaceId) => onSessionsChanged?.(targetWorkspaceId)}
                      onWorkflow={openWorkflow}
                    />
                  )}
                </div>
              </>}
        </section>}
      </main>
      </>}
      {reviewOpen || visitedWork.current.tabs.size > 0 || visitedWorkspacePanes.current.tabs.size > 0 ? <aside data-tool={workPaneTab} className={`review-pane${workPaneTab === "files" && review?.projectFiles ? " review-pane-files" : ""}${workPaneTab === 'instructions' ? ' review-pane-instructions' : ''}${workPaneTab === "context" ? " review-pane-context" : ""}`} aria-label={t("成果檢查")} hidden={!workVisible}>
        <ReviewResizeHandle width={actualReviewWidth} min={reviewMin} max={reviewMax} onResize={workPaneTab === "context" ? setContextWidth : setReviewWidth} />
        <div className="work-pane-header">
          {primaryPaneOpen ? <PaneTabs id={workPaneId} label={t("成果檢查")} items={primaryTabs} selected={workPaneTab} onSelect={id => {
            const tab = primaryTabs.find(tab => tab.id === id)
            if (tab) selectPane(tab.id)
          }} /> : <button type="button" className="work-pane-back" onClick={backToReview}><ArrowLeft size={15} aria-hidden="true" />{t("返回成果檢查")}</button>}
          <button type="button" className="icon-button" aria-label={t("關閉成果面板")} onClick={toggleReview}>×</button>
        </div>
        <div className="work-pane-content" role={primaryPaneOpen ? "tabpanel" : undefined} id={`${workPaneId}-panel`} aria-labelledby={primaryPaneOpen ? `${workPaneId}-${workPaneTab}` : undefined}>
        {workVisible && paneSelection.unavailable ? <p role="status" className="notice">{t("目前工作區後端未提供此功能。")}</p> : null}
        {workVisible && workPaneTab === "context" ? <WithSessionContext>{usage => <ContextUsageSidebar usage={usage} modelState={conversation?.modelState}
          sessionTitle={sessionTitle} turnCount={sessionRow?.turnCount} updatedAt={sessionRow?.updatedAt}
          onOpenPage={() => { drawer.closeTemporary(); setSurface("context") }}>{contextRecords}</ContextUsageSidebar>}</WithSessionContext> : null}
        {workVisible && workPaneTab === "diagnostics" && selectedWorkspaceId ? <DiagnosticsPane key={`diagnostics:${selectedWorkspaceId}:${selectedSessionId ?? ""}`} bridge={bridge} workspaceId={selectedWorkspaceId} sessionId={selectedSessionId} /> : null}
        {workVisible && workPaneTab === "execution" && selectedWorkspaceId && selectedSessionId ? <ExecutionPane key={`execution:${selectedWorkspaceId}:${selectedSessionId}`} bridge={bridge} workspaceId={selectedWorkspaceId} sessionId={selectedSessionId} /> : null}
        {workVisible && workPaneTab === "instructions" && selectedWorkspaceId && selectedSessionId ? <InstructionsPane key={`instructions:${selectedWorkspaceId}:${selectedSessionId}`} bridge={bridge} workspaceId={selectedWorkspaceId} sessionId={selectedSessionId} /> : null}
        {workVisible && workPaneTab === "processes" && selectedWorkspaceId && selectedSessionId ? <AgentProcessesPane key={`processes:${selectedWorkspaceId}:${selectedSessionId}`} bridge={bridge} workspaceId={selectedWorkspaceId} sessionId={selectedSessionId} /> : null}
        {workVisible && workPaneTab === "subagents" && selectedWorkspaceId && selectedSessionId ? <SubagentPane key={`subagents:${selectedWorkspaceId}:${selectedSessionId}`} bridge={bridge} workspaceId={selectedWorkspaceId} sessionId={selectedSessionId} parentTitle={sessionTitle} instructionsAvailable={panes.instructions.available} /> : null}
        {visitedWork.current.tabs.has("workflow") && selectedWorkspaceId && selectedSessionId && panes.workflow.available ? <div className="retained-work-pane" hidden={workPaneTab !== "workflow"}>{conversation?.projectReady === false ? <p role="status" className="notice">{conversation.sendReason}</p> : <WorkflowPane key={`${selectedWorkspaceId}:${selectedSessionId}`} active={workVisible && workPaneTab === "workflow"} section={workflowSection} bridge={bridge} workspaceId={selectedWorkspaceId} sessionId={selectedSessionId} running={conversation?.running} onChanged={conversation?.onRetryWorkState} />}</div> : null}
        {visitedWorkspacePanes.current.tabs.has("browser") && selectedWorkspaceId ? <div className="retained-work-pane" hidden={workPaneTab !== "browser"}><BrowserPane key={selectedWorkspaceId} bridge={bridge} workspaceId={selectedWorkspaceId} visible={workVisible && workPaneTab === "browser" && !drawer.open} /></div> : null}
        {visitedWorkspacePanes.current.tabs.has("terminal") && selectedWorkspaceId && panes.terminal.available ? <div className="retained-work-pane" hidden={workPaneTab !== "terminal"}><Suspense fallback={<p>{t("正在載入終端…")}</p>}><TerminalPane key={selectedWorkspaceId} active={workVisible && workPaneTab === "terminal"} bridge={bridge} workspaceId={selectedWorkspaceId} /></Suspense></div> : null}
        {visitedWork.current.tabs.has("reminders") && selectedWorkspaceId && selectedSessionId && panes.reminders.available ? <div className="retained-work-pane" hidden={workPaneTab !== "reminders"}><SchedulePane key={`${selectedWorkspaceId}:${selectedSessionId}`} active={workVisible && workPaneTab === "reminders"} bridge={bridge} workspaceId={selectedWorkspaceId} sessionId={selectedSessionId} canCreate={conversation?.modelState?.status === "ready" && !conversation.running && !conversation.queue?.length && conversation.operation?.busy !== true} /></div> : null}
        {visitedWorkspacePanes.current.tabs.has("files") && review && selectedWorkspaceId ? <div className="retained-work-pane" hidden={workPaneTab !== "files"}>
          {review.projectFiles ? <ProjectFilesPane {...review.projectFiles} contentSearchAvailable={capabilities["desktop-project-content-search"]?.includes("1") === true} membershipRevision={fileMembershipRevision} />
            : <ReviewPane {...review} draftOwner={bridge} workspaceId={selectedWorkspaceId} title={t("檔案")} view="files" />}
        </div> : null}
        {visitedWork.current.tabs.has("changes") && conversation && selectedSessionId ? <div className="retained-work-pane" hidden={workPaneTab !== "changes"}>
          <SessionChangesPane key={JSON.stringify([selectedProjectId, selectedWorkspaceId, selectedSessionId])} rows={conversation.rows} navigation={fileNavigation} historyNotice={conversation.historyNotice} />
        </div> : null}
        {!workVisible || workPaneTab !== "tasks" || conversation === undefined ? null : (
          <TaskPane
            draftOwner={bridge} workspaceId={selectedWorkspaceId} sessionId={selectedSessionId}
            key={`${selectedWorkspaceId ?? ""}:${selectedSessionId ?? ""}`}
            queue={conversation.queue}
            running={conversation.running}
            onStartNewTurn={conversation.onStartNewTurn} onResendNewInput={conversation.onResendNewInput}
            tasks={conversation.tasks}
            workStateEnabled={capabilities["desktop-work-state"]?.includes("1") === true}
            workState={conversation.workState}
            workStateError={conversation.workStateError}
            onRetryWorkState={conversation.onRetryWorkState}
            onWriteTodos={conversation.onWriteTodos}
            error={conversation.taskError}
            onCancelTask={conversation.onCancelTask}
            onCancelQueue={conversation.onCancelQueue}
            queueResumable={conversation.queueResumable}
            onResumeQueue={conversation.projectReady === false ? undefined : conversation.onResumeQueue}
          />
        )}
        {workVisible && workPaneTab === "files" && (review === undefined || selectedWorkspaceId === undefined) ? <p className="notice">{t("選擇專案以瀏覽檔案。")}</p> : null}
        {workVisible && workPaneTab === "changes" && (!conversation || !selectedSessionId) ? <p className="notice">{t("選擇會話以檢查變更。")}</p> : null}
        {workVisible && workPaneTab === "tasks" && conversation === undefined ? <p className="notice">{t("尚未選擇會話")}</p> : null}
        </div>
      </aside> : null}
      {manager && managerManage ? <SettingsDialog title={t("管理會話")} closeLabel={t("關閉")} busy={managerBusy} initialFocusSelector="button" onClose={() => setManager(undefined)}><p className="settings-description">{english ? "This manager lists all conversations stored in the source folder, including conversations from other projects." : "此處管理來源資料夾儲存的所有會話，可能包含其他專案的會話。"}<br /><span>{workspaces.find(row => row.id === manager.workspaceId)?.path}</span></p><SessionManager key={JSON.stringify(manager)} onBusyChange={busy => { if (managerOwner.current === manager) setManagerBusy(busy) }} bridge={bridge} workspaceId={manager.workspaceId} initialArchived={manager.archived} initialSelected={manager.sessionId ? [manager.sessionId] : []} onManage={async (id, action, title) => { await managerManage(id, action, title); refreshWorkspaceSessions(manager.workspaceId) }} onRewindComplete={capabilities["desktop-rewind"]?.includes("1") && onRewindComplete ? id => onRewindComplete(manager.workspaceId, id) : undefined} onBatch={onBatchSessions && capabilities["desktop-sessions"]?.includes("1") ? command => batchRequest(manager.workspaceId, command) : undefined} projects={projects} currentOwners={managerOwners} executionWorkspace={workspaces.find(row => row.id === manager.workspaceId)?.path} /></SettingsDialog> : null}
      {paletteOpen ? <CommandPalette bridge={bridge}
        workspace={selectedWorkspaceId ? { id: selectedWorkspaceId, label: workspaces.find(row => row.id === selectedWorkspaceId)?.label ?? workspaceTitle } : undefined}
        sessions={dashboard?.sessions ?? []} sessionSearch={supports("desktop-session-search")} files={fileNavigation?.onOpenProjectFile ? review?.projectFiles : undefined}
        commands={[
          { id: "settings", label: t("設定"), run: () => setSurface("settings") },
          ...(newSessionWorkspaceId && canCreate ? [{ id: "new", label: t("新會話"), run: () => createSession(newSessionWorkspaceId, selectedProjectId) }] : []),
          ...(displayProject && supports("desktop-review") ? [{ id: "git", label: t("專案 Git"), run: () => { setGitMode(undefined); setGitOpen(true) } }] : []),
          ...(displayProject && supports("desktop-model-review") ? [{ id: "model-review", label: english ? "Review code changes" : "審查程式碼變更", run: () => { setGitMode("review"); setGitOpen(true) } }] : []),
          ...(selectedSessionId ? [{ id: "branches", label: english ? "Conversation branches" : "會話分支", run: () => setBranchesOpen(true) }] : []),
          ...(selectedWorkspaceId ? toolGroups.flatMap(group => group.items.map(item => ({ id: item.id, label: item.label, run: item.open }))) : []),
        ]}
        onConversation={id => { setSurface("conversation"); onSelectSession(id) }}
        onHistory={target => { if (onSelectHistory) onSelectHistory(target); else { setSurface("conversation"); onSelectSession(target.sessionId) } }}
        onFile={ref => fileNavigation?.onOpenProjectFile?.(ref)} onClose={() => setPaletteOpen(false)} /> : null}
      {branchesOpen && selectedWorkspaceId && selectedSessionId ? <ConversationBranches key={JSON.stringify([selectedWorkspaceId, selectedSessionId])}
        bridge={bridge} workspaceId={selectedWorkspaceId} sessionId={selectedSessionId} sessions={dashboard?.sessions ?? []}
        onSelect={id => { setSurface("conversation"); onSelectSession(id) }} onHistory={onSelectHistory} onClose={() => setBranchesOpen(false)} /> : null}
      {gitOpen && displayProject ? <SettingsDialog title={displayProject.name + " · Git"} className="project-git-dialog" closeLabel={t("關閉")} busy={gitBusy} onClose={() => { if (!gitBusy) setGitOpen(false) }} initialFocusSelector=".project-git-pane select:not(:disabled), .project-git-pane button:not(:disabled)">
        <ProjectGitPane key={JSON.stringify([displayProject.id, gitMode])} bridge={bridge} project={displayProject}
          workspaces={workspaces} onBusyChange={setGitBusy} initialMode={gitMode} isolatedSession={isolatedSession} />
      </SettingsDialog> : null}
    </div>
    </SessionContextScope>
  )
}
