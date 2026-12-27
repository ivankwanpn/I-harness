import { expect, it } from 'vitest'
import { applyNotice, composerModel, composerPending, earlierPage, initialView, timelineRows } from '../src/view.mjs'

it('displays teammate reports as team activity and preserves identical user-authored JSON verbatim', () => {
  const text = JSON.stringify({ status: 'completed', answer: 'Looks good', usage: {} })
  const fact = { type: 'input/admitted', inputId: 'teammate:sample', text }
  const [message] = timelineRows([{ revision: 1, fact }])
  expect(message).toMatchObject({ kind: 'message', role: 'user', text })
  const [report] = timelineRows([{ revision: 1, fact: { ...fact, origin: { kind: 'host', purpose: 'teammate' } } }])
  expect(report).toMatchObject({ kind: 'other', label: 'team', detail: 'Looks good' })
})

it('keeps the received report without a spurious human cancellation on retired completion wakes', () => {
  const inputId = 'teammate:~tm-c-' + 'a'.repeat(24)
  const row = (origin) => timelineRows([
    { revision: 1, fact: {type: 'input/admitted', inputId, origin, text: 'A recorded result'} },
    { revision: 2, fact: {type: 'input/cancelled', inputId} },
  ])
  const delivered = row({kind:'host', purpose:'teammate'})
  expect(delivered).toHaveLength(1)
  expect(delivered[0]).toMatchObject({ kind:'other',label:'team' })
  expect(row({ kind: 'human' })).toEqual([{
    kind: 'other', id: 'outcome:2', label: 'input/cancelled', seqs: [2, 1],
    title: '已取消排隊，未送至模型', detail: 'A recorded result',
  }])
  expect(row(undefined)).toMatchObject([{ role: 'user', text: 'A recorded result' }, { label: 'input/cancelled' }])
})

it('renders the composer before its session and model directory arrive, then scopes preferences to the chosen conversation', () => {
  const north = { profile: 'north', model: 'cedar' }
  const south = { profile: 'south', model: 'cedar' }
  const initial = { sessionId: undefined, preference: null }
  expect(composerModel(initial)).toBeNull()
  expect(composerModel({ ...initial, preferred: north })).toEqual(north)
  const opened = { sessionId: 's', preference: { sessionId: 's', choice: south }, preferred: north }
  expect(composerModel(opened)).toEqual(south)
  expect(composerModel({ ...opened, draftChoice: north })).toEqual(north)
  expect(composerModel({ ...opened, sessionId: 'other' })).toEqual(north)
  expect(
    composerModel({ ...initial, preferred: north, lastChoice: south, incompleteLaunch: true }),
  ).toBeNull()
  // Clearing a remembered unavailable model must not silently adopt the launch,
  // preferred or last-used model as a replacement.
  const cleared = { sessionId: 's', choice: null, cleared: true }
  expect(
    composerModel({
      draftChoice: undefined,
      sessionId: 's',
      preference: cleared,
      launchChoice: north,
      lastChoice: south,
      preferred: north,
    }),
  ).toBeNull()
  // The marker belongs to its session; a valid remembered choice stays untouched.
  expect(composerModel({ sessionId: 'other', preference: cleared, preferred: north })).toEqual(north)
  expect(composerModel({ sessionId: 's', preference: { sessionId: 's', choice: south }, preferred: north })).toBe(south)
})

const id = 's',
  inputId = 'i',
  start = 2,
  step = 2
const admitted = { revision: 1, fact: { type: 'input/admitted', inputId, text: 'ask' } }
const started = { revision: 2, fact: { type: 'turn/start', inputId } }
it('binds a launch-time proposal on first admission without granting edit permission', () => {
  const empty = initialView({ sessionId: id, sequence: 0, events: [], pending: [], headRevision: 0, writable: true })
  const notice = { type: 'committed', sessionId: id, sequence: 1, record: admitted,
    birth: '8'.repeat(64), proposalRef: 'refs/neo/example' }
  expect(applyNotice(empty, notice)).toMatchObject({ proposal: notice.proposalRef, writable: true, fileSourceKind: 'proposal' })
  expect(applyNotice({ ...empty, writable: false }, notice)).toMatchObject({ proposal: notice.proposalRef, writable: false })
  expect(applyNotice(empty, { ...notice, proposalRef: null })).toMatchObject({ proposal: null, writable: false, fileSourceKind: 'workspace' })
})
const end = { revision: 3, fact: { type: 'turn/end', inputId, start, answer: '真實😀answer' } }
const active = (text = '', sequence = 3) =>
  initialView({
    sessionId: id,
    sequence,
    events: [admitted, started],
    headRevision: 2,
    pending: [{ inputId, status: 'started' }],
    live: { inputId, start, step, phase: 'receiving', text },
  })
const chunk = (offset, text, sequence) => ({
  type: 'assistant/chunk',
  sessionId: id,
  inputId,
  start,
  step,
  offset,
  text,
  sequence,
})
it('shows the actual delivery model without overwriting the operator’s composer selection', () => {
  const chosen = { profile: 'north', model: 'cedar', reasoningEffort: 'max' }
  const teammate = { profile: 'south', model: 'juniper' }
  const state = initialView({
    sessionId: id, sequence: 0, events: [], pending: [], headRevision: 0, live: null, lastSelection: chosen,
  })
  const result = applyNotice(state, {
    type: 'committed', sessionId: id, sequence: 1,
    record: { revision: 1, fact: {
      ...admitted.fact, origin: { kind: 'host', purpose: 'teammate' }, binding: teammate,
    } },
  })
  expect(result.lastSelection).toEqual(chosen)
  expect(result.pending[0].selection).toEqual(teammate)
})

it('keeps the active model and the independently queued selection across activity and a renderer snapshot', () => {
  const north = { profile: 'north', model: 'cedar' },
    south = { profile: 'south', model: 'cedar' }
  let state = initialView({
    sessionId: id,
    sequence: 0,
    events: [],
    pending: [],
    headRevision: 0,
    live: null,
  })
  function commit(revision, fact) {
    state = applyNotice(state, {
      type: 'committed',
      sessionId: id,
      sequence: revision,
      record: { revision, fact },
    })
  }
  commit(1, { ...admitted.fact, binding: north })
  commit(2, started.fact)
  commit(3, { type: 'input/admitted', inputId: 'later', text: 'next', binding: south })
  state = applyNotice(state, {
    type: 'model/activity',
    sessionId: id,
    inputId,
    start,
    step,
    sequence: 4,
    phase: 'receiving',
  })
  expect(state.live.selection).toEqual(north)
  expect(state.pending[1].selection).toEqual(south)
  expect(state.lastSelection).toEqual(south)
})
it('shows a truncated reply as incomplete with the provider code after reloading the public timeline', () => {
  const last = { revision: 3, fact: { type: 'turn/failed', inputId, start, code: 'MODEL_TRUNCATED' } }
  const rows = timelineRows([admitted, started, last])
  expect(rows.at(-1).title).toBe('模型輸出遭截斷，這次回答未完成 · MODEL_TRUNCATED')
  expect(rows.some(row => row.kind === 'message' && row.role === 'assistant')).toBe(false)
})
it('merges snapshots and duplicated/overlapping deltas at every UTF-16 cut without creating a second answer', () => {
  const answer = end.fact.answer
  for (let cut = 0; cut <= answer.length; cut++)
    for (let from = 0; from <= cut; from++) {
      let state = active(answer.slice(0, cut))
      state = applyNotice(state, chunk(from, answer.slice(from), 4))
      state = applyNotice(state, chunk(from, answer.slice(from), 5))
      expect(state.gap).not.toBe(true)
      expect(state.live.text).toBe(answer)
      state = applyNotice(state, { type: 'committed', sessionId: id, sequence: 6, record: end })
      state = applyNotice(state, chunk(0, answer, 7))
      expect(state.live).toBe(null)
      expect(
        timelineRows(state.records)
          .filter((r) => r.role === 'assistant')
          .map((r) => r.text),
      ).toEqual([answer])
    }
})
it('requires resynchronization for a missing or conflicting interval, and rejects a noncontiguous older page', () => {
  expect(applyNotice(active('ab'), chunk(3, 'd', 4)).gap).toBe(true)
  expect(applyNotice(active('ab'), chunk(1, 'Xc', 4)).gap).toBe(true)
  expect(applyNotice(active('ab'), chunk(1, 'b', 2)).live.text).toBe('ab')
  expect(() => earlierPage(active(), { events: [end], nextBefore: null })).toThrow()
})
it('keeps repeated provider call IDs in separate batches and shows their actual receipts', () => {
  const records = [
    admitted,
    started,
    ...['one', 'two'].flatMap((value, i) => [
      {
        revision: 3 + i * 2,
        fact: {
          type: 'tool/request',
          inputId,
          start,
          text: '',
          calls: [{ name: 'read_file', id: 'same', argumentsPreview: '{}' }],
        },
      },
      {
        revision: 4 + i * 2,
        fact: {
          type: 'tool/result',
          inputId,
          start,
          request: 3 + i * 2,
          callId: 'same',
          outputPreview: value,
        },
      },
    ]),
  ]
  const tools = timelineRows(records).filter((r) => r.kind === 'tool')
  expect(tools.map((r) => [r.id, r.output])).toEqual([
    ['tool:3:same', 'one'],
    ['tool:5:same', 'two'],
  ])
})

it('shows the original late report inline after a stopped wait, without turning a normal delivery or human text into a reply', () => {
  const id = 'teammate:~tm-c-' + 'b'.repeat(24)
  const raw = 'Clause **RQ-718** covers the 32nd day.'
  const message = { type: 'input/admitted', inputId: id, text: JSON.stringify({ status: 'completed', answer: raw }) }
  const late = { ...message, origin: { kind: 'host', purpose: 'teammate' } }
  const cancelled = { type: 'input/cancelled', inputId: id }
  const stopped = { type: 'turn/stopped', inputId: 'previous', start: 2 }
  const rows = (...list) => timelineRows(list.map((fact, i) => ({
    revision: i + 3, fact, ...(fact === cancelled && { teammateReportOnly: true, teammateReportText: late.text }),
  })))
  const interrupted = { ...stopped, type: 'turn/interrupted' }
  for (const view of [rows(stopped, late, cancelled), rows(late, stopped, cancelled), rows(late, interrupted, cancelled)]) {
    const report = view.filter(r => r.id.startsWith('teammate-report:'))
    expect(report).toHaveLength(1)
    expect(report[0]).toMatchObject({ kind: 'message', role: 'assistant', text: '**子代理回報**\n\n' + raw })
    expect(view.some(r => r.title === '已取消排隊訊息')).toBe(false)
  }
  expect(rows(stopped, late).at(-1)).toMatchObject({ kind: 'other', label: 'team' })
  expect(rows(stopped, { type: 'turn/start', inputId: 'new' }, late, { ...cancelled }).at(-1)).toMatchObject({ kind: 'other', label: 'team' })
  const human = { ...message, origin: { kind: 'human' } }
  expect(rows(stopped, human).at(-1)).toMatchObject({ role: 'user', text: message.text })
  const withdrawn = rows(stopped, human, { ...cancelled })
  expect(withdrawn.some(r => r.label === 'team' || r.id.startsWith('teammate-report:') || r.role)).toBe(false)
  expect(withdrawn.at(-1)).toMatchObject({ label: 'input/cancelled', detail: message.text })
})

it('expands only the exact stopped wait after another child with identical text already woke the lead', () => {
  const origin = { kind: 'host', purpose: 'teammate' }
  const alpha = 'teammate:~tm-c-' + 'a'.repeat(24)
  const beta = 'teammate:~tm-c-' + 'b'.repeat(24)
  const text = JSON.stringify({ status: 'completed', answer: 'Identical **findings**' })
  const records = [
    { revision: 3, fact: { type: 'turn/stopped', inputId, start } },
    { revision: 4, fact: { type: 'input/admitted', inputId: beta, origin, text } },
    { revision: 5, fact: { type: 'turn/start', inputId: beta } },
    { revision: 6, fact: { type: 'turn/end', inputId: beta, start: 5, answer: 'Beta handled' } },
    { revision: 7, fact: { type: 'input/admitted', inputId: alpha, origin, text } },
    { revision: 8, fact: { type: 'input/cancelled', inputId: alpha }, teammateReportOnly: true, teammateReportText: text },
  ]
  const reports = list => timelineRows(list).filter(r => r.id.startsWith('teammate-report:'))
  const expected = { kind: 'message', role: 'assistant', text: '**子代理回報**\n\nIdentical **findings**', turn: { id: alpha } }
  expect(reports(records)).toMatchObject([
    { kind: 'other', label: 'team', detail: 'Identical **findings**', turn: { id: beta } },
    expected,
  ])
  const tail = initialView({ events: records.slice(-1), pending: [] })
  expect(timelineRows(tail.records)).toMatchObject([expected])
  const expanded = earlierPage(tail, { events: records.slice(0, -1) })
  expect(reports(expanded.records)).toEqual(reports(records))
  const unmarked = { ...records.at(-1), teammateReportOnly: false }
  expect(reports([records[0], records[4], unmarked])).toMatchObject([{ kind: 'other', label: 'team' }])
})

it('renders live teammate steering once without offering a human cancel or recover action', () => {
  const origin = { kind: 'host', purpose: 'teammate' }
  const key = 'teammate:~tm-c-' + 'c'.repeat(24)
  const text = JSON.stringify({ status: 'completed', answer: 'Test result' })
  const output = { inputId: key, origin, text }
  const steer = { steerId: key, inputId, start, origin, text }
  const records = [
    admitted, started,
    { revision: 3, fact: { type: 'input/admitted', ...output } },
    { revision: 4, fact: { type: 'steer/admitted', ...steer } },
    { revision: 5, fact: { type: 'steer/applied', inputId, start, steerIds: [key], priorAnswer: 'Working' } },
    { revision: 6, fact: { type: 'input/cancelled', inputId: key }, teammateReportText: text },
  ]
  for (const page of [records, records.slice(3), records.slice(5)]) {
    const rows = timelineRows(page)
    expect(rows.filter(row => row.label === 'team')).toMatchObject([{ kind: 'other', detail: 'Test result' }])
    expect(rows.some(row => row.label === 'steer' || row.text === text || row.title === '已取消排隊訊息')).toBe(false)
    expect(rows.some(row => row.text === 'Working')).toBe(page.length > 1)
  }
  const ordinary = { ...steer, origin: { kind: 'human' }, steerId: 'own', status: 'pending' }
  const user = { inputId: 'human', text, status: 'queued' }
  const pending = [{ ...output, status: 'queued' }, user]
  let state = active('', 2)
  for (const record of records.slice(2)) {
    state = applyNotice(state, { sessionId: id, sequence: record.revision, type: 'committed', record })
    if (record.revision >= 4) {
      expect(state.steering[0].origin).toEqual(origin)
      expect(composerPending(state)).toEqual({ queued: [], steering: [] })
      expect(timelineRows(state.records, state.steering).filter(row => row.label === 'team')).toHaveLength(1)
    }
  }
  expect(state.live).toMatchObject({ inputId, start, step: 5 })
  expect(state.steering[0].status).toBe('applied')
  for (const status of ['pending', 'applied']) {
    expect(composerPending({ live: { inputId, start }, pending, steering: [ordinary, { ...steer, status }] }))
      .toEqual({ queued: [user], steering: [ordinary] })
  }
  expect(composerPending({ live: null, pending, steering: [{ ...steer, status: 'unapplied' }] }))
    .toEqual({ queued: pending, steering: [] })
  expect(timelineRows([{ revision: 8, fact: { type: 'steer/admitted', ...ordinary } }]).at(-1))
    .toMatchObject({ role: 'user', text })
})
