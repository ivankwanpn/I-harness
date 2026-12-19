import { cp, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  STATE_MIGRATION_INTENT_FILE,
  STATE_RETENTION_CONFIRM_TOKEN,
  applyStateJournalRetention,
  boundFeatureJournal,
  ensureStateRoot,
  localWorkspace,
  migrateBoundStateJournals,
  planStateJournalRetention,
  readStateRoot,
  recoverStateJournalMigration,
  stateRootManifestPath,
} from '@ih-neo/local-session'
import { COMMIT_LOG_GENERATION, generationFileName } from '@ih-neo/session-commit-log'

const FILE = generationFileName(COMMIT_LOG_GENERATION)
const w = 'a'.repeat(64)
const d = 'b'.repeat(64)
const birthPtc = '1'.repeat(64)
const birthGoal = '2'.repeat(64)

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-migration-recovery-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'workspace')
  await mkdir(workspace)
  const ws = await localWorkspace(workspace, { home: path.join(root, 'home') })
  onTestFinished(() => ws.close())
  const sourceRoot = path.join(root, 'source-home')
  const targetRoot = path.join(root, 'target-home')
  await ensureStateRoot(sourceRoot)
  const ptcHeader = { kind: 'ih-neo/ptc-runs', schema: 1, sessionId: 'recovery-ptc', birth: birthPtc }
  const goalHeader = { kind: 'ih-neo/goal-v3-run', schema: 1, sessionId: 'recovery-goal', birth: birthGoal }
  const ptcRoot = path.join(sourceRoot, 'ptc-runs', w, d)
  const goalRoot = path.join(sourceRoot, 'goal-v3-runs', w, d)
  const ptc = boundFeatureJournal(ws.storage, ptcRoot, birthPtc, ptcHeader, { stateRoot: sourceRoot })
  const goal = boundFeatureJournal(ws.storage, goalRoot, birthGoal, goalHeader, { stateRoot: sourceRoot })
  await ptc.append(0, { run: 'recover-one' })
  await ptc.append(1, { run: 'recover-two' })
  await goal.append(0, { version: 1, ticket: 'recover-goal' })
  const journals = [
    { area: 'ptc-runs', relativePath: `ptc-runs/${w}/${d}/${birthPtc}` },
    { area: 'goal-v3-runs', relativePath: `goal-v3-runs/${w}/${d}/${birthGoal}` },
  ]
  const ptcFile = path.join(ptcRoot, birthPtc, FILE)
  const goalFile = path.join(goalRoot, birthGoal, FILE)
  return {
    root, ws, sourceRoot, targetRoot, journals,
    stateId: (await readStateRoot(sourceRoot)).stateId,
    ptcHeader, goalHeader, ptcRoot, goalRoot, ptcFile, goalFile,
    ptcBytes: await readFile(ptcFile),
    goalBytes: await readFile(goalFile),
    intentFile: path.join(sourceRoot, STATE_MIGRATION_INTENT_FILE),
    targetPtcFile: path.join(targetRoot, `ptc-runs/${w}/${d}/${birthPtc}`, FILE),
    targetGoalFile: path.join(targetRoot, `goal-v3-runs/${w}/${d}/${birthGoal}`, FILE),
  }
}

const activeRoots = async (f) => {
  const roots = []
  if (await readStateRoot(f.sourceRoot)) roots.push('source')
  if (await readStateRoot(f.targetRoot)) roots.push('target')
  return roots
}
const exists = async (file) => stat(file).then(() => true).catch((cause) => cause.code === 'ENOENT' ? false : Promise.reject(cause))

describe('crash-recoverable bound journal migration', () => {
  for (const point of ['afterIntent', 'afterRevoke', 'afterPublish']) {
    it(`checkpoint ${point}: at most one active manifest, retry recovers without data loss, preserves bytes and releases leases`, async () => {
      const f = await setup()
      await expect(migrateBoundStateJournals(
        { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals },
        { testCrashAt: point },
      )).rejects.toMatchObject({ code: 'STATE_MIGRATION_TEST_CRASH', testCrash: true, crashAt: point })
      const intent = JSON.parse(await readFile(f.intentFile, 'utf8'))
      expect(intent).toMatchObject({
        version: 1, kind: 'ih-neo/state-migration-intent', stateId: f.stateId,
        sourceRoot: f.sourceRoot, targetRoot: f.targetRoot,
      })
      const stagingRoot = intent.stagingRoot
      const revokedMarker = intent.revokedMarker
      expect(path.dirname(stagingRoot)).toBe(path.dirname(f.targetRoot))
      expect(path.dirname(revokedMarker)).toBe(f.sourceRoot)
      if (point === 'afterIntent') {
        expect(await activeRoots(f)).toEqual(['source'])
        expect(await exists(stagingRoot)).toBe(true)
        expect(await exists(revokedMarker)).toBe(false)
      } else if (point === 'afterRevoke') {
        expect(await activeRoots(f)).toEqual([])
        expect(await exists(stagingRoot)).toBe(true)
        expect(await exists(revokedMarker)).toBe(true)
        expect(await readStateRoot(f.targetRoot)).toBeNull()
      } else {
        expect(await activeRoots(f)).toEqual(['target'])
        expect(await exists(stagingRoot)).toBe(false)
        expect(await exists(revokedMarker)).toBe(true)
        expect(await readFile(f.targetPtcFile)).toEqual(f.ptcBytes)
        expect(await readFile(f.targetGoalFile)).toEqual(f.goalBytes)
      }
      // Retry same migration auto-recovers the durable intent.
      const recovered = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals })
      expect(recovered).toMatchObject({
        stateId: f.stateId,
        recovered: true,
        recovery: point === 'afterPublish' ? 'alreadyPublished' : 'resumed',
      })
      expect(await activeRoots(f)).toEqual(['target'])
      expect(await readStateRoot(f.targetRoot)).toMatchObject({ stateId: f.stateId })
      await expect(readStateRoot(f.sourceRoot)).resolves.toBeNull()
      await expect(readStateRoot(targetRootFor(f))).resolves.toMatchObject({ stateId: f.stateId })
      expect(await exists(f.intentFile)).toBe(false)
      expect(await exists(stagingRoot)).toBe(false)
      expect(await exists(revokedMarker)).toBe(true)
      expect(await readFile(f.ptcFile)).toEqual(f.ptcBytes)
      expect(await readFile(f.goalFile)).toEqual(f.goalBytes)
      expect(await readFile(f.targetPtcFile)).toEqual(f.ptcBytes)
      expect(await readFile(f.targetGoalFile)).toEqual(f.goalBytes)
      // Real target readers see exact original history.
      const targetPtc = boundFeatureJournal(f.ws.storage, path.join(f.targetRoot, 'ptc-runs', w, d), birthPtc, f.ptcHeader, { stateRoot: f.targetRoot })
      const targetGoal = boundFeatureJournal(f.ws.storage, path.join(f.targetRoot, 'goal-v3-runs', w, d), birthGoal, f.goalHeader, { stateRoot: f.targetRoot })
      await expect(targetPtc.read((rows, value) => rows.map(value))).resolves.toEqual([{ run: 'recover-one' }, { run: 'recover-two' }])
      await expect(targetGoal.read((rows, value) => rows.map(value))).resolves.toEqual([{ version: 1, ticket: 'recover-goal' }])
      // Migration leases were released: explicit retention now succeeds after recovery.
      const retained = await applyStateJournalRetention(
        { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals },
        { confirm: STATE_RETENTION_CONFIRM_TOKEN },
      )
      expect(retained).toMatchObject({ ok: true, applied: true })
      await expect(stat(f.ptcFile)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await readFile(f.targetPtcFile)).toEqual(f.ptcBytes)
    }, 30000)
  }

  function targetRootFor(f) { return f.targetRoot }

  it('refuses subset retention after publish until recovery has verified and cleared the original intent', async () => {
    const f = await setup()
    const input = { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals }
    const ptcOnly = { ...input, journals: [f.journals[0]] }
    await expect(migrateBoundStateJournals(input, { testCrashAt: 'afterPublish' }))
      .rejects.toMatchObject({ code: 'STATE_MIGRATION_TEST_CRASH' })
    const intent = await readFile(f.intentFile)
    const plan = await planStateJournalRetention(ptcOnly)
    expect(plan).toMatchObject({
      eligible: false, alreadyRetained: false, reason: 'pending-intent', publicMessage: expect.stringContaining('recoverStateJournalMigration'),
      journals: [{ ...f.journals[0], status: 'ineligible', reason: 'pending-intent' }],
    })
    await expect(applyStateJournalRetention(ptcOnly, { confirm: STATE_RETENTION_CONFIRM_TOKEN })).rejects.toMatchObject({
      code: 'STATE_RETENTION_PLAN_INELIGIBLE', publicMessage: plan.publicMessage, plan: { reason: 'pending-intent' },
    })
    expect(await readFile(f.intentFile)).toEqual(intent)
    expect(await readFile(f.ptcFile)).toEqual(f.ptcBytes)
    expect(await readFile(f.goalFile)).toEqual(f.goalBytes)
    expect(await readFile(f.targetPtcFile)).toEqual(f.ptcBytes)
    expect(await readFile(f.targetGoalFile)).toEqual(f.goalBytes)
    await expect(recoverStateJournalMigration(input)).resolves.toMatchObject({ recovered: true, recovery: 'alreadyPublished' })
    expect(await exists(f.intentFile)).toBe(false)
    await expect(applyStateJournalRetention(ptcOnly, { confirm: true })).resolves.toMatchObject({ ok: true, applied: true })
    expect(await exists(f.ptcFile)).toBe(false)
    expect(await readFile(f.goalFile)).toEqual(f.goalBytes)
  }, 30000)

  it('staging missing/corrupt after revoke with target absent rolls back source manifest, cleans staging+intent and reports recoverable diagnostic', async () => {
    for (const damage of ['missing', 'corrupt']) {
      const f = await setup()
      await expect(migrateBoundStateJournals(
        { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals },
        { testCrashAt: 'afterRevoke' },
      )).rejects.toMatchObject({ code: 'STATE_MIGRATION_TEST_CRASH' })
      const intent = JSON.parse(await readFile(f.intentFile, 'utf8'))
      if (damage === 'missing') await rm(intent.stagingRoot, { recursive: true })
      else await writeFile(path.join(intent.stagingRoot, 'ptc-runs', w, d, birthPtc, FILE), 'corrupt-stage')
      await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals }))
        .rejects.toMatchObject({ code: 'STATE_MIGRATION_RECOVERED_ROLLBACK', recovered: true, rolledBack: true })
      expect(await activeRoots(f)).toEqual(['source'])
      expect(await readStateRoot(f.sourceRoot)).toMatchObject({ stateId: f.stateId })
      await expect(readStateRoot(f.targetRoot)).resolves.toBeNull()
      await expect(stat(f.targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await exists(f.intentFile)).toBe(false)
      expect(await exists(intent.revokedMarker)).toBe(false)
      expect(await exists(intent.stagingRoot)).toBe(false)
      expect(await readFile(f.ptcFile)).toEqual(f.ptcBytes)
      expect(await readFile(f.goalFile)).toEqual(f.goalBytes)
      // Source can be migrated fresh after truthful rollback.
      const result = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals })
      expect(result.recovered).toBeUndefined()
      expect(await activeRoots(f)).toEqual(['target'])
    }
  }, 30000)

  it('in-process publish failure after source revoke rolls source back active, removes staging+intent and reports rolledBack without claiming success', async () => {
    const f = await setup()
    await expect(migrateBoundStateJournals(
      { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals },
      { testFailAt: 'publish' },
    )).rejects.toMatchObject({ code: 'STATE_MIGRATION_TEST_FAIL', rolledBack: true })
    expect(await activeRoots(f)).toEqual(['source'])
    expect(await readStateRoot(f.sourceRoot)).toMatchObject({ stateId: f.stateId })
    await expect(readStateRoot(f.targetRoot)).resolves.toBeNull()
    await expect(stat(f.targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await exists(f.intentFile)).toBe(false)
    expect((await readdir(f.root)).filter((name) => name.includes('.staging-') || name.includes('.recovery-locks-'))).toEqual([])
    expect(await readFile(f.ptcFile)).toEqual(f.ptcBytes)
    expect(await readFile(f.goalFile)).toEqual(f.goalBytes)
    const fresh = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals })
    expect(fresh.recovered).toBeUndefined()
    expect(await activeRoots(f)).toEqual(['target'])
    expect(await readFile(f.targetPtcFile)).toEqual(f.ptcBytes)
  }, 30000)

  it('rejects legacy both-active same stateId without intent as RECOVERY_DUAL_ACTIVE fail-closed, leaving both copies untouched', async () => {
    const f = await setup()
    await cp(f.sourceRoot, f.targetRoot, { recursive: true })
    const beforeSource = await readFile(stateRootManifestPath(f.sourceRoot))
    const beforeTarget = await readFile(stateRootManifestPath(f.targetRoot))
    await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals }))
      .rejects.toMatchObject({ code: 'RECOVERY_DUAL_ACTIVE' })
    expect(await activeRoots(f)).toEqual(['source', 'target'])
    expect(await readFile(stateRootManifestPath(f.sourceRoot))).toEqual(beforeSource)
    expect(await readFile(stateRootManifestPath(f.targetRoot))).toEqual(beforeTarget)
    expect(await readFile(f.ptcFile)).toEqual(f.ptcBytes)
    expect(await readFile(f.targetPtcFile)).toEqual(f.ptcBytes)
    expect(await exists(f.intentFile)).toBe(false)
    const recovered = await recoverStateJournalMigration({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals })
    expect(recovered).toEqual({ recovered: false, reason: 'no-intent' })
    // Legacy both-active stays untouched and is not heuristically deleted.
    expect(await activeRoots(f)).toEqual(['source', 'target'])
  })

  it('strict intent containment/journal mismatch rejects retry without deleting arbitrary paths or publishing', async () => {
    const f = await setup()
    await expect(migrateBoundStateJournals(
      { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals },
      { testCrashAt: 'afterIntent' },
    )).rejects.toMatchObject({ code: 'STATE_MIGRATION_TEST_CRASH' })
    const original = JSON.parse(await readFile(f.intentFile, 'utf8'))
    const evil = path.join(f.root, 'outside-target')
    await mkdir(evil)
    await writeFile(path.join(evil, 'keep.txt'), 'must-not-delete')
    await writeFile(f.intentFile, JSON.stringify({ ...original, stagingRoot: evil }) + '\n')
    await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals }))
      .rejects.toMatchObject({ code: 'STATE_MIGRATION_INTENT_INVALID' })
    expect(await readFile(path.join(evil, 'keep.txt'), 'utf8')).toBe('must-not-delete')
    expect(await activeRoots(f)).toEqual(['source'])
    // Restore valid intent, then retry with a different journal set => explicit mismatch.
    await writeFile(f.intentFile, JSON.stringify(original) + '\n')
    await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: [f.journals[0]] }))
      .rejects.toMatchObject({ code: 'STATE_MIGRATION_INTENT_MISMATCH' })
    expect(await activeRoots(f)).toEqual(['source'])
    const recovered = await recoverStateJournalMigration({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals })
    expect(recovered).toMatchObject({ recovered: true, recovery: 'resumed', stateId: f.stateId })
    expect(await activeRoots(f)).toEqual(['target'])
  }, 30000)
})
