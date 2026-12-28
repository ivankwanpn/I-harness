import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { CornerDownLeft, File, Folder, Keyboard, MessageSquare, Search, X } from 'lucide-react'
import { folderLabel, projectHints, projectRows } from './project-rows.mjs'
import { sessionRows, titleFor, useSessionLists } from './ProjectSessions.jsx'
import { commandQuery, matchingCommands } from './workbench-commands.mjs'
import { documentLink } from './document-links.mjs'
import { ui, uiText } from './ui-language.mjs'
import './quick-open.css'

const modes = {
  all: '全部', actions: '操作', conversations: '對話', files: '檔案',
}
const hints = {
  all: '搜尋操作、對話或檔案', actions: '搜尋操作或快速鍵', conversations: '搜尋專案或對話',
  files: '搜尋目前工作區的檔案', shortcuts: '搜尋操作或快速鍵',
}

function useFileMatches(bridge, sessionId, query, enabled) {
  const [pickerId] = useState(() => crypto.randomUUID())
  const [result, setResult] = useState(null)
  const [cursor, setCursor] = useState()
  const page = cursor?.query === query ? cursor.next : undefined
  const matches = enabled && result?.query === query ? result : null
  useEffect(() => {
    if (!enabled) return
    return () => {
      void bridge.request('closeFilePicker', { sessionId, pickerId, surface: 'quick-open' }).catch(() => {})
    }
  }, [enabled, sessionId, pickerId, bridge])
  useEffect(() => {
    if (!enabled) {
      setResult(null)
      setCursor()
      return
    }
    let active = true
    const timer = setTimeout(async () => {
      try {
        const data = await bridge.request('suggestFiles', {
          sessionId, pickerId, surface: 'quick-open', query, limit: 30, cursor: page,
        })
        if (active) setResult((prior) => ({
          query, page,
          items: [...(page && prior?.query === query ? prior.items : []), ...data.items],
          next: data.nextCursor, partial: Boolean(data.skippedNames || data.unreadableDirectories),
        }))
      } catch (error) {
        if (active) setResult({ query, page, error: error.message, items: [] })
      }
    }, page ? 0 : 160)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [enabled, sessionId, bridge, pickerId, query, page])
  useEffect(() => { setCursor() }, [query])
  const loading = enabled && (!matches || page !== matches.page)
  return {
    items: matches?.items ?? [], loading, error: matches?.error, partial: matches?.partial,
    more: !loading && matches?.next ? () => setCursor({ query, next: matches.next }) : null,
  }
}

function activityText(status) {
  if (status?.waiting === 'question/pending') return ui('等待回答')
  if (status?.waiting) return ui('等待核准')
  if (status?.running) return ui('執行中')
  if (status?.unread === 'turn/failed') return ui('回合失敗')
  return status?.unread ? ui('未讀') : ''
}

export function QuickOpen({
  mode, commands, navigation, sessions, current, scope, workspace, hasFiles, close, openFile, findMessages, sort, leaveSettings,
}) {
  const [tab, setTab] = useState(mode)
  const [conversationLimit, setConversationLimit] = useState(40)
  const [value, setValue] = useState('')
  const [highlight, select] = useState(null)
  const [composing, setComposing] = useState(false)
  const root = useRef(null), input = useRef(null), list = useRef(null)
  const listId = useId()
  const opener = useRef(null)
  const { section, text } = commandQuery(value, tab)
  // Explorer's "Copy as path" includes quotes. Keep these out of both
  // fuzzy matching and the opened target, without changing what was typed.
  const name = text.replace(/^"(.+)"$/u, '$1')
  const explicitPath = section === 'files' && /^(?:file:|[A-Za-z]:[\\/]|[\\/])/.test(name)
  const direct = !composing && hasFiles && section === 'files' ? documentLink(name, workspace) : undefined
  const exactFile = direct?.path && (explicitPath || direct.location)
  const include = (name) => section === 'all' || section === name
  const projects = projectRows(navigation.state, navigation.tree)
  const hintsById = projectHints(projects)
  const acrossFolders = !composing && (section === 'conversations' || (section === 'all' && !!text))
  const folders = acrossFolders ? projects.flatMap((p) => p.folders) : []
  const { data } = useSessionLists(navigation.bridge, folders, scope, navigation.observedSessions)
  const files = useFileMatches(navigation.bridge, current, section === 'files' ? name : text,
    !composing && hasFiles && !explicitPath && !exactFile &&
      (section === 'files' || (section === 'all' && !!text && !text.startsWith('/'))))
  const rows = []
  const add = (group, items) => {
    for (let index = 0; index < items.length; index++)
      rows.push({ ...items[index], heading: index === 0 ? group : null })
  }
  function change(next, query = '') {
    setTab(next)
    setConversationLimit(40)
    setValue(query)
    select(null)
    input.current?.focus()
  }
  let waiting = false, partial = false
  if (include('conversations')) {
    const matches = []
    const recent = !text && navigation.visits?.recent || []
    const rank = new Map()
    const chatId = (folderId, sessionId, birth) => JSON.stringify([folderId, sessionId, birth])
    for (const entry of recent) rank.set(chatId(entry.folderId, entry.sessionId, entry.birth), entry)
    for (const project of projects) {
      const scoped = acrossFolders ? project : { ...project, folders: project.folders.filter((f) => f.id === scope) }
      const found = sessionRows(scoped, data, { scope, local: sessions, label: navigation.label, order: sort })
      waiting ||= found.loading
      partial ||= found.issues.length > 0
      const hint = hintsById.get(project.id)
      for (const { folder, s, name, pinned, hint: chatHint } of found.rows) {
        if (s.id === current && folder.id === scope && section === 'all' && !text) continue
        const status = navigation.activity?.status(folder.id, s.id, s.birth)
        const id = chatId(folder.id, s.id, s.birth)
        const visit = rank.get(id)
        matches.push({
          id, Icon: MessageSquare, label: name,
          detail: [project.name, hint, chatHint || (!hint && project.folders.length > 1 && folderLabel(folder))]
            .filter(Boolean).join(' · '),
          names: folder.path, badge: activityText(status), pinned, time: s.updatedAt ?? 0,
          visit, run: () => visit ? navigation.visits.go(visit) : navigation.pickConversation(folder, s.id),
        })
      }
    }
    // The first screen can include recently visited folders without opening
    // their indexes. A late background reply does not reorder this history.
    if (!acrossFolders) for (const visit of recent) {
      if (visit.folderId === scope) continue
      const folder = navigation.state?.folders.find(item => item.id === visit.folderId)
      if (!folder) continue
      matches.push({
        id: chatId(folder.id, visit.sessionId, visit.birth), Icon: MessageSquare, visit,
        label: visit.title || titleFor({}, visit.sessionId), detail: folderLabel(folder),
        badge: activityText(navigation.activity?.status(folder.id, visit.sessionId, visit.birth)),
        run: () => navigation.visits.go(visit),
      })
    }
    const position = item => item.visit ? recent.indexOf(item.visit) : recent.length
    matches.sort((a, b) => position(a) - position(b) || Number(!!b.pinned) - Number(!!a.pinned) || b.time - a.time)
    const filtered = matchingCommands(matches, text)
    const take = section === 'all' ? (text ? 5 : 3) : conversationLimit
    const shown = filtered.slice(0, take)
    if (filtered.length > take)
      shown.push({ id: 'more-chats', label: ui('更多對話'), Icon: MessageSquare,
        stay: section === 'all' ? () => change('conversations', text) : () => setConversationLimit(limit => limit + 40) })
    add(ui(section === 'all' && !text ? '最近的對話' : '對話'), shown)
  }
  if (include('actions') || section === 'shortcuts') {
    const choices = section === 'shortcuts'
      ? commands.filter((c) => c.keys)
      : commands.filter((c) => !['quick', 'actions', 'files', 'conversations', 'shortcuts'].includes(c.id))
    const found = matchingCommands(choices, text)
    const actions = found.map((cmd) => ['quick', 'actions', 'files', 'conversations', 'shortcuts'].includes(cmd.id)
      ? { ...cmd, stay: () => change(cmd.id === 'quick' ? 'all' : cmd.id) } : cmd)
    const take = section === 'all' ? 6 : actions.length
    const shown = actions.slice(0, take)
    if (actions.length > take) shown.push({ id: 'more-actions', label: ui('全部操作'), Icon: Keyboard,
      stay: () => change('actions', text) })
    add(ui(section === 'shortcuts' ? '鍵盤快速鍵' : '操作'), shown)
  }
  if (exactFile) {
    const { path, location } = direct
    add(ui('開啟檔案'), [{
      id: 'exact:' + name, Icon: File, label: path.split('/').at(-1), detail: path,
      run: () => location ? openFile(path, location) : openFile(path),
    }])
  } else if (include('files') && hasFiles) {
    const items = files.items.slice(0, section === 'all' ? 5 : undefined).map((item) => {
      const folder = item.kind === 'directory'
      const path = item.path.replace(/\/$/, '')
      const slash = path.lastIndexOf('/')
      return {
        id: 'file:' + item.path, Icon: folder ? Folder : File,
        label: path.slice(slash + 1), detail: path.slice(0, Math.max(0, slash)),
        ...(folder ? { stay: () => change('files', path + '/') } : { run: () => openFile(path) }),
      }
    })
    if (files.more || files.items.length > items.length) items.push({
      id: 'more-files', Icon: File, label: ui('更多檔案'),
      stay: section === 'all' ? () => change('files', text) : files.more,
    })
    add(ui('檔案'), items)
  }
  if (include('conversations') && text) rows.push({
    id: 'full-text', label: uiText('在所有對話中搜尋「{text}」', { text }), Icon: Search,
    run: () => findMessages('all', text),
  })
  // Results can arrive after a key press. Pin an explicit selection by
  // identity, never by an array offset that could now select a different chat.
  const active = highlight === null ? 0 : rows.findIndex((item) => item.id === highlight)
  const selected = rows[active]
  const loading = waiting || files.loading
  const [announced, setAnnounced] = useState('')
  useEffect(() => {
    if (loading || composing) return
    const timer = setTimeout(() => setAnnounced(uiText('找到 {count} 個結果', { count: rows.length })), 180)
    return () => clearTimeout(timer)
  }, [loading, composing, rows.length])
  useLayoutEffect(() => {
    const dialog = root.current
    const field = dialog.ownerDocument.activeElement
    if (field?.matches('textarea.composer-input')) {
      opener.current = {
        field, text: field.value, start: field.selectionStart, end: field.selectionEnd,
        direction: field.selectionDirection, top: field.scrollTop,
      }
    }
    dialog.showModal()
    input.current.focus()
    return () => {
      opener.current = null
      if (dialog.open) dialog.close()
    }
  }, [])
  useLayoutEffect(() => {
    list.current?.querySelector('[aria-selected=true]')?.scrollIntoView?.({ block: 'nearest' })
  }, [active, selected?.id])

  function dismiss() {
    // Closing the native dialog can return focus without an editable
    // caret. Restore it before unmount, only for the unchanged composer.
    const saved = opener.current
    root.current.close()
    if (saved) {
      const { field, text, start, end, direction, top } = saved
      if (field.isConnected && field.ownerDocument.activeElement === field &&
          !field.disabled && field.value === text) {
        field.setSelectionRange(start, end, direction)
        field.scrollTop = top
      }
    }
    close()
  }
  function execute(row) {
    if (!row || composing || navigation.opening || navigation.visits?.pending) return
    if (row.stay) return row.stay()
    dismiss()
    if (leaveSettings && !['general', 'usage', 'providers', 'projects'].includes(row.id)) leaveSettings(row.run)
    else row.run()
  }
  function handleKey(event) {
    if (composing || event.nativeEvent.isComposing || event.keyCode === 229) return
    if (event.key === 'Escape' || ((event.ctrlKey || event.metaKey) && event.code === 'KeyK')) {
      event.preventDefault()
      event.stopPropagation()
      dismiss()
      return
    }
    if (event.target !== input.current || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return
    if (event.key === 'Enter') {
      event.preventDefault()
      if (!event.repeat) execute(selected)
    }
    if (rows.length && ['ArrowUp', 'ArrowDown'].includes(event.key)) {
      event.preventDefault()
      const change = event.key === 'ArrowDown' ? 1 : -1
      const next = active === -1 && change === -1 ? rows.length - 1 : (active + change + rows.length) % rows.length
      select(rows[next].id)
    }
  }
  return (
    <dialog ref={root} className="neo-quick" aria-label="快速開啟"
      onKeyDown={handleKey}
      onCancel={(e) => { e.preventDefault(); if (!composing) dismiss() }}
      onClick={(e) => { if (e.target === root.current) dismiss() }}>
      <div className="neo-quick-inner">
        <div className="neo-quick-search">
          <Search size={17} aria-hidden="true" />
          <input ref={input} value={value} role="combobox" aria-controls={listId}
            aria-label={hints[section]} placeholder={hints[section]} aria-expanded="true"
            aria-autocomplete="list" aria-activedescendant={selected ? listId + '-' + active : undefined}
            onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
            onChange={(e) => { setValue(e.target.value); select(null) }} />
          {value ? <button type="button" className="neo-icon" aria-label="清除搜尋" onClick={() => change(tab)}>
            <X size={15} />
          </button> : <button className="neo-quick-escape" type="button" aria-label="關閉" onClick={dismiss}>Esc</button>}
        </div>
        <div className="neo-quick-modes" role="group" aria-label="搜尋範圍">
          {Object.entries(modes).filter(([id]) => id !== 'files' || hasFiles).map(([id, name]) => (
            <button type="button" key={id} onClick={() => change(id, text)} aria-pressed={id === section}>{name}</button>
          ))}
          <button type="button" className="neo-quick-keys" onClick={() => change('shortcuts')}
            aria-pressed={section === 'shortcuts'} title={ui('鍵盤快速鍵') + ' · Ctrl+/'} aria-label="鍵盤快速鍵">
            <Keyboard size={16} />
          </button>
        </div>
        <div className="neo-quick-list" ref={list} role="listbox" id={listId}
          aria-label={hints[section]} aria-busy={loading}>
          {rows.map((row, index) => (
            <React.Fragment key={row.id}>
              {row.heading && <div aria-hidden="true" className="neo-quick-heading">{row.heading}</div>}
              <div role="option" id={listId + '-' + index} aria-selected={active === index}
                className="neo-quick-item" title={[row.label, row.detail].filter(Boolean).join(' · ')}
                onPointerMove={() => { if (highlight !== row.id) select(row.id) }}
                onMouseDown={(e) => e.preventDefault()} onClick={() => execute(row)}>
                <row.Icon size={15} aria-hidden="true" />
                <span className="neo-quick-title" dir="auto">{row.label}</span>
                {row.detail && <small dir="auto">{row.detail}</small>}
                {row.badge && <small className="neo-quick-badge">{row.badge}</small>}
                {row.keys && <kbd>{row.keys}</kbd>}
              </div>
            </React.Fragment>
          ))}
        </div>
        {(loading || files.error || !rows.length || partial || files.partial) && (
          <div className="neo-quick-info" role="status">
            {explicitPath && !exactFile && !composing ? ui('請選擇目前工作區內的檔案。') :
              files.error || (loading ? '搜尋中…' : partial || files.partial ? '部分結果無法讀取。' : '沒有符合的結果')}
          </div>
        )}
        <div className="neo-quick-footer">
          <span aria-live="polite">{announced}</span>
          <span aria-hidden="true">↑ ↓ {ui('選擇')}</span>
          <span aria-hidden="true"><CornerDownLeft size={12} />{ui('開啟')}</span>
        </div>
      </div>
    </dialog>
  )
}
