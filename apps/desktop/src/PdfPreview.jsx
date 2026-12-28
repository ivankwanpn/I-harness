import React, { useContext, useLayoutEffect, useRef, useState } from 'react'
import { ChevronLeft, ChevronRight, Copy, MoveHorizontal, ZoomIn, ZoomOut } from 'lucide-react'
import { useFileFind } from './FilePreviewTools.jsx'
import { copyMenuText } from './RowMenu.jsx'
import { SelectionButton, SelectionDraft } from './selection-draft.jsx'
import { uiText, useLanguage } from './ui-language.mjs'
import { drawPage, loadPdfReader, openPdf } from './pdf-reader.mjs'
import { pdfSelection, revealPdfMatch } from './pdf-text.mjs'
import './pdf-preview.css'

export function PdfPreview({ file, memory, sessionId, initialPage, reader = loadPdfReader }) {
  useLanguage()
  const [attempt, retry] = useState(0)
  const identity = JSON.stringify([file.source, file.path, file.version, file.revision])
  return (
    <section className="neo-pdf-preview" aria-label={uiText('PDF 預覽')}>
      <PdfDocument key={identity + attempt} file={file} reader={reader} retry={() => retry(n => n + 1)}
        identity={identity} memory={memory} sessionId={sessionId} initialPage={initialPage} />
    </section>
  )
}

function PdfDocument({ file, reader, retry, identity, memory, sessionId, initialPage }) {
  const [state, set] = useState(null)
  useLayoutEffect(() => {
    let live = true
    set(null)
    const fail = error => {
      if (!live) return
      live = false
      set({ error: true, password: error?.name === 'PasswordException' })
      session.destroy()
    }
    const session = openPdf(file, reader, fail)
    session.promise.then(source => { if (live) set(source) }, fail)
    return () => {
      live = false
      session.destroy()
    }
  }, [reader, file.mediaType, file.totalBytes, file.dataBase64])

  if (!state) return <p role="status">{uiText('正在載入 PDF…')}</p>
  if (state.error) return (
    <div className="neo-pdf-error">
      <p role="alert">{state.password
        ? uiText('這份 PDF 受密碼保護，無法預覽。') : uiText('無法開啟這份 PDF。')}</p>
      {!state.password && <button type="button" className="neo-action" onClick={retry}>{uiText('重新載入 PDF')}</button>}
    </div>
  )
  return <PdfPages source={state} file={file} retry={retry} identity={identity} memory={memory}
    sessionId={sessionId} initialPage={initialPage} />
}

function Control({ icon: Icon, label, ...props }) {
  return (
    <button type="button" className="neo-icon" aria-label={label} title={label} {...props}>
      <Icon size={15} aria-hidden="true" />
    </button>
  )
}

function PdfPages({ source, file, retry, identity, memory, sessionId, initialPage }) {
  const pane = useRef(null), canvas = useRef(null), textHost = useRef(null)
  const [local, update] = useState(null)
  const [input, edit] = useState(null)
  const [width, resize] = useState(0)
  const [paint, show] = useState(null)
  const count = source.pdf.numPages
  // Only the page and explicit scale survive a tab switch. Recalculate
  // fit-width from the new pane even if the same bytes are reopened.
  const saved = memory ? memory.pdf : local
  const view = saved?.identity === identity ? saved : null
  const requested = view?.page ?? initialPage
  const page = Number.isSafeInteger(requested) ? Math.min(count, Math.max(1, requested)) : 1
  const zoom = Number.isFinite(view?.zoom) && view.zoom >= 0.1 && view.zoom <= 4 ? view.zoom : null
  function remember(page, zoom) {
    const next = { identity, page, zoom }
    if (memory) memory.pdf = next
    update(next)
  }
  const fit = zoom === null
  const fitWidth = fit ? width : 0
  const scale = zoom ?? paint?.scale
  const label = uiText('第 {page} 頁，共 {count} 頁', { page, count })
  const { root, index } = paint?.reading ?? {}
  const searchable = !paint || paint.pending || index
  const find = useFileFind(searchable ? {
    path: file.path, version: file.version, revision: file.revision, content: index?.text ?? '',
  } : null, page, uiText('搜尋本頁'))
  useLayoutEffect(() => revealPdfMatch(pane.current, index, find.match),
    [index, find.match?.start, find.match?.end])

  useLayoutEffect(() => { edit(null) }, [memory])
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      const available = Math.floor(entry.contentRect.width)
      if (available > 0) resize(available)
    })
    observer.observe(pane.current)
    return () => observer.disconnect()
  }, [])

  useLayoutEffect(() => {
    if (fit && !fitWidth) return
    const node = canvas.current
    const work = new AbortController()
    const { signal } = work
    show(null)
    pane.current.scrollTop = pane.current.scrollLeft = 0
    drawPage(source, page, node, fitWidth, zoom, signal, textHost.current,
      scale => { if (!signal.aborted) show({ scale, pending: true }) }).then(
      page => { if (!signal.aborted) show(page) },
      () => { if (!signal.aborted) show({ error: true }) },
    )
    return () => {
      work.abort()
      node.width = node.height = 0
    }
  }, [source, page, fit, fitWidth, zoom])

  function go(value) {
    edit(null)
    if (Number.isSafeInteger(value)) remember(Math.max(1, Math.min(count, value)), zoom)
  }
  function commit() {
    go(input && /^\d+$/.test(input) ? Number(input) : page)
  }
  function adjust(direction) {
    if (!scale || (direction > 0 ? scale >= 4 : scale <= 0.1)) return
    remember(page, Math.max(0.1, Math.min(4, scale * (direction > 0 ? 1.25 : 0.8))))
  }
  function navigate(e) {
    if (e.defaultPrevented || e.altKey || e.nativeEvent.isComposing || e.keyCode === 229) return
    if (e.ctrlKey || e.metaKey) {
      if (!root || e.shiftKey || e.key.toLowerCase() !== 'a' || e.target !== pane.current) return
      e.preventDefault()
      e.stopPropagation()
      root.ownerDocument.getSelection()?.selectAllChildren(root)
      return
    }
    if (e.key === 'PageUp' || e.key === 'ArrowLeft') go(page - 1)
    else if (e.key === 'PageDown' || e.key === 'ArrowRight') go(page + 1)
    else if (e.key === 'Home') go(1)
    else if (e.key === 'End') go(count)
    else if (e.key === '+' || e.key === '=') adjust(1)
    else if (e.key === '-') adjust(-1)
    else if (e.key === '0') remember(page, null)
    else return
    e.preventDefault()
    e.stopPropagation()
  }

  return (
    <div className="neo-pdf-reader" onKeyDown={find.keyDown}>
      <div className="neo-pdf-controls">
        <div>
          <Control icon={ChevronLeft} label={uiText('上一頁')} aria-keyshortcuts="PageUp ArrowLeft"
            onClick={() => go(page - 1)} disabled={page === 1} />
          <input aria-label={uiText('PDF 頁碼')} title={label} type="text" inputMode="numeric" autoComplete="off"
            value={input ?? String(page)} onChange={e => edit(e.target.value)} onBlur={commit}
            onKeyDown={e => {
              if (e.nativeEvent.isComposing || e.keyCode === 229 || !['Enter', 'Escape'].includes(e.key)) return
              e.preventDefault()
              e.stopPropagation()
              if (e.key === 'Escape') edit(null)
              else commit()
            }} />
          <span aria-label={label} role="status">/ {count}</span>
          <Control icon={ChevronRight} label={uiText('下一頁')} aria-keyshortcuts="PageDown ArrowRight"
            onClick={() => go(page + 1)} disabled={page === count} />
          {find.trigger}
        </div>
        <div>
          <Control icon={ZoomOut} label={uiText('縮小')} disabled={!scale || scale <= 0.1}
            aria-keyshortcuts="-" onClick={() => adjust(-1)} />
          <span>{scale ? Math.round(scale * 100) + '%' : '—'}</span>
          <Control icon={ZoomIn} label={uiText('放大')} disabled={!scale || scale >= 4}
            aria-keyshortcuts="=" onClick={() => adjust(1)} />
          <Control icon={MoveHorizontal} label={uiText('符合欄寬')} aria-pressed={fit}
            aria-keyshortcuts="0" onClick={() => remember(page, null)} />
        </div>
      </div>
      {find.bar}
      <div className="neo-pdf-viewport" ref={pane} role="region" aria-label={label} tabIndex={0}
        aria-busy={!paint} onKeyDown={navigate}>
        <div key={[page, fitWidth, zoom].join('/')} className="neo-pdf-sheet" hidden={!paint?.scale}>
          <canvas ref={canvas} role="img" aria-label={label} hidden={!paint?.scale} />
          <div ref={textHost} data-pdf-text="" />
        </div>
        {!paint && <p role="status">{uiText('正在顯示第 {page} 頁…', { page })}</p>}
        {paint?.error && <>
          <p role="alert">{uiText('無法顯示第 {page} 頁。', { page })}</p>
          <button type="button" className="neo-action" onClick={retry}>{uiText('重新載入 PDF')}</button>
        </>}
      </div>
      {paint?.scale && !searchable && <small className="neo-pdf-text-note" role="status">
        {paint.reading?.error ? uiText('此頁的文字無法讀取。') : uiText('本頁沒有可選取的文字。')}
      </small>}
      {root && <PdfSelection root={root} sessionId={sessionId}
        label={[file.path, label, file.revision, file.version].filter(Boolean).join(' · ')} />}
    </div>
  )
}

function PdfSelection({ root, sessionId, label }) {
  const draft = useContext(SelectionDraft)
  const actions = useRef(null)
  const [part, select] = useState(null)
  const [notice, report] = useState(null)
  const doc = root.ownerDocument
  const tabbed = () => doc.getSelection()?.isCollapsed && actions.current?.contains(doc.activeElement)
  useLayoutEffect(() => {
    select(null)
    function capture() {
      if (!tabbed()) select(pdfSelection(root) ?? null)
    }
    function copy(event) {
      if (event.defaultPrevented || !event.clipboardData || event.target.closest?.('input, textarea, [contenteditable]')) return
      const selection = pdfSelection(root)
      if (!selection) return
      event.preventDefault()
      event.clipboardData.setData('text/plain', selection.text)
    }
    doc.addEventListener('selectionchange', capture)
    doc.addEventListener('copy', copy)
    return () => {
      doc.removeEventListener('selectionchange', capture)
      doc.removeEventListener('copy', copy)
    }
  }, [root, sessionId, draft?.owner])

  if (!part) return null
  function valid() {
    if (!root.isConnected || !root.contains(part.startContainer) || !root.contains(part.endContainer)) return false
    const current = pdfSelection(root)
    return tabbed() || (current && Object.keys(part).every(key => part[key] === current[key]))
  }
  function copy() {
    if (!valid()) return
    void copyMenuText(part.text).then(() => report({ part, done: true }), () => report({ part, done: false }))
  }
  const canAdd = sessionId && draft?.sessionId === sessionId
  function add() {
    if (canAdd && !draft.disabled && valid() && draft.append(label, part.text)) select(null)
  }
  return (
    <div className="neo-pdf-selection" ref={actions}>
      {notice?.part === part && <span role="status">{notice.done ? uiText('已複製') : uiText('複製失敗')}</span>}
      <button type="button" className="neo-icon" title={uiText('複製選取文字')} aria-label={uiText('複製選取文字')}
        onMouseDown={e => e.preventDefault()} onClick={copy}><Copy size={14} aria-hidden="true" /></button>
      {canAdd && <SelectionButton disabled={draft.disabled} add={add} />}
    </div>
  )
}
