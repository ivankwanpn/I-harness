import React, { useCallback, useEffect, useRef, useState } from 'react'
import { Bell, CircleDot, Ellipsis, Folder, FolderOpen, FolderPlus, LoaderCircle, SquarePen, Pin, Plus } from 'lucide-react'
import { SearchInput } from '../build/retained.mjs'
import { uiText } from './ui-language.mjs'
import { projectHints, projectRows } from './project-rows.mjs'
import { ArchiveConversations, SessionList, sessionRows, useSessionLists } from './ProjectSessions.jsx'
import { useSidebarMenu } from './SidebarMenu.jsx'
import { activityNavigation, lastActivity, recordActivity, sessionActivity } from './project-activity.mjs'

export function useProjects(bridge, scope, tree, sessions, embedded = false) {
  const [state, setState] = useState(tree.catalog ?? null),
    [error, setError] = useState('')
  const [opening, setOpening] = useState(false)
  const [openError, setOpenError] = useState('')
  const generation = useRef(0)
  const [activityVersion, render] = useState(0)
  const observedSessions = useCallback((folderId, list) => {
    const entries = tree.activity?.get(folderId)
    if (!entries?.size) return
    let changed = false
    for (const { id, birth } of list) {
      if (birth && entries.has(id) && entries.get(id).birth !== birth) {
        entries.delete(id)
        changed = true
      }
    }
    if (changed) render(n => n + 1)
  }, [tree])
  useEffect(() => {
    if (!scope || !sessions?.length || !tree.dates) return
    const newest = sessions.reduce((latest, item) => Math.max(latest, item.updatedAt ?? 0), 0)
    if (newest && newest > (lastActivity(tree, scope) ?? 0)) {
      lastActivity(tree, scope, newest)
      render((n) => n + 1)
    }
  }, [sessions, tree, scope])
  const refresh = useCallback(async () => {
    if (!scope) return
    const ticket = ++generation.current
    try {
      const result = await bridge.request('navigation/list')
      if (ticket === generation.current) {
        for (const folder of result.folders) lastActivity(tree, folder.id)
        tree.catalog = result
        setState(result)
        setError('')
      }
    } catch (e) {
      if (ticket === generation.current) setError(e.message)
    }
  }, [bridge, scope])
  useEffect(() => {
    void refresh()
    const off = bridge.onEvent((n) => {
      if (n.type === 'navigation/changed') void refresh()
      if (!embedded && recordActivity(tree, scope, n)) render((n) => n + 1)
    })
    window.addEventListener('focus', refresh)
    return () => {
      generation.current++
      off()
      window.removeEventListener('focus', refresh)
    }
  }, [refresh, bridge, embedded])
  const edit = async (command, revision = state?.revision) => {
    if (!state) throw Error('請先重新讀取專案清單。')
    // A menu or bulk selection can predate the start of a turn.
    if (command.action === 'archive' && command.archived && command.sessions.some(s => {
      const status = sessionActivity(tree, s.folderId, s.id, s.birth)
      return status.running || status.waiting
    })) throw Error(uiText('對話正在執行或等候回應，暫時無法封存。'))
    try {
      await bridge.request('settings/projects-edit', { ...command, revision })
    } finally {
      await refresh()
    }
  }
  async function open(folder, selection = {}) {
    if (opening) return { opened: false }
    setOpening(true)
    setOpenError('')
    try {
      return await bridge.request(
        folder ? 'navigation/open' : 'navigation/choose',
        folder ? { folderId: folder.id, ...selection } : {},
      )
    } catch (e) {
      setOpenError(e.message)
      return { opened: false, code: e.code }
    } finally {
      setOpening(false)
    }
  }
  async function register() {
    const result = await bridge.request('navigation/register')
    if (result?.opened) await refresh()
    return result
  }
  async function saveProject(draft, command) {
    try {
      return await bridge.request('projects/save', { draft, command: { ...command, action: 'save' } })
    } finally {
      await refresh()
    }
  }
  return {
    tree,
    activityVersion,
    observedSessions,
    bridge,
    recordedSessions: sessions,
    state,
    refresh,
    edit,
    register,
    saveProject,
    pickSources: (draft) => bridge.request('projects/pick-sources', { draft }),
    discard: (draft) => bridge.request('projects/discard', { draft }).catch(() => {}),
    error,
    open,
    opening,
    openError,
    clearOpenError: () => setOpenError(''),
  }
}

function ActivityCounts({ activity, close }) {
  const counts = [activity.pendingCount, activity.runningCount, activity.unreadCount]
  if (!counts.some(Boolean)) return null
  const actions = [
    [Bell, '待處理 {count}', '下一個待處理對話', activity.nextPending],
    [LoaderCircle, '執行中 {count}', '下一個執行中的對話', activity.nextRunning],
    [CircleDot, '未讀 {count}', '下一個未讀對話', activity.nextUnread],
  ]
  return (
    <div className="neo-chat-activity" role="group" aria-label={uiText('對話活動')}>
      {actions.map(([Icon, label, action, run], i) => {
        const count = counts[i]
        if (!count) return null
        const status = uiText(label, { count })
        return (
          <button type="button" key={label} data-kind={i} aria-label={uiText(action) + ' · ' + status}
            title={uiText(action)} onClick={() => { if (run()) close() }}>
            <Icon size={13} aria-hidden="true" />
            <span>{status}</span><b aria-hidden="true">{count}</b>
          </button>
        )
      })}
    </div>
  )
}

export function ProjectSidebar({
  info,
  navigation: nav,
  sessions,
  current,
  label,
  choose,
  create,
  disabled,
  close,
  sort,
  needsApproval,
  activity,
  unavailableSessions,
  manage,
  onRenamed,
  onReference,
  running,
}) {
  const { open, opening, openError: error, tree } = nav
  const [collapsed, setCollapsed] = useState(() => new Set(tree.collapsed))
  const [search, setSearch] = useState('')
  const [searchReady, setSearchReady] = useState(false)
  const [searchCollapsed, setSearchCollapsed] = useState(new Set())
  const [archive, openArchive] = useState(null)
  const query = search.trim().toLocaleLowerCase()
  const unbound = info?.mode === 'home'
  const scope = info?.sessionScope
  activity ??= nav.activity ?? activityNavigation(nav, scope, current, needsApproval)
  const rows = projectRows(nav.state, tree)
  const hints = projectHints(rows)
  const archivedProject = rows.find((project) => project.id === archive)
  const menu = useSidebarMenu({
    nav,
    manage,
    onRenamed,
    onReference,
    openArchive,
    collapseAll() {
      const next = new Set(rows.map((p) => p.id))
      if (query) return setSearchCollapsed(next)
      tree.collapsed = next
      setCollapsed(next)
    },
  })
  const containing = scope && rows.find((p) => p.folders.some((f) => f.id === scope))
  const activeFolder = containing?.folders.find((folder) => folder.id === scope)
  const selected = sessions?.find((s) => s.id === current)
  const archived =
    selected?.birth &&
    activeFolder?.archived?.some((entry) => entry.id === current && entry.birth === selected.birth)
  useEffect(() => {
    if (!scope || !containing) return
    tree.expanded.add(containing.id)
    if (current && tree.collapsed?.has(containing.id)) {
      const next = new Set(tree.collapsed)
      next.delete(containing.id)
      tree.collapsed = next
      setCollapsed(next)
    }
  }, [tree, scope, containing?.id, current])
  // Only the first nonempty query needs a scan. Edits filter the same lists,
  // including any folders that arrive after the text has changed.
  useEffect(() => {
    if (!query || searchReady) return
    const timer = setTimeout(() => setSearchReady(true), 150)
    return () => clearTimeout(timer)
  }, [query, searchReady])
  function filter(value) {
    setSearch(value)
    setSearchCollapsed(new Set())
    if (!value.trim()) setSearchReady(false)
  }
  function toggle(project, expanded) {
    const key = project.id
    if (query) {
      const next = new Set(searchCollapsed)
      if (expanded) next.add(key)
      else next.delete(key)
      setSearchCollapsed(next)
      return
    }
    const next = new Set(collapsed)
    if (containing?.id !== key && !tree.expanded.has(key)) {
      tree.expanded.add(key)
      next.delete(key)
    } else if (!next.delete(key)) next.add(key)
    tree.collapsed = next
    setCollapsed(next)
  }
  const isExpanded = (p) => (p === containing || tree.expanded.has(p.id)) && !collapsed.has(p.id)
  const folders = rows.filter((p) => (query && searchReady) || isExpanded(p)).flatMap((p) => p.folders)
  const { data, retry } = useSessionLists(nav.bridge, folders, scope, nav.observedSessions)
  const visible = [],
    issues = []
  let loading = !nav.state && !nav.error
  for (const project of rows) {
    let expanded = project.folders.length > 0 && isExpanded(project)
    const list =
      query || expanded
        ? sessionRows(project, data, {
            scope,
            local: sessions,
            unavailableSessions,
            label,
            order: sort,
            query,
          })
        : null
    if (query) {
      if (list.loading) loading = true
      issues.push(...list.issues)
      if (!list.matched) continue
      expanded = list.rows.length > 0 && !searchCollapsed.has(project.id)
    }
    visible.push({ project, expanded, list })
  }
  const noMatches =
    query && !loading && !issues.length && !nav.error && !unavailableSessions && !visible.length
  return (
    <aside className="neo-sidebar" aria-label="對話導覽">
      <SearchInput
        placeholder="搜尋專案或對話"
        aria-label="搜尋會話名稱"
        clearLabel="清除搜尋"
        value={search}
        onChange={(e) => filter(e.target.value)}
        onClear={() => filter('')}
      />
      {unbound ? (
        <button
          type="button"
          className="neo-create-thread neo-open-workspace"
          disabled={opening}
          onClick={() => open()}
        >
          <FolderPlus size={15} aria-hidden="true" />
          {opening ? '正在開啟…' : '開啟工作區'}
        </button>
      ) : (
        <button className="neo-create-thread" onClick={create} disabled={disabled}>
          <SquarePen size={15} />
          新對話
        </button>
      )}
      <ActivityCounts activity={activity} close={close} />
      <header className="neo-nav-heading" onContextMenu={menu.sectionMenu}>
        <button className="neo-nav-projects" onClick={() => manage()}>
          專案
        </button>
        <span>
          <button
            type="button"
            className="neo-icon"
            aria-label="專案清單選項"
            title="專案清單選項"
            aria-haspopup="menu"
            aria-expanded={menu.current === 'projects'}
            onClick={menu.sectionMenu}
          >
            <Ellipsis size={15} />
          </button>
          {!unbound && (
            <button
              type="button"
              className="neo-icon"
              aria-label="開啟工作區"
              title="開啟工作區"
              disabled={!info || opening}
              onClick={() => open()}
            >
              <FolderPlus size={15} />
            </button>
          )}
          <button
            type="button"
            className="neo-icon"
            aria-label="建立專案"
            title="建立專案"
            onClick={() => manage(true)}
          >
            <Plus size={15} />
          </button>
        </span>
      </header>
      <div className="neo-nav-tree">
        {visible.map(({ project, expanded, list }) => {
          const [pending, working, unread] = expanded ? [] : activity.counts(project.id)
          const statuses = [
            pending && uiText('待處理 {count}', { count: pending }),
            working && uiText('執行中 {count}', { count: working }),
            unread && uiText('未讀 {count}', { count: unread }),
          ].filter(Boolean)
          const summary = statuses.join(' · ') || undefined
          return (
            <div key={project.id} className="neo-nav-folder" data-project-id={project.id}>
              <div
                className={'neo-nav-folder-row' + (containing === project ? ' current' : '')}
                data-menu-open={menu.current === project.id || undefined}
                onContextMenu={(e) => menu.projectMenu(e, project)}
              >
                <button
                  type="button"
                  className="neo-nav-target"
                  aria-expanded={expanded}
                  aria-label={'專案 ' + project.name}
                  aria-description={summary}
                  title={project.folders.map((f) => f.path).join('\n') || project.name}
                  onClick={() => (project.primary ? toggle(project, expanded) : manage(false, project.id))}
                >
                  {expanded ? <FolderOpen size={15} /> : <Folder size={15} />}
                  <span>{project.name}</span>
                  {hints.has(project.id) && <small>{hints.get(project.id)}</small>}
                  {project.pinned && <Pin size={11} aria-label="已釘選" />}
                  {summary && <strong className="neo-folder-status" data-pending={!!pending || undefined}
                    title={summary}>{statuses[0]}</strong>}
                </button>
                <button
                  type="button"
                  className="neo-icon neo-nav-more"
                  aria-label={uiText('專案選項 {name}', { name: project.name })}
                  title="專案操作"
                  aria-haspopup="menu"
                  aria-expanded={menu.current === project.id}
                  onClick={(e) => menu.projectMenu(e, project)}
                >
                  <Ellipsis size={15} />
                </button>
                <button
                  type="button"
                  className="neo-icon neo-nav-new"
                  aria-label={'新增對話 ' + project.name}
                  title="新增對話"
                  disabled={opening}
                  onClick={() => (project.primary ? nav.compose(project.primary) : manage(false, project.id))}
                >
                  <SquarePen size={14} />
                </button>
              </div>
              {expanded && (
                <SessionList
                  nav={nav}
                  project={project}
                  current={current}
                  menu={menu}
                  running={running}
                  list={list}
                  choose={choose}
                  activity={activity}
                  approvals={needsApproval}
                  close={close}
                  query={query}
                  retry={() => retry(project.folders)}
                />
              )}
            </div>
          )
        })}
        {query && loading && (
          <p className="neo-nav-group-name" role="status">
            搜尋中…
          </p>
        )}
        {!!issues.length && (
          <div role="alert" className="neo-nav-error">
            {issues[0].message}
            <button type="button" onClick={() => retry(issues.map((issue) => issue.folder))}>
              重新讀取
            </button>
          </div>
        )}
        {noMatches && (
          <p className="neo-no-matches" role="status">
            找不到符合的工作區或會話。
          </p>
        )}
      </div>
      {menu.notice}
      {archived && !menu.notice && (
        <div className="neo-sidebar-notice" role="status">
          <span>目前對話已封存</span>
          <button type="button" onClick={() => menu.restore(containing, activeFolder, selected)}>
            取消封存
          </button>
        </div>
      )}
      {menu.popup}
      {archivedProject && (
        <ArchiveConversations
          nav={nav}
            activity={activity}
          project={archivedProject}
          initiallyArchived
          close={() => openArchive(null)}
        />
      )}
      {unavailableSessions > 0 && (
        <p className="neo-nav-error" role="status">
          {uiText('有 {count} 份會話紀錄暫時無法讀取。', { count: unavailableSessions })}
        </p>
      )}
      {(error || nav.error) && (
        <div className="neo-nav-error" role="alert">
          {error || nav.error}
          <button
            onClick={() => {
              nav.clearOpenError()
              nav.refresh()
            }}
          >
            重新讀取
          </button>
        </div>
      )}
    </aside>
  )
}
