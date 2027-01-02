import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { commitLogJournal, openTextEventHistory, turnOriginJournalHeader } from '@ih-neo/commit-log-journal'
import { acknowledgeInterruptedTurn, cancelQueuedInput, openTextSession } from '@ih-neo/core'
import { isPageableToolOutput, openActiveTurnWindow, openToolResultPages } from '@ih-neo/history-context'
import { makeCompletionMessageId } from '@ih-neo/teammates'
import { completedContext } from '../src/completed-inputs.mjs'
import { presentModel } from '../src/model-presentation.mjs'
import { createPtcRunCodeTool, loadPtcQuickJsRuntime, normalizePtcConfig } from '../src/ptc-host.mjs'
import { programReceipts } from '../src/ptc-receipts.mjs'
import { createTeammatesTools } from '../src/teammates-tools.mjs'
import {
  createTeamPresentationIndex, handledTeamNotice, inlineTeamInputs, latestLead, observedTeamNotices,
  retiredTeamReports, settledTeamNoticeIds, supersededTeamNotice,
} from '../src/teammates-delivery.mjs'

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

function journal(facts) {
  const header = turnOriginJournalHeader(root)
  const records = []
  function append(op) {
    const record = {
      seq: records.length + 1, entries: [], ops: [op],
      digest: createHash('sha256').update(JSON.stringify([records.length, op])).digest('hex'),
    }
    records.push(record)
    return record
  }
  append({ kind: 'header', value: header })
  for (const neoTextFact of facts) append({ kind: 'meta', patch: { neoTextFact } })
  return () => ({
    sessionId: root, open: true, mode: 'write', header: () => header, records: () => records.slice(),
    async append(build) { return append(build({ lastRecord: records.at(-1) }).ops[0]) },
  })
}

// Replay real schema-4 transitions in memory. Validate them outside the recovery
// helper so a broken journal cannot make the negative cases pass by accident.
async function observed({
  name = 'wait_agent', output = wait, args = {}, errorCode, input = notice, followup = true,
  read = row => [row], completed = false,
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
  if (followup) {
    const next = request('next', 'read_file', { path: 'README.md' })
    if (completed) facts.push({ type: 'tool/result', request: next, inputId, start, callId: 'next', content: 'ok' })
  }
  facts.push(completed
    ? { type: 'turn/end', inputId, start, answer: 'Done.' }
    : { type: 'turn/interrupted', inputId, start })
  const log = journal(facts)()
  const [turn, queued, other] = openTextEventHistory(log).inputs
  expect(turn).toMatchObject({ inputId, start, status: completed ? 'completed' : 'interrupted' })
  const outcome = completed && !followup ? 'end' : 'tools'
  const row = { inputId, start, step, status: 'completed', inputMeter: { outcome, attempts: 1 } }
  const presentations = { read: async () => read(row) }
  const ids = await settledTeamNoticeIds(log, root, teamId, presentations)
  if (!completed) expect(await observedTeamNotices(log, root, teamId, turn, presentations)).toEqual(ids)
  // A synchronous check cannot override a missing cold presentation.
  expect(handledTeamNotice(log, root, teamId, queued, facts.length)).toBe(false)
  if (completed) {
    const live = createTeamPresentationIndex()
    expect(handledTeamNotice(log, root, teamId, queued, 0, live)).toBe(false)
    const readings = await presentations.read().catch(() => null)
    if (readings) for (const reading of readings) live.observe({ type: 'model/presentation', reading })
    else live.observe({ type: 'model/presentation-unconfirmed', inputId, start, step })
    const tail = facts.map((fact, index) => ({ revision: index + 1, fact }))
    const handled = (item, events = tail) => handledTeamNotice(log, root, teamId, item, 0, live, () => events)
    expect(handled(queued)).toBe(ids.includes(queued.inputId))
    expect(handled(other)).toBe(false)
    expect(handled({ ...queued, admitted: other.admitted })).toBe(false)
    if (ids.includes(queued.inputId)) {
      const changed = (seq, patch) => tail.map(e => e.revision === seq ? { ...e, fact: { ...e.fact, ...patch } } : e)
      expect(handled(queued, changed(start, { inputId: 'wrong' }))).toBe(false)
      expect(handled(queued, changed(revision, { start: start + 1 }))).toBe(false)
      expect(handled(queued, changed(revision, { inputId: 'wrong' }))).toBe(false)
      expect(handled(queued, changed(queued.admitted, { origin: { kind: 'human' } }))).toBe(false)
    }
    expect(handledTeamNotice(log, root, teamId, queued, 0, live)).toBe(ids.includes(queued.inputId))
    live.observe({ type: 'model/presentation-unconfirmed', inputId, start, step })
    expect(handledTeamNotice(log, root, teamId, queued, 0, live)).toBe(false)
  }
  return ids
}

it('retires only the matching queued completion after a confirmed wait or roster read', async () => {
  expect(await observed()).toEqual([notice.inputId])
  expect(await observed({ name: 'list_agents', output: { agents: [agent] } })).toEqual([notice.inputId])
})

it('requires a complete matching presentation for the final step of an ordinary turn', async () => {
  const end = { completed: true, followup: false }
  expect(await observed(end)).toEqual([notice.inputId])
  expect(await observed({ ...end, read: () => [] })).toEqual([])
  expect(await observed({ ...end, read: row => [{ ...row, activeContext: { coveredBatches: 1 } }] })).toEqual([])
  expect(await observed({ ...end, read: row => [{ ...row, inputMeter: { outcome: 'tools', attempts: 1 } }] })).toEqual([])
  expect(await observed({ ...end, output: { ...wait, padding: page } })).toEqual([])
})

it.each(['PTC wait', 'PTC first member', 'PTC full roster', 'native roster'])('only retires a late report actually shown in full (%s)', async mode => {
  const registry = mode !== 'native roster', roster = mode !== 'PTC wait'
  const full = mode === 'PTC full roster'
  const log = journal([])(), live = createTeamPresentationIndex(), readings = [], requests = [], executed = []
  const read = (name, value) => ({
    definition: { name, description: name, inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    effect: 'read',
    async execute() {
      executed.push(name)
      return { content: JSON.stringify(value) }
    },
  })
  // The second member has the same summary and turn ID as the first. Only
  // the member identity distinguishes the two notices.
  const agents = [agent, { ...agent, id: 'peer' }, ...Array.from({ length: 4 }, (_, i) => ({
    ...agent, id: 'member-' + i, lastReceipt: { ...agent.lastReceipt, summary: '查'.repeat(3000) },
  }))]
  const arrivals = roster ? agents.map(a => ({
    ...notice, inputId: 'teammate:' + makeCompletionMessageId(teamId, a.id, a.lastReceipt.turnId), text: a.lastReceipt.summary,
  })) : [notice]
  const list = createTeammatesTools({
    root: { sessionId: root }, spawn() {}, send() {}, interrupt() {}, waitAgent() {},
    async listAgents() {
      executed.push('list_agents')
      return { agents, revision: 6 }
    },
  }).find(t => t.definition.name === 'list_agents')
  const tools = roster ? [list] : [read('read_file', { text: page }), read('wait_agent', wait)]
  const createRuntime = registry && await loadPtcQuickJsRuntime()
  const config = normalizePtcConfig({
    mode: 'registry', execution: { timeoutMs: 10000 }, maxTimeoutMs: 10000,
    limits: { maxFrameBytes: 65536, maxOutputBytes: 65536, maxStructuredStringLength: 49152 },
  })
  const code = full ? 'inspect(await tools.list_agents({}))' :
    roster ? 'inspect((await tools.list_agents({})).agents[0])' :
    'await tools.read_file({}); inspect(await tools.wait_agent({}))'
  const call = registry
    ? { id: 'observe', name: 'run_code', argumentsJson: JSON.stringify({ code }) }
    : { id: 'observe', name: 'list_agents', argumentsJson: '{}' }
  const model = presentModel({
    async generate(request, emit) {
      requests.push(request)
      if (requests.length === 1) return { type: 'tools', calls: [call] }
      emit('Done.')
      return { type: 'end' }
    },
  }, { record: row => readings.push(row) }, undefined, live.observe,
  () => ({ attempts: 1, outcome: requests.length === 1 ? 'tools' : 'end' }))
  const session = await openTextSession(commitLogJournal(log), model, {
    tools, completedContext, openToolResultPages,
    ...(registry && {
      nestedToolCalls: true,
      toolEntry: bindings => createPtcRunCodeTool({ config, tools: [], bindings, createRuntime }).tool,
    }),
    handledHostInput: q => handledTeamNotice(log, root, teamId, q, 0, live),
  })
  try {
    await session.submit('human', 'Review.', { origin: { kind: 'human' } })
    expect((await session.settled('human')).status).toBe('completed')
    const facts = log.records().slice(1).map(r => r.ops[0].patch.neoTextFact)
    const raw = facts.find(f => f.type === 'tool/result')
    expect(isPageableToolOutput(raw.content)).toBe(true)
    expect(executed).toEqual(roster ? ['list_agents'] : ['read_file', 'wait_agent'])
    const observation = registry ? programReceipts(call, raw).at(-1).result : raw
    expect(isPageableToolOutput(observation.content)).toBe(roster)
    const shown = requests[1].messages.at(-1).content
    expect(isPageableToolOutput(shown)).toBe(full)
    if (registry) expect(JSON.parse(shown).value).toEqual(full ? { agents, revision: 6 } : roster ? agent : wait)
    else expect(JSON.parse(shown)).toMatchObject({ excerpt: true, reader: 'read_tool_result' })
    const cold = journal([...facts, ...arrivals])()
    const retired = await settledTeamNoticeIds(cold, root, teamId, { read: () => readings })
    expect(retired).toEqual(full ? arrivals.map(n => n.inputId) : registry ? [notice.inputId] : [])
    if (full) {
      for (const patch of [{ activeContext: { coveredBatches: 1 } }, { inputMeter: { outcome: 'end', attempts: 1, unconfirmed: true } }]) {
        const read = () => readings.map(row => ({ ...row, ...patch }))
        expect(await settledTeamNoticeIds(cold, root, teamId, { read })).toEqual([])
      }
    }
    await session.submit(notice.inputId, notice.text, { origin: notice.origin })
    expect((await session.settled(notice.inputId)).status).toBe(registry ? 'cancelled' : 'completed')
    expect(requests).toHaveLength(registry ? 2 : 3)
    if (registry && roster) {
      const other = full ? arrivals.at(-1) : arrivals[1]
      await session.submit(other.inputId, other.text, { origin: other.origin })
      expect((await session.settled(other.inputId)).status).toBe(full ? 'cancelled' : 'completed')
      expect(requests).toHaveLength(full ? 2 : 3)
    }
  } finally {
    await session.close()
  }
}, 20000)

function readTwo() {
  const inputId = 'owner'
  const start = 2
  const second = { ...notice, inputId: 'teammate:' + id('second') }
  const facts = [
    { type: 'input/admitted', inputId, text: 'Review.', origin: { kind: 'human' } },
    { type: 'turn/start', inputId },
    { type: 'tool/request', inputId, start, text: '', calls: [{ name: 'wait_agent', id: 'wait', argumentsJson: '{}' }] },
    { type: 'tool/result', inputId, start, request: 3, callId: 'wait',
      content: JSON.stringify({ messages: [message, { ...message, id: id('second') }] }) },
    { type: 'tool/request', inputId, start, text: '', calls: [{ name: 'read_file', id: 'next', argumentsJson: '{}' }] },
  ]
  const row = { inputId, start, step: 4, status: 'completed', inputMeter: { outcome: 'tools', attempts: 1 } }
  return { inputId, start, facts, queued: [notice, second], presentations: { read: async () => [row] } }
}

it.each(['interrupted', 'completed'])('matches late admission after a newer turn, preserving unread mail and user input (%s)', async status => {
  const { inputId, start, facts, presentations } = readTwo()
  if (status === 'interrupted') facts.push({ type: 'turn/interrupted', inputId, start })
  else {
    facts.push({ type: 'tool/result', inputId, start, request: 5, callId: 'next', content: 'ok' })
    facts.push({ type: 'turn/end', inputId, start, answer: 'Old response.' })
  }
  facts.push({ type: 'input/admitted', inputId: 'newer', text: 'Other question.' })
  const later = facts.push({ type: 'turn/start', inputId: 'newer' })
  facts.push({ type: 'turn/end', inputId: 'newer', start: later, answer: 'Other response.' })
  const unread = { ...notice, inputId: 'teammate:' + id('different') }
  const human = { type: 'input/admitted', inputId: 'queued-human', text, origin: { kind: 'human' } }
  const prior = journal(facts)()
  const known = createTeamPresentationIndex()
  expect(await settledTeamNoticeIds(prior, root, teamId, presentations, known)).toEqual([])
  const arrived = { ...notice, status: 'queued', admitted: facts.length + 1 }
  const accepts = input => handledTeamNotice(prior, root, teamId, input, facts.length, known)
  expect(accepts(arrived)).toBe(true)
  expect(accepts(arrived)).toBe(true)
  expect(accepts({ ...arrived, origin: human.origin })).toBe(false)
  expect(accepts({ ...arrived, text: 'Other answer' })).toBe(false)
  expect(accepts({ ...arrived, inputId: unread.inputId })).toBe(false)
  const missing = createTeamPresentationIndex()
  await settledTeamNoticeIds(prior, root, teamId, { read: async () => [] }, missing)
  expect(handledTeamNotice(prior, root, teamId, arrived, facts.length, missing)).toBe(false)
  const open = journal([...facts, notice, unread, human])
  const existing = createTeamPresentationIndex()
  expect(await settledTeamNoticeIds(open(), root, teamId, presentations, existing)).toEqual([notice.inputId])
  expect(existing.remembered(arrived)).toBe(false)
  if (status === 'completed') {
    const log = open()
    const live = createTeamPresentationIndex()
    for (const reading of await presentations.read()) live.observe({ type: 'model/presentation', reading })
    expect(openTextEventHistory(log).inputs.filter(q => handledTeamNotice(log, root, teamId, q, 0, live))
      .map(q => q.inputId)).toEqual([notice.inputId])
  }
  for (let i = 0; i < 2; i++) {
    const log = open()
    const targets = await settledTeamNoticeIds(log, root, teamId, presentations)
    expect(targets).toEqual(i === 0 ? [notice.inputId] : [])
    for (const token of targets) await cancelQueuedInput(commitLogJournal(log), token)
    const history = openTextEventHistory(log)
    expect(history.inputs.filter(input => input.status === 'queued').map(input => [input.inputId, input.text]))
      .toEqual([[unread.inputId, text], [human.inputId, text]])
    expect(history.inputs.find(input => input.inputId === notice.inputId)).toMatchObject({ status: 'cancelled', text })
    expect((await retiredTeamReports(history, root, teamId).read(presentations)).get(notice.inputId)).toEqual(
      status === 'completed' ? { text, parent: inputId } : { text, only: true },
    )
  }
})

it('groups only consumed reports with the original work even after another turn lists the whole roster', async () => {
  const { inputId, start, facts, queued, presentations } = readTwo()
  const unrelated = { ...notice, inputId: 'teammate:' + id('older') }
  const all = [...queued, unrelated]
  facts.push(...all,
    { type: 'tool/result', inputId, start, request: 5, callId: 'next', content: 'ok' },
    { type: 'turn/end', inputId, start, answer: 'Both received.' },
    ...all.map(row => ({ type: 'input/cancelled', inputId: row.inputId })),
    { type: 'input/admitted', inputId: 'next', text: 'Roster?', origin: { kind: 'human' } },
  )
  const later = facts.push({ type: 'turn/start', inputId: 'next' })
  const request = facts.push({ type: 'tool/request', inputId: 'next', start: later, text: '',
    calls: [{ id: 'list', name: 'list_agents', argumentsJson: '{}' }] })
  facts.push({ type: 'tool/result', inputId: 'next', start: later, request, callId: 'list',
    content: JSON.stringify({ agents: ['first', 'second', 'older'].map(turnId => ({
      ...agent, lastReceipt: { ...agent.lastReceipt, turnId },
    })) }) },
    { type: 'turn/end', inputId: 'next', start: later, answer: 'Listed.' })
  const rows = await retiredTeamReports(openTextEventHistory(journal(facts)()), root, teamId).read(presentations)
  expect(rows.size).toBe(3)
  for (const row of queued) expect(rows.get(row.inputId)).toEqual({ text, parent: inputId })
  expect(rows.get(unrelated.inputId)).toEqual({ text, only: true })
})

it('uses the confirmed consumer instead of an earlier unverified roster read on both live and cold display', async () => {
  const { inputId, start, facts, presentations } = readTwo()
  facts.push({ type: 'tool/result', inputId, start, request: 5, callId: 'next', content: 'ok' },
    { type: 'turn/end', inputId, start, answer: 'Initial.' },
    { type: 'input/admitted', inputId: 'b', text: 'Integrate.', origin: { kind: 'human' } })
  const later = facts.push({ type: 'turn/start', inputId: 'b' })
  const request = facts.push({ type: 'tool/request', inputId: 'b', start: later, text: '',
    calls: [{ id: 'wait', name: 'wait_agent', argumentsJson: '{}' }] }, notice) - 1
  const step = facts.push({ type: 'tool/result', inputId: 'b', start: later, request, callId: 'wait',
    content: JSON.stringify(wait) })
  facts.push({ type: 'turn/end', inputId: 'b', start: later, answer: 'Integrated.' },
    { type: 'input/cancelled', inputId: notice.inputId })
  const history = openTextEventHistory(journal(facts)())
  const readings = [
    { ...(await presentations.read())[0], activeContext: true },
    { inputId: 'b', start: later, step, status: 'completed', inputMeter: { outcome: 'end', attempts: 1 } },
  ]
  const view = () => retiredTeamReports(history, root, teamId)
  const live = createTeamPresentationIndex()
  for (const reading of readings) live.observe({ type: 'model/presentation', reading })
  expect(view().resolve(live).get(notice.inputId)).toEqual({ text, parent: 'b' })
  expect((await view().read({ read: async () => readings })).get(notice.inputId)).toEqual({ text, parent: 'b' })
  expect((await view().read({ read: async () => [] })).get(notice.inputId)).toEqual({ text, only: true })
})

it('does not retain a late delivery if another submission won while validating its presentation', async () => {
  const { inputId, start, facts, presentations } = readTwo()
  const log = journal([...facts, { type: 'turn/interrupted', inputId, start }])()
  const live = createTeamPresentationIndex()
  const seen = await settledTeamNoticeIds(log, root, teamId, {
    async read(ids) {
      await log.append(() => ({ ops: [{ kind: 'meta', patch: { neoTextFact: notice } }] }))
      return presentations.read(ids)
    },
  }, live)
  expect(openTextEventHistory(log).inputs.at(-1)).toMatchObject({ inputId: notice.inputId, status: 'queued' })
  expect(seen).toEqual([])
  expect(live.remembered(notice)).toBe(false)
})

it('does not inject an already presented completion when a new human turn overtakes it', () => {
  const active = { type: 'input/admitted', inputId: 'a', text: 'First task', origin: { kind: 'human' } }
  const next = { ...active, inputId: 'b', text: 'Newer work' }
  const live = createTeamPresentationIndex()
  live.observe({ type: 'model/presentation', reading: {
    inputId: 'a', start: 2, step: 4, status: 'completed', inputMeter: { attempts: 1, outcome: 'end' },
  } })
  const log = journal([
    active, { type: 'turn/start', inputId: 'a' },
    { type: 'tool/request', inputId: 'a', start: 2, text: '',
      calls: [{ id: 'watch', name: 'wait_agent', argumentsJson: '{}' }] },
    { type: 'tool/result', inputId: 'a', start: 2, request: 3, callId: 'watch', content: JSON.stringify(wait) },
    notice, next, { type: 'turn/end', inputId: 'a', start: 2, answer: 'Confirmed' },
    { type: 'turn/start', inputId: 'b', beforeQueued: 5 },
  ])()
  const [, queued, current] = openTextEventHistory(log).inputs
  expect(inlineTeamInputs(log, root, teamId, current, [queued], live).size).toBe(0)
  expect(handledTeamNotice(log, root, teamId, queued, 0, live)).toBe(true)
})

it('never restarts an older model when a different human route overtook a queued notice', async () => {
  const a = { version: 1, profile: 'a', model: 'lead-a', fingerprint: 'a'.repeat(64) }
  const b = { version: 1, profile: 'b', model: 'lead-b', fingerprint: 'b'.repeat(64) }
  const facts = [
    { type: 'input/admitted', inputId: 'a', text: 'Review.', binding: a, origin: { kind: 'human' } },
    { type: 'turn/start', inputId: 'a' }, { ...notice, binding: a },
    { type: 'input/admitted', inputId: 'b', text: 'New work.', binding: b, origin: { kind: 'human' } },
    { type: 'turn/end', inputId: 'a', start: 2, answer: 'Delegated.' },
    { type: 'turn/start', inputId: 'b', beforeQueued: 3 },
    { type: 'turn/end', inputId: 'b', start: 6, answer: 'New response.' },
  ]
  const log = journal(facts)()
  const { inputs } = openTextEventHistory(log)
  const neverSeen = { read: async () => [] }
  expect(supersededTeamNotice(inputs[1], inputs)).toBe(true)
  expect(supersededTeamNotice({ ...inputs[1], binding: b }, inputs)).toBe(false)
  expect(await settledTeamNoticeIds(log, root, teamId, neverSeen)).toEqual([notice.inputId])
  await cancelQueuedInput(commitLogJournal(log), notice.inputId)
  const reports = await retiredTeamReports(openTextEventHistory(log), root, teamId).read(neverSeen)
  expect(reports.get(notice.inputId)).toEqual({ text, only: true })
})

it('chooses the last actual lead start even when a parked input resumed out of order', () => {
  const human = { kind: 'human' }
  const history = openTextEventHistory(journal([
    { type: 'input/admitted', inputId: 'a', text: 'Parked', origin: human },
    { type: 'input/admitted', inputId: 'b', text: 'First', origin: human },
    { type: 'turn/start', inputId: 'b', beforeQueued: 1 },
    { type: 'turn/end', inputId: 'b', start: 3, answer: 'B' },
    { type: 'turn/start', inputId: 'a' },
    { type: 'turn/end', inputId: 'a', start: 5, answer: 'A' },
    { type: 'input/admitted', inputId: 'c', text: 'Not started', origin: human },
  ])())
  expect(latestLead(history.inputs)?.inputId).toBe('a')
  expect(latestLead(history.inputs, true)?.inputId).toBe('a')
})

it('keeps mail for a queued new lead through cold open until that input actually settles', async () => {
  const a = { version: 1, profile: 'a', model: 'lead-a', fingerprint: 'a'.repeat(64) }
  const b = { version: 1, profile: 'b', model: 'lead-b', fingerprint: 'b'.repeat(64) }
  const facts = [
    { type: 'input/admitted', inputId: 'a', text: 'First', binding: a, origin: { kind: 'human' } },
    { type: 'turn/start', inputId: 'a' },
    { type: 'input/admitted', inputId: 'b', text: 'Second', binding: b, origin: { kind: 'human' } },
    { ...notice, binding: b },
    { type: 'turn/end', inputId: 'a', start: 2, answer: 'A' },
  ]
  const unread = { read: async () => [] }
  const log = journal(facts)()
  const { inputs } = openTextEventHistory(log)
  expect(supersededTeamNotice(inputs[2], inputs)).toBe(false)
  expect(await settledTeamNoticeIds(log, root, teamId, unread)).toEqual([])
  await cancelQueuedInput(commitLogJournal(log), 'b')
  expect(await settledTeamNoticeIds(log, root, teamId, unread)).toEqual([notice.inputId])
})

it('does not deliver a child progress message twice when wait already carries it', () => {
  const item = { ...message, kind: 'message', id: 'teammate-report-' + 'a'.repeat(32) }
  const log = journal([
    { type: 'input/admitted', inputId: 'a', text: 'Review', origin: { kind: 'human' } },
    { type: 'turn/start', inputId: 'a' },
    { type: 'tool/request', inputId: 'a', start: 2, text: '',
      calls: [{ id: 'watch', name: 'wait_agent', argumentsJson: '{}' }] },
    { ...notice, inputId: 'teammate:' + item.id },
    { type: 'tool/result', inputId: 'a', start: 2, request: 3, callId: 'watch',
      content: JSON.stringify({ messages: [item] }) },
  ])()
  const [current, queued] = openTextEventHistory(log).inputs
  expect(inlineTeamInputs(log, root, teamId, current, [queued], createTeamPresentationIndex()).size).toBe(0)
})

it('stopping a queued follow-up holds its own completion, not the earlier turn on the same member', async () => {
  const messageId = 'teammate-message-' + '2'.repeat(32)
  const follow = { ...notice, inputId: 'teammate:' + id(messageId) }
  const log = journal([
    { type: 'input/admitted', inputId: 'a', text: 'Follow up', origin: { kind: 'human' } },
    { type: 'turn/start', inputId: 'a' },
    { type: 'tool/request', inputId: 'a', start: 2, text: '',
      calls: [{ id: 'send', name: 'send_message', argumentsJson: '{}' }] },
    { type: 'tool/result', inputId: 'a', start: 2, request: 3, callId: 'send', content: JSON.stringify({
      accepted: true, messageId, target: { id: 'worker', parentId: root, activeTurnId: 'first', status: 'running' },
    }) },
    { type: 'turn/stopped', inputId: 'a', start: 2 }, notice, follow,
  ])()
  const [, first, second] = openTextEventHistory(log).inputs
  expect(handledTeamNotice(log, root, teamId, first)).toBe(false)
  expect(handledTeamNotice(log, root, teamId, second)).toBe(true)
  expect(await settledTeamNoticeIds(log, root, teamId, { read: async () => [] })).toEqual([follow.inputId])
})

it('checks multiple late and new deliveries without replaying the opening prefix', async () => {
  const { inputId, start, facts, queued, presentations } = readTwo()
  const turns = []
  for (let i = 0; i < 200; i++) {
    const id = 'previous-' + i
    turns.push({ type: 'input/admitted', inputId: id, text: 'Previous task' })
    const seq = turns.push({ type: 'turn/start', inputId: id })
    turns.push({ type: 'turn/end', inputId: id, start: seq, answer: 'Done' })
  }
  const lead = [...facts, { type: 'tool/result', inputId, start, request: 5, callId: 'next', content: 'ok' },
    { type: 'turn/end', inputId, start, answer: 'Done.' }]
  // Use 200 later turns so the earlier, already-read results are far from the head.
  for (const turn of turns) if (turn.start) turn.start += lead.length
  const through = lead.length + turns.length
  const source = journal([...lead, ...turns])()
  let scans = 0, loads = 0
  const log = { ...source, records() { scans++; return source.records() } }
  const store = { async read(ids) { loads++; return presentations.read(ids) } }
  const live = createTeamPresentationIndex()
  expect(await settledTeamNoticeIds(log, root, teamId, store, live)).toEqual([])
  const initial = scans
  const tail = []
  const arrivals = [...queued, ...['new-a', 'new-b'].map(turn => ({ ...notice, inputId: 'teammate:' + id(turn) }))]
  for (const incoming of arrivals) {
    await log.append(() => ({ ops: [{ kind: 'meta', patch: { neoTextFact: incoming } }] }))
    tail.push({ revision: through + tail.length + 1, fact: incoming })
    const item = { ...incoming, admitted: through + tail.length, status: 'queued' }
    for (let i = 0; i < 2; i++)
      expect(handledTeamNotice(log, root, teamId, item, through, live, () => tail)).toBe(queued.includes(incoming))
  }
  console.info('team-capture ' + JSON.stringify({ through, arrivals: arrivals.length, initial, scans, loads }))
  expect(initial).toBeLessThanOrEqual(2)
  expect(loads).toBe(1)
  expect(scans - initial).toBe(0)
})

it('does not suppress a notice without a verified target for a stopped wait', async () => {
  for (const name of ['wait_agent', 'read_file']) {
    const { inputId, start, facts, presentations } = readTwo()
    facts[2].calls[0].name = name
    facts[3].errorCode = 'TEAMMATE_ABORTED'
    const log = journal([...facts.slice(0, 4), { type: 'turn/stopped', inputId, start }, notice])()
    const h = openTextEventHistory(log)
    expect(await settledTeamNoticeIds(log, root, teamId, presentations)).toEqual([])
    expect(handledTeamNotice(log, root, teamId, h.inputs.at(-1), h.headRevision)).toBe(false)
  }
})

it.each([{ targets: ['alpha'] }, { targets: ['worker'] }, { targets: [] }])('stopping a targeted wait ($targets)', async ({ targets }) => {
  const { inputId, start, facts, presentations } = readTwo()
  facts.splice(2)
  const run = (id, name, args, output, errorCode) => {
    const request = facts.push({ type: 'tool/request', inputId, start, text: '',
      calls: [{ id, name, argumentsJson: JSON.stringify(args) }] })
    facts.push({ type: 'tool/result', inputId, start, request, callId: id,
      content: JSON.stringify(output), ...(errorCode && { errorCode }) })
  }
  for (const [memberId, name, activeTurnId] of [['worker', 'alpha', 'first'], ['peer', 'beta', 'second']])
    run(name, 'subagent', { name }, { accepted: true,
      member: { id: memberId, parentId: root, name, activeTurnId, status: 'running' } })
  run('hold', 'wait_agent', { targets }, {}, 'TEAMMATE_ABORTED')
  const other = { ...notice, inputId: 'teammate:' + makeCompletionMessageId(teamId, 'peer', 'second') }
  const newer = { ...notice, inputId: 'teammate:' + id('later') }
  const log = journal([...facts, { type: 'turn/stopped', inputId, start }, notice, other, newer])()
  const history = openTextEventHistory(log)
  const expected = targets.length ? [notice.inputId] : [notice.inputId, other.inputId]
  expect(history.inputs.filter(q => handledTeamNotice(log, root, teamId, q, history.headRevision))
    .map(q => q.inputId)).toEqual(expected)
  expect(await settledTeamNoticeIds(log, root, teamId, presentations)).toEqual(expected)
})

it.each([
  ['停止', false, true], ['用中文回覆', true, false], ['目前進度如何？', false, false],
])('applies only concrete human stops to a matching assignment (%s)', async (direction, cancelledWait, held) => {
  const inputId = 'root', start = 2, origin = { kind: 'human' }
  const facts = [
    { type: 'input/admitted', inputId, text: 'Review', origin }, { type: 'turn/start', inputId },
    { type: 'tool/request', inputId, start, text: '',
      calls: [{ id: 'delegate', name: 'subagent', argumentsJson: '{}' }] },
    { type: 'tool/result', inputId, start, request: 3, callId: 'delegate', content: JSON.stringify({
      accepted: true, member: { id: 'worker', parentId: root, name: 'alpha', activeTurnId: 'first' },
    }) },
  ]
  if (cancelledWait) facts.push(
    { type: 'tool/request', inputId, start, text: '',
      calls: [{ id: 'wait', name: 'wait_agent', argumentsJson: '{}' }] },
    { type: 'steer/admitted', inputId, start, steerId: 'old', text: 'Stop.', origin },
    { type: 'steer/cancelled', inputId, start, steerId: 'old' },
    { type: 'tool/result', inputId, start, request: 5, callId: 'wait',
      errorCode: 'TOOL_WAIT_INTERRUPTED', content: 'interrupted' },
  )
  const after = facts.length
  const log = journal([...facts,
    { type: 'steer/admitted', inputId, start, steerId: 'new', text: direction, origin },
    { type: 'steer/applied', inputId, start, after, steerIds: ['new'] },
    { type: 'turn/end', inputId, start, answer: 'Acknowledged.' }, notice,
  ])()
  const h = openTextEventHistory(log)
  expect(handledTeamNotice(log, root, teamId, h.inputs.at(-1))).toBe(held)
  expect(await settledTeamNoticeIds(log, root, teamId, { read: async () => [] })).toEqual(held ? [notice.inputId] : [])
})

it('requires a genuine host wait failure rather than a script value, error message or abandoned call', () => {
  const code = 'inspect({count:1})'
  const outer = { id: 'outer', name: 'run_code', argumentsJson: JSON.stringify({ code }) }
  const run = {
    type: 'ptc/run', version: 1, runId: 'run', registry: true, status: 'completed', partial: false,
    scriptBytes: Buffer.byteLength(code), scriptDigest: 'sha256:' + createHash('sha256').update(code).digest('hex'),
    value: { errorCode: 'TOOL_WAIT_INTERRUPTED' },
  }
  const error = { code: 'tool-wait-interrupted', message: 'TOOL_WAIT_INTERRUPTED' }
  const step = {
    tool: 'wait_agent', callId: 'waiting', effect: 'read', args: { targets: ['alpha'] }, status: 'settled',
    started: true, dispatched: true, handlerInvoked: true, ignoredSettlement: false, outcome: { kind: 'error', error },
  }
  const read = (change, patch) => programReceipts(outer, { callId: outer.id, start: 2,
    content: JSON.stringify({ ...run, calls: [{ ...step, ...change }], ...patch }) })?.[0].result.errorCode
  expect(read()).toBe('TOOL_WAIT_INTERRUPTED')
  for (const change of [
    { tool: 'list_agents' }, { effect: 'write' }, { started: false }, { handlerInvoked: false },
    { dispatched: false }, { ignoredSettlement: true }, { status: 'abandoned' },
    { outcome: { kind: 'error', error: { ...error, code: 'tool-error' } } },
  ]) expect(read(change)).toBe('PTC_CALL_UNSUCCESSFUL')
  expect(read({}, { recording: { status: 'unconfirmed' } })).toBe('PTC_CALL_UNSUCCESSFUL')
  expect(read({}, { scriptDigest: 'sha256:' + '0'.repeat(64) })).toBeUndefined()
})

it('rechecks queued identity when another recovery cancels one notice during the side read', async () => {
  const { inputId, start, facts, queued, presentations } = readTwo()
  const open = journal([...facts, ...queued, { type: 'turn/interrupted', inputId, start }])
  const result = await settledTeamNoticeIds(open(), root, teamId, {
    async read(ids) {
      await cancelQueuedInput(commitLogJournal(open()), queued[0].inputId)
      return presentations.read(ids)
    },
  })
  expect(result).toEqual([queued[1].inputId])
})

it.each([0, 1])('recovers after interruption and %i cancelled notices without waking the lead', async cancelled => {
  const { inputId, start, facts, queued, presentations } = readTwo()
  const open = journal([...facts, ...queued])
  const writer = open()
  const turn = await acknowledgeInterruptedTurn(commitLogJournal(writer), inputId, start)
  const seen = await observedTeamNotices(writer, root, teamId, turn, presentations)
  expect(seen).toEqual(queued.map(q => q.inputId))
  for (const key of seen.slice(0, cancelled)) await cancelQueuedInput(commitLogJournal(writer), key)

  // Drop the old writer after recording the interruption or partway through
  // cleanup. Only the committed prefix survives both subsequent opens.
  let models = 0
  const afterEachOpen = []
  for (let i = 0; i < 2; i++) {
    const log = open()
    const through = log.records().length - 1
    const settled = new Set(await settledTeamNoticeIds(log, root, teamId, presentations))
    expect([...settled]).toEqual(i ? [] : seen.slice(cancelled))
    const session = await openTextSession(commitLogJournal(log), {
      async generate(_, emit) { models++; emit('Unexpected wake'); return { type: 'end' } },
    }, { handledHostInput: q => settled.has(q.inputId) || handledTeamNotice(log, root, teamId, q, through) })
    try {
      for (const key of seen) await session.settled(key)
      afterEachOpen.push(models)
    } finally { await session.close() }
  }
  const history = openTextEventHistory(open())
  const receipts = history.inputs.filter(i => seen.includes(i.inputId))
  const final = open().records().slice(1).map(r => r.ops[0].patch.neoTextFact)
  const interruptions = final.filter(f => f.type === 'turn/interrupted').length
  const cancellations = final.filter(f => f.type === 'input/cancelled').length
  console.info('R4 ' + JSON.stringify({ cancelled, afterEachOpen, interruptions, cancellations, retained: receipts.length }))
  expect(afterEachOpen).toEqual([0, 0])
  expect(interruptions).toBe(1)
  expect(cancellations).toBe(2)
  expect(receipts.map(r => [r.inputId, r.status, r.text])).toEqual(seen.map(key => [key, 'cancelled', text]))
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
  expect(await observed({ read, completed: true })).toEqual([])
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

it.each([false, true])('requires a successful nested observation and its complete model-visible value (completed %s)', async completed => {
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
  const program = patch => observed({ name: 'run_code', args: { code }, output: { ...run, ...patch }, completed })
  expect(await program({})).toEqual([notice.inputId])
  expect(await program({ value: { count: 1 } })).toEqual([])
  expect(await program({ value: { messages: [{ ...message, id: id('second') }] } })).toEqual([])
  expect(await program({ value: { ...message, body: 'only a preview' } })).toEqual([])
  expect(await program({ value: { padding: page, ...wait } })).toEqual([notice.inputId])
  expect(await program({ value: { padding: page, count: 1 } })).toEqual([])
  expect(await program({ calls: [] })).toEqual([])
  const receipt = value => ({ ...step, outcome: { kind: 'success', value } })
  expect(await program({ calls: [receipt({ messages: [{ ...message, id: id('other') }] })] })).toEqual([])
  const large = receipt({ ...wait, padding: page })
  expect(await program({ calls: [large] })).toEqual([notice.inputId])
  expect(await program({ calls: [large], value: { count: 1 } })).toEqual([])
  expect(await program({ calls: [{ ...step, outcome: { kind: 'denied' } }] })).toEqual([])
  expect(await program({ calls: [{ ...step, started: false }] })).toEqual([])
  expect(await program({ calls: [{ ...step, effect: 'write' }] })).toEqual([])
  expect(await program({ recording: { status: 'unconfirmed' } })).toEqual([])
  expect(await program({ scriptDigest: 'sha256:' + '0'.repeat(64) })).toEqual([])
  expect(await program({ status: 'failed' })).toEqual([])
  expect(await program({ partial: true })).toEqual([])
})

// Use real committed steering and model coordinates. The input is queued once;
// delivering it during the lead's flight must not cause a second model turn.
function carriedReports({ count = 1, textOverride, seen = true, fromHuman = false, otherBinding = false, progress = false } = {}) {
  const inputId = 'long-task', start = 2
  const binding = { version: 1, profile: 'p', model: 'main', fingerprint: 'd'.repeat(64) }
  const facts = [
    { type: 'input/admitted', inputId, text: 'Review.', origin: { kind: 'human' }, binding },
    { type: 'turn/start', inputId },
  ]
  const next = (id, name = 'read_file', data = 'ok') => {
    const request = facts.push({ type: 'tool/request', inputId, start, text: '', calls: [{ id, name, argumentsJson: '{}' }] })
    return facts.push({ type: 'tool/result', inputId, start, request, callId: id, content: data })
  }
  const step = next('archived')
  const cut = { step, epoch: 1, throughRevision: step, mode: 'detached', coveredBatches: 1,
    coveredCalls: 1, coveredErrors: 0, reason: 'estimated-input', originalBytes: 9800, projectedBytes: 800, savedBytes: 9000 }
  const presented = (at, outcome) => ({ inputId, start, step: at, status: 'completed',
    inputMeter: { outcome, attempts: 1 }, activeContext: { ...cut } })
  const rows = [presented(step, 'tools')], ids = []
  for (let i = 0; i < count; i++) {
    const after = next('observe-' + i, i === 0 ? 'wait_agent' : 'read_file', JSON.stringify(i === 0 ? wait : {}))
    const key = progress ? 'teammate:teammate-report-' + i.toString(16).padStart(32, '0')
      : 'teammate:' + id(i === 0 ? 'shown' : 'shown-' + i)
    const body = progress ? JSON.stringify({ kind: 'progress', name: 'worker', message: 'Reviewing' }) : text
    ids.push(key)
    facts.push({ ...notice, inputId: key, text: body, binding: otherBinding ? { ...binding, fingerprint: 'a'.repeat(64) } : binding })
    if (seen) {
      facts.push({ type: 'steer/admitted', inputId, start, steerId: key, text: textOverride ?? body,
        origin: fromHuman ? { kind: 'human' } : notice.origin })
      facts.push({ type: 'steer/applied', inputId, start, after, steerIds: [key] })
    }
    rows.push(presented(facts.length, i === count - 1 ? 'end' : 'tools'))
  }
  // The wait result was not itself an applied host steer.
  facts.push({ ...notice, binding }, { type: 'turn/end', inputId, start, answer: 'Done.' })
  return { log: journal(facts)(), inputId, ids, rows, facts }
}

it.each([
  ['confirmed', {}, true],
  ['different text', { textOverride: 'Reviewing' }, false],
  ['different route', { otherBinding: true }, false],
  ['unknown route', { unbound: true }, false],
  ['human steering', { fromHuman: true }, false],
  ['no steering', { seen: false }, false],
  ['missing cut', { missingCut: true }, false],
  ['retried request', { retry: true }, false],
])('only attributes retired progress to a proven post-cut consumer: %s', async (_, options, adopted) => {
  const { facts, rows, inputId, ids: [key] } = carriedReports({ ...options, progress: true })
  if (options.unbound) for (const fact of facts) delete fact.binding
  if (options.retry) rows[1].inputMeter.attempts = 2
  if (options.missingCut) rows.shift()
  const history = openTextEventHistory(journal([...facts, { type: 'input/cancelled', inputId: key }])())
  const original = history.inputs.find(i => i.inputId === key)
  const live = createTeamPresentationIndex()
  for (const reading of rows) live.observe({ type: 'model/presentation', reading })
  const expected = { text: original.text, ...(adopted && { parent: inputId }) }
  expect(retiredTeamReports(history, root, teamId).resolve(live).get(key)).toEqual(expected)
  const cold = await retiredTeamReports(history, root, teamId).read({ read: async () => rows })
  expect(cold.get(key)).toEqual(expected)
})

async function deliveryPaths({ log, facts, rows }) {
  const history = openTextEventHistory(log)
  const live = createTeamPresentationIndex()
  for (const reading of rows) live.observe({ type: 'model/presentation', reading })
  const cold = await settledTeamNoticeIds(log, root, teamId, { read: async () => rows })
  const handled = history.inputs.filter(q => handledTeamNotice(log, root, teamId, q, 0, live)).map(q => q.inputId)
  // The next human input overtakes the mailbox before its queued turns run.
  const overtaken = journal([...facts.slice(0, -1), { ...facts[0], inputId: 'overtake' }, facts.at(-1),
    { type: 'turn/start', inputId: 'overtake', beforeQueued: history.inputs[1].admitted }])()
  const current = openTextEventHistory(overtaken).inputs.at(-1)
  const inline = [...inlineTeamInputs(overtaken, root, teamId, current, history.inputs, live)]
  return { cold, handled, inline }
}

it('retires exactly the five applied completions after a detached cut, live and cold', async () => {
  const sample = carriedReports({ count: 5 })
  const { ids, rows, facts, inputId } = sample
  expect(await deliveryPaths(sample)).toEqual({ cold: ids, handled: ids, inline: [notice.inputId] })
  const cancelled = journal([...facts, ...ids.map(inputId => ({ type: 'input/cancelled', inputId }))])()
  const display = await retiredTeamReports(openTextEventHistory(cancelled), root, teamId).read({ read: async () => rows })
  for (const key of ids) expect(display.get(key)).toEqual({ text, parent: inputId })
})

it.each([
  ['missing cut', ([, row]) => [row]],
  ['duplicate cut', ([c, row]) => [c, c, row]],
  ['duplicate presentation with conflicting start', ([c, row]) => [c, row, { ...row, start: row.start + 1 }]],
  ['duplicate cut with conflicting start', ([c, row]) => [c, { ...c, start: c.start + 1 }, row]],
  ['duplicate presentation with conflicting input', ([c, row]) => [c, row, { ...row, inputId: 'elsewhere' }]],
  ['request revision as cut', ([c, row]) => [c, row].map((r, i) => ({ ...r,
    step: i === 0 ? c.step + 1 : r.step, activeContext: { ...r.activeContext, step: c.step + 1 } }))],
  ['request revision as coverage', xs => xs.map(r => ({ ...r, activeContext: { ...r.activeContext, throughRevision: 3 } }))],
  ['duplicate presentation', ([c, row]) => [c, row, row]],
  ['rejected cut', ([c, row]) => [{ ...c, status: 'failed' }, row]],
  ['mismatched owner', ([c, row]) => [{ ...c, inputId: 'other' }, row]],
  ['mismatched epoch', ([c, row]) => [c, { ...row, activeContext: { ...row.activeContext, epoch: 2 } }]],
  ['different coverage', ([c, row]) => [c, { ...row, activeContext: { ...row.activeContext, throughRevision: 3 } }]],
  ['invalid coverage', xs => xs.map(r => ({ ...r, activeContext: { ...r.activeContext, throughRevision: 10 } }))],
  ['no epoch', xs => xs.map(r => ({ ...r, activeContext: { ...r.activeContext, epoch: 0 } }))],
  ['same-step reduction', ([c, row]) => [c, { ...row, activeContext: { ...row.activeContext, step: row.step } }]],
  ['retry', ([c, row]) => [c, { ...row, contextRetry: 1 }]],
  ['retried view', xs => xs.map(r => ({ ...r, activeContext: { ...r.activeContext, contextRetry: 1 } }))],
  ['cancelled', ([c, row]) => [c, { ...row, status: 'stopped' }]],
  ['unconfirmed', ([c, row]) => [c, { ...row, inputMeter: { ...row.inputMeter, unconfirmed: true } }]],
  ['wrong outcome', ([c, row]) => [c, { ...row, inputMeter: { outcome: 'tools', attempts: 1 } }]],
  ['extra attempt', ([c, row]) => [c, { ...row, inputMeter: { outcome: 'end', attempts: 2 } }]],
])('does not consume steering under a detached projection with %s', async (_case, mutate) => {
  const sample = carriedReports()
  const outcome = await deliveryPaths({ ...sample, rows: mutate(sample.rows) })
  expect(outcome).toEqual({ cold: [], handled: [], inline: [...sample.ids, notice.inputId] })
})

it.each([{ textOverride: 'not the same report' }, { fromHuman: true }, { seen: false }])(
  'requires the host completion identity and entire applied body after a cut (%o)', async options => {
    const sample = carriedReports(options)
    expect(await deliveryPaths(sample)).toEqual({ cold: [], handled: [], inline: [...sample.ids, notice.inputId] })
  },
)

it('distinguishes a superseded route from a witnessed delivery after a cut', async () => {
  const sample = carriedReports({ otherBinding: true })
  // A cold reopen must not re-route this stale input, but must not present
  // it as already read by this lead either.
  const { inputs } = openTextEventHistory(sample.log)
  expect(supersededTeamNotice(inputs[1], inputs)).toBe(true)
  const result = await deliveryPaths(sample)
  expect(result.handled).toEqual([])
  expect(result.cold).toEqual(sample.ids)
  const closed = journal([...sample.facts, { type: 'input/cancelled', inputId: sample.ids[0] }])()
  const display = await retiredTeamReports(openTextEventHistory(closed), root, teamId).read({ read: async () => sample.rows })
  expect(display.get(sample.ids[0])?.parent).toBeUndefined()
})

it('retires only the arrivals with their own post-cut model presentation', async () => {
  const sample = carriedReports({ count: 5 })
  const rows = sample.rows.filter((_, i) => i !== 3)
  const keep = sample.ids[2]
  const read = sample.ids.filter(id => id !== keep)
  expect(await deliveryPaths({ ...sample, rows })).toEqual({ cold: read, handled: read, inline: [keep, notice.inputId] })
})

it('a real detached reset before five arrivals does not start five more model turns', async () => {
  const log = journal([])(), live = createTeamPresentationIndex()
  const readings = [], messages = [], lead = 'primary'
  const arrivals = Array.from({ length: 5 }, (_, i) => ({ ...notice, inputId: 'teammate:' + id('turn-' + i),
    text: JSON.stringify({ status: 'completed', answer: 'Verified sample ' + i }) }))
  const read = { effect: 'read', definition: { name: 'sample', description: 'in memory',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
    async execute() { return { content: messages.length === 1 ? 'x'.repeat(24000) : 'short' } } }
  const model = presentModel({
    activeContextReset: 'request-scope', generate() { throw Error('unexpected dispatch') },
    async prepare(req) {
      const bytes = Buffer.byteLength(JSON.stringify(req.messages))
      return { measurement: { coverage: 'complete', bodyBytes: bytes, estimatedInputTokens: Math.ceil(bytes / 4),
        inputCeilingTokens: 3500 }, async generate(emit) {
        messages.push(req.messages)
        if (req.inputId !== lead) { emit('Unnecessary wake'); return { type: 'end' } }
        const index = messages.length - 2
        if (index === arrivals.length) { emit('Finished'); return { type: 'end' } }
        if (index >= 0) {
          const item = arrivals[index]
          await session.submit(item.inputId, item.text, { origin: item.origin })
        }
        return { type: 'tools', calls: [{ id: 'sample-' + messages.length, name: 'sample', argumentsJson: '{}' }] }
      } }
    },
  }, { record: row => readings.push(row) }, undefined, live.observe,
    () => ({ attempts: 1, outcome: messages.length < 7 ? 'tools' : 'end' }))
  const session = await openTextSession(commitLogJournal(log), model, {
    tools: [read], openActiveTurnWindow, maxRequestBytes: 14000,
    inlineHostInputs: (active, notices) => inlineTeamInputs(log, root, teamId, active, notices, live),
    handledHostInput: q => handledTeamNotice(log, root, teamId, q, 0, live),
  })
  try {
    await session.submit(lead, 'Summarize.', { origin: { kind: 'human' } })
    expect((await session.settled(lead)).status).toBe('completed')
    const replies = await Promise.all(arrivals.map(a => session.settled(a.inputId)))
    expect(readings[1].activeContext).toMatchObject({ mode: 'detached', step: readings[1].step })
    for (const [i, a] of arrivals.entries()) {
      expect(readings[i + 2].activeContext).toEqual(readings[1].activeContext)
      expect(messages[i + 2].at(-1)).toMatchObject({ role: 'user', content: a.text })
    }
    const { inputs, steering } = openTextEventHistory(log)
    expect(steering.filter(item => item.status === 'applied')).toHaveLength(5)
    expect(replies.map(r => r.status)).toEqual(Array(5).fill('cancelled'))
    expect(inputs.filter(i => i.start)).toHaveLength(1)
    expect(messages).toHaveLength(7)
    // Cold restore between lead completion and any mailbox cancellations.
    const prefix = log.records().slice(1).map(r => r.ops[0].patch.neoTextFact)
    const atEnd = prefix.findIndex(r => r.type === 'turn/end' && r.inputId === lead)
    expect(atEnd).toBeGreaterThan(0)
    const restored = journal(prefix.slice(0, atEnd + 1))()
    const cold = await settledTeamNoticeIds(restored, root, teamId, { read: () => readings })
    expect(cold).toEqual(arrivals.map(a => a.inputId))
  } finally { await session.close() }
})
