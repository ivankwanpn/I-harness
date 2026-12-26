import { useEffect, useMemo, useRef, useState } from 'react'
const key = (r) => JSON.stringify([r.inputId, r.start, r.step, r.contextRetry ?? 0])
export function reasoningRows(rows, blocks, previewStep) {
  if (!blocks?.size) return keepDisclosuresVisible(rows)
  // A display receipt can arrive while the streaming preview is still on
  // screen. The transcript owns any step with a committed assistant message.
  const visibleSteps = new Set([previewStep])
  const at = new Map(),
    byTurn = new Map()
  for (const [i, row] of rows.entries())
    if (row.turn?.id) {
      if (row.role === 'assistant') visibleSteps.add(row.stepStartSeq)
      let entries = byTurn.get(row.turn.id)
      if (!entries) byTurn.set(row.turn.id, (entries = []))
      entries.push({
        i,
        rev: row.seqs?.[0] ?? Number(/^(?:tool|message|steer):(\d+)/.exec(row.id)?.[1]),
        row,
      })
    }
  for (const b of [...blocks.values()].sort(
    (a, b) => a.step - b.step || (a.contextRetry ?? 0) - (b.contextRetry ?? 0),
  )) {
    const entries = byTurn.get(b.inputId)
    const partial =
      typeof b.partialAnswer === 'string' && b.partialAnswer.length > 0 &&
      ['failed', 'stopped', 'incomplete', 'unconfirmed'].includes(b.status)
    if (!entries?.length || (!b.text && !partial && b.status !== 'unconfirmed' && b.status !== 'read-error')) continue
    const first = entries.find((x) => Number.isFinite(x.rev) && x.rev > b.step && x.row.role !== 'user')
    const tail = entries.at(-1),
      i = first?.i ?? tail.i + 1
    const list = at.get(i) ?? []
    const readingId = 'reasoning:' + b.start + ':' + b.step + (b.contextRetry === 1 ? ':recovery' : '')
    if (b.text)
      list.push({
        id: readingId,
        kind: 'other',
        label: 'reasoning',
        transient: b.status === 'streaming',
        title:
          b.status === 'stopped'
            ? b.stream?.redirected ? '思考過程（已轉入新引導）' : '思考過程（已停止）'
            : b.status === 'failed' || b.status === 'incomplete'
              ? '思考過程（未完成）'
              : b.contextRetry === 1
                ? '思考過程（縮短上下文後）'
                : '思考過程',
        detail: b.text,
        turn: tail.row.turn,
        groupScope: b.inputId,
      })
    if (partial && !visibleSteps.has(b.step)) {
      visibleSteps.add(b.step)
      list.push({
        id: 'interrupted:' + b.start + ':' + b.step,
        kind: 'message',
        role: 'assistant',
        interrupted: true,
        stepStartSeq: b.step,
        text: b.partialAnswer,
        turn: tail.row.turn,
      })
    }
    if (b.status === 'unconfirmed' || b.status === 'read-error')
      list.push({
        id: 'display-issue:' + readingId,
        kind: 'other',
        label: 'display-warning',
        title:
          b.status === 'read-error'
            ? '無法讀取部分思考紀錄，對話仍可查看。'
            : partial
              ? '本步顯示資料沒有可核對的保存收據。'
              : '思考紀錄尚未確認保存，重新開啟後可能無法顯示。',
      })
    at.set(i, list)
  }
  return keepDisclosuresVisible(
    rows.flatMap((r, i) => [...(at.get(i) ?? []), r]).concat(at.get(rows.length) ?? []),
  )
}
// The retained virtual list folds a completed turn's work into one work group,
// as DSH's turn process and ZCode's 已工作 group do. Operator questions and
// goal round inputs are inputs rather than work, so they keep their place
// outside the fold. Completed programs and commands keep their turn and
// their original error status. Unresolved effects remain visible.
function keepDisclosuresVisible(rows) {
  return rows.map((r) => {
    if (!r.turn?.complete) return r
    if (r.label === 'goal' || r.id.startsWith('question:')) return { ...r, turn: undefined }
    if (r.kind === 'tool' && r.resultReceived && !r.notDispatched &&
        ['run_code', 'run_local_command', 'run_command', 'check_local_command', 'stop_local_command'].includes(r.name) &&
        (!r.waitState || r.waitState === 'timed-out' || r.waitState === 'cancelled' ||
          (r.waitState === 'running' && r.backgroundSettled))) return r
    if (r.kind === 'tool' && (r.isError || r.waitState || r.notDispatched))
      return { ...r, turn: undefined, groupScope: r.id }
    return r
  })
}
export function useReasoningRows(bridge, sessionId, rows, previewStep) {
  const ids = JSON.stringify([...new Set(rows.map((r) => r.turn?.id).filter(Boolean))]),
    retained = useRef(null),
    [blocks, setBlocks] = useState(new Map())
  useEffect(() => {
    let live = true,
      frame = 0
    const inputs = JSON.parse(ids),
      allowed = new Set(inputs),
      snapshot = new Map(),
      changed = new Set()
    if (retained.current?.sessionId === sessionId) {
      for (const [k, b] of retained.current.snapshot)
        if (allowed.has(b.inputId) && b.status !== 'read-error') snapshot.set(k, b)
    }
    retained.current = { sessionId, snapshot }
    const publish = (immediate = false) => {
      if (immediate && live) return setBlocks(new Map(snapshot))
      if (!frame && live)
        frame = requestAnimationFrame(() => {
          frame = 0
          if (live) setBlocks(new Map(snapshot))
        })
    }
    const off = bridge.onEvent((e) => {
      if (e.sessionId !== sessionId) return
      if (e.type === 'model/presentation' && allowed.has(e.reading?.inputId)) {
        const k = key(e.reading)
        changed.add(k)
        snapshot.set(k, e.reading)
        publish(Boolean(e.reading.partialAnswer))
      }
      if (e.type === 'model/presentation-unconfirmed' && allowed.has(e.inputId)) {
        const k = key(e)
        changed.add(k)
        snapshot.set(k, { ...e, ...snapshot.get(k), status: 'unconfirmed' })
        publish(Boolean(e.partialAnswer))
      }
      if (e.type === 'model/reasoning-text' && allowed.has(e.inputId)) {
        const k = key(e),
          prior = snapshot.get(k)
        if (prior && prior.status !== 'streaming') return
        const text = prior?.text ?? ''
        if (e.offset === text.length) {
          snapshot.set(k, { ...e, text: text + e.text, status: 'streaming' })
          changed.add(k)
          publish()
        } else if (e.offset > text.length) {
          void read([e.inputId])
        }
      }
    })
    async function read(batch) {
      try {
        const saved = await bridge.request('model-display/read', { sessionId, inputs: batch })
        if (!live) return
        for (const r of saved) {
          const k = key(r),
            present = snapshot.get(k)
          if (!allowed.has(r.inputId)) continue
          if (present && present.status !== 'streaming' && r.status === 'streaming') continue
          if (
            !changed.has(k) ||
            (present?.status === 'streaming' &&
              (r.status !== 'streaming' || r.text?.length > present.text.length))
          )
            snapshot.set(k, r)
        }
        // A history read is already a single bounded batch. It must render
        // even when a background window is not receiving animation frames.
        setBlocks(new Map(snapshot))
      } catch {
        if (!live) return
        const inputId = batch.at(-1)
        if (inputId) {
          snapshot.set('read:' + inputId, {
            inputId,
            step: Number.MAX_SAFE_INTEGER,
            start: inputId,
            status: 'read-error',
          })
          setBlocks(new Map(snapshot))
        }
      }
    }
    setBlocks(new Map(snapshot))
    void (async () => {
      for (let i = 0; live && i < inputs.length; i += 128) await read(inputs.slice(i, i + 128))
    })()
    return () => {
      live = false
      off()
      cancelAnimationFrame(frame)
    }
  }, [bridge, sessionId, ids])
  return useMemo(() => reasoningRows(rows, blocks, previewStep), [rows, blocks, previewStep])
}
