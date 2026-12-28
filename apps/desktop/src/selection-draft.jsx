import React, { createContext, useContext, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Copy, Link2, MessageSquarePlus } from 'lucide-react'
import { copyMenuText, isMenuKey, RowMenu } from './RowMenu.jsx'
import { uiText, useLanguage } from './ui-language.mjs'

export const SelectionDraft = createContext(null)

// Verify a single range against the displayed source. Marks can split a
// selection across text nodes, so DOM offsets alone are not source offsets.
export function selectedTextRange(node, text, selection) {
  if (!node || !selection || selection.rangeCount !== 1 || selection.isCollapsed) return
  const range = selection.getRangeAt(0)
  if (!node.contains(range.startContainer) || !node.contains(range.endContainer) || node.textContent !== text) return
  const value = range.toString()
  if (!value.trim() || !value.isWellFormed()) return
  const prefix = range.cloneRange()
  prefix.selectNodeContents(node)
  prefix.setEnd(range.startContainer, range.startOffset)
  const before = prefix.toString()
  if (!before.isWellFormed() || !text.startsWith(before + value)) return
  return { start: before.length, end: before.length + value.length, text: value }
}

export function fileSelectionLines(file, anchor, range) {
  const { path, content, version, offset } = file
  const pinnedLine = anchor && version && Number.isSafeInteger(offset) && anchor.version === version && anchor.path === path &&
    (anchor.lineOffset === offset || anchor.offset === offset) && Number.isSafeInteger(anchor.line) && anchor.line > 0
  let line = offset === 0 ? 1 : pinnedLine ? anchor.line : undefined
  if (line !== undefined) {
    let start = line
    // Count a CRLF once. A selected final newline belongs to its preceding line.
    for (let i = 0; i < range.end - 1; i++) {
      if (content[i] === '\n' || (content[i] === '\r' && content[i + 1] !== '\n')) line++
      if (i < range.start) start = line
    }
    return { line: start, endLine: line }
  }
}

export function fileSelectionPath(file, anchor, range) {
  const lines = fileSelectionLines(file, anchor, range)
  if (lines) return file.path + ':' + lines.line + (lines.line === lines.endLine ? '' : '-' + lines.endLine)
}

export function fileSelectionLabel(file, anchor, range) {
  const { path, content, version, revision, offset } = file
  let location = fileSelectionPath(file, anchor, range)
  if (!location && Number.isSafeInteger(offset)) {
    const first = offset + new TextEncoder().encode(content.slice(0, range.start)).length
    location = path + ' · ' + uiText('位元組位置 {offset}', { offset: first })
  }
  return [location || path, revision, version].filter(Boolean).join(' · ')
}

export function SelectionButton({ disabled, add }) {
  useLanguage()
  return (
    <button type="button" className="neo-action neo-selection-add" disabled={disabled}
      title={uiText('將選取文字加入草稿')} aria-label={uiText('將選取文字加入草稿')}
      onMouseDown={event => event.preventDefault()} onClick={add}>
      <MessageSquarePlus size={14} aria-hidden="true" />
      <span>{uiText('加入草稿')}</span>
    </button>
  )
}

// Only raw file previews opt in. Terminal output, commands and other shared
// selection surfaces retain their own context menus and keyboard handling.
function FileTextMenu({ region, ...props }) {
  const live = useRef(null)
  const [menu, show] = useState(null)
  const [notice, tell] = useState(null)
  const ticket = useRef(null)
  useLayoutEffect(() => {
    live.current = props
    if (menu && !menu.valid()) show(null)
    return () => { live.current = null }
  })
  useEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => tell(null), 1800)
    return () => clearTimeout(timer)
  }, [notice])
  useEffect(() => {
    const root = region.current
    const close = () => show(null)
    function open(event) {
      const keyboard = event.type === 'keydown'
      if (event.defaultPrevented || (keyboard && !isMenuKey(event)) || !live.current) return
      const { sessionId, source, text, draft, locationFor, fileActions } = live.current
      const node = root.querySelector('pre')
      if (!node?.contains(event.target) || event.target.closest?.('input,textarea,button,select,a,[contenteditable]') ||
          !source?.path || typeof text !== 'string' || source.content !== text || node.textContent !== text ||
          (draft && draft.sessionId !== sessionId)) return
      const selection = node.ownerDocument.getSelection()
      const range = selection?.rangeCount === 1 && !selection.isCollapsed && selection.getRangeAt(0)
      const { clientX: x, clientY: y } = event
      // A selection left elsewhere in the file (including the gap between
      // two highlighted fragments) does not own this pointer action.
      const hit = range && range.intersectsNode(event.target) && (keyboard ||
        Array.from(range.getClientRects()).some(rect =>
          x >= rect.left && x < rect.right && y >= rect.top && y < rect.bottom))
      const part = hit && selectedTextRange(node, text, selection)
      if (hit && !part) return
      const location = part && locationFor?.(part)
      const { path, revision, version } = source
      const valid = () => {
        const now = live.current
        if (!now || now.source !== source || now.sessionId !== sessionId || now.text !== text ||
            now.draft?.owner !== draft?.owner || now.draft?.disabled !== draft?.disabled ||
            source.path !== path || source.revision !== revision || source.version !== version ||
            !node.isConnected || !root.contains(node) || node.textContent !== text) return false
        if (!part) return true
        if (now.locationFor?.(part) !== location) return false
        const current = node.ownerDocument.getSelection()
        // Menu focus may collapse the selection. A replacement selection
        // must still match both original offsets, even for repeated words.
        if (current?.isCollapsed) return true
        const active = selectedTextRange(node, text, current)
        return active?.start === part.start && active.end === part.end
      }
      const copy = value => async () => {
        if (!valid()) return
        const request = {}
        ticket.current = request
        const ok = await copyMenuText(value).then(() => true, () => false)
        if (ticket.current === request && live.current?.source === source) tell({ source, ok })
      }
      const items = part ? [
        ['複製選取文字', Copy, copy(part.text)],
        typeof location === 'string' && location.trim() && ['複製位置', Link2, copy(location)],
        draft && live.current.label && ['引用至草稿', MessageSquarePlus, !draft.disabled && (() => {
          if (valid()) live.current.draft.append(live.current.label(part), part.text)
        })],
      ] : fileActions({ path, kind: 'file', ...(revision && { revision }), ...(version && { version }) })
      if (!items?.some(Boolean)) return
      event.preventDefault()
      event.stopPropagation()
      show({ anchor: node, label: uiText(part ? '選取文字操作' : '檔案操作'),
        point: keyboard ? undefined : { x, y }, items, valid })
    }
    root.addEventListener('contextmenu', open)
    root.addEventListener('keydown', open)
    root.addEventListener('pointerdown', close)
    return () => {
      ticket.current = null
      root.removeEventListener('contextmenu', open)
      root.removeEventListener('keydown', open)
      root.removeEventListener('pointerdown', close)
    }
  }, [region])
  if (menu) return <RowMenu menu={menu} dismiss={() => show(null)} />
  if (!notice || notice.source !== props.source) return null
  return createPortal(
    <span className="neo-action-notice" role={notice.ok ? 'status' : 'alert'}>
      {notice.ok ? uiText('已複製') : uiText('複製失敗')}
    </span>, document.body)
}

export function SelectionRegion({ sessionId, source, text, label, rangeAction, fileActions, locationFor, children }) {
  const draft = useContext(SelectionDraft)
  const region = useRef(null)
  const [range, setRange] = useState()
  const enabled = (draft ? draft.sessionId === sessionId : !!rangeAction) && !!text
  useLayoutEffect(() => setRange(undefined), [draft?.owner, source, text])
  const pre = () => region.current?.querySelector('pre')
  function capture(event) {
    if (!enabled) return
    const node = pre()
    if (node?.contains(event.target)) setRange(selectedTextRange(node, text, node.ownerDocument.getSelection()))
  }
  function selectAll(event) {
    if (!enabled || event.isComposing || !(event.ctrlKey || event.metaKey) ||
        event.altKey || event.shiftKey || event.key.toLowerCase() !== 'a') return
    const node = pre()
    if (event.target !== node) return
    const doc = node.ownerDocument
    const all = doc.createRange()
    all.selectNodeContents(node)
    const selection = doc.getSelection()
    selection.removeAllRanges()
    selection.addRange(all)
    event.preventDefault()
    capture(event)
  }
  function matches() {
    const node = pre()
    if (!node || node.textContent !== text) return false
    const doc = node.ownerDocument
    const selection = doc.getSelection()
    // Tabbing to the button can collapse the selection. The captured
    // range remains valid only within this exact, unchanged source.
    if (selection?.isCollapsed && region.current.querySelector('.neo-selection-tools')?.contains(doc.activeElement)) return true
    const live = selectedTextRange(node, text, selection)
    return live?.start === range.start && live.end === range.end
  }
  useLayoutEffect(() => {
    if (!range || !region.current) return
    const doc = region.current.ownerDocument
    const changed = () => { if (!matches()) setRange(undefined) }
    doc.addEventListener('selectionchange', changed)
    return () => doc.removeEventListener('selectionchange', changed)
  }, [range])
  if (!draft && !rangeAction && !fileActions) return children
  const add = () => {
    if (!matches() || draft.append(label(range), range.text)) setRange(undefined)
  }
  return (
    <div className="neo-selection-region" ref={region} onPointerUp={capture} onKeyUp={capture} onKeyDown={selectAll}>
      {children}
      {fileActions && <FileTextMenu region={region} sessionId={sessionId} source={source} text={text}
        draft={draft} label={label} fileActions={fileActions} locationFor={locationFor} />}
      {enabled && range && (
        <div className="neo-selection-tools">
          {draft && <SelectionButton disabled={draft.disabled} add={add} />}
          {rangeAction?.(range, matches)}
        </div>
      )}
    </div>
  )
}
