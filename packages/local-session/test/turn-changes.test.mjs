import { expect, test, vi } from 'vitest'
import { toolContextJournalHeader } from '@ih-neo/commit-log-journal'
import { proposalBinding, proposalOperationId } from '@ih-neo/git-workspace'
import { openToolResultPages } from '@ih-neo/history-context'
import { turnChanges } from '../src/turn-changes.mjs'

const sessionId = 'synthetic-turn-review'
const birth = 'a'.repeat(64)
const base = '1'.repeat(40)
const first = '2'.repeat(40)
const second = '3'.repeat(40)
const version = '4'.repeat(64)
const path = 'src/value.ts'
const binding = proposalBinding({
  kind: 'git-proposal-v1',
  repositoryId: 'b'.repeat(64),
  ref: 'refs/ih-neo/proposals/11111111-1111-4111-8111-111111111111',
  base,
})
const rename = { id: 'c'.repeat(64), digest: 'd'.repeat(64), revision: base }
const publication = {
  id: rename.id,
  digest: rename.digest,
  status: 'published',
  base,
  revision: first,
  operation: proposalOperationId(binding, {
    sessionId,
    inputId: 'symbol-rename/' + rename.id,
    start: 1,
    request: 1,
    callId: 'publish',
  }),
}
const edit = { path, revision: first, version: '5'.repeat(40), oldText: '1', newText: '2' }
const patch = { revision: base, input: '*** Begin Patch\n*** Add File: a.txt\n+one\n*** End Patch' }
const call = (id, name, args) => ({ id, name, argumentsJson: JSON.stringify(args) })
const renameCall = call('publish', 'apply_symbol_rename', rename)

// Use the real journal decoder and replay. Only the proposal's Git reads are stand-ins.
function journal(tip = first) {
  const signal = new AbortController().signal
  const records = [{ seq: 1, digest: birth, entries: [], ops: [{ kind: 'header' }] }]
  const log = {
    sessionId,
    open: true,
    header: () => ({ ...toolContextJournalHeader(sessionId), proposal: binding }),
    records: () => records,
  }
  function append(fact) {
    const revision = records.length
    const ops = [{ kind: 'meta', patch: { neoTextFact: fact } }]
    records.push({ seq: revision + 1, digest: revision.toString(16).padStart(64, '0'), entries: [], ops })
    return revision
  }
  const reviewTurn = vi.fn(async ({ steps, path }) => {
    const summary = { source: 'proposal', revision: steps.at(-1).revision, version }
    return path ? { ...summary, path, diff: '+two' } : { ...summary, statistics: { files: 1 } }
  })
  const review = turnChanges(async (id, write, suppliedSignal, read) => {
    expect(id).toBe(sessionId)
    expect(write).toBe(false)
    expect(suppliedSignal).toBe(signal)
    return read({ reviewTurn, status: async () => ({ revision: tip }) }, log)
  })
  function begin(inputId = 'edit') {
    append({ type: 'input/admitted', inputId, text: 'Update the value.' })
    const start = append({ type: 'turn/start', inputId })
    const turn = { inputId, start }
    return {
      ...turn,
      batch(...calls) {
        const request = append({ type: 'tool/request', ...turn, text: '', calls })
        return {
          operation: (callId) => proposalOperationId(binding, { sessionId, ...turn, request, callId }),
          result(callId, receipt, fields = {}) {
            const content = JSON.stringify(receipt)
            return append({ type: 'tool/result', ...turn, request, callId, content, ...fields })
          },
        }
      },
      end: (terminal = { type: 'turn/end', answer: '' }) => append({ ...turn, ...terminal }),
      read: async (options = {}, live = false) =>
        review({ sessionId, birth, ...turn, ...options }, live, signal),
    }
  }
  return { begin, reviewTurn, signal }
}

function expectSteps(log, ...steps) {
  expect(log.reviewTurn).toHaveBeenCalledTimes(1)
  expect(log.reviewTurn).toHaveBeenCalledWith({ steps, path: undefined, version: undefined }, log.signal)
}

function recordRename(turn, fields) {
  turn.batch(renameCall).result(renameCall.id, { ...publication, ...fields })
}

function recordEdit(turn) {
  const batch = turn.batch(call('replace', 'edit_file', edit))
  const operation = batch.operation('replace')
  batch.result('replace', { ref: binding.ref, path, revision: second, operation })
  return { parent: first, revision: second, operation }
}

test('matches each result by call ID and skips reads, lookalikes and errors', async () => {
  const log = journal(second)
  const turn = log.begin()
  const create = { path, revision: base, content: 'export const value = 1' }
  const batch = turn.batch(
    call('read', 'read_file', { path, revision: base }),
    call('alias', 'custom_create_file', create),
    call('check', 'check_symbol_rename', rename),
    call('failed', 'create_file', create),
    call('write', 'create_file', create),
  )
  const receipt = (id) => ({ path, ref: binding.ref, revision: first, operation: batch.operation(id) })
  batch.result('read', receipt('read'))
  batch.result('alias', receipt('alias'))
  batch.result('check', publication)
  batch.result('failed', receipt('failed'), { errorCode: 'STALE_PROPOSAL' })
  batch.result('write', receipt('write'))
  const next = recordEdit(turn)
  turn.end()

  await expect(turn.read()).resolves.toMatchObject({ parent: base, revision: second, canRewind: true })
  expectSteps(log, { parent: base, revision: first, operation: batch.operation('write') }, next)
})

test.each([
  ['another call', (batch) => ({ operation: batch.operation('other') })],
  ['another proposal', () => ({ ref: binding.ref.replace('11111111-', '22222222-') })],
  ['another path', () => ({ path: 'src/other.ts' })],
])('refuses an edit receipt for %s before reviewing Git objects', async (_, mismatch) => {
  const log = journal(second)
  const turn = log.begin()
  const batch = turn.batch(call('edit', 'edit_file', edit))
  const receipt = { ref: binding.ref, path, revision: second, operation: batch.operation('edit') }
  batch.result('edit', { ...receipt, ...mismatch(batch) })
  turn.end()
  await expect(turn.read()).rejects.toMatchObject({ code: 'TURN_REVIEW_UNCONFIRMED' })
  expect(log.reviewTurn).not.toHaveBeenCalled()
})

test('a legacy rename without created has no provable range for summary or detail', async () => {
  const log = journal()
  const turn = log.begin()
  recordRename(turn)
  turn.end()
  await expect(turn.read()).resolves.toStrictEqual({ partial: true, canRewind: false })
  await expect(turn.read({ path, version })).rejects.toMatchObject({ code: 'TURN_REVIEW_UNCONFIRMED' })
  expect(log.reviewTurn).not.toHaveBeenCalled()
})

test('a later proven edit at the tip cannot restore rewind eligibility after a legacy rename', async () => {
  const log = journal(second)
  const turn = log.begin()
  recordRename(turn)
  const step = recordEdit(turn)
  turn.end()
  await expect(turn.read()).resolves.toMatchObject({
    parent: first,
    revision: second,
    partial: true,
    canRewind: false,
  })
  expectSteps(log, step)
  await expect(turn.read({ path, version })).resolves.toMatchObject({ path, version, diff: '+two' })
  expect(log.reviewTurn).toHaveBeenLastCalledWith({ steps: [step], path, version }, log.signal)
})

test('a second turn replaying the same preview and call ID cannot claim the first publication', async () => {
  const log = journal()
  const original = log.begin('original')
  recordRename(original, { created: true })
  original.end()
  const replay = log.begin('replay')
  recordRename(replay, { created: false })
  replay.end()

  await expect(replay.read()).resolves.toBeNull()
  expect(log.reviewTurn).not.toHaveBeenCalled()
  await expect(original.read()).resolves.toMatchObject({ parent: base, revision: first, canRewind: true })
  expectSteps(log, { parent: base, revision: first, operation: publication.operation })
})

test.each([
  ['status', () => ({ status: 'stale' })],
  ['preview ID', () => ({ id: 'f'.repeat(64) })],
  ['preview digest', () => ({ digest: 'e'.repeat(64) })],
  ['base revision', () => ({ base: second })],
  ['publication operation', (batch) => ({ operation: batch.operation(renameCall.id) })],
])('rejects a newly claimed rename with a mismatched %s', async (_, mismatch) => {
  const log = journal()
  const turn = log.begin()
  const batch = turn.batch(renameCall)
  batch.result(renameCall.id, { ...publication, created: true, ...mismatch(batch) })
  turn.end()
  await expect(turn.read()).rejects.toMatchObject({ code: 'TURN_REVIEW_UNCONFIRMED' })
  expect(log.reviewTurn).not.toHaveBeenCalled()
})

test.each([
  { type: 'turn/end', answer: '' },
  { type: 'turn/failed', code: 'MODEL_FAILED' },
  { type: 'turn/stopped' },
  { type: 'turn/interrupted' },
])('$type without an answer still exposes only confirmed edits', async (terminal) => {
  const log = journal(second)
  const turn = log.begin()
  recordRename(turn, { created: false })
  const step = recordEdit(turn)
  if (terminal.type !== 'turn/end') turn.batch(call('pending', 'apply_patch', { ...patch, revision: second }))
  turn.end(terminal)
  await expect(turn.read()).resolves.toMatchObject({ parent: first, revision: second, canRewind: true })
  expectSteps(log, step)
})

test('a live turn exposes committed edits only to a live query and disables rewind', async () => {
  const log = journal(second)
  const turn = log.begin()
  const step = recordEdit(turn)
  turn.batch(call('pending', 'apply_patch', { ...patch, revision: second }))
  await expect(turn.read()).rejects.toMatchObject({ code: 'INVALID_TURN_REVIEW_REQUEST' })
  await expect(turn.read({}, true)).resolves.toMatchObject({
    parent: first,
    revision: second,
    canRewind: false,
  })
  expectSteps(log, step)
})

test.each([
  ['another journal', { birth: 'f'.repeat(64) }],
  ['another input', { inputId: 'other' }],
  ['a tool request as the start', { start: 3 }],
  ['a caller-supplied range', { parent: base, revision: second }],
])('rejects a turn selected with %s', async (_, options) => {
  const log = journal(second)
  const turn = log.begin()
  recordEdit(turn)
  turn.end()
  await expect(turn.read(options)).rejects.toMatchObject({ code: 'INVALID_TURN_REVIEW_REQUEST' })
  expect(log.reviewTurn).not.toHaveBeenCalled()
})

test('only the original patch receipt proves the edit when the model receives a page', async () => {
  const log = journal()
  const turn = log.begin()
  const changes = Array.from({ length: 256 }, (_, i) => ({
    kind: 'create',
    path: 'generated/example-' + i + '.txt',
    after: { version: '6'.repeat(40), mode: '100644', bytes: 4 },
  }))
  const lines = changes.map(({ path }) => '*** Add File: ' + path + '\n+one')
  const input = ['*** Begin Patch', ...lines, '*** End Patch'].join('\n')
  const request = call('patch', 'apply_patch', { revision: base, input })
  const batch = turn.batch(request)
  const operation = batch.operation('patch')
  const receipt = { changes, parent: base, revision: first, ref: binding.ref, operation }
  const modelContext = JSON.stringify({ revision: second, operation: batch.operation('other') })
  const revision = batch.result('patch', receipt, { modelContext })
  const pages = openToolResultPages({
    sessionId,
    inputId: turn.inputId,
    start: turn.start,
    signal: log.signal,
    isActive: () => true,
  })
  const excerpt = pages.present(revision, 'apply_patch', { content: JSON.stringify(receipt), modelContext })
  const page = JSON.parse(excerpt)
  expect(page).toMatchObject({ excerpt: true, reader: 'read_tool_result' })
  expect(excerpt).not.toContain(operation)
  turn.end()

  const pageOnly = log.begin('page-only')
  pageOnly.batch(request).result('patch', page)
  pageOnly.end()
  await expect(pageOnly.read()).rejects.toMatchObject({ code: 'TURN_REVIEW_UNCONFIRMED' })
  expect(log.reviewTurn).not.toHaveBeenCalled()
  await expect(turn.read()).resolves.toMatchObject({ parent: base, revision: first, canRewind: true })
  expectSteps(log, { parent: base, revision: first, operation })
})

test('model context cannot repair a patch receipt for the wrong parent', async () => {
  const log = journal()
  const turn = log.begin()
  const batch = turn.batch(call('patch', 'apply_patch', patch))
  const proof = { parent: base, revision: first, ref: binding.ref, operation: batch.operation('patch') }
  batch.result('patch', { ...proof, parent: second }, { modelContext: JSON.stringify(proof) })
  turn.end()
  await expect(turn.read()).rejects.toMatchObject({ code: 'TURN_REVIEW_UNCONFIRMED' })
  expect(log.reviewTurn).not.toHaveBeenCalled()
})
