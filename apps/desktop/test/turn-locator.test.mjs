import { expect, it, vi } from 'vitest'
import { changeRevision, lastDirectoryEdit, turnChangeHints } from '../src/turn-locator.mjs'
import { timelineRows } from '../src/view.mjs'

const turn = { start: 2, inputId: 'lead' }
const end = { type: 'turn/end', ...turn, answer: 'Finished.' }
const accepted = JSON.stringify({ accepted: true, member: { id: 'child', parentId: 'parent' } })

function tool(name, fields = {}, request = 3) {
  const call = { id: 'same', name, argumentsJson: '{}' }
  return [
    { type: 'tool/request', ...turn, calls: [call] },
    { type: 'tool/result', ...turn, request, callId: call.id, content: accepted, ...fields },
  ]
}

// The terminal row may be the only record on the current history page.
function locate(facts, programReceipts) {
  const entries = facts.map((fact, i) => ({ record: { revision: i + 3, fact } }))
  const lookup = n => entries[n - 3]
  const { record } = entries.at(-1)
  const hints = turnChangeHints(record, lookup, undefined, programReceipts)
  expect(changeRevision(record, lookup)).toBe(hints?.changeRevision)
  return { ...record, ...hints }
}

it.each(['subagent', 'send_message'])('locates an answered %s turn without recording a write', name => {
  const facts = tool(name)
  expect(locate(facts)).not.toHaveProperty('teamReview')
  const row = locate([...facts, end])
  expect(row.teamReview).toBe(true)
  expect(row).not.toHaveProperty('changeRevision')
  expect(timelineRows([row])[0].changes).toEqual(turn)
  const earlier = { revision: 8, fact: { ...end, inputId: 'previous', start: 1 }, changeRevision: 6 }
  const view = { workspaceEdits: true, birth: 'a'.repeat(64), records: [earlier, row] }
  expect(lastDirectoryEdit(view)).toEqual({ start: 1, inputId: 'previous', changeRevision: 6 })
})

it('prefers the latest direct edit even if a delegation followed it', () => {
  const row = locate([...tool('edit_workspace_file'), ...tool('subagent', {}, 5), end])
  expect(row.changeRevision).toBe(4)
  expect(row).not.toHaveProperty('teamReview')
  expect(timelineRows([row])[0].changes).toEqual({ ...turn, changeRevision: 4 })
})

it('does not probe ordinary turns, refusals, unrelated calls or silent completions', () => {
  for (const facts of [
    [end], [...tool('read_file'), end], [...tool('wait_agent'), end],
    [...tool('subagent', { errorCode: 'TOOL_APPROVAL_DENIED' }), end],
    [...tool('send_message', { content: '{"accepted":false}' }), end],
    [...tool('subagent', { callId: 'different' }), end],
    [...tool('subagent', { inputId: 'different' }), end],
    [...tool('subagent', { start: 1 }), end],
    [...tool('subagent'), { ...end, answer: '' }],
    [...tool('subagent'), { ...end, answer: '  ' }],
    [...tool('subagent'), { type: 'turn/stopped', ...turn }],
  ]) {
    const row = locate(facts)
    expect(row).not.toHaveProperty('teamReview')
    expect(timelineRows([row]).some(item => item.changes)).toBe(false)
  }
  const empty = { revision: 5, fact: { ...end, answer: '' }, teamReview: true }
  expect(timelineRows([empty])).toEqual([])
})

it('looks inside run_code only through the original broker receipts, not guest text', () => {
  const facts = [...tool('run_code'), end]
  const receipts = vi.fn(() => [{ call: { name: 'read_file' }, result: { content: accepted } }])
  expect(locate(facts, receipts)).not.toHaveProperty('teamReview')
  expect(receipts).toHaveBeenCalledWith(facts[0].calls[0], facts[1])
  receipts.mockReturnValue([{ call: { name: 'subagent' }, result: { content: accepted } }])
  expect(locate(facts, receipts).teamReview).toBe(true)
  receipts.mockReturnValue([{ call: { name: 'send_message' }, effect: 'execute',
    result: { content: 'abandoned', outcomeUnknown: true } }])
  expect(locate(facts, receipts).teamReview).toBe(true)
})
