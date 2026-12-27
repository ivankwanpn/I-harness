import React, { useContext, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { GitBranch, MessageSquarePlus, Quote } from 'lucide-react'
import { SelectionDraft } from './selection-draft.jsx'
import { promptRecordAt } from './prompt-admission.mjs'
import { ui } from './ui-language.mjs'
import './message-selection.css'

function selectedPassage(container) {
  const selection = container?.ownerDocument.getSelection()
  if (selection?.rangeCount !== 1 || selection.isCollapsed) return
  const range = selection.getRangeAt(0)
  const node = range.commonAncestorContainer
  const block = (node.nodeType === 1 ? node : node.parentElement)?.closest('.timeline-message')
  if (!block || !container.contains(block) || block.closest('.neo-thread-body') !== container) return
  const row = block.closest('[data-row-id]')
  if (!row || !/^message:\d+$/.test(row.dataset.rowId)) return
  for (const control of block.querySelectorAll('button,input,textarea,summary,.message-actions,[aria-hidden=true]')) {
    if (range.intersectsNode(control)) return
  }
  const text = selection.toString()
  if (!text.trim() || !text.isWellFormed()) return
  const rect = range.getBoundingClientRect()
  const viewport = block.closest('.timeline')?.getBoundingClientRect()
  if (!rect.height || !viewport || rect.bottom < viewport.top || rect.top > viewport.bottom) return
  return { text, block, row: row.dataset.rowId, rect }
}

// Read only a completed, single-message selection. Mount the small toolbar
// outside the virtual rows so it cannot shift their measured positions.
export function MessageSelection({ thread, records, aside, branch }) {
  const draft = useContext(SelectionDraft)
  const [passage, pick] = useState(null)
  const bar = useRef(null)
  useLayoutEffect(() => {
    const container = thread.current
    if (!container) return
    const doc = container.ownerDocument
    const win = doc.defaultView
    let frame
    function reset() {
      win.cancelAnimationFrame(frame)
      pick(null)
    }
    function settle() {
      win.cancelAnimationFrame(frame)
      frame = win.requestAnimationFrame(() => pick(selectedPassage(container) ?? null))
    }
    function down(event) {
      if (!bar.current?.contains(event.target)) reset()
    }
    function keyboard(event) {
      if (!bar.current || event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (event.target !== doc.body && !container.contains(event.target) && !bar.current.contains(event.target)) {
        reset()
        return
      }
      if (event.key === 'Escape' && bar.current) {
        event.preventDefault()
        reset()
      } else if (event.key === 'Tab' && !event.shiftKey && bar.current && !bar.current.contains(event.target)) {
        const first = bar.current.querySelector('button:not(:disabled)')
        if (first) {
          event.preventDefault()
          first.focus({ preventScroll: true })
        }
      }
    }
    function selectedByKey(event) {
      if (!event.isComposing && event.shiftKey && /^(Arrow|Home|End)/.test(event.key)) settle()
    }
    function selectionChanged() {
      if (bar.current && !bar.current.contains(doc.activeElement) && doc.getSelection()?.isCollapsed) reset()
    }
    container.addEventListener('pointerup', settle)
    container.addEventListener('scroll', reset, true)
    doc.addEventListener('pointerdown', down)
    doc.addEventListener('selectionchange', selectionChanged)
    doc.addEventListener('keydown', keyboard)
    doc.addEventListener('keyup', selectedByKey)
    win.addEventListener('resize', reset)
    return () => {
      win.cancelAnimationFrame(frame)
      container.removeEventListener('pointerup', settle)
      container.removeEventListener('scroll', reset, true)
      doc.removeEventListener('pointerdown', down)
      doc.removeEventListener('selectionchange', selectionChanged)
      doc.removeEventListener('keydown', keyboard)
      doc.removeEventListener('keyup', selectedByKey)
      win.removeEventListener('resize', reset)
    }
  }, [thread])
  useLayoutEffect(() => {
    if (!bar.current || !passage) return
    const { rect } = passage
    const popup = bar.current.getBoundingClientRect()
    const x = rect.left + (rect.width - popup.width) / 2
    const y = rect.top > popup.height + 14 ? rect.top - popup.height - 6 : rect.bottom + 6
    bar.current.style.left = Math.max(6, Math.min(x, window.innerWidth - popup.width - 6)) + 'px'
    bar.current.style.top = Math.max(6, Math.min(y, window.innerHeight - popup.height - 6)) + 'px'
  }, [passage, aside, branch])
  if (!passage || !draft) return null
  const revision = Number(passage.row.slice('message:'.length))
  const fact = promptRecordAt(records, revision)?.fact
  const prompt = fact?.type === 'input/admitted' && fact.origin?.kind === 'human'
  if (!prompt && fact?.type !== 'turn/end') return null
  const label = prompt ? ui('提問節錄') : ui('回覆節錄')
  const run = (action) => {
    const container = thread.current
    if (!container?.contains(passage.block) || passage.block.closest('[data-row-id]')?.dataset.rowId !== passage.row) {
      pick(null)
      return
    }
    if (action(label, passage.text) !== false) {
      pick(null)
      const selection = container.ownerDocument.getSelection()
      if (passage.block.contains(selection?.anchorNode)) selection.removeAllRanges()
    }
  }
  return createPortal(
    <div role="group" className="neo-quote-actions" aria-label="選取文字操作" ref={bar}
      onMouseDown={event => event.preventDefault()}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) pick(null) }}>
      <button type="button" disabled={draft.disabled} onClick={() => run(draft.append)}>
        <Quote size={14} />引用至草稿
      </button>
      {aside && <button type="button" onClick={() => run(aside)}>
        <MessageSquarePlus size={14} />在側邊追問
      </button>}
      {branch && prompt && <button type="button" onClick={() => run(() => branch(fact))}>
        <GitBranch size={14} />從此提問分支
      </button>}
    </div>,
    passage.block.ownerDocument.body,
  )
}
