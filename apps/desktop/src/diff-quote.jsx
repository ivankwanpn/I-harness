import React, { useContext, useLayoutEffect, useRef, useState } from 'react'
import { MessageSquarePlus } from 'lucide-react'
import { parseUnifiedDiff } from '../build/retained.mjs'
import { diffLineRange, selectedDiffRange } from './diff-selection.mjs'
import { SelectionButton, SelectionDraft } from './selection-draft.jsx'
import { uiText } from './ui-language.mjs'

function span(start, end) {
  return start === end ? String(start) : start + '–' + end
}

function excerptName(source, range) {
  const { oldStart, oldEnd, newStart, newEnd } = range
  return [
    uiText('差異節錄'), source.folder, source.path,
    oldStart && uiText('原第 {range} 行', { range: span(oldStart, oldEnd) }),
    newStart && uiText('新第 {range} 行', { range: span(newStart, newEnd) }),
    /^[a-f0-9]{7,64}$/i.test(source.revision ?? '') && source.revision.slice(0, 10),
  ].filter(Boolean).join(' · ')
}

// Use only the displayed patch. A review can refer to a past version or
// a deletion. Reopening the working file would silently change the excerpt.
export function useDiffQuote(source, text, rows, target, expanded) {
  const draft = useContext(SelectionDraft)
  const enabled = draft && source?.path && source.sessionId === draft.sessionId
  const root = useRef(null), tools = useRef(null)
  const [range, select] = useState()
  useLayoutEffect(() => select(undefined), [
    draft?.owner, source?.sessionId, source?.path, source?.version, source?.revision, source?.folder, text, expanded, target,
  ])

  function read() {
    const node = root.current
    const selection = node?.ownerDocument.getSelection()
    if (!enabled || !selection || selection.isCollapsed || !node.contains(selection.anchorNode)) return
    return selectedDiffRange(node, rows ?? parseUnifiedDiff(text), selection)
  }
  function capture(event) {
    if (enabled && event.target.closest('.zc-diff')) select(read())
  }
  function matches() {
    const doc = root.current.ownerDocument
    if (doc.getSelection()?.isCollapsed && tools.current?.contains(doc.activeElement)) {
      // Keyboard focus can collapse the selection. A page change must not
      // make identical text in a different row look like the old range.
      const shown = n => root.current.querySelector('[data-diff-row="' + n + '"]')
      return Boolean(shown(range.first) && shown(range.last))
    }
    const live = read()
    return live?.first === range.first && live.last === range.last && live.text === range.text
  }
  useLayoutEffect(() => {
    if (!range) return
    const doc = root.current.ownerDocument
    const reset = () => { if (!matches()) select(undefined) }
    doc.addEventListener('selectionchange', reset)
    return () => doc.removeEventListener('selectionchange', reset)
  }, [range])
  function attach() {
    if (!matches() || draft.append(excerptName(source, range), range.text)) select(undefined)
  }
  const hit = enabled && target?.start !== undefined && diffLineRange(rows, target.row)
  const title = hit && uiText('將符合的整行加入草稿')
  return {
    root, capture, clear: () => select(undefined),
    selection: enabled && range && (
      <div className="neo-selection-tools" ref={tools}>
        <SelectionButton disabled={draft.disabled} add={attach} />
      </div>
    ),
    line: hit && (
      <button type="button" className="neo-diff-quote-line" title={title} aria-label={title}
        disabled={draft.disabled} onClick={() => draft.append(excerptName(source, hit), hit.text)}>
        <MessageSquarePlus size={14} aria-hidden="true" />
      </button>
    ),
  }
}
