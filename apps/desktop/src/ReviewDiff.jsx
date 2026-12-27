import React, { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ChevronDown, ChevronUp, Search, WrapText, X } from 'lucide-react'
import { LightweightDiffPreview, parseUnifiedDiff } from '../build/retained.mjs'
import { diffMatches, diffSections } from './review-diff-navigation.mjs'
import { useDiffQuote } from './diff-quote.jsx'
import { uiText, useLanguage } from './ui-language.mjs'
import './review-diff.css'

// In single-file views the path and revision already have their own labels.
// Keep the raw Git header available without forcing 80 hex digits into the
// reading column. Preserve headers for renames, mode changes and multi-file diffs.
function compactHeader(text) {
  if (!text?.startsWith('diff --git ') || text.includes('\ndiff --git ')) return
  const first = text.indexOf('\n@@ ')
  if (first < 0 || first > 4096) return
  const lines = text.slice(0, first).split('\n')
  if (lines.length !== 4 || !lines[1].startsWith('index ') ||
      !lines[2].startsWith('--- ') || !lines[3].startsWith('+++ ')) return
  return { offset: first + 1, lines: lines.length }
}

// The standard preview has its own summary and page controls. While finding
// a row, keep the same rendering bound and use the original parsed line
// numbers even when the window starts halfway through a large hunk.
function LocatedDiff({ rows, target, skip, wrap }) {
  const scroller = useRef(null), active = useRef(null)
  const first = Math.max(skip, Math.min(target.row - 400, rows.length - 800))
  useLayoutEffect(() => {
    const el = scroller.current
    const box = el.getBoundingClientRect(), hit = active.current.getBoundingClientRect()
    el.scrollTop += hit.top - box.top - (box.height - hit.height) / 2
    el.scrollLeft = wrap ? 0 : Math.max(0, el.scrollLeft + hit.left - box.left - box.width / 2)
  }, [target.row, target.start, target.end, rows, wrap, first])
  return (
    <div className="zc-diff neo-diff-location" ref={scroller} tabIndex={0} role="region"
      aria-label={uiText('差異第 {line} 行', { line: target.row + 1 })}>
      <div>
        {rows.slice(first, first + 800).map(({ line, kind, oldLine, newLine }, i) => {
          const selected = first + i === target.row
          const marking = selected && target.start !== undefined
          return (
            <div className="flex" data-diff-row={first + i} data-kind={kind} data-current={selected || undefined} key={first + i}
              ref={selected && !marking ? active : undefined}>
              <span className="zc-diff-gutter" aria-hidden="true"><span>{oldLine}</span><span>{newLine}</span></span>
              <code className="whitespace-pre">{marking
                ? <>{line.slice(0, target.start)}<mark ref={active}>{line.slice(target.start, target.end)}</mark>{line.slice(target.end)}</>
                : line}</code>
            </div>
          )
        })}
      </div>
    </div>
  )
}

// Share the same line layout for directory, Git and proposed changes. Keeping
// wrapping in CSS preserves whitespace, diff syntax, numbering and copy text.
export function ReviewDiff({ text = '', source }) {
  useLanguage()
  const [wrap, setWrap] = useState(true)
  const [raw, show] = useState(false)
  const [query, setQuery] = useState(null)
  const [index, setIndex] = useState(null)
  const field = useRef(null), trigger = useRef(null)
  const composing = useRef(false)
  const searching = query !== null
  const locating = !!query || (!searching && index !== null)
  const header = useMemo(() => compactHeader(text), [text])
  const { hunks, files } = useMemo(() => diffSections(text), [text])
  const rows = useMemo(() => locating ? parseUnifiedDiff(text) : null, [text, locating])
  const matches = useMemo(() => diffMatches(rows, query), [rows, query])
  const total = searching ? matches?.count ?? 0 : hunks.length
  const target = useMemo(() => searching ? matches?.at(index ?? 0) :
    index !== null && index < hunks.length ? { row: hunks[index] } : null, [index, hunks, matches, searching])
  const reveal = header && target && target.row < header.lines
  const expanded = raw || !!reveal
  const quote = useDiffQuote(source, text, rows, target, expanded)
  const file = target && files.length > 1 ? files.findLast(item => item.row <= target.row)?.name : null

  useLayoutEffect(() => {
    composing.current = false
    setQuery(null)
    setIndex(null)
  }, [text])
  useLayoutEffect(() => { if (searching) field.current.focus() }, [searching])

  function find() {
    if (!searching) {
      setQuery('')
      setIndex(null)
    } else {
      field.current.focus()
      field.current.select()
    }
  }
  function reset() {
    composing.current = false
    setQuery(null)
    setIndex(null)
    trigger.current?.focus({ preventScroll: true })
  }
  function step(delta) {
    if (!total) return
    setIndex(i => ((i ?? (delta > 0 ? -1 : 0)) + total + delta) % total)
  }
  function keyboard(e) {
    if (composing.current || e.nativeEvent.isComposing || e.keyCode === 229 || e.altKey) return
    if (e.ctrlKey || e.metaKey) {
      if (e.key.toLowerCase() !== 'f' || e.shiftKey) return
      find()
    } else if (e.key === 'Escape' && (searching || target)) reset()
    else if ((e.key === 'Enter' && e.target === field.current) || (e.key === 'F3' && (searching || target)))
      step(e.shiftKey ? -1 : 1)
    else return
    e.preventDefault()
    e.stopPropagation()
  }
  const previous = searching ? uiText('上一處符合文字') : uiText('上一個差異區段')
  const next = searching ? uiText('下一處符合文字') : uiText('下一個差異區段')
  return (
    <div className="neo-review-lines" data-wrap={wrap} onKeyDown={keyboard} tabIndex={0}
      ref={quote.root} onPointerUp={quote.capture} onKeyUp={quote.capture}
      role="group" aria-label={uiText('差異檢閱')}>
      <div className="neo-review-lines-actions">
        <button type="button" className="neo-diff-find" ref={trigger} onClick={find} aria-pressed={searching}
          title={uiText('搜尋差異')} aria-label={uiText('搜尋差異')} aria-keyshortcuts="Control+f Meta+f">
          <Search size={14} aria-hidden="true" />
        </button>
        {quote.line}
        {header && (
          <button type="button" aria-pressed={expanded} onClick={() => {
            if (reveal) reset()
            show(!expanded)
          }}>
            {uiText('Git 標頭')}
          </button>
        )}
        <button
          type="button"
          aria-label={uiText('自動換行')}
          aria-pressed={wrap}
          title={wrap ? uiText('保留原始行寬') : uiText('自動換行')}
          onClick={() => setWrap((value) => !value)}
        >
          <WrapText size={13} aria-hidden="true" />
          <span className="neo-diff-wrap-label">{uiText('自動換行')}</span>
        </button>
        {(searching || hunks.length > 1 || target) && (
          <div className="neo-diff-step" data-search={searching}>
            {searching && <input ref={field} type="search" value={query} placeholder={uiText('搜尋差異')}
              onCompositionStart={() => { composing.current = true }}
              onCompositionEnd={() => { composing.current = false }}
              onBlur={() => { composing.current = false }}
              aria-label={uiText('搜尋差異')} onChange={e => { setQuery(e.target.value); setIndex(0) }} />}
            <span role="status">{searching ? query && (total ? (index + 1) + ' / ' + total : uiText('找不到符合的文字'))
              : target ? uiText('區段 {current} / {total}', { current: index + 1, total }) : uiText('{count} 個區段', { count: total })}</span>
            <button type="button" title={previous} aria-label={previous} disabled={!total} onClick={() => step(-1)}>
              <ChevronUp size={14} aria-hidden="true" />
            </button>
            <button type="button" title={next} aria-label={next} disabled={!total} onClick={() => step(1)}>
              <ChevronDown size={14} aria-hidden="true" />
            </button>
            {(searching || target) && <button type="button" title={uiText('返回差異檢閱')}
              aria-label={uiText('返回差異檢閱')} onClick={reset}><X size={14} aria-hidden="true" /></button>}
          </div>
        )}
      </div>
      {target ? (
        <>
          <div className="neo-diff-position" aria-live="polite">
            {file && <bdi title={file}>{file}</bdi>}
            <span>{uiText('差異第 {line} 行，共 {count} 行', {
              line: target.row + 1, count: rows.length - Number(text.endsWith('\n')),
            })}</span>
          </div>
          <LocatedDiff rows={rows} target={target} skip={expanded ? 0 : header?.lines ?? 0} wrap={wrap} />
        </>
      ) : <LightweightDiffPreview text={header && !expanded ? text.slice(header.offset) : text}
        rowOffset={header && !expanded ? header.lines : 0} onPageChange={quote.clear} />}
      {quote.selection}
    </div>
  )
}
