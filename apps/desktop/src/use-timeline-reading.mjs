import { useLayoutEffect, useRef, useState } from 'react'
import { promptAdmissions, promptRecordAt } from './prompt-admission.mjs'

// The virtual list mounts a small overscan on both sides. A mounted row
// alone does not establish that it was on screen.
function visibleRow(viewport, probe = 0) {
  const area = viewport.getBoundingClientRect()
  if (!area.height) return
  const line = area.top + Math.min(probe, area.height / 2)
  for (const node of viewport.querySelectorAll('.timeline-row[data-row-id]')) {
    const rect = node.getBoundingClientRect()
    if (rect.bottom > line && rect.top < area.bottom && rect.height) {
      return { id: node.dataset.rowId, top: rect.top - area.top, index: Number(node.dataset.index) }
    }
  }
}

function remember(memory, scope, position, items, records) {
  const { id, top } = position
  const item = items.find(row => row.id === id)
  const turn = item?.turn?.id ?? (id.startsWith('work:') ? id.slice(5) : undefined)
  const revision = item?.seqs?.[0] ?? Number(/^(?:activity:)?(?:tool|outcome|change|approval|steer|message):(\d+)(?:$|:)/u.exec(id)?.[1])
  const record = promptRecordAt(records, revision) ?? (turn && promptAdmissions(records).get(turn))
  // Only row identity, offset and the host's exact history cursor survive
  // unmounting. No message text, DOM node, or rendered pages are retained.
  memory.delete(scope)
  memory.set(scope, {
    id, top, revision: record?.revision, anchor: record?.historyAnchor,
    stage: turn && 'work:' + turn,
  })
  if (memory.size > 200) memory.delete(memory.keys().next().value)
}

function prompts(items, records) {
  const ids = new Set()
  for (const { revision, fact, origin } of promptAdmissions(records).values()) {
    if (fact.type !== 'input/admitted' || origin?.kind === 'goal') continue
    if (fact.origin ? fact.origin.kind !== 'human' : /^(?:team-review|team-report|teammate):/u.test(fact.inputId)) continue
    ids.add('message:' + revision)
  }
  return items.flatMap((row, index) => ids.has(row.id) ? [{ id: row.id, index }] : [])
}

export function useTimelineReading(container, {
  readingMemory: memory, readingScope: scope, readingNavigation: navigation, records, history,
}) {
  const readingRef = useRef(null)
  const current = useRef(null)
  const pending = useRef(null)
  const [shortcut, setShortcut] = useState(null)
  useLayoutEffect(() => {
    current.current = { records, history }
    pending.current?.()
  })
  useLayoutEffect(() => {
    const surface = container.current
    const viewport = surface?.querySelector('.timeline')
    if (!scope || !memory || !readingRef.current || !viewport) return
    const saved = memory.get(scope)
    let frame, sample, last, cursor, loading, remote, visible, selectedRow
    function cancel() {
      window.cancelAnimationFrame(frame)
      visible?.disconnect()
      selectedRow?.removeAttribute('aria-current')
      selectedRow = undefined
      pending.current = null
      cursor = loading = undefined
      if (remote) {
        remote = false
        setShortcut(null)
      }
    }
    function latest() {
      cancel()
      memory.delete(scope)
      readingRef.current?.latest()
    }
    function jump(id, top = 8, mark = true) {
      const list = readingRef.current
      if (!list?.items.some(row => row.id === id)) return false
      cancel()
      cursor = id
      list.pause()
      // Jump by estimate first. Once measured, correct just this row's
      // relative top. A new reader gesture cancels all outstanding writes.
      let remaining = 6
      function align() {
        const reader = readingRef.current
        if (!reader || reader.following) return
        if (!viewport.clientHeight) {
          // Settings can temporarily hide a mounted conversation.
          visible = new ResizeObserver(() => {
            if (viewport.clientHeight) {
              visible.disconnect()
              frame = window.requestAnimationFrame(align)
            }
          })
          visible.observe(viewport)
          return
        }
        const index = reader.items.findIndex(row => row.id === id)
        if (index < 0) return
        const node = viewport.querySelector('.timeline-row[data-index="' + index + '"]')
        const mounted = node?.dataset.rowId === id
        // Near the end several prompts can share the same clamped scroll
        // offset. Make the selected one explicit without stealing focus.
        if (mounted && mark) {
          selectedRow = node
          selectedRow.setAttribute('aria-current', 'step')
        }
        const before = viewport.scrollTop
        let y
        if (mounted) {
          // A disclosure can reopen collapsed, or a wider column can shorten
          // a long answer. Keep the bookmarked row visible in either case.
          const rect = node.getBoundingClientRect()
          const offset = rect.height + top > 0 ? top : 8
          y = before + rect.top - viewport.getBoundingClientRect().top - offset
        } else y = reader.offset(index)
        if (y !== undefined && Math.abs(y - before) > 0.5) reader.scroll(y)
        if (--remaining && (!mounted || before !== viewport.scrollTop)) frame = window.requestAnimationFrame(align)
      }
      frame = window.requestAnimationFrame(align)
      return true
    }
    function older(done) {
      const { history, records } = current.current
      if (!history?.earlier || history.loading || loading || !records.length) return false
      const before = records[0].revision
      let started = false
      loading = true
      pending.current = () => {
        const { history, records } = current.current
        if (history?.loading) started = true
        // A presentation update can render before the page request has
        // entered its loading state. It contains no new history.
        if (history?.loading || (!started && records[0]?.revision === before)) return
        pending.current = null
        loading = false
        done(records[0]?.revision < before)
      }
      void history.earlier()
      return true
    }
    function step(direction) {
      const reader = readingRef.current
      if (!reader || loading) return
      const list = prompts(reader.items, current.current.records)
      const row = visibleRow(viewport, 100)
      const selected = list.findIndex(prompt => prompt.id === cursor)
      const from = reader.following ? list.length : selected >= 0 ? selected :
        list.findLastIndex(prompt => prompt.index <= row?.index)
      const target = list[from + direction]
      if (target) return jump(target.id)
      if (direction > 0) return latest()
      // One explicit keypress reads at most one older page, even in a
      // tool-heavy turn with no prompt on that page.
      const first = list[0]?.id
      older(loaded => {
        if (!loaded) return
        const next = prompts(readingRef.current.items, current.current.records)
        const previous = next[first ? next.findIndex(prompt => prompt.id === first) - 1 : next.length - 1]
        if (previous) jump(previous.id)
        else if (row) jump(row.id, row.top, false)
      })
    }
    function restore() {
      const { records } = current.current
      const event = saved.revision && promptRecordAt(records, saved.revision)
      if (saved.anchor && event && event.historyAnchor !== saved.anchor) return
      if (jump(saved.id, saved.top, false)) return
      if (saved.anchor && saved.revision < records[0]?.revision) {
        remote = true
        setShortcut({ scope, anchor: saved.anchor })
      } else if (saved.stage) jump(saved.stage, 8, false)
    }
    if (saved) {
      const diff = current.current.records[0]?.revision - saved.revision
      // The host's live page covers 64 events. Distant bookmarks use an
      // explicit history window instead of opening an unbounded page chain.
      if (!(diff > 0 && diff <= 64 && !promptRecordAt(current.current.records, saved.revision) && older(restore))) restore()
    }
    if (navigation) navigation.current = { step, jump, latest }
    const sampleRow = () => {
      sample = undefined
      last = visibleRow(viewport) ?? last
    }
    const scroll = () => {
      if (sample === undefined && !readingRef.current?.following) sample = window.requestAnimationFrame(sampleRow)
    }
    const interrupt = event => {
      if (event.type !== 'keydown' || ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key))
        cancel()
    }
    const gestures = ['wheel', 'pointerdown', 'touchstart', 'keydown']
    const onClick = event => {
      if (event.target.closest('.timeline-latest')) cancel()
    }
    for (const type of gestures) viewport.addEventListener(type, interrupt, true)
    surface.addEventListener('click', onClick, true)
    viewport.addEventListener('scroll', scroll)
    return () => {
      const reader = readingRef.current
      if (reader && !loading && !remote) {
        if (reader.following) memory.delete(scope)
        else {
          const row = visibleRow(viewport) ?? last
          if (row) remember(memory, scope, row, reader.items, current.current.records)
        }
      }
      if (navigation) navigation.current = null
      pending.current = null
      window.cancelAnimationFrame(frame)
      visible?.disconnect()
      selectedRow?.removeAttribute('aria-current')
      window.cancelAnimationFrame(sample)
      for (const type of gestures) viewport.removeEventListener(type, interrupt, true)
      surface.removeEventListener('click', onClick, true)
      viewport.removeEventListener('scroll', scroll)
    }
  }, [container, memory, scope, navigation])
  return { readingRef, shortcut: shortcut?.scope === scope ? shortcut?.anchor : undefined }
}
