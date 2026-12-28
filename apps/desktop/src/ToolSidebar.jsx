import { uiText } from './ui-language.mjs'
import { recordedProviderText } from './model-choice.mjs'
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowRight, Check, ChevronDown, Copy, ExternalLink, Files, Maximize, Minimize, PanelRightClose, Pin, Plus, RotateCcw, X } from 'lucide-react'
import { RowMenu, copyMenuText, isMenuKey } from './RowMenu.jsx'
import { fileTabsToClose } from './sidebar-tabs.mjs'
import { ReviewPanel } from './ReviewPanel.jsx'
import { WorkspaceFileBrowser } from './SidebarFiles.jsx'
import { SubagentPage } from './SubagentPage.jsx'
import { TeamUsage } from './TeamUsage.jsx'
import { SideQuestionPage } from './SideQuestions.jsx'
import { LocalCommandPage, LocalCommandRows } from './LocalCommands.jsx'
import { RecordedSources } from './RecordedSources.jsx'
import { BackgroundJobs, jobStatus } from './BackgroundJobs.jsx'
import { ProjectTests, ProjectTestReceipt } from './ProjectTests.jsx'
import { CommandReceipt } from './ProjectCommand.jsx'
import { IsolatedShell } from './IsolatedShell.jsx'
import { ProposalDecision } from './ProposalDecision.jsx'
import { panelTools as tools, PanelLaunchers, tabInfo } from './PanelLaunchers.jsx'
import { ManualTerminal } from './ManualTerminal.jsx'
import { ManualBrowser } from './ManualBrowser.jsx'
import { SessionTodos } from './SessionTodos.jsx'
import { ProjectSkills } from './ProjectSkills.jsx'
import { WorkspaceNotes } from './WorkspaceNotes.jsx'
import { LocalServices } from './LocalServices.jsx'
import { RelatedResults } from './RelatedCode.jsx'
import { RenamePreview } from './SymbolRename.jsx'
import { TurnReviewPanel } from './TurnChanges.jsx'
import { ReferenceResults } from './FileReferences.jsx'
import { referenceTabLabel } from './reference-tab-label.mjs'
import { SessionRelations } from './SessionRelations.jsx'
import { ModelWork } from './ModelWork.jsx'
import { RecordedOutputs } from './RecordedOutputs.jsx'
import { ActiveTurnEvidence } from './ActiveTurnEvidence.jsx'
import { ProjectInstructions } from './ProjectInstructions.jsx'
import './tool-sidebar.css'

// This menu launches work. The tab strip owns switching and the gear owns preferences.
const toolGroups = [
  ['專案', ['files', 'browser', 'terminal', 'notes']],
  ['會話', ['context', 'outputs', 'changes']],
  ['工作與協作', ['todos', 'model-work', 'goal', 'jobs']],
  ['專案工具', ['skills', 'services']],
]
export function ToolMenu({ anchor, layout, navigate, close, hasMcp }) {
  const menu = useRef(null),
    title = useId()
  useLayoutEffect(() => {
    const el = menu.current
    function position() {
      const r = anchor.getBoundingClientRect()
      el.style.left = Math.max(8, Math.min(r.right - el.offsetWidth, innerWidth - el.offsetWidth - 8)) + 'px'
      el.style.top = Math.max(8, Math.min(r.bottom + 7, innerHeight - el.offsetHeight - 8)) + 'px'
    }
    position()
    el.querySelector('[role="menuitem"]')?.focus({ preventScroll: true })
    const outside = (e) => {
      if (!el.contains(e.target) && !anchor.contains(e.target)) close()
    }
    document.addEventListener('pointerdown', outside)
    window.addEventListener('resize', position)
    return () => {
      document.removeEventListener('pointerdown', outside)
      window.removeEventListener('resize', position)
    }
  }, [anchor, close])
  const dismiss = () => {
    close()
    anchor.focus()
  }
  function onKey(e) {
    if (e.key === 'Escape') {
      e.preventDefault()
      dismiss()
      return
    }
    if (e.nativeEvent.isComposing) return
    const rows = [...menu.current.querySelectorAll('[role="group"]')].flatMap((g) => {
      const opts = [...g.querySelectorAll('[role="menuitem"]')],
        single = getComputedStyle(g).gridTemplateColumns.split(' ').length === 1
      return single
        ? opts.map((o) => [o])
        : Array.from({ length: Math.ceil(opts.length / 2) }, (_, i) => opts.slice(i * 2, i * 2 + 2))
    })
    const items = rows.flat(),
      active = document.activeElement,
      i = items.indexOf(active)
    if (i < 0 || !['ArrowDown', 'ArrowUp', 'ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    const row = rows.findIndex((r) => r.includes(active)),
      col = rows[row].indexOf(active)
    if (['ArrowUp', 'ArrowDown'].includes(e.key)) {
      const next = rows[(row + (e.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length]
      ;(next[col] ?? next.at(-1)).focus()
    } else
      items[
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? items.length - 1
            : (i + (e.key === 'ArrowRight' ? 1 : -1) + items.length) % items.length
      ].focus()
  }
  return createPortal(
    <div
      ref={menu}
      className="ih-menu-surface neo-tools-menu"
      role="dialog"
      aria-labelledby={title}
      onKeyDown={onKey}
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget) && e.relatedTarget !== anchor)
          close()
      }}
    >
      <header>
        <strong id={title}>工作台工具</strong>
        <button type="button" className="neo-icon" aria-label="關閉工具選單" onClick={dismiss}>
          <X size={16} />
        </button>
      </header>
      <div role="menu" aria-label="工作台工具" className="neo-tools-groups">
        {toolGroups.map(([group, keys]) => (
          <section role="group" aria-label={group} key={group}>
            <h3 aria-hidden="true">{group}</h3>
            {keys
              .filter((key) => key !== 'services' || hasMcp)
              .map((key) => {
                const { Icon, label } = tools[key],
                  active =
                    layout.visible &&
                    (layout.current === key ||
                      (key === 'files' && /^(file|picker):/.test(layout.current)) ||
                      layout.current?.startsWith(key + ':'))
                return (
                  <button
                    type="button"
                    role="menuitem"
                    className="ih-menu-item"
                    key={key}
                    onClick={() => navigate(key)}
                    aria-current={active ? 'page' : undefined}
                  >
                    <Icon size={16} aria-hidden="true" />
                    <span>{label}</span>
                    {active && <Check className="neo-tool-check" size={14} />}
                  </button>
                )
              })}
          </section>
        ))}
      </div>
    </div>,
    document.body,
  )
}

function SidebarDivider() {
  const handle = useRef(null)
  const [range, setRange] = useState({ size: 320, min: 320, max: 600 })
  const limits = (area) =>
    area.clientWidth >= 728
      ? { min: 320, max: Math.max(320, area.clientWidth - 408) }
      : { min: 272, max: Math.max(272, area.clientWidth - 336) }
  useLayoutEffect(() => {
    const panel = handle.current.nextElementSibling,
      area = handle.current.parentElement
    try {
      const saved = Number(localStorage.getItem('neo-tool-width'))
      if (Number.isFinite(saved) && saved >= 272) area.style.setProperty('--neo-tool-size', saved + 'px')
    } catch {}
    const observer = new ResizeObserver(() =>
      setRange({
        size: Math.round(panel.getBoundingClientRect().width),
        ...limits(area),
      }),
    )
    observer.observe(area)
    observer.observe(panel)
    return () => observer.disconnect()
  }, [])
  function resize(width, persist) {
    const area = handle.current.parentElement
    const { min, max } = limits(area)
    const value = Math.max(min, Math.min(max, Math.round(width)))
    area.style.setProperty('--neo-tool-size', value + 'px')
    if (persist)
      try {
        localStorage.setItem('neo-tool-width', String(value))
      } catch {}
  }
  return (
    <div
      ref={handle}
      className="neo-divider"
      role="separator"
      tabIndex={0}
      aria-label="調整工具側欄寬度"
      aria-orientation="vertical"
      aria-valuemin={range.min}
      aria-valuemax={range.max}
      aria-valuenow={range.size}
      onPointerDown={(e) => {
        if (e.button === 0) {
          e.preventDefault()
          e.currentTarget.setPointerCapture(e.pointerId)
        }
      }}
      onPointerMove={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId))
          resize(e.currentTarget.parentElement.getBoundingClientRect().right - e.clientX, false)
      }}
      onPointerUp={(e) => {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) {
          resize(e.currentTarget.parentElement.getBoundingClientRect().right - e.clientX, true)
          e.currentTarget.releasePointerCapture(e.pointerId)
        }
      }}
      onKeyDown={(e) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
        e.preventDefault()
        resize(
          e.key === 'Home'
            ? range.min
            : e.key === 'End'
              ? range.max
              : range.size + (e.key === 'ArrowLeft' ? 24 : -24),
          true,
        )
      }}
    />
  )
}

const jobMetrics = [
  ['input', '輸入'],
  ['cacheRead', '命中'],
  ['cacheMiss', '未命中'],
  ['output', '輸出'],
]
function ModelJobUsage({ job }) {
  if (!job.modelDispatch)
    return job.result?.status === 'cached' ? '已重用摘要，模型呼叫 0 次' : '尚無模型派送紀錄'
  const rows = (job.usageSteps ?? []).flatMap((s) =>
    s.attempts.map((a) => ({ ...a, step: s.step, retry: s.attempts.length > 1 })),
  )
  return (
    <div className="neo-job-usage">
      {job.maxModelAttempts && (
        <small>
          {uiText('已記錄 {reported} / {total} 次請求（含重試）', {
            reported: rows.length,
            total: job.maxModelAttempts,
          })}
        </small>
      )}
      {rows.length > 0 && (
        <div className="neo-job-usage-scroll">
          <table aria-label="各步驟的 token 用量">
            <thead>
              <tr>
                <th scope="col">步驟</th>
                {jobMetrics.map(([key, label]) => (
                  <th key={key} scope="col">
                    {label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.step + '-' + r.attempt}>
                  <th scope="row">
                    {uiText('第 {step} 步', { step: r.step })}
                    {r.retry && <small> · {uiText('第 {attempt} 次', { attempt: r.attempt })}</small>}
                  </th>
                  {jobMetrics.map(([k]) => (
                    <td key={k}>
                      {r[k] == null ? (
                        <span title="未回報或無法核對" aria-label="未回報或無法核對">
                          —
                        </span>
                      ) : (
                        r[k].toLocaleString()
                      )}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
            {rows.length > 1 && (
              <tfoot>
                <tr>
                  <th scope="row">合計</th>
                  {jobMetrics.map(([k]) => {
                    const n = rows.every((r) => r[k] != null) ? rows.reduce((t, r) => t + r[k], 0) : null
                    return <td key={k}>{Number.isSafeInteger(n) ? n.toLocaleString() : '—'}</td>
                  })}
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      )}
      {rows.some((r) => jobMetrics.some(([k]) => r[k] == null)) && <small>— 表示未回報或無法核對</small>}
      {!job.usageReceipt && <small>用量待核對</small>}
    </div>
  )
}

function JobReceipt({ bridge, view, jobId, showReceipt, choose }) {
  const [suggestion, showSuggestion] = useState(null)
  const [reply, setReply] = useState(null)
  const live = view.jobs.find((j) => j.id === jobId)
  const seq = live?.seq
  const changed = view.records?.findLast((r) =>
    ['turn/end', 'turn/failed', 'turn/stopped'].includes(r.fact.type),
  )?.revision
  useEffect(() => {
    let current = true
    void bridge
      .request('job', { sessionId: view.sessionId, id: jobId })
      .then((job) => {
        if (current) setReply({ job })
      })
      .catch((e) => {
        if (current) setReply({ error: e.message })
      })
    return () => {
      current = false
    }
  }, [bridge, view.sessionId, jobId, seq, view.lastProposalRevision, view.lastRenameRevision, changed])
  return (
    <div className="neo-side-content">
      {!reply ? (
        <p role="status">正在讀取工作收據…</p>
      ) : reply.error ? (
        <p role="alert">{reply.error}</p>
      ) : reply.job ? (
        <>
          {reply.job.revisionStatus === 'different' && (
            <p role="status">
              此紀錄對應舊提交 {reply.job.revision.slice(0, 10)}，目前提案已變更。請重新執行以確認現況。
            </p>
          )}
          {reply.job.revisionStatus === 'unconfirmed' && (
            <p role="status">無法核對目前的提案版本，請以原提交為準。</p>
          )}
          <dl className="neo-context-facts">
            <dt>工作狀態</dt>
            <dd>{jobStatus(reply.job)}</dd>
            <dt>收據時間</dt>
            <dd>
              <time dateTime={reply.job.receipt?.at}>
                {reply.job.receipt?.at ? new Date(reply.job.receipt.at).toLocaleString() : '未記錄'}
              </time>
            </dd>
            {reply.job.result?.exitCode != null && (
              <>
                <dt>結束碼</dt>
                <dd>{reply.job.result.exitCode}</dd>
              </>
            )}
            {reply.job.binding && reply.job.operationId && (
              <>
                <dt>原始模型</dt>
                <dd>
                  {reply.job.binding.model} · {reply.job.binding.profile ?? '直接連線'} · {reply.job.protocol}
                </dd>
                {reply.job.brief && (
                  <>
                    <dt>審閱說明</dt>
                    <dd>{reply.job.brief}</dd>
                  </>
                )}
                {reply.job.sources?.length > 0 && (
                  <>
                    <dt>授予的來源</dt>
                    <dd>
                      <ul>
                        {reply.job.sources.map((s, i) => (
                          <li key={i}>
                            {s.path} · {s.bytes}/{s.totalBytes} bytes · {s.version.slice(0, 10)}
                          </li>
                        ))}
                      </ul>
                    </dd>
                  </>
                )}
                {reply.job.through && (
                  <>
                    <dt>歷史切點</dt>
                    <dd>
                      {reply.job.through.sourceSessionId} · {reply.job.through.inputId} ·{' '}
                      {reply.job.through.end}
                    </dd>
                  </>
                )}
                {reply.job.result?.originalJob && reply.job.result.originalJob !== jobId && (
                  <>
                    <dt>原工作</dt>
                    <dd>
                      <button type="button" onClick={() => showReceipt(reply.job.result.originalJob)}>
                        查看原工作收據
                      </button>
                    </dd>
                  </>
                )}
                <dt>模型用量</dt>
                <dd>
                  <ModelJobUsage job={reply.job} />
                </dd>
                {(reply.job.result?.text || reply.job.result?.summary?.text) && (
                  <>
                    <dt>結果</dt>
                    <dd className="neo-model-result">
                      {reply.job.result.text ?? reply.job.result.summary.text}
                    </dd>
                  </>
                )}
                {reply.job.code && (
                  <>
                    <dt>狀態碼</dt>
                    <dd>{reply.job.code}</dd>
                  </>
                )}
              </>
            )}
            {reply.job.kind === 'mcp_call' && reply.job.result && (
              <>
                <dt>本機服務</dt>
                <dd>{reply.job.result.service}</dd>
                <dt>工具</dt>
                <dd>{reply.job.result.name}</dd>
                <dt>工具結果</dt>
                <dd>
                  {reply.job.result.content?.map((v) => v.text ?? v.name ?? v.type).join('\n') ??
                    reply.job.result.message ??
                    jobStatus(reply.job)}
                </dd>
              </>
            )}
            {reply.job.kind === 'verify_types' && (
              <>
                <dt>TypeScript 設定檔</dt>
                <dd>{reply.job.project}</dd>
                {reply.job.result?.compilerVersion && (
                  <>
                    <dt>編譯器</dt>
                    <dd>TypeScript {reply.job.result.compilerVersion}</dd>
                  </>
                )}
                {reply.job.result?.checkedFiles != null && (
                  <>
                    <dt>已檢查檔案</dt>
                    <dd>{reply.job.result.checkedFiles}</dd>
                  </>
                )}
                {reply.job.result?.worker && (
                  <>
                    <dt>工作執行緒退出碼</dt>
                    <dd>{reply.job.result.worker.exitCode}</dd>
                  </>
                )}
                {reply.job.result?.dependencies && (
                  <>
                    <dt>使用的相依檔案</dt>
                    <dd title={reply.job.result.dependencies.sha256}>
                      {reply.job.result.dependencies.fileCount} 個 ·{' '}
                      {reply.job.result.dependencies.sha256.slice(0, 16)}
                    </dd>
                  </>
                )}
                {reply.job.result?.reason && (
                  <>
                    <dt>結果原因</dt>
                    <dd>{reply.job.result.reason}</dd>
                  </>
                )}
                {!!reply.job.result?.diagnostics?.length && (
                  <>
                    <dt>型別診斷</dt>
                    <dd>
                      <ul>
                        {reply.job.result.diagnostics.map((d, i) => (
                          <li key={i}>
                            {[d.file, d.line, d.column].filter((v) => v != null).join(':')} · TS{d.code}{' '}
                            {d.message}
                          </li>
                        ))}
                      </ul>
                    </dd>
                  </>
                )}
                {reply.job.result?.issues?.map((item, i) => (
                  <React.Fragment key={i}>
                    <dt>檢查限制</dt>
                    <dd>{item.message}</dd>
                  </React.Fragment>
                ))}
              </>
            )}
            {reply.job.result?.summary?.counts && (
              <>
                <dt>通過測試</dt>
                <dd>
                  {reply.job.result.summary.counts.passed} / {reply.job.result.summary.counts.tests}
                </dd>
              </>
            )}
          </dl>
          {reply.job.kind === 'find_related_code' &&
            (reply.job.status === 'completed' ? (
              <RelatedResults
                key={jobId}
                bridge={bridge}
                sessionId={view.sessionId}
                id={jobId}
                choose={choose}
              />
            ) : (
              reply.job.code && <p role="status">{reply.job.result?.message ?? reply.job.code}</p>
            ))}
          {reply.job.kind === 'preview_symbol_rename' &&
            (reply.job.status === 'completed' ? (
              <RenamePreview
                key={jobId}
                id={jobId}
                sessionId={view.sessionId}
                writable={view.writable}
                bridge={bridge}
                choose={choose}
              />
            ) : (
              reply.job.code && <p role="status">{reply.job.result?.message ?? reply.job.code}</p>
            ))}
          {reply.job.kind === 'find_references' &&
            (reply.job.status === 'completed' ? (
              <ReferenceResults
                showJob={showReceipt}
                bridge={bridge}
                sessionId={view.sessionId}
                id={jobId}
                choose={choose}
                canOpenWorkspace={view.fileSourceKind === 'workspace'}
              />
            ) : (
              reply.job.code && <p role="status">{reply.job.result?.message ?? reply.job.code}</p>
            ))}
          {['verify_project_tests', 'prepare_test_dependencies'].includes(reply.job.kind) && (
            <ProjectTestReceipt job={reply.job} choose={choose} />
          )}
          {['node_script', 'project_shell'].includes(reply.job.kind) && (
            <CommandReceipt
              key={reply.job.id}
              bridge={bridge}
              sessionId={view.sessionId}
              job={reply.job}
              live={live}
            />
          )}
          {reply.job.purpose === 'coding' && reply.job.result?.suggestion && (
            <>
              <button type="button" className="neo-action" onClick={() => showSuggestion(reply.job.id)}>
                檢閱編輯建議
              </button>
              {suggestion === reply.job.id && (
                <ProposalDecision
                  bridge={bridge}
                  sessionId={view.sessionId}
                  suggestionId={suggestion}
                  writable={view.writable}
                  close={() => showSuggestion(null)}
                />
              )}
            </>
          )}
          {reply.job.kind === 'find_references' && reply.job.previousReference && (
            <button
              className="neo-action"
              type="button"
              onClick={() => showReceipt(reply.job.previousReference)}
            >
              查看原查詢
            </button>
          )}
          <details className="neo-receipt">
            <summary>完整工作收據</summary>
            <dl className="neo-context-facts">
              {' '}
              <dt>收據 SHA-256</dt>
              <dd>
                <code title={reply.job.receipt?.sha256}>
                  {reply.job.receipt?.sha256?.slice(0, 16) ?? '未記錄'}
                </code>
              </dd>
              <dt>
                {reply.job.operationId
                  ? '來源版本或摘要'
                  : reply.job.kind === 'mcp_call'
                    ? '來源提案版本'
                    : '受測版本'}
              </dt>
              <dd>
                <code>{reply.job.revision}</code>
              </dd>
            </dl>
            <pre className="neo-job-result">{JSON.stringify(reply.job, null, 2)}</pre>
          </details>
        </>
      ) : (
        <p>找不到這個對話的工作收據。</p>
      )}
    </div>
  )
}

export function ToolSidebar({
  commands = [],
  restoring,
  chats,
  renderSide,
  refreshModels,
  teamData,
  agents,
  choices,
  workShortcut,
  sandboxFocus,
  navigateRelated,
  outputFocus,
  manageServices,
  modelChoice,
  sessionScope,
  store,
  layout,
  bridge,
  view,
  launch,
  reopen,
  covered,
  workspace,
  fileActions,
  openLink,
  openExternal,
  returnToChat,
  chooseDocument,
  expanded,
  toggleExpanded,
  setMode,
  modeBusy,
  cancelJob,
  context,
  returnFocus,
}) {
  const prefix = useId(),
    strip = useRef(null)
  const [browseQuery, setBrowseQuery] = useState('')
  const [tabError, setTabError] = useState('')
  const [overflow, setOverflow] = useState(false)
  const [listOpen, showList] = useState(false)
  const listButton = useRef(null)
  const listRoot = useRef(null)
  useEffect(() => {
    if (!listOpen) return
    if (!overflow) {
      showList(false)
      return
    }
    const menu = listRoot.current
    menu?.querySelector('[aria-checked="true"]')?.focus()
    function outside(event) {
      if (!menu?.contains(event.target) && !listButton.current?.contains(event.target)) showList(false)
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [overflow, listOpen])
  const dragged = useRef(null)
  useEffect(
    () =>
      bridge.onEvent((e) => {
        if (e.type === 'browser/state' && e.sessionId === view.sessionId) {
          const url = e.state.url
          store.namePage('browser:' + e.id, e.state.title || (URL.canParse(url) ? new URL(url).hostname : ''))
        }
      }),
    [bridge, store, view.sessionId],
  )
  const { tabs, current } = layout
  const [tabMenu, setTabMenu] = useState(null)
  const menuOwner = useRef(null)
  useLayoutEffect(() => {
    menuOwner.current = {}
    setTabMenu(null)
    return () => { menuOwner.current = null }
  }, [bridge, store, sessionScope, workspace, view.sessionId, view.birth, view.selectionVersion, current, tabs, covered])
  const infoFor = (key) => tabInfo(
    key,
    tabs,
    (key.startsWith('aside:') && chats?.find((row) => row.key === key)?.title) ||
    (key.startsWith('agent:') && agents?.find((row) => row.key === key)?.name) ||
      (key.startsWith('turn:') && store.turnPath?.(key)) ||
      (referenceTabLabel(key, tabs, view.jobs) ?? store.label(key)),
  )
  const filePanel = current === 'files' || current.startsWith('picker:') || current.startsWith('file:')
  const selected = tabs.indexOf(current)
  function chooseFile(path, revision, permanent, hit) {
    store.openFile(path, current, permanent, { revision, hit })
  }
  const focusCurrent = () =>
    strip.current?.querySelector('[aria-selected="true"]')?.focus({ preventScroll: true })
  useEffect(() => {
    const rail = strip.current
    if (!rail) return
    function onWheel(event) {
      if (
        event.ctrlKey ||
        event.shiftKey ||
        event.deltaX ||
        !event.deltaY ||
        rail.scrollWidth <= rail.clientWidth
      )
        return
      const left = rail.scrollLeft
      const scale = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? rail.clientWidth : 1
      rail.scrollLeft += event.deltaY * scale
      if (rail.scrollLeft !== left) event.preventDefault()
    }
    rail.addEventListener('wheel', onWheel, { passive: false })
    return () => rail.removeEventListener('wheel', onWheel)
  }, [])
  useLayoutEffect(() => {
    const rail = strip.current
    const item = rail.querySelector('.neo-side-tab.active')
    if (!item) return
    // Reveal the whole item (including its close button) without scrolling or focusing the panel.
    function reveal() {
      setOverflow(rail.scrollWidth > rail.clientWidth + 1)
      const bounds = rail.getBoundingClientRect()
      const tab = item.getBoundingClientRect()
      if (tab.right > bounds.right) rail.scrollLeft += Math.ceil(tab.right - bounds.right)
      else if (tab.left < bounds.left) rail.scrollLeft += Math.floor(tab.left - bounds.left)
    }
    reveal()
    const observer = new ResizeObserver(reveal)
    observer.observe(rail)
    // A renamed tab can move the current tab or change the hidden tail.
    for (const child of rail.children) observer.observe(child)
    return () => observer.disconnect()
  }, [tabs, current])
  useLayoutEffect(() => {
    // Returning to a conversation restores its side draft passively. An
    // explicit tab change still moves keyboard focus to the selected tab.
    if (!restoring || !current.startsWith('aside:')) focusCurrent()
  }, [current])
  async function closeTab(key) {
    let page
    try {
      if (key.startsWith('terminal:') || key.startsWith('browser:')) {
        const [kind, id] = key.split(':')
        page = await bridge.request(kind + '/close', { sessionId: view.sessionId, id })
      }
    } catch (e) {
      setTabError(e.message)
      return
    }
    setTabError('')
    const before = store.snapshot()
    const closing = strip.current?.children[before.tabs.indexOf(key)]
    // Closing a background tab doesn't change the selection, but can remove the focused button.
    if (before.current !== key && closing?.contains(document.activeElement)) focusCurrent()
    store.close(key, page)
    if (before.current === key && !store.snapshot().visible) returnFocus()
  }
  function guestAction(action) {
    if (store.snapshot().current !== current || covered) return
    if (action === 'new') store.newTab()
    if (action === 'close') void closeTab(current)
    if (action === 'reopen' && store.recent().length) reopen(store.recent()[0].key, current)
  }
  function openTabMenu(e, key) {
    e.preventDefault()
    e.stopPropagation()
    if (covered || !tabs.includes(key)) return
    const anchor = e.currentTarget.matches('[role="tab"]') ? e.currentTarget : e.currentTarget.querySelector('[role="tab"]')
    const point = e.type === 'contextmenu' && (e.clientX || e.clientY) ? { x: e.clientX, y: e.clientY } : null
    const owner = menuOwner.current
    const selection = key.startsWith('file:') ? store.fileSelection(key) : undefined
    function valid() {
      const latest = store.snapshot()
      return owner && owner === menuOwner.current && latest.visible && latest.current === current &&
        latest.tabs === tabs && (!key.startsWith('file:') || selection === store.fileSelection(key))
    }
    async function perform(run) {
      if (!valid()) return
      try {
        await run()
      } catch (error) {
        if (valid()) setTabError(error.message)
      }
    }
    async function withAddress(run) {
      const id = key.slice(8)
      const page = await bridge.request('browser/state', { sessionId: view.sessionId, id })
      if (!valid()) return
      const url = typeof page?.url === 'string' && URL.canParse(page.url) ? new URL(page.url) : null
      if (!url || (page.id !== undefined && page.id !== id) ||
          !['http:', 'https:'].includes(url.protocol) || url.username || url.password)
        throw new Error(uiText('此分頁沒有可用的網頁網址。'))
      await run(url.href)
    }
    const items = []
    if (store.preview() === key) items.push(['固定預覽分頁', Pin, () => store.pin(key)])
    if (key.startsWith('file:') && fileActions) {
      const version = selection?.hit?.version ?? selection?.location?.version
      items.push(...fileActions({
        path: key.slice(5), kind: 'file',
        ...(selection?.revision && { revision: selection.revision }),
        ...(version && { version }),
      }))
    }
    if (key.startsWith('browser:')) {
      items.push(['複製網址', Copy, () => withAddress(copyMenuText)])
      if (openExternal) items.push(['在系統瀏覽器開啟', ExternalLink, () => withAddress(openExternal)])
    }
    const recent = store.recent()[0]?.key
    items.push(
      ['關閉此分頁', X, () => closeTab(key), true],
      ['關閉其他檔案分頁', Files, fileTabsToClose(tabs, key).length ? () => store.closeFiles(key) : null],
      ['關閉右側檔案分頁', ArrowRight, fileTabsToClose(tabs, key, true).length ? () => store.closeFiles(key, true) : null],
      ['重新開啟最近關閉的分頁', RotateCcw, recent ? () => reopen(recent, key) : null, true],
    )
    showList(false)
    setTabError('')
    setTabMenu({
      key, anchor, point, valid, label: uiText('分頁操作'),
      items: items.filter(Boolean).map(([label, Icon, run, divider]) =>
        [label, Icon, run && (() => perform(run)), divider]),
    })
  }
  function onKey(e, key) {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return
    if (isMenuKey(e)) return openTabMenu(e, key)
    const i = tabs.indexOf(key)
    if (e.key === 'Delete') {
      e.preventDefault()
      closeTab(key)
      return
    }
    if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(e.key)) return
    e.preventDefault()
    const index =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? tabs.length - 1
          : (i + (e.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length
    store.show(tabs[index])
  }
  return (
    <>
      <SidebarDivider />
      <aside
        className="neo-tool-sidebar"
        aria-label="工作台右側欄"
        onKeyDown={(e) => {
          if (
            e.defaultPrevented ||
            e.isComposing ||
            e.target.closest('.xterm, .neo-terminal-find') ||
            !(e.ctrlKey || e.metaKey) ||
            e.altKey
          )
            return
          if (e.key.toLowerCase() === 't') {
            e.preventDefault()
            if (e.shiftKey) {
              const key = store.recent()[0]?.key
              if (key) reopen(key, current)
            } else store.newTab()
          }
          if (e.key.toLowerCase() === 'w' && !e.shiftKey) {
            e.preventDefault()
            void closeTab(current)
          }
        }}
      >
        <div className="neo-side-header">
          <div ref={strip} className="neo-side-tabs" role="tablist" aria-label="工作台工具標籤">
            {tabs.map((key, i) => {
              const { label, Icon, detail } = infoFor(key)
              return (
                <div
                  key={key}
                  className={
                    'neo-side-tab' +
                    (current === key ? ' active' : '') +
                    (store.preview() === key ? ' preview' : '')
                  }
                  role="presentation"
                  data-tool-kind={key.split(':')[0]}
                  data-menu-open={tabMenu?.key === key || undefined}
                  onContextMenu={e => openTabMenu(e, key)}
                  data-source-tab={key.startsWith('source:') ? key : undefined}
                  draggable={!key.startsWith('new:')}
                  onDragStart={(e) => {
                    dragged.current = key
                    e.dataTransfer.effectAllowed = 'move'
                    e.dataTransfer.setData('application/x-ih-sidebar-tab', key)
                  }}
                  onDragEnd={() => {
                    dragged.current = null
                  }}
                  onDragOver={(e) => {
                    if (dragged.current && !key.startsWith('new:')) e.preventDefault()
                  }}
                  onDrop={(e) => {
                    if (!dragged.current) return
                    e.preventDefault()
                    const rect = e.currentTarget.getBoundingClientRect()
                    store.move(dragged.current, key, e.clientX > rect.left + rect.width / 2)
                    dragged.current = null
                  }}
                  onAuxClick={(e) => {
                    if (e.button === 1) {
                      e.preventDefault()
                      void closeTab(key)
                    }
                  }}
                >
                  <button
                    type="button"
                    role="tab"
                    aria-haspopup="menu"
                    aria-keyshortcuts="Shift+F10"
                    id={prefix + '-tab-' + i}
                    aria-controls={current === key ? prefix + '-panel' : undefined}
                    aria-selected={current === key}
                    tabIndex={current === key ? 0 : -1}
                    aria-label={detail}
                    title={
                      key.startsWith('source:')
                        ? '已記錄的來源 · ' + label + ' · 紀錄 ' + key.slice(7).split('.')[0]
                        : key.startsWith('file:')
                          ? key.slice(5)
                          : detail ?? label
                    }
                    onClick={() => store.show(key)}
                    onDoubleClick={() => store.pin(key)}
                    onKeyDown={(e) => onKey(e, key)}
                  >
                    {!key.startsWith('new:') && <Icon size={14} />}
                    <span>{label}</span>
                  </button>
                  <button
                    type="button"
                    tabIndex={-1}
                    className="neo-close-tab"
                    aria-label={'關閉標籤 · ' + label}
                    title={'關閉 ' + label}
                    onClick={() => closeTab(key)}
                  >
                    <X size={12} />
                  </button>
                </div>
              )
            })}
          </div>
          {overflow && (
            <button ref={listButton} type="button" className="neo-tab-switcher"
              aria-label="切換已開啟的分頁" aria-expanded={listOpen} aria-haspopup="menu"
              title="切換已開啟的分頁" onClick={() => showList(!listOpen)}>
              <ChevronDown size={15} aria-hidden="true" />
            </button>
          )}
          {overflow && listOpen && (
            <div ref={listRoot} role="menu" aria-label="切換已開啟的分頁" className="neo-open-tabs ih-menu-surface"
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  showList(false)
                  listButton.current?.focus()
                  return
                }
                const items = [...e.currentTarget.querySelectorAll('button')]
                const index = items.indexOf(document.activeElement)
                const target = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: items.length - 1 }[e.key]
                if (Number.isInteger(target)) {
                  e.preventDefault()
                  items[(target + items.length) % items.length]?.focus()
                }
              }}>
              {tabs.map((key) => {
                const { Icon, label, detail } = infoFor(key)
                const name = key.startsWith('file:') ? key.slice(5) : detail ?? label
                return (
                  <button type="button" role="menuitemradio" className="ih-menu-item" key={key}
                    title={name} aria-checked={key === current} tabIndex={-1}
                    onClick={() => { showList(false); store.show(key); focusCurrent() }}>
                    <Icon size={15} /><bdi>{name}</bdi>{key === current && <Check size={14} />}
                  </button>
                )
              })}
            </div>
          )}
          <button
            type="button"
            className="neo-icon neo-add-tab"
            aria-label="新增分頁"
            title="新增分頁"
            onClick={() => store.newTab()}
          >
            <Plus size={16} />
          </button>
          {toggleExpanded && <button type="button" className="neo-icon neo-pane-expand"
            aria-label={uiText(expanded ? '回到並排檢視' : '展開閱讀區')}
            title={uiText(expanded ? '回到並排檢視' : '展開閱讀區')} aria-pressed={expanded}
            onClick={toggleExpanded}>
            {expanded ? <Minimize size={15} /> : <Maximize size={15} />}
          </button>}
          <button
            type="button"
            className="neo-icon"
            aria-label="收合右側欄"
            title="收合右側欄"
            onClick={() => {
              store.hide()
              returnFocus()
            }}
          >
            <PanelRightClose size={16} />
          </button>
        </div>
        <section
          key={filePanel ? 'file-view' : current}
          className="neo-tool-tab-body"
          id={prefix + '-panel'}
          role="tabpanel"
          aria-labelledby={prefix + '-tab-' + selected}
        >
          {tabError && <p role="alert">{tabError}</p>}
          {current.startsWith('new:') && (
            <PanelLaunchers
              tabs={tabs}
              choose={(kind) => launch(kind, current)}
              recent={store.recent()}
              turnPath={store.turnPath}
              reopen={(key) => reopen(key, current)}
            />
          )}
          {current.startsWith('terminal:') && (
            <ManualTerminal
              bridge={bridge}
              sessionId={view.sessionId}
              id={current.slice(9)}
              restart={() => launch('terminal', current)}
            />
          )}
          {current.startsWith('browser:') && (
            <ManualBrowser
              key={current + ':' + (view.birth ?? '')}
              memory={store.readerState?.(current, view.birth)}
              bridge={bridge}
              sessionId={view.sessionId}
              id={current.slice(8)}
              openLink={openLink}
              onTabAction={guestAction}
              workspace={workspace}
              openDocument={(path, location) => store.openFile(path, undefined, true, { location })}
              chooseDocument={chooseDocument}
              returnToChat={returnToChat}
              covered={covered}
            />
          )}
          {filePanel && (
            <WorkspaceFileBrowser
              store={store}
              memory={store.readerState?.(current, view.birth)}
              chooseDocument={chooseDocument}
              fileActions={fileActions}
              openLink={openLink}
              openExternal={openExternal}
              openDocument={(path, location) => store.openFile(path, undefined, true, { location })}
              live={view.fileSourceKind === 'workspace'}
              bridge={bridge}
              sessionId={view.sessionId}
              workspace={workspace}
              path={current.startsWith('file:') ? current.slice(5) : undefined}
              selection={store.fileSelection(current)}
              query={browseQuery}
              setQuery={setBrowseQuery}
              choose={chooseFile}
              showJob={(id) => store.show('job:' + id)}
              showLanguage={() => store.show('language')}
            />
          )}
          {current.startsWith('source:') && (
            <RecordedSources
              bridge={bridge}
              sessionId={view.sessionId}
              tab={current}
              store={store}
              openCurrent={(path) => chooseFile(path, undefined, true)}
            />
          )}
          {current.startsWith('turn:') && <TurnReviewPanel tab={current} />}
          {current.startsWith('aside:') && (renderSide?.(current) ?? (
            <SideQuestionPage key={current} page={current} store={store} bridge={bridge}
              choices={choices} parentModel={view.live?.selection ?? modelChoice} refreshModels={refreshModels}
              view={view} chat={chats?.find(row => row.key === current)} disabled={modeBusy || covered} />
          ))}
          {current.startsWith('agent:') && (
            <SubagentPage key={current} bridge={bridge} view={view} data={teamData}
              agents={agents} page={current} store={store} choices={choices} />
          )}
          {current === 'changes' && (
            <ReviewPanel
              bridge={bridge}
              openFile={(path) => chooseFile(path, undefined, true)}
              openTerminal={() => launch('terminal', current)}
              workspace={workspace}
              view={view}
              modeBusy={modeBusy}
              setMode={setMode}
              inspectJob={(id) => store.show('job:' + id)}
            />
          )}
          {current.startsWith('shell:') && (
            <LocalCommandPage key={current} tab={current} commands={commands} bridge={bridge} view={view} covered={covered} />
          )}
          {current === 'jobs' && (
            <div className="neo-side-content">
              {view.proposal && (
                <IsolatedShell
                  key={'shell:' + view.sessionId}
                  bridge={bridge}
                  sessionId={view.sessionId}
                  showJob={(id) => store.show('job:' + id)}
                />
              )}
              {view.proposal && (
                <ProjectTests
                  key={view.sessionId}
                  sandboxFocus={sandboxFocus}
                  bridge={bridge}
                  view={view}
                  openJob={(id) => store.show('job:' + id)}
                />
              )}
              {!!commands.length && <div className="neo-local-command-list" aria-label={uiText('背景命令')}>
                <LocalCommandRows commands={commands} birth={view.birth} show={key => store.show(key)}
                  bridge={bridge} view={view} visible={!covered} />
              </div>}
              {(!!view.jobs?.length || !commands.length) && (
                <BackgroundJobs jobs={view.jobs ?? []} inspect={(id) => store.show('job:' + id)} cancel={cancelJob} />
              )}
            </div>
          )}
          {current.startsWith('job:') && (
            <JobReceipt
              key={current}
              bridge={bridge}
              view={view}
              jobId={current.slice(4)}
              showReceipt={(id) => store.show('job:' + id)}
              choose={chooseFile}
            />
          )}
          {current === 'todos' && (
            <div className="neo-side-content">
              <SessionTodos key={view.sessionId} bridge={bridge} view={view} />
            </div>
          )}
          {current === 'instructions' && (
            <ProjectInstructions key={view.sessionId} bridge={bridge} view={view} />
          )}
          {current === 'skills' && (
            <ProjectSkills key={view.sessionId} bridge={bridge} sessionId={view.sessionId} />
          )}
          {current === 'notes' && (
            <WorkspaceNotes key={view.sessionId} bridge={bridge} sessionId={view.sessionId} />
          )}
          {current === 'relations' && (
            <SessionRelations
              key={view.sessionId + '/' + view.birth}
              bridge={bridge}
              view={view}
              navigate={navigateRelated}
            />
          )}
          {current === 'model-work' && (
            <ModelWork
              workShortcut={workShortcut}
              showRelations={() => store.show('relations')}
              key={view.sessionId}
              bridge={bridge}
              view={view}
              scope={sessionScope}
              choice={modelChoice}
              stop={cancelJob}
              showReceipt={(id) => store.show('job:' + id)}
            />
          )}
          {(current === 'services' || current === 'language') && (
            <LocalServices
              kind={current === 'language' ? 'lsp' : 'mcp'}
              manageServices={() => manageServices(current === 'language' ? 'language' : 'mcp')}
              key={view.sessionId}
              bridge={bridge}
              view={view}
              openLocation={(hit) => chooseFile(hit.path, undefined, true, hit)}
              showJob={(id) => store.show('job:' + id)}
            />
          )}
          {(current === 'outputs' || current.startsWith('output:')) && (
            <RecordedOutputs
              key={
                current +
                '/' +
                view.sessionId +
                '/' +
                view.birth +
                '/' +
                (current === 'outputs' ? (outputFocus?.stamp ?? '') : '')
              }
              bridge={bridge}
              view={view}
              initialRef={current.startsWith('output:') ? current.slice(7) : undefined}
              inputId={
                current === 'outputs' && outputFocus?.sessionId === view.sessionId
                  ? outputFocus.inputId
                  : undefined
              }
            />
          )}
          {current === 'context' && (
            <div className="neo-side-content neo-session-context">
              {!!teamData?.members.length && teamData.birth === view.birth && teamData.sessionId === view.sessionId &&
                <TeamUsage key={view.birth} bridge={bridge} view={view} members={teamData.members} />}
              <dl className="neo-session-stats">
                {[
                  ['工作階段', view.title || view.sessionId],
                  ['已受理輸入', view.inputCount],
                  ['提供者設定', recordedProviderText(view.lastSelection, choices, uiText('ChatGPT 訂閱'))],
                  ['最近選用模型', view.lastSelection?.model],
                  ['已完成回合', view.completedCount],
                  ['最新紀錄', view.headRevision],
                  ['檔案來源', view.fileSourceKind === 'proposal' ? 'Git 提案' : '工作區'],
                  ['模型輸入上界', view.modelSize?.measurement?.inputCeilingTokens?.toLocaleString()],
                  [
                    '快取命中率',
                    view.usage?.cacheHitRate != null
                      ? (view.usage.cacheHitRate * 100).toFixed(1) + '%'
                      : '未能計算',
                  ],
                  [
                    '計入命中率的讀取／輸入 token',
                    view.usage?.comparableInputTokens != null && view.usage?.comparableCacheReadTokens != null
                      ? view.usage.comparableCacheReadTokens.toLocaleString() +
                        ' / ' +
                        view.usage.comparableInputTokens.toLocaleString()
                      : '未回報',
                  ],
                  ['快取讀取 token', view.usage?.cacheReadTokens?.toLocaleString() ?? '未回報'],
                  ['快取寫入 token', view.usage?.cacheWriteTokens?.toLocaleString() ?? '未回報'],
                  [
                    '可核對的模型嘗試',
                    view.usage?.attempts
                      ? view.usage.comparableAttempts + ' / ' + view.usage.attempts
                      : '尚無收據',
                  ],
                  ...(view.usage?.invalidAttempts ? [['計數矛盾的嘗試', view.usage.invalidAttempts]] : []),
                ].map(([label, value]) => (
                  <div key={label}>
                    <dt>{label}</dt>
                    <dd>{value ?? '—'}</dd>
                  </div>
                ))}
              </dl>
              <button type="button" className="neo-action" onClick={() => store.show('outputs')}>
                查看已保存的工具輸出
              </button>
              {context}
              <ActiveTurnEvidence
                bridge={bridge}
                view={view}
                key={view.sessionId + '/' + (view.lastReading?.inputId ?? '')}
              />
              {view.presentationIssue && <small role="status">{view.presentationIssue}</small>}
              <button type="button" className="neo-action" onClick={() => store.show('instructions')}>
                查看生效的指令來源
              </button>
              {view.usageIssue && <p role="status">用量收據無法核對 · {view.usageIssue}</p>}
              {!view.historyWindow && !view.modelSize && !view.usage?.attempts && (
                <p>這次開啟尚未觀測到模型請求的用量。</p>
              )}
            </div>
          )}
        </section>
      </aside>
      {tabMenu && <RowMenu menu={tabMenu} dismiss={() => setTabMenu(null)} />}
    </>
  )
}
