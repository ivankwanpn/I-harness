import { expect, it } from 'vitest'
import { groupActivities } from '../../../baseline/packages/desktop/src/renderer/session/activity-groups.ts'
import { workStageIdOf, workStages } from '../../../baseline/packages/desktop/src/renderer/session/work-stages.ts'
import { reasoningRows } from '../src/ModelPresentation.jsx'
import { applyNotice, earlierPage, initialView, timelineRows } from '../src/view.mjs'

// A completed Turn folds its whole work into one 「工作過程」 group, like DSH's
// turn process and ZCode's 已工作 group. Rows that stand outside the group — an
// approval notice, a queued input of another Turn, a cancelled-input outcome —
// keep their place without splitting the group into several work stages.
const turn = { id: 'turn-a', complete: true }
const user = { id: 'message:1', kind: 'message', role: 'user', text: 'run', seqs: [1], turn }
const reasoning = { id: 'reasoning:2:2', kind: 'other', label: 'reasoning', title: '思考過程', detail: 'check', turn }
const firstTool = { id: 'tool:2:call_1', kind: 'tool', name: 'run_local_command', turn, groupScope: 'turn-a' }
const approval = { id: 'approval:3', kind: 'other', label: '核準', title: '已核准 · run_local_command' }
const queued = { id: 'message:2', kind: 'message', role: 'user', text: 'next', seqs: [2], turn: { id: 'turn-b', complete: true } }
const secondTool = { id: 'tool:4:call_2', kind: 'tool', name: 'read_file', turn, groupScope: 'turn-a' }
const answer = { id: 'message:5', kind: 'message', role: 'assistant', text: 'done', seqs: [5], turn }
const rows = [user, reasoning, firstTool, approval, queued, secondTool, answer]
const stage = 'work:turn-a'

it('folds a completed turn into one work stage around rows outside the group', () => {
  const collapsed = workStages(rows, new Map())
  expect(collapsed.map((row) => [row.kind, row.id])).toEqual([
    ['message', 'message:1'],
    ['work-stage', stage],
    ['other', 'approval:3'],
    ['message', 'message:2'],
    ['message', 'message:5'],
  ])
  expect(collapsed.find((row) => row.kind === 'work-stage')).toMatchObject({ count: 3 })
  expect(collapsed.filter((row) => row.kind === 'work-stage')).toHaveLength(1)
  expect(new Set(collapsed.map((row) => row.id)).size).toBe(collapsed.length)
})

it('reveals the whole turn work at its original order when open', () => {
  const open = workStages(rows, new Map([[stage, true]]))
  expect(open.map((row) => row.id)).toEqual([
    'message:1',
    stage,
    'reasoning:2:2',
    'tool:2:call_1',
    'approval:3',
    'message:2',
    'tool:4:call_2',
    'message:5',
  ])
})

it('leaves the running turn flat and keeps a later completed turn foldable', () => {
  const running = { id: 'turn-c', complete: false }
  const live = [
    { id: 'message:9', kind: 'message', role: 'user', text: 'go', seqs: [9], turn: running },
    { id: 'tool:10:call_9', kind: 'tool', name: 'run_local_command', turn: running, groupScope: 'turn-c' },
  ]
  const items = workStages([...rows, ...live], new Map())
  expect(items.filter((row) => row.kind === 'work-stage')).toHaveLength(1)
  expect(items.slice(-2).map((row) => row.id)).toEqual(['message:9', 'tool:10:call_9'])
})

const teammate = (key, answer) => ({
  origin: { kind: 'host', purpose: 'teammate' },
  inputId: 'teammate:~tm-c-' + key.repeat(24),
  text: JSON.stringify({ status: 'completed', answer }),
})
const retire = (revision, report, parent) => ({
  revision, fact: { type: 'input/cancelled', inputId: report.inputId },
  teammateReportText: report.text, teammateReportParent: parent,
})

it('folds both confirmed wait results into the lead work, in admission order, live and on reopening', () => {
  const lead = { inputId: 'lead', start: 2 }
  const alpha = teammate('a', 'Alpha findings')
  const gamma = teammate('b', 'Gamma findings')
  const request = (id, name) => ({
    ...lead, type: 'tool/request', text: id, calls: [{ id, name, argumentsPreview: '{}' }],
  })
  const result = (request, callId) => ({ ...lead, type: 'tool/result', request, callId, outputPreview: '{}' })
  const events = [
    { type: 'input/admitted', inputId: 'lead', text: 'Check both' },
    { type: 'turn/start', inputId: 'lead' },
    request('alpha', 'subagent'), result(3, 'alpha'),
    request('gamma', 'subagent'), result(5, 'gamma'),
    request('wait', 'wait_agent'),
    { type: 'input/admitted', ...alpha },
    { type: 'input/admitted', ...gamma },
    result(7, 'wait'),
    { ...lead, type: 'turn/end', answer: 'Combined result' },
  ].map((fact, i) => ({ revision: i + 1, fact }))
  events.push(retire(12, gamma, 'lead'), retire(13, alpha, 'lead'))
  const blocks = new Map([[2, { ...lead, step: 2, status: 'completed', text: 'Plan' }]])
  const counts = new Map([[11, 7], [12, 8], [13, 9]])
  const project = view => groupActivities(reasoningRows(timelineRows(view.records), blocks))
  let live = initialView({ events: [], pending: [], sessionId: 's', headRevision: 0, sequence: 0 })
  for (const record of events) {
    live = applyNotice(live, { sessionId: 's', sequence: record.revision, type: 'committed', record })
    const collapsed = workStages(project(live), new Map())
    const groups = collapsed.filter(row => row.kind === 'work-stage')
    if (counts.has(record.revision)) expect(groups).toMatchObject([{ id: 'work:lead', count: counts.get(record.revision) }])
    else expect(groups).toEqual([])
    if (record.revision === 10) expect(collapsed.filter(r => r.label === 'team').map(r => r.detail))
      .toEqual(['Alpha findings', 'Gamma findings'])
  }
  const tail = initialView({ events: events.slice(9) })
  expect(workStageIdOf(project(tail), 'teammate-report:12')).toBe('work:lead')
  for (const view of [live, initialView({ events }), earlierPage(tail, { events: events.slice(0, 9) })]) {
    const items = project(view)
    expect(workStages(items, new Map()).map(r => r.id)).toEqual(['message:1', 'work:lead', 'message:11'])
    const open = workStages(items, new Map([['work:lead', true]]))
    expect(open.map(r => r.id)).toEqual([
      'message:1', 'work:lead', 'reasoning:2:2', 'message:3', 'tool:3:alpha', 'message:5', 'tool:5:gamma',
      'message:7', 'tool:7:wait', 'teammate-report:8', 'teammate-report:9', 'message:11',
    ])
    expect(open.filter(r => r.label === 'team')).toMatchObject([
      { inputId: alpha.inputId, seqs: [8], detail: 'Alpha findings' },
      { inputId: gamma.inputId, seqs: [9], detail: 'Gamma findings' },
    ])
    for (const id of ['teammate-report:8', 'teammate-report:9']) expect(workStageIdOf(items, id)).toBe('work:lead')
  }
})

it('keeps A before B across the steer page boundary, even when B retires first', () => {
  const a = teammate('a', 'Alpha'), b = teammate('b', 'Beta')
  const lead = { inputId: 'lead', start: 2 }
  const steer = ({ inputId: steerId, text, origin }) => ({ ...lead, type: 'steer/admitted', steerId, text, origin })
  const events = [
    { type: 'input/admitted', inputId: 'lead', text: 'Review' },
    { type: 'turn/start', inputId: 'lead' },
    { type: 'input/admitted', ...a },
    { type: 'input/admitted', ...b },
    steer(a),
    { ...lead, type: 'steer/applied', steerIds: [a.inputId] },
    { ...lead, type: 'tool/request', text: 'Between', calls: [{ id: 'check', name: 'read_file' }] },
    { ...lead, type: 'tool/result', request: 7, callId: 'check', outputPreview: '{}' },
    steer(b),
    { ...lead, type: 'steer/applied', steerIds: [b.inputId] },
    { ...lead, type: 'turn/end', answer: 'Done' },
  ].map((fact, i) => ({ revision: i + 1, fact }))
  events.push(
    { ...retire(12, b, 'lead'), teammateReportPosition: { admitted: 4, steered: 9, parentStart: 2 } },
    { ...retire(13, a, 'lead'), teammateReportPosition: { admitted: 3, steered: 5, parentStart: 2 } },
  )
  const tail = initialView({ events: events.slice(6) })
  const full = earlierPage(tail, { events: events.slice(0, 6) })
  const receipts = initialView({ events: events.slice(11) })
  for (const view of [tail, full, receipts]) {
    const items = groupActivities(timelineRows(view.records))
    const expanded = workStages(items, new Map([['work:lead', true]]))
    expect(expanded.map(r => r.id)).toEqual([
      ...(view === full ? ['message:1'] : []), 'work:lead', 'teammate-report:3',
      ...(view === receipts ? [] : ['message:7', 'tool:7:check']), 'teammate-report:4',
      ...(view === receipts ? [] : ['message:11']),
    ])
    expect(expanded.filter(r => r.label === 'team')).toMatchObject([
      { inputId: a.inputId, seqs: [5, 3], detail: 'Alpha' },
      { inputId: b.inputId, seqs: [9, 4], detail: 'Beta' },
    ])
    for (const id of ['teammate-report:3', 'teammate-report:4']) expect(workStageIdOf(items, id)).toBe('work:lead')
  }
  expect(tail.records.map(r => r.revision)).toEqual([7, 8, 9, 10, 11, 12, 13])
})

it('keeps the original notice identity on a page starting at steering, even if the lead is still running', () => {
  const report = teammate('a', 'Report')
  const { inputId: steerId, origin, text } = report
  const lead = { inputId: 'lead', start: 2 }
  const page = [
    { revision: 4, fact: { ...lead, type: 'steer/admitted', steerId, origin, text } },
    { revision: 5, fact: { ...lead, type: 'steer/applied', steerIds: [steerId] } },
  ]
  const end = { revision: 7, fact: { ...lead, type: 'turn/end', answer: 'Done' } }
  const receipt = retire(6, report, 'lead')
  const activity = { id: 'teammate-report:4', inputId: steerId, detail: 'Report' }
  expect(workStages(timelineRows([...page, receipt]), new Map()))
    .toMatchObject([{ ...activity, turn: { id: 'lead', complete: false } }])
  expect(workStages(timelineRows([...page, receipt, end]), new Map()))
    .toMatchObject([{ id: 'work:lead', count: 1 }, { text: 'Done' }])
  expect(workStages(timelineRows([...page, { ...end, revision: 6 }]), new Map()))
    .toMatchObject([{ ...activity, turn: { id: steerId } }, { text: 'Done' }])
})

it.each(['steer', 'wait_agent', 'list_agents'])('never puts the consuming turn before its input via %s', via => {
  const report = teammate('a', 'Review')
  const b = { inputId: 'B', start: 6 }
  const events = [
    { type: 'input/admitted', inputId: 'A', text: 'One' },
    { type: 'turn/start', inputId: 'A' },
    { type: 'input/admitted', ...report },
    { type: 'input/admitted', inputId: 'B', text: 'Two' },
    { type: 'turn/end', inputId: 'A', start: 2, answer: 'First' },
    { type: 'turn/start', inputId: 'B', beforeQueued: 3 },
    ...(via === 'steer' ? [
      { type: 'steer/admitted', ...b, steerId: report.inputId, text: report.text, origin: report.origin },
      { type: 'steer/applied', ...b, steerIds: [report.inputId] },
    ] : [
      { type: 'tool/request', ...b, calls: [{ id: 'read', name: via }] },
      { type: 'tool/result', ...b, request: 7, callId: 'read', outputPreview: '{}' },
    ]),
    { type: 'turn/end', ...b, answer: 'Second' },
  ].map((fact, i) => ({ revision: i + 1, fact }))
  events.push(retire(10, report, 'B'))
  const items = groupActivities(reasoningRows(timelineRows(events), new Map()))
  const separate = via === 'steer' ? [] : ['teammate-report:3']
  expect(workStages(items, new Map()).map(r => r.id)).toEqual([
    'message:1', ...separate, 'message:4', 'message:5', 'work:B', 'message:9',
  ])
  const open = workStages(items, new Map([['work:B', true]]))
  expect(open.filter(r => r.label === 'team')).toMatchObject([
    { id: 'teammate-report:3', inputId: report.inputId, detail: 'Review' },
  ])
  expect(open.find(r => r.label === 'team').seqs).toEqual(via === 'steer' ? [7, 3] : [3])
  expect(workStageIdOf(items, 'teammate-report:3')).toBe(via === 'steer' ? 'work:B' : undefined)
})

it('never borrows a neighbouring human turn for an unconfirmed or late report with the same text', () => {
  const accepted = teammate('a', 'Same')
  const pending = teammate('b', 'Same')
  const late = teammate('c', 'Same')
  const events = [
    { type: 'input/admitted', inputId: 'first', text: 'One' },
    { type: 'turn/start', inputId: 'first' },
    { type: 'input/admitted', ...accepted },
    { type: 'turn/end', inputId: 'first', start: 2, answer: 'Done' },
    { type: 'input/admitted', inputId: 'second', text: 'Two' },
    { type: 'turn/start', inputId: 'second' },
    { type: 'input/admitted', ...pending },
    { type: 'input/admitted', ...late },
    { type: 'tool/request', inputId: 'second', start: 6, calls: [{ id: 'read', name: 'read_file' }] },
    { type: 'turn/end', inputId: 'second', start: 6, answer: 'Done again' },
  ].map((fact, i) => ({ revision: i + 1, fact }))
  events.push(retire(11, accepted, 'first'), { ...retire(12, late), teammateReportOnly: true })
  const items = groupActivities(reasoningRows(timelineRows(events), new Map()))
  expect(workStages(items, new Map()).map(r => r.id)).toEqual([
    'message:1', 'work:first', 'message:4', 'message:5', 'teammate-report:7', 'teammate-report:8',
    'work:second', 'message:10',
  ])
  expect(items.find(r => r.id === 'teammate-report:7')).toMatchObject({ detail: 'Same', turn: { id: pending.inputId } })
  expect(items.find(r => r.id === 'teammate-report:8')).toMatchObject({ role: 'assistant', turn: { id: late.inputId } })
})

it('resolves the stage that folds a row and leaves visible rows outside', () => {
  expect(workStageIdOf(rows, 'reasoning:2:2')).toBe(stage)
  expect(workStageIdOf(rows, 'tool:2:call_1')).toBe(stage)
  expect(workStageIdOf(rows, 'tool:4:call_2')).toBe(stage)
  expect(workStageIdOf(rows, 'approval:3')).toBeUndefined()
  expect(workStageIdOf(rows, 'message:1')).toBeUndefined()
  expect(workStageIdOf(rows, 'message:2')).toBeUndefined()
  expect(workStageIdOf(rows, 'message:5')).toBeUndefined()
})

it('resolves a row inside a grouped activity to the stage that folds the group', () => {
  const grouped = groupActivities([
    user,
    { id: 'tool:2:read_a', kind: 'tool', name: 'read_file', turn, groupScope: 'turn-a' },
    { id: 'tool:3:read_b', kind: 'tool', name: 'read_file', turn, groupScope: 'turn-a' },
    approval,
    secondTool,
    answer,
  ])
  expect(workStages(grouped, new Map()).map((row) => row.id)).toEqual([
    'message:1',
    stage,
    'approval:3',
    'message:5',
  ])
  expect(workStageIdOf(grouped, 'tool:2:read_a')).toBe(stage)
  expect(workStageIdOf(grouped, 'tool:3:read_b')).toBe(stage)
  expect(workStageIdOf(grouped, 'tool:4:call_2')).toBe(stage)
  expect(workStageIdOf(grouped, 'approval:3')).toBeUndefined()
})

it('keeps failed, unconfirmed, not-dispatched and running tool rows outside the collapsed work stage', () => {
  const completed = { id: 'turn-r', complete: true }
  const rows = [
    { id: 'message:1', kind: 'message', role: 'user', text: 'run', seqs: [1], turn: completed },
    { id: 'reasoning:2:2', kind: 'other', label: 'reasoning', title: '思考過程', detail: 'check', turn: completed },
    { id: 'tool:2:read_a', kind: 'tool', name: 'read_file', turn: completed, groupScope: 'turn-r' },
    { id: 'tool:2:read_b', kind: 'tool', name: 'read_file', turn: completed, groupScope: 'turn-r' },
    { id: 'tool:2:next', kind: 'tool', name: 'read_file', turn: completed, groupScope: 'turn-r', notDispatched: true },
    {
      id: 'tool:2:edit_fail',
      kind: 'tool',
      name: 'edit_file',
      turn: completed,
      groupScope: 'turn-r',
      isError: true,
      resultReceived: true,
    },
    {
      id: 'tool:2:cmd_unknown',
      kind: 'tool',
      name: 'run_local_command',
      turn: completed,
      groupScope: 'turn-r',
      waitState: 'unknown',
      resultReceived: true,
    },
    {
      id: 'tool:2:bg',
      kind: 'tool',
      name: 'run_local_command',
      turn: completed,
      groupScope: 'turn-r',
      waitState: 'running',
      resultReceived: true,
    },
    { id: 'message:3', kind: 'message', role: 'assistant', text: 'done', seqs: [3], turn: completed },
  ]
  const presented = reasoningRows(rows, new Map())
  expect(presented.map((row) => row.id)).toEqual(rows.map((row) => row.id))
  const disclosures = ['tool:2:next', 'tool:2:edit_fail', 'tool:2:cmd_unknown', 'tool:2:bg']
  for (const id of disclosures) {
    const row = presented.find((item) => item.id === id)
    expect(row.turn).toBeUndefined()
    expect(row.groupScope).toBe(id)
  }
  // Ordinary successful reads still share an activity and fold into the stage.
  const grouped = groupActivities(presented)
  expect(grouped.some((row) => row.kind === 'activity-group' && row.id === 'activity:tool:2:read_a')).toBe(true)

  const collapsed = workStages(grouped, new Map())
  expect(collapsed.map((row) => [row.kind, row.id])).toEqual([
    ['message', 'message:1'],
    ['work-stage', 'work:turn-r'],
    ['tool', 'tool:2:next'],
    ['tool', 'tool:2:edit_fail'],
    ['tool', 'tool:2:cmd_unknown'],
    ['tool', 'tool:2:bg'],
    ['message', 'message:3'],
  ])
  expect(collapsed.find((row) => row.kind === 'work-stage')).toMatchObject({ count: 2 })
  expect(collapsed.some((row) => ['tool:2:read_a', 'tool:2:read_b', 'reasoning:2:2'].includes(row.id))).toBe(false)
  expect(workStageIdOf(grouped, 'tool:2:read_a')).toBe('work:turn-r')
  expect(workStageIdOf(grouped, 'tool:2:read_b')).toBe('work:turn-r')
  for (const id of disclosures) expect(workStageIdOf(grouped, id)).toBeUndefined()

  const open = workStages(grouped, new Map([['work:turn-r', true]]))
  expect(open.map((row) => row.id)).toEqual([
    'message:1',
    'work:turn-r',
    'reasoning:2:2',
    'activity:tool:2:read_a',
    'tool:2:next',
    'tool:2:edit_fail',
    'tool:2:cmd_unknown',
    'tool:2:bg',
    'message:3',
  ])
})

it('folds finished PTC and command failures once and keeps errors inspectable in their original order', () => {
  const failures = ['PTC_RUN_FAILED', 'PTC_RECORD_UNCONFIRMED', 'TOOL_UNAVAILABLE', 'COMMAND_FAILED'].map((code, i) => ({
    id: 'tool:5:step' + i, name: i === 3 ? 'run_local_command' : 'run_code',
    kind: 'tool', turn, groupScope: turn.id, isError: true, errorCode: code, resultReceived: true,
  }))
  const pending = { ...failures[0], id: 'tool:6:maybe', waitState: 'unknown' }
  const items = [user, reasoning, ...failures, pending, answer]
  const grouped = groupActivities(reasoningRows(items, new Map()))
  const collapsed = workStages(grouped, new Map())
  expect(collapsed.map(r => r.id)).toEqual([user.id, stage, pending.id, answer.id])
  expect(collapsed[1].count).toBe(failures.length + 1)
  const expanded = workStages(grouped, new Map([[stage, true]]))
  expect(expanded.filter(r => failures.some(f => f.id === r.id))).toEqual(failures)
  for (const row of failures) expect(workStageIdOf(grouped, row.id)).toBe(stage)
  const live = failures.map(r => ({ ...r, turn: { ...turn, complete: false } }))
  expect(workStages(reasoningRows(live, new Map()), new Map())).toEqual(live)
})

it('folds a background promotion only when a later matching terminal receipt was confirmed', () => {
  const facts = [
    { type: 'tool/request', calls: [{ id:'bg', name:'run_local_command', argumentsPreview:'{}' }] },
    { type: 'tool/result', request:2, callId:'bg', outputPreview:'{"status":"running","jobId":"j1"}' },
    { type: 'tool/request', calls: [{ id:'check', name:'check_local_command', argumentsPreview:'{"id":"j1"}' }] },
    { type: 'tool/result', request:4, callId:'check' },
    { type: 'turn/end', answer:'Done.' },
  ]
  const project = (receipt, extra = {}) => {
    const events = facts.map((f,i) => ({
      revision:i+2, fact:{...f, inputId:'job', start:1,
        ...(i === 3 && { outputPreview:JSON.stringify(receipt), ...extra })},
    }))
    return reasoningRows(timelineRows(events),new Map())
  }
  const done = { id:'j1', running:false, status:'completed', exitCode:0 }
  for (const r of [done,{ ...done, status:'stopped', cleanup:'terminated', exitCode:1 }]) {
    const rows = project(r)
    expect(workStages(rows,new Map()).map(row=>row.kind)).toEqual(['work-stage','message'])
    expect(workStageIdOf(rows,'tool:2:bg')).toBe('work:job')
    expect(rows[0]).toMatchObject({ waitState:'running', backgroundSettled:true })
  }
  for (const rows of [
    project({...done,id:'other'}), project({...done,running:true}), project({...done,cleanup:'unconfirmed'}),
    project(done,{truncated:true}), project(done,{errorCode:'COMMAND_CLEANUP_UNCONFIRMED'}),
  ]) expect(workStageIdOf(rows,'tool:2:bg')).toBeUndefined()
})
