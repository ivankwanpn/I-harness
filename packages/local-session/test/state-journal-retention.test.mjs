import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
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
  planStateJournalRetention,
  readStateRoot,
  stateRootManifestPath,
} from '@ih-neo/local-session'
import { COMMIT_LOG_GENERATION, generationFileName } from '@ih-neo/session-commit-log'

const FILE = generationFileName(COMMIT_LOG_GENERATION)
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const w = 'a'.repeat(64)
const d = 'b'.repeat(64)
const birth = '1'.repeat(64)
const birth2 = '2'.repeat(64)

async function setup({ migrate = true } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-retention-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'workspace')
  await mkdir(workspace)
  const ws = await localWorkspace(workspace, { home: path.join(root, 'home') })
  onTestFinished(() => ws.close())
  const sourceRoot = path.join(root, 'source-home')
  const targetRoot = path.join(root, 'target-home')
  await ensureStateRoot(sourceRoot)
  const ptcHeader = { kind: 'ih-neo/ptc-runs', schema: 1, sessionId: 'session-ptc', birth }
  const goalHeader = { kind: 'ih-neo/goal-v3-run', schema: 1, sessionId: 'session-goal', birth: birth2 }
  const ptcRoot = path.join(sourceRoot, 'ptc-runs', w, d)
  const goalRoot = path.join(sourceRoot, 'goal-v3-runs', w, d)
  const ptc = boundFeatureJournal(ws.storage, ptcRoot, birth, ptcHeader, { stateRoot: sourceRoot })
  const goal = boundFeatureJournal(ws.storage, goalRoot, birth2, goalHeader, { stateRoot: sourceRoot })
  await ptc.append(0, { run: 'one' })
  await ptc.append(1, { run: 'two' })
  await goal.append(0, { version: 1, ticket: 'ticket-one' })
  const ptcRel = `ptc-runs/${w}/${d}/${birth}`
  const goalRel = `goal-v3-runs/${w}/${d}/${birth2}`
  const journals = [
    { area: 'ptc-runs', relativePath: ptcRel },
    { area: 'goal-v3-runs', relativePath: goalRel },
  ]
  const ptcFile = path.join(sourceRoot, ptcRel, FILE)
  const goalFile = path.join(sourceRoot, goalRel, FILE)
  const ptcBytes = await readFile(ptcFile)
  const goalBytes = await readFile(goalFile)
  const sibling = path.join(sourceRoot, 'sessions', 'sibling-session', 'session-log.jsonl')
  await mkdir(path.dirname(sibling), { recursive: true })
  await writeFile(sibling, 'sibling-log-must-stay\n')
  const stateId = (await readStateRoot(sourceRoot)).stateId
  if (migrate) await migrateBoundStateJournals({ sourceRoot, targetRoot, journals })
  return {
    root, ws, sourceRoot, targetRoot, ptcHeader, goalHeader, ptcRoot, goalRoot, ptcRel, goalRel,
    journals, ptcFile, goalFile, ptcBytes, goalBytes, sibling, stateId,
    targetPtcFile: path.join(targetRoot, ptcRel, FILE),
    targetGoalFile: path.join(targetRoot, goalRel, FILE),
  }
}

describe('offline state journal retention', () => {
  it('plans read-only, requires explicit apply, removes only exact duplicated source generations, preserves target and sibling logs, and repeats idempotently', async () => {
    const f = await setup()
    const snapshot = async () => (await readdir(f.sourceRoot, { recursive: true })).sort()
    const before = await snapshot()
    const plan = await planStateJournalRetention({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals })
    expect(plan).toMatchObject({ ok: true, stateId: f.stateId, eligible: true, alreadyRetained: false })
    expect(plan.journals).toEqual([
      { area: 'ptc-runs', relativePath: f.ptcRel, status: 'eligible', sha256: sha(f.ptcBytes), bytes: f.ptcBytes.length },
      { area: 'goal-v3-runs', relativePath: f.goalRel, status: 'eligible', sha256: sha(f.goalBytes), bytes: f.goalBytes.length },
    ])
    expect(await snapshot()).toEqual(before)
    expect(await readFile(f.ptcFile)).toEqual(f.ptcBytes)
    await expect(applyStateJournalRetention({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals })).rejects.toMatchObject({ code: 'STATE_RETENTION_CONFIRMATION_REQUIRED' })
    expect(await readFile(f.ptcFile)).toEqual(f.ptcBytes)
    const applied = await applyStateJournalRetention({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals }, { confirm: STATE_RETENTION_CONFIRM_TOKEN })
    expect(applied).toMatchObject({ ok: true, applied: true, stateId: f.stateId })
    expect(applied.results).toEqual([
      { area: 'ptc-runs', relativePath: f.ptcRel, status: 'removed', sha256: sha(f.ptcBytes), bytes: f.ptcBytes.length },
      { area: 'goal-v3-runs', relativePath: f.goalRel, status: 'removed', sha256: sha(f.goalBytes), bytes: f.goalBytes.length },
    ])
    await expect(stat(f.ptcFile)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(f.goalFile)).rejects.toMatchObject({ code: 'ENOENT' })
    // Target remains active and fully readable; source revoked marker/root/sibling stay.
    expect(await readFile(f.targetPtcFile)).toEqual(f.ptcBytes)
    expect(await readFile(f.targetGoalFile)).toEqual(f.goalBytes)
    expect(await readStateRoot(f.targetRoot)).toMatchObject({ stateId: f.stateId })
    await expect(readStateRoot(f.sourceRoot)).resolves.toBeNull()
    expect((await readdir(f.sourceRoot)).filter((name) => name.startsWith('.ih-neo-state.revoked-'))).toHaveLength(1)
    expect(await readFile(f.sibling, 'utf8')).toBe('sibling-log-must-stay\n')
    // Empty source owner dirs are left safely in place, never target deletions.
    expect((await stat(path.dirname(f.ptcFile))).isDirectory()).toBe(true)
    // Repeated plan/apply is idempotent already-retained, no error.
    const repeatedPlan = await planStateJournalRetention({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals })
    expect(repeatedPlan).toMatchObject({ ok: true, eligible: false, alreadyRetained: true })
    expect(repeatedPlan.journals.map((item) => item.status)).toEqual(['already-retained', 'already-retained'])
    const repeatedApply = await applyStateJournalRetention({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals }, { confirm: true })
    expect(repeatedApply).toMatchObject({ ok: true, applied: false })
    expect(repeatedApply.results.map((item) => item.status)).toEqual(['already-retained', 'already-retained'])
    expect(await readFile(f.targetPtcFile)).toEqual(f.ptcBytes)
  })

  it('refuses still-active source, missing/foreign target, tampered target, unknown source file and symlink with no deletion', async () => {
    // Active source (not migrated) refused.
    const active = await setup({ migrate: false })
    await ensureStateRoot(active.targetRoot)
    const planActive = await planStateJournalRetention({ sourceRoot: active.sourceRoot, targetRoot: active.targetRoot, journals: active.journals })
    expect(planActive).toMatchObject({ ok: true, eligible: false, reason: 'source-active' })
    expect(planActive.journals.every((item) => item.status === 'ineligible' && item.reason === 'source-active')).toBe(true)
    await expect(applyStateJournalRetention({ sourceRoot: active.sourceRoot, targetRoot: active.targetRoot, journals: active.journals }, { confirm: true })).rejects.toMatchObject({ code: 'STATE_RETENTION_PLAN_INELIGIBLE' })
    expect(await readFile(active.ptcFile)).toEqual(active.ptcBytes)

    // Missing target refused.
    const missingTarget = await setup()
    await rm(missingTarget.targetRoot, { recursive: true })
    const planMissing = await planStateJournalRetention({ sourceRoot: missingTarget.sourceRoot, targetRoot: missingTarget.targetRoot, journals: missingTarget.journals })
    expect(planMissing).toMatchObject({ ok: true, eligible: false, reason: 'target-missing' })
    expect(await readFile(missingTarget.ptcFile)).toEqual(missingTarget.ptcBytes)

    // Wrong target stateId/mismatched revoked marker refused.
    const wrongId = await setup()
    await writeFile(stateRootManifestPath(wrongId.targetRoot), JSON.stringify({ kind: 'ih-neo/state-root', schema: 1, stateId: 'f'.repeat(64) }) + '\n')
    const planWrong = await planStateJournalRetention({ sourceRoot: wrongId.sourceRoot, targetRoot: wrongId.targetRoot, journals: wrongId.journals })
    expect(planWrong).toMatchObject({ ok: true, eligible: false, reason: 'revoked-marker-mismatch' })
    expect(await readFile(wrongId.ptcFile)).toEqual(wrongId.ptcBytes)

    // Tampered target bytes refused.
    const tampered = await setup()
    const targetBytes = await readFile(tampered.targetPtcFile)
    await writeFile(tampered.targetPtcFile, targetBytes + 'tamper\n')
    const planTampered = await planStateJournalRetention({ sourceRoot: tampered.sourceRoot, targetRoot: tampered.targetRoot, journals: tampered.journals })
    expect(planTampered.eligible).toBe(false)
    expect(planTampered.journals[0]).toMatchObject({ area: 'ptc-runs', status: 'ineligible' })
    expect(planTampered.journals[0].reason).toMatch(/target|invalid/)
    await expect(applyStateJournalRetention({ sourceRoot: tampered.sourceRoot, targetRoot: tampered.targetRoot, journals: tampered.journals }, { confirm: true })).rejects.toMatchObject({ code: 'STATE_RETENTION_PLAN_INELIGIBLE' })
    expect(await readFile(tampered.ptcFile)).toEqual(tampered.ptcBytes)

    // Unknown extra file inside selected source owner dir refused.
    const unknown = await setup()
    const extra = path.join(path.dirname(unknown.ptcFile), 'unexpected.txt')
    await writeFile(extra, 'keep')
    const planUnknown = await planStateJournalRetention({ sourceRoot: unknown.sourceRoot, targetRoot: unknown.targetRoot, journals: unknown.journals })
    expect(planUnknown.journals[0]).toMatchObject({ status: 'ineligible', reason: 'unknown-file', errorCode: 'STATE_MIGRATION_UNKNOWN_FILE' })
    await expect(applyStateJournalRetention({ sourceRoot: unknown.sourceRoot, targetRoot: unknown.targetRoot, journals: unknown.journals }, { confirm: true })).rejects.toMatchObject({ code: 'STATE_RETENTION_PLAN_INELIGIBLE' })
    expect(await readFile(unknown.ptcFile)).toEqual(unknown.ptcBytes)

    // Junction/symlink source owner path refused (Windows junction needs no elevated privilege).
    const linked = await setup()
    const real = path.join(linked.root, 'real-owner')
    await mkdir(real, { recursive: true })
    await writeFile(path.join(real, FILE), linked.ptcBytes)
    const sourceOwner = path.dirname(linked.ptcFile)
    await rm(sourceOwner, { recursive: true })
    let made = false
    try {
      await symlink(real, sourceOwner, 'junction')
      made = true
    } catch (cause) {
      if (process.platform !== 'win32') throw cause
    }
    if (made) {
      const planLinked = await planStateJournalRetention({ sourceRoot: linked.sourceRoot, targetRoot: linked.targetRoot, journals: [linked.journals[0]] })
      expect(planLinked.journals[0]).toMatchObject({ status: 'ineligible', reason: 'unsafe-path' })
      await expect(applyStateJournalRetention({ sourceRoot: linked.sourceRoot, targetRoot: linked.targetRoot, journals: [linked.journals[0]] }, { confirm: true })).rejects.toMatchObject({ code: 'STATE_RETENTION_PLAN_INELIGIBLE' })
      expect(await readFile(path.join(real, FILE))).toEqual(linked.ptcBytes)
    }
    expect(await readFile(linked.targetPtcFile)).toEqual(linked.ptcBytes)
  })
})
