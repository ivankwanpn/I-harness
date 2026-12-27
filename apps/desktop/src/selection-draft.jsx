import React, { createContext, useContext, useLayoutEffect, useRef, useState } from 'react'
import { MessageSquarePlus } from 'lucide-react'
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

export function SelectionRegion({ sessionId, source, text, label, rangeAction, children }) {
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
  if (!draft && !rangeAction) return children
  const add = () => {
    if (!matches() || draft.append(label(range), range.text)) setRange(undefined)
  }
  return (
    <div className="neo-selection-region" ref={region} onPointerUp={capture} onKeyUp={capture} onKeyDown={selectAll}>
      {children}
      {enabled && range && (
        <div className="neo-selection-tools">
          {draft && <SelectionButton disabled={draft.disabled} add={add} />}
          {rangeAction?.(range, matches)}
        </div>
      )}
    </div>
  )
}
