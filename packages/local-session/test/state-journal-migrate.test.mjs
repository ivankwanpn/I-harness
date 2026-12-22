import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  boundFeatureJournal,
  ensureStateRoot,
  migrateBoundStateJournals,
  ptcMode,
  readStateRoot,
  stateRootManifestPath,
  teammatesMode,
  createTeammateActorHost,
  createTeammatesLedger,
  teammatesLedgerIds,
  sessionGoalV3,
} from '@ih-neo/local-session'
import { localWorkspace } from '@ih-neo/local-session'
import { featureJournal } from '../src/feature-journal.mjs'
import { goalV3RoundInputId } from '../src/goal-v3-coordinator.mjs'
import { goalV3Meter } from '../src/goal-v3-usage.mjs'
import { retryJournal } from '../src/retry-progress.mjs'
import { createPtcRunJournal } from '../src/ptc-runs.mjs'
import { COMMIT_LOG_GENERATION, generationFileName } from '@ih-neo/session-commit-log'
const FILE = generationFileName(COMMIT_LOG_GENERATION)

const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const w = 'a'.repeat(64)
const d = 'b'.repeat(64)
const birth = '1'.repeat(64)
const birth2 = '2'.repeat(64)

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-migrate-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'home')
  await mkdir(workspace)
  const ws = await localWorkspace(workspace, { home })
  onTestFinished(() => ws.close())
  return { root, ws, sourceRoot: path.join(root, 'source'), targetRoot: path.join(root, 'target') }
}

async function seed(f) {
  await ensureStateRoot(f.sourceRoot)
  const ptcHeader = { kind: 'ih-neo/ptc-runs', schema: 1, sessionId: 'session-ptc', birth }
  const goalHeader = { kind: 'ih-neo/goal-v3-run', schema: 1, sessionId: 'session-goal', birth: birth2 }
  const ptcRoot = path.join(f.sourceRoot, 'ptc-runs', w, d)
  const goalRoot = path.join(f.sourceRoot, 'goal-v3-runs', w, d)
  const ptc = boundFeatureJournal(f.ws.storage, ptcRoot, birth, ptcHeader, { stateRoot: f.sourceRoot })
  const goal = boundFeatureJournal(f.ws.storage, goalRoot, birth2, goalHeader, { stateRoot: f.sourceRoot })
  await ptc.append(0, { run: 1 })
  await ptc.append(1, { run: 2 })
  await goal.append(0, { version: 1, ticket: 't1' })
  await goal.append(1, { version: 1, ticket: 't2' })
  const ptcFile = path.join(ptcRoot, birth, FILE)
  const goalFile = path.join(goalRoot, birth2, FILE)
  return {
    ptcHeader,
    goalHeader,
    ptcRoot,
    goalRoot,
    ptcFile,
    goalFile,
    locators: [
      { area: 'ptc-runs', relativePath: `ptc-runs/${w}/${d}/${birth}` },
      { area: 'goal-v3-runs', relativePath: `goal-v3-runs/${w}/${d}/${birth2}` },
    ],
  }
}

describe('offline bound state journal migration', () => {
  it('requires and reopens historical Goal usage and retry progress without resuming work', async () => {
    const { ws, sourceRoot, targetRoot } = await setup()
    const sessionId = 'recovery'
    const roots = { sourceRoot, targetRoot }
    const open = stateRoot => {
      const goals = path.join(stateRoot, 'goals-v3', w, d)
      return {
        store: sessionGoalV3(ws.storage, goals, sessionId, birth, async () => {}, { stateRoot }),
        meter: goalV3Meter(ws.storage, goals, sessionId, birth, undefined, { stateRoot }),
        retry: retryJournal(ws.storage, path.join(stateRoot, 'usage', w, d), stateRoot, sessionId, birth),
        ptc: createPtcRunJournal(ws.storage, path.join(stateRoot, 'ptc-runs', w, d), sessionId, birth, undefined, { stateRoot }),
      }
    }
    const source = open(sourceRoot)
    const create = (commandId, expected = null) => ({
      type: 'create', actor: 'user', commandId, objective: 'Check the fixture', expected,
    })
    const a = (await source.store.apply(create('a'))).goal
    await source.store.apply({ type: 'admit-round', actor: 'host', commandId: 'admit-a', expected: a.ref })
    const ticket = { goalId: 'a', revision: 1, round: 1 }
    const inputId = goalV3RoundInputId({ ...ticket, sessionId, birth })
    const step = { inputId, sessionId, purpose: 'turn', start: 2, step: 2, attempt: 1 }
    await source.meter.reserve({ ...ticket, inputId }, step)
    const done = (await source.store.apply({
      type: 'complete', actor: 'user', commandId: 'finish-a', expected: a.ref, evidence: ['Verified'],
    })).goal
    await source.store.apply(create('b', done.ref))
    await source.store.accountUsage({ ...ticket, inputId }, { knownTokens: 143, complete: false })
    const owner = source.retry.owner(() => ({ inputId, start: 2, origin: { kind: 'goal', ...ticket } }))
    await owner.observe(step, { phase: 'waiting', retriesUsed: 1,
      retry: { maxRetries: 3, code: 'SERVER', httpStatus: 503, nextAttemptAt: Date.now() + 60000 } })
    const hash = 'sha256:' + 'e'.repeat(64)
    await source.ptc.recordCall({
      sessionId, inputId, start: 2, request: 3, callId: 'outer', runId: 'program',
      scriptDigest: hash, descriptorDigest: hash, innerCallId: 'inner', tool: 'write_file', effect: 'write', argsDigest: hash,
    })
    const local = path.join(sourceRoot, 'local-commands', 'd'.repeat(64))
    await mkdir(local, { recursive: true })
    await writeFile(path.join(local, 'process.json'), 'machine-local')
    const base = [
      { area: 'goals-v3', relativePath: `goals-v3/${w}/${d}/${birth}` },
      { area: 'ptc-runs', relativePath: `ptc-runs/${w}/${d}/${birth}` },
    ]
    const required = [
      { area: 'goal-v3-usage', relativePath: `goals-v3/${w}/${d}/.meter/${birth}` },
      { area: 'model-retry-progress', relativePath: `usage/${w}/${d}/.retry-progress/${birth}` },
    ]
    const state = await readStateRoot(sourceRoot)
    await expect(migrateBoundStateJournals({ ...roots, journals: base })).rejects.toMatchObject({
      code: 'STATE_MIGRATION_INCOMPLETE_COVERAGE', missing: required,
    })
    expect(await readStateRoot(sourceRoot)).toEqual(state)
    await expect(stat(targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    const journals = [...base, ...required]
    const bytes = await Promise.all(journals.map(row => readFile(path.join(sourceRoot, row.relativePath, FILE))))
    const progress = await source.retry.read(inputId)
    const receipt = await migrateBoundStateJournals({ ...roots, journals })
    expect(receipt.stateId).toBe(state.stateId)
    expect(receipt.journals.map(row => row.sha256)).toEqual(bytes.map(sha))
    await expect(stat(path.join(targetRoot, 'local-commands'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(source.retry.read()).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
    await expect(source.meter.read()).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
    for (let i = 0; i < 2; i++) {
      const cold = open(targetRoot)
      expect(await cold.store.usage('a')).toMatchObject({ knownTokens: 143, complete: false, pending: 1 })
      expect(await cold.store.state()).toMatchObject({ goal: { ref: { id: 'b' }, usedTokens: 0, roundsStarted: 0 } })
      expect(await cold.retry.read(inputId)).toEqual(progress)
      expect(await cold.ptc.list()).toEqual([])
    }
    for (const [i, row] of journals.entries())
      expect(await readFile(path.join(targetRoot, row.relativePath, FILE))).toEqual(bytes[i])
  }, 30000)

  it('rejects corrupt earlier retry rows and swapped recovery journal paths before revocation', async () => {
    const { ws, sourceRoot, targetRoot } = await setup()
    const header = { kind: 'ih-neo/model-retry-progress', schema: 1, sessionId: 'test', birth }
    const root = path.join(sourceRoot, 'usage', w, d)
    const raw = boundFeatureJournal(ws.storage, path.join(root, '.retry-progress'), birth, header, { stateRoot: sourceRoot })
    await raw.append(0, { key: birth, retry: { phase: 'waiting' } })
    const retry = retryJournal(ws.storage, root, sourceRoot, header.sessionId, birth)
    await retry.owner(() => ({ inputId: 'one', start: 2 })).observe(
      { inputId: 'one', sessionId: header.sessionId, start: 2 },
      { phase: 'stopped', retriesUsed: 0, maxRetries: 2 },
    )
    const locator = { area: 'model-retry-progress', relativePath: `usage/${w}/${d}/.retry-progress/${birth}` }
    const migrate = item => migrateBoundStateJournals({ sourceRoot, targetRoot, journals: [item] })
    await expect(migrate({ ...locator, area: 'goal-v3-usage' })).rejects.toMatchObject({ code: 'STATE_MIGRATION_INVALID_LOCATOR' })
    await expect(migrate(locator)).rejects.toMatchObject({ code: 'MODEL_RETRY_UNCONFIRMED' })
    expect(await readStateRoot(sourceRoot)).not.toBeNull()
    await expect(stat(targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('migrates bound ptc-runs and goal-v3-runs with exact bytes/digests, same stateId, source revoked and bytes intact', async () => {
    const f = await setup()
    const s = await seed(f)
    const stateId = (await readStateRoot(f.sourceRoot)).stateId
    const ptcBytes = await readFile(s.ptcFile)
    const goalBytes = await readFile(s.goalFile)
    const result = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: s.locators })
    expect(result).toMatchObject({ stateId, sourceRoot: f.sourceRoot, targetRoot: f.targetRoot })
    expect(result.journals).toEqual([
      { area: 'ptc-runs', relativePath: `ptc-runs/${w}/${d}/${birth}`, sha256: sha(ptcBytes), bytes: ptcBytes.length },
      { area: 'goal-v3-runs', relativePath: `goal-v3-runs/${w}/${d}/${birth2}`, sha256: sha(goalBytes), bytes: goalBytes.length },
    ])
    expect(await readStateRoot(f.targetRoot)).toEqual({ kind: 'ih-neo/state-root', schema: 1, stateId })
    await expect(readStateRoot(f.sourceRoot)).resolves.toBeNull()
    expect((await readdir(f.sourceRoot)).filter((name) => name.startsWith('.ih-neo-state.revoked-'))).toHaveLength(1)
    const targetPtcFile = path.join(f.targetRoot, 'ptc-runs', w, d, birth, FILE)
    const targetGoalFile = path.join(f.targetRoot, 'goal-v3-runs', w, d, birth2, FILE)
    expect(await readFile(targetPtcFile)).toEqual(ptcBytes)
    expect(await readFile(targetGoalFile)).toEqual(goalBytes)
    expect(await readFile(s.ptcFile)).toEqual(ptcBytes)
    expect(await readFile(s.goalFile)).toEqual(goalBytes)
    // Real readers on target root work and expose exact rows.
    const targetPtc = boundFeatureJournal(f.ws.storage, path.join(f.targetRoot, 'ptc-runs', w, d), birth, s.ptcHeader, { stateRoot: f.targetRoot })
    const targetGoal = boundFeatureJournal(f.ws.storage, path.join(f.targetRoot, 'goal-v3-runs', w, d), birth2, s.goalHeader, { stateRoot: f.targetRoot })
    await expect(targetPtc.read((rows, value) => rows.map(value))).resolves.toEqual([{ run: 1 }, { run: 2 }])
    await expect(targetGoal.read((rows, value) => rows.map(value))).resolves.toEqual([{ version: 1, ticket: 't1' }, { version: 1, ticket: 't2' }])
    // Source no longer active without its manifest; bytes remain intact.
    await expect(boundFeatureJournal(f.ws.storage, s.ptcRoot, birth, s.ptcHeader, { stateRoot: f.sourceRoot }).read((rows) => rows)).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
  })

  it('rejects missing/wrong source manifest, nonempty/foreign target, bad/traversal/overlapping locators before effects', async () => {
    const f = await setup()
    const s = await seed(f)
    await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: [{ area: 'ptc-runs', relativePath: `ptc-runs/${w}/${d}/${birth}` }].map((x) => ({ ...x, area: 'nope' })) })).rejects.toMatchObject({ code: 'STATE_MIGRATION_UNSUPPORTED_AREA' })
    for (const bad of [
      `ptc-runs/${w}/${d}/../${birth}`,
      `ptc-runs/${w}/${d}`,
      `/ptc-runs/${w}/${d}/${birth}`,
      `ptc-runs\\${w}\\${d}\\${birth}`,
      `ptc-runs/${w}/${d}/${'x'.repeat(64)}`,
    ])
      await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: [{ area: 'ptc-runs', relativePath: bad }] })).rejects.toMatchObject({ code: 'STATE_MIGRATION_INVALID_LOCATOR' })
    await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: [s.locators[0], s.locators[0]] })).rejects.toMatchObject({ code: 'STATE_MIGRATION_OVERLAP' })
    await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.sourceRoot, journals: s.locators })).rejects.toMatchObject({ code: 'STATE_MIGRATION_OVERLAP' })
    await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: path.join(f.sourceRoot, 'child'), journals: s.locators })).rejects.toMatchObject({ code: 'STATE_MIGRATION_OVERLAP' })
    // Nonempty target, including a foreign manifest owner, is rejected untouched.
    await mkdir(f.targetRoot)
    await writeFile(path.join(f.targetRoot, 'foreign.txt'), 'keep')
    const bytesBefore = await readFile(s.ptcFile)
    await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: s.locators })).rejects.toMatchObject({ code: 'STATE_MIGRATION_TARGET_NOT_EMPTY' })
    expect(await readFile(s.ptcFile)).toEqual(bytesBefore)
    expect(await readStateRoot(f.sourceRoot)).not.toBeNull()
    await rm(f.targetRoot, { recursive: true })
    // Missing or mismatched source manifest.
    const missingSource = path.join(f.root, 'missing-source')
    await mkdir(missingSource)
    await expect(migrateBoundStateJournals({ sourceRoot: missingSource, targetRoot: f.targetRoot, journals: s.locators })).rejects.toMatchObject({ code: 'STATE_MIGRATION_SOURCE_MANIFEST' })
    await writeFile(
      stateRootManifestPath(f.sourceRoot),
      JSON.stringify({ kind: 'ih-neo/state-root', schema: 1, stateId: 'f'.repeat(64) }) + '\n',
    )
    await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: s.locators })).rejects.toMatchObject({ code: 'STATE_MIGRATION_SOURCE_BINDING' })
  })

  it('refuses legacy unbound journals unchanged and never auto-adopts', async () => {
    const f = await setup()
    await ensureStateRoot(f.sourceRoot)
    const header = { kind: 'ih-neo/ptc-runs', schema: 1, sessionId: 'legacy', birth }
    const root = path.join(f.sourceRoot, 'ptc-runs', w, d)
    const legacy = featureJournal(f.ws.storage, root, birth, header)
    await legacy.append(0, { legacy: true })
    const file = path.join(root, birth, FILE)
    const bytes = await readFile(file)
    const manifest = await readFile(stateRootManifestPath(f.sourceRoot))
    await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: [{ area: 'ptc-runs', relativePath: `ptc-runs/${w}/${d}/${birth}` }] })).rejects.toMatchObject({ code: 'STATE_MIGRATION_LEGACY_UNBOUND' })
    expect(await readFile(file)).toEqual(bytes)
    expect(await readFile(stateRootManifestPath(f.sourceRoot))).toEqual(manifest)
    await expect(stat(f.targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('fails closed on unknown files and symlink/junction paths', async () => {
    const f = await setup()
    const s = await seed(f)
    const ownerDir = path.dirname(s.ptcFile)
    await writeFile(path.join(ownerDir, 'unknown.txt'), 'no')
    await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: s.locators })).rejects.toMatchObject({ code: 'STATE_MIGRATION_UNKNOWN_FILE' })
    await rm(path.join(ownerDir, 'unknown.txt'))
    // Replace the journal directory with a junction/symlink to a real copied journal.
    const realDir = path.join(f.root, 'real-journal')
    await mkdir(realDir, { recursive: true })
    await writeFile(path.join(realDir, FILE), await readFile(s.ptcFile))
    await rm(ownerDir, { recursive: true })
    let linked = false
    try {
      await symlink(realDir, ownerDir, 'junction')
      linked = true
    } catch (cause) {
      if (process.platform !== 'win32') throw cause
    }
    if (linked) {
      await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: s.locators })).rejects.toMatchObject({ code: 'STATE_MIGRATION_COVERAGE_UNKNOWN', reason: 'symlink-reparse' })
    }
    await expect(stat(f.targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('detects staged tamper and source mutation before publish, cleans staging and leaves target absent/source untouched', async () => {
    const f = await setup()
    const s = await seed(f)
    const manifest = await readFile(stateRootManifestPath(f.sourceRoot))
    const original = await readFile(s.ptcFile)
    await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: s.locators }, {
      afterStage: async ({ stagingRoot }) => {
        await writeFile(path.join(stagingRoot, 'ptc-runs', w, d, birth, FILE), 'tampered')
      },
    })).rejects.toMatchObject({ code: 'STATE_MIGRATION_STAGED_TAMPERED' })
    await expect(stat(f.targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(s.ptcFile)).toEqual(original)
    expect(await readFile(stateRootManifestPath(f.sourceRoot))).toEqual(manifest)
    await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: s.locators }, {
      beforePublish: async () => {
        await writeFile(s.ptcFile, original + await readFile(s.goalFile))
      },
    })).rejects.toMatchObject({ code: 'STATE_MIGRATION_SOURCE_CHANGED' })
    await expect(stat(f.targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(stateRootManifestPath(f.sourceRoot))).toEqual(manifest)
    const leftovers = (await readdir(f.root)).filter((name) => name.includes('.staging-') || name.includes('.locks-'))
    expect(leftovers).toEqual([])
  })

  it('migrates bound workspace-scoped ptc-mode and teammates-mode under sessions/<workspaceKey>, ignoring sibling session logs and never copying teammate-service subtrees', async () => {
    const f = await setup()
    // Real localWorkspace layout: home is the stateRoot, ws.root = stateRoot/sessions/<workspaceKey>.
    const wsSource = await localWorkspace(path.join(f.root, 'workspace'), { home: f.sourceRoot })
    onTestFinished(() => wsSource.close())
    const modeBirth = '4'.repeat(64)
    const modeBirth2 = '5'.repeat(64)
    const ptcRoot = path.join(wsSource.root, '.ptc-mode')
    const teamRoot = path.join(wsSource.root, '.teammates-mode')
    const ptc = ptcMode(wsSource.storage, ptcRoot, 'session-mode', modeBirth, undefined, { stateRoot: wsSource.stateRoot })
    const team = teammatesMode(wsSource.storage, teamRoot, 'session-mode', modeBirth2, undefined, { stateRoot: wsSource.stateRoot })
    await ptc.set(true)
    await team.set(true)
    const wKey = path.basename(wsSource.root)
    const ptcFile = path.join(ptcRoot, modeBirth, FILE)
    const teamFile = path.join(teamRoot, modeBirth2, FILE)
    const ptcBytes = await readFile(ptcFile)
    const teamBytes = await readFile(teamFile)
    // Sibling session logs and an unselected teammate-service subtree must remain source-only.
    const siblingFile = path.join(wsSource.root, 'session-sibling', FILE)
    await mkdir(path.dirname(siblingFile), { recursive: true })
    await writeFile(siblingFile, 'do-not-copy-session-history\n')
    const serviceFile = path.join(wsSource.root, '.teammates-service', 'abcd', 'ledger', 'x', FILE)
    await mkdir(path.dirname(serviceFile), { recursive: true })
    await writeFile(serviceFile, 'do-not-copy-service\n')
    const stateId = (await readStateRoot(f.sourceRoot)).stateId
    const result = await migrateBoundStateJournals({
      sourceRoot: f.sourceRoot,
      targetRoot: f.targetRoot,
      journals: [
        { area: 'ptc-mode', relativePath: `sessions/${wKey}/.ptc-mode/${modeBirth}` },
        { area: 'teammates-mode', relativePath: `sessions/${wKey}/.teammates-mode/${modeBirth2}` },
      ],
    })
    expect(result.stateId).toBe(stateId)
    expect(result.journals.map((entry) => entry.area)).toEqual(['ptc-mode', 'teammates-mode'])
    expect(await readStateRoot(f.targetRoot)).toEqual({ kind: 'ih-neo/state-root', schema: 1, stateId })
    await expect(readStateRoot(f.sourceRoot)).resolves.toBeNull()
    expect(await readFile(path.join(f.targetRoot, 'sessions', wKey, '.ptc-mode', modeBirth, FILE))).toEqual(ptcBytes)
    expect(await readFile(path.join(f.targetRoot, 'sessions', wKey, '.teammates-mode', modeBirth2, FILE))).toEqual(teamBytes)
    expect(await readFile(ptcFile)).toEqual(ptcBytes)
    expect(await readFile(teamFile)).toEqual(teamBytes)
    expect(await readFile(siblingFile, 'utf8')).toBe('do-not-copy-session-history\n')
    await expect(stat(path.join(f.targetRoot, 'sessions', wKey, 'session-sibling'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(path.join(f.targetRoot, 'sessions', wKey, '.teammates-service'))).rejects.toMatchObject({ code: 'ENOENT' })
    // Real localWorkspace on target root reads both modes from the migrated layout.
    const wsTarget = await localWorkspace(path.join(f.root, 'workspace'), { home: f.targetRoot })
    onTestFinished(() => wsTarget.close())
    expect(wsTarget.root).toBe(path.join(f.targetRoot, 'sessions', wKey))
    await expect(ptcMode(wsTarget.storage, path.join(wsTarget.root, '.ptc-mode'), 'session-mode', modeBirth, undefined, { stateRoot: wsTarget.stateRoot }).read()).resolves.toMatchObject({ enabled: true })
    await expect(teammatesMode(wsTarget.storage, path.join(wsTarget.root, '.teammates-mode'), 'session-mode', modeBirth2, undefined, { stateRoot: wsTarget.stateRoot }).read()).resolves.toMatchObject({ enabled: true })
    // Revoked source cannot continue as active; mode bytes remain.
    await expect(ptcMode(wsSource.storage, ptcRoot, 'session-mode', modeBirth, undefined, { stateRoot: f.sourceRoot }).read()).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
    await expect(teammatesMode(wsSource.storage, teamRoot, 'session-mode', modeBirth2, undefined, { stateRoot: f.sourceRoot }).read()).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
  })

  it('refuses legacy unbound workspace modes and rejects wrong mode shape or unknown files in the selected owner directory', async () => {
    const f = await setup()
    const ws = await localWorkspace(path.join(f.root, 'workspace'), { home: f.sourceRoot })
    onTestFinished(() => ws.close())
    const modeBirth = '6'.repeat(64)
    const wKey = path.basename(ws.root)
    const legacyRoot = path.join(ws.root, '.ptc-mode')
    await ptcMode(ws.storage, legacyRoot, 'legacy-mode', modeBirth, undefined).set(true)
    await ensureStateRoot(f.sourceRoot)
    await expect(migrateBoundStateJournals({
      sourceRoot: f.sourceRoot,
      targetRoot: f.targetRoot,
      journals: [{ area: 'ptc-mode', relativePath: `sessions/${wKey}/.ptc-mode/${modeBirth}` }],
    })).rejects.toMatchObject({ code: 'STATE_MIGRATION_LEGACY_UNBOUND' })
    await expect(stat(f.targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    // Wrong shape/area mismatches rejected before writes.
    for (const bad of [
      `ptc-mode/${w}/${d}/${modeBirth}`,
      `sessions/${w}/.ptc-mode/${modeBirth}/extra`,
      `sessions/${w}/.teammates-mode/${modeBirth}`,
    ])
      await expect(migrateBoundStateJournals({
        sourceRoot: f.sourceRoot,
        targetRoot: f.targetRoot,
        journals: [{ area: 'ptc-mode', relativePath: bad }],
      })).rejects.toMatchObject({ code: 'STATE_MIGRATION_INVALID_LOCATOR' })
    // Unknown extra file in selected mode owner dir fails closed.
    await writeFile(path.join(legacyRoot, modeBirth, 'extra.txt'), 'unknown')
    await expect(migrateBoundStateJournals({
      sourceRoot: f.sourceRoot,
      targetRoot: f.targetRoot,
      journals: [{ area: 'ptc-mode', relativePath: `sessions/${wKey}/.ptc-mode/${modeBirth}` }],
    })).rejects.toMatchObject({ code: 'STATE_MIGRATION_UNKNOWN_FILE' })
  })

  it('migrates bound teammate service events, dispatch and actor binding journals with real readers and exact bytes', async () => {
    const f = await setup()
    const workspacePath = path.join(f.root, 'workspace-team')
    await mkdir(workspacePath, { recursive: true })
    const wsSource = await localWorkspace(workspacePath, { home: f.sourceRoot })
    onTestFinished(() => wsSource.close())
    const wKey = path.basename(wsSource.root)
    const sessionId = 'session-team'
    const birth = '9'.repeat(64)
    const birth16 = birth.slice(0, 16)
    const config = {
      teamId: 'desktop-team:' + sessionId,
      rootId: sessionId,
      rootSessionId: sessionId,
      rootAuthorizedCapabilities: ['read', 'search', 'edit'],
      availableCapabilities: ['read', 'search', 'edit'],
    }
    const ledgerRoot = path.join(wsSource.root, '.teammates-service', birth16, 'ledger')
    const actorRoot = path.join(wsSource.root, '.teammates-service', birth16, 'actors')
    const ledger = createTeammatesLedger(wsSource.storage, ledgerRoot, { sessionId, birth, config, stateRoot: f.sourceRoot })
    const applied = await ledger.apply({ kind: 'member', id: sessionId }, {
      type: 'spawn', expectedRevision: 0, operationId: 'op-team-1', name: 'alpha', role: 'implementer', description: 'team fixture', brief: 'team brief', kind: 'fresh',
    })
    expect(applied.status).toBe('applied')
    const memberId = applied.state.members.find((member) => member.name === 'alpha').id
    const effect = { type: 'launch-member', operationId: 'op-team-1', memberId, name: 'alpha', role: 'implementer', description: 'team fixture', brief: 'team brief', kind: 'fresh' }
    await ledger.claimDispatch(effect, 1)
    const ids = teammatesLedgerIds(sessionId, birth)
    const actorId = createHash('sha256').update(JSON.stringify(['ih-neo/teammates-actor-log/v1', sessionId, birth, memberId])).digest('hex')
    const actorHost = createTeammateActorHost({
      workspace: wsSource,
      root: { sessionId, birth },
      config,
      actorRoot,
      stateRoot: f.sourceRoot,
      modelFactory: () => ({ binding: { version: 1, model: 'fixture', profile: null, fingerprint: 'f'.repeat(64) }, async generate() { return { type: 'end' } } }),
      reportFact: async () => ({ status: 'applied' }),
    })
    onTestFinished(() => actorHost.close().catch(() => {}))
    const launched = await actorHost.ports.launchMember({ ...effect })
    expect(launched.sessionId).toMatch(/^teammates-/)
    const eventsFile = path.join(ledgerRoot, ids.events, FILE)
    const dispatchFile = path.join(ledgerRoot, ids.dispatches, FILE)
    const actorFile = path.join(actorRoot, actorId, FILE)
    const eventsBytes = await readFile(eventsFile)
    const dispatchBytes = await readFile(dispatchFile)
    const actorBytes = await readFile(actorFile)
    // Sibling session history and another teammate birth subtree remain untouched source-only files.
    const siblingFile = path.join(wsSource.root, 'session-sibling', FILE)
    await mkdir(path.dirname(siblingFile), { recursive: true })
    await writeFile(siblingFile, 'sibling-session-history\n')
    const otherServiceFile = path.join(wsSource.root, '.teammates-service', 'dededededededede', 'unrelated-role', ids.events, FILE)
    await mkdir(path.dirname(otherServiceFile), { recursive: true })
    await writeFile(otherServiceFile, 'other-birth-service\n')
    const journals = [
      { area: 'teammates-events', relativePath: `sessions/${wKey}/.teammates-service/${birth16}/ledger/${ids.events}` },
      { area: 'teammates-dispatch', relativePath: `sessions/${wKey}/.teammates-service/${birth16}/ledger/${ids.dispatches}` },
      { area: 'teammates-actor', relativePath: `sessions/${wKey}/.teammates-service/${birth16}/actors/${actorId}` },
    ]
    const result = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals })
    expect(result.journals.map((entry) => entry.area)).toEqual(['teammates-events', 'teammates-dispatch', 'teammates-actor'])
    expect(await readFile(path.join(f.targetRoot, journals[0].relativePath, FILE))).toEqual(eventsBytes)
    expect(await readFile(path.join(f.targetRoot, journals[1].relativePath, FILE))).toEqual(dispatchBytes)
    expect(await readFile(path.join(f.targetRoot, journals[2].relativePath, FILE))).toEqual(actorBytes)
    expect(await readFile(eventsFile)).toEqual(eventsBytes)
    expect(await readFile(dispatchFile)).toEqual(dispatchBytes)
    expect(await readFile(actorFile)).toEqual(actorBytes)
    expect(await readFile(siblingFile, 'utf8')).toBe('sibling-session-history\n')
    expect(await readFile(otherServiceFile, 'utf8')).toBe('other-birth-service\n')
    await expect(stat(path.join(f.targetRoot, 'sessions', wKey, 'session-sibling'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(path.join(f.targetRoot, 'sessions', wKey, '.teammates-service', 'dededededededede'))).rejects.toMatchObject({ code: 'ENOENT' })
    // Target real services/operators read exact durable rows and binding under copied manifest.
    const wsTarget = await localWorkspace(workspacePath, { home: f.targetRoot })
    onTestFinished(() => wsTarget.close())
    const targetLedger = createTeammatesLedger(wsTarget.storage, path.join(wsTarget.root, '.teammates-service', birth16, 'ledger'), {
      sessionId, birth, config, stateRoot: wsTarget.stateRoot,
    })
    await expect(targetLedger.read()).resolves.toMatchObject({ state: { revision: 1, members: expect.arrayContaining([expect.objectContaining({ name: 'alpha' })]) } })
    await expect(targetLedger.readDispatches()).resolves.toEqual([expect.objectContaining({ status: 'intent', effectType: 'launch-member', effectKey: 'op-team-1' })])
    const targetActorHost = createTeammateActorHost({
      workspace: wsTarget,
      root: { sessionId, birth },
      config,
      actorRoot: path.join(wsTarget.root, '.teammates-service', birth16, 'actors'),
      stateRoot: wsTarget.stateRoot,
      modelFactory: () => { throw new Error('target actor binding read must not open model') },
      reportFact: async () => ({ status: 'applied' }),
    })
    onTestFinished(() => targetActorHost.close().catch(() => {}))
    await expect(targetActorHost.readBinding({ id: memberId, role: 'implementer' })).resolves.toMatchObject({ status: 'valid' })
    // Source service journal cannot continue as active and original bytes remain.
    await expect(ledger.read()).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
    await expect(ledger.readDispatches()).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
    await expect(actorHost.readBinding({ id: memberId, role: 'implementer' })).resolves.toMatchObject({ status: 'invalid' })
  }, 30000)

  it('migrates the bound goals-v3 main journal, preserves exact goal state/history, and revoked source rejects read/write', async () => {
    const f = await setup()
    const workspacePath = path.join(f.root, 'workspace-goal')
    await mkdir(workspacePath, { recursive: true })
    const sourceRoot = path.join(f.root, 'goal-source-home')
    const targetRoot = path.join(f.root, 'goal-target-home')
    const wsSource = await localWorkspace(workspacePath, { home: sourceRoot })
    onTestFinished(() => wsSource.close())
    const wKey = path.basename(wsSource.root)
    const directoryId = wsSource.directoryId
    const sessionId = 'session-goal-v3'
    const birth = 'c'.repeat(64)
    const goalRoot = path.join(sourceRoot, 'goals-v3', wKey, directoryId)
    const store = sessionGoalV3(wsSource.storage, goalRoot, sessionId, birth, async () => {}, { stateRoot: sourceRoot })
    const created = await store.command('goal-1', () => ({
      type: 'create', actor: 'user', commandId: 'goal-1', expected: null,
      objective: 'Ship the migrated v3 goal', maxGoalRounds: 4, budgetTokens: 1000,
    }))
    expect(created).toMatchObject({ status: 'applied', seq: 1 })
    const editCmd = (ref) => ({
      type: 'edit', actor: 'user', commandId: 'edit-2', expected: ref,
      objective: 'Ship the migrated v3 goal with exact history',
    })
    const edited = await store.command('edit-2', (view, lookup) => lookup('edit-2') ?? editCmd(view.goal.ref))
    expect(edited).toMatchObject({ status: 'applied', seq: 2 })
    const stateBefore = await store.state()
    expect(stateBefore.seq).toBe(2)
    expect(stateBefore.goal.objective).toBe('Ship the migrated v3 goal with exact history')
    const goalFile = path.join(goalRoot, birth, FILE)
    const goalBytes = await readFile(goalFile)
    const relativePath = `goals-v3/${wKey}/${directoryId}/${birth}`
    // Unselected sibling session history in source must remain source-only.
    const siblingFile = path.join(wsSource.root, 'session-sibling', FILE)
    await mkdir(path.dirname(siblingFile), { recursive: true })
    await writeFile(siblingFile, 'goals-sibling-session-history\n')
    const result = await migrateBoundStateJournals({
      sourceRoot, targetRoot,
      journals: [{ area: 'goals-v3', relativePath }],
    })
    expect(result.stateId).toBe((await readStateRoot(targetRoot)).stateId)
    expect(result.journals).toEqual([{ area: 'goals-v3', relativePath, sha256: sha(goalBytes), bytes: goalBytes.length }])
    expect(await readFile(path.join(targetRoot, relativePath, FILE))).toEqual(goalBytes)
    expect(await readFile(goalFile)).toEqual(goalBytes)
    await expect(readStateRoot(sourceRoot)).resolves.toBeNull()
    await expect(stat(path.join(targetRoot, 'sessions', wKey, 'session-sibling'))).rejects.toMatchObject({ code: 'ENOENT' })
    // Real target localWorkspace + production sessionGoalV3 reader sees exact state/history.
    const wsTarget = await localWorkspace(workspacePath, { home: targetRoot })
    onTestFinished(() => wsTarget.close())
    const targetGoalRoot = path.join(targetRoot, 'goals-v3', path.basename(wsTarget.root), wsTarget.directoryId)
    const targetStore = sessionGoalV3(wsTarget.storage, targetGoalRoot, sessionId, birth, async () => {}, { stateRoot: targetRoot })
    expect(await targetStore.state()).toEqual(stateBefore)
    expect((await targetStore.lookup('goal-1'))?.commandId).toBe('goal-1')
    // Revoked source rejects both reads and writes before effects.
    await expect(store.state()).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
    await expect(store.command('edit-3', (view) => ({
      type: 'edit', actor: 'user', commandId: 'edit-3', expected: view.goal?.ref ?? created.goal.ref,
      objective: 'must not write after revoke',
    }))).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
    expect((await targetStore.state())).toEqual(stateBefore)
  })

  it('refuses legacy unbound goals-v3 journals unchanged and rejects malformed goals-v3 locator shape', async () => {
    const f = await setup()
    const workspacePath = path.join(f.root, 'workspace-goal-legacy')
    await mkdir(workspacePath, { recursive: true })
    const sourceRoot = path.join(f.root, 'goal-legacy-home')
    const ws = await localWorkspace(workspacePath, { home: sourceRoot })
    onTestFinished(() => ws.close())
    const wKey = path.basename(ws.root)
    const directoryId = ws.directoryId
    const sessionId = 'session-goal-legacy'
    const birth = 'd'.repeat(64)
    const goalRoot = path.join(sourceRoot, 'goals-v3', wKey, directoryId)
    const legacy = sessionGoalV3(ws.storage, goalRoot, sessionId, birth, async () => {})
    await legacy.command('goal-1', () => ({
      type: 'create', actor: 'user', commandId: 'goal-1', expected: null,
      objective: 'Legacy unbound goal', maxGoalRounds: 2, budgetTokens: 500,
    }))
    await ensureStateRoot(sourceRoot)
    const goalFile = path.join(goalRoot, birth, FILE)
    const bytes = await readFile(goalFile)
    const manifest = await readFile(stateRootManifestPath(sourceRoot))
    const targetRoot = path.join(f.root, 'goal-legacy-target')
    await expect(migrateBoundStateJournals({
      sourceRoot, targetRoot,
      journals: [{ area: 'goals-v3', relativePath: `goals-v3/${wKey}/${directoryId}/${birth}` }],
    })).rejects.toMatchObject({ code: 'STATE_MIGRATION_LEGACY_UNBOUND' })
    expect(await readFile(goalFile)).toEqual(bytes)
    expect(await readFile(stateRootManifestPath(sourceRoot))).toEqual(manifest)
    await expect(stat(targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    for (const bad of [
      `goals-v3/${wKey}/${directoryId}`,
      `goal-v3-runs/${wKey}/${directoryId}/${birth}`,
      `sessions/${wKey}/.goals-v3/${birth}`,
      `goals-v3/${wKey}/../${birth}`,
    ])
      await expect(migrateBoundStateJournals({
        sourceRoot, targetRoot,
        journals: [{ area: 'goals-v3', relativePath: bad }],
      })).rejects.toMatchObject({ code: 'STATE_MIGRATION_INVALID_LOCATOR' })
  })
})
