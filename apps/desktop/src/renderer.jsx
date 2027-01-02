import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Brain,
  ChevronDown,
  Gauge,
  GitBranch,
  MessagesSquare,
  ListChecks,
  PanelLeft,
  PanelsTopLeft,
  PanelRightOpen,
  RefreshCw,
  Search,
  Users,
  Square,
  X,
} from 'lucide-react'
import { ComposerSurface, TitleBar } from '../build/retained.mjs'
import { WorkbenchNavigation } from './WorkbenchNavigation.jsx'
import { toolLabel } from './RecordedTool.jsx'
import { SnapshotLocation } from './SnapshotLocation.jsx'
import { WorkspaceLocation } from './WorkspaceLocation.jsx'
import { applyNotice, composerModel, composerPending, earlierPage, initialView, turnPhase, timelineRows } from './view.mjs'
import { TurnElapsed, RemainingWork } from './TurnStatus.jsx'
import { ModelPicker } from './ModelPicker.jsx'
import { AutomaticSummary } from './AutomaticSummary.jsx'
import { ContextOverview, InputMeterPanel } from './InputMeter.jsx'
import { ActiveTurnEvidence } from './ActiveTurnEvidence.jsx'
import { ContextIndicator } from './ContextIndicator.jsx'
import { LanguageStatus, useServiceStatus } from './LanguageStatus.jsx'
import { useFollowUp } from './FollowUpSetting.jsx'
import {
  editDraft,
  resolveDelivery,
  slashDelivery,
  messageDraft,
  canRestoreSteer,
  refusedBeforeAdmission,
  admissionMatches,
  attemptGenerationChanged,
} from './composer-delivery.mjs'
import {
  takeComposerRecovery,
  writeComposerRecovery,
  clearComposerRecovery,
  clearComposerRecoveries,
  conversationDrafts,
} from './composer-recovery.mjs'
import { FileComposer } from './FileComposer.jsx'
import { goalCommand } from './SlashMenu.jsx'
import { ComposerAdd, ReferenceStrip } from './ComposerAdd.jsx'
import { useComposerReferences } from './use-composer-references.mjs'
import { ComposerDrag } from './reference-gesture.mjs'
import { SelectionDraft } from './selection-draft.jsx'
import { QueuedMessages, returnedMessages } from './QueuedMessages.jsx'
import { AttachmentTimeline } from './AttachmentTimeline.jsx'
import { useDocumentActions } from './DocumentActions.jsx'
import { CompactionNotice } from './CompactionNotice.jsx'
import { compactionStatus } from './compaction-status.mjs'
import { manualCompactOutcome } from './manual-compact-result.mjs'
import { AttachedImages, useImageActivity, createImageActivity } from './ImageAttachments.jsx'
import { ConversationPermissions } from './ConversationPermissions.jsx'
import { useVideoLibrary, VideoAttachment } from './RecordingFrames.jsx'
import { SessionTitle } from './SessionTitle.jsx'
import { imagePayload, forkImageItems } from './image-input.mjs'
import { imageLimits } from '@ih-neo/core'
import {
  choiceOf,
  dropRememberedModel,
  effortText,
  modelAvailable,
  sameModel,
  sameSelection,
  staleRememberedModel,
} from './model-choice.mjs'
import { linkedChats, sideAnchor, sideChats, sideTab } from './side-chat.mjs'
import { sideSessionId, sideParent } from './side-session.mjs'
import { conversationTarget, mergeReferences, selectionReference } from './composer-references.mjs'
import { MessageSelection } from './MessageSelection.jsx'
import { commandActivity } from './command-activity.mjs'
import { useProgressDisplay } from './activity-panel.mjs'
import { listedAgents } from './agent-list.mjs'
import { SessionProgress } from './SessionProgress.jsx'
import { TeamModeControl } from './TeamModeControl.jsx'
import { TeamPanel, useTeamActivity } from './TeamPanel.jsx'
import { conversationFiles } from './conversation-files.mjs'
import { isTeammateNotice } from './team-results.mjs'
import { TurnReviews, LiveChanges } from './TurnChanges.jsx'
import { QuestionCard } from './QuestionCard.jsx'
import { createQuestionDrafts } from './question-drafts.mjs'
import { ToolMenu, ToolSidebar } from './ToolSidebar.jsx'
import { sidebarKey, sidebarTabs } from './sidebar-tabs.mjs'
import { sourceTab } from './source-tab.mjs'
import { launchers } from './PanelLaunchers.jsx'
import { QuickOpen } from './QuickOpen.jsx'
import { useWorkbenchCommands } from './use-workbench-commands.mjs'
import { useProjectDrawer } from './use-project-drawer.mjs'
import { ProjectSidebar, useProjects } from './ProjectSidebar.jsx'
import { useProjectActivity } from './useProjectActivity.jsx'
import { createVisitHistory, useVisitHistory } from './visit-history.mjs'
import { ConversationSearch } from './ConversationSearch.jsx'
import { HistoricalConversation } from './HistoricalConversation.jsx'
import { WorkbenchSettings } from './WorkbenchSettings.jsx'
import { ProjectLibrary } from './ProjectLibrary.jsx'
import { titleFor } from './ProjectSessions.jsx'
import { folderLabel, projectRows } from './project-rows.mjs'
import { WorkspaceStart } from './WorkspaceStart.jsx'
import { SessionDiagnostics, rendererDiagnosticInput } from './SessionDiagnostics.jsx'
import { initializeAppearance } from './Appearance.jsx'
import { initializeLanguage, ui, uiText, useLanguage } from './ui-language.mjs'
import { GoalBar, GoalProvider, useGoal } from './GoalDock.jsx'
import { RetryProgress } from './RetryProgress.jsx'
import { GoalV3Dock } from './GoalV3Dock.jsx'
import { displayBridge } from './display-bridge.mjs'
import { BranchDialog, InheritedConversation } from './SessionBranch.jsx'
import { ApprovalRequest, ApprovalSelect, activeApprovalPolicy, useApprovalPolicy } from './ToolApproval.jsx'
import { ComputerUseConsent } from './ComputerUseConsent.jsx'
import { preferenceKey, bindPreferences } from './workspace-preferences.mjs'
import './workbench.css'
import './usage.css'
import './settings.css'
import './desktop-appearance.css'
import './interaction-surfaces.css'
import './turn-changes.css'
import './sidebar-navigation.css'
import './composer-references.css'
import './browser-controls.css'
import './warm-glass-theme.css'

const imageActivityKey = (info, id) => JSON.stringify(['neo-images', info.workspace, info.directoryId, id])
// Which owner this renderer has active. A page reload starts with null and may
// restore its saved composer; navigating to another owner clears it instead.
let activeComposerRecovery = null
function recoveryStorage() {
  try {
    return globalThis.localStorage ?? null
  } catch {
    return null
  }
}
function saved(k, fallback) {
  try {
    return JSON.parse(localStorage.getItem(k)) ?? fallback
  } catch {
    return fallback
  }
}
function save(k, value) {
  try {
    localStorage.setItem(k, JSON.stringify(value))
  } catch {
    /* The current value remains in memory. */
  }
}
const short = (text) =>
  text
    ?.split(/\r?\n/u)
    .find((line) => line.trim())
    ?.slice(0, 62)
const modelText = (choice) =>
  choice ? [choice.profile, choice.model, choice.reasoningEffort].filter(Boolean).join(' · ') : '選擇模型'
const modelKey = (scope, id) => preferenceKey(scope, 'model', id)

function contextLabel(history, request) {
  const size = request?.measurement
  if (
    !history &&
    size?.bodyBytes === undefined &&
    size?.estimatedInputTokens === undefined &&
    request?.decision !== 'blocked'
  )
    return null
  return request?.decision === 'blocked'
    ? '這一步的模型請求未送出'
    : history
      ? '本回合帶入 ' + history.includedTurns + ' / ' + history.completedTurns + ' 個先前回合'
      : '本步模型請求 · ' +
        (size.bodyBytes !== undefined ? size.bodyBytes.toLocaleString() + ' bytes' : '用量估算')
}
function ContextSize({ window: history, request }) {
  const label = contextLabel(history, request),
    size = request?.measurement
  if (!label) return null
  return (
    <details className="neo-history-window" open>
      <summary>{label}</summary>
      {request?.selection && <div>本步所選模型為 {modelText(request.selection)}。</div>}
      {history && (
        <div>
          歷史訊息 {history.selectedBytes.toLocaleString()} / {history.fullBytes.toLocaleString()}{' '}
          bytes。保留使用者原文、引導與最終回答的回合有 {history.dialogueOnlyTurns} 個。
        </div>
      )}
      {history?.budgetSource && (
        <>
          {history.summary && (
            <div>
              本回合使用已核對的歷史摘要，涵蓋 {history.summary.turns} 個已完成回合。切點為{' '}
              {history.summary.through.inputId} 的紀錄 {history.summary.through.end}。
            </div>
          )}
          <div>
            先前對話預算 {(history.configuredBytes ?? history.budgetBytes).toLocaleString()} bytes（
            {history.budgetSource === 'explicit' ? '啟動時指定' : '預設'}）
            {history.budgetBytes > history.configuredBytes
              ? '，已按模型容量擴至 ' + history.budgetBytes.toLocaleString() + ' bytes'
              : history.budgetBytes < history.configuredBytes
                ? '，本步為配合請求大小縮至 ' + history.budgetBytes.toLocaleString() + ' bytes'
                : ''}
            。
          </div>
        </>
      )}
      {history?.previousTurn && (
        <div>
          上一個已完成回合的回答在紀錄 {history.previousTurn.end}。
          {
            {
              full: history.outputExcerpts?.previousTurn
                ? '本步保留了這輪問答，較大的工具結果可依參照讀回。'
                : '本步帶入完整回合。',
              dialogue: '本步帶入使用者原文與最終回答。',
              archived: '本步可按紀錄查回這組問答。',
            }[history.previousTurn.retained]
          }
        </div>
      )}
      {size?.bodyBytes !== undefined && (
        <div>
          完整 HTTP 本文 {size.bodyBytes.toLocaleString()} bytes
          {request.maxRequestBytes !== undefined
            ? '，設定上限 ' + request.maxRequestBytes.toLocaleString() + ' bytes'
            : ''}
          。
        </div>
      )}
      {size?.estimatedInputTokens !== undefined && (
        <div>
          本機估計輸入 {size.estimatedInputTokens.toLocaleString()} tokens
          {size.inputCeilingTokens !== undefined
            ? '，已知輸入上界 ' + size.inputCeilingTokens.toLocaleString() + ' tokens'
            : ''}
          。
        </div>
      )}
      {size?.imageInputs && (
        <div>
          本步傳入 {size.imageInputs.sent} 張原圖，{size.imageInputs.references} 張僅附歷史資料，
          {size.imageInputs.unavailable} 張歷史原圖無法讀取。
        </div>
      )}
      {request?.toolResultExcerpts > 0 && (
        <div>本步帶入 {request.toolResultExcerpts} 筆工具結果摘錄，完整原文已保存在會話中。</div>
      )}
      {request?.preparations > 1 && <div>送出前在本機核對了 {request.preparations} 個候選請求。</div>}
    </details>
  )
}

function recoveryTarget(view) {
  if (!view?.birth || !view.unconfirmed) return
  const { inputId, start } = view.unconfirmed
  return { birth: view.birth, interrupted: { inputId, start } }
}

function ChatProviders({ bridge, view, tabs, children, ...goalControls }) {
  return (
    <GoalProvider bridge={bridge} sessionId={view?.sessionId} sourceRun={view?.goalRun} interruption={recoveryTarget(view)} {...goalControls}>
      <TurnReviews bridge={bridge} view={view} tabs={tabs}>
        {children}
      </TurnReviews>
    </GoalProvider>
  )
}

function ComposerGoalControls({ workspace, ...props }) {
  const { ready, active, goal, error, retry } = useGoal()
  // The first read may select the earlier controls. Keep only the
  // outstanding read-only lookup across that switch in this conversation.
  const pendingStatus = useRef(null)
  // Preserve the original work target for a running task. Both engines
  // share the composer and only one can register its controls at a time.
  if (!workspace || active || (goal && goal.status !== 'complete'))
    return <GoalBar {...props} pendingStatus={pendingStatus} />
  return <GoalV3Dock {...props} pendingStatus={pendingStatus}
    legacyReady={ready} legacyError={error} retryLegacy={retry} />
}

function Workbench({ location, tree, videoFor, images, side }) {
  // Embed the same timeline, approvals and composer for a side session. Only
  // the outer workbench owns window navigation, shortcuts and draft recovery.
  const embedded = !!side
  const sideOwner = useRef(side).current
  const withoutWorkspace = location.home
  const bridge = useMemo(() => displayBridge(window.neo.forWorkspace(location.visit)), [location.visit])
  const chromeBridge = useMemo(
    () => ({
      request: ({ kind, ...params }) => bridge.request(kind, params),
      onEvent: (fn) => bridge.onEvent(fn),
    }),
    [bridge],
  )
  const language = useLanguage()
  useEffect(() => {
    void bridge.request('window/language', { language }).catch(() => {})
  }, [language])
  const followUp = useFollowUp()
  const [attempt, setAttempt] = useState(null)
  const [desktop, setInfo] = useState(),
    [catalog, setCatalog] = useState([]),
    [id, select] = useState(),
    [openedView, setView] = useState(),
    [names, setNames] = useState({})
  const info = withoutWorkspace ? null : desktop
  const [nonce, reload] = useState(0),
    [issue, setIssue] = useState(''),
    [draftIssue, setDraftIssue] = useState(''),
    [offline, setOffline] = useState(false),
    [draft, setDraft] = useState({ text: '' }),
    [attachments, setAttachments] = useState([])
  const [teamFor, showTeam] = useState(null)
  const teamTrigger = useRef(null)
  const [sending, setSending] = useState(false),
    [creating, setCreating] = useState(false),
    [stopping, setStopping] = useState(false),
    [compacting, setCompacting] = useState(false),
    [compactionDone, setCompactionDone] = useState(''),
    [paging, setPaging] = useState(false)
  const goalView = useRef(null)
  const goalEntry = useRef(null)
  const view = openedView?.sessionId === id ? openedView : null
  const readingNavigation = useRef(null)
  const readingScope = view?.birth && JSON.stringify([info.sessionScope, id, view.birth, embedded ? 'side' : 'main'])
  const diagnosticScope = JSON.stringify([info?.sessionScope ?? null, id ?? null, view?.birth ?? null])
  const teamOpen = teamFor?.scope === diagnosticScope
  const closeTeam = useCallback((focus = false) => {
    showTeam(null)
    if (focus) teamTrigger.current?.focus({ preventScroll: true })
  }, [])
  const [diagnosticFor, setDiagnosticFor] = useState(null)
  const showDiagnostics = () => setDiagnosticFor(diagnosticScope)
  const tabScope = sidebarKey(info, id)
  const toolTabs = useMemo(
    () => sidebarTabs(localStorage, tabScope, tree.drafts, info?.sessionScope),
    [tabScope, tree.drafts, info?.sessionScope],
  )
  const openSource = useCallback((ref) => toolTabs.show(sourceTab(ref)), [toolTabs])
  const openWorkspaceFile = useCallback((path, location) => {
    toolTabs.openFile(path, undefined, true, { location })
  }, [toolTabs])
  const [outputFocus, setOutputFocus] = useState(null)
  const openOutput = useCallback(
    (o) => {
      if (o.ref) {
        const k = 'output:' + o.ref
        toolTabs.show(k)
        toolTabs.namePage(k, '#' + o.revision)
      } else {
        setOutputFocus({ sessionId: id, inputId: o.inputId, stamp: crypto.randomUUID() })
        toolTabs.show('outputs')
      }
    },
    [toolTabs, id],
  )
  // The same tab store can survive a parent refresh. Treat the layout at
  // each conversation mount as restored, including a reread of the same ID.
  const initialLayout = useMemo(() => toolTabs.snapshot(), [toolTabs, view?.sessionId])
  const toolLayout = useSyncExternalStore(toolTabs.subscribe, toolTabs.snapshot)
  const [fullReader, setFullReader] = useState(null)
  const reader = !embedded && toolLayout.visible && /^(file|picker|browser):|^files$/.test(toolLayout.current)
  const expanded = Boolean(reader && fullReader === tabScope)
  useLayoutEffect(() => {
    if (!reader || fullReader !== tabScope) setFullReader(null)
  }, [reader, tabScope, fullReader])
  const allowSideSession = Boolean(!embedded && view?.birth && view.workspaceEdits && !sideParent(id))
  const commands = useMemo(() => view ? commandActivity(view) : [], [view?.records, view?.localCommands])
  const teamData = useTeamActivity(bridge, view, teamOpen || (toolLayout.visible &&
    (toolLayout.current === 'context' || toolLayout.tabs.some((key) => key.startsWith('agent:')))))
  const teamActive = teamData?.members.some((agent) => agent.status === 'running') || teamData?.teams.some((team) => team.running) ||
    view?.jobs?.some((job) => job.operationId?.startsWith('team-v1-') && job.owned &&
      ['accepted', 'preparing', 'running', 'output', 'draining'].includes(job.status))
  const agents = useMemo(() => listedAgents(view, teamData), [view?.birth, view?.sessionId, view?.jobs, teamData, language])
  const toolsTrigger = useRef(null),
    menuAnchor = useRef(null)
  const [page, setPage] = useState(null)
  const searchMemory = tree.searchMemory
  const [searchRequest, requestSearch] = useState(0)
  const [jump, setJump] = useState(null),
    lastReveal = useRef(0)
  useEffect(() => { showTeam(null) }, [diagnosticScope, page, jump])
  // Reopening the current workspace also sends a reveal sequence, even
  // when the target is the live thread. Only an anchored passage is history.
  const historical = Boolean(jump?.anchor && view?.passage?.revision > 0 && jump.anchor === view.passage.anchor)
  const progress = useProgressDisplay(bridge, view, diagnosticScope, Boolean(teamOpen || page || historical), agents, commands)
  const [unavailableSessions, setUnavailableSessions] = useState(0)
  const navigation = useProjects(bridge, info?.sessionScope ?? desktop?.windowId, tree, catalog, embedded)
  navigation.label = (value) => titleFor(names, value)
  const fileAccess = conversationFiles(view)
  const [approvalPreference, saveApprovalPolicy] = useApprovalPolicy(info, id, fileAccess.editDirectory, view?.lastApproval)
  const fullAccessAvailable = info?.fullAccessAvailable === true && view?.fullAccessEligible !== false
  const fullAccessActive = view?.fullAccessActive === true || view?.live?.approval === 'full-access'
  // Only desktop main can restore an earlier native confirmation. A stored
  // mode alone never enables local execution.
  const rememberedApproval =
    approvalPreference === 'full-access' && !fullAccessAvailable
      ? activeApprovalPolicy('full-access', false, fileAccess.editDirectory)
      : approvalPreference
  const approvalPolicy = view?.live?.approval ?? (fullAccessActive ? 'full-access' : rememberedApproval)
  // Scope labels describe the active grant, not a remembered full-access
  // preference still awaiting native confirmation. The picker keeps the preference.
  const approvalInForce = activeApprovalPolicy(approvalPolicy, fullAccessActive, fileAccess.editDirectory)
  const [applyingPolicy, applyPolicy] = useState(false)
  const changingPolicy = useRef(null)
  const [needsApproval, setNeedsApproval] = useState([])
  const chats = useMemo(() => [
    ...linkedChats(view, catalog, names, needsApproval), ...sideChats(view),
  ], [view?.birth, view?.asides, catalog, names, needsApproval])
  useEffect(() => {
    if (withoutWorkspace) return
    let active = true,
      epoch = 0
    const off = bridge.onEvent((e) => {
      if (e.type === 'approval/pending') {
        epoch++
        setNeedsApproval((previous) =>
          e.item ? [...new Set([...previous, e.sessionId])] : previous.filter((s) => s !== e.sessionId),
        )
      }
      if (e.type === 'disconnected') {
        epoch++
        setNeedsApproval([])
      }
    })
    const refresh = async () => {
      const original = epoch
      try {
        const ids = await bridge.request('approval/sessions')
        if (active && original === epoch) setNeedsApproval(ids)
        else if (active) void refresh()
      } catch {
        /* The workbench displays host disconnection separately. */
      }
    }
    void refresh()
    return () => {
      active = false
      off()
    }
  }, [])
  // Selecting the mode explicitly always asks. For a remembered preference
  // main may instead validate this same conversation's previous confirmation.
  const confirmFullAccess = async (restore = false) => {
    const owner = scope.current
    const result = await bridge.request('approval/enable-full', {
      sessionId: id,
      theme: document.documentElement.dataset.theme,
      restore,
      policy: 'full-access',
      birth: view.birth,
      selectionVersion: view.selectionVersion,
    })
    if (scope.current !== owner || result?.cancelled) return false
    if (result?.policy !== 'full-access' || !result.birth || (view.birth && result.birth !== view.birth))
      throw Error('未能核對本回合的核准方式，請重新讀取。')
    setView((prior) =>
      prior?.sessionId === id
        ? {
            ...prior,
            birth: result.birth,
            ...(result.hasProjectSources && { hasProjectSources: true }),
            ...(result.proposal && { proposal: result.proposal }),
            fullAccessActive: true,
          }
        : prior,
    )
    if (result.consentSaved === false) setIssue('本次已授權，無法儲存確認紀錄。重開後會再次詢問。')
    if (!view.birth)
      setCatalog((items) => [
        { id, birth: result.birth, updatedAt: Date.now() },
        ...items.filter((item) => item.id !== id),
      ])
    return result.birth
  }
  // Ordinary messages and Goal rounds share the same guarded reactivation.
  const ensureFullAccess = async () => {
    if (changingPolicy.current) return false
    const owner = scope.current
    changingPolicy.current = owner
    applyPolicy(true)
    setIssue('')
    try {
      return await confirmFullAccess(true)
    } catch (e) {
      if (scope.current === owner) setIssue(e.message)
      return false
    } finally {
      if (changingPolicy.current === owner) {
        changingPolicy.current = null
        applyPolicy(false)
      }
    }
  }
  const chooseApproval = async (value) => {
    if (!view || !info || offline || changingPolicy.current) return
    if (value === approvalPolicy && (value !== 'full-access' || fullAccessActive)) return
    const owner = scope.current
    const live = view.live
    changingPolicy.current = owner
    applyPolicy(true)
    setIssue('')
    try {
      const full = value === 'full-access'
      let revokeNotSaved = false
      if (live) {
        const updated = await bridge.request(full ? 'approval/enable-full' : 'approval/change', {
          ...(full && { selectionVersion: view.selectionVersion, theme: document.documentElement.dataset.theme }),
          sessionId: id,
          birth: view.birth,
          inputId: live.inputId,
          start: live.start,
          expectedRevision: live.approvalRevision ?? live.start,
          policy: value,
        })
        if (updated?.cancelled) return
        revokeNotSaved = updated?.revokeNotSaved
        if (updated?.consentSaved === false) setIssue('本次已授權，無法儲存確認紀錄。重開後會再次詢問。')
        if (
          updated?.inputId !== live.inputId ||
          updated.start !== live.start ||
          updated.policy !== value ||
          !(updated.revision >= (live.approvalRevision ?? live.start))
        )
          throw Error('未能核對本回合的核准方式，請重新讀取。')
        if (scope.current !== owner) return
        setView((prior) =>
          !prior?.live ||
          prior.live.inputId !== live.inputId ||
          prior.live.start !== live.start ||
          prior.live.approvalRevision > updated.revision
            ? prior
            : { ...prior, live: { ...prior.live, approval: value, approvalRevision: updated.revision } },
        )
      } else if (full) {
        if (!(await confirmFullAccess(approvalPolicy === 'full-access'))) return
      } else if (view.birth) {
        const reset = await bridge.request('approval/reset', { sessionId: id, birth: view.birth, policy: value })
        revokeNotSaved = reset?.revokeNotSaved
        if (scope.current !== owner) return
      }
      setView((prior) => (prior?.sessionId === id ? { ...prior, fullAccessActive: full } : prior))
      saveApprovalPolicy(value)
      if (revokeNotSaved)
        setIssue('已撤回本次完整存取權，但無法儲存撤回紀錄。重新開啟前請檢查儲存權限。')
    } catch (e) {
      if (scope.current === owner) setIssue(e.message)
    } finally {
      if (changingPolicy.current === owner) {
        changingPolicy.current = null
        applyPolicy(false)
      }
    }
  }
  const [sort, setSort] = useState(() => saved('neo-session-order', 'recent'))
  useEffect(() => {
    const changed = (event) => {
      if (event.key === 'neo-session-order') setSort(saved('neo-session-order', 'recent'))
    }
    window.addEventListener('storage', changed)
    return () => window.removeEventListener('storage', changed)
  }, [])
  const fileInput = useRef(null)
  const videos = videoFor(info?.sessionScope, id)
  const recording = videos.draft
  const imageKey = info && id ? imageActivityKey(info, id) : null
  const imageActivity = useImageActivity(imageKey, images, view && bridge)
  const imageBusy = imageActivity.pending
  const modelTrigger = useRef(null)
  const effortTrigger = useRef(null)
  const [panel, setPanel] = useState(null),
    [models, setModels] = useState(null),
    [modelError, setModelError] = useState(''),
    [modelLoading, setModelLoading] = useState(false),
    [preference, setPreference] = useState(null),
    [modeBusy, setModeBusy] = useState(false)
  const navDrawer = useProjectDrawer(Boolean(page || panel))
  const settingsLeave = useRef(null)
  const leaveSettings = (action) => {
    if (!settingsLeave.current?.(action)) return action()
  }
  const openPage = (next) => {
    if (embedded) return sideOwner.openPage(next)
    const go = () => {
      navDrawer.close()
      setPanel(null)
      setPage(next)
    }
    if (next === page) go()
    else leaveSettings(go)
  }
  const findMessages = (scope, query = '') => {
    const saved = searchMemory.current
    if (!(scope === 'session' && historical && !jump.reading && saved?.scope === scope &&
        saved.sessionScope === info?.sessionScope && saved.sessionId === id && saved.birth === view?.birth &&
        saved.origin === jump.anchor && !query)) {
      searchMemory.current = { scope, query, sessionScope: info?.sessionScope, sessionId: id, birth: view?.birth }
    }
    requestSearch((previous) => previous + 1)
    openPage('search')
  }
  const closePage = () => leaveSettings(() => {
    // Restore the document's active element even if the window lost OS focus
    // while the page was open. Never activate or raise the native window.
    document.querySelector('.navigation-rail [aria-current=page]')?.focus({ preventScroll: true })
    setPage(null)
  })
  const pageTitle = page === 'search' ? '搜尋會話' : page === 'library' ? '專案' : '設定'
  const [editProject, setProjectEditor] = useState(null)
  const [branchPoint, setBranchPoint] = useState(null)
  useEffect(() => {
    if (panel !== 'branch-before') setBranchPoint(null)
  }, [panel])
  function manageProjects(create = false, id) {
    setProjectEditor(create ? 'create' : (id ?? null))
    openPage('library')
  }
  function newConversation() {
    const project = projectRows(navigation.state).find((row) =>
      row.folders.some((f) => f.id === info?.sessionScope),
    )
    if (project?.primary && project.primary.id !== info?.sessionScope)
      return navigation.compose(project.primary)
    void create()
  }
  navigation.compose = (folder) => {
    if (creationLock.current || navigation.opening) return
    if (folder.id === info?.sessionScope) return void create()
    navDrawer.close()
    void navigation.open(folder, { create: true })
  }
  navigation.pickConversation = (folder, sessionId) => {
    if (folder.id === info?.sessionScope) chooseSession(sessionId)
    else void navigation.open(folder, { sessionId })
  }
  const relationReturn = useRef(null)
  const modelRequest = useRef(0)
  const showReveal = useCallback((target) => {
    if (!target || target.sequence <= lastReveal.current) return
    lastReveal.current = target.sequence
    setPanel(null)
    setPage(null)
    setJump(target)
    select(target.sessionId)
  }, [])
  const chooseSession = (id) => {
    setPage(null)
    setJump(null)
    select(id)
  }
  const visits = useVisitHistory({
    navigation, scope: info?.sessionScope, current: id, embedded,
    openLocal: ({ sessionId, birth }) => {
      setPage(null)
      setPanel(null)
      setJump(birth ? { sessionId, expectedBirth: birth, origin: id, returning: true } : null)
      select(sessionId)
    },
  })
  navigation.visits = visits
  useEffect(() => {
    if (view?.birth) visits.onOpen(view)
  }, [visits.onOpen, view?.birth])
  const activity = useProjectActivity({
    navigation, scope: info?.sessionScope, current: id, view, needsApproval, embedded,
    thread: progress.thread, readingNavigation,
    visible: !embedded && !page && !teamOpen && !historical && !panel && !offline && !expanded,
  })
  navigation.activity = activity
  const closeModelPicker = useCallback(() => setPanel(null), [])
  const loadModels = useCallback(async (refresh = false) => {
    if (withoutWorkspace) return
    const tag = ++modelRequest.current
    setModelLoading(true)
    try {
      const directory = await bridge.request('models', { refresh })
      if (tag === modelRequest.current) {
        setModels(directory)
        setModelError('')
      }
    } catch (e) {
      if (tag === modelRequest.current) setModelError(e.message)
    } finally {
      if (tag === modelRequest.current) setModelLoading(false)
    }
  }, [])
  useEffect(() => {
    void loadModels()
    return () => {
      modelRequest.current++
    }
  }, [loadModels])
  useEffect(
    () =>
      bridge.onEvent((e) => {
        if (e.type === 'models/changed') void loadModels(true)
      }),
    [bridge, loadModels],
  )
  const scope = useRef(null),
    creationLock = useRef(false),
    focusCreated = useRef(null),
    sendingLock = useRef(),
    pageLock = useRef(),
    draftRef = useRef(draft),
    attemptRef = useRef(null),
    prefill = useRef(new Map()),
    composerOwner = useRef(null),
    editor = useRef()
  const selectKey = info && preferenceKey(info.sessionScope, 'selected'),
    titleKey = info && preferenceKey(info.sessionScope, 'titles')
  const recoveryKey = !embedded && info && id ? JSON.stringify([info.sessionScope, id]) : null
  const [missingAttachments, setMissingAttachments] = useState(false)
  const hasLocalContent = Boolean(attachments.length || recording || draft.references?.length)
  // Hand focus from a selected side tab to its editor as the draft mounts.
  // A click in the main conversation during the open takes precedence.
  useLayoutEffect(() => {
    if (!embedded || !view) return
    const field = editor.current
    const tab = field?.closest('[role=tabpanel]')?.getAttribute('aria-labelledby')
    if (tab && document.activeElement?.id === tab) field.focus({ preventScroll: true })
  }, [embedded, view?.sessionId])
  useLayoutEffect(() => {
    if (view && view.sessionId === id && (!embedded || view.birth))
      tree.drafts.put(info?.sessionScope, id, view.birth, {
        draft, attachments, attempt, ...(missingAttachments && !hasLocalContent && { omitted: true }),
      })
    if (sideOwner && view && view.sessionId === id)
      sideOwner.store.saveSideDraft(sideOwner.key, view.birth ? null : { draft, attachments, attempt })
  }, [info?.sessionScope, id, view?.sessionId, view?.birth, draft, attachments, attempt, tree, embedded, sideOwner,
    missingAttachments, hasLocalContent])
  const rememberRecovery = (currentDraft = draftRef.current, currentAttempt = attemptRef.current,
    omitted = missingAttachments || Boolean(attachments.length || recording)) => {
    if (!recoveryKey || activeComposerRecovery !== recoveryKey) return
    writeComposerRecovery(recoveryStorage(), info.sessionScope, id, {
      draft: currentDraft,
      attempt: currentAttempt,
      omitted: omitted || Boolean(currentDraft.references?.length),
    })
  }
  useLayoutEffect(() => {
    if (view?.sessionId !== id || !recoveryKey || activeComposerRecovery !== recoveryKey) return
    // Preserve an unacknowledged omission across reloads. Either replacing
    // the missing content or dismissing the notice updates the same draft.
    if (hasLocalContent) setMissingAttachments(false)
    rememberRecovery()
  }, [recoveryKey, view?.sessionId, hasLocalContent, missingAttachments])
  const forgetRecovery = () => {
    if (!recoveryKey || activeComposerRecovery !== recoveryKey) return
    clearComposerRecovery(recoveryStorage(), info.sessionScope, id)
  }
  const titles = useRef({})
  const rememberTitle = useCallback(
    (session, text, replace = false) => {
      if (!titleKey || (!replace && Object.hasOwn(titles.current, session)) || !text) return
      const next = { ...titles.current, [session]: replace ? text : short(text) }
      titles.current = next
      setNames(next)
      save(titleKey, next)
    },
    [titleKey],
  )
  useEffect(() => {
    let active = true
    void Promise.all([
      location.config ?? bridge.request('bootstrap'),
      withoutWorkspace ? null : (location.history ?? bridge.request('list', { withIssues: true })),
    ])
      .then(([config, history]) => {
        if (!active) return
        if (withoutWorkspace) {
          // Leaving the workbench for Home abandons the previous owner's recovery.
          // A fresh launch already at Home keeps the saved row until a workspace opens.
          if (activeComposerRecovery !== null) {
            clearComposerRecoveries(recoveryStorage())
            activeComposerRecovery = null
          }
          setInfo(config)
          return
        }
        const sessions = history.sessions
        setUnavailableSessions(history.unavailable)
        bindPreferences(localStorage, config, sessions)
        const labels = {
          ...saved(preferenceKey(config.sessionScope, 'titles'), {}),
          ...Object.fromEntries(sessions.filter((s) => s.title).map((s) => [s.id, s.title])),
        }
        titles.current = labels
        setNames(labels)
        setInfo(config)
        setCatalog(sessions)
        if (embedded) {
          select(location.sessionId)
          return
        }
        tree.initialSessions.set(config.sessionScope, config.initialSession)
        // A project’s New chat action must never open its previous selection,
        // which may be archived or unavailable. Create once the host is ready.
        if (location.create) return
        showReveal(location.reveal ?? config.reveal)
        if (!lastReveal.current)
          select(
            location.sessionId ??
              (config.explicitSession && (!location.history || location.firstVisit)
                ? config.initialSession
                : saved(preferenceKey(config.sessionScope, 'selected'), config.initialSession)),
          )
      })
      .catch((e) => {
        if (active) setIssue(e.message)
      })
    const off = bridge.onEvent((event) => {
      if (embedded && event.type?.startsWith('navigation/')) return
      if (event.type === 'navigation/reveal') showReveal(event.target)
      if (event.type === 'navigation/launch-error') setIssue(ui(event.message))
      // Saving a Goal can be the first durable action in a virtual chat.
      // There may be no input/admitted to add it before the user switches.
      if (event.type === 'goal-v3/changed' && event.sessionId && event.birth) {
        const { sessionId, birth } = event
        const updatedAt = Date.now()
        setCatalog(items => {
          const current = items.find(item => item.id === sessionId)
          if (current?.birth) return items
          if (!current) return [{ id: sessionId, birth, updatedAt }, ...items]
          return items.map(item => item === current ? { ...item, birth } : item)
        })
      }
      if (
        event.type === 'committed' &&
        (['input/admitted', 'turn/end', 'turn/stopped', 'turn/failed'].includes(event.record.fact.type) ||
          (sideParent(event.sessionId) && event.record.fact.type === 'turn/start'))
      ) {
        const updatedAt = Date.now()
        setCatalog((previous) => [
          {
            ...previous.find((s) => s.id === event.sessionId),
            id: event.sessionId,
            ...(sideParent(event.sessionId) && {
              ...((!previous.find(s => s.id === event.sessionId)?.title && event.record.title) &&
                { title: event.record.title }),
              sideState: ({ 'turn/end': '已完成', 'turn/stopped': '已停止', 'turn/failed': '失敗' })[event.record.fact.type] ?? '執行中',
            }),
            updatedAt,
            ...(event.birth && { birth: event.birth }),
          },
          ...previous.filter((s) => s.id !== event.sessionId),
        ])
      }
      if (event.type === 'disconnected') {
        setOffline(true)
        setIssue(event.message)
      }
    })
    return () => {
      active = false
      off()
    }
  }, [])
  useEffect(() => {
    if (!info || !id) return
    const current = { id }
    scope.current = current
    setIssue('')
    setView(null)
    setPanel(null)
    setModeBusy(false)
    const remembered = saved(modelKey(info.sessionScope, id), null)
    setPreference((current) => {
      if (
        remembered &&
        (((embedded || !info.modelConfigured) && !info.incompleteLaunch) || remembered.windowId === info.windowId)
      )
        return { sessionId: id, choice: remembered.choice }
      // Reloading the same conversation must not discard an in-memory clear
      // that already removed the unavailable selection from storage.
      if (!remembered && current?.sessionId === id && current.cleared === true) return current
      return { sessionId: id, choice: null }
    })
    setStopping(false)
    setCompacting(false)
    setCompactionDone('')
    setSending(false)
    setPaging(false)
    pageLock.current = null
    sendingLock.current = null
    changingPolicy.current = null
    applyPolicy(false)
    const owner = info.sessionScope + '\u0000' + id
    const returning = composerOwner.current !== owner && !prefill.current.has(id)
    if (composerOwner.current !== owner) {
      // Start empty on switches until open verifies the destination generation.
      const switching = !embedded && activeComposerRecovery !== null && activeComposerRecovery !== recoveryKey
      if (switching) clearComposerRecoveries(recoveryStorage())
      const recovered = embedded || switching
        ? { draft: { text: '' }, attempt: null }
        : takeComposerRecovery(recoveryStorage(), info.sessionScope, id)
      if (!embedded) activeComposerRecovery = recoveryKey
      composerOwner.current = owner
      const initial = prefill.current.get(id)
      prefill.current.delete(id)
      const restoredAttempt = initial ? null : recovered.attempt
      setMissingAttachments(!initial && recovered.omitted === true)
      attemptRef.current = restoredAttempt
      setAttempt(restoredAttempt)
      const local = initial ? messageDraft(initial.text ?? '') : recovered.draft
      draftRef.current = local
      setDraft(local)
      setAttachments(initial?.attachments ?? [])
      if (initial) rememberRecovery(local, null, Boolean(initial.attachments?.length))
    }
    let buffer = [],
      ready = false
    const off = bridge.onEvent((notice) => {
      if (scope.current !== current || notice.sessionId !== id) return
      if (notice.type === 'title/changed') {
        rememberTitle(id, notice.title, true)
        return
      }
      if (
        notice.type?.startsWith('terminal/') ||
        notice.type?.startsWith('browser/') ||
        notice.type?.startsWith('video/') ||
        notice.type === 'workspace/file-hint'
      )
        return
      if (notice.type === 'committed' && notice.record.fact.type === 'input/admitted' &&
          notice.record.fact.origin?.kind !== 'goal' && !isTeammateNotice(notice.record.fact)) {
        rememberTitle(
          id,
          notice.record.origin?.objective ||
            notice.record.title ||
            (notice.record.fact.text ? '新對話' : null) ||
            notice.record.fact.references?.[0]?.name ||
            notice.record.fact.images?.[0]?.name ||
            '圖片',
        )
        setCatalog((rows) => (rows.some((r) => r.id === id) ? rows : [{ id }, ...rows]))
      }
      if (!ready) buffer.push(notice)
      else setView((previous) => previous && applyNotice(previous, notice))
    })
    let sideVersion
    const leaveSide = () => {
      if (sideVersion) void bridge.request('side/leave', { sessionId: id, selectionVersion: sideVersion }).catch(() => {})
    }
    void bridge
      .request(embedded ? 'side/open' : 'open', {
        sessionId: id,
        ...(embedded && { parentId: sideOwner.parentId, parentBirth: sideOwner.parentBirth }),
        ...(jump?.sessionId === id && {
          anchor: jump.anchor,
          revealSequence: jump.sequence,
          expectedBirth: jump.expectedBirth,
        }),
      })
      .then((data) => {
        if (embedded) sideVersion = data.selectionVersion
        if (scope.current !== current) return leaveSide()
        const first = buffer.reduce(applyNotice, initialView(data))
        if (embedded && first.birth) sideOwner.opened(first)
        const temp = sideOwner?.store.sideDraft(sideOwner.key)
        const retained = temp && temp.birth === first.birth ? temp :
          returning && tree.drafts.get(info.sessionScope, id, first.birth)
        if (retained) {
          setMissingAttachments(retained.omitted === true)
          draftRef.current = retained.draft
          attemptRef.current = retained.attempt
          setDraft(retained.draft)
          setAttachments(retained.attachments)
          setAttempt(retained.attempt)
          if (first.birth)
            rememberRecovery(retained.draft, retained.attempt, Boolean(retained.omitted || retained.attachments?.length))
        }
        if (embedded && !retained && !first.birth) {
          const initial = { text: '', references: [sideOwner.reference] }
          draftRef.current = initial
          setDraft(initial)
        }
        tree.questions.sync(info.sessionScope, id, first.question ?? null)
        ready = true
        buffer = []
        if (!embedded && !first.gap) {
          save(selectKey, id)
          visits.onOpen(first)
        }
        setView(first)
        if (data.birth)
          setCatalog((rows) =>
            rows.map((row) =>
              row.id === id && row.birth !== data.birth ? { ...row, birth: data.birth } : row,
            ),
          )
        rememberTitle(id, data.title)
        if (relationReturn.current?.id === id) {
          setIssue(relationReturn.current.message)
          relationReturn.current = null
        }
      })
      .catch((e) => {
        if (sideOwner?.seed) sideOwner.seed.deliver = false
        if (scope.current !== current) return
        visits.failed(id, e)
        if (jump?.expectedBirth && jump.origin && jump.origin !== id &&
            (jump.returning || e.code === 'RELATION_UNAVAILABLE')) {
          relationReturn.current = {
            id: jump.origin,
            message: jump.returning ? ui('無法開啟先前的對話，已回到原處。') :
              '目標會話已變更，已返回來源。請重新整理關係清單。',
          }
          setJump(null)
          select(jump.origin)
          return
        }
        setIssue(e.message)
      })
    return () => {
      if (scope.current === current) scope.current = null
      leaveSide()
      off()
    }
  }, [info, id, nonce, jump, selectKey, rememberTitle])
  useEffect(() => {
    if (view?.gap) reload((n) => n + 1)
  }, [view?.gap])
  const rows = useMemo(
    () =>
      timelineRows(
        view?.records ?? [],
        view?.steering,
        false,
        id && view?.question?.scope?.sessionId === id ? view.question.scope : undefined,
        toolLabel,
        view?.localCommands,
        view?.retry,
        view?.pending,
      ),
    [view?.records, view?.steering, view?.question?.scope, view?.localCommands, view?.retry, view?.pending, id, language],
  )
  const launchSelection = info?.modelConfigured ? { profile: info.profile, model: info.model } : null
  const candidateModel =
    view &&
    composerModel({
      draftChoice: draft.selection ?? (embedded && !view.birth && !preference?.choice && !preference?.cleared
        ? sideOwner.model : undefined),
      sessionId: id,
      preference,
      launchChoice: embedded && view.lastSelection ? null : launchSelection,
      incompleteLaunch: info?.incompleteLaunch,
      lastChoice: view?.lastSelection ?? sideOwner?.model,
      preferred: models?.preferred,
    })
  const available = modelAvailable(candidateModel, models?.choices, launchSelection)
  // Never keep showing a model the loaded catalog no longer offers. An explicit
  // launch choice is still shown so its configuration error remains inspectable.
  const selectedModel =
    candidateModel && models && !available && !sameModel(candidateModel, launchSelection)
      ? null
      : candidateModel
  useEffect(() => {
    if (!info || !id || !models) return
    const stale = staleRememberedModel(preference, id, models.choices, launchSelection)
    if (!stale) return
    dropRememberedModel(recoveryStorage(), modelKey(info.sessionScope, id), stale)
    setPreference((current) =>
      current?.sessionId === id && sameModel(current.choice, stale)
        ? { sessionId: id, choice: null, cleared: true }
        : current,
    )
  }, [info, id, models, preference, launchSelection])
  const compaction = compactionStatus(view?.jobs, compacting, selectedModel?.model)
  const effortLevels =
    models?.choices.find((choice) => sameModel(choice, selectedModel))?.reasoningEfforts ?? []
  const imageCapable = models?.choices.find((choice) => sameModel(choice, selectedModel))?.imageInput === true
  const videoRoute = models?.choices.find((c) => sameModel(c, selectedModel) && c.videoInput)
  const queueImageProblem =
    (recording && !models && modelLoading && '正在讀取模型設定…') ||
    (recording && !models && modelError) ||
    (recording &&
      (!videoRoute
        ? '這個模型無法原生讀取影片。請改選支援的 Responses 模型或移除影片。'
        : attachments.length
          ? '這次請單獨傳送影片。'
          : recording.error || (!recording.media ? '正在本機讀取影片資料…' : null))) ||
    (attachments.length && !imageCapable ? '此模型未宣告圖片輸入。請選擇支援圖片的模型，或移除附件。' : '')
  const changeDraft = (value, { keepGoalStatus = false } = {}) => {
    if (attemptRef.current || sendingLock.current) return false
    setDraftIssue('')
    if (!value.text) setMissingAttachments(false)
    if (!keepGoalStatus) goalEntry.current?.onDraftChange?.()
    draftRef.current = value
    setDraft(value)
    rememberRecovery(value, null)
  }
  // Validation applies to this draft only. Editing a message must not hide a
  // disconnected host, unconfirmed submission or permission error.
  useEffect(() => setDraftIssue(''), [id, attachments, recording?.id, selectedModel?.model, selectedModel?.profile])
  const updateImages = (operation) => {
    if (!view || !imageKey || imageActivity.busy() || sendingLock.current || attemptRef.current) return
    setIssue('')
    return imageActivity.run(operation)
  }
  const addImages = (files) => {
    if (!files.length) return
    if (recording) {
      setIssue('這次請單獨傳送影片。')
      return
    }
    const owner = scope.current
    return updateImages(async () => {
      if (
        attachments.length + files.length > imageLimits.count ||
        attachments.reduce((s, i) => s + i.ref.bytes, 0) + files.reduce((s, f) => s + f.size, 0) >
          imageLimits.total
      )
        throw Error('每筆最多 10 張圖片，合計 20 MiB。')
      const items = await imageActivity.inspect(id, files)
      if (scope.current === owner) setAttachments((current) => [...current, ...items])
    })
  }
  const addDisabled = !view || offline || !!attempt || sending || imageBusy || compacting
  const references = useComposerReferences({
    bridge,
    sessionId: id,
    birth: view?.birth,
    selectionVersion: view?.selectionVersion,
    disabled: addDisabled,
    scope,
    editor,
    draft: draftRef,
    update: changeDraft,
    issue: setIssue,
    addImages,
    hasImages: !!attachments.length,
    hasVideo: !!recording,
    closeDrawer: navDrawer.close,
    addVideo(file) {
      imageActivity.dismiss()
      videos.select(file)
    },
    locked: () => !!(attemptRef.current || sendingLock.current || imageActivity.busy()),
  })
  const removeImage = (uid) =>
    updateImages(() =>
      setAttachments((current) => current.filter((item) => item.id !== uid)),
    )
  const pasteImages = (e) => {
    const files = Array.from(e.clipboardData?.files ?? []).filter((file) => file.type.startsWith('image/'))
    if (!files.length) return
    e.preventDefault()
    if (!view || !imageKey || imageActivity.busy() || sendingLock.current || attemptRef.current) {
      setIssue('上一個操作尚未完成。這次沒有貼上圖文，請稍後再試。')
      return
    }
    const pasted = e.clipboardData.getData('text/plain'),
      el = e.currentTarget
    if (pasted) {
      const at = el.selectionStart,
        next = el.value.slice(0, at) + pasted + el.value.slice(el.selectionEnd)
      changeDraft(editDraft(draftRef.current, next))
      requestAnimationFrame(() => {
        if (editor.current === el && el.value === next)
          el.setSelectionRange(at + pasted.length, at + pasted.length)
      })
    }
    void addImages(files)
  }
  async function deliverAttempt(attempt, prepare, fresh) {
    const here = scope.current
    if (!view || !here || attemptRef.current !== attempt || sendingLock.current) return
    const lock = { here, attempt }
    sendingLock.current = lock
    setSending(true)
    setDraftIssue('')
    setIssue('')
    setCompactionDone('')
    let delivered = false
    try {
      const imageData = await prepare?.()
      if (scope.current !== here || sendingLock.current !== lock || attemptRef.current !== attempt) return
      const { kind, payload } = attempt
      // A retry reuses the lease bound by the first delivery.
      if (payload.videoId && fresh) videos.bind(payload.videoId)
      delivered = true
      const result = await bridge.deliver(kind, { sessionId: id, ...payload, ...(imageData && { imageData }) })
      if (scope.current !== here || sendingLock.current !== lock || attemptRef.current !== attempt) return
      if (!result?.ok) {
        const hint = result?.error?.message || result?.error?.code || '主機沒有傳回收據。'
        if (refusedBeforeAdmission(kind, result)) {
          if (payload.videoId) videos.release(payload.videoId)
          attemptRef.current = null
          setAttempt(null)
          rememberRecovery(draftRef.current, null)
          setIssue(
            result.error?.code === 'DRAFT_SESSION_CHANGED' ? '原會話已變更，這筆嘗試未送入目前會話。原文已保留；先前的訊息可能已入列，重新送出會建立新的訊息身分，請先確認再送出。' : '未送出。' + hint,
          )
          return
        }
        setIssue(hint)
        return
      }
      if (!admissionMatches(attempt, result.value)) throw Error('無法核對這筆訊息的收據。')
      attemptRef.current = null
      setAttempt(null)
      goalEntry.current?.onDraftChange?.()
      // Attachment-only edits keep the same text draft. The shortcut and
      // restore guards must still recognize it after a successful send.
      const empty = { text: '' }
      draftRef.current = empty
      setMissingAttachments(false)
      setDraft(empty)
      forgetRecovery()
      if (kind === 'submit' || kind === 'steer') setAttachments([])
      if (kind === 'aside') openSideChat(sideTab(view.birth, payload.asideId))
      setIssue('')
      if (kind === 'submit') {
        rememberTitle(id, payload.text || payload.references?.[0]?.name || payload.images?.[0]?.name || '圖片')
        editor.current?.focus()
      }
    } catch (e) {
      if (scope.current === here && sendingLock.current === lock) {
        if (fresh && !delivered) {
          attemptRef.current = null
          setAttempt(null)
          rememberRecovery(draftRef.current, null)
        }
        setIssue(e.message)
      }
    } finally {
      if (sendingLock.current === lock) {
        sendingLock.current = null
        setSending(false)
      }
    }
  }
  async function submitDraft(kind, original, payload, prepare) {
    if (
      !view ||
      !scope.current ||
      attemptRef.current ||
      sendingLock.current ||
      draftRef.current !== original
    )
      return
    if (payload.attemptBirth && payload.attemptBirth !== view.birth) {
      setIssue('原會話已變更。請先核對原文後再送出。')
      return
    }
    const field = kind === 'submit' ? 'inputId' : kind === 'steer' ? 'steerId' : 'asideId'
    const attempt = { kind, id: payload[field], payload }
    attemptRef.current = attempt
    setAttempt(attempt)
    rememberRecovery(draftRef.current, attempt)
    return deliverAttempt(attempt, prepare, true)
  }
  const retryAttempt = async () => {
    const current = attemptRef.current
    if (!current || sendingLock.current || !view || offline || scope.current?.id !== id) return
    // Never resend an old generation's identity into a replacement session. Release
    // the attempt without touching the draft, and leave the new send to the user.
    if (attemptGenerationChanged(current, view.birth)) {
      if (current.payload?.videoId) videos.release(current.payload.videoId)
      attemptRef.current = null
      setAttempt(null)
      rememberRecovery(draftRef.current, null)
      setIssue('原會話已變更，這筆嘗試未送入目前會話。原文已保留；先前的訊息可能已入列，重新送出會建立新的訊息身分，請先確認再送出。')
      requestAnimationFrame(() => editor.current?.focus())
      return
    }
    rememberRecovery(draftRef.current, current)
    const prepare =
      current.kind === 'submit' || current.kind === 'steer'
        ? () => (attachments.length ? Promise.all(attachments.map((i) => imagePayload(i.blob, i.ref))) : undefined)
        : undefined
    return deliverAttempt(current, prepare, false)
  }
  const send = async () => {
    const original = draftRef.current
    if (
      !view ||
      !available ||
      (embedded && !hasReadyDraft) ||
      offline ||
      modeBusy ||
      sendingLock.current ||
      imageBusy ||
      queueImageProblem ||
      attemptRef.current ||
      references.busy() ||
      (!original.text.trim() && !attachments.length && !original.references?.length)
    )
      return
    const refs = attachments.map((i) => i.ref)
    const snapshot = goalView.current
    const seenGoal = snapshot?.sessionId === id && snapshot.birth === view.birth ? snapshot : null
    const goalAtSend = seenGoal?.ref?.sessionId === id ? seenGoal.ref : undefined
    const emptyGoalSeq = !seenGoal?.ref && seenGoal?.seq > 0 ? seenGoal.seq : undefined
    const approval = approvalPolicy
    // Acquire an active host grant before using the remembered mode.
    if (approval === 'full-access' && !fullAccessActive && !(await ensureFullAccess())) return
    return submitDraft(
      'submit',
      original,
      {
        text: original.text,
        inputId: recording ? 'video:' + recording.id : crypto.randomUUID(),
        ...(recording && { videoId: recording.id }),
        selection: choiceOf(selectedModel),
        ...(refs.length && { images: refs }),
        ...(original.references?.length && { references: original.references }),
        mode: fileAccess.writeTarget,
        approval,
        ...(goalAtSend && { goalAtSend }),
        ...(emptyGoalSeq !== undefined && { emptyGoalSeq }),
        ...(view.unconfirmed && { interrupted: recoveryTarget(view)?.interrupted }),
        ...(view.birth && { attemptBirth: view.birth }),
      },
      async () => {
        if (refs.length) return Promise.all(attachments.map((i) => imagePayload(i.blob, i.ref)))
      },
    )
  }
  const action = async (kind, params) => {
    const here = scope.current
    setIssue('')
    try {
      return await bridge.request(kind, { sessionId: id, ...params })
    } catch (e) {
      if (scope.current === here) setIssue(e.message)
      return undefined
    }
  }
  const sendControl = async (kind) => {
    const original = draftRef.current
    const refs = kind === 'steer' ? attachments.map(i => i.ref) : []
    if (!view?.live || recording || (kind !== 'steer' && attachments.length) ||
        original.references?.length || references.busy() || imageBusy || imageActivity.busy() ||
        view.unconfirmed || offline || stopping || attemptRef.current || sendingLock.current ||
        (!original.text.trim() && !refs.length)) return
    if (refs.length && (!view.birth || !steerImages)) {
      setDraftIssue(ui('目前回合不支援圖片，請保留附件或選擇排隊。'))
      return
    }
    return submitDraft(kind, original, {
      text: original.text,
      ifStartedAt: view.live.start,
      [kind === 'steer' ? 'steerId' : 'asideId']: crypto.randomUUID(),
      ...(view.birth && { attemptBirth: view.birth }),
      ...(refs.length && { images: refs }),
    }, refs.length ? () => Promise.all(attachments.map(i => imagePayload(i.blob, i.ref))) : undefined)
  }
  const stop = async (inputId) => {
    const here = scope.current
    setStopping(true)
    try {
      await action('cancel', { inputId })
    } finally {
      if (here === scope.current) setStopping(false)
    }
  }
  // Manual `/compact [instructions]`: abort the active turn, let the compaction
  // package choose the cut and keep the recent turns, use the selected model,
  // and apply the checkpoint to the following requests without a second step.
  const runCompact = async (instructions = '') => {
    if (!view || offline || sendingLock.current || compacting || attemptRef.current) return
    const original = draftRef.current
    if (attachments.length || recording || imageBusy || original.references?.length || references.busy()) {
      setDraftIssue(ui('壓縮只接受文字指示。請先移除附件和引用。'))
      return
    }
    if (!selectedModel || !available) {
      setDraftIssue('請先選擇模型。')
      return
    }
    const focus = instructions.trim()
    if (focus.length > 2000) {
      setDraftIssue('摘要指示最多 2000 個字元。')
      return
    }
    const here = scope.current,
      lock = { compact: true }
    sendingLock.current = lock
    setCompacting(true)
    setCompactionDone('')
    setIssue('')
    try {
      const live = view.live
      if (live) await bridge.request('cancel', { sessionId: id, inputId: live.inputId })
      const result = await bridge.request('model-work/compact', {
        sessionId: id,
        request: {
          operationId: crypto.randomUUID(),
          selection: choiceOf(selectedModel),
          ...(focus && { instructions: focus }),
        },
      })
      if (scope.current !== here) return
      const outcome = manualCompactOutcome(result)
      if (outcome.done) {
        setCompactionDone(outcome.done)
        if (draftRef.current === original && sendingLock.current === lock) {
          sendingLock.current = null
          changeDraft({ text: '' })
        }
      }
      if (outcome.issue) setIssue(outcome.issue)
    } catch (e) {
      if (scope.current === here) setIssue(e.message)
    } finally {
      if (sendingLock.current === lock) sendingLock.current = null
      if (scope.current === here) setCompacting(false)
    }
  }
  const older = async () => {
    const here = scope.current,
      before = view?.nextBefore
    if (!before || pageLock.current) return
    pageLock.current = here
    setPaging(true)
    try {
      const page = await bridge.request('older', { sessionId: id, before })
      if (scope.current === here)
        setView((old) => (old?.nextBefore === before ? earlierPage(old, page) : old))
    } catch (e) {
      if (scope.current === here) setIssue(e.message)
    } finally {
      if (pageLock.current === here) {
        pageLock.current = null
        setPaging(false)
      }
    }
  }
  const chooseModel = (choice) => {
    const selection = choiceOf(choice)
    setPreference({ sessionId: id, choice: selection, explicit: true })
    save(modelKey(info.sessionScope, id), { choice: selection, windowId: info.windowId })
    setIssue('')
    setPanel(null)
    editor.current?.focus()
  }
  const setMode = async (mode) => {
    const here = scope.current
    setModeBusy(true)
    try {
      const result = await action('mode', { mode })
      if (result && scope.current === here) {
        setView((prev) => ({
          ...prev,
          writable: result.writable,
          ...(result.writable && { priorReadOnly: false }),
          fullAccessEligible: result.fullAccessEligible,
        }))
      }
    } finally {
      if (scope.current === here) setModeBusy(false)
    }
  }
  const create = async (initialChoice) => {
    if (!info || creationLock.current || navigation.opening || offline || modeBusy) return
    const origin = scope.current
    creationLock.current = true
    setCreating(true)
    setPanel(null)
    setPage(null)
    navDrawer.close()
    setIssue('')
    try {
      const { sessionId } = await bridge.request('create')
      const choice = initialChoice ?? selectedModel
      if (choice)
        save(modelKey(info.sessionScope, sessionId), {
          choice: choiceOf(choice),
          windowId: info.windowId,
        })
      setCatalog((items) => [{ id: sessionId, updatedAt: Date.now() }, ...items])
      if (scope.current !== origin) return
      focusCreated.current = sessionId
      setJump(null)
      select(sessionId)
    } catch (e) {
      if (scope.current === origin) setIssue(e.message)
    } finally {
      creationLock.current = false
      setCreating(false)
    }
  }
  async function branchSession(boundary) {
    const here = scope.current,
      source = id
    const pending = preferenceKey(
      info.sessionScope,
      'branch-intent',
      JSON.stringify([source, boundary.before ?? null, boundary.through ?? null]),
    )
    const intentId = localStorage.getItem(pending) ?? crypto.randomUUID()
    localStorage.setItem(pending, intentId)
    const result = await bridge.request('branch', {
      sessionId: source,
      intentId,
      ...boundary,
      sourceSelection: view.selectionVersion,
    })
    if (result.status !== 'ready' || result.sessionId !== 'fork-' + intentId)
      throw Error('無法核對分支收據。')
    if (result.draft && !prefill.current.has(result.sessionId)) {
      const attachments = result.draft.images?.length
        ? forkImageItems(result.draft.images, result.draftImages)
        : []
      prefill.current.set(result.sessionId, { text: result.draft.content, attachments })
    }
    if (selectedModel)
      save(modelKey(info.sessionScope, result.sessionId), {
        choice: choiceOf(selectedModel),
        windowId: info.windowId,
      })
    setCatalog((items) => [
      { id: result.sessionId, title: result.title },
      ...items.filter((i) => i.id !== result.sessionId),
    ])
    if (here === scope.current) {
      setPanel(null)
      chooseSession(result.sessionId)
    }
    localStorage.removeItem(pending)
  }
  function openTools(e) {
    const same = menuAnchor.current === e.currentTarget
    menuAnchor.current = e.currentTarget
    setPanel(panel === 'tools' && same ? null : 'tools')
  }
  function showTool(key) {
    if (key === 'goal') {
      // Opening a menu must never consume the text or attachments already in the composer.
      setPanel(null)
      navDrawer.close()
      if (!id || goalEntry.current?.sessionId !== id) return setIssue(ui('此會話不支援目標。'))
      if (goalEntry.current.canCompose && !draftRef.current.text && !draftRef.current.delivery &&
          !draftRef.current.references?.length && !attachments.length && !recording) composeGoal()
      else void goalEntry.current.open()
      return
    }
    showTab(key)
  }
  function showTab(key, seed) {
    if (key === 'outputs') setOutputFocus(null)
    setPanel(null)
    navDrawer.close()
    toolTabs.show(key, seed)
  }
  function openSideChat(key, seed) {
    if (!view?.birth || embedded) return
    const target = key ?? sideTab(view.birth, allowSideSession ? sideSessionId(view.birth) : crypto.randomUUID())
    if (!target) return
    closeTeam()
    progress.close()
    showTab(target, seed)
  }
  function parentReference() {
    return conversationTarget({ name: titleFor(names, id),
      folder: { id: info.sessionScope, path: info.workspace }, s: { id, birth: view.birth } })
  }
  function askAboutSelection(label, text) {
    if (!allowSideSession || offline || scope.current?.id !== id) return false
    try {
      const references = mergeReferences([], [parentReference(), selectionReference(label, text)])
      // Opening a side draft never carries the one-shot /btw delivery flag.
      openSideChat(undefined, { draft: { text: '', references }, attachments: [], attempt: null })
    } catch (error) {
      setIssue(error.message)
      return false
    }
  }
  function openAgent(key, title) {
    if (!key) return
    closeTeam()
    progress.close()
    showTool(key)
    if (title) toolTabs.namePage(key, title)
  }
  const [workShortcut, setWorkShortcut] = useState(null)
  const [sandboxFocus, setSandboxFocus] = useState(null)
  function composeGoal(fromSlash = false) {
    const original = draftRef.current
    if (!canOpenGoal || scope.current?.id !== id || references.busy() ||
        sendingLock.current || attemptRef.current) return
    if (original.references?.length || attachments.length || recording) {
      setDraftIssue(ui('目標只支援文字。請先移除附件和引用，或改用一般訊息。'))
      return
    }
    if (original.delivery || (!fromSlash && original.text && goalCommand(original.text) !== '')) {
      setDraftIssue(ui('請先送出或清空目前的草稿，再建立目標。'))
      return
    }
    const text = '/goal '
    setIssue('')
    changeDraft({ text })
    const input = editor.current
    input?.focus({ preventScroll: true })
    requestAnimationFrame(() => {
      if (input && editor.current === input && input.value === text && document.activeElement === input)
        input.setSelectionRange(text.length, text.length)
    })
  }
  function clearGoalCommand({ owner, original }) {
    if (scope.current !== owner || draftRef.current !== original || hasLocalContent ||
        references.busy() || imageActivity.busy()) return
    changeDraft({ ...original, text: '' }, { keepGoalStatus: true })
  }
  async function openGoal(objective) {
    if (!canOpenGoal || scope.current?.id !== id || references.busy()) return
    const entry = goalEntry.current
    if (!entry || entry.sessionId !== id) return setIssue(ui('此會話不支援目標。'))
    const owner = scope.current
    const original = draftRef.current
    setIssue('')
    setPanel(null)
    navDrawer.close()
    // After a status lookup the submit button can be disabled. Escape
    // should return to the editor even when that button had focus.
    if (!objective) editor.current?.focus({ preventScroll: true })
    if (attachments.length || recording || original.references?.length) {
      if (objective) return setDraftIssue(ui('目標只支援文字。請先移除附件和引用，或改用一般訊息。'))
      return entry.open()
    }
    // A pending status read can still open later. Only that lookup can
    // consume this exact draft. Menu actions have no submitted command.
    const command = { owner, original }
    const accepted = await (objective ? entry.open(objective) : entry.open('', command))
    if (accepted) clearGoalCommand(command)
  }
  function runSlash(key) {
    if (sendingLock.current || attemptRef.current) return
    if (key === 'goal') return composeGoal(true)
    if (key === 'btw' && embedded) {
      setIssue('請從主對話新增側邊對話。')
      return
    }
    if (key === 'btw' && view?.birth) {
      const content = draftRef.current.text.replace(/^\/btw(?:\s+|$)/u, '')
      changeDraft({ ...draftRef.current, text: content === draftRef.current.text ? '' : content })
      setIssue('')
      openSideChat()
      return
    }
    if (['btw', 'steer', 'queue'].includes(key)) {
      if (!view?.live) {
        setIssue('這個指令需要進行中的回合。')
        return
      }
      changeDraft({ ...draftRef.current, text: '', delivery: slashDelivery(key) })
      setIssue('')
      editor.current?.focus()
      return
    }
    if (key === 'compact') {
      void runCompact()
      return
    }
    changeDraft({ ...draftRef.current, text: '' })
    if (key === 'settings' || key === 'usage') {
      openPage(key === 'settings' ? 'general' : 'usage')
      return
    }
    if (key === 'model') {
      setPanel('models')
      void loadModels(true)
      return
    }
    if (key === 'fork') {
      setPanel('branch')
      return
    }
    if (key === 'review') {
      setWorkShortcut({ id: crypto.randomUUID(), mode: 'review' })
      showTool('model-work')
      return
    }
    showTool(key === 'todo' ? 'todos' : key)
  }
  const startingPane = useRef(new Set())
  async function launchTool(kind, from, closedKey, initialURL) {
    if (!view || offline) return
    setPanel(null)
    navDrawer.close()
    if (!launchers.includes(kind)) {
      if (closedKey) toolTabs.reopen(closedKey, from)
      else toolTabs.launch(kind, from)
      return
    }
    const here = scope.current,
      sessionId = id,
      source = from ?? (toolTabs.snapshot().visible ? toolTabs.snapshot().current : undefined)
    if (from?.startsWith('new:') && !toolTabs.snapshot().tabs.includes(from)) return
    const native = ['browser', 'terminal'].includes(kind)
    const nativeId = crypto.randomUUID()
    const key = native ? kind + ':' + nativeId : kind === 'files' ? 'picker:' + nativeId : 'changes'
    const lock = JSON.stringify([tabScope, source, kind, initialURL])
    if (startingPane.current.has(lock)) return
    startingPane.current.add(lock)
    try {
      if (native) await bridge.request(kind + '/start', { sessionId, id: nativeId })
      if (here !== scope.current || (source && !toolTabs.snapshot().tabs.includes(source))) {
        if (native) await bridge.request(kind + '/close', { sessionId, id: nativeId })
        return
      }
      if (closedKey) {
        const page = toolTabs.recent().find((item) => item.key === closedKey)
        toolTabs.reopen(closedKey, source, key)
        if (kind === 'browser' && page?.url)
          await bridge.request('browser/navigate', { sessionId, id: nativeId, url: page.url })
      } else {
        toolTabs.launch(key, source)
        if (kind === 'browser' && initialURL)
          await bridge.request('browser/navigate', { sessionId, id: nativeId, url: initialURL })
      }
    } catch (e) {
      if (here === scope.current) setIssue(e.message)
    } finally {
      startingPane.current.delete(lock)
    }
  }
  function reopenTool(key, from) {
    if (key.startsWith('terminal:') || key.startsWith('browser:'))
      return launchTool(key.split(':')[0], from, key)
    toolTabs.reopen(key, from)
  }
  const documents = useDocumentActions({ view, bridge, references, offline, embedded, report: setIssue })
  documents.workspace = info?.workspace
  documents.openLink = !offline && view && !embedded ? url => launchTool('browser', undefined, undefined, url) : undefined
  const chooseDocument = !embedded && !offline && view?.fileSourceKind === 'workspace' && !view.proposal
    ? async () => {
        const origin = scope.current
        if (origin?.id !== id) return
        try {
          const result = await bridge.request('workspace/choose-document', { sessionId: id })
          if (scope.current === origin && result?.path) openWorkspaceFile(result.path)
        } catch (error) {
          if (scope.current === origin) setIssue(uiText(error.message))
        }
      }
    : undefined
  function returnToChat() {
    setFullReader(null)
    // When the tools are an overlay, merely focusing a covered input is not enough.
    const backdrop = editor.current?.closest('.neo-work-area')?.querySelector(':scope > .neo-tool-backdrop')
    if (backdrop?.getClientRects().length) toolTabs.hide()
    editor.current?.focus({ preventScroll: true })
  }
  const active = view?.live
  const { queued, steering } = composerPending(view)
  const requestedNew = useRef(location.create)
  useEffect(() => {
    if (requestedNew.current && info) {
      requestedNew.current = false
      void create(location.worktreeModel)
    }
  }, [info])
  useEffect(() => {
    if (!view || focusCreated.current !== view.sessionId) return
    focusCreated.current = null
    if (!page && !panel) editor.current?.focus({ preventScroll: true })
  }, [view?.sessionId, page, panel])
  const sessions = catalog.some((item) => item.id === id) || !id ? catalog : [{ id }, ...catalog]
  const hasMedia = Boolean(attachments.length || recording)
  const deliveryFor = value => resolveDelivery(value, Boolean(active), followUp, Boolean(recording), attachments.length)
  const routing = deliveryFor(draft)
  // A steering attempt belongs to the running model. A queued input belongs
  // to the selected model. Neither choice grants the other image access.
  const steerImages = active?.imageInput ?? models?.choices.some(c => sameModel(c, active?.selection) && c.imageInput === true)
  const imageIssue = kind => kind === 'steer' && attachments.length && !recording
    ? !steerImages || !view?.birth ? '目前回合不支援圖片，請保留附件或選擇排隊。' : ''
    : queueImageProblem
  const imageProblem = imageIssue(routing.kind)
  if (allowSideSession && routing.kind === 'aside') routing.needsTurn = false
  const delivery = routing.hint
  const pendingAttempt = Boolean(attempt)
  const discardAttempt = () => {
    if (!attemptRef.current || sendingLock.current) return
    attemptRef.current = null
    setAttempt(null)
    rememberRecovery(draftRef.current, null)
    setIssue('')
    requestAnimationFrame(() => editor.current?.focus())
  }
  const clearDelivery = () => {
    if (!view || offline || sendingLock.current || attemptRef.current || draftRef.current !== draft)
      return
    const { delivery: _, ...rest } = draft
    changeDraft({ ...rest, text: routing.typed ? routing.text : draft.text })
    setIssue('')
    editor.current?.focus()
  }
  // A restore owns the image lock while loading, but still needs every other
  // composer guard when the images return.
  const composerReady = Boolean(
    view &&
      !pendingAttempt &&
      !offline &&
      !sending &&
      !modeBusy &&
      !applyingPolicy &&
      !references.pending,
  )
  const canUseComposer = composerReady && !imageBusy
  const canOpenGoal = canUseComposer && !compacting
  const canSend = canUseComposer && !imageProblem && (available || (routing.kind === 'steer' && attachments.length > 0))
  const routeDraft = async () => {
    if (sendingLock.current || attemptRef.current || references.busy()) return
    const objective = draftRef.current.delivery ? null : goalCommand(draftRef.current.text)
    if (objective !== null) return openGoal(objective)
    const compactCommand = !draftRef.current.delivery &&
      /^\/compact(?:\s+([\s\S]*))?$/u.exec(draftRef.current.text.trim())
    if (compactCommand) {
      void runCompact(compactCommand[1]?.trim() ?? '')
      return
    }
    if (!canSend) return
    const route = deliveryFor(draftRef.current)
    if (route.kind === 'aside' && embedded) return setIssue('請從主對話新增側邊對話。')
    if (route.kind === 'aside' && allowSideSession) {
      if (recording) return setIssue('請先移除影片再開啟側邊對話。')
      const refs = draftRef.current.references ?? []
      let linked
      try { linked = mergeReferences(refs, [parentReference()]) }
      catch (error) { setIssue(error.message); return }
      const seed = { draft: messageDraft(route.text, linked), attachments, attempt: null,
        deliver: Boolean(route.text.trim() || refs.length || attachments.length) }
      openSideChat(undefined, seed)
      changeDraft({ text: '' })
      setAttachments([])
      return
    }
    if (route.needsTurn) {
      setDraftIssue('目前沒有進行中的回合。請先移除指令或取消這次投遞方式。')
      return
    }
    if (recording && active) {
      setDraftIssue('請等目前回合結束再送出影片。影片仍在附件中。')
      return
    }
    if (route.typed) {
      changeDraft({ ...draftRef.current, text: route.text, delivery: route.kind })
      if (!route.text.trim() && !attachments.length && !draftRef.current.references?.length) return
    }
    if (route.control) {
      if ((route.kind !== 'steer' && attachments.length) || recording || imageBusy || stopping || draftRef.current.references?.length) {
        setDraftIssue('這次無法引導或旁問。含附件的訊息可先排入下一回合。')
        return
      }
      await sendControl(route.kind)
    } else await send()
  }
  // Only a directly submitted "/btw question" carries this one-shot intent.
  // Opening, restoring, or focusing a tab never sends a question.
  useEffect(() => {
    if (!sideOwner || !canSend || !view || view.birth || !sideOwner.seed?.deliver ||
        draft !== sideOwner.seed.draft) return
    sideOwner.seed.deliver = false
    void send()
  }, [canSend, draft, view, sideOwner])
  const goalText = draft.delivery ? null : goalCommand(draft.text)
  const alternateReady = routing.alternate && !stopping && !compacting && canUseComposer &&
    !(routing.alternate === 'steer' && view.unconfirmed)
  // Without a handler FileComposer falls back to ordinary Enter. Keep intercepting
  // while cancellation settles, even if the live turn has already disappeared.
  const alternateSend = stopping || routing.alternate
    ? () => {
        if (!alternateReady || draftRef.current !== draft || references.busy() || imageActivity.busy() ||
            sendingLock.current || attemptRef.current)
          return setDraftIssue(ui('這次快捷鍵未送出訊息。請確認草稿後再試。'))
        if (routing.alternate === 'queue' && !available)
          return setDraftIssue(ui('選擇模型後即可送出訊息。'))
        const problem = imageIssue(routing.alternate)
        if (problem) return setDraftIssue(ui(problem))
        return routing.alternate === 'steer' ? sendControl('steer') : send()
      }
    : undefined
  const goalRequested = goalText !== null
  const mainLabel = goalRequested ? ui(goalText ? '建立並開始' : '查看會話目標') : routing.label
  const serviceStatus = useServiceStatus(bridge, view?.sessionId)
  const hasReadyDraft = Boolean(draft.text.trim() || attachments.length ||
    (draft.references?.length && !(embedded && draft.references.length === 1 &&
      draft.references[0].target?.birth === sideOwner.parentBirth)))
  const primaryStops = Boolean(active && !hasReadyDraft)
  const steerTarget = {
    birth: view?.birth, draft, hasMedia, missingAttachments,
    ready: composerReady && !compacting && view?.sessionId === id,
  }
  const latestSteerTarget = useRef()
  useLayoutEffect(() => { latestSteerTarget.current = steerTarget })
  const canTakeSteer = !imageBusy && canRestoreSteer(steerTarget)
  const restoreSteer = (item) => {
    const owner = scope.current, started = { ...steerTarget, draft: draftRef.current }
    const canApply = () => owner?.id === id && scope.current === owner &&
      !attemptRef.current && !sendingLock.current && !references.busy() &&
      canRestoreSteer({ ...latestSteerTarget.current, draft: draftRef.current }, started)
    if (!canTakeSteer || imageActivity.busy() || !canApply()) return
    if (!item.images?.length) {
      changeDraft(messageDraft(item.text))
      editor.current?.focus()
      return
    }
    return updateImages(async () => {
      const data = await bridge.request('inputImages', {
        sessionId: id, attemptBirth: view.birth, steerId: item.steerId, images: item.images,
      })
      if (!canApply()) return
      const restored = forkImageItems(item.images, data)
      if (changeDraft(messageDraft(item.text)) === false) return
      setAttachments(restored)
      editor.current?.focus()
    })
  }
  const emptyChat = withoutWorkspace || (view && !view.headRevision && !view.live && !view.branch)
  const preview = active?.text ? { stepStartSeq: active.step, text: active.text, offset: 0 } : undefined
  // A terminal provider refusal with zero retries is already in the
  // conversation. Keep a separate strip for real retries and live waits.
  const retry = view?.retry?.phase === 'failed' && rows.some(r => r.firstAttemptFailed)
    ? undefined : view?.retry
  const liveRetry = active && !offline && retry?.inputId === active.inputId &&
    retry.start === active.start && retry.step === active.step &&
    (retry.phase === 'waiting' || retry.phase === 'attempting')
  const status = view?.unconfirmed?.goalReplyMissing
    ? uiText(view.unconfirmed.goalReplyMissing === 'complete'
      ? '目標已完成，未送出最後回答' : '目標已受阻，未送出最後回答')
    : view?.unconfirmed || liveRetry
    ? null
    : stopping ? uiText('正在停止派工…')
    : view?.question || view?.approval
      ? null
      : active
        ? turnPhase(view, toolLabel) +
          (active.selection && !sameSelection(active.selection, selectedModel)
            ? ' · ' + modelText(active.selection)
            : '')
        : !available && !withoutWorkspace
          ? modelLoading
            ? '正在讀取模型設定…'
            : selectedModel
              ? '先前選擇的模型目前無法使用，請重新選擇。'
              : '選擇模型後即可送出訊息。'
          : null
  const folderName = info?.workspace && folderLabel(
    navigation.state?.folders.find((f) => f.id === info.sessionScope) ?? { path: info.workspace },
  )
  const canCreate = Boolean(info) && !creating && !navigation.opening && !modeBusy && !offline
  const quickMode = panel?.startsWith('quick:') ? panel.slice(6) : null
  const commandsForWindow = useWorkbenchCommands({
    embedded, panel, page, setPanel, setPage, findMessages, openPage, showTool, launchTool, toolTabs, leaveSettings,
    sidebar: navDrawer, view, info, sessions, navigation, sort, editor, progress, teamTrigger, activity,
    create: newConversation, canCreate, canChooseModel: !!view && !offline && !pendingAttempt && !sending,
    loadModels, canOpenGoal, openSideChat, canSeeProgress: !!view && !emptyChat && !offline && !historical,
    readingNavigation: historical || emptyChat ? undefined : readingNavigation, showDiagnostics,
    allowSideSession, offline, chooseDocument,
  })
  const quickButton = (
    <button type="button" className="neo-quick-trigger"
      aria-keyshortcuts="Control+K" aria-label="快速開啟" title={ui('快速開啟') + ' · Ctrl+K'}
      aria-haspopup="dialog" aria-expanded={!!quickMode}
      onClick={() => setPanel('quick:all')}>
      <Search size={15} aria-hidden="true" /><kbd>Ctrl K</kbd>
    </button>
  )
  const header = page ? (
    <TitleBar
      bridge={chromeBridge}
      title={pageTitle}
      leading={<>
        <button type="button" className="neo-icon" aria-label="返回會話" title="返回會話" onClick={closePage}>
          <ArrowLeft size={17} aria-hidden="true" />
        </button>
        {quickButton}
      </>}
    />
  ) : (
    <TitleBar
      bridge={chromeBridge}
      title=""
      leading={<>
        <button
          className="neo-icon"
          title="切換側欄"
          aria-label="切換側欄"
          aria-expanded={navDrawer.visible}
          onClick={navDrawer.toggle}
        >
          <PanelLeft size={17} />
        </button>
        {(visits.canBack || visits.canForward || visits.pending) && (
          <div className="neo-visit-controls">
            <button type="button" className="neo-icon" aria-label="返回上一個對話" aria-keyshortcuts="Control+["
              disabled={!visits.canBack || !view || offline} onClick={visits.back}
              title={ui('返回上一個對話') + ' · Ctrl+['}><ArrowLeft size={15} /></button>
            <button type="button" className="neo-icon" aria-label="前進至下一個對話" aria-keyshortcuts="Control+]"
              disabled={!visits.canForward || !view || offline} onClick={visits.forward}
              title={ui('前進至下一個對話') + ' · Ctrl+]'}><ArrowRight size={15} /></button>
          </div>
        )}
        {quickButton}
      </>}
    >
      {!withoutWorkspace && (
        <LanguageStatus
          key={id}
          value={serviceStatus}
          bridge={bridge}
          id={id}
          inspect={() => showTool('language')}
          manage={() => openPage('language')}
        />
      )}
      <button
        ref={toolsTrigger}
        className="neo-action neo-tools-trigger"
        onClick={openTools}
        aria-label="工作台工具"
        title="工作台工具"
        aria-haspopup="dialog"
        aria-expanded={panel === 'tools'}
        disabled={!view}
      >
        <PanelsTopLeft size={15} /> 工具
      </button>
      {view && fileAccess.editDirectory && (
        <TeamModeControl key={diagnosticScope} bridge={bridge} sessionId={id} view={view}
          disabled={offline || historical || navigation.opening} />
      )}
      {view?.completedCount > 0 && (
        <button
          className="neo-icon"
          type="button"
          aria-label="建立會話分支"
          title="從已完成的回答開始另一段對話"
          disabled={offline || Boolean(page)}
          onClick={() => setPanel('branch')}
        >
          <MessagesSquare size={16} />
        </button>
      )}
      {!toolLayout.visible && (
        <button
          className="neo-icon"
          title="展開右側欄"
          aria-label="展開右側欄"
          disabled={!view}
          onClick={() => {
            setPanel(null)
            navDrawer.close()
            toolTabs.reveal()
          }}
        >
          <PanelRightOpen size={15} />
        </button>
      )}
      <button
        className="neo-icon"
        aria-label="重新讀取對話"
        title="重新讀取對話"
        disabled={!id || offline}
        onClick={() => reload((n) => n + 1)}
      >
        <RefreshCw size={15} />
      </button>
    </TitleBar>
  )
  const workbench = (
    <div
      className={embedded ? 'neo-workbench neo-linked-chat' :
        'neo-workbench' + (navDrawer.docked && !page ? '' : ' sidebar-hidden')}
      onKeyDown={(event) => {
        if (
          !page ||
          panel ||
          event.key !== 'Escape' ||
          event.repeat ||
          event.defaultPrevented ||
          event.nativeEvent.isComposing ||
          event.keyCode === 229
        )
          return
        // Let the foreground dialog handle Escape, including native cancel and any veto.
        if (event.target.closest('dialog, [role="dialog"], [role="alertdialog"]')) return
        event.preventDefault()
        closePage()
      }}
    >
      {!embedded && <>
      <WorkbenchNavigation
        page={page}
        ready={Boolean(info)}
        report={setIssue}
        openPage={(next) => {
          if (next === 'search') findMessages(info ? 'workspace' : 'all')
          else openPage(next)
        }}
        homeOpen={!page && navDrawer.visible}
        homeButtonRef={navDrawer.home}
        onOpenWorkspace={withoutWorkspace ? () => leaveSettings(() => navigation.open()) : undefined}
        onHome={page ? closePage : navDrawer.toggle}
        onHomePointerEnter={navDrawer.enterHome}
        onHomePointerLeave={navDrawer.leave}
        canCreate={canCreate}
        onCreate={() => leaveSettings(newConversation)}
      />
      {header}
      {navDrawer.narrow && navDrawer.temporary && (
        <button
          className="neo-nav-backdrop"
          aria-label="收合會話側欄"
          tabIndex={-1}
          onClick={navDrawer.close}
        />
      )}
      <div
        id="navigation-sidebar"
        ref={navDrawer.panel}
        hidden={Boolean(page) || !navDrawer.visible}
        className={'neo-nav-surface' + (navDrawer.temporary && !navDrawer.docked ? ' neo-nav-overlay' : '')}
        onPointerEnter={navDrawer.enterPanel}
        onPointerLeave={navDrawer.leave}
      >
        <ProjectSidebar
          info={desktop}
          navigation={navigation}
          sessions={sessions}
          current={id}
          label={navigation.label}
          onReference={addDisabled || references.pending ? undefined : references.conversation}
          running={Boolean(view?.live)}
          onRenamed={(target, title) => {
            if (target.folderId === info?.sessionScope) rememberTitle(target.sessionId, title, true)
          }}
          choose={chooseSession}
          close={navDrawer.close}
          create={newConversation}
          manage={manageProjects}
          disabled={creating || navigation.opening || modeBusy || !info || offline}
          sort={sort}
          needsApproval={needsApproval}
          activity={activity}
          unavailableSessions={unavailableSessions}
        />
      </div>
      </>}
      <ChatProviders
        bridge={bridge}
        view={view}
        tabs={toolTabs}
        sessionScope={info?.sessionScope}
        choice={available ? selectedModel : null}
        explicitChoice={Boolean(available && preference?.sessionId === id && preference?.explicit &&
          selectedModel === preference.choice)}
        writable={view?.writable}
        approval={approvalPolicy}
        fullAccessActive={fullAccessActive}
        ensureFullAccess={ensureFullAccess}
        offline={offline}
      >
        <div className="neo-workspace">
          {documents.feedback}
          {page && withoutWorkspace && navigation.openError && (
            <div className="neo-nav-error" role="alert">
              {navigation.openError}
              <button type="button" onClick={navigation.clearOpenError} aria-label="關閉">
                <X size={14} />
              </button>
            </div>
          )}
          {page && (
            <main className="neo-navigation-page" aria-label={pageTitle}>
              {page === 'library' ? (
                <ProjectLibrary
                  nav={navigation}
                  initial={editProject}
                  opened={() => setProjectEditor(null)}
                />
              ) : page === 'search' && desktop ? (
                <ConversationSearch
                  key={searchRequest}
                  bridge={bridge}
                  info={desktop}
                  sessionId={id}
                  birth={view?.birth}
                  memory={searchMemory}
                  navigation={navigation}
                  close={closePage}
                />
              ) : desktop ? (
                <WorkbenchSettings
                  leaveRef={settingsLeave}
                  showDiagnostics={withoutWorkspace ? undefined : showDiagnostics}
                  useSkill={
                    view && !pendingAttempt && !sending
                      ? (s) => leaveSettings(() => {
                          if (scope.current?.id !== id || sendingLock.current || attemptRef.current) return
                          const old = draftRef.current
                          changeDraft({
                            ...old,
                            text: [
                              old.text,
                              '參考已審閱的技能文件 ' +
                                s.skill +
                                '（' +
                                s.plugin +
                                '，' +
                                s.commit.slice(0, 10) +
                                '）\n\n' +
                                s.text,
                            ]
                              .filter(Boolean)
                              .join('\n\n'),
                          })
                          closePage()
                          requestAnimationFrame(() => editor.current?.focus())
                        })
                      : undefined
                  }
                  choice={selectedModel}
                  bridge={bridge}
                  key={desktop.sessionScope ?? desktop.windowId}
                  section={page}
                  navigate={openPage}
                  info={desktop}
                  nav={navigation}
                  view={view}
                  sort={sort}
                  setSort={(value) => {
                    save('neo-session-order', value)
                    setSort(value)
                  }}
                />
              ) : (
                <p role="status">{issue || '正在讀取工作區…'}</p>
              )}
            </main>
          )}
          <div
            hidden={Boolean(page)}
            className={'neo-work-area' + (view && toolLayout.visible ? ' has-tools' : '')}
            data-expanded-reader={expanded || undefined}
            onFocusCapture={event => {
              if (toolLayout.visible && event.target.closest('.neo-conversation') === event.currentTarget.firstElementChild) {
                if (expanded) setFullReader(null)
                if (event.target === editor.current &&
                    event.currentTarget.querySelector(':scope > .neo-tool-backdrop')?.getClientRects().length) toolTabs.hide()
              }
            }}
          >
            <main className={'neo-conversation' + (emptyChat ? ' neo-empty-chat' : '')}>
              {view && !emptyChat && !embedded && (
                <header className="neo-thread-heading">
                  {fileAccess.editDirectory ? (
                    <button type="button" className="neo-session-folder neo-location-link"
                      aria-label="工作位置" aria-haspopup="dialog" title={info.workspace}
                      disabled={offline} onClick={() => setPanel('location')}>
                      <bdi>{folderName}</bdi><ChevronDown size={12} aria-hidden="true" />
                    </button>
                  ) : <span className="neo-session-folder" title={info.workspace}>{folderName}</span>}
                  <h1 title={titleFor(names, id)}>
                    <button
                      type="button"
                      className="neo-title-button"
                      disabled={!view.birth || offline}
                      onClick={() => setPanel('title')}
                      aria-label="重新命名會話"
                      title="重新命名會話"
                    >
                      <span>{titleFor(names, id)}</span>
                      <ChevronDown size={13} />
                    </button>
                  </h1>
                  {fileAccess.snapshot && (
                    <SnapshotLocation bridge={bridge} view={view} open={() => showTool('changes')} />
                  )}
                  <button
                    type="button"
                    ref={progress.trigger}
                    className="neo-icon neo-progress-toggle"
                    data-active={progress.running || undefined}
                    aria-label="切換會話進度"
                    title="切換會話進度"
                    aria-expanded={progress.visible}
                    aria-controls="neo-session-progress"
                    disabled={offline || historical}
                    onClick={() => {
                      closeTeam()
                      progress.toggle()
                    }}
                  >
                    <ListChecks size={16} aria-hidden="true" />
                    {progress.shellCount > 0 && (
                      <span className="neo-progress-meter" title={ui('背景命令')}>Shell {progress.shellCount}</span>
                    )}
                    {progress.total > progress.done && (
                      <span className="neo-progress-meter">{progress.done}/{progress.total}</span>
                    )}
                  </button>
                  <button
                    type="button"
                    ref={teamTrigger}
                    className="neo-icon neo-team-toggle"
                    aria-label="查看團隊進度"
                    title="查看團隊進度"
                    aria-expanded={teamOpen}
                    aria-controls={teamOpen ? 'neo-session-team' : undefined}
                    data-active={teamActive || progress.agentCount > 0 || undefined}
                    disabled={offline || historical}
                    onClick={() => {
                      if (teamOpen) return closeTeam()
                      progress.close()
                      showTeam({ scope: diagnosticScope })
                    }}
                  >
                    <Users size={16} aria-hidden="true" />
                  </button>
                </header>
              )}
              {view?.branch?.inheritedTurns > 0 && (
                <InheritedConversation key={id} bridge={bridge} id={id} count={view.branch.inheritedTurns} />
              )}
              <div className="neo-thread-body" ref={progress.thread}>
                {view?.birth && !page && !panel && !offline && !historical && !emptyChat && (
                  <MessageSelection
                    key={diagnosticScope} thread={progress.thread} records={view.records}
                    aside={allowSideSession ? askAboutSelection : undefined}
                    branch={embedded || !fileAccess.editDirectory || navigation.opening ? undefined : (fact) => {
                      setBranchPoint({ scope: diagnosticScope, id: fact.inputId, text: fact.text })
                      setPanel('branch-before')
                    }}
                  />
                )}
                {view && !emptyChat && !historical && !embedded && (
                  <SessionProgress
                    commands={commands}
                    chats={chats}
                    openSideChat={openSideChat}
                    openOutput={openOutput}
                    agents={agents}
                    openAgent={openAgent}
                    visible={progress.visible}
                    progress={progress}
                    bridge={bridge}
                    view={view}
                    key={'progress:' + id}
                    showTool={showTool}
                  />
                )}
                {teamOpen && view && !emptyChat && !historical && (
                  <TeamPanel
                    key={diagnosticScope}
                    bridge={bridge}
                    view={view}
                    data={teamData}
                    agents={agents}
                    openAgent={openAgent}
                    openUsage={() => { closeTeam(); showTool('context') }}
                    close={closeTeam}
                    trigger={teamTrigger}
                  />
                )}
                {historical ? (
                  <HistoricalConversation
                    openOutput={openOutput}
                    openSource={openSource}
                    workspace={info.workspace}
                    directoryId={info.directoryId}
                    key={jump.sequence}
                    bridge={bridge}
                    sessionId={id}
                    sessionScope={info.sessionScope}
                    birth={view.birth}
                    suspended={Boolean(page)}
                    reading={!!jump.reading}
                    documents={documents}
                    openFile={offline ? undefined : openWorkspaceFile}
                    memory={jump.reading ? undefined : searchMemory}
                    onResults={() => openPage('search')}
                    initial={view.passage}
                    latest={() => {
                      tree.readingPositions.delete(readingScope)
                      setJump(null)
                    }}
                  />
                ) : withoutWorkspace ? (
                  <WorkspaceStart
                    navigation={navigation}
                    create={() => manageProjects(true)}
                    connect={() => openPage('providers')}
                    issue={issue}
                  />
                ) : emptyChat && embedded ? (
                  <div className="neo-side-chat-empty">
                    <MessagesSquare size={20} />
                    <strong>{ui('側邊對話')}</strong>
                    <p>{ui('共用工作區，訊息與核准模式各自獨立。')}</p>
                  </div>
                ) : emptyChat ? (
                  <>
                    <h1 className="neo-empty-title">
                      {fileAccess.editDirectory ? (
                        <button type="button" className="neo-location-link" aria-label="工作位置"
                          title={info.workspace} aria-haspopup="dialog" disabled={offline}
                          onClick={() => setPanel('location')}>
                          <span>在 {folderName} 開始對話</span>
                          <ChevronDown size={17} aria-hidden="true" />
                        </button>
                      ) : <span>在 {folderName} 開始對話</span>}
                    </h1>
                    {fileAccess.snapshot && (
                      <p className="neo-snapshot-note">
                        <GitBranch size={14} aria-hidden="true" />
                        變更只保留在提案中，工作區原檔不會自動更新。
                      </p>
                    )}
                  </>
                ) : view ? (
                  <AttachmentTimeline
                    approval={view.approval}
                    programs={view.live?.programs}
                    documents={documents}
                    openSource={openSource}
                    openOutput={openOutput}
                    key={'timeline:' + id}
                    openFile={offline ? undefined : openWorkspaceFile}
                    bridge={bridge}
                    sessionId={id}
                    rows={rows}
                    records={view.records}
                    readingMemory={tree.readingPositions}
                    readingScope={readingScope}
                    readingNavigation={readingNavigation}
                    onReadingHistory={embedded ? undefined : (anchor) => {
                      if (!view.birth || !anchor || scope.current?.id !== id) return
                      setJump({ sessionId: id, expectedBirth: view.birth, anchor, reading: true })
                    }}
                    assistantPreview={preview}
                    running={Boolean(active)}
                    history={view.nextBefore || paging ? { earlier: older, loading: paging } : undefined}
                  />
                ) : (
                  <div className="neo-loading">
                    {issue
                      ? jump && <button onClick={() => setJump(null)}>開啟最新會話</button>
                      : '正在讀取會話…'}
                  </div>
                )}
                <CompactionNotice status={compaction} done={compactionDone} />
              </div>
              <div className="neo-dock" hidden={withoutWorkspace}>
                {missingAttachments && view && !hasLocalContent && (
                  <div className="neo-draft-missing">
                    <span role="status">先前的附件或引用未保留，送出前請重新加入。</span>
                    <button type="button" className="neo-icon" aria-label="關閉"
                      onClick={() => setMissingAttachments(false)}><X size={14} /></button>
                  </div>
                )}
                {view?.live?.changeRevision && !historical && <LiveChanges turn={view.live} />}
                {!withoutWorkspace &&
                  (!info ||
                    offline ||
                    issue ||
                    view?.issue ||
                    (view?.dormantQueue && queued.length > 0) ||
                    attempt) && (
                    <div className="neo-diagnostics-shortcuts">
                      <button type="button" onClick={showDiagnostics}>
                        查看會話診斷
                      </button>
                    </div>
                  )}
                <div className="neo-status" data-phase={active?.phase ?? ''}>
                  {(status || ((view?.approval || view?.question) && active && hasReadyDraft)) && (
                    <>
                      <i />
                      {status && <span role="status" aria-live="polite">{status}</span>}
                      {status && active && !stopping && !offline && !historical && !page && !view.gap && !view.unconfirmed &&
                        <TurnElapsed live={active} />}
                      {active && hasReadyDraft && (
                        <button
                          type="button"
                          className="neo-stop-link"
                          aria-label="停止回合"
                          disabled={stopping || offline}
                          onClick={() => stop(active.inputId)}
                        >
                          停止目前回合
                        </button>
                      )}
                      {alternateReady && !view?.approval && !view?.question && (
                        <span className="neo-followup-hint">
                          <kbd>Enter</kbd> {routing.kind === 'queue' ? '排隊' : '引導'}
                          <kbd>Ctrl+Enter</kbd> {routing.alternate === 'queue' ? '排隊' : '引導'}
                        </span>
                      )}
                    </>
                  )}
                  {!embedded && !historical && !offline && !page && <RemainingWork view={view} progress={progress} />}
                </div>
                <RetryProgress retry={retry} live={active} onStop={stop} stopping={stopping} offline={offline} />
                {view?.dormantQueue && queued.length > 0 && (
                  <button
                    type="button"
                    className="neo-action"
                    onClick={async () => {
                      if (
                        await action('resumeQueue', {
                          inputId: queued[0].inputId,
                          admitted: queued[0].admitted,
                        })
                      )
                        reload((n) => n + 1)
                    }}
                  >
                    繼續處理 {queued.length} 筆排隊訊息
                  </button>
                )}
                {view?.birth && (
                  <QueuedMessages
                    key={diagnosticScope} owner={diagnosticScope} sessionId={id} birth={view.birth}
                    bridge={bridge} queued={queued} modelText={modelText} held={tree.returned}
                    disabled={offline || stopping} report={setIssue} refresh={() => reload((n) => n + 1)}
                    take={canUseComposer && !compacting && !draft.text && !draft.delivery &&
                      !hasMedia && !draft.references?.length ? (text) => {
                        if (draftRef.current !== draft || references.busy() || imageActivity.busy()) return false
                        if (changeDraft({ text, delivery: 'queue' }) === false) return false
                        setIssue('')
                        const input = editor.current
                        requestAnimationFrame(() => {
                          if (input && input === editor.current && input.value === text && !input.closest('[hidden]')) {
                            input.focus({ preventScroll: true })
                            input.setSelectionRange(text.length, text.length)
                          }
                        })
                        return true
                      } : undefined}
                  />
                )}
                {steering.map((s) => (
                  <div className="neo-queued" key={s.steerId}>
                    <span>
                      {s.status === 'pending' ? '等待引導' : '引導未納入'} · {s.text}
                      {s.images?.length ? ' · ' + uiText('圖片：{count}', { count: s.images.length }) : null}
                    </span>
                    {s.status === 'pending' && active?.start === s.start ? (
                      <button
                        type="button"
                        className="neo-icon"
                        aria-label="取消引導"
                        title="取消引導"
                        onClick={() => action('cancelSteer', { steerId: s.steerId })}
                      >
                        <X size={14} />
                      </button>
                    ) : (
                      s.status === 'unapplied' && (
                        <button
                          type="button"
                          className="neo-action"
                          disabled={!canTakeSteer}
                          onClick={() => restoreSteer(s)}
                        >
                          {s.images?.length ? '取回圖文' : '取回原文'}
                        </button>
                      )
                    )}
                  </div>
                ))}
                {view?.approval && (
                  <ApprovalRequest
                    key={view.approval.token}
                    item={view.approval}
                    openPreview={(id) => toolTabs.show('job:' + id)}
                    project={
                      navigation.state?.projects.find(
                        (p) =>
                          p.id === navigation.state.folders.find((f) => f.id === info.sessionScope)?.project,
                      )?.name
                    }
                    decide={(token, decision, repeat) =>
                      bridge.request('approval/decide', { sessionId: id, token, decision, repeat })
                    }
                  />
                )}
                {applyingPolicy && (
                  <span role="status" className="neo-delivery-hint">
                    正在套用核准方式…
                  </span>
                )}
                <VideoAttachment
                  item={recording}
                  modelName={videoRoute?.label}
                  disabled={pendingAttempt || sending}
                  remove={videos.clear}
                />
                <AttachedImages
                  items={attachments}
                  remove={removeImage}
                  disabled={sending || pendingAttempt || imageBusy}
                />
                {imageBusy && <small role="status">正在驗證圖片…</small>}
                {imageActivity.error && (
                  <div className="neo-delivery-hint" role="alert">
                    <span>{imageActivity.error}</span>
                    <button type="button" aria-label="關閉圖片提示" onClick={imageActivity.dismiss}>
                      ×
                    </button>
                  </div>
                )}
                {attempt && view && (
                  <section className="neo-pending-receipt" aria-label="核對訊息收據">
                    <div>
                      <span role="status">
                        {sending
                          ? '等待主機受理…'
                          : attemptGenerationChanged(attempt, view.birth)
                            ? '原會話已變更，這筆嘗試無法沿用；釋放後可編輯原文再送出。先前訊息可能已入列，重新送出會建立新的訊息身分。'
                            : '未確認主機是否受理這筆訊息。重新送出沿用同一訊息身分，不會重複入列。'}
                      </span>
                      <button
                        type="button"
                        className="neo-action"
                        disabled={offline || sending}
                        onClick={retryAttempt}
                      >
                        {attemptGenerationChanged(attempt, view.birth) ? '釋放並編輯原文' : '重新送出'}
                      </button>
                      <button
                        type="button"
                        className="neo-action"
                        disabled={offline || sending}
                        onClick={() => reload((n) => n + 1)}
                      >
                        重新讀取會話
                      </button>
                    </div>
                    {!sending && (
                      <details>
                        <summary>放棄這筆嘗試</summary>
                        <p>先前的操作可能已執行。放棄後可修改原文再送出，可能重複執行及計費。</p>
                        <button type="button" className="neo-action" onClick={discardAttempt}>
                          放棄並編輯原文
                        </button>
                      </details>
                    )}
                  </section>
                )}
                {view && !pendingAttempt && !goalRequested && (delivery || (active && hasReadyDraft && !recording)) && (
                  <div className="neo-delivery-hint">
                    <span role="status">
                      {routing.needsTurn
                        ? (delivery === 'aside' ? '旁問' : delivery === 'steer' ? '引導' : '排隊') +
                          '需要進行中的回合。原文已保留。'
                        : routing.kind === 'aside'
                          ? '旁問 · 使用獨立模型請求'
                          : routing.kind === 'steer'
                            ? '這筆引導目前回合'
                            : active
                              ? '這筆排入下一回合'
                              : '這筆送出為一般訊息'}
                      {attachments.length ? ' · ' + uiText('圖片：{count}', { count: attachments.length }) : null}
                    </span>
                    {delivery && <button
                      type="button"
                      aria-label="取消這次投遞方式"
                      disabled={sending || offline || !view}
                      onClick={clearDelivery}
                    >
                      ×
                    </button>}
                  </div>
                )}
                {view && (
                  <ComposerGoalControls
                    key={'goal:' + id + ':' + view.selectionVersion}
                    entryRef={goalEntry}
                    workspace={fileAccess.editDirectory}
                    openSource={openSource}
                    openJob={job => showTool('job:' + job)}
                    controlRef={goalView}
                    sessionBirth={view.birth}
                    onCreated={rememberTitle}
                    onComposeGoal={composeGoal}
                    onStatusOpened={clearGoalCommand}
                    interruption={recoveryTarget(view)}
                    bridge={bridge}
                    sessionId={id}
                    choice={available ? selectedModel : null}
                    approval={approvalPolicy}
                    fullAccessActive={fullAccessActive}
                    ensureFullAccess={ensureFullAccess}
                    offline={offline}
                  />
                )}
                <section className="session-composer" {...references.area}
                  data-reference-drop={references.hover || undefined}>
                  {view?.question && (
                    <QuestionCard
                      key={view.question.token}
                      drafts={tree.questions}
                      sessionScope={info.sessionScope}
                      sessionId={id}
                      item={view.question}
                      touch={(token) => bridge.request('question/touch', { sessionId: id, token })}
                      reply={(token, response) =>
                        bridge.request('question/answer', { sessionId: id, token, response })
                      }
                    />
                  )}
                  <ComposerSurface
                    onSubmit={routeDraft}
                    error={
                      (issue || draftIssue || imageProblem || view?.issue) && (
                        <span role="alert">{issue || draftIssue || imageProblem || view?.issue}</span>
                      )
                    }
                    editor={
                      <>
                        <ReferenceStrip items={view ? draft.references : undefined} pending={references.pending}
                          bridge={bridge} sessionId={id}
                          disabled={addDisabled || references.pending} remove={references.remove} />
                        <FileComposer
                          key={id}
                          editor={editor}
                          bridge={bridge}
                          sessionId={id}
                          text={view ? draft.text : ''}
                          goalPrompt={goalRequested}
                          placeholder={withoutWorkspace ? '從左側欄開啟工作區後即可輸入訊息' : undefined}
                          disabled={!view || offline || pendingAttempt || sending || compacting}
                          onChange={(text) => changeDraft(editDraft(draftRef.current, text))}
                          onPaste={pasteImages}
                          command={draft.delivery ? undefined : runSlash}
                          send={routeDraft}
                          alternateSend={alternateSend}
                          history={view?.sessionId === id && view?.birth && !draft.delivery &&
                            !draft.references?.length && !hasMedia && !imageBusy && !references.pending
                            ? { scope: info?.sessionScope, sessionId: id, birth: view.birth, records: view.records }
                            : null}
                        />
                      </>
                    }
                    leadingActions={
                      <React.Fragment key={id}>
                        <input
                          hidden
                          type="file"
                          ref={fileInput}
                          multiple
                          onChange={(e) => {
                            const files = Array.from(e.target.files ?? [])
                            e.target.value = ''
                            void references.addFiles(files)
                          }}
                        />
                        <ComposerAdd nav={navigation} scope={info?.sessionScope} current={id}
                          disabled={addDisabled || references.pending} files={() => fileInput.current?.click()}
                          references={references} showTool={showTool} />
                        <ApprovalSelect
                          fullAccess={fullAccessAvailable}
                          compact
                          value={approvalInForce}
                          restorePending={approvalPolicy === 'full-access' && !fullAccessActive}
                          choose={chooseApproval}
                          manage={() => setPanel('permissions')}
                          disabled={!view || offline || applyingPolicy || sending}
                        />
                      </React.Fragment>
                    }
                    trailingActions={
                      <>
                        <ContextIndicator
                          view={view}
                          current={selectedModel}
                          click={() => showTool('context')}
                        />
                        <button
                          ref={modelTrigger}
                          type="button"
                          className="composer-model neo-model"
                          aria-label={'選擇模型 · ' + modelText(selectedModel)}
                          title={modelText(selectedModel)}
                          aria-haspopup="dialog"
                          aria-expanded={panel === 'models'}
                          aria-controls={panel === 'models' ? 'neo-model-menu' : undefined}
                          disabled={!view || offline || pendingAttempt || sending}
                          onClick={() => {
                            if (panel === 'models') {
                              closeModelPicker()
                              return
                            }
                            setPanel('models')
                            void loadModels(true)
                          }}
                        >
                          <span>
                            {view || withoutWorkspace ? (selectedModel?.model ?? '選擇模型') : '載入中…'}
                          </span>
                          <ChevronDown size={12} aria-hidden="true" />
                        </button>
                        <button
                          ref={effortTrigger}
                          type="button"
                          className="composer-model composer-effort neo-effort"
                          aria-label={'思考強度 · ' + effortText(selectedModel?.reasoningEffort)}
                          title={
                            effortLevels.length
                              ? '思考強度 · ' + effortText(selectedModel?.reasoningEffort)
                              : '所選路由未宣告可用的思考強度'
                          }
                          aria-haspopup="dialog"
                          aria-expanded={panel === 'effort'}
                          aria-controls={panel === 'effort' ? 'neo-effort-menu' : undefined}
                          disabled={!view || offline || pendingAttempt || sending || !effortLevels.length}
                          onClick={() => setPanel(panel === 'effort' ? null : 'effort')}
                        >
                          <Brain size={14} aria-hidden="true" />
                          <span className="neo-effort-label">
                            {effortText(selectedModel?.reasoningEffort)}
                          </span>
                        </button>
                        <button
                          type={primaryStops ? 'button' : 'submit'}
                          className={'neo-round send' + (primaryStops ? ' neo-primary-stop' : '')}
                          data-action="composer-primary"
                          aria-label={primaryStops ? '停止回合' : mainLabel}
                          title={
                            primaryStops
                              ? '停止目前回合'
                              : !goalRequested && routing.needsTurn
                                ? '目前沒有進行中的回合'
                                : alternateReady
                                  ? mainLabel + ' · Ctrl+Enter ' + ui(routing.alternate === 'steer'
                                    ? '引導目前回合' : '加入下一回合佇列')
                                  : mainLabel
                          }
                          disabled={
                            primaryStops
                              ? stopping || offline
                              : goalRequested ? !canOpenGoal : !canSend || !hasReadyDraft || routing.needsTurn
                          }
                          onClick={(e) => {
                            if (primaryStops) {
                              e.preventDefault()
                              if (e.detail <= 1) void stop(active.inputId)
                            }
                          }}
                        >
                          {primaryStops ? <Square size={14} fill="currentColor" /> : <ArrowUp size={17} />}
                        </button>
                      </>
                    }
                  />
                </section>
              </div>
            </main>
            {view && toolLayout.visible && (
              <button
                tabIndex={-1}
                type="button"
                className="neo-tool-backdrop"
                aria-label="收合工具面板"
                onClick={() => {
                  toolTabs.hide()
                  toolsTrigger.current?.focus()
                }}
              />
            )}
            {view && toolLayout.visible && (
              <ToolSidebar
                restoring={toolLayout === initialLayout}
                commands={commands}
                fileActions={documents.fileActions}
                openLink={documents.openLink}
                openExternal={documents.openExternal}
                returnToChat={returnToChat}
                chooseDocument={chooseDocument}
                expanded={expanded}
                toggleExpanded={reader ? () => setFullReader(expanded ? null : tabScope) : undefined}
                chats={chats}
                renderSide={embedded ? undefined : (key) => {
                  const child = sideAnchor(key)
                  if (!child || !sideParent(child.id)) return
                  if (!allowSideSession || child.birth !== view.birth || sideParent(child.id) !== view.birth)
                    return <p role="alert">{ui('請先開啟來源會話。')}</p>
                  const reference = conversationTarget({
                    name: titleFor(names, id) || ui('主對話'),
                    folder: { id: info.sessionScope, path: info.workspace },
                    s: { id, birth: view.birth },
                  })
                  return <Workbench key={key} location={{ visit: location.visit, config: info,
                    history: { sessions: catalog, unavailable: 0 }, sessionId: child.id }}
                    tree={tree} videoFor={videoFor} images={images}
                    side={{ key, parentId: id, parentBirth: view.birth, reference, openPage,
                      opened: (childView) => {
                        const sideState = childView.unconfirmed ? '回合已中斷' :
                          childView.live && childView.retry?.phase === 'waiting' ? '等候重試' :
                          childView.live ? '執行中' : '已儲存'
                        setCatalog(rows => rows.map(row => row.id === childView.sessionId
                          ? { ...row, sideState: sideState === '已儲存' ? row.sideState ?? sideState : sideState }
                          : row))
                      },
                      model: view.live?.selection ?? selectedModel, store: toolTabs,
                      seed: toolTabs.sideDraft(key) }} />
                }}
                teamData={teamData}
                agents={agents}
                choices={models?.choices}
                refreshModels={() => loadModels(true)}
                outputFocus={outputFocus}
                navigateRelated={(dest) => {
                  setPanel(null)
                  setPage(null)
                  setJump({
                    sessionId: dest.sessionId,
                    expectedBirth: dest.birth,
                    anchor: dest.anchor,
                    origin: id,
                  })
                  select(dest.sessionId)
                }}
                workShortcut={workShortcut}
                sandboxFocus={sandboxFocus === diagnosticScope ? () => setSandboxFocus(null) : null}
                manageServices={openPage}
                modelChoice={selectedModel}
                sessionScope={info.sessionScope}
                key={tabScope}
                bridge={bridge}
                view={view}
                layout={toolLayout}
                store={toolTabs}
                launch={launchTool}
                workspace={info.workspace}
                reopen={reopenTool}
                covered={Boolean(panel || page || navDrawer.temporary)}
                returnFocus={() => toolsTrigger.current?.focus()}
                setMode={setMode}
                modeBusy={modeBusy || offline || sending}
                cancelJob={(jobId) => action('cancelJob', { id: jobId })}
                context={
                  <>
                    <ContextOverview view={view} current={selectedModel} />
                    <ActiveTurnEvidence bridge={bridge} view={view} key={view.sessionId + '/' + view.birth} />
                    <details className="neo-context-details">
                      <summary>詳細量測與診斷</summary>
                      <ContextSize window={view.historyWindow} request={view.modelSize} />
                      <InputMeterPanel
                        view={view}
                        draft={{ text: draft.text, images: attachments.map((i) => i.ref), referenceCount: draft.references?.length }}
                      />
                    </details>
                    <AutomaticSummary
                      bridge={bridge}
                      sessionId={view.sessionId}
                      current={selectedModel}
                      showJob={(job) => showTool('job:' + job)}
                    />
                  </>
                }
              />
            )}
          </div>
        </div>
      </ChatProviders>
      {!embedded && quickMode && (
        <QuickOpen
          key={diagnosticScope} mode={quickMode} commands={commandsForWindow}
          navigation={navigation} sessions={sessions} current={id} scope={info?.sessionScope}
          workspace={info?.workspace}
          hasFiles={!!view && !offline} sort={sort} findMessages={findMessages}
          leaveSettings={leaveSettings}
          close={closeModelPicker}
          openFile={(path, location) => { setPage(null); openWorkspaceFile(path, location) }}
        />
      )}
      {panel === 'permissions' && view && (
        <ConversationPermissions
          key={id}
          bridge={bridge}
          info={info}
          view={view}
          setMode={setMode}
          approvalPolicy={approvalInForce}
          restorePending={approvalPolicy === 'full-access' && !fullAccessActive}
          modeBusy={modeBusy || offline || sending}
          close={closeModelPicker}
          openSandbox={() => {
            setSandboxFocus(diagnosticScope)
            showTool('jobs')
          }}
        />
      )}
      {panel === 'tools' && view && menuAnchor.current && (
        <ToolMenu
          hasMcp={
            serviceStatus?.profiles.some((s) => s.kind === 'mcp') ||
            serviceStatus?.instances.some((s) => s.kind === 'mcp' && s.state !== 'closed')
          }
          anchor={menuAnchor.current}
          layout={toolLayout}
          close={closeModelPicker}
          navigate={(key) => (launchers.includes(key) ? launchTool(key) : showTool(key))}
        />
      )}
      {(panel === 'models' || panel === 'effort') && (
        <ModelPicker
          key={panel}
          kind={panel}
          trigger={panel === 'effort' ? effortTrigger : modelTrigger}
          directory={models}
          manage={openPage}
          current={selectedModel}
          loading={modelLoading}
          error={modelError}
          refresh={() => loadModels(true)}
          levels={effortLevels}
          choose={(choice) => chooseModel(sameModel(choice, selectedModel) ? selectedModel : choice)}
          chooseEffort={(value) => chooseModel({ ...selectedModel, reasoningEffort: value })}
          close={closeModelPicker}
        />
      )}
      {panel === 'location' && fileAccess.editDirectory && view && (
        <WorkspaceLocation key={id} bridge={bridge} view={view} workspace={info.workspace}
          selection={available ? choiceOf(selectedModel) : null}
          disabled={offline || navigation.opening} close={() => setPanel(null)} />
      )}
      {(panel === 'branch' || (panel === 'branch-before' && branchPoint?.scope === diagnosticScope)) && view && (
        <BranchDialog
          key={id}
          bridge={bridge}
          sessionId={id}
          prompt={panel === 'branch-before' ? branchPoint : undefined}
          close={() => setPanel(null)}
          create={branchSession}
          sharesDirectory={fileAccess.editDirectory}
          showRelations={() => showTool('relations')}
        />
      )}
      {panel === 'title' && view?.birth && (
        <SessionTitle
          key={diagnosticScope}
          bridge={bridge}
          sessionId={id}
          birth={view.birth}
          selection={available ? choiceOf(selectedModel) : undefined}
          onSaved={(next) => rememberTitle(id, next, true)}
          close={() => setPanel(null)}
        />
      )}
      {diagnosticFor === diagnosticScope && (
        <SessionDiagnostics
          key={diagnosticScope}
          bridge={bridge}
          close={() => setDiagnosticFor(null)}
          capture={() => ({
            sessionId: info && id ? id : undefined,
            birth: view?.birth,
            ...rendererDiagnosticInput({
              text: draftRef.current.text,
              attachmentCount: attachments.length,
              attempt: attemptRef.current,
              birth: view?.birth,
            }),
          })}
        />
      )}
      {!embedded && !withoutWorkspace && <ComputerUseConsent bridge={bridge} />}
    </div>
  )
  return (
    <ComposerDrag.Provider value={references.drag}>
      <SelectionDraft.Provider value={references.selectionDraft}>{workbench}</SelectionDraft.Provider>
    </ComposerDrag.Provider>
  )
}

initializeAppearance()
initializeLanguage()
function Desktop() {
  const [images] = useState(createImageActivity)
  const videoFor = useVideoLibrary(window.neo.media)
  const [location, setLocation] = useState(null)
  const [failure, report] = useState('')
  const tree = useMemo(
    () => ({
      expanded: new Set(),
      initialSessions: new Map(),
      collapsed: new Set(),
      activity: new Map(),
      returned: returnedMessages(),
      visits: createVisitHistory(),
      searchMemory: { current: null },
      readingPositions: new Map(),
      dates: new Map(),
      questions: createQuestionDrafts(),
      drafts: conversationDrafts(),
    }),
    [],
  )
  useEffect(() => {
    const off = window.neo.onWorkspace(setLocation)
    window.neo.request('window/location').then(
      (value) => setLocation((previous) => previous ?? value),
      (e) => report(e.message),
    )
    return off
  }, [])
  return location ? (
    <Workbench
      key={location.visit}
      location={location}
      tree={tree}
      videoFor={videoFor}
      images={images}
    />
  ) : failure ? (
    <p role="alert">{failure}</p>
  ) : null
}
createRoot(document.getElementById('root')).render(<Desktop />)
