import { uiText } from './ui-language.mjs'
import { ComposerDrag } from './reference-gesture.mjs'
import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronRight, CodeXml, Ellipsis, Eye, File, FolderOpen, ListTree, Pin, RefreshCw, Search } from 'lucide-react'
import { RelatedCodeSearch } from './RelatedCode.jsx'
import { fileHints, treeRefresh, treeSubscriptions } from './file-hints.mjs'
import { FileContentSearch } from './FileContentSearch.jsx'
import { FileReferenceAction, selectedSourceOffset } from './FileReferences.jsx'
import { fileSelectionLabel, fileSelectionLines, fileSelectionPath, SelectionRegion } from './selection-draft.jsx'
import { continuesFile, locateText, locationPages } from './file-preview-navigation.mjs'
import { CopyFilePath, FileFocus, useFileFind } from './FilePreviewTools.jsx'
import { MatchedText } from './MatchedText.jsx'
import { ProjectCommand } from './ProjectCommand.jsx'
import { RowMenu, isMenuKey } from './RowMenu.jsx'
import { DocumentPreview } from './DocumentPreview.jsx'
import { ImagePreview } from './ImagePreview.jsx'
import { PdfPreview } from './PdfPreview.jsx'
import { displayPath } from './document-links.mjs'
import { documentReadLimit, fileKind, missingFileError, previewFailure, readReport } from './file-presentation.mjs'
export { MatchedText } from './MatchedText.jsx'

function FileRows({ tree, query, depth, flat = false }) {
  const drag = React.useContext(ComposerDrag)
  const [page, setPage] = useState({ items: [], next: null, loading: true })
  const [cursor, setCursor] = useState(null)
  useEffect(() => {
    let active = true
    setPage((p) => ({ ...p, loading: true, error: undefined }))
    const finished = tree.refresh.begin()
    void tree.bridge
      .request('suggestFiles', {
        sessionId: tree.sessionId,
        pickerId: tree.pickerId,
        surface: 'sidebar',
        tree: true,
        query,
        cursor: cursor ?? undefined,
      })
      .then((data) => {
        if (active)
          setPage((p) => ({
            items: cursor ? [...p.items, ...data.items] : data.items,
            next: data.nextCursor,
            revision: data.revision,
            partial: !!(data.skippedNames || data.unreadableDirectories),
            loading: false,
          }))
      })
      .catch((e) => {
        if (active) setPage((p) => ({ ...p, loading: false, error: e.message }))
      })
      .finally(finished)
    return () => {
      active = false
      finished(false)
    }
  }, [tree.bridge, tree.sessionId, tree.pickerId, tree.refresh, query, cursor])
  return (
    <>
      {page.items.map((item, i) => {
        const dir = item.kind === 'directory',
          expanded = tree.expanded.has(item.path)
        const label = flat ? item.path : item.path.replace(/\/$/, '').split('/').at(-1)
        return (
          <React.Fragment key={item.path}>
            <button
              type="button"
              className="neo-file-row"
              onPointerDown={(e) => drag?.(e, {
                kind: dir ? 'folder' : 'file', path: item.path, revision: page.revision,
              }, label)}
              role="treeitem"
              tabIndex={tree.focusPath === item.path || (!tree.focusPath && depth === 1 && i === 0) ? 0 : -1}
              data-path={item.path}
              aria-level={depth}
              aria-expanded={dir ? expanded : undefined}
              aria-selected={tree.path === item.path}
              title={item.path}
              aria-haspopup={tree.menu ? 'menu' : undefined}
              onContextMenu={e => tree.menu?.(e, item, page.revision)}
              onKeyDown={e => { if (isMenuKey(e)) tree.menu?.(e, item, page.revision) }}
              style={{ paddingInlineStart: 8 + 12 * (depth - 1) }}
              onFocus={() => tree.focus(item.path)}
              onClick={() => (dir ? tree.toggle(item.path) : tree.choose(item.path, page.revision, false))}
              onDoubleClick={() => {
                if (!dir) tree.choose(item.path, page.revision, true)
              }}
            >
              {dir ? expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} /> : <File size={13} />}
              <span>{label}</span>
            </button>
            {dir && expanded && (
              <div role="group">
                <FileRows tree={tree} query={item.path} depth={depth + 1} />
              </div>
            )}
          </React.Fragment>
        )
      })}
      {page.error && <p role="alert">{page.error}</p>}
      {page.loading && <small role="status">正在讀取…</small>}
      {!page.loading && !page.error && !page.items.length && (
        <small>{flat ? '沒有符合的檔案。' : '空目錄'}</small>
      )}
      {page.next && (
        <button className="neo-show-more" disabled={page.loading} onClick={() => setCursor(page.next)}>
          顯示更多
        </button>
      )}
      {page.partial && depth === 1 && <small>部分路徑無法列出。</small>}
    </>
  )
}

function FileNavigator({
  showJob,
  live,
  bridge,
  sessionId,
  workspace,
  path,
  choose,
  query,
  setQuery,
  toggleTree,
  placeholder,
  selectedHit,
  fileActions,
  chooseDocument,
}) {
  const [menu, setMenu] = useState(null)
  const [pickerId, setPickerId] = useState(() => crypto.randomUUID())
  const [filter, setFilter] = useState(query),
    [expanded, setExpanded] = useState(() => new Set()),
    [focusPath, focus] = useState('')
  const root = useRef(null)
  const [contentMode, setContentMode] = useState(false)
  const [watchIssue, setWatchIssue] = useState('')
  const [listReady, setListReady] = useState(!live)
  const [retry, retryWatch] = useState(0)
  const refresh = useMemo(() => treeRefresh(() => setPickerId(crypto.randomUUID())), [])
  const subscriptions = useRef()
  useLayoutEffect(() => {
    if (!live || contentMode) return
    // Give a prompt native watch the first frame. An unresolved watch never holds
    // the tree until its acknowledgement; the eventual acknowledgement reconciles it.
    const firstFrame = setTimeout(() => setListReady(true), 16)
    const current = treeSubscriptions(bridge, sessionId, refresh, (issue, ready) => {
      setWatchIssue(issue)
      if (ready) {
        clearTimeout(firstFrame)
        setListReady(true)
      }
    })
    subscriptions.current = current
    return () => {
      clearTimeout(firstFrame)
      subscriptions.current = null
      current.close()
      refresh.reset()
    }
  }, [bridge, sessionId, live, contentMode, retry, refresh])
  useLayoutEffect(() => {
    subscriptions.current?.sync(expanded)
  }, [expanded, bridge, sessionId, live, contentMode, retry])
  function reload() {
    refresh.reset()
    setListReady(!watchIssue)
    if (watchIssue) {
      setWatchIssue('')
      retryWatch((n) => n + 1)
    }
    setPickerId(crypto.randomUUID())
  }
  useEffect(() => {
    const timer = setTimeout(() => {
      setFilter(query.trim())
      focus('')
    }, 60)
    return () => clearTimeout(timer)
  }, [query])
  useEffect(() => {
    if (contentMode) return
    return () => {
      void bridge.request('closeFilePicker', { sessionId, pickerId, surface: 'sidebar' }).catch(() => {})
    }
  }, [bridge, sessionId, pickerId, contentMode])
  const toggle = (key) =>
    setExpanded((old) => {
      const next = new Set(old)
      if (next.has(key)) next.delete(key)
      else next.add(key)
      return next
    })
  function rowMenu(e, item, revision, hit) {
    const { path } = item
    const folder = item.kind === 'directory'
    const expandedHere = expanded.has(path)
    const open = folder
      ? [[expandedHere ? '收合資料夾' : '展開資料夾', expandedHere ? ChevronDown : ChevronRight, () => toggle(path)]]
      : [['開啟檔案', File, () => choose(path, revision, false, hit)],
          ['固定開啟', Pin, () => choose(path, revision, true, hit)]]
    e.preventDefault()
    e.stopPropagation()
    setMenu({
      anchor: e.currentTarget, point: e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : null,
      label: uiText(folder ? '資料夾操作' : '檔案操作'),
      items: [...open, ...fileActions({ path, kind: folder ? 'folder' : 'file', revision, version: hit?.version })],
    })
  }
  function onKey(e) {
    if (e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229) return
    const rows = [...root.current.querySelectorAll('[role=treeitem]')],
      i = rows.indexOf(e.target)
    if (i < 0) return
    const row = rows[i],
      isDir = row.hasAttribute('aria-expanded'),
      key = row.dataset.path
    let target
    switch (e.key) {
      case 'ArrowDown':
        target = rows[Math.min(rows.length - 1, i + 1)]
        break
      case 'ArrowUp':
        target = rows[Math.max(0, i - 1)]
        break
      case 'Home':
        target = rows[0]
        break
      case 'End':
        target = rows.at(-1)
        break
      case 'ArrowRight':
        if (isDir && !expanded.has(key)) toggle(key)
        else if (isDir) target = rows[i + 1]
        break
      case 'ArrowLeft':
        if (isDir && expanded.has(key)) toggle(key)
        else target = rows.find((r) => r.dataset.path === key.replace(/\/$/, '').replace(/[^/]*$/, ''))
        break
      case 'Enter':
        if (!isDir) {
          e.preventDefault()
          row.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
          return
        }
        return
      default:
        return
    }
    e.preventDefault()
    target?.focus()
  }
  return (
    <section className="neo-file-navigator" aria-label="檔案樹">
      {menu && <RowMenu menu={menu} dismiss={() => setMenu(null)} />}
      {!contentMode && watchIssue && <small role="status">{watchIssue}</small>}
      <header>
        <button
          className="neo-icon"
          aria-label="收合檔案樹"
          title="收合檔案樹"
          disabled={placeholder}
          onClick={toggleTree}
        >
          <ListTree size={15} />
        </button>
        <strong title={workspace}>{workspace?.split(/[\\/]/).at(-1) ?? '工作區'}</strong>
        {chooseDocument && <button className="neo-icon" type="button" onClick={chooseDocument}
          aria-label={uiText('開啟工作區檔案')} title={uiText('開啟工作區檔案') + ' · Ctrl+O'}>
          <FolderOpen size={14} /></button>}
        {!contentMode && (
          <button className="neo-icon" title="重新整理檔案" aria-label="重新整理檔案" onClick={reload}>
            <RefreshCw size={13} />
          </button>
        )}
      </header>
      <div className="neo-file-search-modes" role="group" aria-label="搜尋方式">
        <button
          type="button"
          aria-pressed={!contentMode}
          onClick={() => {
            if (contentMode) {
              if (live) {
                setWatchIssue('')
                setListReady(false)
              }
              setPickerId(crypto.randomUUID())
              setContentMode(false)
            }
          }}
        >
          檔名
        </button>
        <button type="button" aria-pressed={contentMode === true} onClick={() => setContentMode(true)}>
          內容
        </button>
        <button
          type="button"
          aria-pressed={contentMode === 'related'}
          onClick={() => setContentMode('related')}
        >
          相關程式碼
        </button>
      </div>
      {contentMode === 'related' ? (
        <RelatedCodeSearch bridge={bridge} sessionId={sessionId} showJob={showJob} />
      ) : contentMode ? (
        <FileContentSearch bridge={bridge} sessionId={sessionId} choose={choose} selected={selectedHit}
          rowMenu={fileActions && rowMenu} />
      ) : (
        <>
          <label className="neo-tree-search">
            <Search size={14} />
            <input
              type="search"
              aria-label="篩選檔案"
              placeholder="篩選檔案"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault()
                  root.current?.querySelector('[role=treeitem]')?.focus()
                }
              }}
            />
          </label>
          <div role="tree" className="neo-file-tree" aria-label="專案檔案" ref={root} onKeyDown={onKey}>
            {listReady ? (
              <FileRows
                key={pickerId + ' ' + filter}
                query={filter}
                depth={1}
                flat={!!filter}
                tree={{
                  bridge,
                  sessionId,
                  pickerId,
                  choose,
                  expanded,
                  toggle,
                  focusPath,
                  focus,
                  path,
                  refresh,
                  menu: fileActions && rowMenu,
                }}
              />
            ) : (
              <small role="status">正在讀取…</small>
            )}
          </div>
        </>
      )}
    </section>
  )
}

export function WorkspaceFileBrowser({
  live,
  bridge,
  sessionId,
  workspace,
  path,
  selection,
  choose,
  showJob,
  showLanguage,
  query,
  setQuery,
  store, fileActions, openDocument, openExternal, openLink, chooseDocument, memory,
}) {
  const [treeOpen, setTreeOpen] = useState(!path)
  const shown = !path || treeOpen
  return (
    <div className={'neo-file-workbench' + (shown ? ' with-tree' : '')}>
      {shown && (
        <FileNavigator
          key={JSON.stringify([sessionId, workspace, live])}
          showJob={showJob}
          live={live}
          bridge={bridge}
          sessionId={sessionId}
          workspace={workspace}
          path={path}
          choose={choose}
          query={query}
          setQuery={setQuery}
          placeholder={!path}
          fileActions={fileActions}
          chooseDocument={chooseDocument}
          toggleTree={() => setTreeOpen(false)}
          selectedHit={selection?.hit}
        />
      )}
      {path ? (
        <div className="neo-file-document">
          <SidebarFile
            live={live}
            key={JSON.stringify([sessionId, path, selection?.sequence])}
            bridge={bridge}
            sessionId={sessionId}
            path={path}
            revision={selection?.revision}
            hit={selection?.hit}
            location={selection?.location}
            workspace={workspace}
            memory={memory}
            fileActions={fileActions}
            openExternal={openExternal}
            openLink={openLink}
            openDocument={openDocument && ((name, position) => {
              store?.pin('file:' + path)
              openDocument(name, position)
            })}
            expandTree={!shown ? () => setTreeOpen(true) : undefined}
            choose={choose}
            showJob={showJob}
            showLanguage={showLanguage}
          />
        </div>
      ) : (
        <div className="neo-file-empty">
          <FolderOpen size={24} />
          <strong>開啟檔案</strong>
          <span>選取要開啟的檔案</span>
        </div>
      )}
    </div>
  )
}

export function SidebarFile({
  live, bridge, sessionId, path, revision, hit, location, showJob, showLanguage, choose,
  fileActions, openDocument, openLink, openExternal, workspace, expandTree, memory,
}) {
  const fallback = useRef({})
  const bookmark = memory ?? fallback.current
  const type = fileKind(path)
  const binary = type === 'image' || type === 'pdf'
  const styled = ['html', 'markdown', 'table', 'svg'].includes(type)
  const [showRaw, setRaw] = useState(() => bookmark.raw ?? (!!hit || !!location?.line))
  const [shownText, setShownText] = useState('')
  const [menu, setMenu] = useState(null)
  const header = useRef(null)
  const code = useRef(null),
    [point, setPoint] = useState(null)
  const selectSymbol = () =>
    setPoint(
      file && {
        version: file.version,
        selection: selectedSourceOffset(code.current, file, window.getSelection()),
      },
    )
  const [refresh, setRefresh] = useState(0)
  const [loadedRefresh, setLoadedRefresh] = useState(0)
  const [file, setFile] = useState(null)
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState('')
  const owner = useRef(null)
  const pending = useRef(false)
  const { line, endLine, column } = location ?? {}
  // Line suffixes are valid text coordinates only. Some generated links
  // attach them to every file, including a document or picture.
  const linked = !binary && !!location?.line
  const destination = useMemo(() => linked ? { line, endLine, column } : undefined, [linked, line, endLine, column])
  const pinned = !refresh && !destination && hit
  const anchor = pinned?.kind === 'version' ? undefined : pinned
  const start = anchor
    ? Number.isSafeInteger(anchor.lineOffset) && anchor.offset - anchor.lineOffset < 4096
      ? anchor.lineOffset
      : anchor.offset
    : 0
  const [watchText, reportWatch] = useState('')
  const [outdated, setOutdated] = useState(false)
  const [missing, setMissing] = useState(false)
  const reader = useMemo(() => ({}), [bridge, sessionId, live, path, revision, hit, destination])
  const lastRead = useRef(null)
  const position = useMemo(() => file && destination &&
    locateText(file.content, destination, file.nextOffset !== undefined), [file, destination])
  const canRead = styled && file?.offset === 0 && file.nextOffset === undefined && file.totalBytes <= documentReadLimit
  const reading = canRead && !showRaw
  const find = useFileFind(binary || (reading && type === 'svg') ? null :
    reading ? { ...file, content: shownText } : file, reading)
  const fileOptions = missing ? [] : fileActions?.({ path, kind: 'file', version: file?.version, revision: file?.revision ?? revision }) ?? []
  function viewMenu(e) {
    if (!fileOptions.length) return
    e.preventDefault()
    e.stopPropagation()
    const anchor = e.target.closest('button,.neo-pdf-viewport,.neo-image-viewport') ??
      e.currentTarget.querySelector('.neo-file-more') ?? e.currentTarget
    setMenu({ anchor, point: e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : null,
      label: uiText('檔案操作'), items: fileOptions })
  }
  function switchMode(raw) {
    bookmark.raw = raw
    setRaw(raw)
  }
  useLayoutEffect(() => {
    setMenu(null)
    if (!file || reading || binary) return
    const document = header.current?.closest('.neo-file-document')
    if (!document) return
    if (!linked && !anchor) document.scrollTop = bookmark.sourceTop ?? 0
    const remember = () => { bookmark.sourceTop = document.scrollTop }
    document.addEventListener('scroll', remember)
    return () => document.removeEventListener('scroll', remember)
  }, [file?.version, file?.path, file?.revision, reading, binary, bookmark])
  const focus = find.querying ? find.match : position?.start !== undefined ? position : null
  const shownAnchor = anchor && file?.offset === start && anchor.version === file.version && anchor.path === file.path && anchor
  const shownLocation = find.querying ? find.match && fileSelectionLines(file, anchor, find.match) :
    position?.start !== undefined ? destination : shownAnchor

  async function forward(page, token, limit) {
    for (let n = 0; n < limit && page.nextOffset !== undefined; n++) {
      const next = await bridge.request('previewFile', {
        sessionId, path, offset: page.nextOffset, version: page.version,
        ...(page.revision && { revision: page.revision }),
      })
      if (owner.current !== token) return
      if (!continuesFile(page, next)) throw Error(uiText('檔案版本已改變，請重新整理。'))
      page = { ...next, offset: page.offset, content: page.content + next.content }
      setFile(page)
      if (!destination || !locateText(page.content, destination, page.nextOffset !== undefined).pending) break
    }
  }

  function pause() {
    // Let an outstanding read finish without applying it to this or a later request.
    owner.current = {}
    pending.current = false
    setBusy(false)
  }
  useEffect(() => {
    let active = true,
      reading = false,
      changed = false,
      ready = false,
      subscription
    if (lastRead.current !== reader) {
      lastRead.current = null
      setFile(null)
      setMissing(false)
    }
    setPoint(null)
    setBusy(true)
    setError('')
    reportWatch('')
    setOutdated(false)
    async function read() {
      if (!active || !ready) return
      if (reading) {
        changed = true
        return
      }
      reading = true
      try {
        do {
          changed = false
          const token = {}
          owner.current = token
          pending.current = true
          setBusy(true)
          let loaded = false
          try {
            let result = await bridge.request(binary ? 'previewFileBytes' : 'previewFile', {
              sessionId,
              path,
              ...(!refresh && revision && { revision }),
              ...(pinned && { version: pinned.version, ...(!binary && { offset: start }) }),
            })
            if (active && owner.current === token) {
              if (result?.path !== path || (binary ? !result.dataBase64 :
                  (result.offset !== start || typeof result.content !== 'string')) ||
                  !result.version || (pinned && result.version !== pinned.version) ||
                  (!refresh && revision && result.revision !== revision))
                throw Error(uiText('檔案版本已改變，請重新整理。'))
              if (styled && !pinned && result.nextOffset !== undefined) {
                result = await readReport(bridge, sessionId, result, () => active && owner.current === token)
                if (!result || !active || owner.current !== token) continue
              }
              loaded = true
              setLoadedRefresh(refresh)
              setMissing(false)
              lastRead.current = live && !pinned && !destination && result.source === 'workspace' ? reader : null
              setFile((old) =>
                old?.version === result.version && old?.revision === result.revision ? old : result,
              )
              setError('')
              if (destination && locateText(result.content, destination, result.nextOffset !== undefined).pending)
                await forward(result, token, locationPages - 1)
            }
          } catch (e) {
            if (active && owner.current === token) {
              const stale = anchor && /^(FILE_CHANGED|STALE_PROPOSAL)\b/.exec(e.message)
              // A move or an editor's save-by-replace can briefly leave no
              // file at this path. Retain an already visible document only for
              // that exact selection, never on a permission or binding change.
              const keep = !loaded && lastRead.current === reader && missingFileError(e)
              setMissing(keep)
              if (!loaded && !keep) {
                lastRead.current = null
                setFile(null)
              }
              setError(keep ? uiText('檔案已移動或不存在，現在顯示上次讀取的內容。')
                : stale ? stale[1] + ' · 命中版本已變更，可讀取目前檔案。' : previewFailure(e, type))
            }
          } finally {
            if (active && owner.current === token) {
              pending.current = false
              setBusy(false)
            }
          }
        } while (active && changed)
      } finally {
        reading = false
      }
    }
    if (live && !revision) {
      subscription = fileHints(bridge, sessionId, { kind: 'file', path }, (hint) => {
        if (!active) return
        if (hint.terminal) {
          reportWatch('檔案監看已中斷，可重新整理以核對目前版本。')
          return
        }
        if (pinned || destination) {
          setOutdated(true)
          reportWatch('工作區收到變更通知，畫面保留原選取版本。')
          return
        }
        changed = true
        if (ready) void read()
      })
    }
    void Promise.resolve(subscription?.ready).then((result) => {
      if (!active) return
      if (subscription && !result?.available) reportWatch('此檔案暫時無法即時監看，可手動重新整理。')
      ready = true
      void read()
    })
    return () => {
      active = false
      owner.current = null
      subscription?.close()
    }
  }, [live, bridge, sessionId, path, revision, refresh, anchor, pinned, start, destination, binary, styled, type, reader])
  async function load(fromStart) {
    const token = owner.current
    if (!token || pending.current || !file || (!fromStart && file.nextOffset === undefined)) return
    pending.current = true
    setBusy(true)
    try {
      // A search entered from a hit can begin midway through the file.
      // Load the first page of that same version, including a pinned Git blob.
      if (fromStart) setPoint(null)
      const page = fromStart ? { ...file, content: '', offset: 0, nextOffset: 0 } : file
      await forward(page, token, position?.pending ? locationPages : 1)
    } catch (e) {
      if (owner.current === token) setError(e.message)
    } finally {
      if (owner.current === token) {
        pending.current = false
        setBusy(false)
      }
    }
  }
  const more = () => load(false)
  const fullPath = file?.source === 'workspace' ? displayPath(workspace, path) : path
  return (
    <div className={'neo-side-content neo-file-preview' + ((reading || binary) ? ' neo-rendered-file' : '')}
      onKeyDown={find.keyDown} data-format={type}>
      {menu && <RowMenu menu={menu} dismiss={() => setMenu(null)} />}
      <div className="neo-file-navigation" ref={header}>
        <div className="neo-side-tools" onContextMenu={viewMenu}>
          {expandTree && <button type="button" className="neo-icon" title="展開檔案樹" aria-label="展開檔案樹"
            onClick={expandTree}><ListTree size={15} /></button>}
          <span className="neo-file-path" title={fullPath}>
            <bdi dir="ltr">{(reading || binary) ? fullPath : path}</bdi>
          </span>
          {file && (reading || binary) && (
            <small className={'neo-document-type' + (file.source === 'proposal' ? ' proposal' : '')}
              title={file.totalBytes.toLocaleString() + ' bytes · ' + file.version}>
              {file.source === 'proposal' ? <span>{uiText('Git 提案')} · {file.revision.slice(0, 10)}</span> :
                <span>{type === 'image' ? file.mediaType.split('/')[1].toUpperCase() :
                  type === 'markdown' ? 'Markdown' : path.split('.').at(-1).toUpperCase()}</span>}
            </small>
          )}
          {showJob && file?.source === 'proposal' && file.revision && file.path.endsWith('.mjs') && (
            <ProjectCommand
              key={file.revision}
              bridge={bridge}
              sessionId={sessionId}
              file={file}
              showJob={showJob}
            />
          )}
          {canRead && <button type="button" className="neo-icon neo-preview-mode"
            title={reading ? uiText('檢視原始碼') : uiText('預覽文件')}
            aria-label={reading ? uiText('檢視原始碼') : uiText('預覽文件')}
            onClick={() => switchMode(reading)}>
            {reading ? <CodeXml size={15} /> : <Eye size={15} />}
          </button>}
          {file && !reading && !binary && <CopyFilePath value={path} />}
          {find.trigger}
          <button
            className="neo-icon"
            title="重新讀取檔案"
            aria-label="重新讀取檔案"
            onClick={() => setRefresh((n) => n + 1)}
          >
            <RefreshCw size={15} />
          </button>
          {fileOptions.filter(([label]) => label === '用預設程式開啟' || label === '在檔案總管中顯示')
            .map(([label, Icon, run]) => <button key={label} type="button" className="neo-icon neo-document-action"
              title={uiText(label)} aria-label={uiText(label)} onClick={run}><Icon size={15} /></button>)}
          {!!fileOptions.length && <button type="button" className="neo-icon neo-file-more" title={uiText('檔案操作')}
            aria-label={uiText('檔案操作')} aria-haspopup="menu" aria-expanded={!!menu}
            onClick={viewMenu} onKeyDown={e => { if (isMenuKey(e)) viewMenu(e) }}><Ellipsis size={15} /></button>}
        </div>
        {find.bar}
        {find.bar && !position?.pending && file && (file.offset > 0 || file.nextOffset !== undefined) && (
          <div className="neo-file-paging">
            {file.offset > 0 && (
              <button type="button" className="neo-action" onClick={() => load(true)} disabled={busy || !!error}>
                {uiText('從頭讀取')}
              </button>
            )}
            {file.nextOffset !== undefined && (
              <button type="button" className="neo-action" disabled={busy || !!error} onClick={more}>
                {uiText('讀取下一頁')}
              </button>
            )}
          </div>
        )}
        {position?.pending && !error && (
          <div className="neo-file-paging">
            <span role="status">{uiText('尚未載入第 {line} 行', { line: endLine ?? line })}</span>
            <button type="button" className="neo-action" onClick={busy ? pause : more}>
              {busy ? uiText('暫停定位') : uiText('繼續定位')}
            </button>
          </div>
        )}
        {file && !binary && !reading && (
          <small className="neo-source-detail">
            <span title={file.revision}>
              {file.source === 'proposal' ? 'Git 提案 · ' + file.revision.slice(0, 10) : '工作區'}
            </span>
            {!missing && !outdated && !pinned && (!revision || !!refresh) && <span>{uiText('目前版本')}</span>}
            <span title={file.version}>
              {file.source === 'proposal' ? 'Blob ' : '檔案版本 '}
              {file.version.slice(0, 10)}
            </span>
            <span>{file.totalBytes.toLocaleString()} bytes</span>
            {shownLocation && (
              <span>
                {shownLocation.endLine > shownLocation.line
                  ? uiText('第 {start}–{end} 行', { start: shownLocation.line, end: shownLocation.endLine })
                  : uiText('第 {line} 行', { line: shownLocation.line })}
                {shownLocation.column != null
                  ? ' · ' + uiText('第 {column} 欄', { column: shownLocation.column })
                  : shownLocation === anchor ? ' · 位元組 ' + anchor.offset : null}
                <CopyFilePath position value={path + ':' + shownLocation.line +
                  (shownLocation.endLine > shownLocation.line ? '-' + shownLocation.endLine :
                    shownLocation.column ? ':' + shownLocation.column : '')} />
              </span>
            )}
          </small>
        )}
      </div>
      {position?.error && <p role="status">{position.error === 'line'
        ? uiText('指定行號超出檔案範圍。') : uiText('指定欄號沒有對應的文字位置。')}</p>}
      {watchText && !missing && <small role="status">{watchText}</small>}
      {error && <p role="alert" className="neo-preview-error"><span>{error}</span>
        {missing && <button type="button" className="neo-action" disabled={busy}
          onClick={() => setRefresh(n => n + 1)}>{uiText('重新載入')}</button>}
      </p>}
      {error &&
        !file &&
        anchor &&
        Number.isSafeInteger(anchor.previewOffset) &&
        typeof anchor.preview === 'string' && (
          <section className="neo-ref-results" aria-label="查詢時保存的片段">
            <small>
              查詢時保存的原文 · {path}:{anchor.line}:{anchor.column} · {anchor.version.slice(0, 10)}
            </small>
            <pre>
              <code>
                <MatchedText
                  text={anchor.preview}
                  offset={anchor.offset - anchor.previewOffset}
                  length={anchor.matchBytes}
                />
              </code>
            </pre>
            <button className="neo-action" onClick={() => setRefresh((n) => n + 1)}>
              開啟目前版本
            </button>
          </section>
        )}
      {showJob &&
        file &&
        file.version === point?.version &&
        point.selection &&
        (file.source !== 'proposal' || /\.[cm]?[jt]sx?$/i.test(path)) && (
          <FileReferenceAction
            key={file.version + ':' + point.selection.offset}
            file={file}
            point={point.selection}
            choose={choose}
            bridge={bridge}
            sessionId={sessionId}
            showJob={showJob}
            showLanguage={showLanguage}
          />
        )}
      {busy && <p role="status">正在讀取檔案…</p>}
      {file && styled && !canRead && !hit && !destination && !busy && file.nextOffset !== undefined &&
        <small role="status">{uiText('文件較大，先顯示原始碼。可繼續讀取下一頁。')}</small>}
      {file && (binary || (reading && type === 'svg') ?
        <div className="neo-preview-stage" key={file.version}
          onContextMenu={event => {
            if (!event.target.closest('input,button,textarea') && window.getSelection()?.isCollapsed) viewMenu(event)
          }}>
          {type === 'pdf' ? <PdfPreview file={file} memory={bookmark} sessionId={sessionId} initialPage={location?.page} /> :
            <ImagePreview file={file} memory={bookmark} />}
        </div> : reading ?
        <DocumentPreview key={file.version + ':' + loadedRefresh} file={file} type={type} workspace={workspace} memory={bookmark}
          bridge={missing ? undefined : bridge}
          sessionId={sessionId} heading={location?.heading} find={find} onText={setShownText} fileActions={missing ? undefined : fileActions}
          openDocument={openDocument} openLink={openLink} openExternal={openExternal} showSource={() => switchMode(true)} /> : (
        <SelectionRegion sessionId={sessionId} source={file} text={!busy && !error && file.path === path && file.content}
          fileActions={missing ? undefined : fileActions}
          locationFor={range => fileSelectionPath(file, anchor, range)}
          rangeAction={(range, verify) => {
            const value = fileSelectionPath(file, anchor, range)
            return value && <CopyFilePath position value={value} verify={verify} />
          }}
          label={range => fileSelectionLabel(file, anchor, range)}>
          <pre tabIndex={0} aria-label="檔案內容">
            <code ref={code} onPointerUp={selectSymbol} onKeyUp={selectSymbol}>
              {focus ? <FileFocus text={file.content} range={focus} version={file.version} /> : shownAnchor && !find.querying ? (
                <MatchedText text={file.content} offset={anchor.offset - start} length={anchor.matchBytes} />
              ) : (
                file.content
              )}
            </code>
          </pre>
        </SelectionRegion>
      ))}
      {file?.nextOffset !== undefined && !position?.pending && !find.bar && (
        <button className="neo-action" disabled={busy || Boolean(error)} onClick={more}>
          讀取下一頁
        </button>
      )}
    </div>
  )
}
