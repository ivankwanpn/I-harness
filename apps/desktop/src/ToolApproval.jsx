import { uiText } from './ui-language.mjs'
import { roles } from './team-labels.mjs'
import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChangePreview, fileAction, TodoPreview, UnavailablePreview } from './ApprovalPreview.jsx'
import { RenameWarnings } from './RenameWarnings.jsx'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, FileText, Hand, MessagesSquare, Shield, ShieldAlert, ShieldCheck, ShieldQuestion } from 'lucide-react'
import { isApprovalPolicy } from '@ih-neo/core'
import { listenForegroundEscape } from '../build/retained.mjs'
import { preferenceKey, savedApproval, loggedApproval, rememberedPolicy } from './workspace-preferences.mjs'

const choices = {
  'ask-changes': {
    label: '要求核准',
    summary: '改檔或執行指令前先問我',
    description: '讀取專案、更新進度免問。改檔或執行指令前會先問你。',
    Icon: Hand,
  },
  delegate: {
    label: '代我核准',
    summary: '由 AI 代審，必要時再問我',
    description: 'AI 只審查需要額外核准的操作，必要時會問你。',
    Icon: ShieldCheck,
  },
  'full-access': {
    label: '完整存取權',
    summary: '可直接改檔、連網及執行指令',
    description: '改檔、執行指令與控制電腦免逐次核准。應用程式、滑鼠和鍵盤仍須另行授權。',
    Icon: ShieldAlert,
  },
}

// A legacy policy stays in force until a user picks a replacement. Do not
// check a different option or write back a new preference just to show it.
export function approvalDisplay(value, restorePending = false) {
  if (restorePending) return { label: '完整存取權 · 待驗證', Icon: ShieldQuestion }
  return choices[value] ?? {
    label: '核准模式',
    description: value === 'ask-all'
      ? '此會話沿用逐次核准，讀取專案時也會詢問。'
      : '此會話只允許先前授權的操作。',
    Icon: Shield,
    legacy: true,
  }
}

/**
 * The mode in force for this window. A remembered full-access choice is only a
 * preference until native confirmation grants it; scope labels must not claim
 * it while this window has no active grant.
 */
export function activeApprovalPolicy(selected, fullAccessActive, workspaceEdits = false) {
  if (selected !== 'full-access' || fullAccessActive) return selected
  return workspaceEdits ? 'ask-changes' : 'scoped'
}
export function useApprovalPolicy(info, id, workspaceEdits = false, remembered) {
  const key = info && id && preferenceKey(info.sessionScope, 'approval', id)
  const logged = loggedApproval(remembered)
  const loggedSnapshot = logged ? JSON.stringify([logged.policy, logged.at]) : ''
  const [, render] = useState(0)
  // Choices whose preference write failed stay active in this window. Entries
  // are scoped to one conversation and remember which stored value and session
  // log snapshot they were made against, so key, log or external storage
  // changes supersede them instead of resurrecting an old selection.
  const [choices, setChoices] = useState(() => new Map())
  useEffect(() => {
    const change = (e) => {
      if (e.key !== key && e.key !== null) return
      if (e.key === null) setChoices((previous) => (previous.size ? new Map() : previous))
      else
        setChoices((previous) => {
          if (!previous.has(key)) return previous
          const next = new Map(previous)
          next.delete(key)
          return next
        })
      render((n) => n + 1)
    }
    window.addEventListener('storage', change)
    return () => window.removeEventListener('storage', change)
  }, [key])
  // Once the conversation's recorded policy moves to another snapshot, drop
  // its window-local fallback so returning to an older snapshot (S -> T -> S)
  // cannot resurrect a selection superseded by the log. Keep the same map when
  // nothing is stale so this effect never causes an update loop.
  useEffect(() => {
    if (!key) return
    setChoices((previous) => {
      const entry = previous.get(key)
      if (!entry || entry.logged === loggedSnapshot) return previous
      const next = new Map(previous)
      next.delete(key)
      return next
    })
  }, [key, loggedSnapshot])
  // Restore the last mode chosen in this conversation: an explicit choice made
  // here (saved with its time, or kept in memory when storage rejected it),
  // else the last mode the session log recorded, else the default for this kind
  // of conversation.
  let stored
  if (key) {
    try {
      stored = localStorage.getItem(key)
    } catch {
      /* The in-memory choice, recorded policy and default still apply. */
    }
  }
  const chosen = key ? choices.get(key) : undefined
  const storageUnchanged =
    chosen &&
    (chosen.written !== null
      ? stored === chosen.written
      : stored === undefined || stored === chosen.baseline)
  const memory =
    chosen && chosen.logged === loggedSnapshot && storageUnchanged
      ? { policy: chosen.policy, at: chosen.at }
      : undefined
  const policy = rememberedPolicy(memory ?? savedApproval(stored), logged, workspaceEdits)
  return [
    policy,
    (value) => {
      if (!key || !isApprovalPolicy(value)) throw Error('請選擇有效的核準方式。')
      // This preference cannot authorize a tool. Native consent is checked
      // independently by the main process, including on restart.
      // If storage is full or disabled, the choice remains a window-local
      // preference until the key, session log or stored value changes.
      const at = Date.now()
      const raw = JSON.stringify({ policy: value, at })
      let written = null
      try {
        localStorage.setItem(key, raw)
        written = raw
      } catch {
        /* Keep the chosen mode active in memory for this window. */
      }
      const baseline = stored === undefined ? null : stored
      setChoices((previous) =>
        new Map(previous).set(key, { policy: value, at, logged: loggedSnapshot, written, baseline }),
      )
    },
  ]
}

export function ApprovalSelect({
  value, choose, disabled, compact = false, fullAccess = false, restorePending = false, manage,
}) {
  const id = useId()
  const trigger = useRef(null)
  const panel = useRef(null)
  const [initialFocus, open] = useState(null)
  const visible = Boolean(initialFocus && !disabled)
  const { label, description, Icon: ModeIcon, legacy } = approvalDisplay(value, restorePending)
  const checked = restorePending ? null : value
  const note = restorePending ? label : legacy ? description : null
  const accessibleLabel = '核準模式 · ' + (note ?? label)
  useLayoutEffect(() => {
    if (!visible) {
      if (disabled) open(null)
      return
    }
    const anchor = trigger.current
    const menu = panel.current
    function position() {
      const rect = anchor.getBoundingClientRect()
      if (!rect.width || !rect.height) {
        open(null)
        return
      }
      const above = rect.top - 20
      const below = window.innerHeight - rect.bottom - 20
      const upwards = above >= menu.scrollHeight || above >= below
      menu.style.left = Math.max(12, Math.min(rect.left, window.innerWidth - menu.offsetWidth - 12)) + 'px'
      menu.style.bottom = upwards ? window.innerHeight - rect.top + 8 + 'px' : 'auto'
      menu.style.top = upwards ? 'auto' : rect.bottom + 8 + 'px'
      menu.style.maxHeight = Math.max(0, upwards ? above : below) + 'px'
    }
    position()
    const options = menu.querySelectorAll('[role="menuitemradio"]:not(:disabled)')
    const selected = menu.querySelector('[aria-checked="true"]:not(:disabled)') ?? options[0]
    const focused =
      initialFocus === 'first' ? options[0] : initialFocus === 'last' ? options[options.length - 1] : selected
    focused?.focus({ preventScroll: true })
    focused?.scrollIntoView({ block: 'nearest' })
    const outside = (e) => {
      if (!anchor.contains(e.target) && !menu.contains(e.target)) open(null)
    }
    const closeToAnchor = () => {
      open(null)
      anchor.focus({ preventScroll: true })
    }
    const escape = listenForegroundEscape(menu, closeToAnchor, undefined, closeToAnchor)
    const resize = new ResizeObserver(position)
    resize.observe(anchor)
    resize.observe(anchor.parentElement)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    document.addEventListener('pointerdown', outside)
    document.addEventListener('focusin', outside)
    return () => {
      escape()
      resize.disconnect()
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('focusin', outside)
    }
  }, [visible, initialFocus, disabled, fullAccess, checked])
  const control = (
    <>
      <button
        ref={trigger}
        type="button"
        className="composer-approval-trigger"
        data-full-access={checked === 'full-access' || undefined}
        data-full-access-pending={restorePending || undefined}
        title={accessibleLabel}
        aria-label={accessibleLabel}
        aria-haspopup="menu"
        aria-expanded={visible}
        aria-controls={visible ? id : undefined}
        disabled={disabled}
        onClick={() => open(visible ? null : 'selected')}
        onKeyDown={(e) => {
          if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
          e.preventDefault()
          open(e.key === 'ArrowDown' ? 'first' : 'last')
        }}
      >
        <ModeIcon size={16} aria-hidden="true" />
        <span>{label}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </button>
      {visible &&
        createPortal(
          <div
            id={id}
            ref={panel}
            role="menu"
            aria-label="核準模式"
            aria-describedby={note ? id + '-note' : undefined}
            className="composer-approval-menu ih-menu-surface"
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key))
                return
              e.preventDefault()
              const items = [
                ...e.currentTarget.querySelectorAll(
                  '[role="menuitemradio"]:not(:disabled), [role="menuitem"]:not(:disabled)',
                ),
              ]
              const i = items.indexOf(document.activeElement)
              const next = { Home: 0, End: items.length - 1, ArrowDown: i + 1, ArrowUp: i - 1 }[e.key]
              items[(next + items.length) % items.length].focus()
            }}
          >
            <p className="composer-approval-heading">如何核准操作？</p>
            {note && <p id={id + '-note'} className="composer-approval-note">{note}</p>}
            {Object.entries(choices).map(([mode, { label: name, description, summary, Icon }]) => (
              <button
                type="button"
                key={mode}
                role="menuitemradio"
                tabIndex={-1}
                aria-checked={mode === checked}
                data-full-access={mode === 'full-access' || undefined}
                disabled={mode === 'full-access' && !fullAccess}
                aria-label={name}
                aria-describedby={id + '-' + mode}
                className="ih-menu-item composer-approval-option"
                onClick={() => {
                  choose(mode)
                  open(null)
                  trigger.current?.focus({ preventScroll: true })
                }}
              >
                <Icon size={16} aria-hidden="true" />
                <span>
                  <strong>{name}</strong>
                  <small aria-hidden="true">
                    {mode === 'full-access' && !fullAccess ? '這個會話無法啟用完整存取權。' : summary}
                  </small>
                  <span id={id + '-' + mode} hidden>
                    {mode === 'full-access' && !fullAccess
                      ? '這個會話無法啟用完整存取權。'
                      : description}
                  </span>
                </span>
                {mode === checked && <Check size={15} aria-hidden="true" />}
              </button>
            ))}
            {manage && (
              <button
                className="ih-menu-item composer-approval-manage"
                type="button"
                role="menuitem"
                tabIndex={-1}
                onClick={() => {
                  open(null)
                  trigger.current?.focus({ preventScroll: true })
                  manage()
                }}
              >
                會話權限
              </button>
            )}
          </div>,
          document.body,
        )}
    </>
  )
  return compact ? (
    control
  ) : (
    <div className="neo-setting-row">
      <span>後續訊息的核準模式</span>
      {control}
    </div>
  )
}
function RepeatApproval({ busy, choose }) {
  const [open, set] = useState(false),
    anchor = useRef(null),
    panel = useRef(null),
    id = useId()
  useLayoutEffect(() => {
    if (!open) return
    const a = anchor.current,
      p = panel.current
    const position = () => {
      const r = a.getBoundingClientRect()
      p.style.left = Math.max(8, Math.min(innerWidth - p.offsetWidth - 8, r.right - p.offsetWidth)) + 'px'
      const up = r.top >= innerHeight - r.bottom
      p.style.maxHeight = Math.max(0, (up ? r.top : innerHeight - r.bottom) - 14) + 'px'
      p.style.top = (up ? r.top - p.offsetHeight - 6 : r.bottom + 6) + 'px'
    }
    position()
    p.querySelector('button')?.focus()
    const away = (e) => {
      if (!p.contains(e.target) && !a.contains(e.target)) set(false)
    }
    document.addEventListener('pointerdown', away)
    window.addEventListener('resize', position)
    window.addEventListener('scroll', position, true)
    return () => {
      document.removeEventListener('pointerdown', away)
      window.removeEventListener('resize', position)
      window.removeEventListener('scroll', position, true)
    }
  }, [open])
  return (
    <>
      <button
        ref={anchor}
        type="button"
        className="neo-repeat-trigger"
        aria-label="更多允許選項"
        aria-expanded={open}
        aria-haspopup="menu"
        aria-controls={open ? id : undefined}
        disabled={busy}
        onClick={() => set((v) => !v)}
      >
        <ChevronDown size={14} />
      </button>
      {open &&
        createPortal(
          <div
            role="menu"
            aria-label="允許範圍"
            ref={panel}
            id={id}
            className="ih-menu-surface neo-permission-options"
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                e.preventDefault()
                set(false)
                aFocus()
              } else if (e.key === 'Tab') {
                set(false)
                aFocus()
              } else if (['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) {
                e.preventDefault()
                const items = [...panel.current.querySelectorAll('button')],
                  i = items.indexOf(document.activeElement)
                items[
                  e.key === 'Home'
                    ? 0
                    : e.key === 'End'
                      ? items.length - 1
                      : (i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
                ]?.focus()
              }
            }}
          >
            <small>限本視窗、同一會話與相同請求</small>
            <button
              type="button"
              role="menuitem"
              className="ih-menu-item"
              onClick={() => {
                set(false)
                choose('session')
              }}
            >
              <MessagesSquare size={15} aria-hidden="true" />
              此會話持續允許相同操作
            </button>
            <small>可從輸入框的核准選單進入「會話權限」撤回。</small>
          </div>,
          document.body,
        )}
    </>
  )
  function aFocus() {
    anchor.current?.focus()
  }
}

const CONTROL_TEXT_LIMIT = 160
const CONTROL_HANDLE_LIMIT = 96
function truncateControlValue(value, limit = CONTROL_TEXT_LIMIT) {
  let text
  if (typeof value === 'string') text = JSON.stringify(value)
  else {
    try {
      text = JSON.stringify(value) ?? String(value)
    } catch {
      text = String(value)
    }
  }
  const chars = [...text]
  return chars.length > limit ? chars.slice(0, limit).join('') + '…（已截斷）' : text
}
function controlHandle(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined
  const chars = [...value]
  return chars.length > CONTROL_HANDLE_LIMIT
    ? chars.slice(0, CONTROL_HANDLE_LIMIT).join('') + '…'
    : value
}
function boundedControlTree(value, depth = 0) {
  if (typeof value === 'string') {
    const chars = [...value]
    return chars.length > CONTROL_TEXT_LIMIT
      ? chars.slice(0, CONTROL_TEXT_LIMIT).join('') + '…（已截斷）'
      : value
  }
  if (depth >= 4 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => boundedControlTree(item, depth + 1))
  const bounded = {}
  for (const [key, item] of Object.entries(value)) bounded[key] = boundedControlTree(item, depth + 1)
  return bounded
}
function describeControlTarget(target) {
  if (typeof target === 'string' && target) return target
  if (!target || typeof target !== 'object' || Array.isArray(target)) return undefined
  const parts = []
  if (typeof target.elementId === 'string') parts.push('elementId ' + target.elementId)
  if (typeof target.x === 'number' && typeof target.y === 'number')
    parts.push(`座標 (${target.x}, ${target.y})` + (target.relative === true ? '（相對 0..999）' : ''))
  return parts.length ? parts.join(' · ') : undefined
}
function controlTarget(args) {
  const parts = []
  const target = describeControlTarget(args.target)
  if (target) parts.push(target)
  const from = describeControlTarget(args.from)
  if (from) parts.push('起點 ' + from)
  const to = describeControlTarget(args.to)
  if (to) parts.push('終點 ' + to)
  if (typeof args.elementId === 'string' && args.elementId) parts.push('elementId ' + args.elementId)
  if (typeof args.x === 'number' && typeof args.y === 'number' && !parts.some((part) => part.includes('座標')))
    parts.push(`座標 (${args.x}, ${args.y})`)
  if (args.delta && typeof args.delta === 'object' && !Array.isArray(args.delta))
    parts.push(`位移 (${String(args.delta.x ?? 0)}, ${String(args.delta.y ?? 0)})`)
  return parts.length ? parts.join(' · ') : undefined
}
function controlKeys(args) {
  const modifiers = Array.isArray(args.modifiers)
    ? args.modifiers.filter((value) => typeof value === 'string')
    : []
  let chord
  if (typeof args.key === 'string') chord = args.key
  else if (Array.isArray(args.keys))
    chord = args.keys.filter((value) => typeof value === 'string').join(' + ')
  else if (typeof args.keys === 'string') chord = args.keys
  if (!chord && !modifiers.length) return undefined
  return [...modifiers, ...(chord ? [chord] : [])].join(' + ')
}
function commandDeadline(ms) {
  if (!Number.isSafeInteger(ms) || ms < 100 || ms > 600000) return '逾時設定無效'
  return ms % 60000 === 0
    ? uiText('逾時：{count} 分鐘', { count: ms / 60000 })
    : uiText('逾時：{count} 秒', { count: ms / 1000 })
}

export function ApprovalRequest({ item, project, decide, openPreview }) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const inFlight = useRef(false)
  const respond = async (decision, repeat = 'once') => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError('')
    try {
      await decide(item.token, decision, repeat)
    } catch (e) {
      inFlight.current = false
      setError(e.message)
      setBusy(false)
    }
  }
  const args = useMemo(() => {
    try {
      const value = JSON.parse(item.argumentsJson)
      if (value && typeof value === 'object' && !Array.isArray(value)) return value
    } catch {
      // Keep the original request and both decisions available even without a preview.
    }
    return {}
  }, [item.argumentsJson])
  const work = item.source.modelWork,
    service = item.source.service,
    files = work?.files?.map((f) => f.path) ?? []
  const action = fileAction(item.tool)
  const todo = item.tool === 'todo_write'
  const command = item.tool === 'run_command'
  const targets = files.length ? files : !action && !todo && typeof args.path === 'string' ? [args.path] : []
  const known = {
    subagent: '允許啟動子代理嗎？',
    send_message: '允許傳送訊息給子代理嗎？',
    interrupt_agent: '允許中斷子代理的工作嗎？',
    team_task_create: '允許建立共享任務嗎？',
    team_task_update: '允許更新共享任務嗎？',
    run_code: '允許執行這段 PTC 程式嗎？',
    web_search: '允許搜尋網頁嗎？',
    web_fetch: '允許讀取這個網址嗎？',
    create_workspace_file: '允許在工作區建立檔案嗎？',
    edit_workspace_file: '允許直接修改工作區檔案嗎？',
    create_source_workspace_file: '允許在工作區建立檔案嗎？',
    edit_source_workspace_file: '允許直接修改工作區檔案嗎？',
    decide_role_model:
      args.decision === 'keep' ? '允許主代理保留目前工作嗎？' : '允許主代理在確認停止後改派這項工作嗎？',
    todo_write: '允許更新此會話的待辦清單嗎？',
    create_file: '允許在 Git 提案中建立檔案嗎？',
    create_source_file: '允許在 Git 提案中建立檔案嗎？',
    edit_file: '允許修改這份 Git 提案嗎？',
    edit_source_file: '允許修改這份 Git 提案嗎？',
    apply_source_patch: '允許修改這份 Git 提案嗎？',
    apply_patch: '允許修改這份 Git 提案嗎？',
    apply_symbol_rename: '允許套用這份符號重新命名預覽嗎？',
    start_tests: '允許執行提案的測試嗎？',
    start_project_tests: '允許以選定依賴執行專案測試嗎？',
    start_project_command: '允許執行隔離的專案指令嗎？',
    start_project_shell: '允許執行這條隔離指令嗎？',
    write_project_input: '允許把這筆輸入送進原程序嗎？',
    read_official_docs: '允許讀取這篇公開文件嗎？',
    list_mcp_resources: '允許列出這個服務的資源嗎？',
    read_mcp_resource: '允許把所選資源交給模型嗎？',
    start_typecheck: '允許執行型別檢查嗎？',
    cua_control: '允許模型控制這台電腦嗎？',
    run_command: '允許執行這條指令嗎？',
  }
  const onceOnly = command || item.tool === 'cua_control' || item.source.confirmEachCall || item.source.reevaluated
  const repeatable = Boolean(item.repeatable) && !onceOnly
  const commandTimeoutMs = args.timeoutMs ?? 120000
  const controlAction =
    typeof args.action === 'string'
      ? args.action
      : typeof args.type === 'string'
        ? args.type
        : undefined
  const controlAppHandle = controlHandle(args.appHandle)
  const controlWindowId = controlHandle(args.windowId)
  const controlTargetText = item.tool === 'cua_control' ? controlTarget(args) : undefined
  const controlKeysText = item.tool === 'cua_control' ? controlKeys(args) : undefined
  const brief = work?.kind === 'review' && typeof args.brief === 'string' ? args.brief : null
  const heading =
    work?.kind === 'team'
      ? '允許這次唯讀分工嗎？'
      : work?.kind === 'review'
        ? '允許把所選內容交給模型審閱嗎？'
        : work?.kind === 'summary'
          ? '允許把這段對話交給模型摘要嗎？'
          : service && item.tool === 'start_mcp_call'
            ? '允許呼叫 ' + service.label + ' 的工具嗎？'
            : (known[item.tool] ??
              { read: '允許這次讀取嗎？', write: '允許這次寫入嗎？', execute: '允許執行這項操作嗎？' }[
                item.effect
              ] ??
              '允許這次工具操作嗎？')
  const title = useId()
  return (
    <section className="neo-approval-request" aria-label="待核準操作" aria-describedby={title}>
      <header className="neo-permission-heading">
        <span className="neo-permission-icon">
          <ShieldAlert size={16} aria-hidden="true" />
        </span>
        <h3 id={title}>{heading}</h3>
        {action === 'patch' && <small><code>{item.tool}</code></small>}
        {project && <small className="neo-approval-project" title={project}>{project}</small>}
        {command && <small className="neo-command-time">{commandDeadline(commandTimeoutMs)}</small>}
      </header>
      {command && (
        <div className="neo-command-approval">
          {typeof args.command === 'string' && args.command.trim() ? (
            <pre className="neo-permission-command" dir="ltr" tabIndex={0} aria-label="系統 shell 指令">
              {args.command}
            </pre>
          ) : <UnavailablePreview />}
        </div>
      )}
      <div className="neo-permission-body" role="group" aria-labelledby={title} tabIndex={0}>
        {item.source.reevaluated && <p role="status">核准模式已變更，請重新核對這筆操作。</p>}
        {!todo && item.source.projectSource?.id && (
          <p className="neo-permission-brief">
            來源資料夾 · <bdi>{item.source.workspace}</bdi>
          </p>
        )}
        {work?.kind === 'team' ? (
          <div className="neo-team-approval">
            <p>各角色只會收到指定的任務、檔案及相依結果。每次模型請求可能計費。</p>
            <ol>
              {work.tasks.map((task) => (
                <li key={task.id}>
                  <b>{roles[task.role] ?? task.role}</b>
                  <small>
                    {[
                      task.selection.profile,
                      task.selection.model,
                      task.protocol,
                      task.selection.reasoningEffort,
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                  </small>
                  <div>{task.brief}</div>
                  {task.files.map((f) => (
                    <small key={f.path} title={f.version}>
                      {f.path} · {f.bytes.toLocaleString()} B · <code>{f.version?.slice(0, 12)}</code>
                    </small>
                  ))}
                  {task.dependsOn.length > 0 && (
                    <small>{uiText('接收 {names} 的結果', { names: task.dependsOn.join(' · ') })}</small>
                  )}
                </li>
              ))}
            </ol>
            <small>
              {uiText('完成後交回 {model} 整理，可能增加一次主會話請求。', {
                model: [work.profile, work.model].filter(Boolean).join(' · '),
              })}
            </small>
          </div>
        ) : work ? (
          <p>
            接收模型 <strong>{work.model}</strong>
            {work.profile && <span className="neo-permission-profile"> · {work.profile}</span>}
            {work.kind === 'summary' && (
              <>
                ，將傳送到指定切點的 <strong>{work.turnCount}</strong> 個完整回合。
              </>
            )}
            {work.kind === 'review' && (
              <>，將收到審閱說明{files.length ? '及以下 ' + files.length + ' 個檔案' : '，未附上檔案'}。</>
            )}
          </p>
        ) : command ? (
          <div className="neo-command-impact">
            <p><strong>不是沙箱。</strong>指令可用你的權限讀寫工作區外的檔案、使用網路。</p>
            <p>系統 shell · 工作目錄 <code dir="ltr">{item.source.workspace}</code></p>
          </div>
        ) : action ? (
          <ChangePreview action={action} args={args} />
        ) : todo ? (
          <TodoPreview todos={args.todos} />
        ) : item.tool === 'subagent' && typeof args.role === 'string' && typeof args.prompt === 'string' ? (
          <div className="neo-team-approval">
            <strong>{Object.hasOwn(roles, args.role) ? roles[args.role] : args.role}</strong>
            {typeof args.description === 'string' && <p>{args.description}</p>}
            <p className="neo-assignment-brief" dir="auto">{args.prompt}</p>
            <small>子代理會收到上述任務，依角色權限使用工作區工具，並消耗模型用量。</small>
          </div>
        ) : ['send_message', 'interrupt_agent'].includes(item.tool) && typeof args.target === 'string' ? (
          <div className="neo-team-approval">
            <strong>{args.target}</strong>
            {item.tool === 'send_message' && Object.hasOwn(args, 'newTask') && args.newTask === true && (
              <small>新工作：保留隊友身分與權限，不帶入先前工作對話。</small>
            )}
            {typeof args.message === 'string' && <p className="neo-assignment-brief" dir="auto">{args.message}</p>}
          </div>
        ) : ['team_task_create', 'team_task_update'].includes(item.tool) ? (
          <div className="neo-team-approval">
            <strong>{[args.taskId, args.action, args.title].filter((v) => typeof v === 'string').join(' · ')}</strong>
            {typeof args.details === 'string' && <p className="neo-assignment-brief" dir="auto">{args.details}</p>}
            <small>只更新目前會話的共享任務板。</small>
          </div>
        ) : item.tool === 'run_code' && typeof args.code === 'string' ? (
          <div className="neo-team-approval">
            {typeof args.description === 'string' && <p>{args.description}</p>}
            <pre className="neo-permission-command" tabIndex={0} dir="ltr">{args.code}</pre>
          </div>
        ) : item.tool === 'cua_control' ? (
          <div className="neo-control-approval">
            <p>
              這項操作會控制滑鼠、鍵盤或 UI Automation
              控制項，<strong>可以改動桌面上的前景應用程式，或把資料送出</strong>，不再只是唯讀觀察。
            </p>
            <p>應用程式、滑鼠和鍵盤仍須另行授權。</p>
            {typeof args.observeAfter?.query === 'string' && (
              <p>操作後會在同一個視窗查找控制項，並將相符的名稱與角色傳給模型。
                <code dir="auto">{truncateControlValue(args.observeAfter.query)}</code>
              </p>
            )}
            <dl className="neo-approval-source">
              <dt>動作</dt>
              <dd>
                <code>{controlAction ?? '未知動作'}</code>
              </dd>
              {controlAppHandle !== undefined && (
                <>
                  <dt>應用程式代碼</dt>
                  <dd>
                    <code>{controlAppHandle}</code>
                  </dd>
                </>
              )}
              {controlWindowId !== undefined && (
                <>
                  <dt>視窗代碼</dt>
                  <dd>
                    <code>{controlWindowId}</code>
                  </dd>
                </>
              )}
              {controlTargetText !== undefined && (
                <>
                  <dt>目標</dt>
                  <dd>
                    <code>{controlTargetText}</code>
                  </dd>
                </>
              )}
              {args.button !== undefined && (
                <>
                  <dt>滑鼠按鍵</dt>
                  <dd>
                    <code>
                      {String(args.button)}
                      {args.count !== undefined ? ' × ' + String(args.count) : ''}
                    </code>
                  </dd>
                </>
              )}
              {args.text !== undefined && (
                <>
                  <dt>輸入文字</dt>
                  <dd>
                    <code>{truncateControlValue(args.text)}</code>
                  </dd>
                </>
              )}
              {args.value !== undefined && (
                <>
                  <dt>輸入值</dt>
                  <dd>
                    <code>{truncateControlValue(args.value)}</code>
                  </dd>
                </>
              )}
              {controlKeysText !== undefined && (
                <>
                  <dt>按鍵／修飾鍵</dt>
                  <dd>
                    <code>{truncateControlValue(controlKeysText)}</code>
                  </dd>
                </>
              )}
              {args.holdMs !== undefined && (
                <>
                  <dt>按住時間</dt>
                  <dd>
                    <code>{String(args.holdMs)} 毫秒</code>
                  </dd>
                </>
              )}
              {typeof args.actionName === 'string' && (
                <>
                  <dt>UIA 動作名稱</dt>
                  <dd>
                    <code>{truncateControlValue(args.actionName)}</code>
                  </dd>
                </>
              )}
              {args.actionArguments !== undefined && (
                <>
                  <dt>UIA 動作參數</dt>
                  <dd>
                    <code>{truncateControlValue(args.actionArguments)}</code>
                  </dd>
                </>
              )}
              {typeof args.mode === 'string' && (
                <>
                  <dt>選取模式</dt>
                  <dd>
                    <code>{args.mode}</code>
                  </dd>
                </>
              )}
            </dl>
          </div>
        ) : item.tool === 'start_project_shell' ? (
          item.source.command?.digest ? (
            <div>
              <pre className="neo-permission-command">{item.source.command.command}</pre>
              <p>
                唯讀提案 {item.source.command.revision.slice(0, 10)} ·{' '}
                {item.source.command.target.distribution ?? 'Linux'} · 網路隔離 ·{' '}
                {item.source.command.interactive ? '允許後續逐筆核准輸入' : '標準輸入關閉'}
              </p>
              <small>
                Node {item.source.command.runtimeSha256.slice(0, 10)} ·{' '}
                {item.source.command.timeoutMs ? item.source.command.timeoutMs + ' 毫秒' : '無執行期限'}
              </small>
            </div>
          ) : (
            <p>{item.source.command?.issue ?? '無法核對執行範圍。'}</p>
          )
        ) : item.tool === 'write_project_input' ? (
          <div>
            <p>
              背景工作 {String(args.jobId ?? '').slice(0, 10)} · 程序 {String(args.runId ?? '').slice(0, 10)}
            </p>
            <pre className="neo-permission-command">{JSON.stringify(args.text)}</pre>
            {args.eof && <strong>送出後關閉標準輸入。</strong>}
          </div>
        ) : item.tool === 'start_project_command' ? (
          item.source.command?.digest ? (
            <p>
              在唯讀、離線的 Linux 副本執行 <code>node {item.source.command.entry}</code>。 Git{' '}
              {item.source.command.revision.slice(0, 10)} · Node{' '}
              {item.source.command.runtimeSha256.slice(0, 10)}
              {' · '}
              {item.source.command.timeoutMs
                ? item.source.command.timeoutMs + ' 毫秒'
                : '無執行期限，可從背景工作停止'}
            </p>
          ) : (
            <p>{item.source.command?.issue ?? '無法核對這次指令。'}</p>
          )
        ) : item.tool === 'web_search' ? (
          <>
            <p>查詢會傳送至 DeepSeek，可能產生費用。摘要與來源連結會交給模型。</p>
            <code>{item.source.searchEndpoint}</code>
            {item.source.webBilling && <p>計費連線 · <bdi>{item.source.webBilling === 'env' ? 'DEEPSEEK_API_KEY' : item.source.webBilling}</bdi></p>}
            <code className="neo-permission-command">{String(args.query ?? '')}</code>
          </>
        ) : item.tool === 'web_fetch' ? (
          <>
            <p>{item.source.fetchEndpoint === 'http'
              ? '由本機直接讀取此公開網頁，將頁面文字交給模型。'
              : '網址會傳送至 DeepSeek，可能產生費用。頁面文字會交給模型。'}</p>
            {item.source.webBilling && <p>計費連線 · <bdi>{item.source.webBilling === 'env' ? 'DEEPSEEK_API_KEY' : item.source.webBilling}</bdi></p>}
            <code className="neo-permission-command">{String(args.url ?? '')}</code>
          </>
        ) : item.tool === 'read_official_docs' ? (
          <p>
            只會連線到 <code>{String(args.url ?? '')}</code>。頁面文字會交給模型，查找字詞留在本機。
          </p>
        ) : item.tool === 'start_project_tests' ? (
          <p>
            在隔離副本執行 <strong>{args.packageDir}</strong> 的 <code>{args.script}</code>。Git{' '}
            <code>{String(args.revision ?? '').slice(0, 10)}</code> · 依賴{' '}
            <code>{String(args.dependencyId ?? '').slice(0, 12)}</code>。
            {item.source.testRuntime?.sha256 && (
              <>
                {' '}
                Linux {item.source.testRuntime.arch} · Node{' '}
                <code>{item.source.testRuntime.sha256.slice(0, 12)}</code>
              </>
            )}
            {item.source.testRuntime?.issue && (
              <span>尚未核對執行環境 · {item.source.testRuntime.issue}</span>
            )}
          </p>
        ) : service && ['read_mcp_resource', 'list_mcp_resources'].includes(item.tool) ? (
          <p>
            將由 <strong>{service.label}</strong> {service.tool}。
            {item.tool === 'read_mcp_resource'
              ? '文字內容會傳給這次對話的模型。二進位檔只提供大小與摘要。'
              : '資源名稱和描述資料會傳給這次對話的模型，這次不會讀取原文。'}
          </p>
        ) : service ? (
          <p>
            將由 <strong>{service.label}</strong> 執行 <code>{service.tool}</code>。
          </p>
        ) : (
          <p>
            工具 <code>{item.tool}</code>
            {typeof args.command === 'string' && (
              <code className="neo-permission-command">{args.command}</code>
            )}
          </p>
        )}
        {item.source.rename && (
          <div className="neo-rename-approval">
            {item.source.rename.unconfirmed ? (
              <p>這筆請求無法對上原預覽，請先重新核對。</p>
            ) : (
              <>
                <p>
                  <code>{item.source.rename.oldName}</code> → <code>{item.source.rename.newName}</code> ·{' '}
                  {item.source.rename.fileCount} 個提案檔案，共 {item.source.rename.total} 處。
                </p>
                <RenameWarnings receipt={item.source.rename} />
                {openPreview && (
                  <button
                    type="button"
                    className="neo-action"
                    onClick={() => openPreview(item.source.rename.id)}
                  >
                    查看原預覽
                  </button>
                )}
              </>
            )}
          </div>
        )}
        {item.source.review?.code ? (
          <p>
            {uiText('無法核對 {model} 的代審結果，請你決定。', { model: item.source.review.model })}{' '}
            <code>{item.source.review.code}</code>
          </p>
        ) : (
          item.source.review && (
            <p>
              代審模型 {item.source.review.model} 請你決定 · {item.source.review.reason}
            </p>
          )
        )}
        {!todo && item.source.workspaceEdits && (
          <p className="neo-permission-brief">
            {action === 'create'
              ? '直接在工作區建立檔案，不會覆寫既有檔案。'
              : '這次操作會直接寫入工作區。既有檔案的內容如有變動，修改將會停止。'}
          </p>
        )}
        {brief && <p className="neo-permission-brief">{brief}</p>}
        {targets.length > 0 && (
          <ul className="neo-permission-files" aria-label="操作涉及的檔案">
            {targets.map((name, i) => (
              <li key={i}>
                <FileText size={13} aria-hidden="true" />
                <span>{name}</span>
              </li>
            ))}
          </ul>
        )}
        {work?.kind === 'summary' && (
          <p>
            切點 <code>{work.through.inputId}</code>
          </p>
        )}
        <details className="neo-permission-detail">
          <summary>{command ? '執行細節與完整請求' : '查看完整請求'}</summary>
          {command && (
            <>
              <p>這條指令會以你目前的 Windows/POSIX 使用者帳戶執行，可以讀寫其他可存取的檔案並使用網路。工作區只是起始目錄，不是沙箱。</p>
              <p>標準輸入已關閉；逾時或停止時會嘗試終止整個程序樹，但不保證能終止惡意逃脫的子程序。</p>
              <p>核准只適用於這一次呼叫，授權不會被記住，也不能設定為永遠允許。</p>
            </>
          )}
          <dl className="neo-approval-source">
            <dt>工具</dt>
            <dd>{item.tool}</dd>
            {project && (
              <>
                <dt>專案</dt>
                <dd>{project}</dd>
              </>
            )}
            {!todo && (
              <>
                <dt>{command ? '工作目錄' : '工作區'}</dt>
                <dd>{item.source.workspace}</dd>
              </>
            )}
            {command && typeof commandTimeoutMs === 'number' && (
              <>
                <dt>逾時</dt>
                <dd>{commandTimeoutMs} 毫秒</dd>
              </>
            )}
            {action && typeof args.revision === 'string' && (
              <>
                <dt>提案版本</dt>
                <dd>{args.revision}</dd>
              </>
            )}
            {action && typeof args.version === 'string' && (
              <>
                <dt>檔案版本</dt>
                <dd>{args.version}</dd>
              </>
            )}
            {work && (
              <>
                <dt>模型路由</dt>
                <dd>
                  {work.model} · {work.profile ?? '直接連線'} · {work.protocol}
                </dd>
              </>
            )}
            {files.length > 0 && (
              <>
                <dt>檔案版本</dt>
                <dd>
                  {work.files.map((f, i) => (
                    <div key={i}>
                      {f.path} · {f.bytes} bytes · {f.version}
                    </div>
                  ))}
                </dd>
              </>
            )}
            {work?.kind === 'team' && work.tasks.some((task) => task.files.length) && (
              <>
                <dt>檔案版本</dt>
                <dd>
                  {work.tasks.map((task) =>
                    task.files.map((f) => (
                      <div key={task.id + ':' + f.path}>
                        {task.id} · {f.path} · {f.bytes} B · <code>{f.version}</code>
                      </div>
                    )),
                  )}
                </dd>
              </>
            )}
            {service && (
              <>
                <dt>{service.endpoint ? '連線端點' : '執行程式'}</dt>
                <dd>{service.endpoint ?? service.executable}</dd>
              </>
            )}
            {!todo && item.source.proposalRef && (
              <>
                <dt>會話提案</dt>
                <dd>{item.source.proposalRef}</dd>
              </>
            )}
          </dl>
          <pre aria-label="完整工具參數" tabIndex={0} dir="ltr">
            {item.tool === 'cua_control' ? truncateControlValue(boundedControlTree(args), 800) : item.argumentsJson}
          </pre>
        </details>
      </div>
      <footer>
        <small>
          {work
            ? '每次請求都可能產生模型費用。'
            : repeatable
              ? '展開可允許此會話持續使用相同操作。'
              : '只限本次操作。'}
        </small>
        <div>
          <button type="button" disabled={busy} onClick={() => respond('deny')}>
            拒絕
          </button>
          <span className="neo-split-allow">
            <button
              type="button"
              className="neo-permission-allow"
              disabled={busy}
              onClick={() => respond('allow')}
            >
              允許一次
            </button>
            {repeatable && <RepeatApproval busy={busy} choose={(n) => respond('allow', n)} />}
          </span>
        </div>
      </footer>
      {error && <small role="alert">{error}</small>}
    </section>
  )
}
