import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  boundFeatureJournal,
  ensureStateRoot,
  migrateBoundStateJournals,
  readStateRoot,
  stateRootManifestPath,
} from '@ih-neo/local-session'
import { localWorkspace } from '@ih-neo/local-session'
import { featureJournal } from '../src/feature-journal.mjs'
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
    await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: [s.locators[0]] })).rejects.toMatchObject({ code: 'STATE_MIGRATION_UNKNOWN_FILE' })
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
      await expect(migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: [s.locators[0]] })).rejects.toMatchObject({ code: 'STATE_MIGRATION_UNSAFE_PATH' })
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
})
