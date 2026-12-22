import { mkdtempDisposable, readFile, realpath, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { turnOriginJournalHeader } from '@ih-neo/commit-log-journal'
import { workspaceEditTools, workspaceReadTool } from '@ih-neo/workspace-tools'
import { reviewedWorkspaceFile } from '../src/reviewed-workspace-file.mjs'

const sessionId = 'invoice-review'
const turn = { inputId: 'human', start: 2 }
const ctx = { sessionId, ...turn, request: 5, callId: 'edit', signal: new AbortController().signal }
const filename = 'invoice.txt'
function journal(receipt, { name = 'read_file', file = filename, errorCode } = {}) {
  const request = (id, tool, args) => ({
    type: 'tool/request', ...turn, text: '',
    calls: [{ id, name: tool, argumentsJson: JSON.stringify(args) }],
  })
  const facts = [
    { type: 'input/admitted', inputId: turn.inputId, text: 'Check tax' },
    { type: 'turn/start', inputId: turn.inputId },
    request('read', name, { path: file }),
    { type: 'tool/result', ...turn, request: 3, callId: 'read', content: JSON.stringify(receipt),
      ...(errorCode && { errorCode }) },
    request(ctx.callId, 'edit_workspace_file', { path: filename, version: receipt.version, oldText: 'tax', newText: 'Tax' }),
  ]
  return {
    sessionId, open: true,
    header: () => ({ ...turnOriginJournalHeader(sessionId), workspaceEdits: true }),
    records: () => [
      { seq: 1, digest: 'a'.repeat(64), entries: [], ops: [{ kind: 'header' }] },
      ...facts.map((fact, i) => ({
        seq: i + 2, digest: String(i + 1).repeat(64), entries: [],
        ops: [{ kind: 'meta', patch: { neoTextFact: fact } }],
      })),
    ],
  }
}

it.each([false, true])('shows a save before approval from the matching committed read (partial page %s)', async partial => {
  const temp = await mkdtempDisposable(path.join(tmpdir(), 'neo-review-'))
  try {
    const workspace = await realpath(temp.path)
    const file = path.join(workspace, filename)
    const info = await stat(workspace, { bigint: true })
    const before = '// external note\namount = 100\ntax\nunrelated-private-marker\n'
    await writeFile(file, before)
    const read = await workspaceReadTool(workspace, info)
    const receipt = JSON.parse((await read.execute({ path: filename, ...(partial && { maxBytes: 32 }) }, ctx)).content)
    const log = journal(receipt)
    const edit = workspaceEditTools(workspace, info, (file, version, context) =>
      reviewedWorkspaceFile(log, file, version, context))[1]
    const after = before.replace('100', '200') + 'external addition\n'
    await writeFile(file, after)
    const result = await edit.execute({
      path: filename, version: receipt.version, oldText: 'tax', newText: 'Tax',
    }, ctx)
    expect(result.errorCode).toBe('FILE_CHANGED')
    expect(result.content).toContain('-amount = 100')
    expect(result.content).toContain('+amount = 200')
    expect(result.content.includes('Truncated view')).toBe(partial)
    expect(result.content).not.toMatch(/external note|unrelated-private-marker|external addition/)
    expect(await readFile(file, 'utf8')).toBe(after)
  } finally {
    await temp.remove()
  }
})

it('excludes private program reads, other sessions, failed results and unmatched requests or versions', () => {
  const version = 'b'.repeat(64)
  const read = { version, path: filename, offset: 0, content: 'tax', totalBytes: 3 }
  const log = journal(read)
  expect(reviewedWorkspaceFile(log, filename, version, ctx)).toEqual({ content: 'tax', totalBytes: 3 })
  for (const override of [{ sessionId: 'other' }, { callId: 'other' }, { nestedCall: true }, { request: 3 }])
    expect(reviewedWorkspaceFile(log, filename, version, { ...ctx, ...override })).toBeUndefined()
  for (const option of [{ name: 'run_code' }, { file: 'other.txt' }, { errorCode: 'READ_FAILED' }])
    expect(reviewedWorkspaceFile(journal(read, option), filename, version, ctx)).toBeUndefined()
  expect(reviewedWorkspaceFile(log, filename, 'd'.repeat(64), ctx)).toBeUndefined()
  expect(reviewedWorkspaceFile(journal({ ...read, offset: 10 }), filename, version, ctx)).toBeUndefined()
  expect(reviewedWorkspaceFile(journal({ ...read, totalBytes: 999 }), filename, version, ctx)).toBeUndefined()
})
