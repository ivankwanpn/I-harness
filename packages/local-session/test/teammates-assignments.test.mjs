import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { openTextEventHistory, turnOriginJournalHeader } from '@ih-neo/commit-log-journal'
import { completionEvidence, operations } from '../src/goal-v3-evidence.mjs'
import { assignedTurns } from '../src/teammates-assignments.mjs'
import { teammateChildSessionId } from '../src/teammates-actor-host.mjs'
import { recordedMessageId } from '../src/teammates-tools.mjs'

const root = { sessionId: 'lead', birth: 'a'.repeat(64) }
const agent = { parentId: root.sessionId, id: 'child-1', name: 'author' }
const childId = teammateChildSessionId(root, agent.id)
const signal = new AbortController().signal
const message = 'Check the same report.'
const origin = { kind: 'host', purpose: 'teammate' }
const sha = text => createHash('sha256').update(text).digest('hex')
const unknown = 'TOOL_EXECUTION_OUTCOME_UNKNOWN'
const turn = (inputId, extra) => ({ inputId, text: message, origin, start: 2, status: 'completed', ...extra })

// Replay both historical and current PTC shapes through the same journal,
// request pairing and programReceipts projection used by completion.
function fixture() {
  const header = turnOriginJournalHeader(root.sessionId)
  const inputId = 'lead-input', start = 2
  const facts = [
    { type: 'input/admitted', inputId, origin: { kind: 'human' }, text: 'Report the findings.' },
    { type: 'turn/start', inputId },
  ]
  const log = {
    sessionId: root.sessionId, open: true, header: () => header,
    records: () => [
      { seq: 1, entries: [], digest: root.birth, ops: [{ kind: 'header', value: header }] },
      ...facts.map((neoTextFact, i) => ({ seq: i + 2, entries: [], digest: sha(JSON.stringify(neoTextFact)),
        ops: [{ kind: 'meta', patch: { neoTextFact } }] })),
    ],
  }
  const request = (name, args) => {
    const callId = 'outer-' + facts.length
    const request = facts.push({ type: 'tool/request', inputId, start, text: '',
      calls: [{ id: callId, name, argumentsJson: JSON.stringify(args) }] })
    return { inputId, start, request, callId }
  }
  const record = (name, args, value, errorCode) => {
    const key = request(name, args)
    facts.push({ type: 'tool/result', ...key, content: JSON.stringify(value), ...(errorCode && { errorCode }) })
    return key
  }
  const send = (runId, { legacy = false, target = agent.name, step = {}, digest } = {}) => {
    const args = { target, message }
    const code = 'return await tools.send_message(' + JSON.stringify(args) + ')'
    const key = record('run_code', { code }, {
      type: 'ptc/run', version: 1, registry: true, runId, status: 'cancelled', reason: 'timeout', partial: true,
      scriptBytes: Buffer.byteLength(code), scriptDigest: digest ?? 'sha256:' + sha(code),
      calls: [{ tool: 'send_message', effect: 'execute', callId: 'step-1', args, dispatched: true,
        handlerInvoked: true, started: true, status: 'abandoned', ignoredSettlement: false,
        outcome: { kind: 'abandoned', dispatched: true, reason: 'timeout' },
        ...(!legacy && { outcomeUnknown: true, errorCode: unknown }), ...step }],
    }, legacy ? 'PTC_RUN_TIMEOUT' : unknown)
    const callId = 'ptc:' + runId + ':step-1'
    const digestInput = ['ih-neo/teammates-tool-call/v1', 'message', root.sessionId, inputId, start, key.request, callId]
    return 'teammate-message-' + sha(JSON.stringify(digestInput)).slice(0, 32)
  }
  const roster = (agents = [agent], tool = 'list_agents', error) => record(tool, {}, { agents }, error)
  const items = () => {
    const history = openTextEventHistory(log)
    return operations(history, history.inputs[0])
  }
  const child = { inputs: [] }
  const source = {
    log, assertWorkspace: async () => {},
    activityGeneration: vi.fn(async id => id === childId && { sessionId: id, history: () => child }),
    isTeammateTranscript: (id, snapshot) => snapshot.sessionId === id,
  }
  const complete = () => completionEvidence(source, {
    ref: { sessionId: root.sessionId, id: 'goal', revision: 1 }, objective: 'Report the findings.', roundsStarted: 0,
  }, { ...request('update_goal', { action: 'complete' }), sessionId: root.sessionId, signal })
  return { source, facts, child, request, record, send, roster, items, complete }
}

it('matches two identical instructions to different old and new abandoned calls, not the latest turn', async () => {
  const f = fixture()
  const first = f.send('older', { legacy: true })
  const second = f.send('newer')
  f.roster([{ ...agent, lastReceipt: { turnId: second } }], 'wait_agent')
  f.child.inputs.push(turn('same-text-before'), turn(first, { start: 5 }), turn(second, { start: 8 }), turn('same-text-after'))
  const items = f.items()
  const before = structuredClone(items)
  expect(items.slice(0, 2).map(row => row.result.callId)).toEqual(['ptc:older:step-1', 'ptc:newer:step-1'])
  const resolved = await assignedTurns(f.source, root, items, signal)
  expect(resolved).toEqual([first, second].map((turnId, index) => ({
    memberId: agent.id, turnId, assignment: items[index].ref.anchor, assignmentIndex: 1,
    history: f.child, turn: f.child.inputs[index + 1],
  })))
  expect(items).toEqual(before)
  expect(f.source.activityGeneration).toHaveBeenCalledExactlyOnceWith(childId, signal)
  f.child.inputs.splice(1, 1)
  expect(await assignedTurns(f.source, root, items, signal)).toBeUndefined()
  expect(await f.complete()).toEqual({ reason: 'Check the original teammate assignment and turn receipt.' })
})

it('keeps the successful initial receipt guard and can link a follow-up addressed by id', async () => {
  const f = fixture()
  f.record('subagent', { prompt: message }, { accepted: true, member: agent })
  const id = f.send('ptc-id', { target: agent.id })
  f.child.inputs.push(turn('spawn'), turn(id, { start: 5 }))
  f.roster([{ ...agent, lastReceipt: { turnId: 'unrelated' } }])
  expect(await assignedTurns(f.source, root, f.items(), signal)).toBeUndefined()
  f.roster([{ ...agent, lastReceipt: { turnId: id } }])
  const result = await assignedTurns(f.source, root, f.items(), signal)
  expect(result.map(row => row.turnId)).toEqual(['spawn', id])
})

it.each([
  ['no observation', []],
  ['other parent', [{ ...agent, parentId: 'elsewhere' }]],
  ['name reused', [agent, { ...agent, id: 'child-2' }]],
  ['id collides with name', [agent, { ...agent, id: agent.name, name: 'other' }]],
  ['contradictory name', [agent, { ...agent, name: 'other' }]],
  ['failed observation', [agent], 'TEAMMATE_ABORTED'],
])('rejects an untrusted target: %s', async (_label, agents, error) => {
  const f = fixture()
  f.roster(agents, 'list_agents', error)
  f.child.inputs.push(turn(f.send('run')))
  expect(await assignedTurns(f.source, root, f.items(), signal)).toBeUndefined()
  expect(f.source.activityGeneration).not.toHaveBeenCalled()
})

it.each([
  ['human', { origin: { kind: 'human' } }], ['other purpose', { origin: { kind: 'host', purpose: 'other' } }],
  ['wrong body', { text: message + ' ' }], ['different turn', { inputId: 'wrong' }],
  ['no start', { start: undefined }], ['queued', { status: 'queued' }], ['running', { status: 'started' }],
  ['unknown status', { status: undefined }],
])('rejects a mismatched or unfinished child: %s', async (_label, change) => {
  const f = fixture()
  const id = f.send('run')
  f.roster([{ ...agent, lastReceipt: { turnId: id, status: 'completed' } }])
  f.child.inputs.push(turn(id, change), turn('same-text'))
  expect(await assignedTurns(f.source, root, f.items(), signal)).toBeUndefined()
})

it('does not cross a birth, accept another transcript or generate missing coordinates', async () => {
  const f = fixture()
  f.roster()
  f.child.inputs.push(turn(f.send('run')))
  const items = f.items()
  expect(await assignedTurns(f.source, { ...root, birth: 'b'.repeat(64) }, items, signal)).toBeUndefined()
  f.child.inputs.push({ ...f.child.inputs[0], start: 5 })
  expect(await assignedTurns(f.source, root, items, signal)).toBeUndefined()
  f.child.inputs.pop()
  f.source.isTeammateTranscript = () => false
  expect(await assignedTurns(f.source, root, items, signal)).toBeUndefined()
  const ctx = { ...items[1].result, sessionId: root.sessionId }
  for (const key of ['sessionId', 'inputId', 'start', 'request', 'callId'])
    expect(recordedMessageId({ ...ctx, [key]: undefined })).toBeUndefined()
})

it.each([{ started: null }, { handlerInvoked: false }, { dispatched: false }, { status: 'settled' },
  { outcome: { kind: 'error' } }, { tool: 'subagent' }])('does not infer dispatch from an unknown receipt: %j', async step => {
  const f = fixture()
  f.roster()
  f.child.inputs.push(turn(f.send('run', { step })))
  expect(await assignedTurns(f.source, root, f.items(), signal)).toBeUndefined()
})

it.each([false, true])('rejects a dispatched legacy send mislabelled as a read (matching child: %s)', async matched => {
  const f = fixture()
  const id = f.send('legacy-read', { legacy: true, step: { effect: 'read' } })
  if (matched) {
    f.roster()
    f.child.inputs.push(turn(id))
  }
  expect(await assignedTurns(f.source, root, f.items(), signal)).toBeUndefined()
  expect((await f.complete()).reason).toContain('teammate assignment')
  expect(f.source.activityGeneration).not.toHaveBeenCalled()
})

it('keeps non-dispatch, denial and definite failure distinct from unknown dispatch', async () => {
  const f = fixture()
  f.send('before-dispatch', { legacy: true, step: { started: false, handlerInvoked: false } })
  f.send('denied', { legacy: true, step: { started: false, status: 'settled', outcome: { kind: 'denied' } } })
  f.record('send_message', { target: agent.id, message }, { accepted: true, target: agent }, 'TEAMMATE_ABORTED')
  expect(await assignedTurns(f.source, root, f.items(), signal)).toEqual([])
  expect(await f.complete()).toEqual({ evidence: [] })
  expect(f.source.activityGeneration).not.toHaveBeenCalled()
})

it('blocks completion on an unconfirmed native assignment or an unverifiable timeout', async () => {
  const native = fixture()
  native.record('send_message', { target: agent.id, message }, {}, unknown)
  expect((await native.complete()).reason).toContain('teammate assignment')
  const damaged = fixture()
  damaged.send('damaged', { legacy: true, digest: 'wrong' })
  expect((await damaged.complete()).reason).toContain('interrupted program')
})

it.each(['allow', 'deny'])('retains only authorized interrupted native sends: %s', async decision => {
  const f = fixture()
  f.facts[0].approval = 'ask-all'
  const key = f.request('send_message', { target: agent.id, message })
  f.facts.push({ type: 'tool/approval', ...key, decision }, { type: 'turn/interrupted', inputId: key.inputId, start: key.start })
  expect(await assignedTurns(f.source, root, f.items(), signal)).toEqual(decision === 'allow' ? undefined : [])
})
