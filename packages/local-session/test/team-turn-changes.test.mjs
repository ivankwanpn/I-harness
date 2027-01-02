import { createHash } from 'node:crypto'
import { expect, test, vi } from 'vitest'
import { openTextEventHistory, turnOriginJournalHeader } from '@ih-neo/commit-log-journal'
import { isTeammateTranscript } from '../src/index.mjs'
import { teammateChildSessionId } from '../src/teammates-actor-host.mjs'
import { turnChanges } from '../src/turn-changes.mjs'

const root = { sessionId: 'workspace-team-review', birth: 'a'.repeat(64) }
const version = 'b'.repeat(64)
const signal = new AbortController().signal

// Replay real request/result pairs rather than supplying preselected operations.
function transcript(sessionId, origin) {
  const header = { ...turnOriginJournalHeader(sessionId), workspaceEdits: true }
  const records = [{ seq: 1, digest: root.birth, entries: [], ops: [{ kind: 'header', value: header }] }]
  const log = {
    sessionId, open: true, header: () => header, records: () => records,
    history: () => openTextEventHistory(log),
  }
  function append(neoTextFact) {
    const i = records.length
    records.push({ seq: i + 1, digest: i.toString(16).padStart(64, '0'), entries: [],
      ops: [{ kind: 'meta', patch: { neoTextFact } }] })
    return i
  }
  function begin(inputId, text) {
    append({ type: 'input/admitted', inputId, text, origin })
    const turn = { inputId, start: append({ type: 'turn/start', inputId }) }
    function record(name, args, receipt, fields = {}) {
      const callId = 'call-' + records.length
      const calls = [{ id: callId, name, argumentsJson: JSON.stringify(args) }]
      const request = append({ type: 'tool/request', ...turn, text: '', calls })
      if (receipt !== undefined) append({ type: 'tool/result', ...turn, request, callId,
        content: JSON.stringify(receipt), ...fields })
    }
    return {
      turn, record,
      create: path => record('create_workspace_file', { path, content: 'one' }, { path, version }),
      edit: path => record('edit_workspace_file', { path, version, oldText: 'one', newText: 'two' },
        { path, version: 'c'.repeat(64) }),
      end: () => append({ type: 'turn/end', ...turn, answer: 'Finished.' }),
      interrupt: () => append({ type: 'turn/interrupted', ...turn }),
    }
  }
  return { log, begin }
}

function fixture() {
  const parent = transcript(root.sessionId, { kind: 'human' })
  const lead = parent.begin('lead', 'Work together.')
  const children = new Map()
  const activityGeneration = vi.fn(async id => children.get(id))
  const withLog = async (id, signal, fn) => fn(parent.log)
  const restores = { completed: vi.fn(async () => new Set()) }
  const review = turnChanges(undefined, {}, withLog, restores, { activityGeneration, isTeammateTranscript })
  const direct = turnChanges(undefined, {}, withLog, restores)
  function assign(id) {
    const member = { id, parentId: root.sessionId, isRoot: false }
    const prompt = 'Work ' + id
    lead.record('subagent', { prompt }, { accepted: true, member })
    const child = transcript(teammateChildSessionId(root, id), { kind: 'host', purpose: 'teammate' })
    children.set(child.log.sessionId, child.log)
    return { ...child, ...child.begin('initial-' + id, prompt), member }
  }
  return {
    lead, assign, parent, activityGeneration, restores,
    read: (options = {}, live = false) => review({ ...root, ...lead.turn, ...options }, live, signal),
    direct: () => direct({ ...root, ...lead.turn }, false, signal),
  }
}

function program(turn, path, effect = 'write') {
  const code = 'await tools.create_workspace_file(args)'
  turn.record('run_code', { code }, {
    type: 'ptc/run', version: 1, runId: 'program', scriptBytes: Buffer.byteLength(code),
    scriptDigest: 'sha256:' + createHash('sha256').update(code).digest('hex'),
    calls: [{ callId: 'nested', tool: 'create_workspace_file', effect, args: { path, content: '' },
      status: 'settled', dispatched: true, handlerInvoked: true, started: true, ignoredSettlement: false,
      outcome: { kind: 'success', value: { path, version } } }],
    value: { path: 'guest-output', version },
  })
}

test('deduplicates direct, child and broker writes without expanding the direct review or restore set', async () => {
  const f = fixture()
  f.lead.create('shared')
  const a = f.assign('alpha')
  a.edit('shared')
  a.create('extra')
  a.end()
  const b = f.assign('beta')
  b.edit('extra')
  program(b, 'nested')
  b.record('create_workspace_file', { path: 'denied', content: '' }, { path: 'denied', version }, { errorCode: 'FILE_EXISTS' })
  b.record('read_file', { path: 'read' }, { path: 'read', version })
  b.end()
  expect(await f.read({}, true)).not.toHaveProperty('teamEdits')
  expect(f.activityGeneration).not.toHaveBeenCalled()
  f.lead.end()
  const direct = await f.direct()
  const summary = await f.read()
  expect(summary).toEqual({ ...direct, teamEdits: { total: 3, direct: 1, additional: 2 } })
  expect(summary.files).toMatchObject([{ path: 'shared', restore: 'preview' }])
  expect(f.activityGeneration).toHaveBeenCalledWith(a.log.sessionId, signal)
  f.activityGeneration.mockClear()
  const detail = await f.read({ path: 'shared', version: summary.version })
  expect(detail.diff).toContain('one')
  expect(detail.diff).not.toContain('two')
  expect(detail).not.toHaveProperty('teamEdits')
  await expect(f.read({ path: 'extra', version: summary.version })).rejects.toMatchObject({ code: 'REVIEW_CHANGED' })
  expect(f.activityGeneration).not.toHaveBeenCalled()
})

test('a follow-up counts only the assigned message, not the first or latest child turn; no undo without direct files', async () => {
  const f = fixture()
  const a = f.assign('alpha')
  a.create('previous')
  a.end()
  f.lead.end()
  const lead = f.parent.begin('follow-up', 'Continue.')
  lead.record('send_message', { target: a.member.id, message: 'Next' },
    { accepted: true, target: a.member, messageId: 'assigned' })
  lead.end()
  for (const id of ['assigned', 'unrelated']) {
    const child = a.begin(id, 'Next')
    child.create(id)
    if (id === 'assigned') child.create('second')
    child.end()
  }
  const summary = await f.read(lead.turn)
  expect(summary).toEqual({ source: 'workspace', version: expect.stringMatching(/^[a-f0-9]{64}$/),
    teamEdits: { total: 2, direct: 0, additional: 2 }, files: [], canRewind: false,
    statistics: { files: 0, insertions: 0, deletions: 0, binary: 0 } })
  expect(f.restores.completed).not.toHaveBeenCalled()
  await expect(f.read({ ...lead.turn, path: 'assigned', version: summary.version }))
    .rejects.toMatchObject({ code: 'TURN_REVIEW_UNCONFIRMED' })
})

test('a versionless direct receipt remains reviewable but cannot attest a total or enable undo', async () => {
  const f = fixture()
  f.lead.record('create_workspace_file', { path: 'legacy', content: 'one' }, { path: 'legacy' })
  const child = f.assign('alpha')
  child.create('verified')
  child.end()
  f.lead.end()
  const summary = await f.read()
  expect(summary).toEqual(await f.direct())
  expect(summary.files[0]).not.toHaveProperty('restore')
  expect((await f.read({ path: 'legacy', version: summary.version })).diff).toContain('one')
})

test('uses workspace path identity (case insensitive on Windows) even when every team edit overlaps', async () => {
  const f = fixture()
  f.lead.create('src/file')
  const a = f.assign('alpha')
  a.edit('src/file')
  a.edit('SRC/FILE')
  a.end()
  f.lead.end()
  const additional = process.platform === 'win32' ? 0 : 1
  expect((await f.read()).teamEdits).toEqual({ total: 1 + additional, direct: 1, additional })
})

test.each(['pending child', 'wrong birth', 'unavailable', 'pending write', 'missing version', 'wrong path', 'non-write slot'])(
  'omits incomplete team evidence (%s) and preserves direct review', async mode => {
    const f = fixture()
    f.lead.create('direct')
    const child = f.assign('alpha')
    child.create('verified')
    const args = { path: 'other', content: '' }
    if (mode === 'missing version') child.record('create_workspace_file', args, { path: args.path })
    if (mode === 'wrong path') child.record('create_workspace_file', args, { path: 'different', version })
    if (mode === 'non-write slot') program(child, args.path, 'read')
    if (mode === 'pending write') {
      child.record('create_workspace_file', args)
      child.interrupt()
    } else if (mode !== 'pending child') child.end()
    if (mode === 'wrong birth') f.activityGeneration.mockResolvedValue({ ...child.log,
      sessionId: teammateChildSessionId({ ...root, birth: 'f'.repeat(64) }, child.member.id) })
    if (mode === 'unavailable') f.activityGeneration.mockRejectedValue(new Error('unavailable'))
    f.lead.end()
    expect(await f.read()).toEqual(await f.direct())
  },
)

test('a roster, a failed write and a teammate answer are not successful edit receipts', async () => {
  const f = fixture()
  const child = f.assign('alpha')
  child.record('create_workspace_file', { path: 'failed', content: '' }, { error: 'denied' }, { errorCode: 'FILE_EXISTS' })
  child.end()
  f.lead.record('wait_agent', {}, { agents: [{ ...child.member,
    lastReceipt: { turnId: child.turn.inputId, summary: 'created many files' } }] })
  f.lead.end()
  await expect(f.read()).resolves.toBeNull()
})
