import { createHash, randomBytes } from 'node:crypto'
import { lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, rmdir, stat, unlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import * as defaultStorage from '@ih-neo/session-commit-log'
import { COMMIT_LOG_GENERATION, acquireCommitLease, decodeCommit, generationFileName } from '@ih-neo/session-commit-log'
import { durablePublish } from '@ih-neo/fs-lock'
import { boundFeatureJournal, STATE_ROOT_BINDING_KIND } from './bound-journal.mjs'
import { readStateRoot, STATE_ROOT_KIND, STATE_ROOT_MANIFEST, STATE_ROOT_SCHEMA } from './state-root.mjs'
import { localFailure } from './resource.mjs'
import { isDeepStrictEqual } from 'node:util'
import { createTeammatesLedger, teammatesLedgerIds } from './teammates-ledger.mjs'
import { sessionGoalV3 } from './session-goal-v3.mjs'
import { goalV3Meter } from './goal-v3-usage.mjs'
import { retryJournal } from './retry-progress.mjs'
import { ptcMode } from './ptc-mode.mjs'
import { teammatesMode } from './teammates-mode.mjs'

export const STATE_JOURNAL_MIGRATION_AREAS = Object.freeze({
  'ptc-runs': 'ih-neo/ptc-runs',
  'goal-v3-runs': 'ih-neo/goal-v3-run',
  'goals-v3': 'ih-neo/session-goal-v3',
  'goal-v3-usage': 'ih-neo/goal-v3-usage',
  'model-retry-progress': 'ih-neo/model-retry-progress',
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
  'goal-v3-usage': { kind: 'ih-neo/goal-v3-usage', pattern: ['goals-v3', 'H', 'H', '.meter', 'B'] },
  'model-retry-progress': { kind: 'ih-neo/model-retry-progress', pattern: ['usage', 'H', 'H', '.retry-progress', 'B'] },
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

const tokenPattern = (token) => (token === 'S' ? hex16 : hex64)
const isWildcardToken = (token) => token === 'H' || token === 'B' || token === 'S'
const patternMatches = (spec, parts) =>
  parts.length === spec.pattern.length &&
  parts.every((part, index) => {
    const token = spec.pattern[index]
    return isWildcardToken(token) ? tokenPattern(token).test(part) : token === part
  })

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
    if (!patternMatches(spec, parts))
      throw fail(
        'STATE_MIGRATION_INVALID_LOCATOR',
        spec.pattern[0] === 'sessions'
          ? spec.pattern.includes('.teammates-service')
            ? `relativePath for ${entry.area} must be sessions/<64hex workspaceKey>/.teammates-service/<16hex birthPrefix>/<ledger|actors>/<64hex journalId>.`
            : `relativePath for ${entry.area} must be sessions/<64hex workspaceKey>/.${entry.area}/<64hex birth>.`
          : `relativePath for ${entry.area} must be ${spec.pattern[0]}/<64hex workspaceKey>/<64hex directoryId>/${spec.pattern.length === 5 ? spec.pattern[3] + '/' : ''}<64hex birth>.`,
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

const coverageUnknown = (relativePath, reason) =>
  Object.assign(
    fail('STATE_MIGRATION_COVERAGE_UNKNOWN', `Cannot verify complete journal coverage at allowlisted candidate ${relativePath || '.'} (${reason}).`),
    { path: relativePath || '.', reason },
  )

const journalKey = (locator) => `${locator.area}:${locator.relativePath}`
const sortLocators = (items) =>
  [...items].sort((a, b) => {
    const left = journalKey(a)
    const right = journalKey(b)
    return left < right ? -1 : left > right ? 1 : 0
  })
const freezeLocators = (items) =>
  Object.freeze(sortLocators(items).map((item) => Object.freeze({ area: item.area, relativePath: item.relativePath })))

function incompleteCoverageError(missing, owned) {
  const frozenMissing = freezeLocators(missing)
  const locators = frozenMissing.map((item) => journalKey(item))
  const additions = frozenMissing.map((item) => `--journal ${journalKey(item)}`).join(' ')
  const error = fail(
    'STATE_MIGRATION_INCOMPLETE_COVERAGE',
    `Fresh migration requires complete coverage of every state-owned bound journal in the allowlisted on-disk roots. ` +
      `Missing locator(s): ${locators.join(', ')}. Add explicit selection(s): ${additions}`,
  )
  error.missing = frozenMissing
  error.owned = freezeLocators(owned ?? [])
  return error
}

function partialStateError(missing, intent) {
  const frozenMissing = freezeLocators(missing)
  const locators = frozenMissing.map((item) => journalKey(item))
  const error = fail(
    'STATE_MIGRATION_PARTIAL_STATE',
    `Migration target is already active but incomplete; missing state-owned bound journal(s): ${locators.join(', ')}. ` +
      'Source stays revoked. Target and the pending durable intent are preserved as evidence; nothing is deleted automatically before explicit operator confirmation. ' +
      'Manual review is required: first resolve the pending durable intent through supported recovery or explicit operator resolution; only after the intent is explicitly resolved may journals-repair be run (repair refuses while any intent remains pending).',
  )
  error.missing = frozenMissing
  error.stateId = intent.stateId
  error.targetRoot = intent.targetRoot
  error.sourceRoot = intent.sourceRoot
  error.pendingIntent = true
  error.manualReviewRequired = true
  return error
}

/**
 * Shared digest-covered header validation used by full selected-file
 * inspection and fixed-depth coverage inventory. Returns the binding for a
 * bound header, throws STATE_MIGRATION_LEGACY_UNBOUND for a valid legacy
 * header, and throws STATE_MIGRATION_INVALID_JOURNAL for malformed or
 * mismatched headers/bindings.
 */
function parseJournalHeader(header, locator) {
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
  return binding
}

function decodeJournalHeader(bytes) {
  // Inventory and identity checks only need the first commit. Avoid decoding
  // and splitting the entire generation on every pre-unlink check.
  const end = bytes.indexOf(0x0a)
  const record = decodeCommit(bytes.toString('utf8', 0, end < 0 ? bytes.length : end))
  return record.ops?.[0]?.kind === 'header' ? record.ops[0].value : null
}

/**
 * Fixed-depth, allowlisted-only inventory of source-on-disk bound journals.
 * Never recurses into arbitrary directories, never follows symlinks, and only
 * inspects the expected generation file inside expected-shape owner dirs.
 * Returns owned locators whose binding.stateId === stateId. Valid legacy /
 * foreign-stateId journals are ignored; uncertain expected-shape candidates
 * fail closed STATE_MIGRATION_COVERAGE_UNKNOWN.
 */
async function inventoryBoundOwnedDetailed(sourceRoot, stateId, { allowMissingGeneration = false } = {}) {
  const patterns = []
  const seenPatterns = new Set()
  for (const area of Object.keys(AREA_SPECS)) {
    const spec = AREA_SPECS[area]
    const signature = spec.pattern.join('/')
    if (seenPatterns.has(signature)) continue
    seenPatterns.add(signature)
    patterns.push({ areas: Object.keys(AREA_SPECS).filter((key) => AREA_SPECS[key].pattern.join('/') === signature), pattern: spec.pattern })
  }
  const owners = new Map()
  async function walk(dirAbs, relParts, tokens, index) {
    if (index === tokens.length) {
      owners.set(relParts.join('/'), relParts.join('/'))
      return
    }
    const token = tokens[index]
    const relDir = relParts.join('/')
    if (isWildcardToken(token)) {
      let names
      try {
        names = (await readdir(dirAbs)).sort()
      } catch (cause) {
        if (cause?.code === 'ENOENT') return
        throw coverageUnknown(relDir, 'unreadable-directory')
      }
      const re = tokenPattern(token)
      for (const name of names) {
        if (!re.test(name)) continue
        const childAbs = path.join(dirAbs, name)
        const childRel = relParts.length ? `${relDir}/${name}` : name
        let info
        try {
          info = await lstat(childAbs)
        } catch (cause) {
          if (cause?.code === 'ENOENT') continue
          throw coverageUnknown(childRel, 'unreadable')
        }
        if (info.isSymbolicLink()) throw coverageUnknown(childRel, 'symlink-reparse')
        if (!info.isDirectory()) throw coverageUnknown(childRel, 'not-directory')
        await walk(childAbs, [...relParts, name], tokens, index + 1)
      }
      return
    }
    const childAbs = path.join(dirAbs, token)
    const childRel = relParts.length ? `${relDir}/${token}` : token
    let info
    try {
      info = await lstat(childAbs)
    } catch (cause) {
      if (cause?.code === 'ENOENT') return
      throw coverageUnknown(childRel, 'unreadable')
    }
    if (info.isSymbolicLink()) throw coverageUnknown(childRel, 'symlink-reparse')
    if (!info.isDirectory()) throw coverageUnknown(childRel, 'not-directory')
    await walk(childAbs, [...relParts, token], tokens, index + 1)
  }
  for (const { pattern } of patterns) await walk(sourceRoot, [], pattern, 0)
  const owned = []
  const missingOwners = []
  for (const relativePath of [...owners.keys()].sort()) {
    const file = path.join(sourceRoot, ...relativePath.split('/'), FILE)
    let info
    try {
      info = await lstat(file)
    } catch (cause) {
      if (cause?.code === 'ENOENT') {
        if (allowMissingGeneration) {
          const parts = relativePath.split('/')
          const areas = Object.keys(AREA_SPECS).filter((area) => patternMatches(AREA_SPECS[area], parts))
          missingOwners.push(Object.freeze({ relativePath, areas: Object.freeze(areas) }))
          continue
        }
        throw coverageUnknown(`${relativePath}/${FILE}`, 'missing-generation')
      }
      throw coverageUnknown(`${relativePath}/${FILE}`, 'unreadable')
    }
    if (info.isSymbolicLink()) throw coverageUnknown(`${relativePath}/${FILE}`, 'symlink-reparse')
    if (!info.isFile()) throw coverageUnknown(`${relativePath}/${FILE}`, 'not-regular-file')
    if (info.size <= 0) throw coverageUnknown(`${relativePath}/${FILE}`, 'empty-generation')
    let bytes
    try {
      bytes = await readFile(file)
    } catch {
      throw coverageUnknown(`${relativePath}/${FILE}`, 'unreadable')
    }
    let header
    try {
      header = decodeJournalHeader(bytes)
    } catch {
      throw coverageUnknown(`${relativePath}/${FILE}`, 'corrupt-header')
    }
    if (header?.corrupt) throw coverageUnknown(`${relativePath}/${FILE}`, 'corrupt-header')
    const parts = relativePath.split('/')
    const matchingAreas = Object.keys(AREA_SPECS).filter((area) => patternMatches(AREA_SPECS[area], parts))
    const area = header && typeof header === 'object'
      ? matchingAreas.find((candidate) => AREA_SPECS[candidate].kind === header.kind) ?? null
      : null
    if (!area) throw coverageUnknown(`${relativePath}/${FILE}`, 'unclassifiable-header')
    let locator
    try {
      locator = validateLocators([{ area, relativePath }])[0]
    } catch {
      throw coverageUnknown(`${relativePath}/${FILE}`, 'unclassifiable-header')
    }
    let binding
    try {
      binding = parseJournalHeader(header, locator)
    } catch (cause) {
      if (cause?.code === 'STATE_MIGRATION_LEGACY_UNBOUND') continue
      throw coverageUnknown(`${relativePath}/${FILE}`, 'unclassifiable-header')
    }
    if (binding.stateId !== stateId) continue
    owned.push({ area, relativePath })
  }
  return Object.freeze({
    owned: Object.freeze(sortLocators(owned).map((item) => Object.freeze(item))),
    missingOwners: Object.freeze(missingOwners.sort((a, b) => (a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0))),
  })
}

async function inventoryOwnedSourceJournals(sourceRoot, stateId) {
  return (await inventoryBoundOwnedDetailed(sourceRoot, stateId)).owned
}

async function assertCompleteCoverage(sourceRoot, stateId, journals) {
  const owned = await inventoryOwnedSourceJournals(sourceRoot, stateId)
  const selected = new Set(journals.map(journalKey))
  const missing = owned.filter((item) => !selected.has(journalKey(item)))
  if (missing.length) throw incompleteCoverageError(missing, owned)
  return owned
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
    header = decodeJournalHeader(bytes)
  } catch {
    throw fail('STATE_MIGRATION_INVALID_JOURNAL', 'Journal header is not a valid digest-covered commit.')
  }
  const binding = parseJournalHeader(header, locator)
  return { locator, relativePath: locator.relativePath, file, dir: current, bytes, digest: sha(bytes), size: info.size, mtimeNs: info.mtimeNs, dev: info.dev, ino: info.ino, header, stateId: binding.stateId }
}

async function validateStaged(storage, journalRootBase, entry, stateRoot = journalRootBase) {
  const withoutBinding = { ...entry.header }
  delete withoutBinding.stateBinding
  const journalRoot = path.join(journalRootBase, ...entry.relativePath.split('/').slice(0, -1))
  const { area, journalId } = entry.locator
  const { sessionId, birth } = entry.header
  if (area === 'goals-v3') {
    // The Goal reader already decodes every bound row before canonical replay.
    await sessionGoalV3(storage, journalRoot, sessionId, birth, async () => {}, { stateRoot }).state()
    return
  }
  // Validate every stored observation through passive readers. Migrating a
  // deadline, pending usage or an unresolved attempt never grants a dispatch.
  if (area === 'goal-v3-usage') {
    await goalV3Meter(storage, path.dirname(journalRoot), sessionId, birth, undefined, { stateRoot }).read()
    return
  }
  if (area === 'model-retry-progress') {
    await retryJournal(storage, path.dirname(journalRoot), stateRoot, sessionId, birth).validate()
    return
  }
  const wrapped = boundFeatureJournal(storage, journalRoot, journalId, withoutBinding, { stateRoot })
  const rows = await wrapped.read((rawRows, value) => rawRows.map((row) => value(row)))
  if (area === 'ptc-mode' || area === 'teammates-mode') {
    // Bound mode readers decode the latest value. Keep the all-row envelope
    // check above as well, so malformed earlier records are never skipped.
    const mode = area === 'ptc-mode' ? ptcMode : teammatesMode
    await mode(storage, journalRoot, sessionId, birth, undefined, { stateRoot }).read()
  } else if (area === 'teammates-events' || area === 'teammates-dispatch') {
    const ledger = createTeammatesLedger(storage, journalRoot, { sessionId, birth, config: entry.header.config, stateRoot })
    if (area === 'teammates-events') await ledger.read()
    else await ledger.readDispatches()
  } else if (area === 'teammates-actor') {
    if (rows.length === 0 || rows.some((row) => !isDeepStrictEqual(row, withoutBinding)))
      throw fail('STATE_MIGRATION_INVALID_JOURNAL', 'Actor binding rows do not match the bound member identity.')
  }
}

/**
 * Run production readers with all native snapshot lease artifacts redirected
 * to a private OS-temp lock root (never under sourceRoot/targetRoot) and
 * removed afterwards. Read-only plans therefore do not mutate either state
 * root while still exercising real bound/ledger/goal readers.
 */
async function withReaderLockStorage(storage, task) {
  const lockRoot = await mkdtemp(path.join(tmpdir(), 'neo-state-reader-locks-'))
  try {
    const wrapped = {
      ...storage,
      openCommitLog: (options, mode, ...rest) => storage.openCommitLog({ ...options, lockRoot }, mode, ...rest),
    }
    return await task(wrapped)
  } finally {
    await rm(lockRoot, { recursive: true, force: true }).catch(() => {})
  }
}

const sameGeneration = (a, b) =>
  a.stateId === b.stateId && a.digest === b.digest && a.size === b.size &&
  a.dev === b.dev && a.ino === b.ino && a.mtimeNs === b.mtimeNs

/**
 * Validate one target generation with the full production reader stack
 * against targetRoot's active manifest stateId, and re-check target root and
 * generation identity/digest to reject concurrent replacement/corruption.
 */
async function validateTargetEntryWithReaders(storage, targetRoot, entry) {
  await checkedDirectory(targetRoot, 'targetRoot')
  await validateStaged(storage, targetRoot, entry, targetRoot)
  const after = await inspectSourceFile(targetRoot, entry.locator)
  if (!sameGeneration(after, entry))
    throw fail('STATE_MIGRATION_TARGET_CHANGED', 'Target journal changed or failed identity recheck during production reader validation.')
  await checkedDirectory(targetRoot, 'targetRoot')
  return after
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
    header = decodeJournalHeader(await readFile(file))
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

export const STATE_MIGRATION_INTENT_FILE = '.ih-neo-state.migration-intent.json'
const INTENT_KIND = 'ih-neo/state-migration-intent'
const INTENT_KEYS = ['version', 'kind', 'stateId', 'sourceRoot', 'targetRoot', 'stagingRoot', 'revokedMarker', 'journals']
const intentPathFor = (sourceRoot) => path.join(sourceRoot, STATE_MIGRATION_INTENT_FILE)
const crashMarker = (point) => Object.assign(fail('STATE_MIGRATION_TEST_CRASH', `Simulated crash at ${point}; recovery intent left durable.`), { testCrash: true, crashAt: point })
async function maybeTestCrash(point, options) {
  if (options.testCrashAt === point) throw crashMarker(point)
}
const pathInfoOrNull = async (file) => {
  try {
    return await lstat(file)
  } catch (cause) {
    if (cause?.code === 'ENOENT') return null
    throw cause
  }
}

/**
 * Remove one file name. `@ih-neo/fs-lock` publicly exposes durablePublish
 * (durable name publication) but no durable unlink/delete primitive, so a
 * removal cannot claim an fs-lock-confirmed deletion barrier. On POSIX the
 * parent directory is fsynced after unlink and open/sync/close failures
 * propagate. Windows cannot fsync a directory handle (EPERM) and has no public
 * write-through delete primitive here, so the unlink is the ordinary removal
 * and is never described as durable; recovery is driven by the durable intent
 * and receipt state instead.
 */
async function unlinkWithBestAvailableDurability(file) {
  await unlink(file)
  if (process.platform === 'win32') return
  const handle = await open(path.dirname(file), 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/** Write a private new file and flush its bytes; fsync failures propagate. */
async function writeFileSynced(file, bytes) {
  const handle = await open(file, 'wx', 0o600)
  try {
    await handle.writeFile(bytes)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * Publish the fully staged tree under targetRoot (which must be absent).
 * Windows uses fs-lock durablePublish (MoveFileExW write-through with
 * replace:false) on the directory. On POSIX durablePublish only links single
 * files and cannot publish a directory, so the atomic rename is kept with a
 * strict parent directory fsync; failures propagate.
 */
async function publishTargetDirectoryDurable(stagingRoot, targetRoot) {
  if (process.platform === 'win32') {
    await durablePublish(stagingRoot, targetRoot, { replace: false })
    return
  }
  await rename(stagingRoot, targetRoot)
  const handle = await open(path.dirname(targetRoot), 'r')
  try {
    await handle.sync()
  } finally {
    await handle.close()
  }
}

/**
 * Publish the source manifest under the recorded revoked marker name without
 * replacing an unrelated marker. Windows MoveFileExW moves the name durably.
 * POSIX durablePublish links the marker durably and leaves the manifest name
 * in place, so the source manifest is then unlinked to make the source
 * inactive (see unlinkWithBestAvailableDurability for the deletion boundary).
 */
async function revokeSourceManifest(sourceRoot, manifest, marker, { allowExistingMarker = false } = {}) {
  const manifestInfo = await pathInfoOrNull(manifest)
  if (!manifestInfo || manifestInfo.isSymbolicLink() || !manifestInfo.isFile())
    throw fail('STATE_MIGRATION_UNSAFE_PATH', 'Source manifest must be a regular file.')
  const markerPresent = (await pathInfoOrNull(marker)) !== null
  if (!markerPresent || !allowExistingMarker)
    await durablePublish(manifest, marker, { replace: false })
  if (await pathInfoOrNull(manifest)) await unlinkWithBestAvailableDurability(manifest)
}

/**
 * Restore an active source manifest from the recorded revoked marker without
 * replacing an existing manifest. Any valid duplicate marker left by POSIX
 * hard-link publication or an interrupted rollback is removed afterwards.
 * Returns true only when this call restored an inactive source.
 */
async function restoreSourceManifest(sourceRoot, marker, expectedStateId) {
  const manifest = path.join(sourceRoot, STATE_ROOT_MANIFEST)
  const active = await pathInfoOrNull(manifest)
  if (active) {
    if (active.isSymbolicLink() || !active.isFile() || validManifestJson(await readFile(manifest, 'utf8'))?.stateId !== expectedStateId)
      throw fail('STATE_MIGRATION_RECOVERY_CONFLICT', 'Source manifest changed unexpectedly during rollback.')
    if (await pathInfoOrNull(marker)) {
      if (!(await markerMatches(marker, expectedStateId)))
        throw fail('STATE_MIGRATION_RECOVERY_CONFLICT', 'Recorded revoked marker conflicts with the active source manifest.')
      await unlinkWithBestAvailableDurability(marker)
    }
    return false
  }
  if (!(await markerMatches(marker, expectedStateId)))
    throw fail('STATE_MIGRATION_RECOVERY_CONFLICT', 'Recorded revoked marker is missing/invalid; safe source rollback is impossible.')
  await durablePublish(marker, manifest, { replace: false })
  // POSIX no-replace publication links the marker; drop the leftover marker
  // name once the active manifest is durably published (Windows already moved).
  if (await pathInfoOrNull(marker)) await unlinkWithBestAvailableDurability(marker)
  return true
}
const stagingNameAllowed = (stagingRoot, targetRoot) => {
  if (typeof stagingRoot !== 'string' || !path.isAbsolute(stagingRoot)) return false
  const base = path.basename(targetRoot)
  return samePath(path.dirname(stagingRoot), path.dirname(targetRoot)) &&
    path.basename(stagingRoot).startsWith(`.${base}.staging-`) &&
    /^[0-9a-f]{16}$/.test(path.basename(stagingRoot).slice(`.${base}.staging-`.length))
}
const revokedNameAllowed = (file, sourceRoot) =>
  typeof file === 'string' && path.isAbsolute(file) && samePath(path.dirname(file), sourceRoot) &&
  /^\.ih-neo-state\.revoked-[0-9a-f]{16}\.json$/.test(path.basename(file))

async function readIntentRaw(sourceRoot) {
  const intentPath = intentPathFor(sourceRoot)
  let info
  try {
    info = await lstat(intentPath)
  } catch (cause) {
    if (cause?.code === 'ENOENT') return { exists: false, intentPath }
    throw cause
  }
  if (info.isSymbolicLink() || !info.isFile())
    throw fail('STATE_MIGRATION_INTENT_INVALID', 'Migration intent must be a regular non-symlink file.')
  let value
  try {
    value = JSON.parse(await readFile(intentPath, 'utf8'))
  } catch {
    throw fail('STATE_MIGRATION_INTENT_INVALID', 'Migration intent is not valid JSON.')
  }
  return { exists: true, intentPath, value }
}

function validateIntent(value, sourceRoot, targetRoot, journals) {
  if (
    !value || typeof value !== 'object' || Array.isArray(value) ||
    Object.keys(value).length !== INTENT_KEYS.length || INTENT_KEYS.some((key) => !Object.hasOwn(value, key)) ||
    value.version !== 1 || value.kind !== INTENT_KIND || !hex64.test(value.stateId) ||
    typeof value.sourceRoot !== 'string' || typeof value.targetRoot !== 'string' ||
    !samePath(value.sourceRoot, sourceRoot) || !samePath(value.targetRoot, targetRoot) ||
    !stagingNameAllowed(value.stagingRoot, targetRoot) || !revokedNameAllowed(value.revokedMarker, sourceRoot) ||
    !Array.isArray(value.journals)
  )
    throw fail('STATE_MIGRATION_INTENT_INVALID', 'Migration intent is malformed, escaping containment or does not match source/target.')
  if (value.journals.length !== journals.length)
    throw fail('STATE_MIGRATION_INTENT_MISMATCH', 'Retry journals do not exactly match the durable migration intent.')
  const expected = new Map(journals.map((locator) => [`${locator.area}:${locator.relativePath}`, locator]))
  const seen = new Set()
  const normalized = []
  for (const item of value.journals) {
    if (
      !item || typeof item !== 'object' || Array.isArray(item) ||
      Object.keys(item).some((key) => !['area', 'relativePath', 'sha256', 'bytes'].includes(key)) ||
      typeof item.area !== 'string' || typeof item.relativePath !== 'string' || !hex64.test(item.sha256 ?? '') ||
      !Number.isSafeInteger(item.bytes) || item.bytes <= 0
    )
      throw fail('STATE_MIGRATION_INTENT_INVALID', 'Migration intent journal metadata is malformed.')
    const key = `${item.area}:${item.relativePath}`
    if (!expected.has(key) || seen.has(key)) throw fail('STATE_MIGRATION_INTENT_MISMATCH', 'Retry journals do not exactly match the durable migration intent.')
    seen.add(key)
    normalized.push({ area: item.area, relativePath: item.relativePath, sha256: item.sha256, bytes: item.bytes })
  }
  if (seen.size !== expected.size) throw fail('STATE_MIGRATION_INTENT_MISMATCH', 'Retry journals do not exactly match the durable migration intent.')
  normalized.sort((a, b) => `${a.area}:${a.relativePath}`.localeCompare(`${b.area}:${b.relativePath}`))
  return Object.freeze({
    ...value,
    journals: Object.freeze(normalized.map((item) => Object.freeze(item))),
  })
}

async function writeIntentDurable(sourceRoot, value) {
  const intentPath = intentPathFor(sourceRoot)
  const temp = path.join(sourceRoot, `.ih-neo-state.migration-intent.${randomBytes(8).toString('hex')}.tmp`)
  try {
    // Strict temp fsync: a failed flush must never be reported as a durable
    // intent and must not proceed to publication.
    await writeFileSynced(temp, JSON.stringify(value) + '\n')
    // fs-lock durable no-replace publication is the intent commit point and
    // includes the platform durability barrier; its failures propagate.
    await durablePublish(temp, intentPath, { replace: false })
  } catch (cause) {
    await unlink(temp).catch(() => {})
    if (cause?.code === 'EEXIST') throw fail('STATE_MIGRATION_INTENT_EXISTS', 'A durable migration intent already exists; retry recovery.')
    throw cause
  }
  // Cleanup of the temporary name (durablePublish leaves it on POSIX via
  // link(2), Windows already moved it). It is not part of the published intent.
  await unlink(temp).catch(() => {})
}

async function removeIntentDurable(sourceRoot) {
  const intentPath = intentPathFor(sourceRoot)
  const info = await lstat(intentPath).catch((cause) => {
    if (cause?.code === 'ENOENT') return null
    throw cause
  })
  if (!info) return
  if (info.isSymbolicLink() || !info.isFile())
    throw fail('STATE_MIGRATION_INTENT_INVALID', 'Refusing to remove an unsafe migration intent path.')
  await unlinkWithBestAvailableDurability(intentPath)
}

async function assertExactStagingTree(stagingRoot, intent) {
  const expectedFiles = new Set([STATE_ROOT_MANIFEST, ...intent.journals.map((item) => `${item.relativePath}/${FILE}`)])
  const expectedDirs = new Set([''])
  for (const file of expectedFiles) {
    const parts = file.split('/')
    for (let i = 1; i < parts.length; i++) expectedDirs.add(parts.slice(0, i).join('/'))
  }
  async function walk(relative) {
    const dir = path.join(stagingRoot, ...(relative ? relative.split('/') : []))
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name
      const full = path.join(dir, entry.name)
      const info = await lstat(full)
      if (info.isSymbolicLink())
        throw fail('STATE_MIGRATION_STAGING_INVALID', 'Staging contains a symlink/reparse entry.')
      if (info.isDirectory()) {
        if (!expectedDirs.has(rel)) throw fail('STATE_MIGRATION_STAGING_INVALID', 'Staging contains an unknown directory.')
        await walk(rel)
      } else if (info.isFile()) {
        if (!expectedFiles.has(rel)) throw fail('STATE_MIGRATION_STAGING_INVALID', 'Staging contains an unknown file.')
      } else throw fail('STATE_MIGRATION_STAGING_INVALID', 'Staging contains an unsupported entry.')
    }
  }
  await walk('')
  for (const rel of expectedFiles) {
    const info = await lstat(path.join(stagingRoot, ...rel.split('/'))).catch(() => null)
    if (!info || info.isSymbolicLink() || !info.isFile())
      throw fail('STATE_MIGRATION_STAGING_INVALID', 'Staging is missing an expected journal generation or manifest.')
  }
}

async function validateStagingForIntent(storage, intent, journalsById) {
  const stagingRoot = intent.stagingRoot
  await checkedDirectory(stagingRoot, 'migration staging')
  let stagedManifest
  try {
    stagedManifest = await readStateRoot(stagingRoot)
  } catch {
    throw fail('STATE_MIGRATION_STAGING_INVALID', 'Staged state-root manifest is invalid.')
  }
  if (!stagedManifest || stagedManifest.stateId !== intent.stateId)
    throw fail('STATE_MIGRATION_STAGING_INVALID', 'Staged state-root manifest does not match intent.')
  await assertExactStagingTree(stagingRoot, intent)
  const lockRoot = path.join(path.dirname(intent.targetRoot), `.${path.basename(intent.targetRoot)}.recovery-locks-${randomBytes(8).toString('hex')}`)
  const validatingStorage = {
    ...storage,
    openCommitLog: (commitOptions, mode, ...rest) =>
      storage.openCommitLog({ ...commitOptions, lockRoot }, mode, ...rest),
  }
  try {
    const entries = []
    for (const item of intent.journals) {
      const locator = journalsById.get(`${item.area}:${item.relativePath}`)
      const entry = await inspectSourceFile(stagingRoot, locator)
      if (entry.stateId !== intent.stateId || entry.digest !== item.sha256 || Number(entry.size) !== item.bytes)
        throw fail('STATE_MIGRATION_STAGING_INVALID', 'Staged journal bytes do not match durable intent hashes.')
      await validateStaged(validatingStorage, stagingRoot, entry)
      entries.push(entry)
    }
    return entries
  } finally {
    await rm(lockRoot, { recursive: true, force: true }).catch(() => {})
  }
}

async function validateTargetForIntent(storage, intent, journalsById) {
  let targetManifest
  try {
    targetManifest = await readStateRoot(intent.targetRoot)
  } catch {
    return false
  }
  if (!targetManifest || targetManifest.stateId !== intent.stateId) return false
  const lockRoot = path.join(path.dirname(intent.targetRoot), `.${path.basename(intent.targetRoot)}.recovery-locks-${randomBytes(8).toString('hex')}`)
  const validatingStorage = {
    ...storage,
    openCommitLog: (commitOptions, mode, ...rest) =>
      storage.openCommitLog({ ...commitOptions, lockRoot }, mode, ...rest),
  }
  try {
    for (const item of intent.journals) {
      const locator = journalsById.get(`${item.area}:${item.relativePath}`)
      const entry = await inspectSourceFile(intent.targetRoot, locator)
      if (entry.stateId !== intent.stateId || entry.digest !== item.sha256 || Number(entry.size) !== item.bytes) return false
      await validateStaged(validatingStorage, intent.targetRoot, entry)
    }
    return true
  } catch {
    return false
  } finally {
    await rm(lockRoot, { recursive: true, force: true }).catch(() => {})
  }
}

function intentReceipt(intent, recovery) {
  return Object.freeze({
    stateId: intent.stateId,
    targetRoot: intent.targetRoot,
    sourceRoot: intent.sourceRoot,
    revokedManifest: intent.revokedMarker,
    journals: Object.freeze(intent.journals.map((item) => Object.freeze({ ...item }))),
    recovered: true,
    recovery,
  })
}

async function markerMatches(file, stateId) {
  try {
    const info = await lstat(file)
    if (info.isSymbolicLink() || !info.isFile()) return false
    return validManifestJson(await readFile(file, 'utf8'))?.stateId === stateId
  } catch {
    return false
  }
}

async function cleanupStagingSafe(stagingRoot, targetRoot) {
  if (!stagingNameAllowed(stagingRoot, targetRoot))
    throw fail('STATE_MIGRATION_RECOVERY_CONFLICT', 'Intent staging path escapes owned target sibling containment.')
  const info = await lstat(stagingRoot).catch((cause) => {
    if (cause?.code === 'ENOENT') return null
    throw cause
  })
  if (!info) return
  if (info.isSymbolicLink() || !info.isDirectory())
    throw fail('STATE_MIGRATION_RECOVERY_CONFLICT', 'Refusing to remove unsafe staging path.')
  await rm(stagingRoot, { recursive: true, force: true })
}

async function rollbackRecoveredIntent(intent, reason, extra = {}) {
  // Only rollback when target is verifiably inactive/empty; never overwrite an active target.
  const targetInfo = await lstat(intent.targetRoot).catch((cause) => {
    if (cause?.code === 'ENOENT') return null
    throw cause
  })
  if (targetInfo) {
    if (targetInfo.isSymbolicLink() || !targetInfo.isDirectory() || (await readdir(intent.targetRoot)).length > 0)
      throw fail('STATE_MIGRATION_RECOVERY_CONFLICT', 'Target is not inactive/empty; migration rollback refused.')
  }
  const manifest = path.join(intent.sourceRoot, STATE_ROOT_MANIFEST)
  // Restore the source manifest through durable no-replace publication when it
  // is inactive; validates the active manifest / recorded marker and cleans a
  // valid duplicate marker left by POSIX hard-link publication or interrupted
  // rollback. Failures propagate and leave the durable intent for retry.
  await restoreSourceManifest(intent.sourceRoot, intent.revokedMarker, intent.stateId)
  await cleanupStagingSafe(intent.stagingRoot, intent.targetRoot)
  await removeIntentDurable(intent.sourceRoot)
  const error = fail('STATE_MIGRATION_RECOVERED_ROLLBACK', `Recovered migration could not complete (${reason}); source manifest restored active and staging/intent cleaned.`)
  error.recovered = true
  error.rolledBack = true
  error.diagnostic = reason
  Object.assign(error, extra)
  throw error
}

async function recoverIntent(sourceRoot, targetRoot, journals, storage, intent, options = {}) {
  const journalsById = new Map(journals.map((locator) => [`${locator.area}:${locator.relativePath}`, locator]))
  const targetInfo = await checkedDirectory(targetRoot, 'targetRoot', { allowMissing: true })
  let targetManifest = null
  let targetInvalid = false
  if (targetInfo) {
    try {
      targetManifest = await readStateRoot(targetRoot)
    } catch {
      targetInvalid = true
    }
  }
  let sourceManifest = null
  try {
    sourceManifest = await readStateRoot(sourceRoot)
  } catch {
    throw fail('STATE_MIGRATION_RECOVERY_CONFLICT', 'Source manifest is invalid during recovery.')
  }
  const markerValid = await markerMatches(intent.revokedMarker, intent.stateId)
  // Durable old/partial intents may omit state-owned bound journals that are
  // still on disk under sourceRoot. Never resume/complete such an intent or
  // report alreadyPublished while owned journals are missing from it.
  const ownedSource = await inventoryOwnedSourceJournals(sourceRoot, intent.stateId)
  const intentJournalKeys = new Set(intent.journals.map((item) => `${item.area}:${item.relativePath}`))
  const ownedExtras = ownedSource.filter((item) => !intentJournalKeys.has(journalKey(item)))
  if (ownedExtras.length) {
    if (targetInfo && targetManifest) {
      if (targetManifest.stateId === intent.stateId) {
        const targetOwned = await inventoryOwnedSourceJournals(targetRoot, intent.stateId)
        const targetKeys = new Set(targetOwned.map(journalKey))
        const missingTarget = ownedExtras.filter((item) => !targetKeys.has(journalKey(item)))
        if (missingTarget.length) throw partialStateError(missingTarget, intent)
      }
    } else if (!targetInvalid && (!targetInfo || (await readdir(targetRoot)).length === 0)) {
      // Target is inactive/absent: never resume an incomplete old intent;
      // restore the source through the existing safe rollback mechanism and
      // report explicit incomplete-coverage evidence.
      await rollbackRecoveredIntent(intent, 'STATE_MIGRATION_INCOMPLETE_COVERAGE', {
        missing: freezeLocators(ownedExtras),
        coverageCode: 'STATE_MIGRATION_INCOMPLETE_COVERAGE',
        incompleteCoverage: true,
      })
    }
  }
  if (targetInfo && targetManifest) {
    if (targetManifest.stateId !== intent.stateId || sourceManifest !== null || !markerValid)
      throw fail('STATE_MIGRATION_RECOVERY_CONFLICT', 'Active target/source/revoked marker conflict during recovery.')
    if (!(await validateTargetForIntent(storage, intent, journalsById)))
      throw fail('STATE_MIGRATION_RECOVERY_CONFLICT', 'Published target journals do not match durable intent hashes/bindings.')
    await removeIntentDurable(sourceRoot)
    return intentReceipt(intent, 'alreadyPublished')
  }
  if (targetInvalid) throw fail('STATE_MIGRATION_RECOVERY_CONFLICT', 'Target manifest is invalid during recovery.')
  if (targetInfo && (await readdir(targetRoot)).length > 0)
    throw fail('STATE_MIGRATION_RECOVERY_CONFLICT', 'Target is nonempty without an authoritative active manifest.')
  if (sourceManifest && sourceManifest.stateId !== intent.stateId)
    throw fail('STATE_MIGRATION_RECOVERY_CONFLICT', 'Source active manifest stateId conflicts with intent.')
  if (!sourceManifest && !markerValid)
    throw fail('STATE_MIGRATION_RECOVERY_CONFLICT', 'Source is inactive but recorded revoked marker is missing/invalid.')

  let leases = []
  try {
    const leaseTargets = []
    try {
      for (const locator of journals) leaseTargets.push(await inspectLeaseTarget(sourceRoot, locator))
    } catch (cause) {
      if (cause?.code === 'STATE_MIGRATION_SOURCE_BUSY') throw cause
      await rollbackRecoveredIntent(intent, cause?.code ?? 'source-inspect-failed')
    }
    leases = await acquireExclusiveLeases(leaseTargets, 'STATE_MIGRATION_SOURCE_BUSY', 'Source journal')
    let stagedEntries
    try {
      stagedEntries = await validateStagingForIntent(storage, intent, journalsById)
    } catch (cause) {
      await rollbackRecoveredIntent(intent, cause?.code ?? 'staging-invalid')
    }
    for (const item of intent.journals) {
      const locator = journalsById.get(`${item.area}:${item.relativePath}`)
      let source
      try {
        source = await inspectSourceFile(sourceRoot, locator)
      } catch (cause) {
        await rollbackRecoveredIntent(intent, cause?.code ?? 'source-invalid')
      }
      if (source.stateId !== intent.stateId || source.digest !== item.sha256 || Number(source.size) !== item.bytes)
        await rollbackRecoveredIntent(intent, 'source-hash-mismatch')
    }
    const liveTargetInfo = await checkedDirectory(targetRoot, 'targetRoot', { allowMissing: true })
    if (liveTargetInfo && (await readdir(targetRoot)).length > 0)
      throw fail('STATE_MIGRATION_RECOVERY_CONFLICT', 'Target became nonempty during recovery.')
    if (sourceManifest) {
      if (await pathInfoOrNull(intent.revokedMarker)) {
        // Only a valid duplicate of this intent's marker (POSIX hard-link
        // publication / interrupted rollback) is acceptable; any unrelated
        // marker fails closed and is never overwritten.
        if (!(await markerMatches(intent.revokedMarker, intent.stateId)))
          throw fail('STATE_MIGRATION_RECOVERY_CONFLICT', 'Recorded revoked marker already exists while source is still active.')
      }
      await revokeSourceManifest(sourceRoot, path.join(sourceRoot, STATE_ROOT_MANIFEST), intent.revokedMarker, { allowExistingMarker: true })
    }
    try {
      if (liveTargetInfo) await rmdir(targetRoot)
      await publishTargetDirectoryDurable(intent.stagingRoot, intent.targetRoot)
    } catch (cause) {
      await rollbackRecoveredIntent(intent, cause?.code ?? 'publish-failed')
    }
    await removeIntentDurable(sourceRoot)
    return intentReceipt(intent, 'resumed')
  } finally {
    await releaseLeases(leases)
  }
}

/**
 * Explicit offline migration of already-bound state-scoped journals.
 * Only allowlisted bound locators are accepted. The caller must close writers.
 * Recovery verifies the old intent and complete coverage before publication.
 */
export async function recoverStateJournalMigration(input, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw fail('STATE_MIGRATION_INVALID_INPUT', 'recoverStateJournalMigration requires {sourceRoot,targetRoot,journals}.')
  if (Object.keys(input).some((key) => !['sourceRoot', 'targetRoot', 'journals'].includes(key)))
    throw fail('STATE_MIGRATION_INVALID_INPUT', 'Only sourceRoot, targetRoot and journals are accepted.')
  const sourceRoot = validateRoot(input.sourceRoot, 'sourceRoot')
  const targetRoot = validateRoot(input.targetRoot, 'targetRoot')
  if (samePath(sourceRoot, targetRoot) || within(sourceRoot, targetRoot) || within(targetRoot, sourceRoot))
    throw fail('STATE_MIGRATION_OVERLAP', 'sourceRoot and targetRoot must not be equal or nested.')
  const journals = validateLocators(input.journals)
  const storage = options.storage ?? defaultStorage
  await checkedDirectory(sourceRoot, 'sourceRoot')
  const raw = await readIntentRaw(sourceRoot)
  if (!raw.exists) return Object.freeze({ recovered: false, reason: 'no-intent' })
  const intent = validateIntent(raw.value, sourceRoot, targetRoot, journals)
  return recoverIntent(sourceRoot, targetRoot, journals, storage, intent, options)
}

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
  if (options.testCrashAt !== undefined && !['afterIntent', 'afterRevoke', 'afterPublish'].includes(options.testCrashAt))
    throw fail('STATE_MIGRATION_INVALID_INPUT', 'testCrashAt must be afterIntent, afterRevoke or afterPublish.')
  if (options.testFailAt !== undefined && options.testFailAt !== 'publish')
    throw fail('STATE_MIGRATION_INVALID_INPUT', 'testFailAt only supports publish.')
  await checkedDirectory(sourceRoot, 'sourceRoot')
  // Retry recovery comes before active-manifest/empty-target checks: a crash
  // can leave source revoked, target active, or target still absent.
  const rawIntent = await readIntentRaw(sourceRoot)
  if (rawIntent.exists) {
    const intent = validateIntent(rawIntent.value, sourceRoot, targetRoot, journals)
    return recoverIntent(sourceRoot, targetRoot, journals, storage, intent, options)
  }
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
  if (targetInfo && (await readdir(targetRoot)).length !== 0) {
    let targetManifest = null
    try {
      targetManifest = await readStateRoot(targetRoot)
    } catch {
      targetManifest = null
    }
    if (targetManifest && targetManifest.stateId === sourceManifest.stateId)
      throw fail('RECOVERY_DUAL_ACTIVE', 'Both source and target are active with the same stateId and no migration intent; fail closed for manual recovery.')
    throw fail('STATE_MIGRATION_TARGET_NOT_EMPTY', 'Target must be absent or an empty fresh directory.')
  }
  const targetParent = path.dirname(targetRoot)
  await checkedDirectory(targetParent, 'target parent')

  // Complete-coverage inventory is strictly read-only and runs before any
  // lease, staging or intent write. Valid legacy/unbound, foreign-stateId and
  // out-of-shape files/directories are excluded; expected-shape uncertainty
  // fails closed instead of silently stranding owned bound state.
  await assertCompleteCoverage(sourceRoot, sourceManifest.stateId, journals)

  const leaseTargets = []
  for (const locator of journals) leaseTargets.push(await inspectLeaseTarget(sourceRoot, locator))
  const stagingRoot = path.join(targetParent, `.${path.basename(targetRoot)}.staging-${randomBytes(8).toString('hex')}`)
  const lockRoot = path.join(targetParent, `.${path.basename(targetRoot)}.locks-${randomBytes(8).toString('hex')}`)
  let stagingCreated = false
  let preserveStaging = false
  let leases = []
  let intentWritten = false
  let published = false
  let intent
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
    // Every staged file is flushed with a strict handle fsync; failures
    // propagate and nothing is published.
    await writeFileSynced(path.join(stagingRoot, STATE_ROOT_MANIFEST), manifestBody + '\n')
    for (const entry of entries) {
      const destinationDir = path.join(stagingRoot, ...entry.relativePath.split('/'))
      await mkdir(destinationDir, { recursive: true, mode: 0o700 })
      const destination = path.join(destinationDir, FILE)
      await writeFileSynced(destination, entry.bytes)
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
    const validatingStorage = {
      ...storage,
      openCommitLog: (commitOptions, mode, ...rest) =>
        storage.openCommitLog({ ...commitOptions, lockRoot }, mode, ...rest),
    }
    for (const entry of entries) await validateStaged(validatingStorage, stagingRoot, entry)
    await options.beforePublish?.({ stagingRoot, targetRoot, sourceRoot })
    for (const entry of entries) {
      const info = await lstat(entry.file, { bigint: true })
      if (
        info.isSymbolicLink() || !info.isFile() || info.size !== entry.size || info.mtimeNs !== entry.mtimeNs ||
        info.dev !== entry.dev || info.ino !== entry.ino || sha(await readFile(entry.file)) !== entry.digest
      )
        throw fail('STATE_MIGRATION_SOURCE_CHANGED', 'Source journal changed during staged copy; nothing published.')
    }
    // Repeat the allowlisted inventory under held source leases immediately
    // before writing the durable intent/revoking source: a newly appeared
    // owned bound journal missing from the explicit selection aborts here
    // before intent publication or source revocation.
    await assertCompleteCoverage(sourceRoot, sourceManifest.stateId, journals)
    intent = {
      version: 1,
      kind: INTENT_KIND,
      stateId: sourceManifest.stateId,
      sourceRoot,
      targetRoot,
      stagingRoot,
      revokedMarker: path.join(sourceRoot, `.ih-neo-state.revoked-${randomBytes(8).toString('hex')}.json`),
      journals: entries.map((entry) => ({ area: entry.locator.area, relativePath: entry.relativePath, sha256: entry.digest, bytes: Number(entry.size) })),
    }
    await writeIntentDurable(sourceRoot, intent)
    intentWritten = true
    await maybeTestCrash('afterIntent', options)
    // Revoke source BEFORE target publish: no instant has both manifests active.
    // No-replace durable publication to the recorded marker (never overwrites
    // an existing marker); on POSIX the source manifest name is then unlinked.
    await revokeSourceManifest(sourceRoot, path.join(sourceRoot, STATE_ROOT_MANIFEST), intent.revokedMarker)
    await maybeTestCrash('afterRevoke', options)
    if (options.testFailAt === 'publish')
      throw fail('STATE_MIGRATION_TEST_FAIL', 'Simulated in-process publish failure after source revoke.')
    if (targetInfo) {
      if ((await readdir(targetRoot)).length !== 0)
        throw fail('STATE_MIGRATION_TARGET_NOT_EMPTY', 'Target became nonempty before publish.')
      await rmdir(targetRoot)
    }
    // Target is absent here; publish without replacement and only claim
    // success after the platform durability barrier returns.
    await publishTargetDirectoryDurable(stagingRoot, targetRoot)
    stagingCreated = false
    published = true
    await maybeTestCrash('afterPublish', options)
    await removeIntentDurable(sourceRoot)
    intentWritten = false
    return Object.freeze({
      stateId: sourceManifest.stateId,
      targetRoot,
      sourceRoot,
      revokedManifest: intent.revokedMarker,
      journals: Object.freeze(entries.map((entry) => Object.freeze({ area: entry.locator.area, relativePath: entry.relativePath, sha256: entry.digest, bytes: Number(entry.size) }))),
    })
  } catch (cause) {
    if (cause?.testCrash) {
      preserveStaging = true
      throw cause
    }
    if (intentWritten) {
      if (!published) {
        // A reported failure does not prove the name is absent: check actual
        // target state first and never restore/duplicate an active target.
        let targetActive = false
        try {
          targetActive = (await readStateRoot(targetRoot)) !== null
        } catch {
          targetActive = true
        }
        if (targetActive) {
          const error = fail('STATE_MIGRATION_RECOVERY_CONFLICT', 'Publish failed with an active target; intent/staging left for truthful recovery.')
          error.published = false
          throw error
        }
        try {
          // Derive rollback from actual on-disk state (not just the last
          // completed flag): restore the source manifest through durable
          // no-replace publication whenever it is inactive, including when a
          // revoke/rollback step reported failure after taking effect. Also
          // removes a valid duplicate marker left by POSIX hard-link publish.
          await restoreSourceManifest(sourceRoot, intent.revokedMarker, intent.stateId)
        } catch (rollbackCause) {
          // Keep the validated staging tree for truthful retry recovery; the
          // durable intent and recorded marker remain authoritative.
          preserveStaging = true
          const error = fail('STATE_MIGRATION_RECOVERY_CONFLICT', 'In-process source rollback failed; durable intent left for recovery.')
          error.rollbackError = rollbackCause
          throw error
        }
        try {
          await cleanupStagingSafe(stagingRoot, targetRoot)
          stagingCreated = false
          await removeIntentDurable(sourceRoot)
          intentWritten = false
        } catch (cleanupCause) {
          const error = fail('STATE_MIGRATION_RECOVERY_CONFLICT', 'In-process rollback cleanup failed; durable intent left for recovery.')
          error.cleanupError = cleanupCause
          throw error
        }
        if (cause && typeof cause === 'object') cause.rolledBack = true
        throw cause
      }
      const error = cause && typeof cause === 'object' ? cause : fail('STATE_MIGRATION_PUBLISHED_INTENT_PENDING', 'Target published but intent cleanup pending; retry migration for recovery.')
      error.published = true
      throw error
    }
    throw cause
  } finally {
    if (stagingCreated && !preserveStaging) await rm(stagingRoot, { recursive: true, force: true }).catch(() => {})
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

const pendingIntentMessage = 'Migration intent is still pending. Run recoverStateJournalMigration or retry relocate journals with the original roots and full journal selection before repair or cleanup.'

async function inspectRetentionRoots(sourceRoot, targetRoot) {
  await checkedDirectory(sourceRoot, 'sourceRoot')
  // Even an unreadable or malformed intent is evidence for recovery. Never
  // follow it or infer completion from the active target alone.
  if (await pathInfoOrNull(intentPathFor(sourceRoot))) return { ok: false, reason: 'pending-intent' }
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

export const STATE_REPAIR_CONFIRM_TOKEN = 'apply-verified-journal-repair'

async function inspectRepairRoots(sourceRoot, targetRoot) {
  try {
    return await inspectRetentionRoots(sourceRoot, targetRoot)
  } catch (cause) {
    if (cause?.code === 'STATE_MIGRATION_UNSAFE_PATH') return { ok: false, reason: 'unsafe-root' }
    if (cause?.code === 'STATE_MIGRATION_INVALID_ROOT') return { ok: false, reason: 'missing' }
    throw cause
  }
}

// Retention leaves the owner directory but no source header. Resolve shared
// ledger paths by the target's bound header, never by the directory alone.
async function inspectOwnerTarget(targetRoot, stateId, { relativePath, areas }) {
  for (const area of areas) {
    const locator = validateLocators([{ area, relativePath }])[0]
    try {
      const target = await inspectSourceFile(targetRoot, locator)
      if (target.stateId === stateId) return target
    } catch {
      // Another allowlisted area may own the same path shape.
    }
  }
  return null
}

async function presentRepairItem(storage, targetRoot, target, retained = false) {
  const { area, relativePath } = target.locator
  try {
    await validateTargetEntryWithReaders(storage, targetRoot, target)
  } catch (cause) {
    return {
      area, relativePath, status: 'conflict', reason: 'target-invalid',
      errorCode: typeof cause?.code === 'string' ? cause.code : 'STATE_MIGRATION_INVALID_JOURNAL',
    }
  }
  return {
    area, relativePath, status: 'already-present', sha256: target.digest, bytes: Number(target.size),
    ...(retained ? { reason: 'source-retained', retained: true } : {}),
  }
}

async function planRepairItem(storage, sourceRoot, targetRoot, stateId, locator) {
  const item = { area: locator.area, relativePath: locator.relativePath, status: 'ineligible' }
  let source
  try {
    source = await inspectSourceFile(sourceRoot, locator)
  } catch (cause) {
    item.reason = retentionReason(cause?.code)
    if (typeof cause?.code === 'string' && cause.code.startsWith('STATE_MIGRATION_')) item.errorCode = cause.code
    return item
  }
  if (source.stateId !== stateId) {
    item.reason = 'source-binding-mismatch'
    return item
  }
  let target
  try {
    target = await inspectSourceFile(targetRoot, locator)
  } catch (cause) {
    if (cause?.code === 'STATE_MIGRATION_INVALID_ROOT') {
      return { ...item, status: 'missing', sha256: source.digest, bytes: Number(source.size) }
    }
    return {
      ...item,
      status: 'conflict',
      reason: 'target-invalid',
      ...(typeof cause?.code === 'string' && cause.code.startsWith('STATE_MIGRATION_') ? { errorCode: cause.code } : {}),
    }
  }
  if (target.stateId !== stateId) {
    return { ...item, status: 'conflict', reason: 'target-binding-mismatch' }
  }
  if (target.size === source.size && target.digest === source.digest) {
    return presentRepairItem(storage, targetRoot, target)
  }
  return { ...item, status: 'conflict', reason: 'target-content-differs', sha256: source.digest, bytes: Number(source.size) }
}

const freezeRepairPlan = (plan) =>
  Object.freeze({
    ...plan,
    journals: Object.freeze(plan.journals.map((item) => Object.freeze(item))),
  })

/**
 * Read-only repair-forward plan for an already-partial completed migration:
 * active target with matching valid source revoked marker, no active source
 * manifest, no pending intent. Enumerates state-owned bound source journals
 * (or validates the optional explicit locator subset) and classifies each as
 * missing / already-present / conflict / ineligible without writes or lease
 * artifacts in either state root. Readers use a private temporary lock root.
 */
export async function planStateJournalRepair(input, options = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input))
    throw fail('STATE_MIGRATION_INVALID_INPUT', 'planStateJournalRepair requires {sourceRoot,targetRoot} or {sourceRoot,targetRoot,journals}.')
  if (Object.keys(input).some((key) => !['sourceRoot', 'targetRoot', 'journals'].includes(key)))
    throw fail('STATE_MIGRATION_INVALID_INPUT', 'Only sourceRoot, targetRoot and optional journals are accepted.')
  const sourceRoot = validateRoot(input.sourceRoot, 'sourceRoot')
  const targetRoot = validateRoot(input.targetRoot, 'targetRoot')
  if (samePath(sourceRoot, targetRoot) || within(sourceRoot, targetRoot) || within(targetRoot, sourceRoot))
    throw fail('STATE_MIGRATION_OVERLAP', 'sourceRoot and targetRoot must not be equal or nested.')
  const explicit = input.journals === undefined ? null : validateLocators(input.journals)
  const roots = await inspectRepairRoots(sourceRoot, targetRoot)
  if (!roots.ok) {
    const journals = (explicit ?? []).map((locator) => ({ area: locator.area, relativePath: locator.relativePath, status: 'ineligible', reason: roots.reason }))
    return freezeRepairPlan({
      ok: true,
      stateId: null,
      sourceRoot,
      targetRoot,
      eligible: false,
      alreadyComplete: false,
      reason: roots.reason,
      ...(roots.reason === 'pending-intent' ? { publicMessage: pendingIntentMessage } : {}),
      journals,
    })
  }
  const stateId = roots.stateId
  const storage = options.storage ?? defaultStorage
  const { owned, missingOwners } = await inventoryBoundOwnedDetailed(sourceRoot, stateId, { allowMissingGeneration: true })
  const ownedKeys = new Set(owned.map(journalKey))
  const missingByPath = new Map(missingOwners.map((owner) => [owner.relativePath, owner]))
  const items = []
  await withReaderLockStorage(storage, async (validatingStorage) => {
    for (const candidate of explicit ?? [...owned, ...missingOwners]) {
      const { area, relativePath } = candidate
      if (area && ownedKeys.has(journalKey(candidate))) {
        const locator = explicit ? candidate : validateLocators([candidate])[0]
        items.push(await planRepairItem(validatingStorage, sourceRoot, targetRoot, stateId, locator))
        continue
      }
      const owner = missingByPath.get(relativePath)
      if (!owner || (area && !owner.areas.includes(area))) {
        items.push({ area, relativePath, status: 'ineligible', reason: 'not-owned-source' })
        continue
      }
      const target = await inspectOwnerTarget(targetRoot, stateId, area ? { relativePath, areas: [area] } : owner)
      if (target) {
        items.push(await presentRepairItem(validatingStorage, targetRoot, target, true))
      } else {
        items.push({
          area: area ?? owner.areas[0], relativePath, status: 'ineligible',
          reason: 'source-missing-generation', errorCode: 'STATE_MIGRATION_COVERAGE_UNKNOWN',
        })
      }
    }
  })
  const allOk = items.length > 0 && items.every((item) => item.status === 'missing' || item.status === 'already-present')
  const eligible = allOk && items.some((item) => item.status === 'missing')
  const alreadyComplete = allOk && items.every((item) => item.status === 'already-present')
  return freezeRepairPlan({
    ok: true,
    stateId,
    sourceRoot,
    targetRoot,
    eligible,
    alreadyComplete,
    ...(!allOk ? { reason: items.length === 0 ? 'no-owned-journals' : items.some((item) => item.status === 'conflict') ? 'target-conflict' : 'source-invalid' } : {}),
    journals: sortLocators(items),
  })
}

const lstatIdentityOrNull = async (file) => {
  try {
    return await lstat(file, { bigint: true })
  } catch (cause) {
    if (cause?.code === 'ENOENT') return null
    throw cause
  }
}

async function ensureRealDirectoryNoFollow(dir, mode = 0o700) {
  let info = await lstatIdentityOrNull(dir)
  if (!info) {
    try {
      await mkdir(dir, { mode })
    } catch (cause) {
      if (cause?.code !== 'EEXIST') throw cause
    }
    info = await lstatIdentityOrNull(dir)
  }
  if (!info || info.isSymbolicLink() || !info.isDirectory())
    throw fail('STATE_REPAIR_CONFLICT', 'Target repair path contains a symlink/reparse or non-directory entry.')
  let real
  try {
    real = await realpath(dir)
  } catch {
    throw fail('STATE_REPAIR_CONFLICT', 'Target repair directory identity is unavailable.')
  }
  return { dir, dev: info.dev, ino: info.ino, real }
}

async function assertDirectoryIdentity(identity) {
  const info = await lstatIdentityOrNull(identity.dir)
  if (!info || info.isSymbolicLink() || !info.isDirectory() || info.dev !== identity.dev || info.ino !== identity.ino)
    throw fail('STATE_REPAIR_CONFLICT', 'Target repair ancestor changed identity during repair; refusing path-based write.')
  let real
  try {
    real = await realpath(identity.dir)
  } catch {
    throw fail('STATE_REPAIR_CONFLICT', 'Target repair ancestor identity is no longer resolvable.')
  }
  if (!samePath(real, identity.real))
    throw fail('STATE_REPAIR_CONFLICT', 'Target repair ancestor resolved path changed during repair.')
}

async function cleanupOwnPublication({ ownerDir, ownerIdentity, ownerFile, fileIdentity }) {
  if (fileIdentity && ownerFile) {
    const currentFile = await lstatIdentityOrNull(ownerFile).catch(() => null)
    if (
      currentFile && currentFile.isFile() && !currentFile.isSymbolicLink() &&
      currentFile.dev === fileIdentity.dev && currentFile.ino === fileIdentity.ino
    )
      await unlink(ownerFile).catch(() => {})
  }
  if (ownerIdentity && ownerDir) {
    const currentOwner = await lstatIdentityOrNull(ownerDir).catch(() => null)
    if (
      currentOwner && currentOwner.isDirectory() && !currentOwner.isSymbolicLink() &&
      currentOwner.dev === ownerIdentity.dev && currentOwner.ino === ownerIdentity.ino
    )
      // rmdir is non-recursive and succeeds only when our own owner dir is
      // empty; it never removes files/dirs created by someone else.
      await rmdir(ownerDir).catch(() => {})
  }
}

/**
 * Explicit repair-forward apply for an already-partial completed migration.
 * Requires confirmation, re-plans freshly, never reactivates/rolls back the
 * active target, verifies source real readers against target stateId under
 * source writer leases, and creates only verified missing owner dirs/files via
 * exclusive mkdir(ownerDir) + exclusive open(...,'wx',0o600) generation write
 * with strict fsync and postverify (never rename/replace over an existing
 * file/dir). Identity rechecks narrow but cannot eliminate portable Node
 * path-based check-to-use ancestor replacement races. Per-item results are
 * truthful; partial interruption leaves remaining missing items repeatable,
 * while an interrupted empty/incomplete target owner dir is classified
 * target-invalid conflict/manual on the next plan/apply and never overwritten.
 */
export async function applyStateJournalRepair(input, options = {}) {
  if (
    options.confirm !== STATE_REPAIR_CONFIRM_TOKEN &&
    options.confirm !== true &&
    options.apply !== true
  )
    throw fail('STATE_REPAIR_CONFIRMATION_REQUIRED', 'Journal repair apply requires explicit operator confirmation.')
  if (options.beforePublishItem !== undefined && typeof options.beforePublishItem !== 'function')
    throw fail('STATE_MIGRATION_INVALID_INPUT', 'beforePublishItem hook must be a function.')
  const plan = await planStateJournalRepair(input, options.storage ? { storage: options.storage } : undefined)
  if (plan.journals.some((item) => item.status === 'conflict')) {
    const error = fail('STATE_REPAIR_CONFLICT', 'Repair target contains conflicting existing bytes/paths; refusing automatic merge/overwrite, manual resolution required.')
    error.plan = plan
    throw error
  }
  if (!plan.eligible && !plan.alreadyComplete) {
    const error = fail('STATE_REPAIR_PLAN_INELIGIBLE', plan.publicMessage ?? 'Repair plan is not eligible or already complete.')
    error.plan = plan
    throw error
  }
  const storage = options.storage ?? defaultStorage
  const locators = plan.journals.map((item) => validateLocators([{ area: item.area, relativePath: item.relativePath }])[0])
  const leaseTargets = []
  for (const [index, locator] of locators.entries()) {
    // Already-cleaned retained-source items have no source generation file to
    // lease; their target validity is rechecked by the fresh single-item plan.
    if (plan.journals[index].retained) continue
    leaseTargets.push(await inspectLeaseTarget(plan.sourceRoot, locator))
  }
  const lockRoot = path.join(path.dirname(plan.targetRoot), `.${path.basename(plan.targetRoot)}.repair-locks-${randomBytes(8).toString('hex')}`)
  const results = []
  let leases = []
  try {
    leases = await acquireExclusiveLeases(leaseTargets, 'STATE_REPAIR_SOURCE_BUSY', 'Repair source journal')
    await mkdir(lockRoot, { recursive: true, mode: 0o700 })
    const validatingStorage = {
      ...storage,
      openCommitLog: (commitOptions, mode, ...rest) =>
        storage.openCommitLog({ ...commitOptions, lockRoot }, mode, ...rest),
    }
    for (const item of plan.journals) {
      const locator = validateLocators([{ area: item.area, relativePath: item.relativePath }])[0]
      try {
        const fresh = await planStateJournalRepair({
          sourceRoot: plan.sourceRoot,
          targetRoot: plan.targetRoot,
          journals: [{ area: item.area, relativePath: item.relativePath }],
        }, options.storage ? { storage: options.storage } : undefined)
        const check = fresh.journals[0]
        if (item.status === 'already-present') {
          if (check?.status === 'conflict')
            throw fail('STATE_REPAIR_CONFLICT', 'Repair target journal failed production reader verification; manual resolution required.')
          if (!fresh.alreadyComplete || check?.status !== 'already-present' || check.sha256 !== item.sha256 || check.bytes !== item.bytes)
            throw fail('STATE_REPAIR_CHANGED', 'Repair item changed before verification.')
          if (Boolean(check.retained) !== Boolean(item.retained))
            throw fail('STATE_REPAIR_CHANGED', 'Repair retained-source classification changed before verification.')
          if (item.retained) {
            // Source generation was already cleaned/removed by verified
            // retention (empty owner dir remains). Target was freshly
            // re-inspected by the single-item plan above as a valid bound
            // journal matching target stateId + planned bytes/size.
            results.push(Object.freeze({
              area: item.area,
              relativePath: item.relativePath,
              status: 'already-present',
              sha256: item.sha256,
              bytes: item.bytes,
              retained: true,
            }))
            continue
          }
          const source = await inspectSourceFile(plan.sourceRoot, locator)
          if (source.stateId !== plan.stateId || source.digest !== item.sha256 || Number(source.size) !== item.bytes)
            throw fail('STATE_REPAIR_CHANGED', 'Source journal changed before verification.')
          await validateStaged(validatingStorage, plan.sourceRoot, source, plan.targetRoot)
          results.push(Object.freeze({ area: item.area, relativePath: item.relativePath, status: 'already-present', sha256: item.sha256, bytes: item.bytes }))
          continue
        }
        if (!fresh.eligible || check?.status !== 'missing' || check.sha256 !== item.sha256 || check.bytes !== item.bytes)
          throw fail('STATE_REPAIR_CHANGED', 'Repair item changed before apply.')
        const source = await inspectSourceFile(plan.sourceRoot, locator)
        if (source.stateId !== plan.stateId || source.digest !== item.sha256 || Number(source.size) !== item.bytes)
          throw fail('STATE_REPAIR_CHANGED', 'Source journal changed before apply.')
        // Real production reader validates the complete bound journal chain
        // against the active target stateId before any target write.
        await validateStaged(validatingStorage, plan.sourceRoot, source, plan.targetRoot)
        const bytesNow = await readFile(source.file)
        if (bytesNow.length !== item.bytes || sha(bytesNow) !== item.sha256)
          throw fail('STATE_REPAIR_CHANGED', 'Source journal bytes changed before copy.')
        const parts = locator.relativePath.split('/')
        const targetRootIdentity = await ensureRealDirectoryNoFollow(plan.targetRoot)
        const ancestors = []
        let current = plan.targetRoot
        let expectedReal = targetRootIdentity.real
        for (const segment of parts.slice(0, -1)) {
          current = path.join(current, segment)
          const identity = await ensureRealDirectoryNoFollow(current)
          expectedReal = path.join(expectedReal, segment)
          if (!within(targetRootIdentity.real, identity.real) || !samePath(identity.real, expectedReal))
            throw fail('STATE_REPAIR_CONFLICT', 'Target repair ancestor escapes or is not canonical within targetRoot.')
          ancestors.push(identity)
        }
        const ownerDir = path.join(current, parts[parts.length - 1])
        await assertDirectoryIdentity(targetRootIdentity)
        for (const identity of ancestors) await assertDirectoryIdentity(identity)
        await options.beforePublishItem?.({ locator, ownerDir })
        let createdOwner = false
        let ownerIdentity = null
        let fileIdentity = null
        let ownerFile = null
        let fileHandle = null
        let repairPublished = false
        try {
          // Atomic no-replace owner-dir creation. EEXIST (including an empty
          // directory that appeared after the plan/check) is a conflict, never
          // replaced or removed.
          try {
            await mkdir(ownerDir, { mode: 0o700 })
          } catch (cause) {
            if (cause?.code === 'EEXIST')
              throw fail('STATE_REPAIR_CONFLICT', 'Target owner path already exists; refusing to replace any existing file or directory.')
            throw cause
          }
          createdOwner = true
          const ownerInfo = await lstatIdentityOrNull(ownerDir)
          if (!ownerInfo || ownerInfo.isSymbolicLink() || !ownerInfo.isDirectory())
            throw fail('STATE_REPAIR_CONFLICT', 'New target owner path is not a real directory.')
          ownerIdentity = { dir: ownerDir, dev: ownerInfo.dev, ino: ownerInfo.ino }
          const ownerReal = await realpath(ownerDir)
          if (!within(targetRootIdentity.real, ownerReal) || !samePath(ownerReal, path.join(expectedReal, parts[parts.length - 1])))
            throw fail('STATE_REPAIR_CONFLICT', 'New target owner path escapes or is not canonical within targetRoot.')
          await assertDirectoryIdentity(targetRootIdentity)
          for (const identity of ancestors) await assertDirectoryIdentity(identity)
          ownerFile = path.join(ownerDir, FILE)
          fileHandle = await open(ownerFile, 'wx', 0o600)
          const openedInfo = await fileHandle.stat({ bigint: true })
          fileIdentity = { dev: openedInfo.dev, ino: openedInfo.ino }
          await fileHandle.writeFile(bytesNow)
          await fileHandle.sync()
          const syncedInfo = await fileHandle.stat({ bigint: true })
          if (syncedInfo.dev !== fileIdentity.dev || syncedInfo.ino !== fileIdentity.ino)
            throw fail('STATE_REPAIR_VERIFY_FAILED', 'Repair generation identity changed while writing.')
          await fileHandle.close()
          fileHandle = null
          const onDiskInfo = await lstatIdentityOrNull(ownerFile)
          if (
            !onDiskInfo || onDiskInfo.isSymbolicLink() || !onDiskInfo.isFile() ||
            onDiskInfo.dev !== fileIdentity.dev || onDiskInfo.ino !== fileIdentity.ino || onDiskInfo.size !== BigInt(item.bytes)
          )
            throw fail('STATE_REPAIR_VERIFY_FAILED', 'Repair generation failed post-write identity/size verification.')
          if (sha(await readFile(ownerFile)) !== item.sha256)
            throw fail('STATE_REPAIR_VERIFY_FAILED', 'Repair generation failed post-write byte verification.')
          await assertDirectoryIdentity(targetRootIdentity)
          for (const identity of ancestors) await assertDirectoryIdentity(identity)
          if (ownerIdentity) await assertDirectoryIdentity({ ...ownerIdentity, real: ownerReal })
          const published = await inspectSourceFile(plan.targetRoot, locator)
          if (published.stateId !== plan.stateId || published.digest !== item.sha256 || Number(published.size) !== item.bytes)
            throw fail('STATE_REPAIR_VERIFY_FAILED', 'Published repair copy failed post-publish verification.')
          repairPublished = true
        } catch (cause) {
          if (fileHandle) await fileHandle.close().catch(() => {})
          if (!repairPublished) await cleanupOwnPublication({ ownerDir: createdOwner ? ownerDir : null, ownerIdentity, ownerFile, fileIdentity })
          throw cause
        } finally {
          if (fileHandle) await fileHandle.close().catch(() => {})
        }
        results.push(Object.freeze({ area: item.area, relativePath: item.relativePath, status: 'repaired', sha256: item.sha256, bytes: item.bytes }))
      } catch (cause) {
        results.push(Object.freeze({
          area: item.area,
          relativePath: item.relativePath,
          status: cause?.code === 'STATE_REPAIR_CONFLICT' ? 'conflict' : 'failed',
          reason: typeof cause?.code === 'string' ? cause.code : 'STATE_REPAIR_FAILED',
        }))
      }
    }
  } finally {
    await releaseLeases(leases)
    await rm(lockRoot, { recursive: true, force: true }).catch(() => {})
  }
  return Object.freeze({
    ok: results.every((item) => item.status === 'repaired' || item.status === 'already-present'),
    applied: results.some((item) => item.status === 'repaired'),
    stateId: plan.stateId,
    sourceRoot: plan.sourceRoot,
    targetRoot: plan.targetRoot,
    results: Object.freeze(results),
  })
}

/**
 * Read-only operator retention plan. It never deletes, creates, repairs or
 * renames anything. Eligible only for already-migrated, source-revoked,
 * byte-identical target copies with exact expected bound generation files.
 */
export async function planStateJournalRetention(input, options = {}) {
  return retentionPlan(input, options.storage ?? defaultStorage, new Map())
}

async function retentionPlan(input, storage, verified) {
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
    else throw cause
  }
  let pendingRepair = []
  let pendingCoverageCode = null
  if (roots.ok) {
    try {
      pendingRepair = await pendingRetentionRepair(sourceRoot, targetRoot, roots.stateId, storage, locators, verified)
    } catch (cause) {
      pendingCoverageCode = typeof cause?.code === 'string' ? cause.code : 'STATE_MIGRATION_COVERAGE_UNKNOWN'
    }
  }
  const repairPending = pendingCoverageCode !== null || pendingRepair.length > 0
  const journals = []
  for (const locator of locators) {
    const entry = { area: locator.area, relativePath: locator.relativePath, status: 'ineligible' }
    if (!roots.ok) {
      entry.reason = roots.reason
      if (roots.reason === 'pending-intent') entry.errorCode = 'STATE_RETENTION_PENDING_INTENT'
      journals.push(entry)
      continue
    }
    const markPendingRepair = () => {
      entry.reason = 'pending-repair'
      entry.errorCode = 'STATE_RETENTION_PENDING_REPAIR'
      if (pendingRepair.length) entry.pendingRepair = pendingRepair
      if (pendingCoverageCode !== null) entry.coverageErrorCode = pendingCoverageCode
    }
    const sourceFile = path.join(sourceRoot, ...locator.relativePath.split('/'), FILE)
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
    const validated = verified.get(journalKey(locator))
    if (!repairPending && (!validated || !sameGeneration(validated, target))) {
      entry.reason = 'target-changed'
      journals.push(entry)
      continue
    }
    if (sourceMissing) {
      if (repairPending) {
        markPendingRepair()
        journals.push(entry)
        continue
      }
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
    if (repairPending) {
      // Another owned source bound journal is missing/invalid on target (or
      // source coverage could not be established safely). Never delete a
      // verified duplicate while another owned bound journal could still be
      // stranded off-target, even though this item itself looks eligible.
      markPendingRepair()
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
    ...(roots.reason === 'pending-intent' ? { publicMessage: pendingIntentMessage } : {}),
    ...(roots.ok && repairPending ? { reason: 'pending-repair', pendingRepair: Object.freeze([...pendingRepair]) } : {}),
    journals: Object.freeze(journals.map((entry) => Object.freeze(entry))),
  })
}

/**
 * Every owned journal needs a readable bound target, including owners left
 * empty by earlier cleanup. Include explicit paths even when the source
 * directory itself has disappeared: a header alone cannot prove retention.
 */
async function pendingRetentionRepair(sourceRoot, targetRoot, stateId, storage, locators, verified) {
  const { owned, missingOwners } = await inventoryBoundOwnedDetailed(sourceRoot, stateId, { allowMissingGeneration: true })
  const selected = new Set(locators.map(journalKey))
  const owners = new Map()
  for (const { area, relativePath } of [...locators, ...owned]) owners.set(relativePath, { relativePath, areas: [area] })
  for (const owner of missingOwners) owners.set(owner.relativePath, owner)
  const pending = []
  await withReaderLockStorage(storage, async (validatingStorage) => {
    for (const owner of owners.values()) {
      const target = await inspectOwnerTarget(targetRoot, stateId, owner)
      if (!target) {
        pending.push({ area: owner.areas[0], relativePath: owner.relativePath })
        continue
      }
      const { area, relativePath } = target.locator
      const key = journalKey(target.locator)
      // Only reuse a single-journal replay within this leased apply. Always
      // re-inspect paths, binding, file identity and full digest. Replay the
      // item being removed and cross-journal ledger readers on every pass.
      const previous = verified.get(key)
      const selfContained = ['ptc-runs', 'goal-v3-runs', 'goal-v3-usage', 'model-retry-progress', 'ptc-mode'].includes(area)
      if (selfContained && !selected.has(key) && previous && sameGeneration(previous, target)) continue
      try {
        const { digest, size, dev, ino, mtimeNs } = await validateTargetEntryWithReaders(validatingStorage, targetRoot, target)
        verified.set(key, { stateId, digest, size, dev, ino, mtimeNs })
      } catch {
        verified.delete(key)
        pending.push({ area, relativePath })
      }
    }
  })
  return freezeLocators(pending)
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
  const storage = options.storage ?? defaultStorage
  const plan = await planStateJournalRetention(input, { storage })
  if (
    !plan.journals.every((entry) => entry.status === 'eligible' || entry.status === 'already-retained')
  ) {
    const error = fail('STATE_RETENTION_PLAN_INELIGIBLE', plan.publicMessage ?? 'Retention plan is not entirely eligible or already retained.')
    error.plan = plan
    throw error
  }
  const { sourceRoot, targetRoot } = plan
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
    // Never reuse pre-lease or caller-supplied validation results.
    const verified = new Map()
    for (const item of plan.journals) {
      if (item.status === 'already-retained') {
        results.push(Object.freeze({ area: item.area, relativePath: item.relativePath, status: 'already-retained' }))
        continue
      }
      try {
        const fresh = await retentionPlan({
          sourceRoot, targetRoot,
          journals: [{ area: item.area, relativePath: item.relativePath }],
        }, storage, verified)
        if (fresh.reason === 'pending-intent') throw fail('STATE_RETENTION_PENDING_INTENT', pendingIntentMessage)
        const check = fresh.journals[0]
        if (fresh.stateId !== plan.stateId || check.status !== 'eligible' || check.sha256 !== item.sha256 || check.bytes !== item.bytes)
          throw fail('STATE_RETENTION_CHANGED', 'Source/target changed before retention unlink.')
        const locator = validateLocators([{ area: item.area, relativePath: item.relativePath }])[0]
        const source = await inspectSourceFile(sourceRoot, locator)
        if (source.stateId !== plan.stateId || source.digest !== item.sha256 || Number(source.size) !== item.bytes)
          throw fail('STATE_RETENTION_CHANGED', 'Source journal changed immediately before unlink.')
        const info = await lstat(source.file)
        if (info.isSymbolicLink() || !info.isFile())
          throw fail('STATE_RETENTION_CHANGED', 'Source journal is no longer a regular generation file.')
        // Recovery still needs every source generation until the intent is
        // cleared. It may have appeared during the leased reader checks.
        if (await pathInfoOrNull(intentPathFor(sourceRoot)))
          throw fail('STATE_RETENTION_PENDING_INTENT', pendingIntentMessage)
        // No public durable-unlink primitive exists in fs-lock; on POSIX this
        // unlinks and strictly fsyncs the parent directory, on Windows it is a
        // plain unlink whose durability is not claimed (see helper contract).
        await unlinkWithBestAvailableDurability(source.file)
        results.push(Object.freeze({ area: item.area, relativePath: item.relativePath, status: 'removed', sha256: item.sha256, bytes: item.bytes }))
      } catch (cause) {
        results.push(Object.freeze({
          area: item.area,
          relativePath: item.relativePath,
          status: 'failed',
          reason: typeof cause?.code === 'string' ? cause.code : 'STATE_RETENTION_FAILED',
          ...(cause?.code === 'STATE_RETENTION_PENDING_INTENT' ? { publicMessage: pendingIntentMessage } : {}),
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
