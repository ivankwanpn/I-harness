import { toolLabel } from './RecordedTool.jsx'
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowLeft, ChevronDown, ChevronLeft, ChevronRight, ChevronUp } from 'lucide-react'
import { AttachmentTimeline } from './AttachmentTimeline.jsx'
import { timelineRows } from './view.mjs'
import { highlightConversation } from './conversation-highlight.mjs'
import { historyMatches } from './conversation-positions.mjs'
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
  birth,
  suspended = false,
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
  documents,
}) {
  const [search, setSearch] = useState(() => {
    if (reading) return
    const saved = memory?.current
    const hit = saved?.positions?.[saved.index]
    if (hit && (!birth || saved.birth === birth) && saved.sessionScope === sessionScope &&
        saved.directoryId === directoryId && hit.folderId === sessionScope &&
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
  const reader = useRef(null), pending = useRef(null)
  const release = () => {
    reader.current?.close()
    reader.current = null
  }
  // The work area stays mounted behind Settings and search results. Do not
  // retain a cursor or let a late answer move the selection on another page.
  useLayoutEffect(() => {
    if (suspended) return
    setBusy(false)
    if (search) section.current?.focus({ preventScroll: true })
    return () => {
      pending.current = null
      release()
    }
  }, [bridge, sessionId, sessionScope, birth, suspended])
  useEffect(() => {
    if (suspended || !hit || page !== focus) return
    const fact = page.events.find(e => e.revision === page.revision)?.fact
    const source = fact?.answer ?? fact?.priorAnswer ?? fact?.text
    return highlightConversation(section.current, source, search.query, hit)
  }, [page, focus, search, hit, suspended])
  const read = async (direction, position) => {
    if (pending.current || suspended) return
    const more = local && search.more && position === search.positions.length
    if (direction === 'around' && !more && !search?.positions[position]) return
    const task = {}
    pending.current = task
    setBusy(true)
    setError('')
    try {
      let next = search
      if (more) {
        reader.current ??= historyMatches(bridge, search)
        const chunk = await reader.current.more(search.positions.at(-1))
        if (pending.current !== task) return
        const positions = [...search.positions, ...chunk.positions]
        next = { ...search, positions, loaded: positions.length, more: chunk.more }
        if (!chunk.more) release()
      }
      const target = next?.positions[position]
      const anchor = direction === 'around' ? target?.anchor : direction === 'before' ? page.previous : page.next
      if (!anchor) return
      const result = target && anchor === focus.anchor ? focus : await bridge.request('history/window', {
        sessionId, anchor, direction, origin: initial.anchor,
      })
      if (pending.current !== task) return
      if (target) {
        if (result.anchor !== anchor) throw Error(ui('搜尋結果的來源已變更，請重新搜尋。'))
        setSearch(next)
        setIndex(position)
        setFocus(result)
        if (memory.current?.positions === search.positions) memory.current = { ...next, index: position }
      }
      setPage(result)
    } catch (e) {
      if (pending.current === task) {
        if (more) release()
        setError(e.message)
      }
    } finally {
      if (pending.current === task) {
        pending.current = null
        setBusy(false)
      }
    }
  }
  const keys = e => {
    if (!search || e.defaultPrevented || e.nativeEvent.isComposing || e.keyCode === 229 ||
        e.altKey || e.ctrlKey || e.metaKey || e.target.closest('dialog,input,textarea,[contenteditable="true"]')) return
    if (e.key === 'Escape' && onResults) {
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
          <button type="button" onClick={onResults}>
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
          <span role="status">{busy ? ui('搜尋中…') :
            (index + 1) + ' / ' + search.positions.length + (search.more ? '+' : '')}</span>
          <button type="button" className="neo-icon" disabled={busy || !index}
            title={ui('上一個搜尋結果') + ' (Shift+F3)'} aria-label={ui('上一個搜尋結果')}
            onClick={() => read('around', index - 1)}><ChevronUp size={16} /></button>
          <button type="button" className="neo-icon" disabled={busy || (!search.positions[index + 1] && !search.more)}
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
        documents={documents}
        openOutput={openOutput}
        sessionId={sessionId}
        rows={passageRows(page, reading)}
        historical
        targetSeq={page === focus ? focus.revision : undefined}
      />
    </section>
  )
}
