import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { localWorkspace, ptcMode, teammatesMode, goalV3RunJournal, createTeammatesLedger } from '@ih-neo/local-session'
import { COMMIT_LOG_GENERATION, generationPath } from '@ih-neo/session-commit-log'
import { featureJournal } from '../src/feature-journal.mjs'
import {
  STATE_ROOT_BINDING_KIND,
  boundFeatureJournal,
} from '../src/bound-journal.mjs'
import {
  STATE_ROOT_KIND,
  ensureStateRoot,
  readStateRoot,
  stateRootManifestPath,
} from '../src/state-root.mjs'

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-state-root-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'workspace')
  const home = path.join(root, 'home')
  await mkdir(workspace)
  const ws = await localWorkspace(workspace, { home })
  onTestFinished(() => ws.close())
  return { root, workspace, home, ws, stateRoot: path.join(root, 'state'), journalRoot: path.join(root, 'journals') }
}

const header = { kind: 'ih-neo/test-bound', schema: 1, scope: 'r4a' }
const id = 'journal-1'

describe('state-root identity and bound journals subset', () => {
  it.each(['empty', 'partial', 'malformed', 'digest', 'other-root'])(
    'retains bound journal diagnostics if the reader cannot open (%s)', async issue => {
      const f = await setup()
      const journal = root => boundFeatureJournal(f.ws.storage, f.journalRoot, id, header, { stateRoot: root })
      const writer = journal(f.stateRoot)
      await writer.append(0, { enabled: true })
      const file = generationPath(f.journalRoot, id, COMMIT_LOG_GENERATION)
      const [first] = (await readFile(file, 'utf8')).split('\n')
      const broken = {
        empty: '',
        partial: first.slice(0, -5),
        malformed: 'not a header\n',
        digest: first.replace('ih-neo/test-bound', 'ih-neo/test-alter') + '\n',
        'other-root': first + '\ninvalid row\n',
      }[issue]
      await writeFile(file, broken)
      const reader = issue === 'other-root' ? journal(path.join(f.root, 'elsewhere')) : writer
      await expect(reader.read(rows => rows)).rejects.toMatchObject({
        code: issue === 'other-root' ? 'RELOCATION_REQUIRED' : 'FEATURE_JOURNAL_INVALID',
      })
      expect(await readFile(file, 'utf8')).toBe(broken)
    },
  )

  it('passive readers never create; concurrent manifest create converges on one id', async () => {
    const f = await setup()
    await expect(readStateRoot(f.stateRoot)).resolves.toBeNull()
    await expect(stat(f.stateRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(featureJournal(f.ws.storage, f.journalRoot, id, header).read((rows) => ({ rows }))).resolves.toEqual({ rows: [] })
    await expect(stat(f.stateRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    const created = await Promise.all(Array.from({ length: 12 }, () => ensureStateRoot(f.stateRoot)))
    const ids = new Set(created.map((value) => value.stateId))
    expect(ids.size).toBe(1)
    expect([...ids][0]).toMatch(/^[0-9a-f]{64}$/)
    const manifest = await readStateRoot(f.stateRoot)
    expect(manifest).toEqual({ kind: STATE_ROOT_KIND, schema: 1, stateId: [...ids][0] })
    expect(JSON.parse(await readFile(stateRootManifestPath(f.stateRoot), 'utf8'))).toEqual(manifest)
  })

  it('roundtrips fresh bound journals under the same root and rejects wrong/missing manifest before read or write', async () => {
    const f = await setup()
    const bound = boundFeatureJournal(f.ws.storage, f.journalRoot, id, header, { stateRoot: f.stateRoot })
    // Missing journal read is passive: no manifest or journal created.
    await expect(bound.read((rows) => ({ rows }))).resolves.toEqual({ rows: [] })
    await expect(stat(f.stateRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    await bound.append(0, { enabled: true })
    await bound.append(1, { enabled: false })
    const manifest = await readStateRoot(f.stateRoot)
    expect(manifest.stateId).toMatch(/^[0-9a-f]{64}$/)
    await expect(bound.read((rows, value) => rows.map((row) => value(row)))).resolves.toEqual([
      { enabled: true },
      { enabled: false },
    ])
    expect(manifest.stateId).toBe((await readStateRoot(f.stateRoot)).stateId)
    // Reopen with same state root works.
    const again = boundFeatureJournal(f.ws.storage, f.journalRoot, id, header, { stateRoot: f.stateRoot })
    await expect(again.read((rows, value) => rows.map((row) => value(row)))).resolves.toHaveLength(2)
    // Wrong manifest identity fails closed before default/write.
    const wrong = path.join(f.root, 'wrong-state')
    const wrongManifest = await ensureStateRoot(wrong)
    expect(wrongManifest.stateId).not.toBe(manifest.stateId)
    const moved = boundFeatureJournal(f.ws.storage, f.journalRoot, id, header, { stateRoot: wrong })
    await expect(moved.read(() => ({ leaked: true }))).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
    await expect(moved.append(2, { enabled: true })).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
    // Missing manifest in another state root fails closed.
    const missing = boundFeatureJournal(f.ws.storage, f.journalRoot, id, header, { stateRoot: path.join(f.root, 'missing-state') })
    await expect(missing.read(() => ({ leaked: true }))).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
    await expect(missing.change(() => ({ enabled: true }))).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
    await expect(stat(path.join(f.root, 'missing-state'))).rejects.toMatchObject({ code: 'ENOENT' })
    // Original rows remain exactly two and readable under the correct root.
    await expect(again.read((rows, value) => rows.map((row) => value(row)))).resolves.toEqual([
      { enabled: true },
      { enabled: false },
    ])
  })

  it('legacy unbound journals remain readable/writable in place without adopting or creating a manifest', async () => {
    const f = await setup()
    const legacy = featureJournal(f.ws.storage, f.journalRoot, id, header)
    await legacy.append(0, { enabled: true })
    const bound = boundFeatureJournal(f.ws.storage, f.journalRoot, id, header, { stateRoot: f.stateRoot })
    await expect(bound.read((rows, value) => rows.map((row) => value(row)))).resolves.toEqual([{ enabled: true }])
    await expect(stat(f.stateRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    await bound.append(1, { enabled: false })
    await expect(stat(f.stateRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(legacy.read((rows, value) => rows.map((row) => value(row)))).resolves.toEqual([
      { enabled: true },
      { enabled: false },
    ])
  })

  it('rejects malformed manifest without repair and exports binding kind', async () => {
    const f = await setup()
    await mkdir(f.stateRoot, { recursive: true })
    await writeFile(stateRootManifestPath(f.stateRoot), '{"kind":"wrong","schema":1,"stateId":"x"}')
    await expect(readStateRoot(f.stateRoot)).rejects.toMatchObject({ code: 'STATE_ROOT_INVALID' })
    await expect(ensureStateRoot(f.stateRoot)).rejects.toMatchObject({ code: 'STATE_ROOT_INVALID' })
    expect(STATE_ROOT_BINDING_KIND).toBe('ih-neo/state-root-binding')
  })

  it('wires ptc-mode, teammates-mode, goal-v3-runs and teammates ledger to bound journals only when stateRoot is supplied', async () => {
    const f = await setup()
    const birth = 'c'.repeat(64)
    const sessionId = 'session-wired'
    for (const make of [
      (root, opts) => ptcMode(f.ws.storage, root, sessionId, birth, undefined, opts),
      (root, opts) => teammatesMode(f.ws.storage, root, sessionId, birth, undefined, opts),
    ]) {
      const root = path.join(f.root, `mode-${Math.random().toString(16).slice(2)}`)
      const stateRoot = path.join(f.root, `mode-state-${Math.random().toString(16).slice(2)}`)
      const bound = make(root, { stateRoot })
      await expect(bound.read()).resolves.toMatchObject({ enabled: false })
      // Fresh missing-journal bound read stays passive; no manifest yet.
      await expect(stat(stateRoot)).rejects.toMatchObject({ code: 'ENOENT' })
      await bound.set(true)
      expect(await readStateRoot(stateRoot)).toMatchObject({ kind: STATE_ROOT_KIND })
      await expect(make(root, { stateRoot }).read()).resolves.toMatchObject({ enabled: true })
      // Wrong/missing manifest must fail closed before any default is returned.
      const wrongRoot = path.join(f.root, `wrong-${Math.random().toString(16).slice(2)}`)
      const other = await ensureStateRoot(wrongRoot)
      expect(other.stateId).not.toBe((await readStateRoot(stateRoot)).stateId)
      const moved = make(root, { stateRoot: wrongRoot })
      await expect(moved.read()).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
      await expect(moved.set(false)).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
      await expect(make(root, { stateRoot: path.join(f.root, 'missing-mode-root') }).read()).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
      // Legacy unbound journal stays readable/writable through bound mode with no manifest adoption.
      const legacyRoot = path.join(f.root, `legacy-mode-${Math.random().toString(16).slice(2)}`)
      const legacyState = path.join(f.root, `legacy-state-${Math.random().toString(16).slice(2)}`)
      await make(legacyRoot, undefined).set(true)
      const legacyBound = make(legacyRoot, { stateRoot: legacyState })
      await expect(legacyBound.read()).resolves.toMatchObject({ enabled: true })
      await legacyBound.set(false)
      await expect(stat(legacyState)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    const runsRoot = path.join(f.root, 'goal-runs')
    const runsState = path.join(f.root, 'goal-runs-state')
    const runs = goalV3RunJournal(f.ws.storage, runsRoot, sessionId, birth, undefined, { stateRoot: runsState })
    await expect(runs.read()).resolves.toBeNull()
    await expect(runs.update(() => ({ version: 1, sessionId, birth, ticket: 'one' }))).resolves.toEqual({ version: 1, sessionId, birth, ticket: 'one' })
    await expect(goalV3RunJournal(f.ws.storage, runsRoot, sessionId, birth, undefined, { stateRoot: runsState }).read()).resolves.toEqual({ version: 1, sessionId, birth, ticket: 'one' })
    const wrongRuns = path.join(f.root, 'wrong-runs-state')
    await ensureStateRoot(wrongRuns)
    await expect(goalV3RunJournal(f.ws.storage, runsRoot, sessionId, birth, undefined, { stateRoot: wrongRuns }).read()).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
    const config = {
      teamId: 'desktop-team:' + sessionId,
      rootId: sessionId,
      rootSessionId: sessionId,
      rootAuthorizedCapabilities: ['read', 'search', 'edit'],
      availableCapabilities: ['read', 'search', 'edit'],
    }
    const ledgerRoot = path.join(f.root, 'team-ledger')
    const ledgerState = path.join(f.root, 'team-state')
    const ledger = createTeammatesLedger(f.ws.storage, ledgerRoot, { sessionId, birth, config, stateRoot: ledgerState })
    await expect(ledger.read()).resolves.toMatchObject({ state: { revision: 0 } })
    const applied = await ledger.apply({ kind: 'member', id: sessionId }, {
      type: 'spawn', expectedRevision: 0, operationId: 'op-wire', name: 'alpha', role: 'implementer', description: 'wire', brief: 'brief', kind: 'fresh',
    })
    expect(applied.status).toBe('applied')
    await expect(createTeammatesLedger(f.ws.storage, ledgerRoot, { sessionId, birth, config, stateRoot: ledgerState }).read()).resolves.toMatchObject({ state: { revision: 1 } })
    const wrongLedger = path.join(f.root, 'wrong-ledger-state')
    await ensureStateRoot(wrongLedger)
    await expect(createTeammatesLedger(f.ws.storage, ledgerRoot, { sessionId, birth, config, stateRoot: wrongLedger }).read()).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
    await expect(createTeammatesLedger(f.ws.storage, ledgerRoot, { sessionId, birth, config, stateRoot: path.join(f.root, 'missing-ledger-state') }).read()).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
  })
})
