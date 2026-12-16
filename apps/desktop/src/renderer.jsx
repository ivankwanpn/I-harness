import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createRoot } from 'react-dom/client'
import {
  ArrowLeft,
  ArrowUp,
  Brain,
  ChevronDown,
  Gauge,
  GitBranch,
  ListChecks,
  Paperclip,
  PanelLeft,
  PanelsTopLeft,
  PanelRightOpen,
  RefreshCw,
  Users,
  Square,
  X,
} from 'lucide-react'
import { ComposerSurface, TitleBar } from '../build/retained.mjs'
import { WorkbenchNavigation } from './WorkbenchNavigation.jsx'
import { applyNotice, composerModel, earlierPage, initialView, phaseText, timelineRows } from './view.mjs'
import { ModelPicker } from './ModelPicker.jsx'
import { AutomaticSummary } from './AutomaticSummary.jsx'
import { InputMeterPanel } from './InputMeter.jsx'
import { ContextIndicator } from './ContextIndicator.jsx'
import { LanguageStatus, useServiceStatus } from './LanguageStatus.jsx'
import { useFollowUp } from './FollowUpSetting.jsx'
import { editDraft, pendingSubmission, resolveDelivery, slashDelivery } from './composer-delivery.mjs'
import { composerDrafts, sameAttempt, hasAttempt } from './composer-drafts.mjs'
import { returnedDraft, restoreForEditing, admissionMatches, recoveryMessage } from './composer-receipt.mjs'
import { FileComposer } from './FileComposer.jsx'
import { AttachmentTimeline } from './AttachmentTimeline.jsx'
import { CompactionNotice } from './CompactionNotice.jsx'
import { compactionStatus } from './compaction-status.mjs'
import { DraftImages, useImageActivity, useImageDraft, createImageActivity } from './ImageAttachments.jsx'
import { ConversationPermissions } from './ConversationPermissions.jsx'
import { useVideoLibrary, VideoAttachment } from './RecordingFrames.jsx'
import { SessionTitle } from './SessionTitle.jsx'
import {
  imagePayload,
  addToImageDraft,
  restoreForkImages,
  removeFromImageDraft,
  readImageDraft,
} from './image-drafts.mjs'
import { sameImages, imageLimits } from '@ih-neo/core'
import { choiceOf, effortText, sameModel, sameSelection } from './model-choice.mjs'
import { SideQuestions } from './SideQuestions.jsx'
import { SessionProgress } from './SessionProgress.jsx'
import { TurnReviews, LiveChanges } from './TurnChanges.jsx'
import { QuestionCard } from './QuestionCard.jsx'
import { createQuestionDrafts } from './question-drafts.mjs'
import { ToolMenu, ToolSidebar } from './ToolSidebar.jsx'
import { sidebarKey, sidebarTabs } from './sidebar-tabs.mjs'
import { sourceTab } from './source-tab.mjs'
import { launchers, panelTools } from './PanelLaunchers.jsx'
import { useProjectDrawer } from './use-project-drawer.mjs'
import { ProjectSidebar, useProjects } from './ProjectSidebar.jsx'
import { ConversationSearch } from './ConversationSearch.jsx'
import { HistoricalConversation } from './HistoricalConversation.jsx'
import { WorkbenchSettings } from './WorkbenchSettings.jsx'
import { ProjectLibrary } from './ProjectLibrary.jsx'
import { titleFor } from './ProjectSessions.jsx'
import { projectRows } from './project-rows.mjs'
import { SessionDiagnostics, rendererDiagnosticInput } from './SessionDiagnostics.jsx'
import { initializeAppearance } from './Appearance.jsx'
import { initializeLanguage, useLanguage } from './ui-language.mjs'
import { GoalBar, GoalProvider } from './GoalDock.jsx'
import { displayBridge } from './display-bridge.mjs'
import { BranchDialog, InheritedConversation } from './SessionBranch.jsx'
import { ApprovalRequest, ApprovalSelect, useApprovalPolicy } from './ToolApproval.jsx'
import { preferenceKey, bindPreferences } from './workspace-preferences.mjs'
import './workbench.css'
import './usage.css'
import './settings.css'
import './desktop-appearance.css'
import './interaction-surfaces.css'
import './turn-changes.css'

const productName = 'I-Harness'
const key = (scope, id) => preferenceKey(scope, 'draft', id)
const mediaKey = (info, id) => JSON.stringify(['neo-images', info.workspace, info.directoryId, id])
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
    /* The current draft remains in memory. */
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

function ChatProviders({ bridge, view, tabs, children, ...goalControls }) {
  return (
    <GoalProvider bridge={bridge} sessionId={view?.sessionId} sourceRun={view?.goalRun} {...goalControls}>
      <TurnReviews bridge={bridge} view={view} tabs={tabs}>
        {children}
      </TurnReviews>
    </GoalProvider>
  )
}

function Workbench({ location, drafts, tree, videoFor, images }) {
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
  const [unsaved, markUnsaved] = useState(false)
  const [checkingReceipt, checkReceipt] = useState(false)
  const [draftObservation, showObservation] = useState(null)
  const verifying = useRef()
  const [desktop, setInfo] = useState(),
    [catalog, setCatalog] = useState([]),
    [id, select] = useState(),
    [openedView, setView] = useState(),
    [names, setNames] = useState({})
  const info = withoutWorkspace ? null : desktop
  const [nonce, reload] = useState(0),
    [issue, setIssue] = useState(''),
    [offline, setOffline] = useState(false),
    [draft, setDraft] = useState({ text: '' })
  const [progressOpen, setProgressOpen] = useState(true)
  const [sending, setSending] = useState(false),
    [creating, setCreating] = useState(false),
    [stopping, setStopping] = useState(false),
    [compacting, setCompacting] = useState(false),
    [compactionDone, setCompactionDone] = useState(''),
    [paging, setPaging] = useState(false)
  const view = openedView?.sessionId === id ? openedView : null
  const diagnosticScope = JSON.stringify([info?.sessionScope ?? null, id ?? null, view?.birth ?? null])
  const [diagnosticFor, setDiagnosticFor] = useState(null)
  const showDiagnostics = () => setDiagnosticFor(diagnosticScope)
  const tabScope = sidebarKey(info, id)
  const toolTabs = useMemo(() => sidebarTabs(localStorage, tabScope), [tabScope])
  const openSource = useCallback((ref) => toolTabs.show(sourceTab(ref)), [toolTabs])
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
  const toolLayout = useSyncExternalStore(toolTabs.subscribe, toolTabs.snapshot)
  const toolsTrigger = useRef(null),
    menuAnchor = useRef(null)
  const [page, setPage] = useState(null)
  const [jump, setJump] = useState(null),
    lastReveal = useRef(0)
  const [unavailableSessions, setUnavailableSessions] = useState(0)
  const navigation = useProjects(bridge, info?.sessionScope ?? desktop?.windowId, tree, catalog)
  const [approvalPreference, saveApprovalPolicy] = useApprovalPolicy(info, id, view?.workspaceEdits, view?.lastApproval)
  const fullAccessAvailable = info?.fullAccessAvailable === true && view?.fullAccessEligible !== false
  // A conversation remembers its approval mode across restarts. Full access
  // is still confirmed again for this window before the first message uses it.
  const rememberedApproval =
    approvalPreference === 'full-access' && !fullAccessAvailable
      ? view?.workspaceEdits
        ? 'ask-changes'
        : 'scoped'
      : approvalPreference
  const approvalPolicy = view?.live?.approval ?? (view?.fullAccessActive ? 'full-access' : rememberedApproval)
  const [applyingPolicy, applyPolicy] = useState(false)
  const changingPolicy = useRef(null)
  const [needsApproval, setNeedsApproval] = useState([])
  const [attention, setAttention] = useState(() => new Map())
  useEffect(() => {
    const scopeId = info?.sessionScope
    const clear = (session) => {
      tree.activity.get(scopeId)?.delete(session)
      setAttention((previous) => {
        if (!previous.has(session)) return previous
        const next = new Map(previous)
        next.delete(session)
        return next
      })
    }
    clear(id)
    return bridge.onEvent((notice) => {
      if (notice.type === 'session/attention' && notice.sessionId !== id) {
        if (scopeId && notice.event?.startsWith('turn/')) {
          if (!tree.activity.has(scopeId)) tree.activity.set(scopeId, new Map())
          tree.activity.get(scopeId).set(notice.sessionId, notice.event)
        }
        setAttention((previous) => new Map(previous).set(notice.sessionId, notice.event))
      }
      if ((notice.type === 'question/pending' && !notice.item) || notice.record?.fact?.type === 'turn/start')
        clear(notice.sessionId)
      if (notice.type === 'disconnected') setAttention(new Map())
    })
  }, [id, info?.sessionScope, bridge, tree])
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
  const enableFullAccess = async () => {
    const owner = scope.current
    const result = await bridge.request('approval/enable-full', {
      sessionId: id,
      theme: document.documentElement.dataset.theme,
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
    if (!view.birth)
      setCatalog((items) => [
        { id, birth: result.birth, updatedAt: Date.now() },
        ...items.filter((item) => item.id !== id),
      ])
    return true
  }
  const chooseApproval = async (value) => {
    if (!view || !info || offline || changingPolicy.current) return
    if (value === approvalPolicy && (value !== 'full-access' || view.fullAccessActive)) return
    const owner = scope.current
    const live = view.live
    changingPolicy.current = owner
    applyPolicy(true)
    setIssue('')
    try {
      const full = value === 'full-access'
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
        if (!(await enableFullAccess())) return
      } else if (view.birth) {
        await bridge.request('approval/reset', { sessionId: id, birth: view.birth, policy: value })
        if (scope.current !== owner) return
      }
      setView((prior) => (prior?.sessionId === id ? { ...prior, fullAccessActive: full } : prior))
      saveApprovalPolicy(value)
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
  const imageKey = info && id ? mediaKey(info, id) : null
  const imageActivity = useImageActivity(imageKey, images, view && bridge)
  const imageBusy = imageActivity.pending
  const imageDraft = useImageDraft(imageKey),
    attachments = imageDraft?.items ?? []
  const modelTrigger = useRef(null)
  const effortTrigger = useRef(null)
  const [panel, setPanel] = useState(null),
    [models, setModels] = useState(null),
    [modelError, setModelError] = useState(''),
    [modelLoading, setModelLoading] = useState(false),
    [preference, setPreference] = useState(null),
    [modeBusy, setModeBusy] = useState(false)
  const navDrawer = useProjectDrawer(Boolean(page || panel))
  const openPage = (next) => {
    navDrawer.close()
    setPanel(null)
    setPage(next)
  }
  const closePage = () => {
    if (document.hasFocus()) document.querySelector('.navigation-rail [aria-current=page]')?.focus()
    setPage(null)
  }
  const pageTitle = page === 'search' ? '搜尋會話' : page === 'library' ? '專案' : '設定'
  const [editProject, setProjectEditor] = useState(null)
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
  navigation.pickConversation = (folder, sessionId, options) => {
    if (folder.id === info?.sessionScope) chooseSession(sessionId)
    else void navigation.open(folder, { sessionId, ...(options?.draft && { draft: true }) })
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
    draftRef = useRef({ text: '' }),
    draftOwnerKey = useRef(null),
    editor = useRef()
  const selectKey = info && preferenceKey(info.sessionScope, 'selected'),
    titleKey = info && preferenceKey(info.sessionScope, 'titles')
  const titles = useRef({})
  const settleDraft = useCallback(
    async (k, submission, here, imagesKey, replacement) => {
      const cleanup =
        imagesKey && submission.imageIds?.length
          ? () => removeFromImageDraft(imagesKey, submission.imageIds)
          : undefined
      const stillHere = () =>
        scope.current?.id === here.id &&
        draftOwnerKey.current === k &&
        sameAttempt(draftRef.current, submission)
      try {
        const next = replacement ?? { text: '' }
        const done = await drafts.settle(k, submission, next, cleanup)
        if (!stillHere()) return done
        const local = done ? next : drafts.read(k)
        if (!done && sameAttempt(local, submission)) {
          setIssue(
            replacement
              ? '暫時無法更新草稿，請核對後再繼續。'
              : '已受理，暫時無法清理本機草稿。請勿重複送出。',
          )
          return false
        }
        draftRef.current = local
        setDraft(local)
        markUnsaved(drafts.isUnsaved(k))
        showObservation(null)
        if (sendingLock.current?.attempt === submission) {
          sendingLock.current = null
          setSending(false)
        }
        if (!replacement) setIssue('')
        return done
      } catch {
        if (stillHere())
          setIssue(
            replacement ? '無法寫回草稿，原文仍在。' : '已受理，附件或文字草稿尚待清理。請勿重複送出。',
          )
        return false
      }
    },
    [drafts],
  )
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
      if (event.type === 'navigation/reveal') showReveal(event.target)
      if (
        event.type === 'committed' &&
        ['input/admitted', 'turn/end', 'turn/stopped', 'turn/failed'].includes(event.record.fact.type)
      ) {
        const updatedAt = Date.now()
        setCatalog((previous) => [
          {
            ...previous.find((s) => s.id === event.sessionId),
            id: event.sessionId,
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
    verifying.current = null
    checkReceipt(false)
    showObservation(null)
    save(selectKey, id)
    setIssue('')
    setView(null)
    setPanel(null)
    setModeBusy(false)
    const remembered = saved(modelKey(info.sessionScope, id), null)
    setPreference({
      sessionId: id,
      choice:
        remembered &&
        ((!info.modelConfigured && !info.incompleteLaunch) || remembered.windowId === info.windowId)
          ? remembered.choice
          : null,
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
    const k = key(info.sessionScope, id),
      local = drafts.read(k)
    markUnsaved(drafts.isUnsaved(k))
    draftOwnerKey.current = k
    draftRef.current = local
    setDraft(local)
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
      if (
        notice.type === 'committed' &&
        (notice.record.fact.type === 'steer/admitted' || notice.record.fact.type === 'aside/admitted')
      ) {
        const fact = notice.record.fact,
          d = draftRef.current
        const field = fact.type === 'steer/admitted' ? 'steerId' : 'asideId'
        if (
          (!d.attemptBirth || d.attemptBirth === notice.birth) &&
          d[field] === fact[field] &&
          admissionMatches(d, fact)
        ) {
          void settleDraft(k, d, current)
        }
      }
      if (notice.type === 'committed' && notice.record.fact.type === 'input/admitted') {
        rememberTitle(
          id,
          notice.record.origin?.objective ||
            notice.record.title ||
            (notice.record.fact.text ? '新對話' : null) ||
            notice.record.fact.images?.[0]?.name ||
            '圖片',
        )
        setCatalog((rows) => (rows.some((r) => r.id === id) ? rows : [{ id }, ...rows]))
        const fact = notice.record.fact
        if (
          (!draftRef.current.attemptBirth || draftRef.current.attemptBirth === notice.birth) &&
          draftRef.current.inputId &&
          admissionMatches(draftRef.current, fact)
        ) {
          void settleDraft(k, draftRef.current, current, mediaKey(info, id))
        }
      }
      if (!ready) buffer.push(notice)
      else setView((previous) => previous && applyNotice(previous, notice))
    })
    void bridge
      .request('open', {
        sessionId: id,
        ...(jump?.sessionId === id && {
          anchor: jump.anchor,
          revealSequence: jump.sequence,
          expectedBirth: jump.expectedBirth,
        }),
        ...((local.inputId || local.steerId || local.asideId) && { draft: local }),
      })
      .then((data) => {
        if (scope.current !== current) return
        const first = buffer.reduce(applyNotice, initialView(data))
        tree.questions.sync(info.sessionScope, id, first.question ?? null)
        if (
          ((data.draftReceipt?.inputId && data.draftReceipt.inputId === draftRef.current.inputId) ||
            (data.draftReceipt?.steerId && data.draftReceipt.steerId === draftRef.current.steerId) ||
            (data.draftReceipt?.asideId && data.draftReceipt.asideId === draftRef.current.asideId)) &&
          sameAttempt(draftRef.current, local)
        ) {
          if (data.draftReceipt.matched) {
            void settleDraft(k, local, current, local.inputId ? mediaKey(info, id) : undefined)
          } else
            setIssue(
              data.draftReceipt.reason === 'different-generation'
                ? '這份送出嘗試屬於另一份會話紀錄。草稿已保留，可另存為本會話草稿。'
                : '原收據的內容或模型選擇不同，已保留這筆嘗試。',
            )
        }
        ready = true
        buffer = []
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
        if (scope.current !== current) return
        if (jump?.expectedBirth && jump.origin && jump.origin !== id && e.code === 'RELATION_UNAVAILABLE') {
          relationReturn.current = {
            id: jump.origin,
            message: '目標會話已變更，已返回來源。請重新整理關係清單。',
          }
          setJump(null)
          select(jump.origin)
          return
        }
        setIssue(e.message)
      })
    return () => {
      if (scope.current === current) scope.current = null
      off()
    }
  }, [info, id, nonce, jump, selectKey, rememberTitle, settleDraft, drafts])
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
      ),
    [view?.records, view?.steering, view?.question?.scope, id, language],
  )
  const launchSelection = info?.modelConfigured ? { profile: info.profile, model: info.model } : null
  const selectedModel =
    view &&
    composerModel({
      draftChoice: draft.selection,
      sessionId: id,
      preference,
      launchChoice: launchSelection,
      incompleteLaunch: info?.incompleteLaunch,
      lastChoice: view?.lastSelection,
      preferred: models?.preferred,
    })
  const available = Boolean(
    selectedModel &&
      ((launchSelection?.profile === null && sameModel(launchSelection, selectedModel)) ||
        models?.choices.some((c) => sameModel(c, selectedModel))),
  )
  const compaction = compactionStatus(view?.jobs, compacting, selectedModel?.model)
  const effortLevels =
    models?.choices.find((choice) => sameModel(choice, selectedModel))?.reasoningEfforts ?? []
  const imageCapable = models?.choices.find((choice) => sameModel(choice, selectedModel))?.imageInput === true
  const videoRoute = models?.choices.find((c) => sameModel(c, selectedModel) && c.videoInput)
  const imageProblem =
    (recording && !models && modelLoading && '正在讀取模型設定…') ||
    (recording && !models && modelError) ||
    (recording &&
      (!videoRoute
        ? '這個模型無法原生讀取影片。請改選支援的 Responses 模型或移除影片。'
        : attachments.length
          ? '這次請單獨傳送影片。'
          : recording.error || (!recording.media ? '正在本機讀取影片資料…' : null))) ||
    (draft.images?.length && imageDraft?.error) ||
    (attachments.length && !imageCapable ? '此模型未宣告圖片輸入。請選擇支援圖片的模型，或移除附件。' : '')
  const changeDraft = (value) => {
    if (hasAttempt(draftRef.current) || sendingLock.current) return false
    draftRef.current = value
    setDraft(value)
    markUnsaved(!drafts.write(key(info.sessionScope, id), value))
  }
  const updateImages = (operation) => {
    if (!view || !imageKey || imageActivity.busy() || sendingLock.current || hasAttempt(draftRef.current))
      return
    setIssue('')
    return imageActivity.run(operation)
  }
  const addImages = (files) => {
    if (!files.length) return
    if (recording) {
      setIssue('這次請單獨傳送影片。')
      return
    }
    return updateImages(async () => {
      if (
        attachments.length + files.length > imageLimits.count ||
        attachments.reduce((s, i) => s + i.ref.bytes, 0) + files.reduce((s, f) => s + f.size, 0) >
          imageLimits.total
      )
        throw Error('每筆最多 10 張圖片，合計 20 MiB。')
      const items = await imageActivity.inspect(id, files)
      await addToImageDraft(imageKey, items)
    })
  }
  const removeImage = (uid) => updateImages(() => removeFromImageDraft(imageKey, [uid]))
  const pasteImages = (e) => {
    const files = Array.from(e.clipboardData?.files ?? []).filter((file) => file.type.startsWith('image/'))
    if (!files.length) return
    e.preventDefault()
    if (!view || !imageKey || imageActivity.busy() || sendingLock.current || hasAttempt(draftRef.current)) {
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
  async function submitDraft(kind, original, bound, prepare) {
    if (
      !view ||
      !scope.current ||
      hasAttempt(original) ||
      sendingLock.current ||
      draftRef.current !== original
    )
      return
    if (original.attemptBirth && original.attemptBirth !== view.birth) {
      setIssue('原會話已變更。請先核對原文並編輯草稿。')
      return
    }
    const here = scope.current,
      k = key(info.sessionScope, id)
    const pending = kind === 'submit' ? pendingSubmission(original, bound) : bound
    const lock = { here, attempt: pending }
    const active = () => scope.current === here && draftOwnerKey.current === k && sendingLock.current === lock
    sendingLock.current = lock
    setSending(true)
    setIssue('')
    setCompactionDone('')
    showObservation(null)
    try {
      const imageData = await prepare?.()
      if (!active() || draftRef.current !== original) return
      const saved = await drafts.begin(k, original, pending, () => active() && draftRef.current === original)
      if (!saved) {
        if (active()) {
          markUnsaved(drafts.isUnsaved(k))
          setIssue('未送出。無法保存這筆嘗試，請確認儲存空間或其他視窗的草稿。')
        }
        return
      }
      if (!active() || draftRef.current !== original) {
        await drafts.settle(k, pending, original)
        return
      }
      draftRef.current = pending
      setDraft(pending)
      markUnsaved(false)
      if (bound.videoId) videos.bind(bound.videoId)
      const result = await bridge.deliver(kind, { sessionId: id, ...bound, ...(imageData && { imageData }) })
      if (!result?.ok) {
        if (bound.videoId && returnedDraft(kind, pending, result)) videos.release(bound.videoId)
        const ready = returnedDraft(kind, pending, result)
        const hint = result?.error?.message || result?.error?.code || '主機沒有傳回收據。'
        if (ready) {
          const restored = await settleDraft(k, pending, here, undefined, ready)
          if (restored && scope.current === here && draftRef.current === ready) setIssue('未送出。' + hint)
        } else if (active() && draftRef.current === pending) setIssue(hint)
        return
      }
      if (!admissionMatches(pending, result.value)) throw Error('無法核對這筆訊息的收據。')
      await settleDraft(k, pending, here, kind === 'submit' ? imageKey : undefined)
      if (scope.current === here && kind === 'submit') {
        rememberTitle(id, bound.text || bound.images?.[0]?.name || '圖片')
        if (!draftRef.current.text) editor.current?.focus()
      }
    } catch (e) {
      if (active()) setIssue(e.message)
    } finally {
      if (sendingLock.current === lock) {
        sendingLock.current = null
        setSending(false)
      }
    }
  }
  const send = async () => {
    const original = draftRef.current
    if (
      !view ||
      !available ||
      offline ||
      modeBusy ||
      sendingLock.current ||
      !imageDraft ||
      imageBusy ||
      imageProblem ||
      hasAttempt(original) ||
      (!original.text.trim() && !attachments.length)
    )
      return
    const refs = attachments.map((i) => i.ref)
    const approval = approvalPolicy
    if (approval === 'full-access' && !view.fullAccessActive) {
      // The mode was remembered from an earlier window. Native consent for
      // full access is confirmed again before this message may use it.
      if (changingPolicy.current) return
      const owner = scope.current
      changingPolicy.current = owner
      applyPolicy(true)
      setIssue('')
      try {
        if (!(await enableFullAccess())) return
      } catch (e) {
        if (scope.current === owner) setIssue(e.message)
        return
      } finally {
        if (changingPolicy.current === owner) {
          changingPolicy.current = null
          applyPolicy(false)
        }
      }
    }
    return submitDraft(
      'submit',
      original,
      {
        text: original.text,
        inputId: recording ? 'video:' + recording.id : (original.retryInputId ?? crypto.randomUUID()),
        ...(recording && { videoId: recording.id }),
        selection: choiceOf(selectedModel),
        ...(refs.length && { images: refs, imageIds: attachments.map((i) => i.id) }),
        mode: view.workspaceEdits ? 'workspace' : view.writable ? 'proposal' : 'read',
        approval,
        ...(view.birth && { attemptBirth: view.birth }),
      },
      async () => {
        if (!imageDraft.error) {
          const savedImages = await readImageDraft(imageKey)
          if (
            !sameImages(
              savedImages.map((i) => i.ref),
              refs,
            ) ||
            savedImages.some((i, index) => i.id !== attachments[index]?.id)
          )
            throw Error('圖片草稿已更新，請核對目前的附件再送出。')
        }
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
    if (
      !view?.live ||
      attachments.length ||
      imageBusy ||
      view.unconfirmed ||
      offline ||
      !original.text.trim()
    )
      return
    return submitDraft(kind, original, {
      text: original.text,
      ifStartedAt: original.ifStartedAt ?? view.live.start,
      [kind === 'steer' ? 'steerId' : 'asideId']:
        (kind === 'steer' ? original.retrySteerId : original.retryAsideId) ?? crypto.randomUUID(),
      ...(view.birth && { attemptBirth: view.birth }),
    })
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
    if (!view || offline || sendingLock.current || compacting || hasAttempt(draftRef.current)) return
    if (!selectedModel || !available) {
      setIssue('請先選擇模型。')
      return
    }
    const focus = instructions.trim()
    if (focus.length > 2000) {
      setIssue('摘要指示最多 2000 個字元。')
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
      if (result?.status === 'completed') {
        if (result.applied) setCompactionDone('已壓縮較舊的上下文。')
        else setIssue('摘要已完成，但歷史已變更，未自動套用。')
      } else if (result?.status === 'nothing') setCompactionDone('沒有可壓縮的較舊內容。')
      else if (result?.status === 'busy') setIssue('已有摘要工作正在進行。')
      else if (result?.status === 'stopped') setIssue('壓縮已停止。')
      else setIssue('壓縮未完成。')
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
    setPreference({ sessionId: id, choice: selection })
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
  const create = async () => {
    if (!info || creationLock.current || navigation.opening || offline || modeBusy) return
    const origin = scope.current
    creationLock.current = true
    setCreating(true)
    setPanel(null)
    setPage(null)
    navDrawer.close()
    setIssue('')
    try {
      const { sessionId } = await bridge.request('create', { mode: 'workspace' })
      if (selectedModel)
        save(modelKey(info.sessionScope, sessionId), {
          choice: choiceOf(selectedModel),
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
    const draftKey = key(info.sessionScope, result.sessionId)
    if (result.draft && !drafts.isUnsaved(draftKey) && localStorage.getItem(draftKey) === null) {
      if (result.draft.images?.length)
        await restoreForkImages(
          mediaKey(info, result.sessionId),
          intentId,
          result.draft.images,
          result.draftImages,
        )
      localStorage.setItem(draftKey, JSON.stringify({ text: result.draft.content }))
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
    if (key === 'outputs') setOutputFocus(null)
    setPanel(null)
    navDrawer.close()
    toolTabs.show(key)
  }
  const [workShortcut, setWorkShortcut] = useState(null)
  const [sandboxFocus, setSandboxFocus] = useState(null)
  function runSlash(key) {
    if (sendingLock.current || hasAttempt(draftRef.current)) return
    if (['btw', 'steer', 'queue'].includes(key)) {
      if (!view?.live) {
        setIssue('這個指令需要進行中的回合。')
        return
      }
      changeDraft({ text: '', delivery: slashDelivery(key) })
      setIssue('')
      editor.current?.focus()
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
    if (key === 'compact') {
      void runCompact()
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
  async function launchTool(kind, from, closedKey) {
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
    const lock = JSON.stringify([tabScope, source, kind])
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
      } else toolTabs.launch(key, source)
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
  const shortcutTarget = useRef(null)
  shortcutTarget.current = !panel && !page && view ? launchTool : null
  useEffect(() => {
    const keydown = (e) => {
      if (
        !shortcutTarget.current ||
        e.repeat ||
        e.isComposing ||
        !e.ctrlKey ||
        !e.altKey ||
        e.shiftKey ||
        e.metaKey ||
        e.getModifierState('AltGraph')
      )
        return
      const kind = launchers.find((k) => 'Key' + panelTools[k].shortcut === e.code)
      if (kind) {
        e.preventDefault()
        void shortcutTarget.current(kind)
      }
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [])
  const active = view?.live,
    queued = view?.pending?.filter((i) => i.status === 'queued') ?? []
  const requestedNew = useRef(location.create)
  useEffect(() => {
    if (requestedNew.current && info) {
      requestedNew.current = false
      void create()
    }
  }, [info])
  useEffect(() => {
    if (!view || focusCreated.current !== view.sessionId) return
    focusCreated.current = null
    if (!page && !panel) editor.current?.focus({ preventScroll: true })
  }, [view?.sessionId, page, panel])
  const sessions = catalog.some((item) => item.id === id) || !id ? catalog : [{ id }, ...catalog]
  const routing = resolveDelivery(draft, Boolean(active), followUp)
  const delivery = routing.hint
  const pendingAttempt = hasAttempt(draft)
  const waitingForReceipt = draftObservation?.attempt === draft ? draftObservation.result : null
  const verifyAttempt = async () => {
    const here = scope.current,
      attempt = draftRef.current,
      k = draftOwnerKey.current
    if (!view || offline || verifying.current || !hasAttempt(attempt) || !here || !k) return
    if (!attempt.attemptBirth) {
      showObservation({ attempt, result: 'unbound' })
      return
    }
    const token = {}
    verifying.current = token
    const same = () =>
      scope.current === here &&
      draftOwnerKey.current === k &&
      verifying.current === token &&
      draftRef.current === attempt
    checkReceipt(true)
    showObservation(null)
    try {
      const request = rendererDiagnosticInput(attempt, view.birth)
      const report = await bridge.request('diagnostics/read', {
        sessionId: id,
        birth: view.birth,
        ...request,
      })
      if (!same()) return
      if (report?.draftReceipt === 'matched') {
        const done = await settleDraft(k, attempt, here, attempt.inputId ? imageKey : undefined)
        if (done && scope.current === here) reload((n) => n + 1)
      } else showObservation({ attempt, result: report?.draftReceipt ?? 'unknown' })
    } catch {
      if (same()) showObservation({ attempt, result: 'unknown' })
    } finally {
      if (verifying.current === token) {
        verifying.current = null
        checkReceipt(false)
      }
    }
  }
  const restoreAttempt = async () => {
    const here = scope.current,
      attempt = draftRef.current
    if (!view || checkingReceipt || sendingLock.current || !here || attempt !== draft || !hasAttempt(attempt))
      return
    const next = restoreForEditing(attempt, view.birth, waitingForReceipt)
    if (
      (await settleDraft(draftOwnerKey.current, attempt, here, undefined, next)) &&
      scope.current === here
    ) {
      setIssue('已保留為草稿。原操作仍可能已受理，請先核對原紀錄。')
      requestAnimationFrame(() => editor.current?.focus())
    }
  }
  const clearDelivery = () => {
    if (!view || offline || sendingLock.current || hasAttempt(draftRef.current) || draftRef.current !== draft)
      return
    if (draft.retrySteerId || draft.retryAsideId) {
      setIssue('先前的投遞結果待核對，請先編輯原文再切換投遞方式。')
      return
    }
    const { delivery: _, ...rest } = draft
    changeDraft({ ...rest, text: routing.typed ? routing.text : draft.text })
    setIssue('')
    editor.current?.focus()
  }
  const canSend = Boolean(
    view &&
      !pendingAttempt &&
      !offline &&
      !sending &&
      !modeBusy &&
      !applyingPolicy &&
      !view.unconfirmed &&
      imageDraft &&
      !imageProblem &&
      !imageBusy &&
      available,
  )
  const routeDraft = async () => {
    if (sendingLock.current || hasAttempt(draftRef.current)) return
    const compactCommand = /^\/compact(?:\s+([\s\S]*))?$/u.exec(draftRef.current.text.trim())
    if (compactCommand) {
      changeDraft({ ...draftRef.current, text: '' })
      void runCompact(compactCommand[1]?.trim() ?? '')
      return
    }
    if (!canSend) return
    const route = resolveDelivery(draftRef.current, Boolean(active), followUp)
    if (route.needsTurn) {
      setIssue('目前沒有進行中的回合。請先移除指令或取消這次投遞方式。')
      return
    }
    if (recording && active) {
      setIssue('請等目前回合結束再送出影片。影片仍在草稿中。')
      return
    }
    if (route.typed) {
      changeDraft({ text: route.text, delivery: route.kind })
      if (!route.text.trim() && !attachments.length) return
    }
    if (route.control) {
      if (attachments.length || recording || imageBusy || stopping) {
        setIssue('這次無法引導或旁問。含附件的訊息可先排入下一回合。')
        return
      }
      await sendControl(route.kind)
    } else await send()
  }
  const mainLabel = routing.label
  const serviceStatus = useServiceStatus(bridge, view?.sessionId)
  const hasReadyDraft = Boolean(draft.text.trim() || attachments.length)
  const primaryStops = Boolean(active && !hasReadyDraft)
  const emptyChat = withoutWorkspace || (view && !view.headRevision && !view.live && !view.branch)
  const preview = active?.text ? { stepStartSeq: active.step, text: active.text, offset: 0 } : undefined
  const status = view?.unconfirmed
    ? '回合結果待確認'
    : view?.question || view?.approval
      ? null
      : active
        ? phaseText[active.phase] +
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
  const folderName =
    navigation.state?.folders.find((f) => f.id === info?.sessionScope)?.name ??
    (info?.workspace?.split(/[\\/]/).filter(Boolean).at(-1) || info?.workspace)
  const header = page ? (
    <TitleBar
      bridge={chromeBridge}
      title={pageTitle}
      leading={
        <button type="button" className="neo-icon" aria-label="返回會話" title="返回會話" onClick={closePage}>
          <ArrowLeft size={17} aria-hidden="true" />
        </button>
      }
    />
  ) : (
    <TitleBar
      bridge={chromeBridge}
      title={productName}
      leading={
        <button
          className="neo-icon"
          title="切換側欄"
          aria-label="切換側欄"
          aria-expanded={navDrawer.visible}
          onClick={navDrawer.toggle}
        >
          <PanelLeft size={17} />
        </button>
      }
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
      <button
        className="neo-icon"
        type="button"
        aria-label="建立會話分支"
        title="建立會話分支"
        disabled={!view || offline || Boolean(page)}
        onClick={() => setPanel('branch')}
      >
        <GitBranch size={16} />
      </button>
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
  return (
    <div
      className={'neo-workbench' + (navDrawer.docked && !page ? '' : ' sidebar-hidden')}
      onKeyDown={(event) => {
        if (
          page &&
          !panel &&
          event.key === 'Escape' &&
          !event.defaultPrevented &&
          !event.nativeEvent.isComposing
        ) {
          event.preventDefault()
          closePage()
        }
      }}
    >
      <WorkbenchNavigation
        page={page}
        ready={Boolean(info)}
        report={setIssue}
        openPage={openPage}
        homeOpen={!page && navDrawer.visible}
        homeButtonRef={navDrawer.home}
        onOpenWorkspace={withoutWorkspace ? () => void navigation.open() : undefined}
        onHome={page ? () => setPage(null) : navDrawer.toggle}
        onHomePointerEnter={navDrawer.enterHome}
        onHomePointerLeave={navDrawer.leave}
        canCreate={Boolean(info) && !creating && !navigation.opening && !modeBusy && !offline}
        onCreate={newConversation}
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
          label={(value) => titleFor(names, value)}
          choose={chooseSession}
          close={navDrawer.close}
          create={newConversation}
          manage={manageProjects}
          disabled={creating || navigation.opening || modeBusy || !info || offline}
          sort={sort}
          needsApproval={needsApproval}
          attention={new Map([...(tree.activity.get(info?.sessionScope) ?? []), ...attention])}
          unavailableSessions={unavailableSessions}
        />
      </div>
      <ChatProviders
        bridge={bridge}
        view={view}
        tabs={toolTabs}
        sessionScope={info?.sessionScope}
        choice={available ? selectedModel : null}
        writable={view?.writable}
        approval={approvalPolicy}
        offline={offline}
        openPanel={() => showTool('goal')}
      >
        <div className="neo-workspace">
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
                  bridge={bridge}
                  info={desktop}
                  navigation={navigation}
                  close={closePage}
                />
              ) : desktop ? (
                <WorkbenchSettings
                  showDiagnostics={withoutWorkspace ? undefined : showDiagnostics}
                  useSkill={
                    view && !pendingAttempt && !sending
                      ? (s) => {
                          if (scope.current?.id !== id || sendingLock.current) return
                          const old = draftRef.current
                          if (hasAttempt(old)) return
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
                        }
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
          >
            <main className={'neo-conversation' + (emptyChat ? ' neo-empty-chat' : '')}>
              {view && !emptyChat && (
                <header className="neo-thread-heading">
                  <span className="neo-session-folder" title={info.workspace}>
                    {folderName}
                  </span>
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
                  <button
                    type="button"
                    className="neo-icon neo-progress-toggle"
                    aria-label="切換會話進度"
                    title="切換會話進度"
                    aria-expanded={progressOpen}
                    aria-controls="neo-session-progress"
                    onClick={() => setProgressOpen((v) => !v)}
                  >
                    <ListChecks size={16} aria-hidden="true" />
                  </button>
                  <button
                    type="button"
                    className="neo-icon"
                    aria-label="委派審閱"
                    title="委派審閱"
                    disabled={offline}
                    onClick={() => {
                      setWorkShortcut({ id: crypto.randomUUID(), mode: 'review' })
                      showTool('model-work')
                    }}
                  >
                    <Users size={16} aria-hidden="true" />
                  </button>
                </header>
              )}
              {view?.branch?.inheritedTurns > 0 && (
                <InheritedConversation key={id} bridge={bridge} id={id} count={view.branch.inheritedTurns} />
              )}
              <div className="neo-thread-body">
                {view && !emptyChat && !jump && (
                  <SessionProgress
                    showTeam={(job) => {
                      setWorkShortcut({ id: crypto.randomUUID(), mode: 'team', job })
                      showTool('model-work')
                    }}
                    visible={progressOpen}
                    bridge={bridge}
                    view={view}
                    key={id}
                    rows={rows}
                    selected={toolLayout.visible ? toolLayout.current : null}
                    showTool={showTool}
                    openSource={openSource}
                  />
                )}
                {view?.passage?.revision > 0 && jump?.anchor === view.passage.anchor ? (
                  <HistoricalConversation
                    openOutput={openOutput}
                    openSource={openSource}
                    workspace={info.workspace}
                    directoryId={info.directoryId}
                    key={jump.sequence}
                    bridge={bridge}
                    sessionId={id}
                    initial={view.passage}
                    latest={() => setJump(null)}
                  />
                ) : withoutWorkspace ? (
                  <h1 className="neo-empty-title">新對話</h1>
                ) : emptyChat ? (
                  <h1 className="neo-empty-title">在 {folderName} 開始對話</h1>
                ) : view ? (
                  <AttachmentTimeline
                    approval={view.approval}
                    openSource={openSource}
                    openOutput={openOutput}
                    key={id}
                    bridge={bridge}
                    sessionId={id}
                    rows={rows}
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
              <div className="neo-dock">
                {withoutWorkspace && !navDrawer.visible && (navigation.openError || navigation.error) && (
                  <div className="neo-delivery-hint" role="alert">
                    {navigation.openError || navigation.error}
                  </div>
                )}
                {view?.live?.changeRevision && !jump && <LiveChanges turn={view.live} />}
                {!withoutWorkspace &&
                  (!info ||
                    offline ||
                    issue ||
                    view?.issue ||
                    view?.unconfirmed ||
                    queued.length > 0 ||
                    draft.inputId ||
                    draft.steerId ||
                    draft.asideId) && (
                    <div className="neo-diagnostics-shortcuts">
                      <button type="button" onClick={showDiagnostics}>
                        查看會話診斷
                      </button>
                    </div>
                  )}
                <SideQuestions
                  key={id}
                  items={view?.asides ?? []}
                  stop={(asideId) => action('cancelAside', { asideId })}
                />
                <div className="neo-status" role="status" aria-live="polite" data-phase={active?.phase ?? ''}>
                  {(status || ((view?.approval || view?.question) && active && hasReadyDraft)) && (
                    <>
                      <i />
                      {status}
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
                    </>
                  )}
                </div>
                {view?.unconfirmed && (
                  <div className={view.unconfirmed.tool ? 'neo-alert neo-effect-review' : 'neo-alert'}>
                    {view.unconfirmed.tool ? (
                      <div className="neo-uncertain-tool">
                        <strong>外部操作結果待確認</strong>
                        <span>
                          <code>{view.unconfirmed.tool.name}</code> · 呼叫{' '}
                          <code>{view.unconfirmed.tool.callId}</code> · 請求 #{view.unconfirmed.tool.request}
                        </span>
                        {view.unconfirmed.tool.target && (
                          <span>
                            原請求目標 <code>{view.unconfirmed.tool.target}</code>
                          </span>
                        )}
                        {view.unconfirmed.tool.version && (
                          <span>
                            原請求版本 <code>{view.unconfirmed.tool.version}</code>
                          </span>
                        )}
                        <span>
                          工具已送出，可能已生效。請先核對外部結果。確認只會結束本回合，不會重送這個呼叫或啟動佇列。
                        </span>
                        <div className="neo-effect-links">
                          {view.unconfirmed.tool.requestAnchor && (
                            <button
                              className="neo-action"
                              onClick={() =>
                                setJump({
                                  sessionId: id,
                                  anchor: view.unconfirmed.tool.requestAnchor,
                                  expectedBirth: view.birth,
                                })
                              }
                            >
                              查看送出的請求
                            </button>
                          )}
                          {view.unconfirmed.tool.ref && (
                            <button
                              className="neo-action"
                              onClick={() =>
                                openOutput({
                                  ref: view.unconfirmed.tool.ref,
                                  revision: view.unconfirmed.tool.revision,
                                })
                              }
                            >
                              查看這次呼叫的紀錄
                            </button>
                          )}
                        </div>
                      </div>
                    ) : (
                      '這個視窗無法確認前一回合的結果。'
                    )}
                    <button
                      className="neo-action"
                      onClick={async () => {
                        if (
                          await action('acknowledge', {
                            inputId: view.unconfirmed.inputId,
                            start: view.unconfirmed.start,
                          })
                        )
                          reload((n) => n + 1)
                      }}
                    >
                      {view.unconfirmed.tool ? '我已核對，結束本回合' : '確認此回合已中斷'}
                    </button>
                  </div>
                )}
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
                {queued.map((item) => (
                  <div className="neo-queued" key={item.inputId}>
                    <span>
                      排隊中{item.selection ? ' · ' + modelText(item.selection) : ''}
                      {item.images?.length ? ' · ' + item.images.length + ' 張圖片' : ''} · {item.text}
                    </span>
                    <button
                      className="neo-icon"
                      title="取消排隊"
                      aria-label="取消排隊"
                      onClick={() => stop(item.inputId)}
                    >
                      <X size={14} />
                    </button>
                  </div>
                ))}
                {(view?.steering ?? [])
                  .filter((s) => s.status === 'pending' || s.status === 'unapplied')
                  .map((s) => (
                    <div className="neo-queued" key={s.steerId}>
                      <span>
                        {s.status === 'pending' ? '等待引導' : '引導未納入'} · {s.text}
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
                            disabled={Boolean(draft.text) || sending || offline}
                            onClick={() => {
                              changeDraft(editDraft(draftRef.current, s.text))
                              editor.current?.focus()
                            }}
                          >
                            取回原文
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
                <DraftImages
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
                {unsaved && view && (
                  <div className="neo-delivery-hint" role="alert">
                    草稿只暫存在這個視窗。關閉或重新整理前，請先複製原文。
                  </div>
                )}
                {pendingAttempt && view && (
                  <section className="neo-pending-receipt" aria-label="核對訊息收據">
                    <div>
                      <span role="status">
                        {checkingReceipt
                          ? '核對中…'
                          : sending
                            ? '等待主機受理…'
                            : (recoveryMessage[waitingForReceipt] ??
                              '訊息是否已受理仍待確認。核對只會讀取本機紀錄。')}
                      </span>
                      <button
                        type="button"
                        className="neo-action"
                        disabled={offline || checkingReceipt}
                        onClick={verifyAttempt}
                      >
                        核對收據
                      </button>
                      {!draft.attemptBirth && !sending && (
                        <button type="button" className="neo-action" onClick={() => reload((n) => n + 1)}>
                          重新讀取會話
                        </button>
                      )}
                    </div>
                    {!sending &&
                      (waitingForReceipt || (draft.attemptBirth && draft.attemptBirth !== view.birth)) && (
                        <details>
                          <summary>恢復編輯</summary>
                          <p>先前的操作可能已執行。修改後再送會建立新訊息，可能重複執行及計費。</p>
                          <button
                            type="button"
                            className="neo-action"
                            disabled={checkingReceipt}
                            onClick={restoreAttempt}
                          >
                            {draft.attemptBirth && draft.attemptBirth !== view.birth
                              ? '另存為本會話草稿'
                              : '保留原文並恢復編輯'}
                          </button>
                        </details>
                      )}
                  </section>
                )}
                {delivery && view && !pendingAttempt && (
                  <div className="neo-delivery-hint">
                    <span role="status">
                      {routing.needsTurn
                        ? (delivery === 'aside' ? '旁問' : delivery === 'steer' ? '引導' : '排隊') +
                          '需要進行中的回合。原文已保留。'
                        : delivery === 'aside'
                          ? '旁問 · 使用獨立模型請求'
                          : delivery === 'steer'
                            ? '這筆引導目前回合'
                            : active
                              ? '這筆排入下一回合'
                              : '這筆送出為一般訊息'}
                    </span>
                    <button
                      type="button"
                      aria-label="取消這次投遞方式"
                      disabled={sending || offline || !view}
                      onClick={clearDelivery}
                    >
                      ×
                    </button>
                  </div>
                )}
                <section className="session-composer">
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
                  {view && <GoalBar key={id} />}
                  <ComposerSurface
                    onSubmit={routeDraft}
                    error={
                      (issue || imageProblem || imageDraft?.error || view?.issue) && (
                        <span role="alert">
                          {issue ||
                            imageProblem ||
                            (imageDraft?.error && '圖片草稿無法讀取，目前只能送出純文字。') ||
                            view?.issue}
                        </span>
                      )
                    }
                    editor={
                      <FileComposer
                        key={id}
                        editor={editor}
                        bridge={bridge}
                        sessionId={id}
                        text={view ? draft.text : ''}
                        placeholder={withoutWorkspace ? '從左側欄開啟工作區後即可輸入訊息' : undefined}
                        disabled={!view || offline || pendingAttempt || sending || compacting}
                        onChange={(text) => changeDraft(editDraft(draftRef.current, text))}
                        onPaste={pasteImages}
                        command={runSlash}
                        send={routeDraft}
                      />
                    }
                    leadingActions={
                      <>
                        <input
                          hidden
                          type="file"
                          ref={fileInput}
                          accept="image/png,image/jpeg,image/gif,image/webp,video/webm,video/mp4,.webm,.mp4"
                          multiple
                          onChange={(e) => {
                            const files = Array.from(e.target.files ?? [])
                            e.target.value = ''
                            if (
                              files.some((f) => f.type.startsWith('video/') || /\.(webm|mp4)$/i.test(f.name))
                            ) {
                              if (files.length !== 1 || attachments.length) {
                                setIssue('請單獨選取一段影片。')
                                return
                              }
                              imageActivity.dismiss()
                              videos.select(files[0])
                            } else void addImages(files)
                          }}
                        />
                        <button
                          type="button"
                          className="neo-icon composer-add"
                          title="附加圖片或影片"
                          aria-label="附加圖片"
                          disabled={!view || offline || pendingAttempt || sending || imageBusy || !imageDraft}
                          onClick={() => fileInput.current?.click()}
                        >
                          <Paperclip size={16} />
                        </button>
                        <ApprovalSelect
                          fullAccess={fullAccessAvailable}
                          key={id}
                          compact
                          value={approvalPolicy}
                          choose={chooseApproval}
                          manage={() => setPanel('permissions')}
                          disabled={!view || offline || applyingPolicy || sending}
                        />
                      </>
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
                              : routing.needsTurn
                                ? '目前沒有進行中的回合'
                                : mainLabel
                          }
                          disabled={
                            primaryStops
                              ? stopping || offline
                              : !canSend || !hasReadyDraft || routing.needsTurn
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
                approvalPolicy={approvalPolicy}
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
                useObjective={
                  !pendingAttempt && !draft.text.trim() && !sending
                    ? (text) => {
                        if (
                          hasAttempt(draftRef.current) ||
                          draftRef.current.text.trim() ||
                          sendingLock.current
                        )
                          return
                        changeDraft({ ...draftRef.current, text })
                        editor.current?.focus()
                      }
                    : undefined
                }
                context={
                  <>
                    <ContextSize window={view.historyWindow} request={view.modelSize} />
                    <InputMeterPanel
                      view={view}
                      draft={{ text: draft.text, images: attachments.map((i) => i.ref) }}
                    />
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
      {panel === 'permissions' && view && (
        <ConversationPermissions
          key={id}
          bridge={bridge}
          info={info}
          view={view}
          setMode={setMode}
          approvalPolicy={approvalPolicy}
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
      {panel === 'branch' && view && (
        <BranchDialog
          key={id}
          bridge={bridge}
          sessionId={id}
          close={() => setPanel(null)}
          create={branchSession}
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
            ...rendererDiagnosticInput(
              info && id && draftOwnerKey.current === key(info.sessionScope, id)
                ? draftRef.current
                : undefined,
              view?.birth,
              attachments.length,
            ),
          })}
        />
      )}
    </div>
  )
}

initializeAppearance()
initializeLanguage()
function Desktop() {
  const [images] = useState(createImageActivity)
  const videoFor = useVideoLibrary(window.neo.media)
  const [location, setLocation] = useState(null)
  const [failure, report] = useState('')
  const drafts = useMemo(() => composerDrafts(localStorage), [])
  const tree = useMemo(
    () => ({
      expanded: new Set(),
      initialSessions: new Map(),
      collapsed: new Set(),
      activity: new Map(),
      waiting: new Map(),
      drafts,
      dates: new Map(),
      questions: createQuestionDrafts(),
    }),
    [drafts],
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
      drafts={drafts}
      tree={tree}
      videoFor={videoFor}
      images={images}
    />
  ) : failure ? (
    <p role="alert">{failure}</p>
  ) : null
}
createRoot(document.getElementById('root')).render(<Desktop />)
