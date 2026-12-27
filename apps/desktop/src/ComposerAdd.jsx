import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ArrowLeft,
  BookOpen,
  ChevronRight,
  FileText,
  Folder,
  Goal,
  ListChecks,
  MessageCircle,
  Paperclip,
  Plus,
  X,
} from 'lucide-react'
import { SettingsDialog } from '../build/retained.mjs'
import { ui, uiText } from './ui-language.mjs'
import { projectRows } from './project-rows.mjs'
import { sessionRows, useSessionLists } from './ProjectSessions.jsx'
import { workspaceReference } from './composer-references.mjs'

const symbols = { file: FileText, conversation: MessageCircle, folder: Folder }

function referenceCaption(item) {
  if (item.kind !== 'file' || !item.id) return item.name
  // Keep the full provenance in the title and the attachment. In the chip
  // and preview heading, leave room for the path and selected line numbers.
  return item.name.replace(
    / · (?:[0-9a-f]{64}|[0-9a-f]{40}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?= · |$)/gu,
    value => value.slice(0, 13) + '…',
  )
}

function ReferencePreview({ item, close, bridge, sessionId }) {
  const [data, setData] = useState(null)
  const [error, issue] = useState('')
  useEffect(() => {
    let live = true
    async function preview() {
      if (item.kind === 'conversation')
        return bridge.request('navigation/reference', {
          ...item.target,
          destination: sessionId,
        })
      if (item.id) return item
      return workspaceReference(bridge, sessionId, { kind: item.kind, path: item.name })
    }
    void preview().then(
      (value) => {
        if (live) setData(value)
      },
      (e) => {
        if (live) issue(e.message)
      },
    )
    return () => {
      live = false
    }
  }, [item, bridge, sessionId])
  return (
    <SettingsDialog className="neo-reference-preview" title={referenceCaption(item)} closeLabel="關閉預覽" onClose={close}>
      <p>
        {item.location && <strong>{item.location} · </strong>}
        {item.kind === 'conversation'
          ? '只傳送對話引用，模型需要時可讀取這個對話。'
          : !item.id
            ? '只傳送工作區路徑，模型需要時再讀取。'
            : item.kind === 'folder'
              ? '模型需要時可查看這份第一層項目清單。'
              : '節錄保留在本機，模型需要時再讀取。'}
      </p>
      {error ? (
        <p role="alert">{error}</p>
      ) : !data ? (
        <p role="status">載入中…</p>
      ) : data.messages ? (
        <div className="neo-reference-messages">
          {data.nextCursor && <small>僅預覽最近的內容</small>}
          {!data.messages.length && <p>這個對話還沒有可引用的文字。</p>}
          {data.messages.map((m) => (
            <section key={m.revision}>
              <strong>{m.role === 'user' ? '你' : '助理'}</strong>
              <pre>{m.text}</pre>
            </section>
          ))}
        </div>
      ) : (
        <>
          {data.truncated && <small>{item.id ? '內容較長，僅附上節錄。' : '僅預覽部分內容'}</small>}
          <pre>{data.content || '（空白）'}</pre>
        </>
      )}
    </SettingsDialog>
  )
}

export function ReferenceStrip({ items = [], disabled, remove, pending, bridge, sessionId }) {
  const [selected, inspect] = useState(null)
  const current = items.includes(selected) ? selected : null
  if (!items.length && !pending) return null
  return (
    <div className="neo-reference-strip" aria-label="已加入的引用">
      {items.map((item, index) => {
        const Icon = symbols[item.kind]
        return (
          <div key={index} className="neo-reference">
            <button
              type="button"
              className="neo-reference-open"
              title={[item.location, item.name].filter(Boolean).join(' · ')}
              aria-label={uiText('檢視引用 {name}', { name: item.name })}
              onClick={() => inspect(item)}
            >
              <Icon size={14} aria-hidden="true" />
              <span dir="auto">{referenceCaption(item)}</span>
              {item.truncated && <small>節錄</small>}
            </button>
            <button
              type="button"
              className="neo-reference-remove"
              disabled={disabled}
              onClick={() => remove(index)}
              aria-label={uiText('移除引用 {name}', { name: item.name })}
            >
              <X size={13} />
            </button>
          </div>
        )
      })}
      {pending && <span role="status">正在加入…</span>}
      {current && (
        <ReferencePreview item={current} close={() => inspect(null)} bridge={bridge} sessionId={sessionId} />
      )}
    </div>
  )
}

function ConversationChoices({ nav, current, scope, pick, back }) {
  const [query, filter] = useState('')
  const input = useRef(null)
  const folders = nav.state?.folders ?? []
  const { data, retry } = useSessionLists(nav.bridge, folders, scope)
  const rows = []
  let loading = !nav.state,
    failed = false
  for (const project of projectRows(nav.state, nav.tree)) {
    const result = sessionRows(project, data, {
      scope,
      local: nav.recordedSessions,
      label: (id) => nav.label(id),
      query: query.trim().toLocaleLowerCase(),
    })
    loading ||= result.loading
    failed ||= !!result.issues.length
    for (const row of result.rows) {
      if (!row.s.birth || (row.active && row.s.id === current)) continue
      rows.push({ ...row, project: project.name })
    }
  }
  rows.sort((a, b) => Number(b.active) - Number(a.active) || (b.s.updatedAt ?? 0) - (a.s.updatedAt ?? 0))
  useLayoutEffect(() => {
    input.current?.focus()
  }, [])
  return (
    <>
      <div className="neo-add-filter">
        <button type="button" className="neo-icon" aria-label="返回新增選單" onClick={back}>
          <ArrowLeft size={15} />
        </button>
        <input
          ref={input}
          value={query}
          placeholder="搜尋專案或對話"
          aria-label="搜尋可引用的對話"
          onChange={(e) => filter(e.target.value)}
        />
      </div>
      {rows.map((row) => (
        <button
          type="button"
          role="menuitem"
          className="ih-menu-item"
          key={JSON.stringify([row.folder.id, row.s.id, row.s.birth])}
          title={row.name + ' · ' + row.folder.path}
          onClick={() => pick(row)}
        >
          <MessageCircle size={15} />
          <span className="neo-add-title">{row.name}</span>
          <small>{row.project}</small>
        </button>
      ))}
      {failed && (
        <button type="button" role="menuitem" className="ih-menu-item" onClick={() => retry(folders)}>
          部分對話讀取失敗，重新讀取
        </button>
      )}
      {loading && <p role="status">正在讀取會話…</p>}
      {!failed && !loading && !rows.length && <p role="status">沒有符合的其他對話。</p>}
    </>
  )
}

export function ComposerAdd({ disabled, nav, current, scope, files, references, showTool }) {
  const [page, open] = useState('')
  const trigger = useRef(null)
  const panel = useRef(null)
  useLayoutEffect(() => {
    if (!page) return
    if (disabled) {
      open('')
      return
    }
    const node = panel.current
    const anchor = trigger.current
    const surface = anchor.closest('.composer-surface')
    function place() {
      const box = surface.getBoundingClientRect()
      node.style.left = box.left + 'px'
      node.style.bottom = Math.max(0, window.innerHeight - box.top + 5) + 'px'
      node.style.width = box.width + 'px'
      node.style.maxHeight = Math.max(60, Math.min(320, box.top - 15)) + 'px'
    }
    place()
    const away = (e) => {
      if (!node.contains(e.target) && !anchor.contains(e.target)) open('')
    }
    const dismiss = () => open('')
    const observer = new ResizeObserver(place)
    observer.observe(surface)
    document.addEventListener('pointerdown', away, true)
    document.addEventListener('focusin', away)
    window.addEventListener('resize', place)
    window.addEventListener('blur', dismiss)
    if (page === 'add') node.querySelector('button')?.focus({ preventScroll: true })
    return () => {
      observer.disconnect()
      document.removeEventListener('pointerdown', away, true)
      document.removeEventListener('focusin', away)
      window.removeEventListener('resize', place)
      window.removeEventListener('blur', dismiss)
    }
  }, [page, disabled])
  function run(action) {
    open('')
    trigger.current?.focus({ preventScroll: true })
    action()
  }
  function menuItem(Icon, label, action, detail) {
    return (
      <button type="button" className="ih-menu-item" role="menuitem" onClick={() => run(action)}>
        <Icon size={16} />
        <span>{ui(label)}</span>
        {detail && <small>{ui(detail)}</small>}
      </button>
    )
  }
  function keyDown(e) {
    if (e.key === 'Escape') {
      e.preventDefault()
      e.stopPropagation()
      if (page === 'chats') open('add')
      else run(() => {})
      return
    }
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return
    e.preventDefault()
    const items = [...panel.current.querySelectorAll('[role=menuitem]')]
    const i = items.indexOf(document.activeElement)
    items.at((i + (e.key === 'ArrowDown' ? 1 : -1)) % items.length)?.focus()
  }
  return (
    <>
      <button
        type="button"
        ref={trigger}
        className="neo-icon composer-add"
        aria-label="新增附件或引用"
        title="新增附件或引用"
        aria-haspopup="menu"
        aria-expanded={!!page}
        disabled={disabled}
        onClick={() => open(page ? '' : 'add')}
      >
        <Plus size={18} aria-hidden="true" />
      </button>
      {page &&
        !disabled &&
        createPortal(
          <div
            ref={panel}
            className="neo-composer-add-menu ih-menu-surface"
            role="menu"
            aria-label="新增附件或引用"
            onKeyDown={keyDown}
          >
            {page === 'chats' ? (
              <ConversationChoices
                nav={nav}
                scope={scope}
                current={current}
                back={() => open('add')}
                pick={(row) => run(() => references.conversation(row))}
              />
            ) : (
              <>
                <h4>新增</h4>
                {menuItem(Paperclip, '檔案', files, '文字、圖片或影片')}
                {menuItem(Folder, '資料夾', references.chooseFolder, '附上第一層項目名稱')}
                <button type="button" role="menuitem" className="ih-menu-item" onClick={() => open('chats')}>
                  <MessageCircle size={16} />
                  <span>引用對話</span>
                  <ChevronRight size={14} />
                </button>
                <h4>工作區</h4>
                {menuItem(Goal, '目標', () => showTool('goal'), '設定或查看長期目標')}
                {menuItem(ListChecks, '待辦', () => showTool('todos'))}
                {menuItem(BookOpen, '技能', () => showTool('skills'))}
              </>
            )}
          </div>,
          document.body,
        )}
    </>
  )
}
