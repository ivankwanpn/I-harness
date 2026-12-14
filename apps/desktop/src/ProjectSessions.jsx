import React, { useEffect, useMemo, useRef, useState } from 'react'
import { MessageSquare, ShieldAlert, X, SquarePen } from 'lucide-react'
import { createPortal } from 'react-dom'
import { folderLabel } from './project-rows.mjs'
import { preferenceKey } from './workspace-preferences.mjs'
import { uiText } from './ui-language.mjs'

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
function sessionReader(bridge, update) {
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
export function useSessionLists(bridge, folders, omit) {
  const ids = JSON.stringify(folders.filter((f) => f.id !== omit).map((f) => f.id))
  const [data, update] = useState(new Map())
  const reader = useMemo(() => sessionReader(bridge, update), [bridge])
  useEffect(reader.subscribe, [reader])
  useEffect(() => reader.sync(JSON.parse(ids)), [reader, ids])
  return { data, retry: reader.retry }
}

export function sessionRows(project, data, { scope, local, label, order, query = '' }) {
  const rows = [],
    draftSources = [],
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
    else if (!active && !query) draftSources.push({ folder, sessions: catalog.sessions })
    for (const s of catalog.sessions) {
      if (hidden(folder, s)) continue
      const name = active ? label(s.id) : s.title || titleFor(catalog.names, s.id)
      if (!include && !matches(name)) continue
      rows.push({ folder, s, active, name })
    }
  }
  if (order === 'name') rows.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  else rows.sort((a, b) => (b.s.updatedAt ?? 0) - (a.s.updatedAt ?? 0))
  return { rows, draftSources, issues, loading, matched: matched || rows.length > 0 }
}

function pendingDrafts(sources, drafts) {
  const rows = []
  if (!drafts) return rows
  for (const { folder, sessions } of sources) {
    let id = 'main'
    try {
      const selected = JSON.parse(localStorage.getItem(preferenceKey(folder.id, 'selected')))
      if (typeof selected === 'string' && selected.trim()) id = selected
    } catch {}
    // Even a journal hidden by the archive filter owns its conversation ID.
    if (sessions.some((s) => s.id === id)) continue
    if (drafts.hasUnsentText(preferenceKey(folder.id, 'draft', id))) rows.push({ folder, id })
  }
  return rows
}

export function ProjectSessions(props) {
  const { nav, project, scope } = props
  const { data, retry } = useSessionLists(nav.bridge, project.folders, scope)
  return (
    <SessionList {...props} list={sessionRows(project, data, props)} retry={() => retry(project.folders)} />
  )
}

export function SessionList({
  nav,
  project,
  current,
  choose,
  attention,
  approvals,
  query,
  close,
  list,
  retry,
}) {
  const { rows, draftSources, issues, loading } = list
  const pending = pendingDrafts(draftSources, nav.tree.drafts)
  return (
    <nav className="neo-nav-sessions" aria-label="會話">
      {pending.map(({ folder, id }) => (
        <button
          type="button"
          key={folder.id}
          disabled={nav.opening}
          data-folder-id={folder.id}
          data-session-id={id}
          onClick={() => {
            close()
            void nav.pickConversation(folder, id, { draft: true })
          }}
        >
          <SquarePen size={13} />
          <span>
            {id === 'main' ? '主對話' : '新對話'} · {'草稿'}
          </span>
        </button>
      ))}
      {rows.map(({ folder, s, active, name }) => {
        const selected = active && s.id === current
        const waiting = nav.tree.waiting?.get(folder.id)?.get(s.id)
        const marker =
          waiting ?? (active ? attention?.get(s.id) : nav.tree.activity.get(folder.id)?.get(s.id))
        const approval = (active && approvals?.includes(s.id)) || marker === 'approval/pending'
        return (
          <button
            type="button"
            key={identity(folder, s)}
            disabled={nav.opening}
            data-folder-id={folder.id}
            data-session-id={s.id}
            aria-current={selected ? 'page' : undefined}
            title={project.folders.length > 1 ? name + ' · ' + folder.path : name}
            onClick={() => {
              close()
              if (active) choose(s.id)
              else void nav.pickConversation(folder, s.id)
            }}
          >
            <MessageSquare size={13} />
            <span>{name}</span>
            {approval ? (
              <ShieldAlert size={14} aria-label="待核準" />
            ) : (
              !selected &&
              marker && (
                <i
                  className="neo-session-attention"
                  data-state={marker}
                  role="img"
                  aria-label={
                    {
                      'turn/end': '新回覆',
                      'turn/failed': '回合失敗',
                      'turn/stopped': '已停止',
                      'turn/interrupted': '已中斷',
                      'question/pending': '等待回答',
                    }[marker] ?? '會話有更新'
                  }
                />
              )
            )}
          </button>
        )
      })}
      {!query && loading && <small role="status">正在讀取會話…</small>}
      {!rows.length && !pending.length && !loading && !issues.length && !query && project.primary && (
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

export function ArchiveConversations({ nav, project, close }) {
  const modal = useRef(null)
  const [archived, switchTab] = useState(false)
  const [selected, pick] = useState(new Set())
  const [busy, lock] = useState(false)
  const [error, issue] = useState('')
  const { data, retry } = useSessionLists(nav.bridge, project.folders)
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
      if (s.birth && !!hidden(f, s) === archived)
        rows.push({ f, s, key: identity(f, s), name: s.title || titleFor(list.names, s.id) })
    }
  }
  const selectedRows = rows.filter((r) => selected.has(r.key))
  useEffect(() => {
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
                disabled={busy}
                checked={selectedRows.length === rows.length}
                onChange={(e) => pick(new Set(e.target.checked ? rows.map((r) => r.key) : []))}
              />
              全選
            </label>
            {rows.map(({ name, f, key }) => (
              <label key={key} title={f.path} className="project-source">
                <input
                  type="checkbox"
                  disabled={busy}
                  checked={selected.has(key)}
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
