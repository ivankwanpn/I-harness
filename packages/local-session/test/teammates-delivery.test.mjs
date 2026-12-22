import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { openTextEventHistory, turnOriginJournalHeader } from '@ih-neo/commit-log-journal'
import { makeCompletionMessageId } from '@ih-neo/teammates'
import { observedTeamNotices } from '../src/teammates-delivery.mjs'

const root = 'lead'
const teamId = 'desktop-team:' + root
const text = JSON.stringify({ status: 'completed', answer: 'Checked the fixture.' })
const id = turn => makeCompletionMessageId(teamId, 'worker', turn)
const notice = {
  type: 'input/admitted', inputId: 'teammate:' + id('first'), text,
  origin: { kind: 'host', purpose: 'teammate' },
}
const message = { kind: 'completion', id: id('first'), from: 'worker', to: root, body: text }
const agent = {
  id: 'worker', parentId: root,
  lastReceipt: { turnId: 'first', status: 'completed', summary: text },
}
const wait = { messages: [message], agents: [] }
const page = 'x'.repeat(33 * 1024)

// Replay real schema-4 transitions in memory. Validate them outside the recovery
// helper so a broken journal cannot make the negative cases pass by accident.
async function observed({
  name = 'wait_agent', output = wait, args = {}, errorCode, input = notice, followup = true,
  read = row => [row],
} = {}) {
  const inputId = 'human'
  const start = 2
  const facts = [
    { type: 'input/admitted', inputId, text: 'Check the report.', origin: { kind: 'human' } },
    { type: 'turn/start', inputId },
    input,
    // Another queued completion has the same summary but a different turn ID.
    { ...notice, inputId: 'teammate:' + id('second') },
  ]
  const request = (id, name, args) => facts.push({
    type: 'tool/request', inputId, start, text: '', calls: [{ id, name, argumentsJson: JSON.stringify(args) }],
  })
  const revision = request('observe', name, args)
  const step = facts.push({
    type: 'tool/result', inputId, start, request: revision, callId: 'observe',
    content: JSON.stringify(output), ...(errorCode && { errorCode }),
  })
  if (followup) request('next', 'read_file', { path: 'README.md' })
  facts.push({ type: 'turn/interrupted', inputId, start })
  const header = turnOriginJournalHeader(root)
  const ops = [{ kind: 'header', value: header }, ...facts.map(neoTextFact => ({ kind: 'meta', patch: { neoTextFact } }))]
  const records = ops.map((op, i) => ({
    seq: i + 1, entries: [], ops: [op], digest: createHash('sha256').update(JSON.stringify(op)).digest('hex'),
  }))
  const log = { sessionId: root, open: true, header: () => header, records: () => records }
  const [turn] = openTextEventHistory(log).inputs
  expect(turn).toMatchObject({ inputId, start, status: 'interrupted' })
  const row = { inputId, start, step, status: 'completed', inputMeter: { outcome: 'tools', attempts: 1 } }
  return observedTeamNotices(log, root, teamId, turn, { read: async () => read(row) })
}

it('retires only the matching queued completion after a confirmed wait or roster read', async () => {
  expect(await observed()).toEqual([notice.inputId])
  expect(await observed({ name: 'list_agents', output: { agents: [agent] } })).toEqual([notice.inputId])
})

it.each([
  ['no reading', () => []],
  ['failed read', () => { throw Error('unavailable') }],
  ['duplicate readings', row => [row, { ...row }]],
  ['context retry', row => [{ ...row, contextRetry: 1 }]],
  ['failed dispatch', row => [{ ...row, status: 'failed' }]],
  ['shortened context', row => [{ ...row, activeContext: { omitted: 1 } }]],
  ['missing meter', row => [{ ...row, inputMeter: undefined }]],
  ['unknown attempt count', row => [{ ...row, inputMeter: { outcome: 'tools' } }]],
  ['unconfirmed meter', row => [{ ...row, inputMeter: { ...row.inputMeter, unconfirmed: true } }]],
  ['multiple attempts', row => [{ ...row, inputMeter: { ...row.inputMeter, attempts: 2 } }]],
  ['different outcome', row => [{ ...row, inputMeter: { ...row.inputMeter, outcome: 'end' } }]],
  ['different input', row => [{ ...row, inputId: 'other' }]],
  ['different turn', row => [{ ...row, start: row.start + 1 }]],
  ['different step', row => [{ ...row, step: row.step - 1 }]],
])('preserves the wake with %s', async (_, read) => {
  expect(await observed({ read })).toEqual([])
})

it('preserves unrelated, unsuccessful or incompletely delivered reports', async () => {
  for (const options of [
    { followup: false },
    { errorCode: 'TOOL_UNAVAILABLE' },
    { name: 'read_file' },
    { input: { ...notice, origin: { kind: 'human' } } },
    { input: { ...notice, origin: { kind: 'host', purpose: 'automation' } } },
    { input: { ...notice, text: 'different summary' } },
    { input: { ...notice, inputId: 'teammate:' + id('other') } },
    { input: { ...notice, inputId: notice.inputId + '-extra' },
      output: { messages: [{ ...message, id: message.id + '-extra' }] } },
    { output: { messages: [{ ...message, to: 'other' }] } },
    { name: 'list_agents', output: { agents: [{ ...agent, parentId: 'other' }] } },
    { name: 'list_agents', output: { agents: [{ ...agent, id: 'other' }] } },
    { output: { padding: page, ...wait } },
  ]) expect(await observed(options)).toEqual([])
})

it('requires both a successful nested observation and its complete model-visible value', async () => {
  const code = 'inspect(await tools.wait_agent({}))'
  const step = {
    callId: 'read', tool: 'wait_agent', args: {}, effect: 'read', status: 'settled',
    dispatched: true, handlerInvoked: true, started: true, ignoredSettlement: false,
    outcome: { kind: 'success', value: wait },
  }
  const run = {
    type: 'ptc/run', version: 1, runId: 'run', registry: true, status: 'completed', partial: false,
    scriptBytes: Buffer.byteLength(code), scriptDigest: 'sha256:' + createHash('sha256').update(code).digest('hex'),
    calls: [step], value: wait,
  }
  const program = patch => observed({ name: 'run_code', args: { code }, output: { ...run, ...patch } })
  expect(await program({})).toEqual([notice.inputId])
  expect(await program({ value: { count: 1 } })).toEqual([])
  expect(await program({ value: { ...message, body: 'only a preview' } })).toEqual([])
  expect(await program({ value: { padding: page, ...wait } })).toEqual([])
  expect(await program({ calls: [] })).toEqual([])
  const receipt = value => ({ ...step, outcome: { kind: 'success', value } })
  expect(await program({ calls: [receipt({ messages: [{ ...message, id: id('other') }] })] })).toEqual([])
  expect(await program({ calls: [receipt({ ...wait, padding: page })] })).toEqual([])
  expect(await program({ calls: [{ ...step, outcome: { kind: 'denied' } }] })).toEqual([])
  expect(await program({ calls: [{ ...step, started: false }] })).toEqual([])
  expect(await program({ partial: true })).toEqual([])
})
