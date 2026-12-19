import React, { useState, useRef, useEffect, useLayoutEffect } from 'react'
import {
  ArrowDown,
  ArrowUp,
  Archive,
  ChevronRight,
  Settings,
  Ellipsis,
  Folder,
  FolderPlus,
  Laptop,
  Pin,
  PinOff,
  Plus,
  Search,
  SquarePen,
  X,
} from 'lucide-react'
import { createPortal } from 'react-dom'
import { locale, uiText } from './ui-language.mjs'
import { folderLabel, projectRows } from './project-rows.mjs'
import { ArchiveConversations, ProjectSessions } from './ProjectSessions.jsx'
import './project-library.css'

function timeLabel(at) {
  if (!Number.isFinite(at)) return '—'
  const seconds = Math.max(0, Math.floor((Date.now() - at) / 1000))
  if (seconds < 60) return '剛剛'
  for (const [unit, step] of [
    ['year', 31536000],
    ['month', 2592000],
    ['week', 604800],
    ['day', 86400],
    ['hour', 3600],
    ['minute', 60],
  ]) {
    if (seconds >= step)
      return new Intl.NumberFormat(locale(), { style: 'unit', unit, unitDisplay: 'short' }).format(
        Math.floor(seconds / step),
      )
  }
}

function ProjectEditor({ nav, project, revision, close }) {
  const [name, rename] = useState(project?.name ?? '')
  const [folders, setFolders] = useState(project?.folders ?? [])
  const [primary, makePrimary] = useState(project?.primary?.id ?? null)
  const [busy, lock] = useState(false)
  const [error, issue] = useState('')
  const [draft] = useState(() => crypto.randomUUID())
  const modal = useRef(null),
    input = useRef(null),
    discard = useRef(nav.discard)
  const [saving, setSaving] = useState(false)
  const isStale = nav.state?.revision !== revision
  useLayoutEffect(() => {
    const node = modal.current
    const last = document.activeElement
    if (node.showModal) node.showModal()
    else node.setAttribute('open', '')
    input.current.focus()
    return () => {
      node.close?.()
      last?.focus?.({ preventScroll: true })
      void discard.current?.(draft)
    }
  }, [draft])
  async function pick() {
    if (busy) return
    lock(true)
    issue('')
    try {
      const result = await nav.pickSources(draft)
      if (!result?.opened) return
      const picked = result.sources.filter((row) => !folders.some((f) => f.id === row.id))
      if (!picked.length) {
        issue('所選資料夾已在來源清單中。')
        return
      }
      const attached = picked.some((row) =>
        nav.state.folders.some((f) => f.id === row.id && f.project && f.project !== project?.id),
      )
      if (attached) {
        issue('這個資料夾已屬於其他專案，請先解除歸屬。')
        return
      }
      setFolders([...folders, ...picked])
      if (!primary) makePrimary(picked[0].id)
      if (!name.trim() && !project) rename(folderLabel(picked[0]).slice(0, 128))
    } catch (e) {
      issue(e.message)
    } finally {
      lock(false)
    }
  }
  function remove(id) {
    const rest = folders.filter((f) => f.id !== id)
    setFolders(rest)
    if (primary === id) makePrimary(rest[0]?.id ?? null)
    issue('')
  }
  const blocked = busy || isStale || !name.trim() || (!primary && folders.length > 0)
  async function save(event) {
    event.preventDefault()
    if (blocked) return
    setSaving(true)
    lock(true)
    issue('')
    try {
      await nav.saveProject(draft, {
        project: project?.id ?? null,
        name: name.trim(),
        folderIds: folders.map((f) => f.id),
        primaryFolderId: primary,
        revision,
      })
      close(true)
    } catch (e) {
      issue(e.message)
    } finally {
      lock(false)
      setSaving(false)
    }
  }
  return createPortal(
    <dialog
      className="neo-project-editor"
      aria-labelledby="project-editor-title"
      ref={modal}
      onCancel={(e) => {
        e.preventDefault()
        if (!busy) close(false)
      }}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation()
          if (!busy && !e.nativeEvent.isComposing) {
            e.preventDefault()
            close(false)
          }
        }
      }}
    >
      <form onSubmit={save}>
        <header>
          <h2 id="project-editor-title">{project ? '編輯專案' : '建立專案'}</h2>
          <button
            type="button"
            disabled={busy}
            className="project-action"
            onClick={() => close(false)}
            aria-label="取消"
          >
            <X size={17} />
          </button>
        </header>
        <div className="project-editor-body">
          <label className="project-name-field">
            <span>專案名稱</span>
            <span>
              <Folder size={18} />
              <input
                ref={input}
                value={name}
                autoComplete="off"
                maxLength={128}
                placeholder="輸入專案名稱"
                disabled={busy}
                required
                onChange={(e) => rename(e.target.value)}
              />
            </span>
          </label>
          <div className="project-sources-heading">
            <strong>來源資料夾</strong>
            <span>
              <Laptop size={16} />
              這台電腦
            </span>
          </div>
          <div className="project-sources">
            {folders.map((folder) => (
              <div className="project-source" key={folder.id}>
                <Folder size={17} />
                <span title={folder.path}>
                  {folderLabel(folder)}
                  {folders.some((f) => f.id !== folder.id && folderLabel(f) === folderLabel(folder)) && (
                    <small className="project-source-path">{folder.path}</small>
                  )}
                </span>
                {folder.id === primary ? (
                  <span className="primary-source">主要</span>
                ) : (
                  <button
                    type="button"
                    className="make-primary"
                    disabled={busy}
                    onClick={() => makePrimary(folder.id)}
                    aria-label={'設為主要 ' + folderLabel(folder)}
                  >
                    設為主要
                  </button>
                )}
                <button
                  type="button"
                  className="project-action"
                  disabled={busy}
                  onClick={() => remove(folder.id)}
                  title={folder.path}
                  aria-label={'移除資料夾 ' + folderLabel(folder)}
                >
                  <X size={15} />
                </button>
              </div>
            ))}
            <button type="button" disabled={busy} className="project-add-source" onClick={pick}>
              <FolderPlus size={17} />
              新增資料夾
            </button>
          </div>
          {folders.length > 1 && <p>新對話從主要資料夾開始。代理可依核准模式讀寫其他來源。</p>}
          {isStale && !saving ? (
            <p role="alert">專案清單已更新，請重新開啟編輯。</p>
          ) : (
            error && <p role="alert">{error}</p>
          )}
        </div>
        <footer>
          <button className="project-primary" type="submit" disabled={blocked}>
            {project ? '儲存變更' : '建立專案'}
          </button>
        </footer>
      </form>
    </dialog>,
    document.body,
  )
}

export function ProjectLibrary({ nav, initial, opened }) {
  const [query, filter] = useState(nav?.tree?.library?.query ?? '')
  const [sort, order] = useState(nav?.tree?.library?.sort ?? { by: 'updatedAt', desc: true })
  // Both entrances share browsing state, never an in-progress edit or confirmation.
  useEffect(() => {
    if (nav?.tree) nav.tree.library = { query, sort }
  }, [nav?.tree, query, sort])
  const [editor, edit] = useState(null)
  const [menu, showMenu] = useState(null)
  const [confirm, ask] = useState(null)
  const [error, issue] = useState('')
  const [busy, lock] = useState(false)
  const [archive, showArchive] = useState(null)
  const [expanded, expand] = useState(null)
  const overlay = useRef(null)
  useEffect(() => {
    if (!initial || !nav.state) return
    const item = initial === 'create' ? null : projectRows(nav.state).find((row) => row.id === initial)
    if (item !== undefined) start(item)
    opened?.()
  }, [initial, nav.state])
  useLayoutEffect(() => {
    const group = overlay.current
    if (!menu || !group) return
    const popover = group.querySelector('.project-popover')
    const pane = group.closest('.neo-navigation-page')
    function place() {
      const row = group.getBoundingClientRect()
      const bounds = pane?.getBoundingClientRect()
      const above = row.top - (bounds?.top ?? 0) - 12
      const below = (bounds?.bottom ?? window.innerHeight) - row.bottom - 12
      const upward = below < popover.scrollHeight + 2 && above > below
      popover.classList.toggle('above', upward)
      popover.style.maxHeight = Math.max(64, upward ? above : below) + 'px'
    }
    place()
    const dismiss = (e) => {
      if (!group.contains(e.target)) showMenu(null)
    }
    window.addEventListener('pointerdown', dismiss, true)
    window.addEventListener('focusin', dismiss, true)
    window.addEventListener('resize', place)
    pane?.addEventListener('scroll', place, { passive: true })
    return () => {
      window.removeEventListener('pointerdown', dismiss, true)
      window.removeEventListener('focusin', dismiss, true)
      window.removeEventListener('resize', place)
      pane?.removeEventListener('scroll', place)
    }
  }, [menu, nav?.state?.revision])
  const needle = query.trim().toLocaleLowerCase()
  const rows = projectRows(nav?.state, nav?.tree).filter(
    (p) =>
      !needle ||
      [p.name, ...p.folders.map((f) => f.path), ...p.folders.map(folderLabel)].some((v) =>
        v.toLocaleLowerCase().includes(needle),
      ),
  )
  rows.sort(
    (a, b) =>
      Number(!!b.pinned) - Number(!!a.pinned) ||
      (sort.desc ? -1 : 1) *
        (sort.by === 'name'
          ? a.name.localeCompare(b.name, locale(), { numeric: true })
          : (a.updatedAt ?? 0) - (b.updatedAt ?? 0)),
  )
  function sortBy(by) {
    order({ by, desc: sort.by === by ? !sort.desc : by === 'updatedAt' })
  }
  function closeMenuToTrigger() {
    // The menu item unmounts before showModal() records the return focus.
    overlay.current?.querySelector('button')?.focus({ preventScroll: true })
    showMenu(null)
  }
  function start(row) {
    issue('')
    closeMenuToTrigger()
    ask(null)
    edit({ project: row, revision: nav.state.revision })
  }
  async function action(command) {
    if (busy) return
    issue('')
    lock(true)
    showMenu(null)
    try {
      await nav.edit(command)
      ask(null)
    } catch (e) {
      issue(e.message)
    } finally {
      lock(false)
    }
  }
  const Direction = sort.desc ? ArrowDown : ArrowUp
  const disabled = busy || !nav?.state
  function pin(row) {
    return action(
      row.single
        ? { action: 'pin-folder', folderId: row.primary.id, pinned: !row.pinned }
        : { action: 'pin', project: row.id, pinned: !row.pinned },
    )
  }
  function compose(row) {
    showMenu(null)
    if (row.primary) nav.compose(row.primary)
    else start(row)
  }
  const selected = rows.find((p) => p.id === archive)
  return (
    <div
      className="project-library"
      onKeyDown={(e) => {
        if (e.key === 'Escape' && (menu || confirm)) {
          e.preventDefault()
          closeMenuToTrigger()
          ask(null)
        }
      }}
    >
      <header>
        <h1>專案</h1>
        <label className="project-search">
          <Search size={15} />
          <input
            type="search"
            value={query}
            onChange={(e) => filter(e.target.value)}
            placeholder="搜尋專案"
            aria-label="搜尋專案"
          />
        </label>
        <button className="project-primary" disabled={disabled} onClick={() => start(null)}>
          <Plus size={16} />
          建立
        </button>
      </header>
      <div className="project-columns">
        <button type="button" onClick={() => sortBy('name')}>
          名稱{sort.by === 'name' && <Direction size={13} />}
        </button>
        <button type="button" onClick={() => sortBy('updatedAt')}>
          已更新{sort.by === 'updatedAt' && <Direction size={13} />}
        </button>
      </div>
      {(error || nav?.error || nav?.openError) && <p role="alert">{error || nav.error || nav.openError}</p>}
      {rows.map((row) => (
        <div className="project-record" key={row.id} data-project-id={row.id}>
          <div className="project-row">
            <button
              type="button"
              className="project-title"
              aria-expanded={expanded === row.id}
              disabled={disabled}
              onClick={() => {
                if (!row.primary) start(row)
                else expand(expanded === row.id ? null : row.id)
              }}
              title={row.folders.map((f) => f.path).join('\n') || row.name}
            >
              <Folder size={16} />
              <span>{row.name}</span>
              {row.folders.length > 0 && <Laptop size={15} aria-label="這台電腦" />}
              {row.folders.length > 1 && (
                <small>{uiText('{count} 個來源', { count: row.folders.length })}</small>
              )}
              <ChevronRight className="project-caret" size={15} />
            </button>
            <span
              className="project-updated"
              title={row.updatedAt ? new Date(row.updatedAt).toLocaleString(locale()) : ''}
            >
              {timeLabel(row.updatedAt)}
            </span>
            <div className="project-actions">
              <div ref={menu === row.id ? overlay : undefined} className="project-more">
                <button
                  type="button"
                  className="project-action"
                  aria-label={'更多選項 ' + row.name}
                  aria-expanded={menu === row.id}
                  disabled={disabled}
                  onClick={() => showMenu(menu === row.id ? null : row.id)}
                >
                  <Ellipsis size={17} />
                </button>
                {menu === row.id && (
                  <div
                    className="project-popover"
                    role="group"
                    aria-label="專案操作"
                    onKeyDown={(event) => {
                      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
                      event.preventDefault()
                      const buttons = [...event.currentTarget.querySelectorAll('button:enabled')]
                      const i = buttons.indexOf(event.target) + (event.key === 'ArrowDown' ? 1 : -1)
                      buttons[
                        event.key === 'Home'
                          ? 0
                          : event.key === 'End'
                            ? buttons.length - 1
                            : (i + buttons.length) % buttons.length
                      ]?.focus()
                    }}
                  >
                    <button onClick={() => compose(row)}>
                      <SquarePen size={15} />
                      新對話
                    </button>
                    <button onClick={() => pin(row)}>
                      {row.pinned ? <PinOff size={15} /> : <Pin size={15} />}
                      {row.pinned ? '取消釘選專案' : '釘選專案'}
                    </button>
                    <button onClick={() => start(row)}>
                      <Settings size={15} />
                      編輯專案
                    </button>
                    <button
                      onClick={() => {
                        closeMenuToTrigger()
                        showArchive(row.id)
                      }}
                    >
                      <Archive size={15} />
                      封存對話
                    </button>
                    <button
                      onClick={() => {
                        showMenu(null)
                        ask({ id: row.id, revision: nav.state.revision })
                      }}
                    >
                      <X size={15} />
                      移除專案
                    </button>
                  </div>
                )}
              </div>
              <button
                type="button"
                className="project-action"
                aria-label={(row.pinned ? '取消釘選 ' : '釘選 ') + row.name}
                aria-pressed={!!row.pinned}
                title={row.pinned ? '取消釘選' : '釘選'}
                disabled={disabled}
                onClick={() => pin(row)}
              >
                {row.pinned ? <PinOff size={16} /> : <Pin size={16} />}
              </button>
              <button
                type="button"
                className="project-action"
                aria-label={'新增對話 ' + row.name}
                title="新增對話"
                disabled={disabled || nav.opening}
                onClick={() => compose(row)}
              >
                <SquarePen size={16} />
              </button>
            </div>
          </div>
          {expanded === row.id && (
            <div className="project-chats">
              <ProjectSessions nav={nav} project={row} close={() => {}} />
            </div>
          )}
          {confirm?.id === row.id && confirm.revision === nav.state.revision && (
            <div className="project-removal">
              <span>從清單移除專案和來源資料夾？檔案和對話都會保留。</span>
              <button disabled={busy} onClick={() => ask(null)}>
                取消
              </button>
              <button
                disabled={busy}
                onClick={() =>
                  action(
                    row.single
                      ? { action: 'forget', folderId: row.primary.id }
                      : { action: 'remove-project', project: row.id },
                  )
                }
              >
                移除專案
              </button>
            </div>
          )}
        </div>
      ))}
      {!rows.length && (
        <p className="project-empty">
          {needle ? '找不到符合的專案或工作區。' : '建立專案來整理對話和來源資料夾。'}
        </p>
      )}
      {editor && (
        <ProjectEditor
          nav={nav}
          {...editor}
          close={(saved) => {
            edit(null)
            if (saved) filter('')
          }}
        />
      )}
      {selected && <ArchiveConversations nav={nav} project={selected} close={() => showArchive(null)} />}
    </div>
  )
}
