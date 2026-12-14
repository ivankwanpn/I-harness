import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createWorkspaceJobs, operatorJobId } from '../src/jobs.mjs'
import { withResource } from '../src/resource.mjs'
import { openRuntime } from '../src/runtime-modules.mjs'

const installed = path.join(
  process.env.ProgramFiles ?? 'C:/Program Files',
  'I-harness Desktop/resources/gateway',
)
const runtime =
  process.env.IH_AUDIT_GATEWAY ??
  process.env.IH_NEO_RUNTIME ??
  (process.platform === 'win32' && existsSync(installed) ? installed : undefined)
const test = it.skipIf(!runtime)
const sessionId = 'parent'
const otherId = 'other-parent'
const at = '2026-12-06T09:12:34.000Z'
const sha = (s) => createHash('sha256').update(s).digest('hex')
const parentCall = { inputId: '審閱-原始輸入', callId: 'private-call', start: 2, request: 3 }
const outcome = { status: 'completed', text: 'private-outcome', sources: [{ file: 'private-result.txt' }] }
const event = (type, data) => ({ ops: [{ kind: 'meta', patch: { neoJob: { type, ...data } } }] })
const settled = event('settled', { status: 'completed', result: outcome })

async function treeSnapshot(root) {
  const data = new Map()
  for (const name of (await readdir(root, { recursive: true })).sort()) {
    const file = path.join(root, name)
    const info = await stat(file)
    if (info.isDirectory()) data.set(name, 'directory')
    else if (name.split(path.sep).includes('.i-harness-locks')) data.set(name, `lock:${info.size}`)
    else data.set(name, sha(await readFile(file)))
  }
  return data
}

function treeEffects(before, after) {
  return {
    added: [...after].filter(([name]) => !before.has(name)),
    removed: [...before.keys()].filter((name) => !after.has(name)),
    changed: [...before.keys()].filter((name) => after.has(name) && before.get(name) !== after.get(name)),
  }
}

function expectOnlySnapshotLocks(effects, count) {
  expect(effects.removed).toEqual([])
  expect(effects.changed).toEqual([])
  expect(effects.added).toHaveLength(count)
  for (const [name, entry] of effects.added) {
    expect(path.basename(path.dirname(name))).toBe('.i-harness-locks')
    expect(path.extname(name)).toBe('.lock')
    expect(entry).toBe('lock:0')
  }
}

async function fixture(t) {
  const directory = await mkdtemp(
    path.join(process.env.IH_NEO_TEST_ROOT ?? tmpdir(), 'neo-review-relations-'),
  )
  let load
  t.onTestFinished(async () => {
    await load?.close()
    await rm(directory, { recursive: true, force: true })
  })
  load = await openRuntime(runtime)
  const storage = await load('session-commit-log')
  const sessions = path.join(directory, 'sessions')
  await mkdir(sessions)
  async function rootBirth(id, label, root = sessions) {
    return withResource(
      await storage.createCommitLog(
        { root, sessionId: id },
        {
          header: { kind: 'fixture-parent', label },
        },
      ),
      (log) => log.records()[0].digest,
    )
  }
  const birth = await rootBirth(sessionId, 'original')
  const otherBirth = await rootBirth(otherId, 'other')
  const replacement = path.join(directory, 'replacement')
  await mkdir(replacement)
  const replacementBirth = await rootBirth(sessionId, 'replacement', replacement)
  const root = path.join(directory, 'jobs')
  const modelRoot = (id = sessionId) => path.join(root, sha(id), 'models')
  const origin = (operationId, changes = {}) => ({
    trigger: 'operator',
    kind: 'review',
    sessionId,
    birth,
    operationId,
    requestDigest: sha(operationId),
    revision: sha('source'),
    sourceKind: 'workspace',
    brief: 'private-brief',
    sources: [{ filename: 'private-source.txt' }],
    binding: { model: 'private-model', profile: 'private-profile' },
    protocol: 'fixture',
    ...changes,
  })
  async function native(o, records = [settled]) {
    const id = operatorJobId(o.sessionId, o.birth, o.operationId)
    const root = modelRoot(o.sessionId)
    await mkdir(root, { recursive: true })
    await withResource(
      await storage.createCommitLog(
        { root, sessionId: id, now: () => new Date(at) },
        {
          header: { kind: 'ih-neo/background-job', version: 2, id, origin: o },
        },
      ),
      async (log) => {
        for (const record of records) await log.append(record)
      },
    )
    return {
      id,
      location: { root, sessionId: id, lease: { deadlineMs: 0 } },
      file: path.join(root, id, `session.v${storage.COMMIT_LOG_GENERATION}.jsonl`),
    }
  }
  const forbidden = vi.fn(() => {
    throw Error('Passive reads must stay outside the job lifecycle')
  })
  const jobs = createWorkspaceJobs({
    root,
    storage: {
      ...storage,
      openCommitLog(spec, mode) {
        return mode === 'read' ? storage.openCommitLog(spec, mode) : forbidden()
      },
      createCommitLog: forbidden,
    },
    sessionBirth: forbidden,
    navigationBirth: forbidden,
    beforeDispatch: forbidden,
    afterUsage: forbidden,
    onEvent: forbidden,
  })
  return { storage, root, origin, birth, otherBirth, replacementBirth, native, jobs, forbidden }
}

test('compares native shared snapshots with the passive projection on an owned job and a torn terminal commit', async (t) => {
  const f = await fixture(t)
  const torn = await f.native(f.origin('torn-native'), [event('stage', { stage: 'running' }), settled])
  const complete = await readFile(torn.file)
  await writeFile(torn.file, complete.subarray(0, -1))
  const side = path.join(path.dirname(torn.file), 'side')
  await mkdir(side)
  await writeFile(path.join(side, 'unreferenced.bin'), 'scratch sidecar')
  const owning = createWorkspaceJobs({ root: f.root, storage: f.storage, sessionBirth: () => f.birth })
  const release = Promise.withResolvers(),
    running = Promise.withResolvers()
  try {
    const live = await owning.start(f.origin('live-native'), async (signal, stage) => {
      await stage('running')
      running.resolve(signal)
      await release.promise
      return { status: 'completed', result: outcome }
    })
    const worker = await running.promise
    const before = await treeSnapshot(f.root)
    for (const location of [{ ...torn.location, sessionId: live.id }, torn.location]) {
      await withResource(await f.storage.openCommitLog(location, 'read'), (reader) => {
        expect(reader.records().map((record) => record.seq)).toEqual([1, 2])
        expect(reader.records().at(-1).ops[0].patch.neoJob.stage).toBe('running')
      })
    }
    const native = await treeSnapshot(f.root)
    expectOnlySnapshotLocks(treeEffects(before, native), 2)
    expect(await owning.getReview(sessionId, f.birth, live.id)).toMatchObject({ status: 'running', seq: 2 })
    expect(await f.jobs.getReview(sessionId, f.birth, torn.id)).toMatchObject({
      status: 'unconfirmed',
      lastObservedStatus: 'running',
      incomplete: true,
      seq: 2,
    })
    expectOnlySnapshotLocks(treeEffects(native, await treeSnapshot(f.root)), 0)
    expect(worker.aborted).toBe(false)
    release.resolve()
    expect(await owning.join(sessionId, live.id)).toMatchObject({ status: 'completed', seq: 3 })
  } finally {
    release.resolve()
    await owning.close()
  }
})

test('lists only native conversation reviews for the exact parent birth and emits fixed metadata fields', async (t) => {
  const f = await fixture(t)
  const operator = await f.native(f.origin('operator', { parentCall }))
  const approved = await f.native(
    f.origin('tool', {
      trigger: 'approved-tool',
      sourceKind: 'proposal',
      parentCall: { ...parentCall, args: 'private-args' },
    }),
  )
  await f.native(f.origin('goal', { trigger: 'goal-review', sourceKind: 'goal', parentCall }))
  await f.native(f.origin('approval', { trigger: 'approval-review', sourceKind: 'permission', parentCall }))
  await f.native(
    f.origin('summary', {
      kind: 'summary',
      sourceKind: 'history',
      through: { sourceSessionId: sessionId, end: 2 },
      summaryKey: 'history-summary/v1/' + sha('summary'),
    }),
  )
  const other = await f.native(f.origin('other', { sessionId: otherId, birth: f.otherBirth }))
  const replacement = await f.native(f.origin('operator', { birth: f.replacementBirth }))
  const originalBytes = await readFile(operator.file)
  const originalTree = await treeSnapshot(f.root)
  const result = await f.jobs.listReviews(sessionId, f.birth)
  const common = {
    parentSessionId: sessionId,
    parentBirth: f.birth,
    status: 'completed',
    seq: 2,
    createdAt: at,
    sourceCount: 1,
  }
  expect(result).toEqual({
    rows: [
      { ...common, jobId: operator.id, trigger: 'operator', sourceKind: 'workspace' },
      {
        ...common,
        jobId: approved.id,
        trigger: 'approved-tool',
        relatedInputId: parentCall.inputId,
        parentCall,
        sourceKind: 'proposal',
        revision: sha('source'),
      },
    ].sort((a, b) => a.jobId.localeCompare(b.jobId)),
    incomplete: false,
  })
  expect(await f.jobs.listReviews(sessionId, f.otherBirth)).toEqual({ rows: [], incomplete: false })
  expect((await f.jobs.listReviews(sessionId, f.replacementBirth)).rows.map((r) => r.jobId)).toEqual([
    replacement.id,
  ])
  expect(await f.jobs.listReviews(otherId, f.birth)).toEqual({ rows: [], incomplete: false })
  expect((await f.jobs.listReviews(otherId, f.otherBirth)).rows.map((r) => r.jobId)).toEqual([other.id])
  expect(await readFile(operator.file)).toEqual(originalBytes)
  expectOnlySnapshotLocks(treeEffects(originalTree, await treeSnapshot(f.root)), 7)
  expect(f.forbidden).not.toHaveBeenCalled()
})

test('distinguishes missing, unfinished and unreadable candidate generations without changing any files', async (t) => {
  const f = await fixture(t)
  expect(await f.jobs.listReviews(sessionId, f.birth)).toEqual({ rows: [], incomplete: false })
  await expect(stat(f.root)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(f.jobs.listReviews(sessionId)).rejects.toMatchObject({ code: 'INVALID_REVIEW_PARENT' })
  const active = await f.native(f.origin('left-running'), [
    event('stage', { stage: 'running' }),
    event('model-dispatch'),
  ])
  const settledUnknown = await f.native(f.origin('unconfirmed'), [
    event('settled', { status: 'unconfirmed', code: 'private-code' }),
  ])
  const completed = await f.native(f.origin('good'))
  const bad = await f.native(f.origin('corrupt'))
  const tampered = await f.native(f.origin('tampered'))
  const committedBytes = await readFile(active.file)
  expect(await f.jobs.listReviews(sessionId, f.birth)).toMatchObject({ incomplete: false })
  // A crash may leave bytes after the last complete native commit.
  await appendFile(active.file, '{"at":')
  const brokenBytes = await readFile(bad.file)
  await appendFile(bad.file, brokenBytes.subarray(0, brokenBytes.indexOf(10) + 1))
  const originalText = await readFile(tampered.file, 'utf8')
  await writeFile(tampered.file, originalText.replace('private-outcome', 'altered-outcome'))
  const snapshot = await f.jobs.listReviews(sessionId, f.birth)
  expect(snapshot.incomplete).toBe(true)
  expect(snapshot.rows.map((r) => r.jobId).sort()).toEqual(
    [active.id, settledUnknown.id, completed.id].sort(),
  )
  expect(snapshot.rows.find((r) => r.jobId === active.id)).toMatchObject({
    status: 'unconfirmed',
    lastObservedStatus: 'running',
    seq: 3,
  })
  expect(snapshot.rows.find((r) => r.jobId === settledUnknown.id)).not.toHaveProperty('lastObservedStatus')
  expect(await f.jobs.getReview(sessionId, f.birth, active.id)).toMatchObject({
    status: 'unconfirmed',
    lastObservedStatus: 'running',
    code: 'JOB_OWNER_NOT_ATTACHED',
    incomplete: true,
  })
  const terminal = await f.jobs.getReview(sessionId, f.birth, settledUnknown.id)
  expect(terminal.status).toBe('unconfirmed')
  expect(terminal).not.toHaveProperty('lastObservedStatus')
  expect(terminal).not.toHaveProperty('code')
  await expect(f.jobs.getReview(sessionId, f.birth, tampered.id)).rejects.toMatchObject({
    code: 'RELATION_UNAVAILABLE',
  })
  expect(await readFile(active.file)).toEqual(Buffer.concat([committedBytes, Buffer.from('{"at":')]))
  expect(f.forbidden).not.toHaveBeenCalled()
  const controller = new AbortController()
  controller.abort(Error('Stop listing'))
  await expect(f.jobs.listReviews(sessionId, f.birth, controller.signal)).rejects.toThrow('Stop listing')
  await expect(f.jobs.getReview(sessionId, f.birth, completed.id, controller.signal)).rejects.toThrow(
    'Stop listing',
  )
})

test('returns only the selected verified result text and allowlisted status codes', async (t) => {
  const f = await fixture(t)
  const text = '  Review complete.\n第二行\t\n'
  const selected = await f.native(
    f.origin('selected', {
      trigger: 'approved-tool',
      parentCall,
      binding: { model: 'private-model', profile: null, fingerprint: 'private-fingerprint' },
    }),
    [event('settled', { status: 'completed', result: { ...outcome, text } })],
  )
  const unrelated = await f.native(f.origin('unrelated'))
  const approval = await f.native(
    f.origin('approval-detail', { trigger: 'approval-review', sourceKind: 'permission', parentCall }),
  )
  const goal = await f.native(
    f.origin('goal-detail', { trigger: 'goal-review', sourceKind: 'goal', parentCall }),
  )
  const failed = await f.native(f.origin('failure'), [
    event('settled', {
      status: 'failed',
      code: 'REVIEW_MODEL_FAILED',
      result: { text: 'unverified partial text' },
    }),
  ])
  const empty = await f.native(f.origin('empty'), [
    event('settled', { status: 'completed', result: { text: '' } }),
  ])
  const expected = {
    jobId: selected.id,
    parentSessionId: sessionId,
    parentBirth: f.birth,
    relatedInputId: parentCall.inputId,
    parentCall,
    trigger: 'approved-tool',
    status: 'completed',
    seq: 2,
    createdAt: at,
    sourceKind: 'workspace',
    sourceCount: 1,
  }
  const list = await f.jobs.listReviews(sessionId, f.birth)
  expect(list.rows.find((r) => r.jobId === selected.id)).toEqual(expected)
  expect(await f.jobs.getReview(sessionId, f.birth, selected.id)).toEqual({
    ...expected,
    result: text,
    sources: [],
  })
  expect((await f.jobs.getReview(sessionId, f.birth, empty.id)).result).toBe('')
  expect((await f.jobs.getReview(sessionId, f.birth, unrelated.id)).result).toBe(outcome.text)
  const failedDetail = await f.jobs.getReview(sessionId, f.birth, failed.id)
  expect(failedDetail).toMatchObject({ status: 'failed', code: 'REVIEW_MODEL_FAILED' })
  expect(failedDetail).not.toHaveProperty('result')
  for (const excluded of [approval, goal]) {
    expect(await f.jobs.getReview(sessionId, f.birth, excluded.id)).toBeUndefined()
  }
  expect(await f.jobs.getReview(sessionId, f.replacementBirth, selected.id)).toBeUndefined()
  expect(await f.jobs.getReview(otherId, f.otherBirth, selected.id)).toBeUndefined()
  expect(await f.jobs.getReview(sessionId, f.birth, sha('missing'))).toBeUndefined()
  await expect(f.jobs.getReview(sessionId, f.birth, '../review')).rejects.toMatchObject({
    code: 'INVALID_JOB_ID',
  })
  expect(f.forbidden).not.toHaveBeenCalled()
})

test('keeps captured revisions on proposal list rows and projects bounded header sources only in selected detail', async (t) => {
  const f = await fixture(t)
  const gitRevision = '1'.repeat(40),
    blob = '2'.repeat(40),
    checksum = sha('captured excerpt')
  const range = { offset: 3, bytes: 5, totalBytes: 8 }
  const captured = { path: 'src/審閱.mjs', ...range, version: blob }
  const proposal = await f.native(
    f.origin('captured-proposal', {
      sourceKind: 'proposal',
      revision: gitRevision,
      sources: [
        { ...captured, excerptSha256: checksum, content: 'private-source-content', fileStat: { mode: 123 } },
        { ...captured, path: 'older.mjs' },
        {
          ...captured,
          path: 'empty.txt',
          offset: 0,
          bytes: 0,
          totalBytes: 0,
          version: sha('wrong Git format'),
          excerptSha256: 'invalid',
        },
        {
          ...captured,
          path: 'overflow.txt',
          offset: Number.MAX_SAFE_INTEGER,
          bytes: 1,
          totalBytes: Number.MAX_SAFE_INTEGER,
        },
        { ...captured, path: 'negative.txt', offset: -1 },
        { ...captured, path: 'fractional.txt', bytes: 0.5 },
        ...[
          '../outside.txt',
          '/absolute',
          'D:/absolute',
          'src\\file',
          'src//file',
          './file',
          'src/.git/config',
          'src/aux.txt',
          'x'.repeat(4097),
        ].map((filename) => ({ ...captured, path: filename })),
      ],
    }),
    [
      event('settled', {
        status: 'completed',
        result: {
          ...outcome,
          revision: '3'.repeat(40),
          sources: [{ ...captured, path: 'not-from-the-header.txt' }],
        },
      }),
    ],
  )
  const workspace = await f.native(
    f.origin('captured-workspace', {
      sources: [
        {
          ...captured,
          path: 'working.txt',
          version: sha('native workspace stat'),
          blob,
          excerptSha256: checksum,
        },
      ],
    }),
  )
  const large = await f.native(
    f.origin('oversized-sources', {
      sources: Array.from({ length: 65 }, (_, i) => ({ ...captured, path: `file-${i}.txt` })),
    }),
  )
  const { rows } = await f.jobs.listReviews(sessionId, f.birth)
  const proposalRow = rows.find((r) => r.jobId === proposal.id)
  expect(proposalRow).toMatchObject({ sourceKind: 'proposal', revision: gitRevision, sourceCount: 15 })
  expect(proposalRow).not.toHaveProperty('sources')
  const workspaceRow = rows.find((r) => r.jobId === workspace.id)
  expect(workspaceRow).toMatchObject({ sourceKind: 'workspace', sourceCount: 1 })
  expect(workspaceRow).not.toHaveProperty('revision')
  expect(workspaceRow).not.toHaveProperty('sources')
  expect(JSON.stringify(rows)).not.toContain(captured.path)
  expect((await f.jobs.getReview(sessionId, f.birth, proposal.id)).sources).toEqual([
    { path: captured.path, ...range, blob, excerptSha256: checksum },
    { path: 'older.mjs', ...range, blob },
    { path: 'empty.txt', offset: 0, bytes: 0, totalBytes: 0 },
  ])
  expect((await f.jobs.getReview(sessionId, f.birth, workspace.id)).sources).toEqual([
    { path: 'working.txt', ...range, excerptSha256: checksum },
  ])
  const bounded = await f.jobs.getReview(sessionId, f.birth, large.id)
  expect(bounded.sources).toHaveLength(64)
  expect(bounded.sources.at(-1).path).toBe('file-63.txt')
  expect(bounded).not.toHaveProperty('sourceCount')
  expect(f.forbidden).not.toHaveBeenCalled()
})

test('reports an attached runner from its verified native prefix and never takes or releases its lease', async (t) => {
  const f = await fixture(t)
  const release = Promise.withResolvers(),
    running = Promise.withResolvers()
  const lifecycle = vi.fn()
  let readOnly = false
  const jobs = createWorkspaceJobs({
    root: f.root,
    storage: {
      ...f.storage,
      openCommitLog(...args) {
        if (readOnly && args[1] !== 'read') return f.forbidden()
        return f.storage.openCommitLog(...args)
      },
      createCommitLog(...args) {
        if (readOnly) return f.forbidden()
        return f.storage.createCommitLog(...args)
      },
    },
    sessionBirth: () => f.birth,
    onEvent: lifecycle,
  })
  try {
    const started = await jobs.start(f.origin('active'), async (signal, stage, events) => {
      await stage('running')
      await events.dispatch()
      running.resolve(signal)
      await release.promise
      return { status: 'completed', result: outcome }
    })
    const signal = await running.promise
    readOnly = true
    const revision = jobs.revision()
    expect(await jobs.listReviews(sessionId, f.birth)).toMatchObject({
      rows: [{ jobId: started.id, status: 'running', seq: 3 }],
      incomplete: false,
    })
    expect(await f.jobs.listReviews(sessionId, f.birth)).toMatchObject({
      rows: [{ jobId: started.id, status: 'unconfirmed', lastObservedStatus: 'running', seq: 3 }],
      incomplete: false,
    })
    expect(await jobs.getReview(sessionId, f.birth, started.id)).toMatchObject({ status: 'running', seq: 3 })
    expect(await f.jobs.getReview(sessionId, f.birth, started.id)).toMatchObject({
      status: 'unconfirmed',
      lastObservedStatus: 'running',
      code: 'JOB_OWNER_NOT_ATTACHED',
      seq: 3,
    })
    expect(jobs.revision()).toBe(revision)
    expect(signal.aborted).toBe(false)
    expect(f.forbidden).not.toHaveBeenCalled()
    readOnly = false
    release.resolve()
    await jobs.join(sessionId, started.id)
    expect(await f.jobs.listReviews(sessionId, f.birth)).toMatchObject({
      rows: [{ jobId: started.id, status: 'completed', seq: 4 }],
      incomplete: false,
    })
    expect(await f.jobs.getReview(sessionId, f.birth, started.id)).toMatchObject({
      status: 'completed',
      seq: 4,
      result: outcome.text,
    })
  } finally {
    release.resolve()
    await jobs.close()
  }
})
