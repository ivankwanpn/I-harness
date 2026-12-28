import React, { useContext, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Copy, GitBranch, MessageSquarePlus, Quote } from 'lucide-react'
import { SelectionDraft } from './selection-draft.jsx'
import { humanPrompt, promptRecordAt } from './prompt-admission.mjs'
import { RowMenu, copyMenuText, isMenuKey } from './RowMenu.jsx'
import { ui } from './ui-language.mjs'
import './message-selection.css'

const controls = [
  'button,input,textarea,select,summary,[contenteditable]:not([contenteditable=false]),[role=button],[role=textbox]',
  '[hidden],[inert],[aria-hidden=true],.message-actions,.timeline-user-images,.output-block-toolbar,.output-block-pagination',
].join(',')
const links = 'a,[role=link],[data-workspace-link]'

function messageAt(container, node) {
  const block = (node.nodeType === 1 ? node : node.parentElement)?.closest('.timeline-message')
  if (!block || !container.contains(block) || block.closest('.neo-thread-body') !== container ||
    block.closest('[hidden],[inert],[aria-hidden=true],.neo-search-history,.timeline-tool,.timeline-reasoning')) return
  const row = block.parentElement?.dataset.rowId
  if (!/^message:[1-9]\d*$/.test(row)) return
  return { block, row }
}

function messageRecord({ block, row }, records) {
  if (!records?.length) return
  const record = promptRecordAt(records, Number(row.slice('message:'.length)))
  if (block.matches('.timeline-user') && humanPrompt(record) && record.fact.inputId) return record
  if (block.matches('.timeline-assistant') && record?.fact?.type === 'turn/end' && !record.goalReplyMissing) return record
}

function selectedPassage(container) {
  const selection = container?.ownerDocument.getSelection()
  if (selection?.rangeCount !== 1 || selection.isCollapsed) return
  const range = selection.getRangeAt(0)
  const source = messageAt(container, range.commonAncestorContainer)
  if (!source) return
  for (const control of source.block.querySelectorAll(controls)) {
    if (range.intersectsNode(control)) return
  }
  const text = selection.toString()
  if (!text.trim() || !text.isWellFormed()) return
  const rect = range.getBoundingClientRect()
  const viewport = source.block.closest('.timeline')?.getBoundingClientRect()
  if (!rect.height || !viewport || rect.bottom < viewport.top || rect.top > viewport.bottom) return
  return { ...source, text, rect, range: range.cloneRange() }
}

// Menu focus can collapse the browser selection. A new, nonempty selection
// belongs to its own gesture and must not be cleared or quoted by this one.
function sameSelection({ block, range, text }) {
  const selection = block.ownerDocument.getSelection()
  if (!selection || selection.isCollapsed) return true
  if (selection.rangeCount !== 1) return false
  const current = selection.getRangeAt(0)
  return current.startContainer === range.startContainer && current.startOffset === range.startOffset &&
    current.endContainer === range.endContainer && current.endOffset === range.endOffset &&
    selection.toString() === text
}

// Test fragments, not the bounding box: wrapped lines can leave gaps.
function hitsSelection(target, point) {
  const selection = target.ownerDocument.getSelection()
  if (selection?.rangeCount !== 1 || selection.isCollapsed) return false
  const range = selection.getRangeAt(0)
  return range.intersectsNode(target) && Array.from(range.getClientRects()).some(r =>
    r.width && r.height && point.x >= r.left && point.x < r.right && point.y >= r.top && point.y < r.bottom)
}

function messageMenu(container, event, live, copy) {
  const target = event.target.nodeType === 1 ? event.target : event.target.parentElement
  if (!target || target.closest(controls + ',' + links)) return
  const keyboard = event.type === 'keydown'
  const point = { x: event.clientX, y: event.clientY }
  const selected = keyboard || hitsSelection(target, point)
  const selection = selected && selectedPassage(container)
  // A selection across rows or controls is not an unselected message.
  if (selected && !selection) return
  const source = keyboard ? selection : messageAt(container, target)
  const anchor = source?.block.closest('.timeline')
  const { draft, records, aside, branch } = live.current
  if (!anchor || !draft || (selected && source.block !== selection.block) || (keyboard && event.target !== anchor)) return
  const record = messageRecord(source, records)
  if (!record) return
  const prompt = record.fact.type === 'input/admitted'
  const original = prompt ? record.fact.text : record.fact.answer
  if (typeof original !== 'string' || !original.trim() || !original.isWellFormed()) return
  if (keyboard) {
    point.x = selection.rect.left
    point.y = selection.rect.bottom
  }
  const { block } = source
  const text = selected ? selection.text : original
  const content = block.textContent
  const valid = () => {
    const now = live.current
    return now?.draft && now.draft.owner === draft.owner && now.draft.disabled === draft.disabled &&
      Boolean(now.aside) === Boolean(aside) && Boolean(now.branch) === Boolean(branch) &&
      block.isConnected && messageAt(container, block)?.row === source.row && block.textContent === content &&
      (!selected || sameSelection(selection)) &&
      messageRecord(source, now.records) === record && (prompt ? record.fact.text : record.fact.answer) === original
  }
  const excerpt = key => () => {
    if (!valid()) return
    const action = key === 'draft' ? live.current.draft.append : live.current.aside
    if (action(ui(prompt ? '提問節錄' : '回覆節錄'), text) !== false) {
      const current = container.ownerDocument.getSelection()
      if (block.contains(current?.anchorNode) && sameSelection(selection)) current.removeAllRanges()
    }
  }
  return {
    anchor, point, valid, label: ui(selected ? '選取文字操作' : '訊息操作'),
    items: [
      [selected ? '複製選取文字' : '複製訊息原文', Copy, () => { if (valid()) copy(text, point) }],
      selected && ['引用至草稿', Quote, !draft.disabled && excerpt('draft')],
      selected && aside && ['在側邊追問', MessageSquarePlus, excerpt('aside')],
      !selected && prompt && branch && ['從此提問分支', GitBranch, () => { if (valid()) live.current.branch(record.fact) }],
    ],
  }
}

// Read only a completed, single-message selection. Mount the small toolbar
// outside the virtual rows so it cannot shift their measured positions.
export function MessageSelection({ thread, records, aside, branch }) {
  const draft = useContext(SelectionDraft)
  const [passage, pick] = useState(null)
  const [menu, show] = useState(null)
  const [notice, tell] = useState(null)
  const live = useRef(null), copying = useRef(null)
  const bar = useRef(null)
  useLayoutEffect(() => {
    live.current = { draft, records, aside, branch, menu }
    if (menu && !menu.valid()) show(null)
    return () => { live.current = null }
  })
  useLayoutEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => tell(null), 1800)
    return () => clearTimeout(timer)
  }, [notice])
  useLayoutEffect(() => {
    const container = thread.current
    if (!container) return
    const doc = container.ownerDocument
    const win = doc.defaultView
    let frame
    function reset() {
      win.cancelAnimationFrame(frame)
      pick(null)
      show(null)
    }
    async function copy(text, point) {
      const ticket = {}
      copying.current = ticket
      try {
        await copyMenuText(text)
        if (copying.current === ticket) tell({ point, ok: true })
      } catch {
        if (copying.current === ticket) tell({ point, ok: false })
      }
    }
    function context(event) {
      if (event.defaultPrevented) return
      reset()
      const next = messageMenu(container, event, live, copy)
      if (!next) return
      event.preventDefault()
      event.stopPropagation()
      show(next)
    }
    function settle(event) {
      if (event?.button != null && event.button !== 0) return
      win.cancelAnimationFrame(frame)
      frame = win.requestAnimationFrame(() => pick(selectedPassage(container) ?? null))
    }
    function down(event) {
      if (!bar.current?.contains(event.target) && !event.target.closest?.('.neo-row-menu')) reset()
    }
    function keyboard(event) {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return
      if (isMenuKey(event) && event.target.matches?.('.timeline')) return context(event)
      if (!bar.current) return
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
      const active = live.current?.menu
      if (active && !active.valid()) show(null)
      if (bar.current && !bar.current.contains(doc.activeElement) && doc.getSelection()?.isCollapsed) reset()
    }
    container.addEventListener('contextmenu', context)
    container.addEventListener('pointerup', settle)
    container.addEventListener('scroll', reset, true)
    doc.addEventListener('pointerdown', down)
    doc.addEventListener('selectionchange', selectionChanged)
    doc.addEventListener('keydown', keyboard)
    doc.addEventListener('keyup', selectedByKey)
    win.addEventListener('resize', reset)
    return () => {
      win.cancelAnimationFrame(frame)
      copying.current = null
      container.removeEventListener('contextmenu', context)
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
  if (menu) return <RowMenu menu={menu} dismiss={() => show(null)} />
  if (!passage || !draft) return notice && createPortal(
    <span className="neo-message-copy" role={notice.ok ? 'status' : 'alert'}
      style={{ left: Math.max(60, Math.min(window.innerWidth - 60, notice.point.x)),
        top: Math.max(44, Math.min(window.innerHeight - 6, notice.point.y)) }}>
      {notice.ok ? ui('已複製') : ui('複製失敗')}
    </span>, document.body)
  const fact = messageRecord(passage, records)?.fact
  if (!fact) return null
  const prompt = fact.type === 'input/admitted'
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
