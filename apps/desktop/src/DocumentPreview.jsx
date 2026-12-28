import React, { memo, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react'
import Markdown from 'react-markdown'
import { Copy, File, Link2, MessageSquarePlus } from 'lucide-react'
import messageMarkdown from './message-markdown.mjs'
import { indexReading, readingAnchor, reportFrame, showReport, trackReadingPosition } from './report-document.mjs'
import { displayPath, documentLink } from './document-links.mjs'
import { loadDocumentImages, loadDocumentStyles } from './document-images.mjs'
import { TablePreview } from './TablePreview.jsx'
import { copyMenuText, isMenuKey, RowMenu } from './RowMenu.jsx'
import { webActions } from './DocumentActions.jsx'
import { SelectionDraft, SelectionButton } from './selection-draft.jsx'
import { uiText, useLanguage } from './ui-language.mjs'
import './document-preview.css'

function samePassage(a, b) {
  return !b || (a.value === b.value &&
    a.range.startContainer === b.range.startContainer && a.range.startOffset === b.range.startOffset &&
    a.range.endContainer === b.range.endContainer && a.range.endOffset === b.range.endOffset)
}

const InLink = React.createContext(false)
function Illustration({ src, alt }) {
  const linked = useContext(InLink)
  const label = alt || src?.split('/').at(-1)
  if (!src) return <span>{alt}</span>
  const Tag = linked ? 'span' : 'a'
  return <Tag href={linked ? undefined : '#'} data-to={src} data-inline-image="" title={src}>
    <img hidden alt={label} /><span>{label}</span>
  </Tag>
}
const markdown = {
  a({ href, children }) {
    return href ? <a href="#" data-to={href} title={href}>
      <InLink.Provider value>{children}</InLink.Provider>
    </a> : <span>{children}</span>
  },
  img: Illustration,
}
const MarkdownBody = memo(({ source }) =>
  <Markdown skipHtml remarkPlugins={[messageMarkdown]} components={markdown}>{source}</Markdown>)

function reveal(element, block = 'start') {
  if (!element) return false
  for (let node = element; node; node = node.parentElement)
    if (node.tagName === 'DETAILS') node.open = true
  element.scrollIntoView?.({ block, inline: 'nearest' })
  return true
}

// The report owns its styles inside a scriptless frame. All document links
// are gestures interpreted by the same workspace and browser controls as chat.
export function DocumentPreview({
  file, type, workspace, sessionId, bridge, memory, heading, openDocument, openLink, openExternal,
  fileActions, find, onText, showSource,
}) {
  const locale = useLanguage()
  const content = useRef(null)
  const frame = useRef(null)
  const [ready, setReady] = useState(null)
  const [menu, setMenu] = useState(null)
  const [selection, setSelection] = useState(null)
  const [notice, setNotice] = useState('')
  const [failed, fail] = useState(false)
  const draft = useContext(SelectionDraft)
  const text = file.content
  const isHtml = type === 'html'
  const target = useRef(null)
  const reading = useRef(null)
  const root = ready?.root
  const label = uiText(isHtml ? 'HTML 預覽' : type === 'table' ? '表格預覽' : 'Markdown 預覽')
  const canAdd = draft?.sessionId === sessionId && !draft.disabled
  const [layout, changed] = useState(0)
  const finding = !!find.bar
  const fallback = type === 'table' && !!root?.querySelector('.neo-table-fallback')
  // Only Find needs the index. Inline and sibling CSS can change which
  // passages are visible, even though the original file bytes are unchanged.
  const index = useMemo(() => root && finding && !fallback && indexReading(root, isHtml),
    [root, finding, fallback, isHtml, layout])
  const showAnchor = name => {
    const found = reveal(readingAnchor(root, name))
    setNotice(found ? '' : uiText('在文件中找不到這個段落。'))
    return found
  }
  function opened() {
    const doc = frame.current?.contentDocument
    if (!doc?.body) return
    try {
      const dark = getComputedStyle(frame.current).colorScheme === 'dark' ||
        document.documentElement.dataset.theme === 'dark'
      const styles = []
      const anchors = showReport(doc, text, dark, styles)
      setReady({ root: doc.body, anchors, styles })
    } catch {
      fail(true)
    }
  }
  useLayoutEffect(() => {
    if (!isHtml) setReady({ root: content.current })
  }, [isHtml, text])
  useLayoutEffect(() => {
    if (!root || !bridge) return
    let active = true
    const context = {
      file, sessionId, bridge, active: () => active,
      hrefOf: link => isHtml ? ready.anchors.get(link) : link.dataset.to,
      onLayout: () => reading.current?.place(),
    }
    if (isHtml && ready.styles.length) void loadDocumentStyles(ready.styles, context).then(() => {
      if (active) changed(n => n + 1)
    })
    void loadDocumentImages(root, context)
    return () => { active = false }
  }, [root, bridge, file, sessionId, isHtml, ready])
  useLayoutEffect(() => {
    onText(index?.text ?? '')
    return () => onText('')
  }, [index, onText])
  useLayoutEffect(() => {
    if (!root || !isHtml || !finding) return
    const view = root.ownerDocument.defaultView
    const update = () => changed(n => n + 1)
    view.addEventListener('resize', update)
    return () => view.removeEventListener('resize', update)
  }, [root, isHtml, finding])
  useLayoutEffect(() => {
    if (!root || fallback) return
    reading.current = trackReadingPosition(root, isHtml, memory)
    if (memory.position == null && heading) showAnchor(heading)
    return () => {
      reading.current.close()
      reading.current = null
    }
  }, [root, memory, heading, isHtml, fallback])

  useLayoutEffect(() => {
    if (!index || !find.match) return
    const range = index.range(find.match.start, find.match.end)
    if (!range) return
    reading.current?.cancel()
    const el = range.startContainer.parentElement
    const win = el.ownerDocument.defaultView
    reveal(el, 'center')
    const port = isHtml ? win.document.scrollingElement : root
    const rect = range.getBoundingClientRect?.()
    if (rect && port && (rect.top < 0 || rect.bottom > win.innerHeight || rect.height < port.clientHeight)) {
      const top = isHtml ? 0 : port.getBoundingClientRect().top
      port.scrollTop += rect.top - top - (port.clientHeight - rect.height) / 2
    }
    if (!win.CSS?.highlights) return
    const highlight = new win.Highlight(range)
    win.CSS.highlights.set('neo-match', highlight)
    return () => {
      if (win.CSS.highlights.get('neo-match') === highlight) win.CSS.highlights.delete('neo-match')
    }
  }, [index, find.match?.start, find.match?.end, isHtml])

  function passage() {
    const current = root.ownerDocument.getSelection()
    if (!current || current.rangeCount !== 1 || current.isCollapsed) return
    const range = current.getRangeAt(0)
    if (!root.contains(range.commonAncestorContainer)) return
    const value = current.toString()
    return value.trim() && value.isWellFormed() ? { value, range: range.cloneRange() } : null
  }
  function add(part) {
    if (!canAdd || !part || !root?.isConnected || !root.contains(part.range.commonAncestorContainer)) return
    const current = passage()
    if (!samePassage(part, current)) return
    if (draft.append([file.path, label, file.revision, file.version].filter(Boolean).join(' · '), part.value))
      setSelection(null)
  }
  function copy(data) {
    void copyMenuText(data).then(() => setNotice(uiText('已複製')), () => setNotice(uiText('複製失敗')))
  }

  useLayoutEffect(() => {
    target.current = event => {
      if (!root || event.defaultPrevented) return
      if (event.type === 'keydown') {
        if (!isMenuKey(event)) {
          if (isHtml) find.keyDown(event)
          return
        }
      }
      const anchor = event.target.closest?.('a[href]')
      const href = anchor && (isHtml ? ready.anchors.get(anchor) : anchor.dataset.to)
      const dest = documentLink(href, workspace, file.path)
      const context = event.type !== 'click' && event.type !== 'auxclick'
      const follow = () => {
        setNotice('')
        if (dest?.fragment) showAnchor(dest.fragment)
        else if (dest?.url && openLink) openLink(dest.url)
        else if (dest?.path && openDocument) openDocument(dest.path, dest.location)
        else setNotice(uiText('這個連結無法開啟。'))
      }
      if (!context) {
        if (!anchor) return
        event.preventDefault()
        if (event.type === 'click' || event.button === 1) follow()
        return
      }
      event.preventDefault()
      const selected = passage()
      const part = selected && (event.type === 'keydown' ||
        (selected.range.intersectsNode(event.target) && [...selected.range.getClientRects()].some(box =>
          box.left <= event.clientX && event.clientX < box.right && box.top <= event.clientY && event.clientY < box.bottom)))
        ? selected : null
      const items = []
      if (part) {
        items.push(['複製選取文字', Copy, () => copy(part.value)])
        if (canAdd) items.push(['引用至草稿', MessageSquarePlus, () => add(part)])
      }
      if (dest?.url) items.push(...webActions({ url: dest.url, openLink, openExternal, copyLink: copy }))
      else if (dest?.path) {
        items.push([file.source === 'proposal' ? '開啟目前版本' : '開啟檔案', File, follow])
        items.push(...(fileActions?.({ path: dest.path, kind: 'file', revision: file.revision }) ?? []))
      } else if (dest?.fragment) items.push(['跳到段落', Link2, follow])
      if (!items.length) items.push(['檢視原始碼', File, showSource],
        ...(fileActions?.({ ...file, kind: 'file' }) ?? []))
      const owner = isHtml ? frame.current : root
      const offset = isHtml ? owner.getBoundingClientRect() : { left: 0, top: 0 }
      const { clientX, clientY } = event
      const point = clientX || clientY ? { x: clientX + offset.left, y: clientY + offset.top } : undefined
      setMenu({ anchor: owner, items, label: uiText('文件操作'), point,
        valid: () => root.isConnected && (!part || samePassage(part, passage())) })
    }
  })
  useLayoutEffect(() => {
    if (!root || fallback) return
    const doc = root.ownerDocument
    const capture = () => setSelection(passage() ?? null)
    const handle = event => target.current(event)
    const dismiss = () => setMenu(null)
    const events = ['click','auxclick','contextmenu','keydown']
    for (const name of events) root.addEventListener(name, handle)
    root.addEventListener('pointerdown', dismiss, true)
    if (isHtml) doc.addEventListener('scroll', dismiss, true)
    doc.addEventListener('selectionchange', capture)
    for (const link of root.querySelectorAll('a[href]')) {
      const href = isHtml ? ready.anchors.get(link) : link.dataset.to
      const dest = documentLink(href, workspace, file.path)
      if (dest?.path) link.title = file.source === 'proposal' ? uiText('開啟目前版本') + ' · ' + dest.path
        : displayPath(workspace, dest.path)
    }
    return () => {
      doc.removeEventListener('selectionchange', capture)
      root.removeEventListener('pointerdown', dismiss, true)
      if (isHtml) doc.removeEventListener('scroll', dismiss, true)
      for (const name of events) root.removeEventListener(name, handle)
    }
  }, [root, workspace, file.path, locale, fallback])
  if (failed) return <p role="alert">{uiText('無法預覽這份報告。')}
    <button className="neo-action" onClick={showSource}>{uiText('檢視原始碼')}</button></p>
  return (
    <div className="neo-preview-stage neo-document-reading">
      {notice && <button className="neo-document-notice" onClick={() => setNotice('')}><span role="status">{notice}</span> ×</button>}
      {!menu && canAdd && selection && <div className="neo-reading-quote"><SelectionButton add={() => add(selection)} /></div>}
      {isHtml
        ? <iframe className="neo-report" ref={frame} sandbox="allow-same-origin" title={label}
            referrerPolicy="no-referrer" srcDoc={reportFrame} onLoad={opened} />
        : <article ref={content} className="neo-reading-markdown" tabIndex={0} aria-label={label}>
            {type === 'table' ? <TablePreview file={file} showSource={showSource} /> : <MarkdownBody source={text} />}
          </article>}
      {menu && <RowMenu menu={menu} dismiss={() => setMenu(null)} />}
    </div>
  )
}
