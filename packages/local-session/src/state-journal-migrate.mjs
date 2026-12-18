import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, open, readFile, readdir, realpath, rename, rm, rmdir, stat, unlink } from 'node:fs/promises'
import path from 'node:path'
import * as defaultStorage from '@ih-neo/session-commit-log'
import { COMMIT_LOG_GENERATION, acquireCommitLease, decodeCommit, generationFileName } from '@ih-neo/session-commit-log'
import { boundFeatureJournal, STATE_ROOT_BINDING_KIND } from './bound-journal.mjs'
import { readStateRoot, STATE_ROOT_KIND, STATE_ROOT_MANIFEST, STATE_ROOT_SCHEMA } from './state-root.mjs'
import { localFailure } from './resource.mjs'
import { isDeepStrictEqual } from 'node:util'
import { createTeammatesLedger, teammatesLedgerIds } from './teammates-ledger.mjs'
import { sessionGoalV3 } from './session-goal-v3.mjs'

export const STATE_JOURNAL_MIGRATION_AREAS = Object.freeze({
  'ptc-runs': 'ih-neo/ptc-runs',
  'goal-v3-runs': 'ih-neo/goal-v3-run',
  'goals-v3': 'ih-neo/session-goal-v3',
  'ptc-mode': 'ih-neo/ptc-mode',
  'teammates-mode': 'ih-neo/teammate-mode',
  'teammates-events': 'ih-neo/teammates',
  'teammates-dispatch': 'ih-neo/teammates-dispatch',
  'teammates-actor': 'ih-neo/teammates-actor',
})
const AREA_SPECS = Object.freeze({
  'ptc-runs': { kind: 'ih-neo/ptc-runs', pattern: ['ptc-runs', 'H', 'H', 'B'] },
  'goal-v3-runs': { kind: 'ih-neo/goal-v3-run', pattern: ['goal-v3-runs', 'H', 'H', 'B'] },
  'goals-v3': { kind: 'ih-neo/session-goal-v3', pattern: ['goals-v3', 'H', 'H', 'B'] },
  'ptc-mode': { kind: 'ih-neo/ptc-mode', pattern: ['sessions', 'H', '.ptc-mode', 'B'] },
  'teammates-mode': { kind: 'ih-neo/teammate-mode', pattern: ['sessions', 'H', '.teammates-mode', 'B'] },
  'teammates-events': { kind: 'ih-neo/teammates', pattern: ['sessions', 'H', '.teammates-service', 'S', 'ledger', 'H'] },
  'teammates-dispatch': { kind: 'ih-neo/teammates-dispatch', pattern: ['sessions', 'H', '.teammates-service', 'S', 'ledger', 'H'] },
  'teammates-actor': { kind: 'ih-neo/teammates-actor', pattern: ['sessions', 'H', '.teammates-service', 'S', 'actors', 'H'] },
})
const hex16 = /^[0-9a-f]{16}$/
const hash = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const fail = (code, message) => localFailure(code, message)
const hex64 = /^[0-9a-f]{64}$/
const FILE = generationFileName(COMMIT_LOG_GENERATION)
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)
const within = (parent, child) => {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function validateRoot(value, label) {
  if (typeof value !== 'string' || !value || !path.isAbsolute(value))
    throw fail('STATE_MIGRATION_INVALID_ROOT', `${label} must be an absolute path.`)
  return path.resolve(value)
}

async function checkedDirectory(dir, label, { allowMissing = false } = {}) {
  let info
  try {
    info = await lstat(dir)
  } catch (cause) {
    if (allowMissing && cause?.code === 'ENOENT') return null
    throw fail('STATE_MIGRATION_INVALID_ROOT', `${label} is unavailable.`)
  }
  if (info.isSymbolicLink() || !info.isDirectory())
    throw fail('STATE_MIGRATION_UNSAFE_PATH', `${label} must be a real directory, not a symlink/reparse point.`)
  if (!samePath(await realpath(dir), dir)) throw fail('STATE_MIGRATION_UNSAFE_PATH', `${label} is not canonical.`)
  return info
}

function validateLocators(journals) {
  if (!Array.isArray(journals) || journals.length === 0)
    throw fail('STATE_MIGRATION_INVALID_LOCATOR', 'journals must be a non-empty explicit locator array.')
  const seen = []
  const normalized = journals.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry))
      throw fail('STATE_MIGRATION_INVALID_LOCATOR', 'Each journal locator must be an object.')
    if (Object.keys(entry).some((key) => !['area', 'relativePath'].includes(key)))
      throw fail('STATE_MIGRATION_INVALID_LOCATOR', 'Journal locator accepts only area and relativePath.')
    if (typeof entry.area !== 'string' || !Object.hasOwn(STATE_JOURNAL_MIGRATION_AREAS, entry.area))
      throw fail('STATE_MIGRATION_UNSUPPORTED_AREA', `Unsupported journal area: ${String(entry.area)}`)
    if (typeof entry.relativePath !== 'string' || entry.relativePath.length === 0 || entry.relativePath.includes('\\'))
      throw fail('STATE_MIGRATION_INVALID_LOCATOR', 'relativePath must be a normalized POSIX relative path.')
    if (path.posix.isAbsolute(entry.relativePath) || entry.relativePath.split('/').some((part) => !part || part === '.' || part === '..'))
      throw fail('STATE_MIGRATION_INVALID_LOCATOR', 'relativePath must not be absolute, traverse or contain empty/dot segments.')
    const parts = entry.relativePath.split('/')
    const spec = AREA_SPECS[entry.area]
    if (
      parts.length !== spec.pattern.length ||
      !parts.every((part, index) => {
        const token = spec.pattern[index]
        return token === 'H' || token === 'B' ? hex64.test(part) : token === 'S' ? hex16.test(part) : token === part
      })
    )
      throw fail(
        'STATE_MIGRATION_INVALID_LOCATOR',
        spec.pattern[0] === 'sessions'
          ? spec.pattern.includes('.teammates-service')
            ? `relativePath for ${entry.area} must be sessions/<64hex workspaceKey>/.teammates-service/<16hex birthPrefix>/<ledger|actors>/<64hex journalId>.`
            : `relativePath for ${entry.area} must be sessions/<64hex workspaceKey>/.${entry.area}/<64hex birth>.`
          : `relativePath for ${entry.area} must be <area>/<64hex workspaceKey>/<64hex directoryId>/<64hex birth>.`,
      )
    for (const other of seen) {
      if (other === entry.relativePath || other.startsWith(entry.relativePath + '/') || entry.relativePath.startsWith(other + '/'))
        throw fail('STATE_MIGRATION_OVERLAP', 'Journal locators overlap or duplicate.')
    }
    seen.push(entry.relativePath)
    return Object.freeze({
      area: entry.area,
      relativePath: entry.relativePath,
      birth: parts[parts.length - 1],
      journalId: parts[parts.length - 1],
      ...(spec.pattern.includes('S') ? { birth16: parts[3] } : {}),
      kind: STATE_JOURNAL_MIGRATION_AREAS[entry.area],
      sessionScoped: spec.pattern[0] === 'sessions',
    })
  })
  return normalized
}

async function inspectSourceFile(sourceRoot, locator) {
  const dirs = locator.relativePath.split('/')
  let current = sourceRoot
  for (let index = 0; index < dirs.length; index++) {
    current = path.join(current, dirs[index])
    await checkedDirectory(current, `source ${dirs.slice(0, index + 1).join('/')}`)
  }
  const entries = await readdir(current)
  if (entries.length !== 1 || entries[0] !== FILE)
    throw fail('STATE_MIGRATION_UNKNOWN_FILE', 'Owner directory must contain only the allowlisted bound commit-log generation.')
  const file = path.join(current, FILE)
  const info = await lstat(file, { bigint: true })
  if (info.isSymbolicLink() || !info.isFile())
    throw fail('STATE_MIGRATION_UNSAFE_PATH', 'Journal generation must be a regular file, not a symlink/reparse point.')
  if (info.size <= 0n) throw fail('STATE_MIGRATION_INVALID_JOURNAL', 'Journal generation is empty.')
  const bytes = await readFile(file)
  let header
  try {
    const [line] = bytes.toString('utf8').replace(/\n$/, '').split('\n')
    const record = decodeCommit(line)
    header = record.ops?.[0]?.kind === 'header' ? record.ops[0].value : null
  } catch {
    throw fail('STATE_MIGRATION_INVALID_JOURNAL', 'Journal header is not a valid digest-covered commit.')
  }
  const invalidHeader = () => fail('STATE_MIGRATION_INVALID_JOURNAL', 'Journal header does not match the allowlisted area locator.')
  if (!header || header.kind !== locator.kind || header.schema !== 1) throw invalidHeader()
  if (locator.area === 'teammates-events' || locator.area === 'teammates-dispatch') {
    if (
      typeof header.sessionId !== 'string' || !header.sessionId || typeof header.birth !== 'string' || !hex64.test(header.birth) ||
      header.birth.slice(0, 16) !== locator.birth16 || !header.config || typeof header.config !== 'object' || header.config.rootSessionId !== header.sessionId ||
      header.rootId !== header.config.rootId
    )
      throw invalidHeader()
    let ids
    try {
      ids = teammatesLedgerIds(header.sessionId, header.birth)
    } catch {
      throw invalidHeader()
    }
    if (locator.journalId !== (locator.area === 'teammates-events' ? ids.events : ids.dispatches)) throw invalidHeader()
    if (locator.area === 'teammates-dispatch' && !hex64.test(header.eventLedger ?? '')) throw invalidHeader()
  } else if (locator.area === 'teammates-actor') {
    if (
      typeof header.rootSessionId !== 'string' || !header.rootSessionId || typeof header.rootBirth !== 'string' || !hex64.test(header.rootBirth) ||
      header.rootBirth.slice(0, 16) !== locator.birth16 || typeof header.memberId !== 'string' || !header.memberId ||
      hash(['ih-neo/teammates-actor-log/v1', header.rootSessionId, header.rootBirth, header.memberId]) !== locator.journalId
    )
      throw invalidHeader()
  } else if (header.birth !== locator.birth || typeof header.sessionId !== 'string' || !header.sessionId) throw invalidHeader()
  if (header.stateBinding === undefined)
    throw fail('STATE_MIGRATION_LEGACY_UNBOUND', 'Legacy unbound journals are refused; migration never auto-adopts them.')
  const binding = header.stateBinding
  if (
    !binding ||
    typeof binding !== 'object' ||
    Array.isArray(binding) ||
    Object.keys(binding).length !== 4 ||
    binding.kind !== STATE_ROOT_BINDING_KIND ||
    binding.schema !== 1 ||
    binding.journalId !== locator.journalId ||
    !hex64.test(binding.stateId)
  )
    throw fail('STATE_MIGRATION_INVALID_JOURNAL', 'Journal state-root binding is malformed.')
  return { locator, relativePath: locator.relativePath, file, dir: current, bytes, digest: sha(bytes), size: info.size, mtimeNs: info.mtimeNs, dev: info.dev, ino: info.ino, header, stateId: binding.stateId }
}

async function validateStaged(storage, stagingRoot, entry) {
  const withoutBinding = { ...entry.header }
  delete withoutBinding.stateBinding
  const journalRoot = path.join(stagingRoot, ...entry.relativePath.split('/').slice(0, -1))
  const id = entry.locator.journalId
  const wrapped = boundFeatureJournal(storage, journalRoot, id, withoutBinding, { stateRoot: stagingRoot })
  const rows = await wrapped.read((rawRows, value) => rawRows.map((row) => value(row)))
  if (entry.locator.area === 'teammates-events' || entry.locator.area === 'teammates-dispatch') {
    const ledger = createTeammatesLedger(storage, journalRoot, {
      sessionId: entry.header.sessionId,
      birth: entry.header.birth,
      config: entry.header.config,
      stateRoot: stagingRoot,
    })
    if (entry.locator.area === 'teammates-events') await ledger.read()
    else await ledger.readDispatches()
  } else if (entry.locator.area === 'teammates-actor') {
    if (rows.length === 0 || rows.some((row) => !isDeepStrictEqual(row, withoutBinding)))
      throw fail('STATE_MIGRATION_INVALID_JOURNAL', 'Actor binding rows do not match the bound member identity.')
  } else if (entry.locator.area === 'goals-v3') {
    const store = sessionGoalV3(
      storage,
      journalRoot,
      entry.header.sessionId,
      entry.header.birth,
      async () => {},
      { stateRoot: stagingRoot },
    )
    await store.state()
  }
}

/** Read only the digest-covered header/path to derive the native writer lease target. */
async function inspectLeaseTarget(sourceRoot, locator) {
  const dirs = locator.relativePath.split('/')
  let current = sourceRoot
  for (let index = 0; index < dirs.length; index++) {
    current = path.join(current, dirs[index])
    await checkedDirectory(current, `source ${dirs.slice(0, index + 1).join('/')}`)
  }
  const names = await readdir(current)
  if (names.length !== 1 || names[0] !== FILE)
    throw fail('STATE_MIGRATION_UNKNOWN_FILE', 'Owner directory must contain only the allowlisted bound commit-log generation.')
  const file = path.join(current, FILE)
  const info = await lstat(file)
  if (info.isSymbolicLink() || !info.isFile())
    throw fail('STATE_MIGRATION_UNSAFE_PATH', 'Journal generation must be a regular file, not a symlink/reparse point.')
  let header
  try {
    const text = await readFile(file, 'utf8')
    const [line] = text.replace(/\n$/, '').split('\n')
    const record = decodeCommit(line)
    header = record.ops?.[0]?.kind === 'header' ? record.ops[0].value : null
  } catch {
    throw fail('STATE_MIGRATION_INVALID_JOURNAL', 'Journal header is not a valid digest-covered commit.')
  }
  const binding = header?.stateBinding
  if (header?.kind === locator.kind && header?.schema === 1 && binding === undefined)
    throw fail('STATE_MIGRATION_LEGACY_UNBOUND', 'Legacy unbound journals are refused; migration never auto-adopts them.')
  if (
    !header || header.kind !== locator.kind || header.schema !== 1 || !binding || binding.kind !== STATE_ROOT_BINDING_KIND ||
    binding.schema !== 1 || binding.journalId !== locator.journalId
  )
    throw fail('STATE_MIGRATION_INVALID_JOURNAL', 'Journal header does not match the allowlisted area locator.')
  return {
    locator,
    file,
    journalId: binding.journalId,
    // featureJournal(storage, root, id): native commit-log default lockRoot is root,
    // i.e. the parent directory of the <journalId> owner directory.
    lockRoot: path.dirname(current),
  }
}

const isLeaseConflict = (cause) => cause?.name === 'SessionLockConflictError'

async function acquireExclusiveLeases(targets, busyCode, label) {
  const leases = []
  const ordered = [...targets].sort((a, b) => a.locator.relativePath.localeCompare(b.locator.relativePath))
  try {
    for (const target of ordered) {
      try {
        leases.push(await acquireCommitLease(target.journalId, { lockRoot: target.lockRoot, deadlineMs: 100 }))
      } catch (cause) {
        if (isLeaseConflict(cause))
          throw fail(busyCode, `${label} ${target.locator.area}:${target.locator.relativePath} is busy (active native writer lease).`)
        throw cause
      }
    }
    return leases
  } catch (cause) {
    for (const lease of [...leases].reverse()) await lease.release().catch(() => {})
    throw cause
  }
}

async function releaseLeases(leases) {
  for (const lease of [...leases].reverse()) await lease.release().catch(() => {})
}

/**
 * Explicit offline migration of already-bound state-scoped journals.
 * Only bound ptc-runs and goal-v3-runs locators are accepted. Offline = caller
 * must close writers; this function does not stop live processes.
 * Crash windows: after target rename (manifest commit marker) and before source
 * manifest revocation both roots may temporarily be active. After revocation
 * the source is no longer active; no rollback is attempted after publish.
 */
export async function migrateBoundStateJournals(input, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw fail('STATE_MIGRATION_INVALID_INPUT', 'migrateBoundStateJournals requires {sourceRoot,targetRoot,journals}.')
  if (Object.keys(input).some((key) => !['sourceRoot', 'targetRoot', 'journals'].includes(key)))
    throw fail('STATE_MIGRATION_INVALID_INPUT', 'Only sourceRoot, targetRoot and journals are accepted.')
  const sourceRoot = validateRoot(input.sourceRoot, 'sourceRoot')
  const targetRoot = validateRoot(input.targetRoot, 'targetRoot')
  if (samePath(sourceRoot, targetRoot) || within(sourceRoot, targetRoot) || within(targetRoot, sourceRoot))
    throw fail('STATE_MIGRATION_OVERLAP', 'sourceRoot and targetRoot must not be equal or nested.')
  const journals = validateLocators(input.journals)
  const storage = options.storage ?? defaultStorage
  if (options.afterStage !== undefined && typeof options.afterStage !== 'function')
    throw fail('STATE_MIGRATION_INVALID_INPUT', 'afterStage hook must be a function.')
  if (options.beforePublish !== undefined && typeof options.beforePublish !== 'function')
    throw fail('STATE_MIGRATION_INVALID_INPUT', 'beforePublish hook must be a function.')
  await checkedDirectory(sourceRoot, 'sourceRoot')
  let sourceManifest
  try {
    sourceManifest = await readStateRoot(sourceRoot)
  } catch {
    throw fail('STATE_MIGRATION_SOURCE_MANIFEST', 'Source state-root manifest is invalid.')
  }
  if (!sourceManifest) throw fail('STATE_MIGRATION_SOURCE_MANIFEST', 'Source state-root manifest is missing.')
  const manifestInfo = await lstat(path.join(sourceRoot, STATE_ROOT_MANIFEST))
  if (manifestInfo.isSymbolicLink() || !manifestInfo.isFile())
    throw fail('STATE_MIGRATION_UNSAFE_PATH', 'Source manifest must be a regular file.')
  const targetInfo = await checkedDirectory(targetRoot, 'targetRoot', { allowMissing: true })
  if (targetInfo && (await readdir(targetRoot)).length !== 0)
    throw fail('STATE_MIGRATION_TARGET_NOT_EMPTY', 'Target must be absent or an empty fresh directory.')
  const targetParent = path.dirname(targetRoot)
  await checkedDirectory(targetParent, 'target parent')

  const leaseTargets = []
  for (const locator of journals) leaseTargets.push(await inspectLeaseTarget(sourceRoot, locator))
  const stagingRoot = path.join(targetParent, `.${path.basename(targetRoot)}.staging-${randomBytes(8).toString('hex')}`)
  const lockRoot = path.join(targetParent, `.${path.basename(targetRoot)}.locks-${randomBytes(8).toString('hex')}`)
  let stagingCreated = false
  let published = false
  let leases = []
  try {
    // Hold native kernel writer leases for every source journal in stable sorted
    // path order before integrity copy/hash/reverification and through publish+revoke.
    leases = await acquireExclusiveLeases(leaseTargets, 'STATE_MIGRATION_SOURCE_BUSY', 'Source journal')
    const entries = []
    for (const locator of journals) entries.push(await inspectSourceFile(sourceRoot, locator))
    if (entries.some((entry) => entry.stateId !== sourceManifest.stateId))
      throw fail('STATE_MIGRATION_SOURCE_BINDING', 'Selected source journal binding does not match the source manifest.')
    await mkdir(stagingRoot, { mode: 0o700 })
    stagingCreated = true
    const manifestBody = JSON.stringify(sourceManifest)
    const stagedManifest = await open(path.join(stagingRoot, STATE_ROOT_MANIFEST), 'wx', 0o600)
    await stagedManifest.writeFile(manifestBody + '\n', 'utf8')
    await stagedManifest.sync().catch(() => {})
    await stagedManifest.close()
    for (const entry of entries) {
      const destinationDir = path.join(stagingRoot, ...entry.relativePath.split('/'))
      await mkdir(destinationDir, { recursive: true, mode: 0o700 })
      const destination = path.join(destinationDir, FILE)
      const handle = await open(destination, 'wx', 0o600)
      try {
        await handle.writeFile(entry.bytes)
        await handle.sync().catch(() => {})
      } finally {
        await handle.close()
      }
      const stagedBytes = await readFile(destination)
      const stagedInfo = await stat(destination, { bigint: true })
      if (stagedInfo.size !== entry.size || sha(stagedBytes) !== entry.digest)
        throw fail('STATE_MIGRATION_STAGED_TAMPERED', 'Staged journal bytes or size differ from source.')
    }
    await options.afterStage?.({ stagingRoot })
    for (const entry of entries) {
      const staged = path.join(stagingRoot, ...entry.relativePath.split('/'), FILE)
      const info = await lstat(staged, { bigint: true })
      if (info.isSymbolicLink() || !info.isFile() || info.size !== entry.size || sha(await readFile(staged)) !== entry.digest)
        throw fail('STATE_MIGRATION_STAGED_TAMPERED', 'Staged journal failed hash/size verification.')
    }
    // Validate with the real bound reader against the copied target manifest;
    // lock artifacts are directed outside the staged publication tree.
    const validatingStorage = {
      ...storage,
      openCommitLog: (commitOptions, mode, ...rest) =>
        storage.openCommitLog({ ...commitOptions, lockRoot }, mode, ...rest),
    }
    for (const entry of entries) await validateStaged(validatingStorage, stagingRoot, entry)
    await options.beforePublish?.({ stagingRoot, targetRoot, sourceRoot })
    // Re-stat and re-hash source immediately before publish; source must be unchanged.
    for (const entry of entries) {
      const info = await lstat(entry.file, { bigint: true })
      if (
        info.isSymbolicLink() || !info.isFile() || info.size !== entry.size || info.mtimeNs !== entry.mtimeNs ||
        info.dev !== entry.dev || info.ino !== entry.ino || sha(await readFile(entry.file)) !== entry.digest
      )
        throw fail('STATE_MIGRATION_SOURCE_CHANGED', 'Source journal changed during staged copy; nothing published.')
    }
    if (targetInfo) await rmdir(targetRoot)
    await rename(stagingRoot, targetRoot)
    stagingCreated = false
    published = true
    const manifest = path.join(sourceRoot, STATE_ROOT_MANIFEST)
    const revoked = path.join(sourceRoot, `.ih-neo-state.revoked-${randomBytes(8).toString('hex')}.json`)
    try {
      await rename(manifest, revoked)
    } catch (cause) {
      const error = fail('STATE_MIGRATION_REVOKE_FAILED', 'Target published but source manifest revocation failed.')
      error.published = true
      error.revoked = false
      throw error
    }
    return Object.freeze({
      stateId: sourceManifest.stateId,
      targetRoot,
      sourceRoot,
      revokedManifest: revoked,
      journals: Object.freeze(entries.map((entry) => Object.freeze({ area: entry.locator.area, relativePath: entry.relativePath, sha256: entry.digest, bytes: Number(entry.size) }))),
    })
  } finally {
    if (stagingCreated) await rm(stagingRoot, { recursive: true, force: true }).catch(() => {})
    await rm(lockRoot, { recursive: true, force: true }).catch(() => {})
    await releaseLeases(leases)
  }
}

export const STATE_RETENTION_CONFIRM_TOKEN = 'apply-verified-retention'
const REVOKED_PREFIX = '.ih-neo-state.revoked-'
const validManifestJson = (text) => {
  try {
    const value = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === 3 &&
      value.kind === STATE_ROOT_KIND && value.schema === STATE_ROOT_SCHEMA && hex64.test(value.stateId)
      ? { kind: STATE_ROOT_KIND, schema: STATE_ROOT_SCHEMA, stateId: value.stateId }
      : null
  } catch {
    return null
  }
}

async function inspectRetentionRoots(sourceRoot, targetRoot) {
  await checkedDirectory(sourceRoot, 'sourceRoot')
  if (!(await checkedDirectory(targetRoot, 'targetRoot', { allowMissing: true })))
    return { ok: false, reason: 'target-missing' }
  let targetManifest
  try {
    targetManifest = await readStateRoot(targetRoot)
  } catch {
    return { ok: false, reason: 'target-manifest-invalid' }
  }
  if (!targetManifest) return { ok: false, reason: 'target-not-active' }
  const targetManifestInfo = await lstat(path.join(targetRoot, STATE_ROOT_MANIFEST))
  if (targetManifestInfo.isSymbolicLink() || !targetManifestInfo.isFile()) return { ok: false, reason: 'target-manifest-unsafe' }
  const sourceManifestPath = path.join(sourceRoot, STATE_ROOT_MANIFEST)
  try {
    const info = await lstat(sourceManifestPath)
    if (info.isSymbolicLink() || !info.isFile()) return { ok: false, reason: 'source-manifest-unsafe' }
    return { ok: false, reason: 'source-active' }
  } catch (cause) {
    if (cause?.code !== 'ENOENT') return { ok: false, reason: 'source-manifest-unsafe' }
  }
  const names = (await readdir(sourceRoot)).filter((name) => name.startsWith(REVOKED_PREFIX) && name.endsWith('.json'))
  let matched = false
  for (const name of names) {
    const file = path.join(sourceRoot, name)
    const info = await lstat(file)
    if (info.isSymbolicLink() || !info.isFile()) return { ok: false, reason: 'revoked-marker-unsafe' }
    const manifest = validManifestJson(await readFile(file, 'utf8'))
    if (!manifest) return { ok: false, reason: 'revoked-marker-invalid' }
    if (manifest.stateId === targetManifest.stateId) matched = true
  }
  if (!names.length) return { ok: false, reason: 'revoked-marker-missing' }
  if (!matched) return { ok: false, reason: 'revoked-marker-mismatch' }
  return { ok: true, stateId: targetManifest.stateId, targetManifest }
}

const retentionReason = (code) => {
  switch (code) {
    case 'STATE_MIGRATION_UNSAFE_PATH': return 'unsafe-path'
    case 'STATE_MIGRATION_UNKNOWN_FILE': return 'unknown-file'
    case 'STATE_MIGRATION_LEGACY_UNBOUND': return 'source-unbound'
    case 'STATE_MIGRATION_INVALID_ROOT': return 'missing'
    case 'STATE_MIGRATION_INVALID_JOURNAL': return 'invalid-journal'
    default: return typeof code === 'string' ? code.toLowerCase() : 'invalid'
  }
}

/**
 * Read-only operator retention plan. It never deletes, creates, repairs or
 * renames anything. Eligible only for already-migrated, source-revoked,
 * byte-identical target copies with exact expected bound generation files.
 */
export async function planStateJournalRetention(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw fail('STATE_MIGRATION_INVALID_INPUT', 'planStateJournalRetention requires {sourceRoot,targetRoot,journals}.')
  if (Object.keys(input).some((key) => !['sourceRoot', 'targetRoot', 'journals'].includes(key)))
    throw fail('STATE_MIGRATION_INVALID_INPUT', 'Only sourceRoot, targetRoot and journals are accepted.')
  const sourceRoot = validateRoot(input.sourceRoot, 'sourceRoot')
  const targetRoot = validateRoot(input.targetRoot, 'targetRoot')
  if (samePath(sourceRoot, targetRoot) || within(sourceRoot, targetRoot) || within(targetRoot, sourceRoot))
    throw fail('STATE_MIGRATION_OVERLAP', 'sourceRoot and targetRoot must not be equal or nested.')
  const locators = validateLocators(input.journals)
  let roots
  try {
    roots = await inspectRetentionRoots(sourceRoot, targetRoot)
  } catch (cause) {
    if (cause?.code === 'STATE_MIGRATION_UNSAFE_PATH') roots = { ok: false, reason: 'unsafe-root' }
    else throw catchRetentionRoot(cause)
  }
  const journals = []
  for (const locator of locators) {
    const entry = { area: locator.area, relativePath: locator.relativePath, status: 'ineligible' }
    if (!roots.ok) {
      entry.reason = roots.reason
      journals.push(entry)
      continue
    }
    const sourceFile = path.join(sourceRoot, ...locator.relativePath.split('/'), FILE)
    const targetFile = path.join(targetRoot, ...locator.relativePath.split('/'), FILE)
    let sourceMissing = false
    try {
      await lstat(sourceFile)
    } catch (cause) {
      if (cause?.code === 'ENOENT' || cause?.code === 'ENOTDIR') sourceMissing = true
      else {
        entry.reason = 'source-unreadable'
        journals.push(entry)
        continue
      }
    }
    let target
    try {
      target = await inspectSourceFile(targetRoot, locator)
    } catch (cause) {
      entry.reason = cause?.code === 'STATE_MIGRATION_INVALID_ROOT' ? 'target-missing' : retentionReason(cause?.code)
      if (cause?.code && cause.code.startsWith('STATE_MIGRATION_')) entry.errorCode = cause.code
      journals.push(entry)
      continue
    }
    if (target.stateId !== roots.stateId) {
      entry.reason = 'target-binding-mismatch'
      journals.push(entry)
      continue
    }
    if (sourceMissing) {
      entry.status = 'already-retained'
      entry.reason = 'source-absent'
      entry.sha256 = target.digest
      entry.bytes = Number(target.size)
      journals.push(entry)
      continue
    }
    let source
    try {
      source = await inspectSourceFile(sourceRoot, locator)
    } catch (cause) {
      entry.reason = retentionReason(cause?.code)
      if (cause?.code && cause.code.startsWith('STATE_MIGRATION_')) entry.errorCode = cause.code
      journals.push(entry)
      continue
    }
    if (source.stateId !== roots.stateId || target.stateId !== source.stateId) {
      entry.reason = 'state-id-mismatch'
      journals.push(entry)
      continue
    }
    if (source.size !== target.size || source.digest !== target.digest) {
      entry.reason = 'target-mismatch'
      journals.push(entry)
      continue
    }
    entry.status = 'eligible'
    entry.sha256 = source.digest
    entry.bytes = Number(source.size)
    journals.push(entry)
  }
  const allReady = roots.ok && journals.every((entry) => entry.status === 'eligible' || entry.status === 'already-retained')
  return Object.freeze({
    ok: true,
    stateId: roots.stateId ?? null,
    sourceRoot,
    targetRoot,
    eligible: allReady && journals.some((entry) => entry.status === 'eligible'),
    alreadyRetained: allReady && journals.every((entry) => entry.status === 'already-retained'),
    ...(!roots.ok ? { reason: roots.reason } : {}),
    journals: Object.freeze(journals.map((entry) => Object.freeze(entry))),
  })
}

function catchRetentionRoot(cause) {
  if (cause?.code === 'STATE_MIGRATION_INVALID_ROOT') return cause
  return cause
}

/**
 * Explicit operator cleanup of already-migrated duplicate source generations.
 * Requires confirmation; recomputes a fresh plan and re-verifies each item
 * immediately before unlinking only its exact generation file. Empty dirs,
 * revoked markers, sourceRoot and target are never removed. Per-item failures
 * are reported truthfully; there is no rollback across items.
 */
export async function applyStateJournalRetention(input, options = {}) {
  if (
    options.confirm !== STATE_RETENTION_CONFIRM_TOKEN &&
    options.confirm !== true &&
    options.apply !== true
  )
    throw fail('STATE_RETENTION_CONFIRMATION_REQUIRED', 'Retention apply requires explicit operator confirmation.')
  const plan = await planStateJournalRetention(input)
  if (
    !plan.journals.every((entry) => entry.status === 'eligible' || entry.status === 'already-retained')
  ) {
    const error = fail('STATE_RETENTION_PLAN_INELIGIBLE', 'Retention plan is not entirely eligible or already retained.')
    error.plan = plan
    throw error
  }
  const sourceRoot = validateRoot(input.sourceRoot, 'sourceRoot')
  const results = []
  let leases = []
  try {
    const eligibleTargets = []
    for (const item of plan.journals) {
      if (item.status !== 'eligible') continue
      const locator = validateLocators([{ area: item.area, relativePath: item.relativePath }])[0]
      eligibleTargets.push(await inspectLeaseTarget(sourceRoot, locator))
    }
    // Acquire every needed source writer lease before the first deletion so a
    // busy later journal cannot cause partial cleanup.
    if (eligibleTargets.length)
      leases = await acquireExclusiveLeases(eligibleTargets, 'STATE_RETENTION_SOURCE_BUSY', 'Retention source journal')
    for (const item of plan.journals) {
      if (item.status === 'already-retained') {
        results.push(Object.freeze({ area: item.area, relativePath: item.relativePath, status: 'already-retained' }))
        continue
      }
      try {
        const fresh = await planStateJournalRetention({
          sourceRoot: input.sourceRoot,
          targetRoot: input.targetRoot,
          journals: [{ area: item.area, relativePath: item.relativePath }],
        })
        const check = fresh.journals[0]
        if (!fresh.ok || check.status !== 'eligible' || check.sha256 !== item.sha256 || check.bytes !== item.bytes)
          throw fail('STATE_RETENTION_CHANGED', 'Source/target changed before retention unlink.')
        const locator = validateLocators([{ area: item.area, relativePath: item.relativePath }])[0]
        const source = await inspectSourceFile(sourceRoot, locator)
        if (source.stateId !== plan.stateId || source.digest !== item.sha256 || Number(source.size) !== item.bytes)
          throw fail('STATE_RETENTION_CHANGED', 'Source journal changed immediately before unlink.')
        const info = await lstat(source.file)
        if (info.isSymbolicLink() || !info.isFile())
          throw fail('STATE_RETENTION_CHANGED', 'Source journal is no longer a regular generation file.')
        await unlink(source.file)
        results.push(Object.freeze({ area: item.area, relativePath: item.relativePath, status: 'removed', sha256: item.sha256, bytes: item.bytes }))
      } catch (cause) {
        results.push(Object.freeze({
          area: item.area,
          relativePath: item.relativePath,
          status: 'failed',
          reason: typeof cause?.code === 'string' ? cause.code : 'STATE_RETENTION_FAILED',
        }))
      }
    }
  } finally {
    await releaseLeases(leases)
  }
  return Object.freeze({
    ok: results.every((entry) => entry.status !== 'failed'),
    applied: results.some((entry) => entry.status === 'removed'),
    stateId: plan.stateId,
    sourceRoot: plan.sourceRoot,
    targetRoot: plan.targetRoot,
    results: Object.freeze(results),
  })
}
