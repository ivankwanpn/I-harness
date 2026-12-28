import { expect, it } from 'vitest'
import { applyNotice, timelineRows, turnPhase } from '../src/view.mjs'
import { programDispatched, toolProgress } from '../src/program-progress.mjs'
import { programActivity } from '../src/records.mjs'

const sessionId = 'demo', birth = 'b'.repeat(64)
const turn = { inputId: 'input', start: 2 }
const outer = { request: 3, callId: 'outer' }
const call = id => ({ id, name: 'run_code', argumentsPreview: '{"description":"Review","code":"tools.run_command()"}' })
const request = {
  revision: 3,
  fact: { type: 'tool/request', ...turn, text: '', calls: [call('outer'), call('other')] },
}
const dispatch = { sessionId, birth, type: 'ptc/dispatch', ...turn, ...outer, tool: 'read_file', index: 1 }
const view = () => ({
  sessionId, birth, sequence: 0, pending: [{ ...turn, status: 'started' }],
  headRevision: 2, records: [], live: { ...turn, phase: 'requesting', step: 2, text: '' },
})
const commit = (v, record) => applyNotice(v, { sessionId, sequence: v.sequence + 1, type: 'committed', record })
const send = (v, fields = {}) => applyNotice(v, { ...dispatch, sequence: v.sequence + 1, ...fields })
const result = (revision, overrides = {}) => ({
  revision, fact: { type: 'tool/result', ...turn, ...outer, ...overrides, outputPreview: '' },
})

it('matches live dispatch by session, birth, turn, request and outer id without changing the timeline', () => {
  const initial = commit(view(), request)
  const active = send(initial, { args: { code: 'PRIVATE' }, content: 'PRIVATE' })
  expect(active.records).toBe(initial.records)
  expect(active.headRevision).toBe(3)
  expect(active.live.programs).toEqual([
    { ...outer, tool: 'read_file', index: 1 }, { request: 3, callId: 'other' },
  ])
  expect(initial.live.programs[0]).toEqual(outer)
  for (const stale of [
    { sessionId: 'other' }, { birth: 'c'.repeat(64) }, { inputId: 'x' }, { start: 3 },
    { request: 2 }, { callId: 'x' }, { index: 0 }, { index: 1 }, { index: 1.5 }, { sequence: 1 },
  ]) {
    const next = send(active, { index: 2, tool: 'create_file', ...stale })
    expect(next.live).toBe(active.live)
  }
  const next = send(active, { callId: 'other', tool: 'search_text' })
  expect(next.live.programs.map(x => x.tool)).toEqual(['read_file', 'search_text'])
  const third = send(next, { index: 3, tool: 'edit_file' })
  expect(third.live.programs[0].tool).toBe('edit_file')
  expect(send(third, { index: 2 }).live).toBe(third.live)
})

it('names only a verified dispatch in the live status and drops it as soon as a receipt arrives', () => {
  const one = commit(view(), { ...request, fact: { ...request.fact, calls: [call('outer')] } })
  const label = name => name === 'read_file' ? '讀取檔案' : name
  expect(turnPhase(one, label)).toBe('等候程式執行結果')
  const dispatched = send(one)
  expect(turnPhase(dispatched, label)).toBe('最近派送 · 讀取檔案')
  expect(turnPhase({ ...dispatched, approval: {} }, label)).toBe('')
  expect(turnPhase(commit(dispatched, result(4)), label)).toBe('已收到工具結果')
})

it('hands the row to its durable receipt even if a later dispatch was the last hint', () => {
  const active = send(commit(view(), request), { tool: 'search_text' })
  const program = programActivity(JSON.stringify({
    registry: true, version: 1, type: 'ptc/run', status: 'completed',
    calls: [{ tool: 'read_file', args: { path: 'README.md' }, outcome: { kind: 'success' } }],
  }))
  const recorded = commit(active, { ...result(4), program, changeRevision: 4 })
  expect(recorded.live.changeRevision).toBe(4)
  expect(recorded.live.programs).toEqual([{ request: 3, callId: 'other' }])
  const after = send(recorded, { index: 2 })
  expect(after.live).toBe(recorded.live)
  const row = timelineRows(after.records).find(r => r.id === 'tool:3:outer')
  expect(row).toMatchObject({ name: 'run_code', resultReceived: true, program })
  const last = commit(after, result(5, { callId: 'other' }))
  expect(last.live.programs).toBeUndefined()
  expect(send(last).live).toBe(last.live)
  expect(timelineRows(last.records, [], true).find(r => r.id === row.id).program).toEqual(program)
})

it.each(['turn/end', 'turn/stopped', 'turn/failed', 'turn/interrupted'])(
  'never revives a live hint after %s', type => {
    const active = send(commit(view(), request))
    const ended = commit(active, { revision: 4, fact: { type, ...turn, answer: '' } })
    expect(ended.live).toBeNull()
    expect(send(ended, { index: 2 }).live).toBeNull()
  },
)

it('keeps dispatches out of ordinary tools and replaces the outstanding set at the next request', () => {
  const original = view().live
  const active = programDispatched(toolProgress(original, request), dispatch)
  const later = toolProgress(active, { ...request, revision: 6 })
  expect(later.programs[0]).toEqual({ ...outer, request: 6 })
  expect(programDispatched(later, dispatch)).toBe(later)
  const direct = toolProgress(later, {
    revision: 7, fact: { ...request.fact, calls: [{ name: 'read_file', id: 'outer' }] },
  })
  expect(direct).toEqual({ ...original, phase: 'tool' })
  expect(programDispatched(direct, { ...dispatch, request: 7 })).toBe(direct)
})
