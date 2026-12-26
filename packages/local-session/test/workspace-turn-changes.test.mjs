import { expect, test, vi } from 'vitest'
import { toolContextJournalHeader } from '@ih-neo/commit-log-journal'
import { turnChanges } from '../src/turn-changes.mjs'
import { workspaceFileChange } from '../src/workspace-turn-changes.mjs'

const sessionId = 'synthetic-workspace-review'
const birth = 'a'.repeat(64)
const signal = new AbortController().signal
const target = 'src/value.ts'
const call = (id, name, args) => ({ id, name, argumentsJson: JSON.stringify(args) })

function journal(header = {}) {
  const records = [{ seq: 1, digest: birth, entries: [], ops: [{ kind: 'header' }] }]
  const log = {
    sessionId,
    open: true,
    header: () => ({ ...toolContextJournalHeader(sessionId), workspaceEdits: true, ...header }),
    records: () => records,
  }
  function append(fact) {
    const revision = records.length
    records.push({
      seq: revision + 1,
      digest: revision.toString(16).padStart(64, '0'),
      entries: [],
      ops: [{ kind: 'meta', patch: { neoTextFact: fact } }],
    })
    return revision
  }
  const proposalReview = vi.fn(async () => ({ statistics: { files: 1 } }))
  const withProposal = vi.fn(async (id, write, supplied, read) => {
    expect(id).toBe(sessionId)
    expect(write).toBe(false)
    expect(supplied).toBe(signal)
    return read({ reviewTurn: proposalReview, status: async () => ({ revision: 'f'.repeat(40) }) }, log)
  })
  const withLog = vi.fn(async (id, supplied, fn) => {
    expect(id).toBe(sessionId)
    expect(supplied).toBe(signal)
    return fn(log)
  })
  const review = turnChanges(withProposal, {}, withLog)
  function begin(inputId = 'edit') {
    append({ type: 'input/admitted', inputId, text: 'Update files.' })
    const start = append({ type: 'turn/start', inputId })
    const turn = { inputId, start }
    return {
      ...turn,
      batch(...calls) {
        const request = append({ type: 'tool/request', ...turn, text: '', calls })
        return {
          result(callId, receipt, fields = {}) {
            return append({
              type: 'tool/result',
              ...turn,
              request,
              callId,
              content: JSON.stringify(receipt),
              ...fields,
            })
          },
        }
      },
      end(terminal = { type: 'turn/end', answer: '' }) {
        return append({ ...turn, ...terminal })
      },
      read: async (options = {}, live = false) =>
        review({ sessionId, birth, ...turn, ...options }, live, signal),
    }
  }
  return { begin, log, withProposal, proposalReview }
}

test('summarizes create and edit receipts of one turn and renders the edit detail', async () => {
  const j = journal()
  const turn = j.begin()
  const batch = turn.batch(
    call('create', 'create_workspace_file', { path: 'docs/a.md', content: 'one\ntwo\n' }),
    call('edit', 'edit_workspace_file', {
      path: target,
      version: 'v1',
      oldText: 'a\nb\nc',
      newText: 'a\nx\nc',
    }),
  )
  batch.result('create', { path: 'docs/a.md', version: 'v2', totalBytes: 8 })
  batch.result('edit', { path: target, version: 'v3', totalBytes: 5 })
  turn.end()

  const summary = await turn.read()
  expect(summary).toMatchObject({
    source: 'workspace',
    statistics: { files: 2, insertions: 3, deletions: 1, binary: 0 },
    canRewind: false,
  })
  expect(summary.version).toMatch(/^[a-f0-9]{64}$/)
  expect(summary.files).toEqual([
    { path: 'docs/a.md', status: 'A', insertions: 2, deletions: 0 },
    { path: target, status: 'M', insertions: 1, deletions: 1 },
  ])
  const detail = await turn.read({ path: target, version: summary.version })
  expect(detail).toEqual({
    version: summary.version,
    path: target,
    diff: ['@@ -1,3 +1,3 @@', ' a', '-b', '+x', ' c'].join('\n') + '\n',
  })
  expect(j.withProposal).not.toHaveBeenCalled()
})

test('combines several edits of the same file in call order', async () => {
  const j = journal()
  const turn = j.begin()
  const batch = turn.batch(
    call('first', 'edit_workspace_file', {
      path: target,
      version: 'v1',
      oldText: 'a\nb\nc',
      newText: 'a\nB\nc',
    }),
    call('second', 'edit_workspace_file', { path: target, version: 'v2', oldText: 'x\ny', newText: 'x\ny\nz' }),
  )
  batch.result('first', { path: target, version: 'v2', totalBytes: 3 })
  batch.result('second', { path: target, version: 'v3', totalBytes: 3 })
  turn.end()

  const summary = await turn.read()
  expect(summary.files).toEqual([{ path: target, status: 'M', insertions: 3, deletions: 2 }])
  expect(summary.statistics).toEqual({ files: 1, insertions: 3, deletions: 2, binary: 0 })
  const detail = await turn.read({ path: target, version: summary.version })
  expect(detail.diff).toBe(
    [
      '@@ -1,3 +1,3 @@',
      ' a',
      '-b',
      '+B',
      ' c',
      '@@ -1,2 +1,3 @@',
      ' x',
      '-y',
      '+y␊',
      '+z',
    ].join('\n') + '\n',
  )
})

test('ignores reads, failed writes and other tools, and reports no changes', async () => {
  const j = journal()
  const turn = j.begin()
  const batch = turn.batch(
    call('read', 'read_file', { path: target }),
    call('denied', 'edit_workspace_file', { path: target, version: 'v1', oldText: 'a', newText: 'b' }),
    call('shell', 'run_local_command', { command: 'echo hi' }),
  )
  batch.result('read', { path: target })
  batch.result('denied', { error: 'FILE_CHANGED' }, { errorCode: 'FILE_CHANGED' })
  batch.result('shell', { exitCode: 0 })
  turn.end()

  await expect(turn.read()).resolves.toBeNull()
  await expect(turn.read({ path: target, version: '0'.repeat(64) })).rejects.toMatchObject({
    code: 'TURN_REVIEW_UNCONFIRMED',
  })
})

test('refuses a partial history when the program receipt for an uncertain write cannot be verified', async () => {
  const turn = journal().begin()
  turn.batch(call('program', 'run_code', { code: 'await tools.edit(args)' })).result('program', {
    type: 'ptc/run', version: 1, runId: 'run-1', scriptDigest: 'mismatched', scriptBytes: 0,
    calls: [{
      tool: 'edit_workspace_file', effect: 'write', args: { path: target },
      outcome: { kind: 'error', error: { code: 'tool-error' } }, outcomeUnknown: true,
    }],
  }, { errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN' })
  turn.batch(call('next', 'edit_workspace_file', {
    path: target, version: 'a'.repeat(64), oldText: 'new', newText: 'end',
  })).result('next', { path: target, version: 'b'.repeat(64), totalBytes: 3 })
  turn.end()
  await expect(turn.read()).rejects.toMatchObject({ code: 'TURN_REVIEW_UNCONFIRMED' })
})

test('only accepts a live query while the turn is open', async () => {
  const j = journal()
  const turn = j.begin()
  const batch = turn.batch(
    call('create', 'create_workspace_file', { path: 'docs/a.md', content: 'one\n' }),
  )
  batch.result('create', { path: 'docs/a.md', version: 'v2', totalBytes: 4 })
  await expect(turn.read()).rejects.toMatchObject({ code: 'INVALID_TURN_REVIEW_REQUEST' })
  await expect(turn.read({}, true)).resolves.toMatchObject({
    statistics: { files: 1, insertions: 1, deletions: 0 },
  })
  turn.end()
  await expect(turn.read()).resolves.toMatchObject({ statistics: { files: 1 } })
  await expect(turn.read({}, true)).rejects.toMatchObject({ code: 'INVALID_TURN_REVIEW_REQUEST' })
})

test.each([
  ['another journal', { birth: 'f'.repeat(64) }],
  ['another input', { inputId: 'other' }],
  ['a tool request as the start', { start: 3 }],
  ['a caller-supplied range', { parent: '1'.repeat(40), revision: '2'.repeat(40) }],
])('rejects a turn selected with %s', async (_, options) => {
  const j = journal()
  const turn = j.begin()
  const batch = turn.batch(
    call('create', 'create_workspace_file', { path: 'docs/a.md', content: 'one\n' }),
  )
  batch.result('create', { path: 'docs/a.md', version: 'v2', totalBytes: 4 })
  turn.end()
  await expect(turn.read(options)).rejects.toMatchObject({ code: 'INVALID_TURN_REVIEW_REQUEST' })
})

test('rejects a receipt for another path and a stale detail version', async () => {
  const wrong = journal()
  const wrongTurn = wrong.begin()
  const wrongBatch = wrongTurn.batch(
    call('edit', 'edit_workspace_file', { path: target, version: 'v1', oldText: 'a', newText: 'b' }),
  )
  wrongBatch.result('edit', { path: 'src/other.ts', version: 'v2', totalBytes: 1 })
  wrongTurn.end()
  await expect(wrongTurn.read()).rejects.toMatchObject({ code: 'TURN_REVIEW_UNCONFIRMED' })

  const stale = journal()
  const staleTurn = stale.begin()
  const staleBatch = staleTurn.batch(
    call('edit', 'edit_workspace_file', { path: target, version: 'v1', oldText: 'a', newText: 'b' }),
  )
  staleBatch.result('edit', { path: target, version: 'v2', totalBytes: 1 })
  staleTurn.end()
  const summary = await staleTurn.read()
  await expect(staleTurn.read({ path: target, version: '0'.repeat(64) })).rejects.toMatchObject({
    code: 'REVIEW_CHANGED',
  })
  await expect(staleTurn.read({ path: 'src/other.ts', version: summary.version })).rejects.toMatchObject({
    code: 'REVIEW_CHANGED',
  })
})

test('routes proposal journals to the proposal review and refuses journals without workspace edits', async () => {
  const proposal = journal({ proposal: { ref: 'refs/heads/x', repositoryId: 'b'.repeat(64) } })
  const proposalTurn = proposal.begin()
  proposalTurn.end()
  await proposalTurn.read()

  const none = journal({ workspaceEdits: undefined })
  const plain = none.begin()
  plain.end()
  await expect(plain.read()).rejects.toMatchObject({ code: 'NO_PROPOSAL' })
})

test('uses the recorded receipt line for the hunk position', async () => {
  const j = journal()
  const turn = j.begin()
  const batch = turn.batch(
    call('edit', 'edit_workspace_file', { path: target, version: 'v1', oldText: 'a\nb', newText: 'a\nc' }),
  )
  batch.result('edit', { path: target, version: 'v2', totalBytes: 4, line: 10 })
  turn.end()
  const summary = await turn.read()
  const detail = await turn.read({ path: target, version: summary.version })
  expect(detail.diff).toBe(['@@ -10,2 +10,2 @@', ' a', '-b', '+c'].join('\n') + '\n')
})

test('builds the inline file change from the admitted arguments and the receipt', () => {
  const editChange = workspaceFileChange(
    'edit_workspace_file',
    JSON.stringify({ path: target, version: 'v1', oldText: 'a\nb\nc', newText: 'a\nx\nc' }),
    JSON.stringify({ path: target, version: 'v2', totalBytes: 5, line: 7 }),
  )
  expect(editChange).toEqual({
    path: target,
    status: 'M',
    added: 1,
    deleted: 1,
    hunks: [
      {
        oldStart: 7,
        oldLines: 3,
        newStart: 7,
        newLines: 3,
        lines: [
          { kind: 'context', text: 'a' },
          { kind: 'delete', text: 'b' },
          { kind: 'add', text: 'x' },
          { kind: 'context', text: 'c' },
        ],
      },
    ],
  })
  const createChange = workspaceFileChange(
    'create_workspace_file',
    JSON.stringify({ path: 'docs/new.md', content: 'one\ntwo\n' }),
    JSON.stringify({ path: 'docs/new.md', version: 'v1', totalBytes: 8 }),
  )
  expect(createChange).toMatchObject({
    path: 'docs/new.md',
    status: 'A',
    added: 2,
    deleted: 0,
    hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 2 }],
  })
  expect(workspaceFileChange('read_file', '{}', '{}')).toBeUndefined()
  expect(workspaceFileChange('edit_workspace_file', '{"path":"a"}', '{}')).toBeUndefined()
  expect(
    workspaceFileChange(
      'edit_workspace_file',
      JSON.stringify({ path: target, oldText: 'a', newText: 'b' }),
      JSON.stringify({ path: 'other', version: 'v2' }),
    ),
  ).toBeUndefined()
})

test('bounds the inline change and marks it truncated', () => {
  const content = Array.from({ length: 2300 }, (_, i) => 'line ' + i).join('\n') + '\n'
  const change = workspaceFileChange(
    'create_workspace_file',
    JSON.stringify({ path: 'big.txt', content }),
    JSON.stringify({ path: 'big.txt', version: 'v', totalBytes: content.length }),
  )
  expect(change.added).toBe(2300)
  expect(change.hunks[0].lines).toHaveLength(2000)
  expect(change.truncated).toBe(true)
})

test('counts and marks trailing newline additions and removals', () => {
  const receipt = JSON.stringify({ path: target, version: 'v2', totalBytes: 10 })
  const added = workspaceFileChange(
    'edit_workspace_file',
    JSON.stringify({ path: target, oldText: 'last line', newText: 'last line\n' }),
    receipt,
  )
  expect(added).toEqual({
    path: target,
    status: 'M',
    added: 1,
    deleted: 1,
    hunks: [
      {
        oldStart: 1,
        oldLines: 1,
        newStart: 1,
        newLines: 1,
        lines: [
          { kind: 'delete', text: 'last line' },
          { kind: 'add', text: 'last line', marker: '␊' },
        ],
      },
    ],
  })
  const removed = workspaceFileChange(
    'edit_workspace_file',
    JSON.stringify({ path: target, oldText: 'a\nlast line\n', newText: 'a\nlast line' }),
    receipt,
  )
  expect(removed).toEqual({
    path: target,
    status: 'M',
    added: 1,
    deleted: 1,
    hunks: [
      {
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 2,
        lines: [
          { kind: 'context', text: 'a' },
          { kind: 'delete', text: 'last line', marker: '␊' },
          { kind: 'add', text: 'last line' },
        ],
      },
    ],
  })
})

test('counts and marks CRLF and LF line-ending changes without changing ordinary diffs', () => {
  const receipt = JSON.stringify({ path: target, version: 'v2', totalBytes: 8 })
  const toLf = workspaceFileChange(
    'edit_workspace_file',
    JSON.stringify({ path: target, oldText: 'a\r\nb\r\n', newText: 'a\nb\n' }),
    receipt,
  )
  expect(toLf).toEqual({
    path: target,
    status: 'M',
    added: 2,
    deleted: 2,
    hunks: [
      {
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 2,
        lines: [
          { kind: 'delete', text: 'a', marker: '␍␊' },
          { kind: 'delete', text: 'b', marker: '␍␊' },
          { kind: 'add', text: 'a', marker: '␊' },
          { kind: 'add', text: 'b', marker: '␊' },
        ],
      },
    ],
  })
  const toCrlf = workspaceFileChange(
    'edit_workspace_file',
    JSON.stringify({ path: target, oldText: 'a\nb\n', newText: 'a\r\nb\r\n' }),
    receipt,
  )
  expect(toCrlf).toEqual({
    path: target,
    status: 'M',
    added: 2,
    deleted: 2,
    hunks: [
      {
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 2,
        lines: [
          { kind: 'delete', text: 'a', marker: '␊' },
          { kind: 'delete', text: 'b', marker: '␊' },
          { kind: 'add', text: 'a', marker: '␍␊' },
          { kind: 'add', text: 'b', marker: '␍␊' },
        ],
      },
    ],
  })

  const ordinary = workspaceFileChange(
    'edit_workspace_file',
    JSON.stringify({ path: target, oldText: 'a\r\nb\r\n', newText: 'a\r\nB\r\n' }),
    receipt,
  )
  expect(ordinary).toEqual({
    path: target,
    status: 'M',
    added: 1,
    deleted: 1,
    hunks: [
      {
        oldStart: 1,
        oldLines: 2,
        newStart: 1,
        newLines: 2,
        lines: [
          { kind: 'context', text: 'a' },
          { kind: 'delete', text: 'b' },
          { kind: 'add', text: 'B' },
        ],
      },
    ],
  })
  const mixed = workspaceFileChange(
    'edit_workspace_file',
    JSON.stringify({
      path: target,
      oldText: 'a\r\nb\r\nc\r\n',
      newText: 'a\r\nB\nc\r\n',
    }),
    receipt,
  )
  expect(mixed).toEqual({
    path: target,
    status: 'M',
    added: 1,
    deleted: 1,
    hunks: [
      {
        oldStart: 1,
        oldLines: 3,
        newStart: 1,
        newLines: 3,
        lines: [
          { kind: 'context', text: 'a' },
          { kind: 'delete', text: 'b', marker: '␍␊' },
          { kind: 'add', text: 'B', marker: '␊' },
          { kind: 'context', text: 'c' },
        ],
      },
    ],
  })
  for (const change of [toLf, toCrlf, ordinary, mixed])
    for (const line of change.hunks[0].lines) {
      expect(line.text).not.toMatch(/[␍␊]/)
      if (line.kind === 'context') expect(line.marker).toBeUndefined()
    }
})

test('reports line-ending-only edits in the turn summary and detail', async () => {
  const j = journal()
  const turn = j.begin()
  const batch = turn.batch(
    call('eol', 'edit_workspace_file', {
      path: target,
      oldText: 'a\r\nb\r\n',
      newText: 'a\nb\n',
    }),
  )
  batch.result('eol', { path: target, version: 'v2', totalBytes: 4 })
  turn.end()

  const summary = await turn.read()
  expect(summary.files).toEqual([{ path: target, status: 'M', insertions: 2, deletions: 2 }])
  expect(summary.statistics).toEqual({ files: 1, insertions: 2, deletions: 2, binary: 0 })
  const detail = await turn.read({ path: target, version: summary.version })
  expect(detail.diff).toBe(
    ['@@ -1,2 +1,2 @@', '-a␍␊', '-b␍␊', '+a␊', '+b␊'].join('\n') + '\n',
  )
})

test('summarizes a large edit through the bounded fallback path', async () => {
  const j = journal()
  const turn = j.begin()
  const oldText = Array.from({ length: 2000 }, (_, i) => 'old ' + i).join('\n') + '\n'
  const newText = Array.from({ length: 2000 }, (_, i) => 'new ' + i).join('\n') + '\n'
  const batch = turn.batch(
    call('large', 'edit_workspace_file', { path: target, version: 'v1', oldText, newText }),
  )
  batch.result('large', { path: target, version: 'v2', totalBytes: newText.length })
  turn.end()

  const summary = await turn.read()
  expect(summary.files).toEqual([{ path: target, status: 'M', insertions: 2000, deletions: 2000 }])
  expect(summary.statistics).toEqual({
    files: 1,
    insertions: 2000,
    deletions: 2000,
    binary: 0,
  })
  const detail = await turn.read({ path: target, version: summary.version })
  expect(detail.truncated).toBe(true)
  expect(detail.diff.startsWith('@@ -1,2000 +1,0 @@\n-old 0\n')).toBe(true)
  expect(detail.diff.endsWith('-old 1999\n… (truncated)\n')).toBe(true)
  expect(detail.diff).not.toContain('+new')
})

test('bounds huge unchanged context in turn detail with one middle edit', async () => {
  const j = journal()
  const turn = j.begin()
  const before = 'a\n'.repeat(500000)
  const after = 'a\n'.repeat(499999)
  const oldText = before + 'old\n' + after
  const newText = before + 'new\n' + after
  expect(oldText.length).toBeLessThanOrEqual(2 * 1024 * 1024)
  expect(newText.length).toBeLessThanOrEqual(2 * 1024 * 1024)
  const batch = turn.batch(
    call('middle', 'edit_workspace_file', { path: target, version: 'v1', oldText, newText }),
  )
  batch.result('middle', { path: target, version: 'v2', totalBytes: newText.length })
  turn.end()

  const started = performance.now()
  const summary = await turn.read()
  const detail = await turn.read({ path: target, version: summary.version })
  const elapsed = performance.now() - started

  expect(summary.files).toEqual([{ path: target, status: 'M', insertions: 1, deletions: 1 }])
  expect(summary.statistics).toEqual({ files: 1, insertions: 1, deletions: 1, binary: 0 })
  expect(detail.truncated).toBe(true)
  expect(detail.diff).toBe(
    [
      '@@ -499998,7 +499998,7 @@',
      ' a',
      ' a',
      ' a',
      '-old',
      '+new',
      ' a',
      ' a',
      ' a',
      '… (truncated)',
    ].join('\n') + '\n',
  )
  expect(elapsed).toBeLessThan(2000)
})

test('handles a 130k-line fallback in turn summary and detail without argument spread errors', async () => {
  const j = journal()
  const turn = j.begin()
  const oldText = 'a\n'.repeat(130000)
  const newText = 'b\n'
  const batch = turn.batch(
    call('fallback', 'edit_workspace_file', { path: target, version: 'v1', oldText, newText }),
  )
  batch.result('fallback', { path: target, version: 'v2', totalBytes: newText.length })
  turn.end()

  const started = performance.now()
  const summary = await turn.read()
  const detail = await turn.read({ path: target, version: summary.version })
  const elapsed = performance.now() - started

  expect(summary.files).toEqual([{ path: target, status: 'M', insertions: 1, deletions: 130000 }])
  expect(detail.truncated).toBe(true)
  expect(detail.diff.startsWith('@@ -1,2000 +1,0 @@\n-a\n-a\n')).toBe(true)
  expect(detail.diff.endsWith('-a\n… (truncated)\n')).toBe(true)
  expect(elapsed).toBeLessThan(2000)
})
