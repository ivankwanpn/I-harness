import { toolLabel } from './RecordedTool.jsx'
import React, { useEffect, useRef, useState } from 'react'
import { ArrowDown, ChevronLeft, ChevronRight } from 'lucide-react'
import { AttachmentTimeline } from './AttachmentTimeline.jsx'
import { timelineRows } from './view.mjs'

export function HistoricalConversation({
  bridge,
  sessionId,
  initial,
  latest,
  workspace,
  directoryId,
  openSource,
  openOutput,
}) {
  const [page, setPage] = useState(initial),
    [busy, setBusy] = useState(false),
    [error, setError] = useState('')
  const alive = useRef(true),
    lock = useRef(false)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const read = async (direction) => {
    if (lock.current) return
    const anchor = direction === 'before' ? page.previous : page.next
    if (!anchor) return
    lock.current = true
    setBusy(true)
    setError('')
    try {
      const result = await bridge.request('history/window', {
        sessionId,
        anchor,
        direction,
        origin: initial.anchor,
      })
      if (alive.current) setPage(result)
    } catch (e) {
      if (alive.current) setError(e.message)
    } finally {
      lock.current = false
      if (alive.current) setBusy(false)
    }
  }
  return (
    <section className="neo-search-history" aria-label="搜尋命中的歷史片段">
      <header>
        <span className="neo-history-source" title={workspace + ' · ' + directoryId}>
          {workspace.split(/[\\/]/).filter(Boolean).at(-1)} · {directoryId.slice(0, 8)}
        </span>
        {page === initial ? (
          <strong>搜尋命中 · 紀錄 {initial.revision}</strong>
        ) : (
          <button disabled={busy} onClick={() => setPage(initial)}>
            回到命中處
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
      {error && <span role="alert">{error}</span>}
      <AttachmentTimeline
        key={page.events[0]?.revision ?? 0}
        bridge={bridge}
        openSource={openSource}
        openOutput={openOutput}
        sessionId={sessionId}
        rows={timelineRows(page.events, [], true, undefined, toolLabel)}
        historical
        targetSeq={page === initial ? initial.revision : undefined}
      />
    </section>
  )
}
