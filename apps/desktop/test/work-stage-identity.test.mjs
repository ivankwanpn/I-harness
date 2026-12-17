import { expect, it } from 'vitest'
import { groupActivities } from '../../../baseline/packages/desktop/src/renderer/session/activity-groups.ts'
import { workStageIdOf, workStages } from '../../../baseline/packages/desktop/src/renderer/session/work-stages.ts'
import { reasoningRows } from '../src/ModelPresentation.jsx'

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
