import { mkdir, mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  STATE_MIGRATION_INTENT_FILE,
  boundFeatureJournal,
  ensureStateRoot,
  localWorkspace,
  migrateBoundStateJournals,
  planStateJournalRetention,
  readStateRoot,
  stateRootManifestPath,
} from '@ih-neo/local-session'
import { COMMIT_LOG_GENERATION, generationFileName } from '@ih-neo/session-commit-log'

const control = vi.hoisted(() => ({
  calls: [],
  renames: [],
  publishHook: null,
  failSync: null,
}))

vi.mock('@ih-neo/fs-lock', async (importOriginal) => {
  const actual = await importOriginal()
  const fail = (message, kind) => Object.assign(new Error(message), { code: 'EIO', injected: kind })
  return {
    ...actual,
    durablePublish: async (existing, next, options) => {
      control.calls.push({ existing, next, options })
      const action = control.publishHook ? await control.publishHook({ existing, next, options }) : null
      if (action === 'fail-before') throw fail(`injected durablePublish failure ${existing} -> ${next}`, 'durablePublish')
      if (action === 'fail-after') {
        await actual.durablePublish(existing, next, options)
        throw fail(`injected post-publication failure ${existing} -> ${next}`, 'durablePublish-after')
      }
      return actual.durablePublish(existing, next, options)
    },
  }
})

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    rename: async (existing, next) => {
      await actual.rename(existing, next)
      control.renames.push({ existing, next })
    },
    open: async (file, flags, mode) => {
      const handle = await actual.open(file, flags, mode)
      if (!control.failSync || typeof file !== 'string' || !control.failSync(file, flags)) return handle
      return new Proxy(handle, {
        get(target, property) {
          if (property === 'sync') {
            return async () => { throw Object.assign(new Error(`injected fsync failure for ${file}`), { code: 'EIO', injected: 'fsync' }) }
          }
          const value = Reflect.get(target, property, target)
          return typeof value === 'function' ? value.bind(target) : value
        },
      })
    },
  }
})

afterEach(() => {
  control.calls.length = 0
  control.renames.length = 0
  control.publishHook = null
  control.failSync = null
})

const FILE = generationFileName(COMMIT_LOG_GENERATION)
const w = 'a'.repeat(64)
const d = 'b'.repeat(64)
const birth = '1'.repeat(64)
const exists = async (file) => stat(file).then(() => true).catch((cause) => cause.code === 'ENOENT' ? false : Promise.reject(cause))
const tempLeftovers = async (dir) => (await readdir(dir)).filter((name) => name.endsWith('.tmp'))

async function setupMigration() {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-migration-durability-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'workspace')
  await mkdir(workspace)
  const ws = await localWorkspace(workspace, { home: path.join(root, 'home') })
  onTestFinished(() => ws.close())
  const sourceRoot = path.join(root, 'source-home')
  const targetRoot = path.join(root, 'target-home')
  await ensureStateRoot(sourceRoot)
  const header = { kind: 'ih-neo/ptc-runs', schema: 1, sessionId: 'durability-ptc', birth }
  const ownerRoot = path.join(sourceRoot, 'ptc-runs', w, d)
  const journal = boundFeatureJournal(ws.storage, ownerRoot, birth, header, { stateRoot: sourceRoot })
  await journal.append(0, { run: 'durability-one' })
  await journal.append(1, { run: 'durability-two' })
  const relativePath = `ptc-runs/${w}/${d}/${birth}`
  const sourceFile = path.join(ownerRoot, birth, FILE)
  const bytes = await readFile(sourceFile)
  control.calls.length = 0
  return {
    root, ws, sourceRoot, targetRoot,
    journals: [{ area: 'ptc-runs', relativePath }],
    stateId: (await readStateRoot(sourceRoot)).stateId,
    sourceFile,
    targetFile: path.join(targetRoot, relativePath, FILE),
    bytes,
    intentFile: path.join(sourceRoot, STATE_MIGRATION_INTENT_FILE),
    sourceManifest: stateRootManifestPath(sourceRoot),
    targetManifest: stateRootManifestPath(targetRoot),
  }
}

const activeRoots = async (f) => {
  const roots = []
  if (await readStateRoot(f.sourceRoot)) roots.push('source')
  if (await readStateRoot(f.targetRoot)) roots.push('target')
  return roots
}

describe('state-root and migration durable publication coupling', () => {
  it('state-root publishes its manifest via durablePublish no-replace and propagates failures without false success', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'neo-state-root-durability-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))

    const stateRoot = path.join(root, 'state')
    const manifestPath = stateRootManifestPath(stateRoot)
    const calls = []
    control.publishHook = ({ existing, next, options }) => {
      if (next === manifestPath) calls.push({ existing, next, options })
      return null
    }
    const created = await ensureStateRoot(stateRoot)
    expect(calls).toHaveLength(1)
    expect(calls[0].options).toEqual({ replace: false })
    expect(path.dirname(calls[0].existing)).toBe(stateRoot)
    expect(calls[0].existing).not.toBe(manifestPath)
    expect(await tempLeftovers(stateRoot)).toEqual([])

    // Existing valid manifest is converged by passive read, never republished.
    control.calls.length = 0
    await expect(ensureStateRoot(stateRoot)).resolves.toEqual(created)
    expect(control.calls).toEqual([])

    // Publication failure before commit propagates; no manifest/temp is left.
    const failRoot = path.join(root, 'fail-state')
    control.publishHook = ({ next }) => next === stateRootManifestPath(failRoot) ? 'fail-before' : null
    await expect(ensureStateRoot(failRoot)).rejects.toMatchObject({ code: 'EIO', injected: 'durablePublish' })
    expect(await exists(stateRootManifestPath(failRoot))).toBe(false)
    expect(await tempLeftovers(failRoot)).toEqual([])

    // A reported failure after publication took effect is still a failure, not
    // a success claim; readers observe the published manifest and retry converges.
    const afterRoot = path.join(root, 'after-state')
    control.publishHook = ({ next }) => next === stateRootManifestPath(afterRoot) ? 'fail-after' : null
    await expect(ensureStateRoot(afterRoot)).rejects.toMatchObject({ code: 'EIO', injected: 'durablePublish-after' })
    const published = await readStateRoot(afterRoot)
    expect(published?.stateId).toMatch(/^[0-9a-f]{64}$/)
    control.calls.length = 0
    control.publishHook = null
    await expect(ensureStateRoot(afterRoot)).resolves.toEqual(published)
    expect(control.calls).toEqual([])

    // Strict temporary-file fsync failure propagates before any publication.
    const syncRoot = path.join(root, 'sync-state')
    control.failSync = (file) => path.dirname(file) === syncRoot && file.endsWith('.tmp')
    await expect(ensureStateRoot(syncRoot)).rejects.toMatchObject({ code: 'EIO', injected: 'fsync' })
    control.failSync = null
    expect(await exists(stateRootManifestPath(syncRoot))).toBe(false)
    expect(await tempLeftovers(syncRoot)).toEqual([])
    await expect(ensureStateRoot(syncRoot)).resolves.toMatchObject({ kind: 'ih-neo/state-root' })
  })

  it('migration publishes intent and revocation marker without replacement and uses the platform directory publication primitive', async () => {
    const f = await setupMigration()
    const seen = []
    control.publishHook = ({ existing, next, options }) => {
      if ([f.intentFile, f.sourceManifest, f.targetManifest].some((p) => next === p) || next.startsWith(path.join(f.sourceRoot, '.ih-neo-state.revoked-')) || next === f.targetRoot)
        seen.push({ existing, next, options })
      return null
    }
    const result = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals })
    expect(result).toMatchObject({ stateId: f.stateId, targetRoot: f.targetRoot })

    const intent = seen.find((call) => call.next === f.intentFile)
    expect(intent).toMatchObject({ options: { replace: false } })
    expect(path.dirname(intent.existing)).toBe(f.sourceRoot)
    expect(intent.existing).not.toBe(f.intentFile)

    const revoke = seen.find((call) => call.existing === f.sourceManifest)
    expect(revoke).toMatchObject({ options: { replace: false } })
    expect(revoke.next).toBe(result.revokedManifest)
    expect(path.dirname(revoke.next)).toBe(f.sourceRoot)
    expect(revoke.next).toMatch(/\.ih-neo-state\.revoked-[0-9a-f]{16}\.json$/)

    const publish = (process.platform === 'win32' ? seen : control.renames).find((call) => call.next === f.targetRoot)
    expect(publish).toBeDefined()
    if (process.platform === 'win32') expect(publish).toMatchObject({ options: { replace: false } })
    expect(path.dirname(publish.existing)).toBe(f.root)
    expect(path.basename(publish.existing)).toMatch(/^\.target-home\.staging-[0-9a-f]{16}$/)
    expect(publish.existing).not.toBe(f.targetRoot)

    expect(await activeRoots(f)).toEqual(['target'])
    expect(await exists(f.intentFile)).toBe(false)
    expect(await readFile(f.sourceFile)).toEqual(f.bytes)
    expect(await readFile(f.targetFile)).toEqual(f.bytes)
    expect(await tempLeftovers(f.sourceRoot)).toEqual([])
  })

  it('staging fsync failure propagates with source active, no target, intent or staging leftovers', async () => {
    const f = await setupMigration()
    control.failSync = (file) => /\.target-home\.staging-[0-9a-f]{16}[\\/]/.test(file)
    const failure = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals }).catch((error) => error)
    expect(failure).toMatchObject({ code: 'EIO', injected: 'fsync' })
    expect(failure.published).toBeUndefined()
    expect(failure.rolledBack).toBeUndefined()
    control.failSync = null
    expect(await activeRoots(f)).toEqual(['source'])
    expect(await readStateRoot(f.sourceRoot)).toMatchObject({ stateId: f.stateId })
    await expect(stat(f.targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await exists(f.intentFile)).toBe(false)
    expect((await readdir(f.root)).filter((name) => name.includes('.staging-'))).toEqual([])
    expect(await readFile(f.sourceFile)).toEqual(f.bytes)
    const retried = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals })
    expect(retried.stateId).toBe(f.stateId)
    expect(retried.recovered).toBeUndefined()
    expect(await activeRoots(f)).toEqual(['target'])
  })

  it('intent publication failure propagates before revoke and leaves source untouched without false claims', async () => {
    const f = await setupMigration()
    control.publishHook = ({ next }) => next === f.intentFile ? 'fail-before' : null
    const failure = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals }).catch((error) => error)
    control.publishHook = null
    expect(failure).toMatchObject({ code: 'EIO', injected: 'durablePublish' })
    expect(failure.published).toBeUndefined()
    expect(failure.rolledBack).toBeUndefined()
    expect(await activeRoots(f)).toEqual(['source'])
    expect(await exists(f.intentFile)).toBe(false)
    expect(await exists(f.targetRoot)).toBe(false)
    expect((await readdir(f.root)).filter((name) => name.includes('.staging-'))).toEqual([])
    expect(await readFile(f.sourceFile)).toEqual(f.bytes)
    const retried = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals })
    expect(retried.recovered).toBeUndefined()
    expect(await activeRoots(f)).toEqual(['target'])
  })

  it('revocation publication failure rolls back truthfully without claiming published', async () => {
    const f = await setupMigration()
    control.publishHook = ({ next }) => next.includes('.ih-neo-state.revoked-') ? 'fail-before' : null
    const failure = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals }).catch((error) => error)
    control.publishHook = null
    expect(failure).toMatchObject({ code: 'EIO', injected: 'durablePublish', rolledBack: true })
    expect(failure.published).toBeUndefined()
    expect(await activeRoots(f)).toEqual(['source'])
    expect(await exists(f.intentFile)).toBe(false)
    expect(await exists(f.targetRoot)).toBe(false)
    expect((await readdir(f.root)).filter((name) => name.includes('.staging-'))).toEqual([])
    expect(await readFile(f.sourceFile)).toEqual(f.bytes)
    const retried = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals })
    expect(retried.recovered).toBeUndefined()
    expect(await activeRoots(f)).toEqual(['target'])
  })

  it('rollback publication failure leaves the durable intent for recovery and does not claim rolledBack', async () => {
    const f = await setupMigration()
    control.publishHook = ({ existing, next }) =>
      existing.includes('.ih-neo-state.revoked-') && next === f.sourceManifest ? 'fail-before' : null
    const failure = await migrateBoundStateJournals(
      { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals },
      { testFailAt: 'publish' },
    ).catch((error) => error)
    control.publishHook = null
    expect(failure).toMatchObject({ code: 'STATE_MIGRATION_RECOVERY_CONFLICT' })
    expect(failure.rollbackError).toMatchObject({ code: 'EIO', injected: 'durablePublish' })
    expect(failure.rolledBack).toBeUndefined()
    expect(failure.published).toBeUndefined()
    expect(await exists(f.sourceManifest)).toBe(false)
    expect(await exists(f.targetRoot)).toBe(false)
    expect(await exists(f.intentFile)).toBe(true)
    const intent = JSON.parse(await readFile(f.intentFile, 'utf8'))
    expect(await exists(intent.revokedMarker)).toBe(true)
    expect(await exists(intent.stagingRoot)).toBe(true)

    const recovered = await migrateBoundStateJournals({ sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals })
    expect(recovered).toMatchObject({ stateId: f.stateId, recovered: true, recovery: 'resumed' })
    expect(await activeRoots(f)).toEqual(['target'])
    expect(await exists(f.intentFile)).toBe(false)
    expect(await readFile(f.targetFile)).toEqual(f.bytes)
  })

  it('target publication reported as failed after taking effect is not rolled back or claimed as published, and recovery converges', async () => {
    const f = await setupMigration()
    const input = { sourceRoot: f.sourceRoot, targetRoot: f.targetRoot, journals: f.journals }
    if (process.platform === 'win32') {
      control.publishHook = ({ next }) => next === f.targetRoot ? 'fail-after' : null
    } else {
      // POSIX publishes directories by rename followed by a strict parent fsync.
      control.failSync = (file, flags) => file === f.root && flags === 'r' && control.renames.some(({ next }) => next === f.targetRoot)
    }
    const failure = await migrateBoundStateJournals(input).catch((error) => error)
    control.publishHook = null
    control.failSync = null
    expect(failure).toMatchObject({ code: 'STATE_MIGRATION_RECOVERY_CONFLICT', published: false })
    expect(failure.rolledBack).toBeUndefined()
    // The target name became visible despite the reported failure: recovery
    // must neither restore the source into a dual-active state nor delete target.
    expect(await readStateRoot(f.targetRoot)).toMatchObject({ stateId: f.stateId })
    expect(await exists(f.sourceManifest)).toBe(false)
    expect(await exists(f.intentFile)).toBe(true)
    const intent = JSON.parse(await readFile(f.intentFile, 'utf8'))
    expect(await exists(intent.revokedMarker)).toBe(true)
    expect(await readFile(f.targetFile)).toEqual(f.bytes)

    await expect(planStateJournalRetention(input)).resolves.toMatchObject({ eligible: false, alreadyRetained: false, reason: 'pending-intent' })
    const recovered = await migrateBoundStateJournals(input)
    expect(recovered).toMatchObject({ stateId: f.stateId, recovered: true, recovery: 'alreadyPublished' })
    expect(await activeRoots(f)).toEqual(['target'])
    expect(await exists(f.intentFile)).toBe(false)
    expect(await readFile(f.sourceFile)).toEqual(f.bytes)
    expect(await readFile(f.targetFile)).toEqual(f.bytes)
  })
})
