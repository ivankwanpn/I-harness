import { sideParent } from './side-session.mjs'
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Ellipsis, LoaderCircle, MessageCircleQuestion, MessageSquare, Monitor,
  Pin, ShieldAlert, X, SquarePen } from 'lucide-react'
import { createPortal } from 'react-dom'
import { folderLabel, projectHints } from './project-rows.mjs'
import { sessionActivity } from './project-activity.mjs'
import { preferenceKey } from './workspace-preferences.mjs'
import { uiText } from './ui-language.mjs'
import { conversationTarget } from './composer-references.mjs'
import { ComposerDrag } from './reference-gesture.mjs'

const identity = (f, s) => JSON.stringify([f.id, s.id, s.birth])
const hidden = (f, s) => s.birth && f.archived?.some((item) => item.id === s.id && item.birth === s.birth)
function savedTitles(folderId) {
  try {
    return JSON.parse(localStorage.getItem(preferenceKey(folderId, 'titles'))) ?? {}
  } catch {}
  return {}
}
export const titleFor = (names, id) =>
  (Object.hasOwn(names, id) && typeof names[id] === 'string' && names[id]) ||
  (id === 'main' ? '主對話' : /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(id) ? '新對話' : id)

const maxReads = 4
const changes = new Set([
  'input/admitted',
  'turn/end',
  'turn/stopped',
  'turn/failed',
  'turn/interrupted',
  'title/changed',
])

// A read returns a whole folder. Keep it across edits to the query and count
// superseded reads against the limit until their IPC requests actually settle.
function sessionReader(bridge, update, observedSessions) {
  const wanted = new Map(),
    pending = new Set()
  let active = 0
  async function read(folderId, ticket) {
    function put(value) {
      if (wanted.get(folderId) === ticket) update((old) => new Map(old).set(folderId, value))
    }
    try {
      const list = await bridge.request('navigation/sessions', { folderId })
      if (wanted.get(folderId) !== ticket) return
      observedSessions?.(folderId, list.sessions)
      const names = list.sessions.some((s) => !s.title) ? savedTitles(folderId) : {}
      put({ ...list, names })
    } catch (e) {
      put({ error: e?.message || '這次未取得會話紀錄' })
    } finally {
      active--
      drain()
    }
  }
  function drain() {
    while (active < maxReads && pending.size) {
      const id = pending.values().next().value
      pending.delete(id)
      active++
      void read(id, wanted.get(id))
    }
  }
  function queue(id) {
    wanted.set(id, Symbol())
    pending.add(id)
  }
  function sync(ids) {
    const keep = new Set(ids)
    for (const id of wanted.keys()) {
      if (keep.has(id)) continue
      wanted.delete(id)
      pending.delete(id)
    }
    const retained = new Set(wanted.keys())
    update((old) => (old.size ? new Map([...old].filter(([id]) => retained.has(id))) : old))
    for (const id of keep) if (!wanted.has(id)) queue(id)
    drain()
  }
  function retry(folders) {
    for (const { id } of folders) if (wanted.has(id)) queue(id)
    drain()
  }
  function subscribe() {
    const off = bridge.onEvent((e) => {
      if (e.type === 'navigation/activity' && wanted.has(e.folderId) && changes.has(e.event)) {
        queue(e.folderId)
        drain()
      }
    })
    return () => {
      wanted.clear()
      pending.clear()
      off()
    }
  }
  return { sync, retry, subscribe }
}

// The sidebar shares one reader across expanded projects and search results.
export function useSessionLists(bridge, folders, omit, observedSessions) {
  const ids = JSON.stringify(folders.filter((f) => f.id !== omit).map((f) => f.id))
  const [data, update] = useState(new Map())
  const reader = useMemo(() => sessionReader(bridge, update, observedSessions), [bridge, observedSessions])
  useEffect(reader.subscribe, [reader])
  useEffect(() => reader.sync(JSON.parse(ids)), [reader, ids])
  return { data, retry: reader.retry }
}

// Prefer a short public ID fragment at either end (UUIDs and named sessions
// often share different ends). Activity order and birth are not display IDs.
function sessionFragments(rows) {
  const ids = rows.map(row => row.s.id)
  const count = new Set(ids).size
  if (count === 1) return []
  const longest = ids.reduce((size, id) => Math.max(size, id.length), 0)
  for (let size = 4; size < longest; size++) {
    const prefixes = ids.map(id => id.slice(0, size))
    if (new Set(prefixes).size === count) return prefixes
    const suffixes = ids.map(id => id.slice(-size))
    if (new Set(suffixes).size === count) return suffixes
  }
  return ids
}

function distinguishSessions(rows) {
  for (const group of Map.groupBy(rows, row => row.name).values()) {
    if (group.length < 2) continue
    const folders = [...new Set(group.map(row => row.folder))]
    const sources = folders.map(folder => {
      // Reuse project disambiguation without exposing a user's home path.
      const parts = folder.path.split(/[\\/]/).filter(Boolean)
      const home = parts.findLastIndex(part => /^(users|home)$/i.test(part))
      const path = (home < 0 ? parts : parts.slice(home + 2)).join('/')
      return { id: folder.id, name: folderLabel(folder), primary: { path } }
    })
    const suffixes = projectHints(sources)
    const labels = new Map(sources.map(source => [source.id,
      folders.length === 1 ? '' : suffixes.get(source.id)?.split('/')[0] || source.name]))
    for (const [label, peers] of Map.groupBy(group, row => labels.get(row.folder.id))) {
      const ids = sessionFragments(peers)
      const byId = Map.groupBy(peers, row => row.s.id)
      peers.forEach((row, i) => {
        // Even the public ID may be identical across private home directories.
        const source = byId.get(row.s.id).length === 1 ? label : label + ' ' + (folders.indexOf(row.folder) + 1)
        row.hint = [source, ids[i] && '#' + ids[i]].filter(Boolean).join(' · ')
      })
    }
  }
}

export function sessionRows(project, data, { scope, local, unavailableSessions, label, order, query = '' }) {
  const rows = [],
    issues = []
  const matches = (value) => value.toLocaleLowerCase().includes(query)
  const all = !query || matches(project.name)
  let matched = all
  let loading = false
  for (const folder of project.folders) {
    const include = all || matches(folderLabel(folder)) || matches(folder.path)
    if (include) matched = true
    const active = folder.id === scope
    const catalog = active ? { sessions: local } : data.get(folder.id)
    if (!catalog) {
      loading = true
      continue
    }
    if (catalog.error) {
      issues.push({ folder, message: catalog.error })
      continue
    }
    if (catalog.unavailable)
      issues.push({
        folder,
        message: uiText('有 {count} 份會話紀錄暫時無法讀取。', { count: catalog.unavailable }),
      })
    for (const s of catalog.sessions) {
      if (hidden(folder, s) || sideParent(s.id)) continue
      const name = active ? label(s.id) : s.title || titleFor(catalog.names, s.id)
      if (!include && !matches(name)) continue
      const pinned =
        s.birth && folder.pinnedSessions?.some((item) => item.id === s.id && item.birth === s.birth)
      rows.push({ folder, s, active, name, ...(pinned && { pinned: true }) })
    }
  }
  distinguishSessions(rows)
  if (order === 'name') rows.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  else rows.sort((a, b) => (b.s.updatedAt ?? 0) - (a.s.updatedAt ?? 0))
  if (rows.some((r) => r.pinned)) rows.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned))
  return { rows, issues, loading, matched: matched || rows.length > 0 }
}

export function ProjectSessions(props) {
  const { nav, project, scope } = props
  const { data, retry } = useSessionLists(nav.bridge, project.folders, scope, nav.observedSessions)
  return (
    <SessionList {...props} list={sessionRows(project, data, props)} retry={() => retry(project.folders)} />
  )
}

export function SessionList({
  nav,
  project,
  current,
  choose,
  activity = nav.activity,
  approvals,
  query,
  close,
  list,
  retry,
  menu,
  running,
}) {
  const { rows, issues, loading } = list
  const drag = React.useContext(ComposerDrag)
  const [showAll, setShowAll] = useState(() => nav.tree.more?.has(project.id) ?? false)
  const items = rows.map((row) => {
    const { folder, s, active } = row
    const selected = active && s.id === current
    const state = activity?.status(folder.id, s.id, s.birth) ?? sessionActivity(nav.tree, folder.id, s.id, s.birth)
    const waiting = state.waiting ?? (active && approvals?.includes(s.id) ? 'approval/pending' : undefined)
    const hasDraft = !selected && !!nav.tree.drafts?.get(folder.id, s.id, s.birth)
    return { ...row, selected, waiting, unread: state.unread, hasDraft, running: state.running || (selected && running) }
  })
  // Always keep the current row and conversations needing attention within reach.
  const brief =
    menu && !query
      ? items.filter(
          (row, index) =>
            index < 6 || row.selected || row.pinned || row.waiting || row.running || row.unread || row.hasDraft,
        )
      : items
  const remaining = items.length - brief.length
  const visibleNames = remaining && !showAll ? Map.groupBy(brief, row => row.name) : null
  const fold = () => {
    const more = (nav.tree.more ??= new Set())
    if (showAll) more.delete(project.id)
    else more.add(project.id)
    setShowAll(!showAll)
  }
  return (
    <nav className="neo-nav-sessions" aria-label="會話">
      {(showAll ? items : brief).map((row) => {
        const { folder, s, active, name, pinned, selected, waiting, unread } = row
        const hint = visibleNames?.get(name).length === 1 ? undefined : row.hint
        const caption = hint ? name + ' · ' + hint : name
        const key = identity(folder, s)
        const available = menu && !!s.birth && !nav.opening
        const openMenu = available ? (e) => menu.sessionMenu(e, project, row, key) : undefined
        return (
          <div
            key={key}
            className="neo-session-row"
            onContextMenu={openMenu}
            data-menu-open={menu?.current === key || undefined}
          >
            <button
              type="button"
              disabled={nav.opening}
              data-folder-id={folder.id}
              data-session-id={s.id}
              onPointerDown={
                available && !selected && menu.references
                  ? (e) => drag?.(e, conversationTarget(row), row.name)
                  : undefined
              }
              aria-current={selected ? 'page' : undefined}
              title={project.folders.length > 1 ? caption + ' · ' + folder.path : caption}
              onClick={() => {
                close()
                if (active) choose(s.id)
                else void nav.pickConversation(folder, s.id)
              }}
            >
              {pinned ? (
                <Pin size={13} aria-label="已釘選" />
              ) : (
                <MessageSquare size={13} aria-hidden="true" />
              )}
              <span>{name}</span>
              {hint && <small className="neo-session-hint" dir="auto">{hint}</small>}
              {row.hasDraft && <SquarePen size={13} aria-label="有未送出的草稿" />}
              {waiting === 'approval/pending' && <ShieldAlert className="neo-session-wait" size={14} aria-label="待核準" />}
              {waiting === 'question/pending' && <MessageCircleQuestion className="neo-session-wait" size={14} aria-label="等待回答" />}
              {waiting === 'computer-use/pending' && <Monitor className="neo-session-wait" size={14} aria-label="等待電腦操作核准" />}
              {!waiting && row.running && <LoaderCircle className="neo-session-running" size={14} aria-label="執行中" />}
              {unread && <i className="neo-session-attention" data-state={unread} role="img" aria-label={uiText({
                'turn/end': '新回覆',
                'turn/failed': '回合失敗',
                'turn/stopped': '已停止',
                'turn/interrupted': '已中斷',
              }[unread])} />}
            </button>
            {available && (
              <button
                type="button"
                className="neo-icon neo-nav-more"
                aria-label={uiText('對話選項 {name}', { name: caption })}
                title="對話操作"
                aria-haspopup="menu"
                aria-expanded={menu.current === key}
                onClick={openMenu}
              >
                <Ellipsis size={15} />
              </button>
            )}
          </div>
        )
      })}
      {remaining > 0 && (
        <button type="button" className="neo-nav-more-rows" onClick={fold} aria-expanded={showAll}>
          {showAll ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
          {showAll ? '顯示較少' : uiText('再顯示 {count} 個對話', { count: remaining })}
        </button>
      )}
      {!query && loading && <small role="status">正在讀取會話…</small>}
      {!rows.length && !loading && !issues.length && !query && project.primary && (
        <button
          type="button"
          disabled={nav.opening}
          onClick={() => {
            close()
            nav.compose(project.primary)
          }}
        >
          <SquarePen size={13} />
          <span>開始對話</span>
        </button>
      )}
      {!query && !!issues.length && (
        <div role="alert" className="neo-nav-error">
          {issues[0].message}
          <button type="button" onClick={retry}>
            重新讀取
          </button>
        </div>
      )}
    </nav>
  )
}

export function ArchiveConversations({ nav, project, close, initiallyArchived = false, activity = nav.activity }) {
  const modal = useRef(null)
  const [archived, switchTab] = useState(initiallyArchived)
  const [selected, pick] = useState(new Set())
  const [busy, lock] = useState(false)
  const [error, issue] = useState('')
  const { data, retry } = useSessionLists(nav.bridge, project.folders, undefined, nav.observedSessions)
  const rows = [],
    errors = []
  let loading = false
  for (const f of project.folders) {
    const list = data.get(f.id)
    if (!list) {
      loading = true
      continue
    }
    if (list.error) {
      errors.push(list.error)
      continue
    }
    if (list.unavailable)
      errors.push(uiText('有 {count} 份會話紀錄暫時無法讀取。', { count: list.unavailable }))
    for (const s of list.sessions) {
      if (!s.birth || !!hidden(f, s) !== archived) continue
      const status = activity?.status(f.id, s.id, s.birth) ?? sessionActivity(nav.tree, f.id, s.id, s.birth)
      rows.push({ f, s, key: identity(f, s), name: s.title || titleFor(list.names, s.id),
        blocked: !archived && !!(status.running || status.waiting) })
    }
  }
  const available = rows.filter(r => !r.blocked)
  const selectedRows = available.filter((r) => selected.has(r.key))
  useLayoutEffect(() => {
    const m = modal.current
    if (m.showModal) m.showModal()
    else m.setAttribute('open', '')
    return () => m.close?.()
  }, [])
  async function submit() {
    if (!selectedRows.length || busy) return
    issue('')
    lock(true)
    try {
      await nav.edit({
        action: 'archive',
        project: project.single ? null : project.id,
        folderIds: project.folders.map((f) => f.id),
        sessions: selectedRows.map(({ f, s }) => ({ id: s.id, folderId: f.id, birth: s.birth })),
        archived: !archived,
      })
      pick(new Set())
    } catch (e) {
      issue(e.message)
    } finally {
      lock(false)
    }
  }
  return createPortal(
    <dialog
      ref={modal}
      className="neo-project-editor"
      aria-labelledby="archive-title"
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) close()
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') e.stopPropagation()
      }}
    >
      <header>
        <h2 id="archive-title">封存對話</h2>
        <button type="button" className="project-action" disabled={busy} aria-label="關閉" onClick={close}>
          <X size={17} />
        </button>
      </header>
      <div className="project-editor-body">
        <p>{project.name}</p>
        <div className="project-archive-tabs">
          <button
            aria-pressed={!archived}
            disabled={busy}
            onClick={() => {
              switchTab(false)
              pick(new Set())
            }}
          >
            對話
          </button>
          <button
            aria-pressed={archived}
            disabled={busy}
            onClick={() => {
              switchTab(true)
              pick(new Set())
            }}
          >
            已封存
          </button>
        </div>
        {loading && <p role="status">正在讀取會話…</p>}
        {!loading && !rows.length && !errors.length && (
          <p>{archived ? '尚無封存的對話。' : '沒有可封存的對話。'}</p>
        )}
        {rows.length > 0 && (
          <div className="project-sources">
            <label className="project-source">
              <input
                type="checkbox"
                disabled={busy || !available.length}
                checked={!!available.length && selectedRows.length === available.length}
                onChange={(e) => pick(new Set(e.target.checked ? available.map((r) => r.key) : []))}
              />
              全選
            </label>
            {rows.map(({ name, f, key, blocked }) => (
              <label key={key} title={blocked ? uiText('對話正在執行或等候回應，暫時無法封存。') : f.path} className="project-source">
                <input
                  type="checkbox"
                  disabled={busy || blocked}
                  checked={!blocked && selected.has(key)}
                  onChange={() => {
                    const next = new Set(selected)
                    if (!next.delete(key)) next.add(key)
                    pick(next)
                  }}
                />
                <span>{name}</span>
                <small>{folderLabel(f)}</small>
              </label>
            ))}
          </div>
        )}
        <p>封存只會從側欄隱藏對話，可從「已封存」還原。</p>
        {!!errors.length && (
          <p role="alert">
            {errors[0]}{' '}
            <button type="button" onClick={() => retry(project.folders)}>
              重新讀取
            </button>
          </p>
        )}
        {error && <p role="alert">{error}</p>}
      </div>
      <footer>
        <button
          type="button"
          className="project-primary"
          disabled={!selectedRows.length || busy || loading}
          onClick={submit}
        >
          {archived ? '還原對話' : '封存對話'}
        </button>
      </footer>
    </dialog>,
    document.body,
  )
}
