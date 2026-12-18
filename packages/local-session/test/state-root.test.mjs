import { mkdtemp, readFile, rm, stat, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { localWorkspace } from '@ih-neo/local-session'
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
})
