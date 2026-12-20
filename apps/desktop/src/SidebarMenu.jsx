import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  Archive,
  ArchiveRestore,
  Copy,
  FolderOpen,
  Folders,
  ListCollapse,
  MessageSquarePlus,
  Pencil,
  Pin,
  PinOff,
  Settings2,
  SquarePen,
} from 'lucide-react'
import { SettingsDialog } from '../build/retained.mjs'
import { ui, uiText } from './ui-language.mjs'

// Use the same actions for the row menu and a secondary mouse click. The anchor
// stays with its row even when a long title is clipped or two titles coincide.
export function RowMenu({ menu, dismiss }) {
  const ref = useRef(null)
  useLayoutEffect(() => {
    const node = ref.current
    const { anchor, point } = menu
    const rect = anchor.getBoundingClientRect()
    const w = node.offsetWidth,
      h = node.offsetHeight
    const x = point?.x ?? rect.right - w
    const y = point?.y ?? rect.bottom + 3
    node.style.left = Math.max(6, Math.min(window.innerWidth - w - 6, x)) + 'px'
    node.style.top = Math.max(6, y + h + 6 <= window.innerHeight ? y : (point?.y ?? rect.top) - h - 3) + 'px'
    node.querySelector('button:not(:disabled)')?.focus({ preventScroll: true })
    const away = (e) => {
      if (!node.contains(e.target) && !anchor.contains(e.target)) dismiss()
    }
    const close = () => dismiss()
    const scroll = (e) => {
      if (!node.contains(e.target)) close()
    }
    document.addEventListener('pointerdown', away, true)
    document.addEventListener('focusin', away)
    document.addEventListener('scroll', scroll, true)
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    return () => {
      document.removeEventListener('pointerdown', away, true)
      document.removeEventListener('focusin', away)
      document.removeEventListener('scroll', scroll, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
    }
  }, [menu])
  function handleKey(event) {
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.stopPropagation()
      if (event.key === 'Escape') event.preventDefault()
      dismiss()
      menu.anchor.focus({ preventScroll: true })
      return
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const items = [...ref.current.querySelectorAll('button:not(:disabled)')]
    const current = items.indexOf(document.activeElement)
    const next =
      event.key === 'Home' ? 0 : event.key === 'End' ? -1 : current + (event.key === 'ArrowUp' ? -1 : 1)
    items.at(next % items.length)?.focus()
  }
  return createPortal(
    <div
      ref={ref}
      className="neo-row-menu ih-menu-surface"
      role="menu"
      aria-label={menu.label}
      onKeyDown={handleKey}
      onContextMenu={(e) => e.preventDefault()}
    >
      {menu.items.map(([label, Icon, run, divider]) => (
        <React.Fragment key={label}>
          {divider && <hr />}
          <button
            type="button"
            role="menuitem"
            tabIndex={-1}
            className="ih-menu-item"
            onClick={() => {
              dismiss()
              menu.anchor.focus({ preventScroll: true })
              run()
            }}
          >
            <Icon size={15} aria-hidden="true" />
            {ui(label)}
          </button>
        </React.Fragment>
      ))}
    </div>,
    document.body,
  )
}

function Rename({ nav, target, close, onSaved }) {
  const { name, project, conversation } = target
  const folder = conversation ? project.folders.find((f) => f.id === conversation.folderId) : project.primary
  const [text, setText] = useState(name)
  const [expected, load] = useState(null)
  const [error, issue] = useState('')
  const [busy, lock] = useState(false)
  const input = useRef(null)
  useEffect(() => {
    let active = true
    if (conversation) {
      void nav.bridge.request('navigation/title', conversation).then(
        (value) => {
          if (!active) return
          load(value)
          setText(value.title || name)
        },
        (e) => {
          if (active) issue(e.message)
        },
      )
    }
    return () => {
      active = false
    }
  }, [conversation])
  const ready = !conversation || !!expected
  useLayoutEffect(() => {
    if (ready) input.current?.select()
  }, [ready])
  async function save() {
    if (!ready || busy || !text.trim()) return
    lock(true)
    issue('')
    try {
      if (conversation) {
        const saved = await nav.bridge.request('navigation/rename', {
          ...conversation,
          expected,
          title: text,
        })
        onSaved?.(conversation, saved.title)
      } else {
        await nav.edit(
          project.single
            ? { action: 'label', folderId: project.primary.id, name: text }
            : { action: 'rename', project: project.id, name: text },
          target.revision,
        )
      }
      close()
    } catch (err) {
      issue(err.message)
      lock(false)
    }
  }
  return (
    <SettingsDialog
      title={conversation ? '重新命名會話' : '重新命名專案'}
      className="neo-title-edit"
      initialFocusSelector=".neo-title-name"
      busy={busy}
      closeLabel="關閉標題編輯"
      onClose={close}
    >
      {folder && (
        <p className="neo-rename-source" dir="auto">
          {folder.path}
        </p>
      )}
      <label>
        {conversation ? '會話標題' : '專案名稱'}
        <input
          className="neo-title-name"
          ref={input}
          value={text}
          readOnly={!ready || busy}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && e.keyCode !== 229) {
              e.preventDefault()
              void save()
            }
          }}
        />
      </label>
      {error && <p role="alert">{error}</p>}
      <div className="neo-price-actions">
        <button className="neo-action" type="button" onClick={close} disabled={busy}>
          取消
        </button>
        <button className="neo-action" type="button" onClick={save} disabled={!ready || busy || !text.trim()}>
          儲存
        </button>
      </div>
    </SettingsDialog>
  )
}

export function sessionMarker(project, folder, s, change) {
  return {
    project: project.single ? null : project.id,
    folderIds: project.folders.map((row) => row.id),
    sessions: [{ folderId: folder.id, id: s.id, birth: s.birth }],
    ...change,
  }
}

export function useSidebarMenu({ nav, manage, onRenamed, onReference, openArchive, collapseAll }) {
  const [menu, show] = useState(null)
  const [rename, edit] = useState(null)
  const [notice, tell] = useState(null)
  const busy = useRef(false)
  useEffect(() => {
    if (!notice || notice.error) return
    const timer = setTimeout(() => tell(null), notice.undo ? 8500 : 3000)
    return () => clearTimeout(timer)
  }, [notice])
  async function run(task, result) {
    if (busy.current) return
    busy.current = true
    tell(null)
    try {
      await task()
      if (result) tell(result)
    } catch (error) {
      tell({ error: error.message })
    } finally {
      busy.current = false
    }
  }
  function place(event, key, label, items) {
    event.preventDefault()
    event.stopPropagation()
    if (menu?.key === key && event.type === 'click') return show(null)
    const container = event.currentTarget
    const anchor = container.matches('button') ? container : container.querySelector('button')
    const point =
      event.type === 'contextmenu' && (event.clientX || event.clientY)
        ? { x: event.clientX, y: event.clientY }
        : null
    show({ key, anchor, point, label, items: items.filter(Boolean) })
  }
  function projectMenu(event, project) {
    const { id, name, single, pinned, primary } = project
    const folderId = primary?.id
    const pin = () =>
      run(() =>
        nav.edit(
          single
            ? { action: 'pin-folder', folderId, pinned: !pinned }
            : { action: 'pin', project: id, pinned: !pinned },
        ),
      )
    const location = (kind) => nav.bridge.request(kind, { folderId })
    place(event, id, ui('專案操作'), [
      primary && ['新增對話', SquarePen, () => nav.compose(primary)],
      [pinned ? '取消釘選專案' : '釘選專案', pinned ? PinOff : Pin, pin],
      ['重新命名專案', Pencil, () => edit({ name, project, revision: nav.state.revision })],
      primary && ['在檔案總管中顯示', FolderOpen, () => run(() => location('navigation/reveal')), true],
      primary && [
        '複製資料夾路徑',
        Copy,
        () => run(() => location('navigation/copy'), { text: ui('已複製路徑') }),
      ],
      ['管理專案', Settings2, () => manage(false, id), true],
      primary && ['查看已封存的對話', ArchiveRestore, () => openArchive(id)],
    ])
  }
  function sessionMenu(event, project, row, key) {
    const { folder, s, name, pinned, approval, marker } = row
    const conversation = { folderId: folder.id, sessionId: s.id, birth: s.birth }
    const mark = (options) => sessionMarker(project, folder, s, options)
    const archive = () =>
      run(() => nav.edit(mark({ action: 'archive', archived: true })), {
        text: uiText('已封存「{name}」', { name }),
        undo: mark({ action: 'archive', archived: false }),
      })
    place(event, key, ui('對話操作'), [
      onReference && !row.selected && ['引用到目前對話', MessageSquarePlus, () => onReference(row)],
      [
        pinned ? '取消釘選對話' : '釘選對話',
        pinned ? PinOff : Pin,
        () => run(() => nav.edit(mark({ action: 'pin-session', pinned: !pinned }))),
      ],
      ['重新命名', Pencil, () => edit({ name, project, conversation })],
      !approval && marker !== 'question/pending' && !row.running && ['封存對話', Archive, archive, true],
    ])
  }
  function sectionMenu(event) {
    place(event, 'projects', ui('專案操作'), [
      ['管理專案', Folders, () => manage()],
      ['全部收合', ListCollapse, collapseAll],
    ])
  }
  return {
    projectMenu,
    sessionMenu,
    references: Boolean(onReference),
    sectionMenu,
    restore: (project, folder, session) =>
      run(() => nav.edit(sessionMarker(project, folder, session, { action: 'archive', archived: false }))),
    current: menu?.key,
    popup: (
      <>
        {menu && <RowMenu menu={menu} dismiss={() => show(null)} />}
        {rename && <Rename nav={nav} target={rename} close={() => edit(null)} onSaved={onRenamed} />}
      </>
    ),
    notice: notice && (
      <div className="neo-sidebar-notice" role={notice.error ? 'alert' : 'status'}>
        <span title={notice.error || notice.text}>{notice.error || notice.text}</span>
        {notice.undo && (
          <button type="button" onClick={() => run(() => nav.edit(notice.undo))}>
            復原
          </button>
        )}
        {notice.error && (
          <button type="button" onClick={() => tell(null)}>
            關閉
          </button>
        )}
      </div>
    ),
  }
}
