import { toolLabel } from './RecordedTool.jsx'
import React, { useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from 'lucide-react'
import { AttachmentTimeline } from './AttachmentTimeline.jsx'
import { timelineRows } from './view.mjs'
import { highlightConversation } from './conversation-highlight.mjs'
import { ui, uiText } from './ui-language.mjs'
import './conversation-find.css'

// A reading position can be a tool or a stop notice. Ordinary text search
// never targets these, so only provide their sequence for this passage.
function passageRows(page, reading) {
  const rows = timelineRows(page.events, [], true, undefined, toolLabel)
  if (reading && !rows.some(row => row.seqs?.includes(page.revision))) {
    const { revision } = page
    const target = rows.find(row => row.id.startsWith('tool:' + revision + ':') ||
      row.id === 'outcome:' + revision || row.id === 'approval:' + revision)
    if (target) target.seqs = [revision]
  }
  return rows
}

export function HistoricalConversation({
  bridge,
  sessionId,
  sessionScope,
  reading,
  memory,
  onResults,
  initial,
  latest,
  workspace,
  directoryId,
  openSource,
  openOutput,
  openFile,
}) {
  const [search] = useState(() => {
    if (reading) return
    const saved = memory?.current
    const hit = saved?.positions?.[saved.index]
    if (hit && saved.sessionScope === sessionScope && saved.directoryId === directoryId && hit.folderId === sessionScope &&
        hit.sessionId === sessionId && hit.anchor === initial.anchor) return saved
  })
  const [index, setIndex] = useState(search?.index)
  const [focus, setFocus] = useState(initial)
  const [page, setPage] = useState(initial),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const section = useRef(null)
  const hit = search?.positions[index]
  const local = search?.scope === 'session'
  const alive = useRef(true),
    lock = useRef(false)
  useEffect(() => {
    alive.current = true
    if (search) section.current?.focus({ preventScroll: true })
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    if (!hit || page !== focus) return
    const fact = page.events.find(e => e.revision === page.revision)?.fact
    const source = fact?.answer ?? fact?.priorAnswer ?? fact?.text
    return highlightConversation(section.current, source, search.query, hit)
  }, [page, focus, search, hit])
  const read = async (direction, position) => {
    if (lock.current) return
    const target = search?.positions[position]
    const anchor = direction === 'around' ? target?.anchor : direction === 'before' ? page.previous : page.next
    if (!anchor) return
    lock.current = true
    setBusy(true)
    setError('')
    try {
      const result = target && anchor === focus.anchor ? focus : await bridge.request('history/window', {
        sessionId,
        anchor,
        direction,
        origin: initial.anchor,
      })
      if (!alive.current) return
      if (target) {
        if (result.anchor !== anchor) throw Error(ui('搜尋結果的來源已變更，請重新搜尋。'))
        setIndex(position)
        setFocus(result)
        if (memory.current?.positions === search.positions) memory.current = { ...search, index: position }
      }
      setPage(result)
    } catch (e) {
      if (alive.current) setError(e.message)
    } finally {
      lock.current = false
      if (alive.current) setBusy(false)
    }
  }
  const keys = e => {
    if (!search || e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229 ||
        e.altKey || e.ctrlKey || e.metaKey || e.target.closest('dialog,input,textarea,[contenteditable="true"]')) return
    if (e.key === 'Escape' && onResults && !busy) {
      e.preventDefault()
      onResults()
    } else if (local && e.key === 'F3') {
      e.preventDefault()
      void read('around', index + (e.shiftKey ? -1 : 1))
    }
  }
  return (
    <section className="neo-search-history" data-reading={reading || undefined}
      aria-label={reading ? ui('上次閱讀位置') : ui('搜尋命中的歷史片段')} ref={section} tabIndex={-1} onKeyDown={keys}>
      <header>
        {search && onResults && (
          <button type="button" onClick={onResults} disabled={busy}>
            <ArrowLeft size={14} aria-hidden="true" />{ui('返回搜尋結果')}
          </button>
        )}
        {!local && !reading && <span className="neo-history-source" title={workspace + ' · ' + directoryId}>
          {workspace.split(/[\\/]/).filter(Boolean).at(-1)}
        </span>}
        {page === focus ? (
          <strong>{reading ? ui('上次閱讀位置') : uiText('紀錄 {revision}', { revision: focus.revision })}</strong>
        ) : (
          <button disabled={busy} onClick={() => setPage(focus)}>
            {reading ? ui('回到上次閱讀位置') : ui('回到命中處')}
          </button>
        )}
        <button
          className="neo-icon"
          title="較早片段"
          aria-label="較早片段"
          disabled={busy || !page.previous}
          onClick={() => read('before')}
        >
          <ChevronLeft size={16} />
        </button>
        <button
          className="neo-icon"
          title="較後片段"
          aria-label="較後片段"
          disabled={busy || !page.next}
          onClick={() => read('after')}
        >
          <ChevronRight size={16} />
        </button>
        <button onClick={latest}>
          <ArrowDown size={14} />
          回到最新內容
        </button>
      </header>
      {search && <div className="neo-conversation-find" role="group" aria-label={ui('搜尋結果')}>
        <mark title={search.query}>{search.query}</mark>
        {local && <>
          <span role="status">{index + 1} / {search.positions.length}{search.more ? '+' : ''}</span>
          <button type="button" className="neo-icon" disabled={busy || !index}
            title={ui('上一個搜尋結果') + ' (Shift+F3)'} aria-label={ui('上一個搜尋結果')}
            onClick={() => read('around', index - 1)}><ChevronUp size={16} /></button>
          <button type="button" className="neo-icon" disabled={busy || !search.positions[index + 1]}
            title={ui('下一個搜尋結果') + ' (F3)'} aria-label={ui('下一個搜尋結果')}
            onClick={() => read('around', index + 1)}><ChevronDown size={16} /></button>
        </>}
      </div>}
      {error && <span role="alert">{error}</span>}
      <AttachmentTimeline
        key={JSON.stringify([page.events[0]?.revision, index])}
        bridge={bridge}
        openSource={openSource}
        openFile={openFile}
        openOutput={openOutput}
        sessionId={sessionId}
        rows={passageRows(page, reading)}
        historical
        targetSeq={page === focus ? focus.revision : undefined}
      />
    </section>
  )
}
