import { uiText } from './ui-language.mjs'
import React, { useCallback, useEffect, useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronRight,
  Folder,
  FolderOpen,
  FolderPlus,
  MessageSquare,
  Monitor,
  ShieldAlert,
  SquarePen,
} from 'lucide-react'
import { SearchInput } from '../build/retained.mjs'

const basename = (value) => value.split(/[\\/]/).filter(Boolean).at(-1) || value
export function useProjects(bridge, scope) {
  const [state, setState] = useState(null),
    [error, setError] = useState('')
  const [opening, setOpening] = useState(false)
  const [openError, setOpenError] = useState('')
  const generation = useRef(0)
  const refresh = useCallback(async () => {
    if (!scope) return
    const ticket = ++generation.current
    try {
      const result = await bridge.request('navigation/list')
      if (ticket === generation.current) {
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
    })
    window.addEventListener('focus', refresh)
    return () => {
      generation.current++
      off()
      window.removeEventListener('focus', refresh)
    }
  }, [refresh, bridge])
  const edit = async (command) => {
    if (!state) throw Error('請先重新讀取專案清單。')
    try {
      await bridge.request('navigation/edit', { ...command, revision: state.revision })
    } finally {
      await refresh()
    }
  }
  async function open(folder) {
    if (opening) return
    setOpening(true)
    setOpenError('')
    try {
      await bridge.request(
        folder ? 'navigation/open' : 'navigation/choose',
        folder ? { folderId: folder.id } : {},
      )
    } catch (e) {
      setOpenError(e.message)
    } finally {
      setOpening(false)
    }
  }
  return { state, refresh, edit, error, open, opening, openError, clearOpenError: () => setOpenError('') }
}

export function ProjectSidebar({
  info,
  navigation,
  sessions,
  current,
  label,
  choose,
  create,
  disabled,
  close,
  sort,
  needsApproval,
  attention,
  unavailableSessions,
}) {
  const [collapsed, setCollapsed] = useState(new Set()),
    [search, setSearch] = useState('')
  const { open, opening, openError: error } = navigation
  const unbound = info?.mode === 'home'
  const query = search.trim().toLocaleLowerCase()
  const folders =
    navigation.state?.folders ??
    (info?.workspace ? [{ id: info.sessionScope, path: info.workspace, project: null }] : [])
  const groups = [...(navigation.state?.projects || []), { id: null, name: '未分組工作區' }]
  const matches = (text) => text.toLocaleLowerCase().includes(query)
  const visibleSessions = sessions.filter((s) => matches(label(s.id)))
  if (sort === 'name')
    visibleSessions.sort((a, b) => label(a.id).localeCompare(label(b.id), 'zh-Hant', { numeric: true }))
  else visibleSessions.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  const toggle = (key) =>
    setCollapsed((old) => {
      const next = new Set(old)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  function folderRow(folder, all) {
    const active = folder.id === info?.sessionScope
    const shown = all || matches(basename(folder.path))
    if (!shown && !(active && visibleSessions.length)) return null
    const expanded = active && (query || !collapsed.has(folder.id))
    return (
      <div className="neo-nav-folder" key={folder.id}>
        <div className={'neo-nav-folder-row' + (active ? ' current' : '')}>
          <button
            className="neo-nav-target"
            disabled={!active && opening}
            title={folder.path}
            aria-label={
              active ? '目前工作區 ' + basename(folder.path) : '開啟工作區 ' + basename(folder.path)
            }
            aria-expanded={active ? Boolean(expanded) : undefined}
            onClick={() => (active ? toggle(folder.id) : open(folder))}
          >
            {active ? <FolderOpen size={15} /> : <Folder size={15} />}
            <span>
              {basename(folder.path)}
              {!active && folder.path === info?.workspace ? '（原目錄）' : ''}
            </span>
          </button>
          {active && (
            <button
              className="neo-icon neo-nav-new"
              aria-label="新增對話"
              title="新增對話"
              disabled={disabled}
              onClick={create}
            >
              <SquarePen size={14} />
            </button>
          )}
        </div>
        {expanded && (
          <nav aria-label="會話" className="neo-nav-sessions">
            {(query && shown ? sessions : visibleSessions).map((s) => (
              <button
                key={s.id}
                aria-current={s.id === current ? 'page' : undefined}
                onClick={() => {
                  close()
                  choose(s.id)
                }}
                title={label(s.id)}
              >
                <MessageSquare size={13} />
                <span>{label(s.id)}</span>
                {s.id !== current && attention?.has(s.id) && !needsApproval.includes(s.id) && (
                  <i
                    className="neo-session-attention"
                    data-state={attention.get(s.id)}
                    role="img"
                    aria-label={
                      {
                        'turn/end': '新回覆',
                        'turn/failed': '回合失敗',
                        'turn/stopped': '已停止',
                        'turn/interrupted': '已中斷',
                        'question/pending': '等待回答',
                      }[attention.get(s.id)]
                    }
                  />
                )}
                {needsApproval.includes(s.id) && <ShieldAlert size={14} aria-label="待核準" />}
              </button>
            ))}
          </nav>
        )}
      </div>
    )
  }
  let rowCount = 0
  return (
    <aside className="neo-sidebar" aria-label="對話導覽">
      <SearchInput
        placeholder={unbound ? '搜尋工作區' : '搜尋工作區或會話名稱'}
        aria-label={unbound ? '搜尋工作區' : '搜尋會話名稱'}
        clearLabel="清除搜尋"
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        onClear={() => setSearch('')}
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
          <SquarePen size={15} aria-hidden="true" />
          新對話
        </button>
      )}
      {(!unbound || folders.length > 0) && (
        <header className="neo-nav-heading">
          <span>專案</span>
          {!unbound && (
            <button
              type="button"
              className="neo-icon"
              aria-label="開啟工作區"
              title="開啟工作區"
              disabled={!info || opening}
              onClick={() => open()}
            >
              <FolderPlus size={15} aria-hidden="true" />
            </button>
          )}
        </header>
      )}
      <div className="neo-nav-tree">
        {groups.map((group) => {
          const members = folders.filter((f) => f.project === group.id)
          if (!members.length && group.id === null) return null
          const key = 'group:' + group.id
          const all = !query || matches(group.name)
          const rows = members.map((f) => folderRow(f, all)).filter(Boolean)
          if (query && !rows.length && !matches(group.name)) return null
          rowCount++
          const expanded = Boolean(query || !collapsed.has(key))
          return (
            <section className="neo-nav-group" key={key}>
              <button className="neo-nav-group-name" aria-expanded={expanded} onClick={() => toggle(key)}>
                {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <span>{group.name}</span>
              </button>
              {expanded && rows}
            </section>
          )
        })}
        {query && !rowCount && <p className="neo-no-matches">找不到符合的工作區或會話。</p>}
      </div>
      {unavailableSessions > 0 && (
        <p className="neo-nav-error" role="status">
          {uiText('有 {count} 份會話紀錄暫時無法讀取。', { count: unavailableSessions })}
        </p>
      )}
      {(error || navigation.error) && (
        <div className="neo-nav-error" role="alert">
          {error || navigation.error}
          <button
            onClick={() => {
              navigation.clearOpenError()
              navigation.refresh()
            }}
          >
            重新讀取
          </button>
        </div>
      )}
      {info?.workspace && (
        <div className="neo-workspace-location" title={info.workspace}>
          <Monitor size={14} aria-hidden="true" /> 本機工作區
        </div>
      )}
    </aside>
  )
}
