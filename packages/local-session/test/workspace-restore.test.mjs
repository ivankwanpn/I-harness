import { createHash } from 'node:crypto'
import { mkdir, mkdtempDisposable, readFile, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { workspaceEditTools, workspaceReadTool } from '@ih-neo/workspace-tools'

const sessionId = 'undo'
const turn = { inputId: 'edit', start: 2 }
const signal = new AbortController().signal
const target = 'note.txt'
const editTool = 'edit_workspace_file'
const unknown = 'TOOL_EXECUTION_OUTCOME_UNKNOWN'
const first = { path: target, oldText: 'old', newText: 'new', version: 'a'.repeat(64) }
const uncertain = { errorCode: unknown, content: 'Unconfirmed publication' }
const direct = (args, result) => ({ name: editTool, args, result })

// Use committed broker evidence, including old receipts that carried the
// unknown code only on the outer run.
function program(args, outcome, errorCode, fields = {}) {
  const code = 'await tools.edit(' + JSON.stringify(args) + ')'
  const record = {
    type: 'ptc/run', version: 1, registry: true, runId: 'run-' + outcome.kind, status: 'failed', partial: true,
    scriptDigest: 'sha256:' + createHash('sha256').update(code).digest('hex'),
    scriptBytes: Buffer.byteLength(code),
    calls: [{
      tool: editTool, args, effect: 'write', callId: 'c1', status: 'settled',
      dispatched: true, handlerInvoked: true, started: true, ignoredSettlement: false, outcome, ...fields,
    }],
  }
  return { name: 'run_code', args: { code }, result: { content: JSON.stringify(record), errorCode } }
}

async function fixture(prior, nestedSuccess = false) {
  const temp = await mkdtempDisposable(path.join(tmpdir(), 'neo-restore-'))
  const root = path.join(temp.path, 'work')
  await mkdir(root)
  const ws = await localWorkspace(root, { home: path.join(temp.path, 'state') })
  onTestFinished(async () => {
    try { await ws.close() } finally { await temp.remove() }
  })
  const identity = await stat(ws.workspace, { bigint: true })
  const file = name => path.join(ws.workspace, name)
  const [create, edit] = workspaceEditTools(ws.workspace, identity)
  const reader = await workspaceReadTool(ws.workspace, identity)
  // This is also the state after a real write whose publication was not acknowledged.
  await writeFile(file(target), 'new')
  const read = await reader.execute({ path: target }, { signal })
  const args = { path: target, version: JSON.parse(read.content).version, oldText: 'new', newText: 'end' }
  const saved = await edit.execute(args, { signal })
  expect(saved.errorCode).toBeUndefined()
  const sibling = { path: 'empty.txt', content: '' }
  const created = await create.execute(sibling, { signal })
  expect(created.errorCode).toBeUndefined()
  const writes = [
    prior,
    { name: 'read_file', args: { path: target }, result: read },
    nestedSuccess
      ? program(args, { kind: 'success', value: JSON.parse(saved.content) }, 'PTC_RUN_FAILED')
      : direct(args, saved),
    { name: 'create_workspace_file', args: sibling, result: created },
  ]
  const loc = ws.location(sessionId, { workspaceEdits: true })
  const birth = await withResource(await loc.writer(false), async log => {
    const append = fact => log.append({ ops: [{ kind: 'meta', patch: { neoTextFact: fact } }] })
    await append({ type: 'input/admitted', inputId: turn.inputId, text: 'Edit files', origin: { kind: 'human' } })
    await append({ type: 'turn/start', inputId: turn.inputId })
    for (const { name, args, result } of writes) {
      const request = log.records().length
      const id = 'call-' + request
      await append({ type: 'tool/request', ...turn, text: '', calls: [{ id, name, argumentsJson: JSON.stringify(args) }] })
      await append({ type: 'tool/result', ...turn, request, callId: id, ...result })
    }
    await append({ type: 'turn/end', ...turn, answer: 'Done' })
    return log.records()[0].digest
  })
  const anchor = { ...turn, birth }
  const review = () => ws.turnChanges({ sessionId, ...anchor }, false, signal)
  const summary = await review()
  const query = path => ({ ...anchor, version: summary.version, path })
  const preview = name => ws.fileRestore.preview(sessionId, query(name), signal)
  const apply = (name, digest) => ws.fileRestore.apply(sessionId, { ...query(name), digest }, signal)
  return { ws, identity, file, saved: JSON.parse(saved.content), summary, review, query, preview, apply }
}

it.each([
  ['direct unknown code', direct(first, uncertain)],
  ['unknown creation', { name: 'create_workspace_file', args: { path: target, content: 'new' }, result: uncertain }],
  ['explicit unknown flag', direct(first, { ...uncertain, errorCode: 'WRITE_UNCONFIRMED', outcomeUnknown: true })],
  ['legacy nested unknown', program(first, { kind: 'error', error: { code: 'tool-error' } }, unknown)],
  ['nested unknown', program(first, { kind: 'error', error: { code: 'tool-error' } }, 'PTC_RUN_FAILED',
    { errorCode: unknown, outcomeUnknown: true })],
  ['abandoned nested write', program(first, { kind: 'abandoned', dispatched: true }, 'PTC_RUN_TIMEOUT',
    { status: 'abandoned', ignoredSettlement: true })],
])('does not undo a confirmed suffix after %s, but can remove an unrelated empty file', async (_, prior) => {
  const f = await fixture(prior, prior.name === 'run_code')
  expect(f.summary).toMatchObject({
    hasUnconfirmedWrites: true,
    files: [{ path: target, unconfirmedWrite: true }, { path: 'empty.txt', restore: 'preview' }],
    statistics: { files: 2, insertions: 1, deletions: 1 },
  })
  expect(f.summary.files[0]).not.toHaveProperty('restore')
  const detail = await f.ws.turnChanges({ sessionId, ...f.query(target) }, false, signal)
  expect(detail.diff).toBe('@@ -1,1 +1,1 @@\n-new\n+end\n')
  await expect(f.preview(target)).rejects.toMatchObject({ code: 'RESTORE_UNAVAILABLE' })
  await expect(f.apply(target, 'a'.repeat(64))).rejects.toMatchObject({ code: 'RESTORE_UNAVAILABLE' })
  const empty = await f.preview('empty.txt')
  expect(empty).toMatchObject({ action: 'remove', currentBytes: 0, diff: '', truncated: false })
  expect(await f.apply('empty.txt', empty.digest)).toMatchObject({ restored: true, action: 'remove' })
  await expect(stat(f.file('empty.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(f.file(target), 'utf8')).toBe('end')
  expect((await f.review()).files[1].restore).toBe('restored')
  const stale = { ...f.query('empty.txt'), sessionId, version: 'f'.repeat(64) }
  expect(await f.ws.fileRestore.completed(stale)).toEqual(new Set())
})

it.each([
  ['a cancelled request', direct(first, { errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH', content: 'Cancelled' })],
  ['a denied nested request', program(first, { kind: 'denied' }, 'PTC_RUN_FAILED')],
  ['an undispatched nested request in an uncertain run', program(first, { kind: 'error', error: { code: 'tool-error' } }, unknown, {
    status: 'not-started', dispatched: false, handlerInvoked: false, started: false,
    errorCode: 'TOOL_APPROVAL_UNAVAILABLE', notStarted: true,
  })],
])('keeps a nested success even when its program later fails, following %s', async (_, prior) => {
  const f = await fixture(prior, true)
  expect(f.summary.files[0]).toMatchObject({ path: target, restore: 'preview' })
  expect(f.summary).not.toHaveProperty('hasUnconfirmedWrites')
  const preview = await f.preview(target)
  expect(preview.diff).toContain('-end\n+new')
  await f.apply(target, preview.digest)
  expect(await readFile(f.file(target), 'utf8')).toBe('new')
  await expect(f.preview(target)).rejects.toMatchObject({ code: 'ALREADY_RESTORED' })
})

it('distinguishes a busy file before dispatch from an uncertain restore and keeps a later user edit', async () => {
  const f = await fixture(direct(first, { errorCode: 'FILE_CHANGED', content: 'stale' }))
  const { digest } = await f.preview(target)
  const staged = Promise.withResolvers()
  const release = Promise.withResolvers()
  const [, competing] = workspaceEditTools(f.ws.workspace, f.identity, undefined, async () => {
    staged.resolve()
    await release.promise
    return false
  })
  const pending = competing.execute({ path: target, version: f.saved.version, oldText: 'end', newText: 'next' }, { signal })
  try {
    await staged.promise
    await expect(f.apply(target, digest)).rejects.toMatchObject({ code: 'FILE_BUSY' })
  } finally {
    release.resolve()
    await pending
  }
  expect((await f.review()).files[0].restore).toBe('preview')
  await writeFile(f.file(target), 'user edit')
  await expect(f.apply(target, digest)).rejects.toMatchObject({ code: 'RESTORE_FILE_CHANGED' })
  expect(await readFile(f.file(target), 'utf8')).toBe('user edit')
})
