import React, { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Check, ChevronDown, ChevronUp, CircleAlert, Copy, Link2, Search, X } from 'lucide-react'
import { uiText, useLanguage } from './ui-language.mjs'
import { fileMatches } from './file-preview-navigation.mjs'
import './file-preview-tools.css'

export function CopyFilePath({ value, position, verify }) {
  const request = useRef(null)
  const [notice, setNotice] = useState('')
  useLayoutEffect(() => {
    setNotice('')
    return () => { request.current = null }
  }, [value])
  useLayoutEffect(() => {
    if (!notice) return
    const timer = setTimeout(() => setNotice(''), 1800)
    return () => clearTimeout(timer)
  }, [notice])
  const action = position ? uiText('複製位置 {location}', { location: value }) : uiText('複製相對路徑')
  const copy = async () => {
    if (verify && !verify()) return
    const ticket = {}
    request.current = ticket
    try {
      await navigator.clipboard.writeText(value)
      if (request.current === ticket) setNotice('done')
    } catch {
      if (request.current === ticket) setNotice('error')
    }
  }
  const message = notice === 'done' ? uiText('已複製路徑') : notice === 'error' ? uiText('複製失敗') : ''
  const Icon = notice === 'done' ? Check : notice === 'error' ? CircleAlert : position ? Link2 : Copy
  return (
    <button type="button" className="neo-icon neo-file-copy" onClick={copy} onMouseDown={e => e.preventDefault()}
      title={message || action} aria-label={action} data-result={notice}>
      <Icon size={14} aria-hidden="true" />
      <span role="status">{message}</span>
    </button>
  )
}

export function FileFocus({ text, range, version }) {
  const mark = useRef(null)
  useLayoutEffect(() => {
    const node = mark.current
    const pane = node.closest('.neo-file-document')
    const height = pane?.clientHeight
    node.scrollIntoView?.({ block: height && node.offsetHeight > height / 2 ? 'start' : 'center', inline: 'nearest' })
    const header = pane?.querySelector('.neo-file-navigation')
    if (header) {
      const covered = header.getBoundingClientRect().bottom - node.getBoundingClientRect().top
      if (covered > 0) pane.scrollTop -= covered + 6
    }
  }, [range.start, range.end, version])
  return <>
    {text.slice(0, range.start)}
    <mark className="neo-file-focus" ref={mark}>{text.slice(range.start, range.end)}</mark>
    {text.slice(range.end)}
  </>
}

export function useFileFind(file, reading = false, title = uiText('搜尋本檔')) {
  useLanguage()
  const [query, setQuery] = useState(null)
  const [index, setIndex] = useState(0)
  const field = useRef(null), trigger = useRef(null), composing = useRef(false)
  const open = query !== null
  const matches = useMemo(() => fileMatches(file?.content, query), [file?.content, query])
  const count = matches?.count ?? 0
  const current = index < count ? index : 0
  const partial = file && (file.offset > 0 || file.nextOffset !== undefined)
  useLayoutEffect(() => {
    composing.current = false
    setIndex(0)
    setQuery(null)
  }, [file?.path, file?.version, file?.revision, reading])
  useLayoutEffect(() => { if (open) field.current?.focus({ preventScroll: true }) }, [open])
  function find() {
    if (!open) setQuery('')
    else {
      field.current.focus({ preventScroll: true })
      field.current.select()
    }
  }
  function close() {
    setIndex(0)
    setQuery(null)
    trigger.current?.focus({ preventScroll: true })
  }
  function step(delta) {
    if (count) setIndex(i => ((i < count ? i : 0) + delta + count) % count)
  }
  function keyDown(event) {
    if (!file || event.defaultPrevented || composing.current || event.nativeEvent?.isComposing || event.isComposing ||
        event.keyCode === 229 || event.altKey || event.target.closest('[role="dialog"]')) return
    if (event.ctrlKey || event.metaKey) {
      if (event.key.toLowerCase() !== 'f' || event.shiftKey) return
      find()
    } else if (open && event.key === 'Escape') close()
    else if (open && (event.key === 'F3' || (event.target === field.current && event.key === 'Enter')))
      step(event.shiftKey ? -1 : 1)
    else return
    event.preventDefault()
    event.stopPropagation()
  }
  return {
    keyDown,
    querying: !!query,
    match: matches?.at(current),
    trigger: file && (
      <button type="button" className="neo-icon" aria-label={title} title={title} aria-pressed={open}
        aria-keyshortcuts="Control+f Meta+f" ref={trigger} onClick={find}>
        <Search size={14} aria-hidden="true" />
      </button>
    ),
    bar: open && (
      <div className="neo-file-find" role="search" aria-label={title}>
        <input ref={field} type="search" value={query} maxLength={512} aria-label={title} placeholder={title}
          onCompositionStart={() => { composing.current = true }}
          onCompositionEnd={() => { composing.current = false }}
          onBlur={() => { composing.current = false }}
          onChange={event => { setQuery(event.target.value); setIndex(0) }} />
        <span role="status">
          {query && (count ? (current + 1) + ' / ' + count : uiText('找不到符合的文字'))}
          {partial && <small>{uiText('僅搜尋已載入範圍')}</small>}
        </span>
        <button className="neo-icon" type="button" disabled={!count} aria-label={uiText('上一處符合文字')}
          title={uiText('上一處符合文字')} onClick={() => step(-1)}><ChevronUp size={14} /></button>
        <button className="neo-icon" type="button" disabled={!count} aria-label={uiText('下一處符合文字')}
          title={uiText('下一處符合文字')} onClick={() => step(1)}><ChevronDown size={14} /></button>
        <button className="neo-icon" type="button" aria-label={uiText('關閉搜尋')}
          title={uiText('關閉搜尋')} onClick={close}><X size={14} /></button>
      </div>
    ),
  }
}
