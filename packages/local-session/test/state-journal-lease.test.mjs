import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  STATE_RETENTION_CONFIRM_TOKEN,
  applyStateJournalRetention,
  boundFeatureJournal,
  ensureStateRoot,
  localWorkspace,
  migrateBoundStateJournals,
  readStateRoot,
} from '@ih-neo/local-session'
import { COMMIT_LOG_GENERATION, generationFileName } from '@ih-neo/session-commit-log'

const FILE = generationFileName(COMMIT_LOG_GENERATION)
const w = 'a'.repeat(64)
const d = 'b'.repeat(64)
const birthA = '1'.repeat(64)
const birthB = '2'.repeat(64)
const HOLDER = `
import { acquireCommitLease } from '@ih-neo/session-commit-log'
const lease = await acquireCommitLease(process.env.LEASE_ID, {
  lockRoot: process.env.LEASE_ROOT,
  deadlineMs: 2000,
})
process.stdout.write('LOCKED\\n')
setInterval(() => {}, 1000)
process.on('SIGTERM', () => { void lease.release().finally(() => process.exit(0)) })
`

async function holdLease(id, lockRoot) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', HOLDER], {
    cwd: process.cwd(),
    env: { ...process.env, LEASE_ID: id, LEASE_ROOT: lockRoot },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', (chunk) => (stdout += chunk))
  child.stderr.on('data', (chunk) => (stderr += chunk))
  const exited = once(child, 'exit')
  const deadline = Date.now() + 8000
  while (!stdout.includes('LOCKED')) {
    if (child.exitCode !== null) throw new Error(`lease child exited ${child.exitCode}: ${stderr}`)
    if (Date.now() > deadline) {
      child.kill()
      throw new Error(`lease child lock timeout: ${stderr}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return {
    child,
    async release() {
      if (child.exitCode === null) {
        child.kill()
        await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 5000))])
      }
    },
  }
}

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-journal-lease-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'workspace')
  await mkdir(workspace)
  const ws = await localWorkspace(workspace, { home: path.join(root, 'home') })
  onTestFinished(() => ws.close())
  const sourceRoot = path.join(root, 'source-home')
  const targetRoot = path.join(root, 'target-home')
  await ensureStateRoot(sourceRoot)
  // Lexicographic order goal-v3-runs before ptc-runs: holding ptc-runs forces
  // the migration/retention to acquire one lease and then hit a busy later one.
  const goalHeader = { kind: 'ih-neo/goal-v3-run', schema: 1, sessionId: 'lease-goal', birth: birthB }
  const ptcHeader = { kind: 'ih-neo/ptc-runs', schema: 1, sessionId: 'lease-ptc', birth: birthA }
  const goalRoot = path.join(sourceRoot, 'goal-v3-runs', w, d)
  const ptcRoot = path.join(sourceRoot, 'ptc-runs', w, d)
  const goal = boundFeatureJournal(ws.storage, goalRoot, birthB, goalHeader, { stateRoot: sourceRoot })
  const ptc = boundFeatureJournal(ws.storage, ptcRoot, birthA, ptcHeader, { stateRoot: sourceRoot })
  await goal.append(0, { version: 1, ticket: 'lease-goal' })
  await ptc.append(0, { run: 'lease-ptc' })
  const journals = [
    { area: 'ptc-runs', relativePath: `ptc-runs/${w}/${d}/${birthA}` },
    { area: 'goal-v3-runs', relativePath: `goal-v3-runs/${w}/${d}/${birthB}` },
  ]
  return {
    root, ws, sourceRoot, targetRoot, journals,
    ptcLockRoot: ptcRoot, ptcId: birthA, goalLockRoot: goalRoot, goalId: birthB,
    ptcFile: path.join(ptcRoot, birthA, FILE),
    goalFile: path.join(goalRoot, birthB, FILE),
  }
}

describe('migration/retention native writer lease coordination', () => {
  it('migration rejects a busy source without staging/publish, releases earlier leases, then succeeds after OS releases the child lock', async () => {
    const f = await setup()
    const ptcBytes = await readFile(f.ptcFile)
    const goalBytes = await readFile(f.goalFile)
    const holder = await holdLease(f.ptcId, f.ptcLockRoot)
    onTestFinished(() => holder.release())
    await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals }))
      .rejects.toMatchObject({ code: 'STATE_MIGRATION_SOURCE_BUSY', publicMessage: expect.stringContaining(`ptc-runs:${f.journals[0].relativePath}`) })
    await expect(stat(f.targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(f.ptcFile)).toEqual(ptcBytes)
    expect(await readFile(f.goalFile)).toEqual(goalBytes)
    expect(await readStateRoot(f.sourceRoot)).not.toBeNull()
    expect((await readdir(f.root)).filter((name) => name.startsWith('.target-home.staging-') || name.startsWith('.target-home.locks-'))).toEqual([])
    // Earlier acquired goal lease must have been released; another process can acquire it while ptc is still held.
    const probe = await holdLease(f.goalId, f.goalLockRoot)
    await probe.release()
    await holder.release()
    const result = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals })
    expect(result.stateId).toMatch(/^[0-9a-f]{64}$/)
    expect(await readStateRoot(f.targetRoot)).toMatchObject({ stateId: result.stateId })
    await expect(readStateRoot(f.sourceRoot)).resolves.toBeNull()
    expect(await readFile(f.ptcFile)).toEqual(ptcBytes)
    expect(await readFile(f.goalFile)).toEqual(goalBytes)
  }, 30000)

  it('retention apply acquires all source leases before first unlink: one busy source means zero deletions; after release apply removes both', async () => {
    const f = await setup()
    await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals })
    const ptcBytes = await readFile(f.ptcFile)
    const goalBytes = await readFile(f.goalFile)
    const holder = await holdLease(f.ptcId, f.ptcLockRoot)
    onTestFinished(() => holder.release())
    await expect(applyStateJournalRetention(
      { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals },
      { confirm: STATE_RETENTION_CONFIRM_TOKEN },
    )).rejects.toMatchObject({ code: 'STATE_RETENTION_SOURCE_BUSY', publicMessage: expect.stringContaining(`ptc-runs:${f.journals[0].relativePath}`) })
    // Neither journal was deleted (later/busy failure must not partially clean earlier eligible journals).
    expect(await readFile(f.ptcFile)).toEqual(ptcBytes)
    expect(await readFile(f.goalFile)).toEqual(goalBytes)
    expect(await readFile(path.join(f.targetRoot, f.journals[0].relativePath, FILE))).toEqual(ptcBytes)
    expect(await readFile(path.join(f.targetRoot, f.journals[1].relativePath, FILE))).toEqual(goalBytes)
    // Earlier acquired goal lease released after busy failure.
    const probe = await holdLease(f.goalId, f.goalLockRoot)
    await probe.release()
    await holder.release()
    const applied = await applyStateJournalRetention(
      { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals },
      { confirm: STATE_RETENTION_CONFIRM_TOKEN },
    )
    expect(applied).toMatchObject({ ok: true, applied: true })
    expect(applied.results.map((entry) => entry.status)).toEqual(['removed', 'removed'])
    await expect(stat(f.ptcFile)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(f.goalFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(path.join(f.targetRoot, f.journals[0].relativePath, FILE))).toEqual(ptcBytes)
    expect(await readFile(path.join(f.targetRoot, f.journals[1].relativePath, FILE))).toEqual(goalBytes)
  }, 30000)
})
