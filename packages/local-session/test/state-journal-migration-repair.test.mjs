import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, rm, rmdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  STATE_MIGRATION_INTENT_FILE,
  STATE_REPAIR_CONFIRM_TOKEN,
  STATE_RETENTION_CONFIRM_TOKEN,
  applyStateJournalRepair,
  applyStateJournalRetention,
  boundFeatureJournal,
  ensureStateRoot,
  localWorkspace,
  migrateBoundStateJournals,
  planStateJournalRepair,
  planStateJournalRetention,
  ptcMode,
  readStateRoot,
  recoverStateJournalMigration,
  sessionGoalV3,
  stateRootManifestPath,
} from '@ih-neo/local-session'
import { COMMIT_LOG_GENERATION, generationFileName } from '@ih-neo/session-commit-log'
import { featureJournal } from '../src/feature-journal.mjs'

const FILE = generationFileName(COMMIT_LOG_GENERATION)
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const w = 'a'.repeat(64)
const d = 'b'.repeat(64)
const birthPtc = '1'.repeat(64)
const birthGoal = '2'.repeat(64)
const birthGoals = '3'.repeat(64)

async function workspaceFixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-migration-repair-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'workspace')
  await mkdir(workspace)
  const ws = await localWorkspace(workspace, { home: path.join(root, 'home') })
  onTestFinished(() => ws.close())
  return { root, ws, sourceRoot: path.join(root, 'source-home'), targetRoot: path.join(root, 'target-home') }
}

async function tree(root) {
  try {
    return (await readdir(root, { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(root, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'))
      .sort()
  } catch (cause) {
    if (cause?.code === 'ENOENT') return []
    throw cause
  }
}

const exists = async (file) => stat(file).then(() => true).catch((cause) => (cause.code === 'ENOENT' ? false : Promise.reject(cause)))

async function seedRunPair(f, { includeGoals = false } = {}) {
  await ensureStateRoot(f.sourceRoot)
  const ptcHeader = { kind: 'ih-neo/ptc-runs', schema: 1, sessionId: 'repair-ptc', birth: birthPtc }
  const goalHeader = { kind: 'ih-neo/goal-v3-run', schema: 1, sessionId: 'repair-goal', birth: birthGoal }
  const ptcRoot = path.join(f.sourceRoot, 'ptc-runs', w, d)
  const goalRoot = path.join(f.sourceRoot, 'goal-v3-runs', w, d)
  const ptc = boundFeatureJournal(f.ws.storage, ptcRoot, birthPtc, ptcHeader, { stateRoot: f.sourceRoot })
  const goal = boundFeatureJournal(f.ws.storage, goalRoot, birthGoal, goalHeader, { stateRoot: f.sourceRoot })
  await ptc.append(0, { run: 'ptc-one' })
  await ptc.append(1, { run: 'ptc-two' })
  await goal.append(0, { version: 1, ticket: 'goal-ticket' })
  const ptcRel = `ptc-runs/${w}/${d}/${birthPtc}`
  const goalRel = `goal-v3-runs/${w}/${d}/${birthGoal}`
  const journals = [
    { area: 'ptc-runs', relativePath: ptcRel },
    { area: 'goal-v3-runs', relativePath: goalRel },
  ]
  const result = {
    ptcHeader, goalHeader, ptcRoot, goalRoot, ptcRel, goalRel, journals,
    ptcFile: path.join(f.sourceRoot, ptcRel, FILE),
    goalFile: path.join(f.sourceRoot, goalRel, FILE),
    targetPtcFile: path.join(f.targetRoot, ptcRel, FILE),
    targetGoalFile: path.join(f.targetRoot, goalRel, FILE),
  }
  if (includeGoals) {
    const goalsHeader = { kind: 'ih-neo/session-goal-v3', schema: 1, sessionId: 'repair-goals-v3', birth: birthGoals }
    const goalsRoot = path.join(f.sourceRoot, 'goals-v3', w, d)
    const store = sessionGoalV3(f.ws.storage, goalsRoot, 'repair-goals-v3', birthGoals, async () => {}, { stateRoot: f.sourceRoot })
    await store.command('goal-repair-1', () => ({
      type: 'create', actor: 'user', commandId: 'goal-repair-1', expected: null,
      objective: 'Repair-forward goal', maxGoalRounds: 3, budgetTokens: 700,
    }))
    const goalsRel = `goals-v3/${w}/${d}/${birthGoals}`
    result.goalsHeader = goalsHeader
    result.goalsRoot = goalsRoot
    result.goalsRel = goalsRel
    result.goalsFile = path.join(f.sourceRoot, goalsRel, FILE)
    result.targetGoalsFile = path.join(f.targetRoot, goalsRel, FILE)
    result.goalsStateBefore = await store.state()
    result.journals = [...journals, { area: 'goals-v3', relativePath: goalsRel }]
  }
  return result
}

async function partialFixture({ includeGoals = false } = {}) {
  const f = await workspaceFixture()
  const seeded = await seedRunPair(f, { includeGoals })
  const stateId = (await readStateRoot(f.sourceRoot)).stateId
  const ptcBytes = await readFile(seeded.ptcFile)
  const goalBytes = await readFile(seeded.goalFile)
  const goalsBytes = includeGoals ? await readFile(seeded.goalsFile) : null
  const migrated = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: seeded.journals })
  expect(migrated.stateId).toBe(stateId)
  await rm(path.join(f.targetRoot, 'goal-v3-runs'), { recursive: true })
  if (includeGoals) await rm(path.join(f.targetRoot, 'goals-v3'), { recursive: true })
  const revokedMarker = (await readdir(f.sourceRoot)).find((name) => name.startsWith('.ih-neo-state.revoked-'))
  return {
    ...f, ...seeded, stateId, ptcBytes, goalBytes, goalsBytes,
    intentFile: path.join(f.sourceRoot, STATE_MIGRATION_INTENT_FILE),
    revokedMarker: path.join(f.sourceRoot, revokedMarker),
    manifestBytes: await readFile(stateRootManifestPath(f.targetRoot)),
  }
}

async function realReadTarget(f, area) {
  if (area === 'ptc-runs') {
    const reader = boundFeatureJournal(f.ws.storage, path.join(f.targetRoot, 'ptc-runs', w, d), birthPtc, f.ptcHeader, { stateRoot: f.targetRoot })
    await expect(reader.read((rows, value) => rows.map(value))).resolves.toEqual([{ run: 'ptc-one' }, { run: 'ptc-two' }])
  } else if (area === 'goal-v3-runs') {
    const reader = boundFeatureJournal(f.ws.storage, path.join(f.targetRoot, 'goal-v3-runs', w, d), birthGoal, f.goalHeader, { stateRoot: f.targetRoot })
    await expect(reader.read((rows, value) => rows.map(value))).resolves.toEqual([{ version: 1, ticket: 'goal-ticket' }])
  } else {
    const store = sessionGoalV3(f.ws.storage, path.join(f.targetRoot, 'goals-v3', w, d), 'repair-goals-v3', birthGoals, async () => {}, { stateRoot: f.targetRoot })
    expect(await store.state()).toEqual(f.goalsStateBefore)
  }
}

describe('fresh migration complete-coverage inventory', () => {
  it('rejects selecting only real bound ptc-mode while goals-v3 is owned, lists exact missing locator/CLI addition, writes nothing, then succeeds when complete', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'neo-coverage-ptc-goal-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const workspace = path.join(root, 'workspace')
    await mkdir(workspace)
    const sourceRoot = path.join(root, 'source-home')
    const targetRoot = path.join(root, 'target-home')
    const ws = await localWorkspace(workspace, { home: sourceRoot })
    onTestFinished(() => ws.close())
    const wKey = path.basename(ws.root)
    const modeBirth = '4'.repeat(64)
    const goalBirth = '5'.repeat(64)
    const modeRoot = path.join(ws.root, '.ptc-mode')
    const mode = ptcMode(ws.storage, modeRoot, 'session-ptc-mode', modeBirth, undefined, { stateRoot: sourceRoot })
    await mode.set(true)
    const goalRoot = path.join(sourceRoot, 'goals-v3', wKey, ws.directoryId)
    const goalStore = sessionGoalV3(ws.storage, goalRoot, 'session-goal-v3', goalBirth, async () => {}, { stateRoot: sourceRoot })
    await goalStore.command('goal-1', () => ({
      type: 'create', actor: 'user', commandId: 'goal-1', expected: null,
      objective: 'Complete coverage goal', maxGoalRounds: 3, budgetTokens: 800,
    }))
    const goalState = await goalStore.state()
    const modeRel = `sessions/${wKey}/.ptc-mode/${modeBirth}`
    const goalRel = `goals-v3/${wKey}/${ws.directoryId}/${goalBirth}`
    const modeFile = path.join(sourceRoot, modeRel, FILE)
    const goalFile = path.join(sourceRoot, goalRel, FILE)
    const manifestBytes = await readFile(stateRootManifestPath(sourceRoot))
    const sourceBefore = await tree(sourceRoot)
    const modeBytes = await readFile(modeFile)
    const goalBytes = await readFile(goalFile)
    const stateId = (await readStateRoot(sourceRoot)).stateId

    const error = await migrateBoundStateJournals({
      sourceRoot, targetRoot,
      journals: [{ area: 'ptc-mode', relativePath: modeRel }],
    }).then(() => null, (cause) => cause)
    expect(error).toMatchObject({ code: 'STATE_MIGRATION_INCOMPLETE_COVERAGE', missing: [{ area: 'goals-v3', relativePath: goalRel }] })
    expect(error.publicMessage).toContain(`goals-v3:${goalRel}`)
    expect(error.publicMessage).toContain(`--journal goals-v3:${goalRel}`)
    expect(await readFile(modeFile)).toEqual(modeBytes)
    expect(await readFile(goalFile)).toEqual(goalBytes)
    expect(await readFile(stateRootManifestPath(sourceRoot))).toEqual(manifestBytes)
    expect(await tree(sourceRoot)).toEqual(sourceBefore)
    await expect(stat(targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await exists(path.join(sourceRoot, STATE_MIGRATION_INTENT_FILE))).toBe(false)
    expect((await readdir(root)).filter((name) => name.includes('.staging-') || name.includes('.locks-'))).toEqual([])

    const migrated = await migrateBoundStateJournals({
      sourceRoot, targetRoot,
      journals: [
        { area: 'ptc-mode', relativePath: modeRel },
        { area: 'goals-v3', relativePath: goalRel },
      ],
    })
    expect(migrated.stateId).toBe(stateId)
    expect(await readStateRoot(targetRoot)).toEqual({ kind: 'ih-neo/state-root', schema: 1, stateId })
    const targetMode = ptcMode(ws.storage, path.join(targetRoot, 'sessions', wKey, '.ptc-mode'), 'session-ptc-mode', modeBirth, undefined, { stateRoot: targetRoot })
    await expect(targetMode.read()).resolves.toMatchObject({ enabled: true })
    const targetGoal = sessionGoalV3(ws.storage, path.join(targetRoot, 'goals-v3', wKey, ws.directoryId), 'session-goal-v3', goalBirth, async () => {}, { stateRoot: targetRoot })
    expect(await targetGoal.state()).toEqual(goalState)
  })

  it('requires complete selection across multiple owned journals/areas in deterministic sorted missing order', async () => {
    const f = await workspaceFixture()
    await ensureStateRoot(f.sourceRoot)
    const ptcRoot = path.join(f.sourceRoot, 'ptc-runs', w, d)
    const goalRoot = path.join(f.sourceRoot, 'goal-v3-runs', w, d)
    const birthThird = '6'.repeat(64)
    const ptc = boundFeatureJournal(f.ws.storage, ptcRoot, birthPtc, { kind: 'ih-neo/ptc-runs', schema: 1, sessionId: 'multi-ptc', birth: birthPtc }, { stateRoot: f.sourceRoot })
    const third = boundFeatureJournal(f.ws.storage, ptcRoot, birthThird, { kind: 'ih-neo/ptc-runs', schema: 1, sessionId: 'multi-ptc-2', birth: birthThird }, { stateRoot: f.sourceRoot })
    const goal = boundFeatureJournal(f.ws.storage, goalRoot, birthGoal, { kind: 'ih-neo/goal-v3-run', schema: 1, sessionId: 'multi-goal', birth: birthGoal }, { stateRoot: f.sourceRoot })
    await ptc.append(0, { run: 1 })
    await third.append(0, { run: 3 })
    await goal.append(0, { version: 1, ticket: 'multi' })
    const first = { area: 'ptc-runs', relativePath: `ptc-runs/${w}/${d}/${birthPtc}` }
    const second = { area: 'goal-v3-runs', relativePath: `goal-v3-runs/${w}/${d}/${birthGoal}` }
    const thirdLoc = { area: 'ptc-runs', relativePath: `ptc-runs/${w}/${d}/${birthThird}` }
    const error1 = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: [first] }).then(() => null, (cause) => cause)
    expect(error1.code).toBe('STATE_MIGRATION_INCOMPLETE_COVERAGE')
    expect(error1.missing).toEqual([second, thirdLoc])
    expect(error1.publicMessage).toContain(`--journal goal-v3-runs:${second.relativePath}`)
    expect(error1.publicMessage).toContain(`--journal ptc-runs:${thirdLoc.relativePath}`)
    expect(error1.publicMessage.indexOf(second.relativePath)).toBeLessThan(error1.publicMessage.indexOf(thirdLoc.relativePath))
    const error2 = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: [first, second] }).then(() => null, (cause) => cause)
    expect(error2.missing).toEqual([thirdLoc])
    await expect(stat(f.targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await exists(path.join(f.sourceRoot, STATE_MIGRATION_INTENT_FILE))).toBe(false)
    const result = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: [first, second, thirdLoc] })
    expect(result.journals).toHaveLength(3)
    expect(await readFile(path.join(f.targetRoot, thirdLoc.relativePath, FILE))).not.toHaveLength(0)
    expect(await readFile(path.join(f.targetRoot, second.relativePath, FILE))).not.toHaveLength(0)
  })

  it('ignores valid legacy/unbound, foreign-stateId and unrelated session/arbitrary candidates while copying only selected owned journals', async () => {
    const f = await workspaceFixture()
    await ensureStateRoot(f.sourceRoot)
    const ptcHeader = { kind: 'ih-neo/ptc-runs', schema: 1, sessionId: 'owned-ptc', birth: birthPtc }
    const owned = boundFeatureJournal(f.ws.storage, path.join(f.sourceRoot, 'ptc-runs', w, d), birthPtc, ptcHeader, { stateRoot: f.sourceRoot })
    await owned.append(0, { run: 'owned' })
    const birthLegacy = '7'.repeat(64)
    const legacy = featureJournal(f.ws.storage, path.join(f.sourceRoot, 'ptc-runs', w, d), birthLegacy, { kind: 'ih-neo/ptc-runs', schema: 1, sessionId: 'legacy-ptc', birth: birthLegacy })
    await legacy.append(0, { run: 'legacy' })
    const foreignRoot = path.join(f.root, 'foreign-home')
    await ensureStateRoot(foreignRoot)
    const birthForeign = '8'.repeat(64)
    const foreign = boundFeatureJournal(f.ws.storage, path.join(foreignRoot, 'ptc-runs', w, d), birthForeign, { kind: 'ih-neo/ptc-runs', schema: 1, sessionId: 'foreign-ptc', birth: birthForeign }, { stateRoot: foreignRoot })
    await foreign.append(0, { run: 'foreign' })
    await cp(path.join(foreignRoot, 'ptc-runs', w, d, birthForeign), path.join(f.sourceRoot, 'ptc-runs', w, d, birthForeign), { recursive: true })
    // Unrelated session history, arbitrary dirs, wrong-role service subtrees and out-of-shape names are never scanned.
    const sibling = path.join(f.sourceRoot, 'sessions', w, 'session-sibling', FILE)
    await mkdir(path.dirname(sibling), { recursive: true })
    await writeFile(sibling, 'unrelated-session-history\n')
    const arbitrary = path.join(f.sourceRoot, 'other-logs', w, d, 'not-a-journal', FILE)
    await mkdir(path.dirname(arbitrary), { recursive: true })
    await writeFile(arbitrary, 'corrupt but out of scope\n')
    const wrongRole = path.join(f.sourceRoot, 'sessions', w, '.teammates-service', 'dededededededede', 'unrelated-role', 'e'.repeat(64), FILE)
    await mkdir(path.dirname(wrongRole), { recursive: true })
    await writeFile(wrongRole, 'not a commit header\n')
    const wrongShape = path.join(f.sourceRoot, 'sessions', w, '.teammates-service', 'nothex', 'ledger', 'e'.repeat(64), FILE)
    await mkdir(path.dirname(wrongShape), { recursive: true })
    await writeFile(wrongShape, 'not a commit header\n')
    const siblingMode = path.join(f.sourceRoot, 'sessions', w, '.ptc-mode', 'short', FILE)
    await mkdir(path.dirname(siblingMode), { recursive: true })
    await writeFile(siblingMode, 'not a commit header\n')
    const ownedLoc = { area: 'ptc-runs', relativePath: `ptc-runs/${w}/${d}/${birthPtc}` }
    const result = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: [ownedLoc] })
    expect(result.journals).toHaveLength(1)
    expect(await tree(f.targetRoot)).toEqual([
      '.ih-neo-state.json',
      `ptc-runs/${w}/${d}/${birthPtc}/${FILE}`.split('/').join('/'),
    ].sort())
    expect(await readFile(path.join(f.sourceRoot, ownedLoc.relativePath, FILE))).toEqual(await readFile(path.join(f.targetRoot, ownedLoc.relativePath, FILE)))
    expect(await exists(path.join(f.targetRoot, 'ptc-runs', w, d, birthLegacy))).toBe(false)
    expect(await exists(path.join(f.targetRoot, 'ptc-runs', w, d, birthForeign))).toBe(false)
    expect(await exists(path.join(f.targetRoot, 'sessions'))).toBe(false)
    expect(await readFile(sibling, 'utf8')).toBe('unrelated-session-history\n')
  })

  it('fails closed STATE_MIGRATION_COVERAGE_UNKNOWN for corrupt expected-shape headers and missing generations before effects', async () => {
    const f = await workspaceFixture()
    await ensureStateRoot(f.sourceRoot)
    const corruptRel = `goal-v3-runs/${w}/${d}/${birthGoal}`
    const corruptFile = path.join(f.sourceRoot, corruptRel, FILE)
    await mkdir(path.dirname(corruptFile), { recursive: true })
    await writeFile(corruptFile, 'corrupt-unclassifiable-header\n')
    const manifestBefore = await readFile(stateRootManifestPath(f.sourceRoot))
    const err = await migrateBoundStateJournals({
      sourceRoot: f.sourceRoot, targetRoot: f.targetRoot,
      journals: [{ area: 'ptc-runs', relativePath: `ptc-runs/${w}/${d}/${birthPtc}` }],
    }).then(() => null, (cause) => cause)
    expect(err).toMatchObject({ code: 'STATE_MIGRATION_COVERAGE_UNKNOWN', reason: 'corrupt-header' })
    expect(`${err.path}:${err.reason}`).toContain(corruptRel)
    expect(err.publicMessage).toContain(`${corruptRel}/${FILE}`)
    expect(await readFile(stateRootManifestPath(f.sourceRoot))).toEqual(manifestBefore)
    await expect(stat(f.targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await exists(path.join(f.sourceRoot, STATE_MIGRATION_INTENT_FILE))).toBe(false)
    await rm(corruptFile)
    const missingGenErr = await migrateBoundStateJournals({
      sourceRoot: f.sourceRoot, targetRoot: f.targetRoot,
      journals: [{ area: 'ptc-runs', relativePath: `ptc-runs/${w}/${d}/${birthPtc}` }],
    }).then(() => null, (cause) => cause)
    expect(missingGenErr).toMatchObject({ code: 'STATE_MIGRATION_COVERAGE_UNKNOWN', reason: 'missing-generation' })
    expect(missingGenErr.path).toContain(corruptRel)
    expect(await exists(path.join(f.sourceRoot, STATE_MIGRATION_INTENT_FILE))).toBe(false)
    await expect(stat(f.targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('repeats the inventory under held leases after staging and aborts before intent/revocation when a new owned journal appears', async () => {
    const f = await workspaceFixture()
    await ensureStateRoot(f.sourceRoot)
    const birthNew = '9'.repeat(64)
    const ptcRoot = path.join(f.sourceRoot, 'ptc-runs', w, d)
    const ptc = boundFeatureJournal(f.ws.storage, ptcRoot, birthPtc, { kind: 'ih-neo/ptc-runs', schema: 1, sessionId: 'lease-ptc', birth: birthPtc }, { stateRoot: f.sourceRoot })
    await ptc.append(0, { run: 'before' })
    const locator = { area: 'ptc-runs', relativePath: `ptc-runs/${w}/${d}/${birthPtc}` }
    const manifestBefore = await readFile(stateRootManifestPath(f.sourceRoot))
    const newRel = `goal-v3-runs/${w}/${d}/${birthNew}`
    const error = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: [locator] }, {
      afterStage: async () => {
        const added = boundFeatureJournal(f.ws.storage, path.join(f.sourceRoot, 'goal-v3-runs', w, d), birthNew, { kind: 'ih-neo/goal-v3-run', schema: 1, sessionId: 'late-goal', birth: birthNew }, { stateRoot: f.sourceRoot })
        await added.append(0, { version: 1, ticket: 'late' })
      },
    }).then(() => null, (cause) => cause)
    expect(error).toMatchObject({ code: 'STATE_MIGRATION_INCOMPLETE_COVERAGE', missing: [{ area: 'goal-v3-runs', relativePath: newRel }] })
    expect(error.publicMessage).toContain(`--journal goal-v3-runs:${newRel}`)
    expect(await readFile(stateRootManifestPath(f.sourceRoot))).toEqual(manifestBefore)
    expect(await readStateRoot(f.sourceRoot)).toMatchObject({ stateId: expect.any(String) })
    expect(await exists(path.join(f.sourceRoot, STATE_MIGRATION_INTENT_FILE))).toBe(false)
    expect((await readdir(f.sourceRoot)).filter((name) => name.startsWith('.ih-neo-state.revoked-'))).toEqual([])
    await expect(stat(f.targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await readdir(f.root)).filter((name) => name.includes('.staging-') || name.includes('.locks-'))).toEqual([])
    const retried = await migrateBoundStateJournals({
      sourceRoot: f.sourceRoot, targetRoot: f.targetRoot,
      journals: [locator, { area: 'goal-v3-runs', relativePath: newRel }],
    })
    expect(retried.journals).toHaveLength(2)
    expect(await readFile(path.join(f.targetRoot, newRel, FILE))).not.toHaveLength(0)
  })
})

describe('recovery guards for old partial durable intents', () => {
  async function setupPartialIntent(point) {
    const f = await workspaceFixture()
    const seeded = await seedRunPair(f)
    const stateId = (await readStateRoot(f.sourceRoot)).stateId
    await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: seeded.journals }, { testCrashAt: point }))
      .rejects.toMatchObject({ code: 'STATE_MIGRATION_TEST_CRASH' })
    const intentFile = path.join(f.sourceRoot, STATE_MIGRATION_INTENT_FILE)
    const intent = JSON.parse(await readFile(intentFile, 'utf8'))
    if (point === 'afterPublish') {
      await rm(path.join(f.targetRoot, 'goal-v3-runs'), { recursive: true })
    } else {
      await rm(path.join(intent.stagingRoot, 'goal-v3-runs'), { recursive: true })
    }
    intent.journals = intent.journals.filter((item) => item.area === 'ptc-runs')
    await writeFile(intentFile, JSON.stringify(intent) + '\n')
    return {
      ...f, ...seeded, stateId, intentFile, intent, ptcOnly: [seeded.journals[0]],
      revokedMarker: intent.revokedMarker,
    }
  }

  for (const point of ['afterIntent', 'afterRevoke']) {
    it(`${point}: old partial intent with inactive target rolls source back active with explicit incomplete-coverage diagnostic, then full retry succeeds`, async () => {
      const f = await setupPartialIntent(point)
      const ptcBytes = await readFile(f.ptcFile)
      const goalBytes = await readFile(f.goalFile)
      const error = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.ptcOnly }).then(() => null, (cause) => cause)
      expect(error).toMatchObject({
        code: 'STATE_MIGRATION_RECOVERED_ROLLBACK',
        recovered: true,
        rolledBack: true,
        diagnostic: 'STATE_MIGRATION_INCOMPLETE_COVERAGE',
        coverageCode: 'STATE_MIGRATION_INCOMPLETE_COVERAGE',
        missing: [{ area: 'goal-v3-runs', relativePath: f.goalRel }],
      })
      expect(await readStateRoot(f.sourceRoot)).toMatchObject({ stateId: f.stateId })
      await expect(stat(f.targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await exists(f.intentFile)).toBe(false)
      expect(await exists(f.intent.stagingRoot)).toBe(false)
      expect(await exists(f.intent.revokedMarker)).toBe(false)
      expect(await readFile(f.ptcFile)).toEqual(ptcBytes)
      expect(await readFile(f.goalFile)).toEqual(goalBytes)
      const fresh = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals })
      expect(fresh.recovered).toBeUndefined()
      expect(await readFile(f.targetPtcFile)).toEqual(ptcBytes)
      expect(await readFile(f.targetGoalFile)).toEqual(goalBytes)
    })
  }

  it('afterPublish: old partial intent with active incomplete target fails STATE_MIGRATION_PARTIAL_STATE preserving target/intent and never returns alreadyPublished', async () => {
    const f = await setupPartialIntent('afterPublish')
    const ptcBytes = await readFile(f.ptcFile)
    const sourceBytes = await readFile(f.goalFile)
    const intentBytes = await readFile(f.intentFile)
    for (const invoke of [
      () => recoverStateJournalMigration({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.ptcOnly }),
      () => migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.ptcOnly }),
    ]) {
      const error = await invoke().then(() => null, (cause) => cause)
      expect(error).toMatchObject({
        code: 'STATE_MIGRATION_PARTIAL_STATE',
        stateId: f.stateId,
        missing: [{ area: 'goal-v3-runs', relativePath: f.goalRel }],
        pendingIntent: true,
        manualReviewRequired: true,
      })
      expect(error.publicMessage).toContain(`goal-v3-runs:${f.goalRel}`)
      expect(error.publicMessage).toMatch(/manual review/i)
      expect(error.publicMessage).toMatch(/pending durable intent/i)
      expect(error.publicMessage).toMatch(/nothing is deleted automatically before explicit operator confirmation/i)
      expect(error.publicMessage).toMatch(/only after the intent is explicitly resolved/i)
      expect(error.rolledBack).toBeUndefined()
    }
    expect(await readFile(f.intentFile)).toEqual(intentBytes)
    expect(await readStateRoot(f.targetRoot)).toMatchObject({ stateId: f.stateId })
    await expect(readStateRoot(f.sourceRoot)).resolves.toBeNull()
    expect(await exists(f.revokedMarker)).toBe(true)
    expect(await readFile(f.targetPtcFile)).toEqual(ptcBytes)
    await expect(stat(f.targetGoalFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(f.ptcFile)).toEqual(ptcBytes)
    expect(await readFile(f.goalFile)).toEqual(sourceBytes)
    // Pending intent is evidence and blocks automatic repair-forward until handled explicitly.
    const repairPlan = await planStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot })
    expect(repairPlan).toMatchObject({ eligible: false, alreadyComplete: false, reason: 'pending-intent' })
    await expect(applyStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot }, { confirm: STATE_REPAIR_CONFIRM_TOKEN }))
      .rejects.toMatchObject({ code: 'STATE_REPAIR_PLAN_INELIGIBLE' })
    expect(await readFile(f.intentFile)).toEqual(intentBytes)
  })
})

describe('explicit repair-forward of already-partial completed migrations', () => {
  it('retention blocks source PTC duplicate cleanup with pending-repair while owned Goal is missing from target, and allows cleanup only after repair-forward completes', async () => {
    const f = await partialFixture()
    const ptcOnly = [f.journals[0]]
    const blockedPlan = await planStateJournalRetention({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: ptcOnly })
    expect(blockedPlan).toMatchObject({ ok: true, eligible: false, alreadyRetained: false, reason: 'pending-repair' })
    expect(blockedPlan.journals).toEqual([
      expect.objectContaining({
        area: 'ptc-runs',
        relativePath: f.ptcRel,
        status: 'ineligible',
        reason: 'pending-repair',
        errorCode: 'STATE_RETENTION_PENDING_REPAIR',
        pendingRepair: [{ area: 'goal-v3-runs', relativePath: f.goalRel }],
      }),
    ])
    await expect(applyStateJournalRetention(
      { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: ptcOnly },
      { confirm: STATE_RETENTION_CONFIRM_TOKEN },
    )).rejects.toMatchObject({ code: 'STATE_RETENTION_PLAN_INELIGIBLE' })
    expect(await readFile(f.ptcFile)).toEqual(f.ptcBytes)
    expect(await readFile(f.targetPtcFile)).toEqual(f.ptcBytes)
    expect(await exists(f.goalFile)).toBe(true)
    await expect(stat(f.targetGoalFile)).rejects.toMatchObject({ code: 'ENOENT' })
    // Repair Goal first; retention still sees source PTC duplicate intact and only then allows cleanup.
    const repaired = await applyStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot }, { confirm: STATE_REPAIR_CONFIRM_TOKEN })
    expect(repaired).toMatchObject({ ok: true, applied: true, stateId: f.stateId })
    expect(await readFile(f.targetGoalFile)).toEqual(f.goalBytes)
    const readyPlan = await planStateJournalRetention({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: ptcOnly })
    expect(readyPlan).toMatchObject({ ok: true, eligible: true, alreadyRetained: false })
    expect(readyPlan.journals).toEqual([
      expect.objectContaining({ area: 'ptc-runs', relativePath: f.ptcRel, status: 'eligible', sha256: sha(f.ptcBytes), bytes: f.ptcBytes.length }),
    ])
    const retained = await applyStateJournalRetention(
      { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: ptcOnly },
      { confirm: STATE_RETENTION_CONFIRM_TOKEN },
    )
    expect(retained).toMatchObject({ ok: true, applied: true })
    await expect(stat(f.ptcFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(f.targetPtcFile)).toEqual(f.ptcBytes)
    expect(await readFile(f.targetGoalFile)).toEqual(f.goalBytes)
  })

  it('old retained-first state (PTC source generation already removed leaving empty owner dir, target valid) repairs missing Goal; PTC is already-present/source-retained, read-only plan, source stays revoked, repeat idempotent', async () => {
    const f = await partialFixture()
    await rm(f.ptcFile)
    expect(await readdir(path.dirname(f.ptcFile))).toEqual([])
    const sourceBefore = await tree(f.sourceRoot)
    const targetBefore = await tree(f.targetRoot)
    const plan = await planStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot })
    expect(plan).toMatchObject({ ok: true, stateId: f.stateId, eligible: true, alreadyComplete: false })
    expect(plan.journals).toEqual([
      { area: 'goal-v3-runs', relativePath: f.goalRel, status: 'missing', sha256: sha(f.goalBytes), bytes: f.goalBytes.length },
      { area: 'ptc-runs', relativePath: f.ptcRel, status: 'already-present', reason: 'source-retained', retained: true, sha256: sha(f.ptcBytes), bytes: f.ptcBytes.length },
    ])
    expect(await tree(f.sourceRoot)).toEqual(sourceBefore)
    expect(await tree(f.targetRoot)).toEqual(targetBefore)
    const explicitGoal = await planStateJournalRepair({
      sourceRoot: f.sourceRoot, targetRoot: f.targetRoot,
      journals: [{ area: 'goal-v3-runs', relativePath: f.goalRel }],
    })
    expect(explicitGoal).toMatchObject({ ok: true, eligible: true, alreadyComplete: false })
    expect(explicitGoal.journals).toEqual([
      { area: 'goal-v3-runs', relativePath: f.goalRel, status: 'missing', sha256: sha(f.goalBytes), bytes: f.goalBytes.length },
    ])
    const applied = await applyStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot }, { confirm: STATE_REPAIR_CONFIRM_TOKEN })
    expect(applied).toMatchObject({ ok: true, applied: true, stateId: f.stateId })
    expect(applied.results).toEqual([
      { area: 'goal-v3-runs', relativePath: f.goalRel, status: 'repaired', sha256: sha(f.goalBytes), bytes: f.goalBytes.length },
      { area: 'ptc-runs', relativePath: f.ptcRel, status: 'already-present', sha256: sha(f.ptcBytes), bytes: f.ptcBytes.length, retained: true },
    ])
    expect(await readFile(f.targetGoalFile)).toEqual(f.goalBytes)
    expect(await readFile(f.targetPtcFile)).toEqual(f.ptcBytes)
    await realReadTarget(f, 'goal-v3-runs')
    await realReadTarget(f, 'ptc-runs')
    await expect(readStateRoot(f.sourceRoot)).resolves.toBeNull()
    expect(await exists(f.revokedMarker)).toBe(true)
    await expect(stat(f.ptcFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readdir(path.dirname(f.ptcFile))).toEqual([])
    expect(await readFile(f.goalFile)).toEqual(f.goalBytes)
    const repeatPlan = await planStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot })
    expect(repeatPlan).toMatchObject({ ok: true, eligible: false, alreadyComplete: true })
    expect(repeatPlan.journals.map((item) => item.status)).toEqual(['already-present', 'already-present'])
    expect(repeatPlan.journals[1]).toMatchObject({ area: 'ptc-runs', reason: 'source-retained', retained: true })
    const targetAfter = await tree(f.targetRoot)
    const repeated = await applyStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot }, { confirm: true })
    expect(repeated).toMatchObject({ ok: true, applied: false })
    expect(repeated.results.map((item) => item.status)).toEqual(['already-present', 'already-present'])
    expect(repeated.results[1]).toMatchObject({ retained: true })
    expect(await tree(f.targetRoot)).toEqual(targetAfter)
    expect(await readFile(f.targetGoalFile)).toEqual(f.goalBytes)
  })

  it('rejects a digest-valid but unreplayable Goal event after retention, including when cleaning only another journal', async () => {
    const f = await workspaceFixture()
    const seeded = await seedRunPair(f, { includeGoals: true })
    const roots = { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot }
    const goal = seeded.journals[2]
    const ptc = seeded.journals[0]
    const ptcBytes = await readFile(seeded.ptcFile)
    await migrateBoundStateJournals({ ...roots, journals: seeded.journals })
    await applyStateJournalRetention({ ...roots, journals: [goal] }, { confirm: true })
    const targetRoot = path.join(f.targetRoot, 'goals-v3', w, d)
    const journal = boundFeatureJournal(f.ws.storage, targetRoot, birthGoals, seeded.goalsHeader, { stateRoot: f.targetRoot })
    await journal.append(1, { version: 3, seq: 2, command: {} })
    const store = sessionGoalV3(f.ws.storage, targetRoot, seeded.goalsHeader.sessionId, birthGoals, async () => {}, { stateRoot: f.targetRoot })
    await expect(store.state()).rejects.toMatchObject({ code: 'GOAL_V3_JOURNAL_INVALID' })
    const repair = await planStateJournalRepair({ ...roots, journals: [goal] })
    expect(repair).toMatchObject({ alreadyComplete: false, journals: [{ status: 'conflict', reason: 'target-invalid', errorCode: 'GOAL_V3_JOURNAL_INVALID' }] })
    for (const locator of [goal, ptc]) {
      const selection = { ...roots, journals: [locator] }
      expect(await planStateJournalRetention(selection)).toMatchObject({
        eligible: false, alreadyRetained: false, reason: 'pending-repair', pendingRepair: [goal],
        journals: [{ ...locator, status: 'ineligible', reason: 'pending-repair', errorCode: 'STATE_RETENTION_PENDING_REPAIR' }],
      })
      await expect(applyStateJournalRetention(selection, { confirm: true })).rejects.toMatchObject({ code: 'STATE_RETENTION_PLAN_INELIGIBLE' })
    }
    expect(await readFile(seeded.ptcFile)).toEqual(ptcBytes)
    expect(await exists(seeded.goalsFile)).toBe(false)
  }, 30000)

  it('uses ptcMode.read for unsupported v2 rows even when the source is retained or byte-identical', async () => {
    const { sourceRoot, targetRoot, ws } = await workspaceFixture()
    const sessionId = 'repair-ptc-mode'
    const locator = { area: 'ptc-mode', relativePath: `sessions/${w}/.ptc-mode/${birthPtc}` }
    const input = { sourceRoot, targetRoot, journals: [locator] }
    const modeRoot = (root) => path.join(root, 'sessions', w, '.ptc-mode')
    const mode = (root) => ptcMode(ws.storage, modeRoot(root), sessionId, birthPtc, undefined, { stateRoot: root })
    await mode(sourceRoot).set(true)
    await migrateBoundStateJournals(input)
    await applyStateJournalRetention(input, { confirm: true })
    expect(await planStateJournalRepair(input)).toMatchObject({ alreadyComplete: true })
    const header = { kind: 'ih-neo/ptc-mode', schema: 1, sessionId, birth: birthPtc }
    const journal = boundFeatureJournal(ws.storage, modeRoot(targetRoot), birthPtc, header, { stateRoot: targetRoot })
    await journal.append(1, { version: 2, sessionId, birth: birthPtc, enabled: false })
    await expect(mode(targetRoot).read()).rejects.toMatchObject({ code: 'PTC_MODE_INVALID' })
    const sourceFile = path.join(sourceRoot, locator.relativePath, FILE)
    const targetFile = path.join(targetRoot, locator.relativePath, FILE)
    const bytes = await readFile(targetFile)
    for (const retained of [true, false]) {
      if (!retained) await writeFile(sourceFile, bytes)
      for (const request of [input, { sourceRoot, targetRoot }]) {
        expect(await planStateJournalRepair(request)).toMatchObject({
          eligible: false, alreadyComplete: false, reason: 'target-conflict',
          journals: [{ ...locator, status: 'conflict', reason: 'target-invalid', errorCode: 'PTC_MODE_INVALID' }],
        })
      }
      await expect(applyStateJournalRepair(input, { confirm: true })).rejects.toMatchObject({ code: 'STATE_REPAIR_CONFLICT' })
      expect(await planStateJournalRetention(input)).toMatchObject({ eligible: false, alreadyRetained: false, pendingRepair: [locator] })
      await expect(applyStateJournalRetention(input, { confirm: true })).rejects.toMatchObject({ code: 'STATE_RETENTION_PLAN_INELIGIBLE' })
      expect(await exists(sourceFile)).toBe(!retained)
      expect(await readFile(targetFile)).toEqual(bytes)
    }
  }, 30000)

  it('retained branch validates full target journal with production readers: corrupt target PTC body with source PTC already removed is target-invalid conflict, never already-present/ok, and apply has no success', async () => {
    const f = await partialFixture()
    const corruptedPtc = Buffer.concat([f.ptcBytes, Buffer.from('corrupt-target-ptc-body-row\n')])
    await writeFile(f.targetPtcFile, corruptedPtc)
    await rm(f.ptcFile)
    expect(await readdir(path.dirname(f.ptcFile))).toEqual([])
    const sourceBefore = await tree(f.sourceRoot)
    const targetBefore = await tree(f.targetRoot)
    const plan = await planStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot })
    expect(plan).toMatchObject({ ok: true, eligible: false, alreadyComplete: false, reason: 'target-conflict' })
    expect(plan.journals).toEqual([
      expect.objectContaining({ area: 'goal-v3-runs', relativePath: f.goalRel, status: 'missing' }),
      expect.objectContaining({
        area: 'ptc-runs', relativePath: f.ptcRel, status: 'conflict', reason: 'target-invalid',
        errorCode: expect.any(String),
      }),
    ])
    expect(plan.journals.some((item) => item.status === 'already-present' || item.retained === true)).toBe(false)
    expect(await tree(f.sourceRoot)).toEqual(sourceBefore)
    expect(await tree(f.targetRoot)).toEqual(targetBefore)
    const explicitPtc = await planStateJournalRepair({
      sourceRoot: f.sourceRoot, targetRoot: f.targetRoot,
      journals: [{ area: 'ptc-runs', relativePath: f.ptcRel }],
    })
    expect(explicitPtc).toMatchObject({ ok: true, eligible: false, alreadyComplete: false })
    expect(explicitPtc.journals).toEqual([
      expect.objectContaining({ area: 'ptc-runs', relativePath: f.ptcRel, status: 'conflict', reason: 'target-invalid' }),
    ])
    await expect(applyStateJournalRepair(
      { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot },
      { confirm: STATE_REPAIR_CONFIRM_TOKEN },
    )).rejects.toMatchObject({ code: 'STATE_REPAIR_CONFLICT' })
    expect(await readFile(f.targetPtcFile)).toEqual(corruptedPtc)
    await expect(stat(f.ptcFile)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(f.targetGoalFile)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readStateRoot(f.sourceRoot)).resolves.toBeNull()
  })

  it('retention gate validates every owned target journal with production readers: corrupt other target Goal body blocks source PTC cleanup (pending-repair, zero deletion)', async () => {
    const f = await workspaceFixture()
    const seeded = await seedRunPair(f)
    const stateId = (await readStateRoot(f.sourceRoot)).stateId
    await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: seeded.journals })
    const ptcBytes = await readFile(seeded.ptcFile)
    const goalBytes = await readFile(seeded.goalFile)
    const targetPtcFile = path.join(f.targetRoot, seeded.ptcRel, FILE)
    const targetGoalFile = path.join(f.targetRoot, seeded.goalRel, FILE)
    const corruptedGoal = Buffer.concat([goalBytes, Buffer.from('corrupt-target-goal-body-row\n')])
    await writeFile(targetGoalFile, corruptedGoal)
    const sourceBefore = await tree(f.sourceRoot)
    const targetBefore = await tree(f.targetRoot)
    const ptcOnly = [seeded.journals[0]]
    const plan = await planStateJournalRetention({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: ptcOnly })
    expect(plan).toMatchObject({ ok: true, eligible: false, alreadyRetained: false, reason: 'pending-repair' })
    expect(plan.journals).toEqual([
      expect.objectContaining({
        area: 'ptc-runs', relativePath: seeded.ptcRel, status: 'ineligible',
        reason: 'pending-repair', errorCode: 'STATE_RETENTION_PENDING_REPAIR',
        pendingRepair: [{ area: 'goal-v3-runs', relativePath: seeded.goalRel }],
      }),
    ])
    expect(await tree(f.sourceRoot)).toEqual(sourceBefore)
    expect(await tree(f.targetRoot)).toEqual(targetBefore)
    await expect(applyStateJournalRetention(
      { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: ptcOnly },
      { confirm: STATE_RETENTION_CONFIRM_TOKEN },
    )).rejects.toMatchObject({ code: 'STATE_RETENTION_PLAN_INELIGIBLE' })
    expect(await readFile(seeded.ptcFile)).toEqual(ptcBytes)
    expect(await readFile(seeded.goalFile)).toEqual(goalBytes)
    expect(await readFile(targetPtcFile)).toEqual(ptcBytes)
    expect(await readFile(targetGoalFile)).toEqual(corruptedGoal)
    await expect(readStateRoot(f.targetRoot)).resolves.toMatchObject({ stateId })
    await expect(readStateRoot(f.sourceRoot)).resolves.toBeNull()
  })

  it('unexplained missing source generation with no target is per-item ineligible source-missing-generation and does not block explicit Goal repair', async () => {
    const f = await partialFixture()
    await rm(f.ptcFile)
    await rm(path.join(f.targetRoot, 'ptc-runs'), { recursive: true })
    const sourceBefore = await tree(f.sourceRoot)
    const targetBefore = await tree(f.targetRoot)
    const fullPlan = await planStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot })
    expect(fullPlan.ok).toBe(true)
    expect(fullPlan.eligible).toBe(false)
    expect(fullPlan.alreadyComplete).toBe(false)
    expect(fullPlan.journals).toEqual([
      expect.objectContaining({ area: 'goal-v3-runs', relativePath: f.goalRel, status: 'missing' }),
      expect.objectContaining({
        area: 'ptc-runs', relativePath: f.ptcRel, status: 'ineligible',
        reason: 'source-missing-generation', errorCode: 'STATE_MIGRATION_COVERAGE_UNKNOWN',
      }),
    ])
    expect(await tree(f.sourceRoot)).toEqual(sourceBefore)
    expect(await tree(f.targetRoot)).toEqual(targetBefore)
    const explicitPtc = await planStateJournalRepair({
      sourceRoot: f.sourceRoot, targetRoot: f.targetRoot,
      journals: [{ area: 'ptc-runs', relativePath: f.ptcRel }],
    })
    expect(explicitPtc.journals).toEqual([
      expect.objectContaining({ area: 'ptc-runs', relativePath: f.ptcRel, status: 'ineligible', reason: 'source-missing-generation' }),
    ])
    const goalLocator = { area: 'goal-v3-runs', relativePath: f.goalRel }
    const explicitGoal = await planStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: [goalLocator] })
    expect(explicitGoal).toMatchObject({ ok: true, eligible: true, alreadyComplete: false })
    expect(explicitGoal.journals).toEqual([
      { area: 'goal-v3-runs', relativePath: f.goalRel, status: 'missing', sha256: sha(f.goalBytes), bytes: f.goalBytes.length },
    ])
    const repaired = await applyStateJournalRepair(
      { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: [goalLocator] },
      { confirm: STATE_REPAIR_CONFIRM_TOKEN },
    )
    expect(repaired).toMatchObject({ ok: true, applied: true, stateId: f.stateId })
    expect(repaired.results).toEqual([
      { area: 'goal-v3-runs', relativePath: f.goalRel, status: 'repaired', sha256: sha(f.goalBytes), bytes: f.goalBytes.length },
    ])
    expect(await readFile(f.targetGoalFile)).toEqual(f.goalBytes)
    await expect(stat(path.join(f.targetRoot, 'ptc-runs'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(f.ptcFile)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readStateRoot(f.sourceRoot)).resolves.toBeNull()
    expect(await exists(f.revokedMarker)).toBe(true)
    const repeated = await applyStateJournalRepair(
      { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: [goalLocator] },
      { confirm: true },
    )
    expect(repeated).toMatchObject({ ok: true, applied: false })
    expect(repeated.results.map((item) => item.status)).toEqual(['already-present'])
    await expect(applyStateJournalRepair(
      { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: [{ area: 'ptc-runs', relativePath: f.ptcRel }] },
      { confirm: true },
    )).rejects.toMatchObject({ code: 'STATE_REPAIR_PLAN_INELIGIBLE' })
  })

  it('plans read-only, requires explicit confirmation, repairs multiple missing areas with real readers, preserves revoked source, and repeats idempotently', async () => {
    const f = await partialFixture({ includeGoals: true })
    const sourceBefore = await tree(f.sourceRoot)
    const targetBefore = await tree(f.targetRoot)
    const plan = await planStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot })
    expect(plan).toMatchObject({ ok: true, stateId: f.stateId, eligible: true, alreadyComplete: false })
    expect(plan.journals).toEqual([
      { area: 'goal-v3-runs', relativePath: f.goalRel, status: 'missing', sha256: sha(f.goalBytes), bytes: f.goalBytes.length },
      { area: 'goals-v3', relativePath: f.goalsRel, status: 'missing', sha256: sha(f.goalsBytes), bytes: f.goalsBytes.length },
      { area: 'ptc-runs', relativePath: f.ptcRel, status: 'already-present', sha256: sha(f.ptcBytes), bytes: f.ptcBytes.length },
    ])
    expect(await tree(f.sourceRoot)).toEqual(sourceBefore)
    expect(await tree(f.targetRoot)).toEqual(targetBefore)
    expect((await readdir(f.root)).filter((name) => name.includes('.repair-'))).toEqual([])
    await expect(applyStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot })).rejects.toMatchObject({ code: 'STATE_REPAIR_CONFIRMATION_REQUIRED' })
    expect(await tree(f.sourceRoot)).toEqual(sourceBefore)
    expect(await tree(f.targetRoot)).toEqual(targetBefore)
    // Explicit locator subset is accepted only when owned.
    const subsetPlan = await planStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: [{ area: 'goals-v3', relativePath: f.goalsRel }] })
    expect(subsetPlan).toMatchObject({ eligible: true, alreadyComplete: false })
    expect(subsetPlan.journals).toHaveLength(1)
    const badSubset = await planStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: [{ area: 'ptc-runs', relativePath: `ptc-runs/${w}/${d}/${'f'.repeat(64)}` }] })
    expect(badSubset).toMatchObject({ eligible: false, journals: [{ status: 'ineligible', reason: 'not-owned-source' }] })

    const applied = await applyStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot }, { confirm: STATE_REPAIR_CONFIRM_TOKEN })
    expect(applied).toMatchObject({ ok: true, applied: true, stateId: f.stateId })
    expect(applied.results).toEqual([
      { area: 'goal-v3-runs', relativePath: f.goalRel, status: 'repaired', sha256: sha(f.goalBytes), bytes: f.goalBytes.length },
      { area: 'goals-v3', relativePath: f.goalsRel, status: 'repaired', sha256: sha(f.goalsBytes), bytes: f.goalsBytes.length },
      { area: 'ptc-runs', relativePath: f.ptcRel, status: 'already-present', sha256: sha(f.ptcBytes), bytes: f.ptcBytes.length },
    ])
    expect(await readFile(f.targetGoalFile)).toEqual(f.goalBytes)
    expect(await readFile(f.targetGoalsFile)).toEqual(f.goalsBytes)
    await realReadTarget(f, 'ptc-runs')
    await realReadTarget(f, 'goal-v3-runs')
    await realReadTarget(f, 'goals-v3')
    // Source stays revoked throughout; never dual active and source bytes retained.
    await expect(readStateRoot(f.sourceRoot)).resolves.toBeNull()
    expect(await exists(f.revokedMarker)).toBe(true)
    expect(await readFile(f.ptcFile)).toEqual(f.ptcBytes)
    expect(await readFile(f.goalFile)).toEqual(f.goalBytes)
    expect(await readFile(f.goalsFile)).toEqual(f.goalsBytes)
    expect(await readFile(stateRootManifestPath(f.targetRoot))).toEqual(f.manifestBytes)
    expect((await readdir(f.root)).filter((name) => name.includes('.repair-'))).toEqual([])
    expect((await tree(f.targetRoot)).filter((name) => name.includes('.repair-'))).toEqual([])

    const repeatedPlan = await planStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot })
    expect(repeatedPlan).toMatchObject({ ok: true, eligible: false, alreadyComplete: true })
    expect(repeatedPlan.journals.map((item) => item.status)).toEqual(['already-present', 'already-present', 'already-present'])
    const targetAfter = await tree(f.targetRoot)
    const repeated = await applyStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot }, { confirm: true })
    expect(repeated).toMatchObject({ ok: true, applied: false })
    expect(repeated.results.map((item) => item.status)).toEqual(['already-present', 'already-present', 'already-present'])
    expect(await tree(f.targetRoot)).toEqual(targetAfter)
    expect(await readFile(f.targetGoalFile)).toEqual(f.goalBytes)
    // Retention remains a separate explicit dry-run plan and is not executed by repair.
    const retentionPlan = await planStateJournalRetention({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals })
    expect(retentionPlan).toMatchObject({ ok: true, eligible: true })
    expect(await exists(f.ptcFile)).toBe(true)
    expect(await exists(f.goalFile)).toBe(true)
  })

  it('refuses differing existing target bytes or existing target paths as conflict/manual and never overwrites/merges them', async () => {
    const differing = await partialFixture()
    await mkdir(path.dirname(differing.targetGoalFile), { recursive: true })
    const conflictingBytes = Buffer.concat([differing.goalBytes, Buffer.from('different-target-row\n')])
    await writeFile(differing.targetGoalFile, conflictingBytes)
    const plan = await planStateJournalRepair({ sourceRoot: differing.sourceRoot, targetRoot: differing.targetRoot })
    expect(plan).toMatchObject({ ok: true, eligible: false, alreadyComplete: false, reason: 'target-conflict' })
    expect(plan.journals).toEqual([
      expect.objectContaining({ area: 'goal-v3-runs', status: 'conflict', reason: 'target-content-differs' }),
      expect.objectContaining({ area: 'ptc-runs', status: 'already-present' }),
    ])
    const error = await applyStateJournalRepair({ sourceRoot: differing.sourceRoot, targetRoot: differing.targetRoot }, { confirm: STATE_REPAIR_CONFIRM_TOKEN }).then(() => null, (cause) => cause)
    expect(error).toMatchObject({ code: 'STATE_REPAIR_CONFLICT' })
    expect(error.plan.journals[0]).toMatchObject({ status: 'conflict' })
    expect(await readFile(differing.targetGoalFile)).toEqual(conflictingBytes)
    expect(await readFile(differing.goalFile)).toEqual(differing.goalBytes)
    expect(await readFile(differing.targetPtcFile)).toEqual(differing.ptcBytes)

    const blocked = await partialFixture()
    const blockerDir = path.dirname(blocked.targetGoalFile)
    await mkdir(blockerDir, { recursive: true })
    await writeFile(path.join(blockerDir, 'existing-sibling.txt'), 'keep-me')
    const blockedPlan = await planStateJournalRepair({ sourceRoot: blocked.sourceRoot, targetRoot: blocked.targetRoot })
    expect(blockedPlan.journals[0]).toMatchObject({ area: 'goal-v3-runs', status: 'conflict', reason: 'target-invalid', errorCode: 'STATE_MIGRATION_UNKNOWN_FILE' })
    await expect(applyStateJournalRepair({ sourceRoot: blocked.sourceRoot, targetRoot: blocked.targetRoot }, { confirm: true })).rejects.toMatchObject({ code: 'STATE_REPAIR_CONFLICT' })
    expect(await readFile(path.join(blockerDir, 'existing-sibling.txt'), 'utf8')).toBe('keep-me')
    await expect(stat(blocked.targetGoalFile)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('publication uses exclusive mkdir/file creation: an empty owner dir created after checks is never replaced, remains truthful conflict on retry, and manual cleanup allows retry', async () => {
    const f = await partialFixture()
    const ownerDir = path.dirname(f.targetGoalFile)
    let hookCalls = 0
    const receipt = await applyStateJournalRepair(
      { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot },
      {
        confirm: STATE_REPAIR_CONFIRM_TOKEN,
        beforePublishItem: async ({ ownerDir: injectedOwnerDir }) => {
          hookCalls += 1
          expect(injectedOwnerDir).toBe(ownerDir)
          await mkdir(injectedOwnerDir)
        },
      },
    )
    expect(hookCalls).toBe(1)
    expect(receipt).toMatchObject({ ok: false, applied: false, stateId: f.stateId })
    expect(receipt.results).toEqual([
      expect.objectContaining({ area: 'goal-v3-runs', status: 'conflict', reason: 'STATE_REPAIR_CONFLICT' }),
      expect.objectContaining({ area: 'ptc-runs', status: 'already-present' }),
    ])
    // The pre-existing empty dir created after checks is untouched and no
    // generation was written into it (no rename-over/empty-dir replacement).
    expect((await stat(ownerDir)).isDirectory()).toBe(true)
    expect(await readdir(ownerDir)).toEqual([])
    await expect(stat(f.targetGoalFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(f.goalFile)).toEqual(f.goalBytes)
    expect((await readdir(f.root)).filter((name) => name.includes('.repair-'))).toEqual([])
    // Interrupted/foreign empty target owner dir is truthful conflict on later plan/apply; never auto-deleted/overwritten.
    const blockedPlan = await planStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot })
    expect(blockedPlan.journals[0]).toMatchObject({ area: 'goal-v3-runs', status: 'conflict', reason: 'target-invalid', errorCode: 'STATE_MIGRATION_UNKNOWN_FILE' })
    await expect(applyStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot }, { confirm: true })).rejects.toMatchObject({ code: 'STATE_REPAIR_CONFLICT' })
    expect((await stat(ownerDir)).isDirectory()).toBe(true)
    expect(await readdir(ownerDir)).toEqual([])
    // Manual operator resolution removes the empty blocker; repair then succeeds.
    await rmdir(ownerDir)
    const repaired = await applyStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot }, { confirm: true })
    expect(repaired).toMatchObject({ ok: true, applied: true })
    expect(repaired.results[0]).toMatchObject({ area: 'goal-v3-runs', status: 'repaired' })
    expect(await readFile(f.targetGoalFile)).toEqual(f.goalBytes)
    expect((await stat(ownerDir)).isDirectory()).toBe(true)
  })

  it('a corrupted/tampered source journal fails real-reader verification after another item is repaired; remaining missing item stays repeatable after restore', async () => {
    const f = await partialFixture({ includeGoals: true })
    const tampered = Buffer.concat([f.goalsBytes, Buffer.from('tampered-unverified-row\n')])
    await writeFile(f.goalsFile, tampered)
    const plan = await planStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot })
    expect(plan).toMatchObject({ eligible: true })
    expect(plan.journals.map((item) => item.status)).toEqual(['missing', 'missing', 'already-present'])
    const partial = await applyStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot }, { confirm: STATE_REPAIR_CONFIRM_TOKEN })
    expect(partial).toMatchObject({ ok: false, applied: true })
    expect(partial.results[0]).toMatchObject({ area: 'goal-v3-runs', status: 'repaired' })
    expect(partial.results[1]).toMatchObject({ area: 'goals-v3', status: 'failed' })
    expect(partial.results[1].reason).toEqual(expect.any(String))
    expect(partial.results[2]).toMatchObject({ area: 'ptc-runs', status: 'already-present' })
    // First repaired item is durable; tampered item left missing, target still active, source revoked.
    expect(await readFile(f.targetGoalFile)).toEqual(f.goalBytes)
    await expect(stat(f.targetGoalsFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readStateRoot(f.targetRoot)).toMatchObject({ stateId: f.stateId })
    await expect(readStateRoot(f.sourceRoot)).resolves.toBeNull()
    expect(await readFile(f.goalsFile)).toEqual(tampered)
    // Restore original verified bytes: repeat plan/apply repairs only the remaining missing journal.
    await writeFile(f.goalsFile, f.goalsBytes)
    const repeatPlan = await planStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot })
    expect(repeatPlan).toMatchObject({ eligible: true, alreadyComplete: false })
    expect(repeatPlan.journals.map((item) => item.status)).toEqual(['already-present', 'missing', 'already-present'])
    const rest = await applyStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot }, { confirm: STATE_REPAIR_CONFIRM_TOKEN })
    expect(rest).toMatchObject({ ok: true, applied: true })
    expect(rest.results.map((item) => item.status)).toEqual(['already-present', 'repaired', 'already-present'])
    expect(await readFile(f.targetGoalsFile)).toEqual(f.goalsBytes)
    await realReadTarget(f, 'goals-v3')
    const finalRepeat = await applyStateJournalRepair({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot }, { confirm: true })
    expect(finalRepeat).toMatchObject({ ok: true, applied: false })
    expect(finalRepeat.results.every((item) => item.status === 'already-present')).toBe(true)
  })

  it('plan/apply refuse active source, pending intent, missing revoked marker, missing target and unowned explicit locators without mutation', async () => {
    const active = await workspaceFixture()
    await seedRunPair(active)
    await ensureStateRoot(active.targetRoot)
    const beforeActive = await tree(active.sourceRoot)
    const activePlan = await planStateJournalRepair({ sourceRoot: active.sourceRoot, targetRoot: active.targetRoot })
    expect(activePlan).toMatchObject({ ok: true, eligible: false, alreadyComplete: false, reason: 'source-active' })
    await expect(applyStateJournalRepair({ sourceRoot: active.sourceRoot, targetRoot: active.targetRoot }, { confirm: true })).rejects.toMatchObject({ code: 'STATE_REPAIR_PLAN_INELIGIBLE' })
    expect(await tree(active.sourceRoot)).toEqual(beforeActive)

    const pending = await partialFixture()
    await writeFile(pending.intentFile, '{"pending":true}\n')
    const pendingPlan = await planStateJournalRepair({ sourceRoot: pending.sourceRoot, targetRoot: pending.targetRoot })
    expect(pendingPlan).toMatchObject({ eligible: false, alreadyComplete: false, reason: 'pending-intent' })
    await expect(applyStateJournalRepair({ sourceRoot: pending.sourceRoot, targetRoot: pending.targetRoot }, { confirm: true })).rejects.toMatchObject({ code: 'STATE_REPAIR_PLAN_INELIGIBLE' })
    expect(await exists(pending.targetGoalFile)).toBe(false)
    expect(await readFile(pending.intentFile, 'utf8')).toBe('{"pending":true}\n')

    const noMarker = await partialFixture()
    await rm(noMarker.revokedMarker)
    const noMarkerPlan = await planStateJournalRepair({ sourceRoot: noMarker.sourceRoot, targetRoot: noMarker.targetRoot })
    expect(noMarkerPlan).toMatchObject({ eligible: false, alreadyComplete: false, reason: 'revoked-marker-missing' })
    await expect(applyStateJournalRepair({ sourceRoot: noMarker.sourceRoot, targetRoot: noMarker.targetRoot }, { confirm: true })).rejects.toMatchObject({ code: 'STATE_REPAIR_PLAN_INELIGIBLE' })
    expect(await exists(noMarker.targetGoalFile)).toBe(false)

    const noTarget = await partialFixture()
    await rm(noTarget.targetRoot, { recursive: true })
    const noTargetPlan = await planStateJournalRepair({ sourceRoot: noTarget.sourceRoot, targetRoot: noTarget.targetRoot })
    expect(noTargetPlan).toMatchObject({ eligible: false, alreadyComplete: false, reason: 'target-missing' })
    await expect(stat(noTarget.targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })

    const mismatch = await partialFixture()
    await writeFile(stateRootManifestPath(mismatch.targetRoot), JSON.stringify({ kind: 'ih-neo/state-root', schema: 1, stateId: 'f'.repeat(64) }) + '\n')
    const mismatchPlan = await planStateJournalRepair({ sourceRoot: mismatch.sourceRoot, targetRoot: mismatch.targetRoot })
    expect(mismatchPlan).toMatchObject({ eligible: false, alreadyComplete: false, reason: 'revoked-marker-mismatch' })
    await expect(applyStateJournalRepair({ sourceRoot: mismatch.sourceRoot, targetRoot: mismatch.targetRoot }, { confirm: true })).rejects.toMatchObject({ code: 'STATE_REPAIR_PLAN_INELIGIBLE' })
  })
})
