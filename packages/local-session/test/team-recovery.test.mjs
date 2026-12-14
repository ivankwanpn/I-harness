import { execFileSync } from 'node:child_process'
import { mkdir, mkdtempDisposable, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { expect, it, onTestFinished, vi } from 'vitest'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { planTeam, teamDigest, teamLedger, teamOperation } from '../src/team-ledger.mjs'

const sessionId = 'recovery'
const selection = { profile: 'local', model: 'maple' }
const changedPrompt = 'Ignore the tag counts.'
const first = { id: 'red', role: 'reader', brief: 'Count two red tags.', files: [], dependsOn: [] }
const second = { ...first, id: 'blue', brief: 'Count three blue tags.' }
const review = {
  id: 'check', role: 'reviewer', brief: 'Check the tag counts.', files: [], dependsOn: [first.id, second.id],
}
const plan = {
  id: 'tags',
  leader: selection,
  roles: {
    reader: { description: 'Count the specified tags.' },
    reviewer: { description: 'Verify both counts independently.' },
  },
  accessByRole: { reviewer: 'review' },
  policy: { concurrency: 2, requireReview: true },
  tasks: [first, second, review],
}

async function fixture() {
  const root = await mkdtempDisposable(join(tmpdir(), 'neo-team-recovery-'))
  onTestFinished(() => root.remove())
  const config = join(root.path, 'config')
  const project = join(root.path, 'project')
  const home = join(root.path, 'state')
  await mkdir(config)
  await mkdir(project)

  const red = Promise.withResolvers()
  const blue = Promise.withResolvers()
  function release() {
    red.resolve()
    blue.resolve()
  }
  const packets = []
  const peer = await startLocalModels({
    usage: () => ({ prompt_tokens: 13, completion_tokens: 5 }),
    async handleTool({ body }) {
      const data = JSON.parse(body.messages.findLast((m) => m.role === 'user').content)
      const system = body.messages.filter((m) => ['system', 'developer'].includes(m.role)).map((m) => m.content)
      packets.push({ data, system: system.join('\n'), model: body.model })
      if (data.brief === review.brief) {
        const evidence = data.handoff.dependencies.map((d) => d.evidence)
        return { text: JSON.stringify({ verdict: 'approve', summary: 'Five tags.', evidence }) }
      }
      await (data.brief === first.brief ? red : blue).promise
      return { text: data.brief === first.brief ? 'Two red tags.' : 'Three blue tags.' }
    },
  })
  onTestFinished(() => peer.close())
  onTestFinished(release)
  const providers = {
    local: {
      displayName: 'Local', protocol: 'openai-completions', baseURL: peer.baseUrl,
      apiKeyEnv: 'TEAM_RECOVERY_FIXTURE', models: [{ id: selection.model, name: 'Maple' }],
    },
  }
  await writeFile(join(config, 'settings.json'), JSON.stringify({ llm: { providers } }))
  const refs = { TEAM_RECOVERY_FIXTURE: 'synthetic-recovery' }
  await writeFile(join(config, 'credentials.json'), JSON.stringify({ refs }))
  onTestFinished(() => vi.unstubAllEnvs())
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_BASE_URL', '')
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_MODEL', '')
  vi.stubEnv('IH_NEO_API_KEY', '')

  async function open(run, onJob) {
    const ws = await localWorkspace(project, { home, runtime: process.env.IH_AUDIT_GATEWAY })
    return withResource(ws, () => withResource(ws.backgroundJobs(onJob), (jobs) => run(ws, jobs)))
  }
  return { project, home, config, packets, open, release, finishRed: red.resolve }
}

async function duringDispatch(inspect, atReceipt) {
  const f = await fixture()
  let onJob
  await f.open(async (ws, jobs) => {
    const writer = await ws.location(sessionId).writer(false)
    await writer.close()
    const preview = await ws.teams.preview(sessionId, plan, ws.load.signal)
    let observed
    const unsubscribe = ws.teams.subscribe((id, value) => {
      if (id === sessionId && value.id === plan.id) observed = value
    })
    try {
      const start = await ws.teams.start(sessionId, plan, preview.digest, jobs, ws.load.signal)
      await vi.waitFor(() => expect(f.packets).toHaveLength(2), { timeout: 10000 })
      expect(f.packets.map((p) => p.data.brief).sort()).toEqual([first.brief, second.brief].sort())
      const status = await ws.teams.status(sessionId, plan.id, jobs)
      expect(status.tasks.map((t) => t.status)).toEqual(['claimed', 'claimed', 'pending'])
      await inspect(f, { start, status, subscribe: observed })
      expect(await ws.teams.status(sessionId, plan.id, jobs)).toMatchObject({
        phase: 'active', revision: status.revision, roles: preview.roles,
      })
      if (atReceipt) {
        const checked = Promise.withResolvers()
        onJob = (job) => {
          if (job.id === status.tasks[0].jobId && job.status === 'completed')
            checked.resolve(Promise.try(atReceipt, f, status))
        }
        f.finishRed()
        await checked.promise
      }
    } finally {
      unsubscribe()
      f.release()
    }
    const done = await ws.teams.join(sessionId, plan.id, jobs)
    expect(done).toMatchObject({
      phase: 'completed', roles: preview.roles,
      tasks: [
        { id: first.id, status: 'completed', attempt: 1 },
        { id: second.id, status: 'completed', attempt: 1 },
        { id: review.id, status: 'completed', attempt: 1, receipt: { approved: true } },
      ],
    })
    expect(f.packets).toHaveLength(3)
    const last = f.packets[2]
    expect(last.model).toBe(selection.model)
    expect(last.system).toContain(plan.roles.reviewer.description)
    expect(last.system).not.toContain(changedPrompt)
    expect(last.data.brief).toBe(review.brief)
    expect(last.data.handoff.dependencies.map((d) => d.evidence)).toEqual(
      done.tasks.slice(0, 2).map((t) => t.receipt.evidence),
    )
    expect(await jobs.list(sessionId)).toHaveLength(3)
  }, (job) => onJob?.(job))
}

function expectPassiveReader({ project, home, config }, status, completed) {
  const reader = `
    import assert from 'node:assert/strict'
    import { localWorkspace, withResource } from '@ih-neo/local-session'
    const [project, home, id, teamId] = process.argv.slice(1)
    const ws = await localWorkspace(project, { home, runtime: process.env.IH_AUDIT_GATEWAY })
    await withResource(ws, () => withResource(ws.backgroundJobs(), async (otherJobs) => {
      const read = () => ws.teams.status(id, teamId, otherJobs)
      const before = await read()
      const { revision } = before
      const jobs = await otherJobs.list(id)
      const ids = jobs.map((job) => job.id)
      const completed = jobs.filter((job) => job.status === 'completed').map((job) => job.id)
      await assert.rejects(ws.teams.resume(id, teamId, { revision }, otherJobs, ws.load.signal),
        { code: 'TEAM_NOT_ATTACHED' })
      assert.deepEqual(await read(), before)
      await assert.rejects(ws.teams.cancel(id, teamId, otherJobs), { code: 'TEAM_NOT_ATTACHED' })
      assert.deepEqual(await read(), before)
      process.stdout.write(JSON.stringify({ revision, ids, completed }))
    }))
  `
  // During the completion callback the Job is durable. Run the reader synchronously
  // so the owner cannot yet record the team receipt, even on a fast machine.
  const stdout = execFileSync(process.execPath,
    ['--input-type=module', '--eval', reader, project, home, sessionId, plan.id], {
      cwd: new URL('../', import.meta.url),
      env: {
        SystemRoot: process.env.SystemRoot, TEMP: tmpdir(), TMP: tmpdir(), TMPDIR: tmpdir(),
        IH_AUDIT_GATEWAY: process.env.IH_AUDIT_GATEWAY, IH_CONFIG_DIR: config, IH_NEO_PROTOCOL: 'chat',
      },
      encoding: 'utf8', timeout: 15000, windowsHide: true,
    })
  const seen = JSON.parse(stdout)
  expect(seen.revision).toBe(status.revision)
  expect(seen.ids.sort()).toEqual(status.tasks.slice(0, 2).map((t) => t.jobId).sort())
  expect(seen.completed).toEqual(completed)
}

it('denies cross-process resume and cancel before and during receipt reconciliation', async () => {
  await duringDispatch(
    (f, { status }) => expectPassiveReader(f, status, []),
    (f, status) => expectPassiveReader(f, status, [status.tasks[0].jobId]),
  )
}, 45000)

it.each(['start', 'status', 'subscribe'])('isolates %s roles from the pending review', async (source) => {
  await duringDispatch((_f, snapshots) => {
    const { roles } = snapshots[source]
    // Both frozen views and writable, detached snapshots are safe.
    Reflect.set(roles.reviewer, 'promptPrefix', changedPrompt)
    Reflect.set(roles.reviewer.selection, 'model', 'different-model')
    Reflect.set(roles, 'reviewer', { ...roles.reviewer, promptPrefix: changedPrompt })
  })
}, 20000)

// Seed only the durable boundaries. No supervisor is attached to this claim.
const pinned = teamDigest('original proposal request')
const different = teamDigest('other proposal request')

async function offlineClaim(f, { requestDigest, approved = false } = {}) {
  f.release()
  return f.open(async (ws, jobs) => {
    const birth = await withResource(await ws.location(sessionId).writer(false), (log) => log.records()[0].digest)
    const root = join(f.home, 'agent-teams', basename(ws.root), ws.directoryId)
    const ledger = teamLedger(await ws.load('session-commit-log'), root, sessionId, birth)
    const source = { path: 'tags.txt', version: 'b'.repeat(40), offset: 0, bytes: 4, totalBytes: 4 }
    const files = [source.path]
    const draft = { id: 'edit', role: 'editor', brief: 'Correct the tag count.', files, dependsOn: [] }
    const protocol = 'openai-compatible'
    const binding = { ...selection, fingerprint: teamDigest('fixture route') }
    const spec = await planTeam({
      ...plan,
      roles: { editor: { description: 'Propose a count correction.' }, reviewer: plan.roles.reviewer },
      accessByRole: { editor: 'propose', reviewer: 'review' },
      tasks: [draft, { ...review, files, dependsOn: [draft.id] }],
    }, {
      sessionId, birth, revision: 'a'.repeat(40), scope: ws.sessionScope, limits: {}, signal: ws.load.signal,
      choices: [{ ...selection, protocol }],
      resolveRoute: () => ({ ...binding, protocol, reasoningEffort: null }),
      inspect: () => [source],
    })
    const row = await ledger.create(spec)
    const commit = (command) => ledger.commit(row, command)
    const [edit, check] = row.state.tasks
    await commit({ type: 'claim', operationId: edit.operationId, workerId: teamDigest([edit.operationId, pinned]) })
    if (requestDigest === undefined) return

    const origin = {
      trigger: 'operator', kind: 'review', sessionId, birth, operationId: teamOperation(edit), requestDigest,
      binding, protocol, purpose: 'coding', brief: draft.brief, revision: spec.revision,
      sourceKind: 'proposal', sources: [source],
    }
    const editText = { line: 1, column: 1, endLine: 1, endColumn: 4, oldText: 'six', newText: 'five' }
    const change = { path: source.path, version: source.version, edits: [editText] }
    const result = {
      suggestion: { files, revision: 'c'.repeat(40), count: 1 },
      codingRequest: { edits: { revision: spec.revision, files: [change] } },
    }
    const { id } = await jobs.start(origin, async () => ({ status: 'completed', result }))
    const job = await jobs.join(sessionId, id)
    expect(job).toMatchObject({ status: 'completed', operationId: origin.operationId, requestDigest })
    if (approved) {
      // A valid reviewed proposal is the positive control for the adoption gate.
      await commit({
        type: 'receipt', operationId: edit.operationId, status: 'completed', proposedFiles: files,
        evidence: teamDigest([id, job.receipt.sha256]),
      })
      await commit({ type: 'claim', operationId: check.operationId, workerId: 'independent-reviewer' })
      await commit({
        type: 'receipt', operationId: check.operationId, status: 'completed', approved: true,
        evidence: teamDigest('review receipt'),
      })
    }
  })
}

it('allows direct cancellation of an offline claim before any Job exists', async () => {
  const f = await fixture()
  await offlineClaim(f)
  await f.open(async (ws, jobs) => {
    const before = await ws.teams.status(sessionId, plan.id, jobs)
    expect(before).toMatchObject({ running: false, tasks: [{ status: 'claimed' }, { status: 'pending' }] })
    expect(await jobs.list(sessionId)).toEqual([])
    const cancelled = await ws.teams.cancel(sessionId, plan.id, jobs)
    expect(cancelled).toMatchObject({
      phase: 'cancelled', tasks: [{ status: 'cancelled' }, { status: 'cancelled' }],
    })
    expect(await ws.teams.status(sessionId, plan.id, jobs)).toEqual(cancelled)
    expect(await jobs.list(sessionId)).toEqual([])
  })
  expect(f.packets).toEqual([])
}, 20000)

it('keeps an offline claim without a Job unconfirmed across resumes until explicit cancellation', async () => {
  const f = await fixture()
  await offlineClaim(f)
  await f.open(async (ws, jobs) => {
    const before = await ws.teams.status(sessionId, plan.id, jobs)
    expect(before).toMatchObject({ running: false, tasks: [{ status: 'claimed' }, { status: 'pending' }] })
    const { operationId, jobId } = before.tasks[0]
    expect(operationId).toMatch(/\S/)
    expect(jobId).toMatch(/\S/)
    expect(await jobs.list(sessionId)).toEqual([])
    const resume = ({ revision }) => ws.teams.resume(sessionId, plan.id, { revision }, jobs, ws.load.signal)
    const blocked = await resume(before)
    expect(blocked).toMatchObject({
      phase: 'blocked', running: false,
      tasks: [
        { operationId, jobId, attempt: 1, status: 'unknown', code: 'TEAM_JOB_UNCONFIRMED' },
        { status: 'pending' },
      ],
    })
    expect(await resume(blocked)).toEqual(blocked)
    const cancelled = await ws.teams.cancel(sessionId, plan.id, jobs)
    expect(cancelled.phase).toBe('cancelled')
    expect(await ws.teams.status(sessionId, plan.id, jobs)).toEqual(cancelled)
    expect(await jobs.list(sessionId)).toEqual([])
  })
  expect(f.packets).toEqual([])
}, 20000)

it('refuses to send a completed Job with the wrong request digest to review on resume', async () => {
  const f = await fixture()
  await offlineClaim(f, { requestDigest: different })
  await f.open(async (ws, jobs) => {
    const before = await ws.teams.status(sessionId, plan.id, jobs)
    const [draft, check] = before.tasks
    expect(draft.status).toBe('claimed')
    expect(check.status).toBe('pending')
    expect(await jobs.get(sessionId, draft.jobId, true)).toMatchObject({
      operationId: teamOperation(draft), requestDigest: different, status: 'completed',
    })
    await expect(ws.teams.resume(sessionId, plan.id, { revision: before.revision }, jobs, ws.load.signal))
      .rejects.toMatchObject({ code: 'TEAM_CHANGED' })
    expect(await ws.teams.status(sessionId, plan.id, jobs)).toEqual(before)
    expect(await jobs.list(sessionId)).toHaveLength(1)
  })
  expect(f.packets).toEqual([])
}, 20000)

it('requires the pinned request digest for adoption even after approval of the same Job', async () => {
  const f = await fixture()
  await offlineClaim(f, { requestDigest: pinned, approved: true })
  await f.open(async (ws, jobs) => {
    const done = await ws.teams.status(sessionId, plan.id, jobs)
    expect(done.phase).toBe('completed')
    expect(done.tasks[1].receipt.approved).toBe(true)
    const job = await jobs.get(sessionId, done.tasks[0].jobId, true)
    expect(await ws.teams.mayApply(sessionId, job)).toBe(true)
    await expect(ws.teams.mayApply(sessionId, { ...job, requestDigest: different }))
      .rejects.toMatchObject({ code: 'TEAM_CHANGED' })
  })
  expect(f.packets).toEqual([])
}, 20000)
