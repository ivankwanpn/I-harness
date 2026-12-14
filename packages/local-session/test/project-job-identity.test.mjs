import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createWorkspaceJobs } from '../src/jobs.mjs'
import { withResource } from '../src/resource.mjs'
import { openRuntime } from '../src/runtime-modules.mjs'

const gateway = process.env.IH_AUDIT_GATEWAY
const sha = (value) => createHash('sha256').update(value).digest('hex')
const sessionId = 'project'
const birth = sha('session birth')
const revision = 'a'.repeat(40)
const dependencyId = sha('dependencies')
const operationId = 'verify'
const nodeA = sha('node A')
const nodeB = sha('node B')
const requestDigest = (distribution) =>
  sha(JSON.stringify(['run', revision, '.', 'test', dependencyId, null, null, distribution]))
const legacy = {
  trigger: 'project-test',
  kind: 'verify_project_tests',
  sessionId,
  birth,
  operationId,
  revision,
  packageDir: '.',
  script: 'test',
  dependencyId,
  requestDigest: requestDigest('Ubuntu'),
}
const pinned = { ...legacy, runtimeSha256: nodeA }
const mismatch = { code: 'JOB_IDENTITY_MISMATCH' }
const pass = {
  status: 'passed',
  result: {
    verdict: 'passed',
    runtimeSha256: nodeA,
    launched: true,
    treeDrained: true,
    stopRequested: false,
    exitCode: 0,
    summary: { counts: { tests: 2, passed: 2 } },
  },
}

async function fixture() {
  const parent = process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir()
  const root = await mkdtemp(path.join(parent, 'neo-project-jobs-'))
  onTestFinished(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const load = await openRuntime(gateway)
  onTestFinished(() => load.close())
  const storage = await load('session-commit-log')
  const open = () => {
    const jobs = createWorkspaceJobs({ root, storage, sessionBirth: () => birth })
    onTestFinished(() => jobs.close())
    return jobs
  }
  return { root, storage, open, jobs: open() }
}

// Write the old wire format directly, so a change to the current writer cannot upgrade the fixture.
async function seedV4({ root, storage }, report) {
  const id = sha(JSON.stringify(['project-test/v1', sessionId, birth, operationId]))
  const spec = { root: path.join(root, sha(sessionId)), sessionId: id }
  await mkdir(spec.root, { recursive: true })
  const header = { kind: 'ih-neo/background-job', version: 4, id, origin: legacy }
  return withResource(await storage.createCommitLog(spec, { header }), async (log) => {
    const append = (neoJob) => log.append({ ops: [{ kind: 'meta', patch: { neoJob } }] })
    await append({ type: 'stage', stage: 'preparing' })
    if (report.result.launched) await append({ type: 'stage', stage: 'running', runId: sha('v4 run') })
    const saved = await append({ type: 'settled', ...report })
    return { id, receipt: { sequence: saved.seq, at: saved.at, sha256: saved.digest } }
  })
}

async function cancelDuringCleanup(report) {
  const { jobs, open } = await fixture()
  const observer = open()
  const cleaning = Promise.withResolvers()
  const release = Promise.withResolvers()
  onTestFinished(() => release.resolve())
  const job = await jobs.start(pinned, async (signal, stage) => {
    await stage('running', sha('live run'))
    await stage('draining')
    try {
      return report
    } finally {
      // The verifier has returned, but the host has not yet finished releasing its files.
      cleaning.resolve(signal)
      await release.promise
    }
  })
  let pending
  try {
    const signal = await cleaning.promise
    expect(signal.aborted).toBe(false)
    expect(await jobs.cancel(sessionId, job.id)).toMatchObject({ status: 'draining', stopRequested: true })
    expect(signal.aborted).toBe(true)
    pending = await observer.get(sessionId, job.id, true)
    expect(pending).toMatchObject({ lastObservedStatus: 'draining', stopRequested: true })
    expect(pending.result).toBeUndefined()
  } finally {
    release.resolve()
  }
  const settled = await jobs.join(sessionId, job.id)
  expect(settled.receipt.sequence).toBe(pending.receipt.sequence + 1)
  expect(await observer.get(sessionId, job.id, true)).toEqual(settled)
  return settled
}

describe.skipIf(!gateway)('project job identity and settlement', () => {
  it('replays a v4 receipt with the same request and observed runtime without dispatch', async () => {
    const f = await fixture()
    const original = await seedV4(f, pass)
    const runner = vi.fn()
    const job = await f.jobs.start(pinned, runner)
    expect(job).toMatchObject({ id: original.id, status: 'passed', owned: false })
    expect(await f.jobs.join(sessionId, job.id)).toMatchObject({ ...original, ...pass })
    expect(runner).not.toHaveBeenCalled()
  })

  it.each([
    {
      reason: 'missing receipt digest',
      report: { status: 'incomplete', code: 'VERIFY_RUNTIME_REQUIRED', result: { launched: false } },
      retry: pinned,
    },
    { reason: 'different runtime', report: pass, retry: { ...pinned, runtimeSha256: nodeB } },
    { reason: 'missing new pin', report: pass, retry: { ...pinned, runtimeSha256: null } },
    {
      reason: 'different distribution',
      report: pass,
      retry: { ...pinned, requestDigest: requestDigest('Debian') },
    },
  ])('rejects a v4 retry with $reason and keeps the old receipt', async ({ report, retry }) => {
    const f = await fixture()
    const original = await seedV4(f, report)
    const runner = vi.fn()
    await expect(f.jobs.start(retry, runner)).rejects.toMatchObject(mismatch)
    expect(runner).not.toHaveBeenCalled()
    expect(await f.jobs.get(sessionId, original.id, true)).toMatchObject({ ...original, ...report })
  })

  it('uses the new origin pin even when setup produced no runtime observation', async () => {
    const { jobs, open } = await fixture()
    const runner = vi.fn(async () => ({
      status: 'incomplete',
      code: 'VERIFY_RUNTIME_CHANGED',
      result: { launched: false, stage: 'setup' },
    }))
    const first = await jobs.start(pinned, runner)
    const saved = await jobs.join(sessionId, first.id)
    expect(saved).toMatchObject({
      status: 'incomplete',
      runtimeSha256: nodeA,
      requestDigest: legacy.requestDigest,
    })
    const reopened = open()
    expect(await reopened.start(pinned, runner)).toMatchObject({ id: first.id, owned: false })
    await expect(reopened.start({ ...pinned, runtimeSha256: nodeB }, runner)).rejects.toMatchObject(mismatch)
    expect(await reopened.get(sessionId, first.id, true)).toEqual(saved)
    expect(runner).toHaveBeenCalledTimes(1)
  })

  it('records a stop during cleanup and preserves the native pass', async () => {
    const settled = await cancelDuringCleanup(pass)
    expect(settled).toMatchObject({
      status: 'stopped',
      code: 'VERIFY_STOPPED',
      stopRequested: true,
      result: { ...pass.result, verdict: 'stopped', observedVerdict: 'passed', stopRequested: true },
    })
  })

  it('keeps an unconfirmed observation unconfirmed after a stop during cleanup', async () => {
    const settled = await cancelDuringCleanup({
      status: 'unconfirmed',
      code: 'VERIFY_UNCONFIRMED',
      result: { verdict: 'unconfirmed', launched: true, runtimeSha256: nodeA, treeDrained: false },
    })
    expect(settled).toMatchObject({
      status: 'unconfirmed',
      code: 'VERIFY_UNCONFIRMED',
      stopRequested: true,
      result: { verdict: 'unconfirmed', launched: true, runtimeSha256: nodeA, treeDrained: false },
    })
  })

  it('keeps a pass intact when settlement precedes cancellation', async () => {
    const { jobs } = await fixture()
    const job = await jobs.start(pinned, async () => pass)
    const saved = await jobs.join(sessionId, job.id)
    expect(saved).toMatchObject(pass)
    expect(await jobs.cancel(sessionId, job.id)).toMatchObject({ status: 'passed', owned: false })
    expect(await jobs.get(sessionId, job.id, true)).toEqual(saved)
  })
})
