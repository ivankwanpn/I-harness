import { parseArgs } from 'node:util'
import os from 'node:os'
import path from 'node:path'
import {
  STATE_JOURNAL_MIGRATION_AREAS,
  STATE_REPAIR_CONFIRM_TOKEN,
  STATE_RETENTION_CONFIRM_TOKEN,
  applyStateJournalRepair,
  applyStateJournalRetention,
  migrateBoundStateJournals,
  planStateJournalRepair,
  planStateJournalRetention,
  relocateNativeSession,
  verifyNativeRelocation,
} from '@ih-neo/local-session'

export const relocateHelp =
  'ih-neo relocate --source-home DIR --source-workspace DIR --session ID --workspace NEW_DIR --archive NEW_DIR [--home DIR] [--image FILE]\n' +
  'ih-neo relocate verify --session ID --workspace DIR --archive DIR [--home DIR]\n' +
  'ih-neo relocate journals --source-home DIR --target-home DIR --journal <area>:<relativePath> [--journal ...]\n' +
  '  Offline bound-state-journal migration only. --source-home/--target-home are absolute normalized state-root paths.\n' +
  '  Areas: ' + Object.keys(STATE_JOURNAL_MIGRATION_AREAS).join(' | ') + '.\n' +
  '  relativePath: <area>/<64hex workspaceKey>/<64hex directoryId>/<64hex birth> for ptc-runs, goal-v3-runs and goals-v3,\n' +
  '  goal-v3-usage:goals-v3/<64hex workspaceKey>/<64hex directoryId>/.meter/<64hex birth>,\n' +
  '  model-retry-progress:usage/<64hex workspaceKey>/<64hex directoryId>/.retry-progress/<64hex birth>,\n' +
  '  or sessions/<64hex workspaceKey>/.ptc-mode/<64hex birth> | sessions/<64hex workspaceKey>/.teammates-mode/<64hex birth> for workspace-scoped modes.\n' +
  '  Teammate service journals: sessions/<64hex workspaceKey>/.teammates-service/<16hex birthPrefix>/<ledger|actors>/<64hex journalId> (roles: teammates-events / teammates-dispatch use ledger, teammates-actor uses actors).\n' +
  '  Fresh migration requires COMPLETE coverage of every state-owned bound journal in the allowlisted on-disk roots: whole-manifest selection revocation is fail-closed STATE_MIGRATION_INCOMPLETE_COVERAGE listing missing locators and --journal additions. Valid legacy/unbound, foreign-stateId and out-of-shape entries are ignored; expected-shape uncertain/corrupt/symlink candidates fail STATE_MIGRATION_COVERAGE_UNKNOWN. Only the exact explicitly listed bound journal generations are copied; sibling session logs/history and unlisted subtrees are never copied.\n' +
  '  Source must carry a valid state manifest and already-bound journals; target must be absent or an empty fresh directory.\n' +
  '  Legacy unbound journals are refused. Stop all writers first (native leases block legitimate Neo writers; raw writers are not protected). Revoke-before-publish + durable source intent prevent transient dual-active; rerun the same command after a crash to auto-recover (receipt recovered:true, recovery resumed|alreadyPublished).'
  + '\nih-neo relocate journals-retain --source-home DIR --target-home DIR --journal <area>:<relativePath> [--journal ...] [--apply]\n' +
  '  Default is a read-only dry-run retention plan. --apply explicitly deletes ONLY verified duplicated source generation files.\n' +
  '  Requires valid revoked source marker matching active target stateId, exact bound source/target byte+size match; never deletes target, revoked marker, dirs or sibling logs. Repeated apply reports already-retained idempotently.\n' +
  '  Plans/applies validate every owned target journal with full production readers; plans/applies block with ineligible reason pending-repair (STATE_RETENTION_PENDING_REPAIR, zero deletions) while any other state-owned bound source journal is still missing/invalid or body-corrupt on target; finish journals-repair first.\n' +
  '  No automatic/age-based retention. Same allowlisted areas and relativePath shapes as relocate journals.'
  + '\nih-neo relocate journals-repair --source-home DIR --target-home DIR [--journal <area>:<relativePath> ...] [--apply]\n' +
  '  Explicit repair-forward for an already-partial completed migration (active target same stateId, matching valid source revoked marker, no active source manifest, no pending intent).\n' +
  '  Default is a read-only plan (never mutates). --apply requires explicit confirmation, verifies real bound readers against target stateId under source writer leases, and creates only verified missing owned bound journals via exclusive mkdir(ownerDir) + exclusive open generation file wx/fsync/postverify, without replacing any existing file or dir.\n' +
  '  Already-present identical target copies are idempotent; differing target bytes/paths are conflict/manual and never overwritten or merged. Already-cleaned retained source entries (missing source generation leaving empty owner dir, but target at that owned identity) are accepted as already-present/retained only after full production reader validation against target stateId; corrupt/truncated target body is target-invalid conflict (apply refuses, never false success) and valid retained targets do not block other missing owned journals. Unexplained missing source candidates are per-item ineligible source-missing-generation and do not throw whole-plan failure (fresh migration strict inventory unchanged).\n' +
  '  An interrupted empty/incomplete target owner dir is truthful conflict/ineligible on later plan/apply (manual resolution; never auto-deleted/overwritten). Source stays revoked; active target is never rolled back automatically. Portable Node path checks/writes retain a check-to-use ancestor replacement race (source leases coordinate source only, not target). Pending durable intent blocks repair: STATE_MIGRATION_PARTIAL_STATE requires manual review preserving source/target/intent evidence with no automatic deletion before confirmation; only run repair after intent explicitly resolved by supported recovery/operator.\n' +
  '  Optional --journal locators restrict the plan; omitted means all state-owned bound journals from the allowlisted on-disk inventory. --apply prints the complete JSON receipt and exits nonzero when receipt.ok is not true (partial per-item failure).'

const journalUsage = (message) => {
  const error = Object.assign(new Error(message), {
    code: 'CLI_RELOCATE_JOURNAL_USAGE',
    publicMessage: `${message} ${relocateHelp}`,
  })
  return error
}

function stateRootPath(value, flag) {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.includes('\0') ||
    !path.isAbsolute(value) ||
    path.normalize(value) !== value
  )
    throw journalUsage(`${flag} must be an absolute normalized state-root path.`)
  return value
}

/**
 * Parse and run the operator-only offline bound journal migration. Returns a
 * concise JSON-safe receipt; no journal contents or secrets are included.
 */
export async function runRelocateJournals(args) {
  let v
  try {
    ;({ values: v } = parseArgs({
      args,
      options: {
        'source-home': { type: 'string' },
        'target-home': { type: 'string' },
        journal: { type: 'string', multiple: true },
      },
      strict: true,
      allowPositionals: false,
    }))
  } catch {
    throw journalUsage('Invalid relocate journals arguments.')
  }
  const sourceRoot = stateRootPath(v['source-home'], '--source-home')
  const targetRoot = stateRootPath(v['target-home'], '--target-home')
  if (!Array.isArray(v.journal) || v.journal.length === 0)
    throw journalUsage('At least one --journal <area>:<relativePath> is required.')
  const seen = new Set()
  const journals = v.journal.map((raw) => {
    if (typeof raw !== 'string' || raw.split(':').length !== 2)
      throw journalUsage('--journal must be exactly <area>:<relativePath>.')
    const [area, relativePath] = raw.split(':')
    if (!Object.hasOwn(STATE_JOURNAL_MIGRATION_AREAS, area))
      throw journalUsage(`Unknown journal area: ${area || '(empty)'}.`)
    if (!relativePath) throw journalUsage('Journal relativePath is required.')
    const key = `${area}:${relativePath}`
    if (seen.has(key)) throw journalUsage(`Duplicate journal locator: ${key}.`)
    seen.add(key)
    return { area, relativePath }
  })
  const result = await migrateBoundStateJournals({ sourceRoot, targetRoot, journals })
  return {
    ok: true,
    stateId: result.stateId,
    source: result.sourceRoot,
    target: result.targetRoot,
    sourceRevoked: true,
    ...(result.recovered ? { recovered: true, recovery: result.recovery } : {}),
    journals: result.journals.map(({ area, relativePath, sha256, bytes }) => ({
      area,
      relativePath,
      sha256,
      bytes,
    })),
  }
}

/**
 * Dry-run retention plan by default; with explicit --apply runs the verified
 * source-only unlink API. Returns the JSON-safe plan/apply receipt.
 */
export async function runRelocateJournalsRetain(args) {
  let v
  try {
    ;({ values: v } = parseArgs({
      args,
      options: {
        'source-home': { type: 'string' },
        'target-home': { type: 'string' },
        journal: { type: 'string', multiple: true },
        apply: { type: 'boolean' },
      },
      strict: true,
      allowPositionals: false,
    }))
  } catch {
    throw journalUsage('Invalid relocate journals-retain arguments.')
  }
  const sourceRoot = stateRootPath(v['source-home'], '--source-home')
  const targetRoot = stateRootPath(v['target-home'], '--target-home')
  if (!Array.isArray(v.journal) || v.journal.length === 0)
    throw journalUsage('At least one --journal <area>:<relativePath> is required.')
  const seen = new Set()
  const journals = v.journal.map((raw) => {
    if (typeof raw !== 'string' || raw.split(':').length !== 2)
      throw journalUsage('--journal must be exactly <area>:<relativePath>.')
    const [area, relativePath] = raw.split(':')
    if (!Object.hasOwn(STATE_JOURNAL_MIGRATION_AREAS, area))
      throw journalUsage(`Unknown journal area: ${area || '(empty)'}.`)
    if (!relativePath) throw journalUsage('Journal relativePath is required.')
    const key = `${area}:${relativePath}`
    if (seen.has(key)) throw journalUsage(`Duplicate journal locator: ${key}.`)
    seen.add(key)
    return { area, relativePath }
  })
  const input = { sourceRoot, targetRoot, journals }
  return v.apply
    ? applyStateJournalRetention(input, { confirm: STATE_RETENTION_CONFIRM_TOKEN })
    : planStateJournalRetention(input)
}

/**
 * Read-only repair-forward plan by default; with explicit --apply runs the
 * verified missing-journal copy-forward API. Returns the JSON-safe receipt.
 */
export async function runRelocateJournalsRepair(args) {
  let v
  try {
    ;({ values: v } = parseArgs({
      args,
      options: {
        'source-home': { type: 'string' },
        'target-home': { type: 'string' },
        journal: { type: 'string', multiple: true },
        apply: { type: 'boolean' },
      },
      strict: true,
      allowPositionals: false,
    }))
  } catch {
    throw journalUsage('Invalid relocate journals-repair arguments.')
  }
  const sourceRoot = stateRootPath(v['source-home'], '--source-home')
  const targetRoot = stateRootPath(v['target-home'], '--target-home')
  let journals
  if (v.journal !== undefined) {
    if (!Array.isArray(v.journal) || v.journal.length === 0)
      throw journalUsage('--journal must provide at least one <area>:<relativePath> locator when supplied.')
    const seen = new Set()
    journals = v.journal.map((raw) => {
      if (typeof raw !== 'string' || raw.split(':').length !== 2)
        throw journalUsage('--journal must be exactly <area>:<relativePath>.')
      const [area, relativePath] = raw.split(':')
      if (!Object.hasOwn(STATE_JOURNAL_MIGRATION_AREAS, area))
        throw journalUsage(`Unknown journal area: ${area || '(empty)'}.`)
      if (!relativePath) throw journalUsage('Journal relativePath is required.')
      const key = `${area}:${relativePath}`
      if (seen.has(key)) throw journalUsage(`Duplicate journal locator: ${key}.`)
      seen.add(key)
      return { area, relativePath }
    })
  }
  const input = { sourceRoot, targetRoot, ...(journals ? { journals } : {}) }
  return v.apply
    ? applyStateJournalRepair(input, { confirm: STATE_REPAIR_CONFIRM_TOKEN })
    : planStateJournalRepair(input)
}

export async function runRelocate(args) {
  if (args.includes('--help')) {
    console.log(relocateHelp)
    return
  }
  if (args[0] === 'journals') {
    console.log(JSON.stringify(await runRelocateJournals(args.slice(1))))
    return
  }
  if (args[0] === 'journals-retain') {
    console.log(JSON.stringify(await runRelocateJournalsRetain(args.slice(1))))
    return
  }
  if (args[0] === 'journals-repair') {
    const receipt = await runRelocateJournalsRepair(args.slice(1))
    // Keep the complete truthful receipt (including per-item failures) on
    // stdout, but a partial/failed repair ({ok:false,applied:true|false}) is a
    // nonzero CLI outcome rather than a silent success.
    console.log(JSON.stringify(receipt))
    if (receipt.ok !== true) process.exitCode = 1
    return
  }
  const verify = args[0] === 'verify'
  if (verify) args = args.slice(1)
  const str = { type: 'string' },
    { values: v } = parseArgs({
      args,
      options: {
        'source-home': str,
        'source-workspace': str,
        session: str,
        workspace: str,
        archive: str,
        home: str,
        image: { type: 'string', multiple: true },
      },
    })
  if (verify) {
    if (!v.session || !v.workspace || !v.archive) throw Error(relocateHelp)
    console.log(
      JSON.stringify(
        await verifyNativeRelocation({
          destinationWorkspace: path.resolve(v.workspace),
          destinationHome: path.resolve(
            v.home ?? process.env.IH_NEO_HOME ?? path.join(os.homedir(), '.ih-neo'),
          ),
          sessionId: v.session,
          archiveRoot: path.resolve(v.archive),
        }),
      ),
    )
    return
  }
  if (![v['source-home'], v['source-workspace'], v.session, v.workspace, v.archive].every(Boolean))
    throw Error(relocateHelp)
  const r = await relocateNativeSession({
    sourceHome: path.resolve(v['source-home']),
    sourceWorkspace: path.resolve(v['source-workspace']),
    sessionId: v.session,
    destinationWorkspace: path.resolve(v.workspace),
    destinationHome: path.resolve(v.home ?? process.env.IH_NEO_HOME ?? path.join(os.homedir(), '.ih-neo')),
    archiveRoot: path.resolve(v.archive),
    supplementalImages: (v.image ?? []).map((n) => path.resolve(n)),
  })
  console.log(
    JSON.stringify({
      sessionId: r.sessionId,
      workspace: r.target.workspace,
      archive: r.archive,
      records: r.records,
      inputs: r.inputs,
      attachments: r.images.length,
      originalJobs: Object.keys(r.jobIds).length,
      originalGoalRunsArchived: r.archivedRuns.length,
      head: r.commit,
      proposal: r.tip,
    }),
  )
}
