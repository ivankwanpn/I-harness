import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { BookMarked, X } from 'lucide-react'
import { Timeline } from '../build/retained.mjs'
import { useAnswerLinks } from './DocumentActions.jsx'
import { sameImages } from '@ih-neo/core'
import { useTimelineSources, recordedToolContext } from './TimelineSources.jsx'
import { useReasoningRows } from './ModelPresentation.jsx'
import { programDetail, programVariant } from './records.mjs'
import { useTimelineReading } from './use-timeline-reading.mjs'
import { ui } from './ui-language.mjs'
import './timeline-reading.css'

function liveActivity(row, approval, programs) {
  if (row.resultReceived || row.turn?.complete || row.notDispatched) return
  const awaiting = approval && row.id === 'tool:' + approval.request + ':' + (approval.outerCallId ?? approval.callId)
  if (row.name !== 'run_code') return { awaiting: Boolean(awaiting) }
  // The pending card identifies an exact proposed operation. It takes
  // precedence over an earlier dispatch, but does not count as a dispatch.
  if (awaiting) {
    if (!approval.outerCallId) return { awaiting: true }
    const tool = approval.tool
    let args
    try { args = JSON.parse(approval.argumentsJson) } catch {}
    return { awaiting: true, activity: { tool, detail: programDetail(tool, args), variant: programVariant(tool, args) } }
  }
  const latest = programs?.find(entry => entry.tool && row.id === 'tool:' + entry.request + ':' + entry.callId)
  if (latest) return { activity: latest }
}

/** The retained virtual list exposes mounted row IDs. Fetch original images only for visible user rows. */
export function AttachmentTimeline({
  bridge, sessionId, rows, openSource, openOutput, openFile, documents, approval, programs,
  records, readingScope, readingMemory, readingNavigation, onReadingHistory, ...props
}) {
  const container = useRef(null),
    byId = useRef(new Map()),
    schedule = useRef(null)
  const [loaded, setLoaded] = useState(new Map())
  const bearing = rows.some((r) => r.imageRefs?.length)
  useLayoutEffect(() => {
    byId.current = new Map(rows.filter((r) => r.imageRefs?.length).map((r) => [r.id, r]))
    schedule.current?.()
  }, [rows])
  useEffect(() => {
    if (!bearing) return
    const el = container.current
    const entries = new Map()
    let alive = true,
      frame = 0,
      active = 0
    const publish = () => {
      if (alive) setLoaded(new Map([...entries].filter(([, v]) => v.images || v.error)))
    }
    function launch() {
      for (const [key, item] of entries) {
        if (active >= 2) break
        if (item.started) continue
        active++
        item.started = true
        void bridge
          .request('inputImages', { sessionId, images: item.refs,
            ...(item.steerId ? { steerId: item.steerId } : { inputId: item.inputId }) })
          .then((images) => {
            if (alive && entries.get(key) === item) item.images = images
          })
          .catch((e) => {
            if (alive && entries.get(key) === item) item.error = e.message
          })
          .finally(() => {
            active--
            if (alive) {
              publish()
              launch()
            }
          })
      }
    }
    function sync() {
      frame = 0
      const area = el.getBoundingClientRect(),
        wanted = new Set()
      for (const node of el.querySelectorAll('[data-row-id]')) {
        const key = node.dataset.rowId,
          row = byId.current.get(key)
        if (!row) continue
        const rect = node.getBoundingClientRect()
        if (rect.bottom < area.top - 48 || rect.top > area.bottom + 48) continue
        wanted.add(key)
        const old = entries.get(key)
        if (!old || old.inputId !== row.imageInputId || old.steerId !== row.imageSteerId || !sameImages(old.refs, row.imageRefs))
          entries.set(key, { inputId: row.imageInputId, steerId: row.imageSteerId, refs: row.imageRefs })
      }
      let removed = false
      for (const key of entries.keys())
        if (!wanted.has(key)) {
          entries.delete(key)
          removed = true
        }
      if (removed) publish()
      launch()
    }
    const update = () => {
      if (!frame && alive) frame = requestAnimationFrame(sync)
    }
    schedule.current = update
    const observer = new MutationObserver(update)
    observer.observe(el, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['data-row-id'],
    })
    const resize = new ResizeObserver(update)
    resize.observe(el)
    el.addEventListener('scroll', update, true)
    update()
    return () => {
      alive = false
      schedule.current = null
      cancelAnimationFrame(frame)
      observer.disconnect()
      resize.disconnect()
      el.removeEventListener('scroll', update, true)
    }
  }, [bridge, sessionId, bearing])
  const presented = bearing
    ? rows.map((row) => {
        if (!row.imageRefs?.length) return row
        const cached = loaded.get(row.id)
        const data =
          cached && cached.inputId === row.imageInputId && cached.steerId === row.imageSteerId && sameImages(cached.refs, row.imageRefs)
            ? cached
            : null
        if (data?.images) return { ...row, images: data.images }
        const names = row.imageRefs.map((ref) => ref.name ?? '圖片').join('、')
        return { ...row, text: [row.text, data?.error ?? names].filter(Boolean).join('\n') }
      })
    : rows
  const withReasoning = useReasoningRows(bridge, sessionId, presented, props.assistantPreview?.stepStartSeq)
  const visible = useMemo(
    () =>
      withReasoning.map((row) =>
        row.kind !== 'tool'
          ? row
          : {
              ...row,
              envelope: {
                context: recordedToolContext(row, sessionId),
                waitState: row.waitState,
                notDispatched: row.notDispatched,
                closed: row.turn?.complete,
                truncated: row.truncated,
                program: row.program,
                ...liveActivity(row, approval, programs),
              },
            },
      ),
    [withReasoning, approval, programs, sessionId],
  )
  const sourceActions = useTimelineSources(container, visible, openSource, openOutput)
  const { onLink, linkMenu } = useAnswerLinks(container, visible, openFile, documents)
  const { readingRef, shortcut } = useTimelineReading(container, {
    records, readingScope, readingMemory, readingNavigation, history: props.history,
  })
  return (
    <div className="neo-timeline-area" ref={container}
      onClick={onLink} onAuxClick={onLink} onContextMenu={onLink} onKeyDown={onLink}>
      <Timeline rows={visible} {...props} readingRef={readingScope ? readingRef : undefined} />
      {shortcut && onReadingHistory && <div className="neo-reading-history">
        <button type="button" onClick={() => onReadingHistory(shortcut)}>
          <BookMarked size={14} aria-hidden="true" />{ui('回到上次閱讀位置')}
        </button>
        <button type="button" className="neo-icon" aria-label={ui('關閉')}
          onClick={() => readingNavigation.current?.latest()}><X size={14} aria-hidden="true" /></button>
      </div>}
      {sourceActions}
      {linkMenu}
    </div>
  )
}
