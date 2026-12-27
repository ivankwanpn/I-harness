import React, { useLayoutEffect, useRef, useState } from 'react'
import { ArrowDownToLine, ChevronDown, ChevronUp, Search, X } from 'lucide-react'
import { uiText, useLanguage } from './ui-language.mjs'
import './terminal-bar.css'

// Plain Ctrl+F belongs to the shell and full-screen programs.
function findShortcut(e) {
  return !e.defaultPrevented && !e.altKey && !e.isComposing && e.keyCode !== 229 && !e.getModifierState?.('AltGraph') &&
    e.key.toLowerCase() === 'f' &&
    ((e.ctrlKey && e.shiftKey && !e.metaKey) || (e.metaKey && !e.ctrlKey && !e.shiftKey))
}

function TerminalFind({ terminal, search, input, close }) {
  const [query, setQuery] = useState('')
  const [composing, setComposing] = useState(false)
  const [missing, setMissing] = useState(false)
  const match = useRef(null)
  const lastQuery = useRef('')

  function release() {
    // Leave a later mouse selection alone. Only clear this find's selection.
    if (match.current && match.current.at === JSON.stringify(terminal.getSelectionPosition()) &&
        match.current.text === terminal.getSelection()) terminal.clearSelection()
    match.current = null
    search.clearDecorations()
  }
  function step(older) {
    if (!query || composing) return
    // SearchAddon navigates wrapped terminal cells. No decorations or
    // result counts: these require the proposed decoration API in xterm 5.
    const found = older ? search.findPrevious(query) : search.findNext(query)
    match.current = found ? { at: JSON.stringify(terminal.getSelectionPosition()), text: terminal.getSelection() } : null
    setMissing(!found)
  }
  useLayoutEffect(() => {
    if (composing || lastQuery.current === query) return
    lastQuery.current = query
    if (query) step(true)
    else {
      release()
      setMissing(false)
    }
  }, [query, composing])
  useLayoutEffect(() => {
    if (!missing || composing || !query) return
    // A live command may print the first match later. Only follow an empty
    // search at the tail; never scroll away from an existing match or reader.
    let timer
    const updates = terminal.onWriteParsed(() => {
      if (timer) return
      timer = setTimeout(() => {
        timer = null
        const buffer = terminal.buffer.active
        if (document.activeElement === input.current && !terminal.hasSelection() &&
            buffer.viewportY === buffer.baseY) step(true)
        else setMissing(false)
      }, 250)
    })
    return () => { clearTimeout(timer); updates.dispose() }
  }, [terminal, query, missing, composing, input])
  function dismiss() {
    release()
    close()
    terminal.focus()
  }
  const label = uiText('搜尋終端機')
  return (
    <div className="neo-terminal-find" role="search" aria-label={label} onKeyDown={e => {
      if (composing || e.nativeEvent.isComposing || e.keyCode === 229) return
      if (findShortcut(e.nativeEvent)) {
        input.current.focus()
        input.current.select()
      }
      else if (e.ctrlKey || e.metaKey || e.altKey) return
      else if (e.key === 'Escape') dismiss()
      else if (e.target === input.current && (e.key === 'Enter' || e.key === 'ArrowUp' || e.key === 'ArrowDown'))
        step(e.key === 'ArrowUp' || (e.key === 'Enter' && !e.shiftKey))
      else return
      e.preventDefault()
      e.stopPropagation()
    }}>
      <input type="search" autoFocus ref={input} value={query} aria-label={label} placeholder={label}
        autoComplete="off" spellCheck={false} onChange={e => setQuery(e.target.value)}
        onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
        onBlur={() => setComposing(false)} />
      {missing && !composing && <span role="status">{uiText('無相符項目')}</span>}
      {[true, false].map(older => {
        const title = older ? uiText('往上搜尋') : uiText('往下搜尋')
        const Icon = older ? ChevronUp : ChevronDown
        return (
          <button key={title} type="button" className="neo-icon" title={title + (older ? ' (Enter)' : ' (Shift+Enter)')}
            aria-label={title} aria-keyshortcuts={older ? 'Enter' : 'Shift+Enter'}
            disabled={!query || composing} onClick={() => { step(older); input.current.focus() }}>
            <Icon size={14} aria-hidden="true" />
          </button>
        )
      })}
      <button type="button" className="neo-icon" title={uiText('關閉搜尋')} aria-label={uiText('關閉搜尋')}
        onClick={dismiss}><X size={14} aria-hidden="true" /></button>
    </div>
  )
}

export function TerminalBar({ terminal, search, children }) {
  useLanguage()
  const [open, setOpen] = useState(false)
  const [away, setAway] = useState(false)
  const input = useRef(null)
  function find() {
    if (input.current) {
      input.current.focus()
      input.current.select()
    } else setOpen(true)
  }
  useLayoutEffect(() => {
    let previous
    function sync() {
      const { viewportY, baseY } = terminal.buffer.active
      const scrolled = viewportY < baseY
      if (scrolled !== previous) {
        previous = scrolled
        setAway(scrolled)
      }
    }
    sync()
    const watch = [terminal.onScroll(sync), terminal.onResize(sync), terminal.onWriteParsed(sync)]
    terminal.attachCustomKeyEventHandler(event => {
      if (event.type !== 'keydown' || !findShortcut(event)) return true
      event.preventDefault()
      event.stopPropagation()
      if (!event.repeat) find()
      return false
    })
    return () => {
      for (const subscription of watch) subscription.dispose()
      terminal.attachCustomKeyEventHandler(() => true)
    }
  }, [terminal])
  return (
    <div className="neo-terminal-bar">
      {open ? <TerminalFind terminal={terminal} search={search} input={input} close={() => setOpen(false)} /> : (
        <>
          {children}
          <button type="button" className="neo-icon" aria-label={uiText('搜尋終端機')}
            aria-keyshortcuts="Control+Shift+f Meta+f"
            title={uiText('搜尋終端機') + (/Mac/.test(window.navigator.platform) ? ' (⌘F)' : ' (Ctrl+Shift+F)')} onClick={find}>
            <Search size={14} aria-hidden="true" />
          </button>
        </>
      )}
      {away && (
        <button type="button" className="neo-icon" aria-label={uiText('回到底部')} title={uiText('回到底部')}
          onClick={() => {
            terminal.scrollToBottom()
            if (input.current) input.current.focus()
            else terminal.focus()
          }}>
          <ArrowDownToLine size={14} aria-hidden="true" />
        </button>
      )}
    </div>
  )
}
