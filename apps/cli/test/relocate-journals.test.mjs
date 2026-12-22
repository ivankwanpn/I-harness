import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, onTestFinished } from 'vitest'
import {
  boundFeatureJournal,
  ensureStateRoot,
  localWorkspace,
  ptcMode,
  readStateRoot,
  teammatesMode,
  createTeammatesLedger,
  teammatesLedgerIds,
  sessionGoalV3,
  migrateBoundStateJournals,
} from '@ih-neo/local-session'
import { COMMIT_LOG_GENERATION, generationFileName } from '@ih-neo/session-commit-log'
import { relocateHelp, runRelocateJournals, runRelocateJournalsRepair } from '../src/relocate.mjs'

const run = promisify(execFile)
const cli = fileURLToPath(new URL('../src/cli.mjs', import.meta.url))
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
const w = 'a'.repeat(64)
const d = 'b'.repeat(64)
const birthPtc = '1'.repeat(64)
const birthGoal = '2'.repeat(64)
const FILE = generationFileName(COMMIT_LOG_GENERATION)

async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-cli-journals-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const workspace = path.join(root, 'workspace')
  await mkdir(workspace)
  const ws = await localWorkspace(workspace, { home: path.join(root, 'home') })
  onTestFinished(() => ws.close())
  const sourceRoot = path.join(root, 'source-home')
  const targetRoot = path.join(root, 'target-home')
  await ensureStateRoot(sourceRoot)
  const ptcRoot = path.join(sourceRoot, 'ptc-runs', w, d)
  const goalRoot = path.join(sourceRoot, 'goal-v3-runs', w, d)
  const ptcHeader = { kind: 'ih-neo/ptc-runs', schema: 1, sessionId: 'session-ptc', birth: birthPtc }
  const goalHeader = { kind: 'ih-neo/goal-v3-run', schema: 1, sessionId: 'session-goal', birth: birthGoal }
  const ptc = boundFeatureJournal(ws.storage, ptcRoot, birthPtc, ptcHeader, { stateRoot: sourceRoot })
  const goal = boundFeatureJournal(ws.storage, goalRoot, birthGoal, goalHeader, { stateRoot: sourceRoot })
  await ptc.append(0, { run: 'ptc-one' })
  await goal.append(0, { version: 1, ticket: 'goal-one' })
  const ptcFile = path.join(ptcRoot, birthPtc, FILE)
  const goalFile = path.join(goalRoot, birthGoal, FILE)
  return {
    root,
    ws,
    sourceRoot,
    targetRoot,
    ptcRoot,
    goalRoot,
    ptcHeader,
    goalHeader,
    ptcFile,
    goalFile,
    ptcRel: `ptc-runs/${w}/${d}/${birthPtc}`,
    goalRel: `goal-v3-runs/${w}/${d}/${birthGoal}`,
  }
}

async function cliRun(args) {
  try {
    const { stdout, stderr } = await run(process.execPath, [cli, ...args], { windowsHide: true })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: error.code ?? 1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

describe('ih-neo relocate journals CLI', () => {
  it('keeps old relocate help and documents the distinct journals command', () => {
    expect(relocateHelp).toContain('ih-neo relocate --source-home')
    expect(relocateHelp).toContain('ih-neo relocate verify --session')
    expect(relocateHelp).toContain('ih-neo relocate journals --source-home DIR --target-home DIR --journal <area>:<relativePath>')
    expect(relocateHelp).toContain('ptc-runs | goal-v3-runs')
    expect(relocateHelp).toContain('goal-v3-usage:goals-v3/<64hex workspaceKey>/<64hex directoryId>/.meter/<64hex birth>')
    expect(relocateHelp).toContain('model-retry-progress:usage/<64hex workspaceKey>/<64hex directoryId>/.retry-progress/<64hex birth>')
    expect(relocateHelp).toMatch(/Legacy unbound journals are refused/)
    expect(relocateHelp).toMatch(/Stop all writers first/)
    expect(relocateHelp).toContain('ih-neo relocate journals-repair --source-home DIR --target-home DIR')
    expect(relocateHelp).toMatch(/Default is a read-only plan/)
    expect(relocateHelp).toMatch(/--apply requires explicit confirmation/)
    expect(relocateHelp).toMatch(/without replacing any existing file or dir/)
  })

  it('runRelocateJournals migrates real bound journals and returns concise JSON-safe receipt fields', async () => {
    const f = await setup()
    const stateId = (await readStateRoot(f.sourceRoot)).stateId
    const ptcBytes = await readFile(f.ptcFile)
    const goalBytes = await readFile(f.goalFile)
    const receipt = await runRelocateJournals([
      '--source-home', f.sourceRoot,
      '--target-home', f.targetRoot,
      '--journal', `ptc-runs:${f.ptcRel}`,
      '--journal', `goal-v3-runs:${f.goalRel}`,
    ])
    expect(receipt).toEqual({
      ok: true,
      stateId,
      source: f.sourceRoot,
      target: f.targetRoot,
      sourceRevoked: true,
      journals: [
        { area: 'ptc-runs', relativePath: f.ptcRel, sha256: sha(ptcBytes), bytes: ptcBytes.length },
        { area: 'goal-v3-runs', relativePath: f.goalRel, sha256: sha(goalBytes), bytes: goalBytes.length },
      ],
    })
    expect(JSON.stringify(receipt)).not.toContain('ptc-one')
    expect(JSON.stringify(receipt)).not.toContain('goal-one')
    expect(Object.keys(receipt).sort()).toEqual(['journals', 'ok', 'source', 'sourceRevoked', 'stateId', 'target'])
    expect(await readStateRoot(f.targetRoot)).toEqual({ kind: 'ih-neo/state-root', schema: 1, stateId })
    await expect(readStateRoot(f.sourceRoot)).resolves.toBeNull()
    expect((await readdir(f.sourceRoot)).filter((name) => name.startsWith('.ih-neo-state.revoked-'))).toHaveLength(1)
    expect(await readFile(path.join(f.targetRoot, f.ptcRel, FILE))).toEqual(ptcBytes)
    expect(await readFile(path.join(f.targetRoot, f.goalRel, FILE))).toEqual(goalBytes)
    expect(await readFile(f.ptcFile)).toEqual(ptcBytes)
    // Target history readable under same stateId; old target reader works.
    const ptc = boundFeatureJournal(f.ws.storage, path.join(f.targetRoot, 'ptc-runs', w, d), birthPtc, f.ptcHeader, { stateRoot: f.targetRoot })
    await expect(ptc.read((rows, value) => rows.map(value))).resolves.toEqual([{ run: 'ptc-one' }])
  })

  it('spawns the real Node24 CLI for a successful journals migration and prints one JSON receipt', async () => {
    const f = await setup()
    const stateId = (await readStateRoot(f.sourceRoot)).stateId
    const result = await cliRun([
      'relocate', 'journals',
      '--source-home', f.sourceRoot,
      '--target-home', f.targetRoot,
      '--journal', `ptc-runs:${f.ptcRel}`,
      '--journal', `goal-v3-runs:${f.goalRel}`,
    ])
    expect(result.code, result.stderr).toBe(0)
    const receipt = JSON.parse(result.stdout.trim())
    expect(receipt).toMatchObject({ ok: true, stateId, sourceRevoked: true })
    expect(receipt.journals.map((entry) => entry.area)).toEqual(['ptc-runs', 'goal-v3-runs'])
    expect(await readStateRoot(f.targetRoot)).toEqual({ kind: 'ih-neo/state-root', schema: 1, stateId })
    await expect(readStateRoot(f.sourceRoot)).resolves.toBeNull()
  }, 30000)

  it('rejects malformed flags, relative/non-normalized roots, duplicates and unknown areas with usage/nonzero and no target writes', async () => {
    const f = await setup()
    const manifest = await readFile(path.join(f.sourceRoot, '.ih-neo-state.json'))
    const ptcBytes = await readFile(f.ptcFile)
    const badArgs = [
      ['--source-home', f.sourceRoot, '--target-home', f.targetRoot], // missing journal
      ['--source-home', 'relative\\home', '--target-home', f.targetRoot, '--journal', `ptc-runs:${f.ptcRel}`],
      ['--source-home', f.sourceRoot.replaceAll('\\', '/'), '--target-home', f.targetRoot, '--journal', `ptc-runs:${f.ptcRel}`],
      ['--source-home', f.sourceRoot, '--target-home', f.targetRoot, '--journal', `nope:${f.ptcRel}`],
      ['--source-home', f.sourceRoot, '--target-home', f.targetRoot, '--journal', 'ptc-runs'],
      ['--source-home', f.sourceRoot, '--target-home', f.targetRoot, '--journal', `ptc-runs:${f.ptcRel}`, '--journal', `ptc-runs:${f.ptcRel}`],
      ['--source-home', f.sourceRoot, '--target-home', f.targetRoot, '--journal', `ptc-runs:${f.ptcRel}`, '--operator-id', 'forged'],
      ['--source-home', f.sourceRoot, '--target-home', f.targetRoot, 'positional'],
    ]
    for (const args of badArgs) {
      await expect(runRelocateJournals(args)).rejects.toMatchObject({ code: 'CLI_RELOCATE_JOURNAL_USAGE', publicMessage: expect.stringContaining('relocate journals') })
      await expect(stat(f.targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    }
    // Traversal journal is syntactically area:relativePath but the migration API rejects the locator before writes.
    await expect(runRelocateJournals([
      '--source-home', f.sourceRoot, '--target-home', f.targetRoot, '--journal', 'ptc-runs:ptc-runs/../escape',
    ])).rejects.toMatchObject({ code: 'STATE_MIGRATION_INVALID_LOCATOR' })
    expect(await readFile(f.ptcFile)).toEqual(ptcBytes)
    expect(await readFile(path.join(f.sourceRoot, '.ih-neo-state.json'))).toEqual(manifest)
    // Real CLI subprocess surfaces the usage code and nonzero exit without creating target.
    const cliResult = await cliRun([
      'relocate', 'journals', '--source-home', f.sourceRoot, '--target-home', f.targetRoot,
      '--journal', `ptc-runs:${f.ptcRel}`, '--journal', `ptc-runs:${f.ptcRel}`,
    ])
    expect(cliResult.code).not.toBe(0)
    expect(cliResult.stderr).toContain('CLI_RELOCATE_JOURNAL_USAGE')
    expect(cliResult.stderr).toContain('relocate journals --source-home DIR --target-home DIR --journal')
    expect(cliResult.stdout.trim()).toBe('')
    await expect(stat(f.targetRoot)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readStateRoot(f.sourceRoot)).not.toBeNull()
  }, 30000)

  it('maps migration refusal to nonzero CLI with no partial success output/target changes', async () => {
    const f = await setup()
    await mkdir(f.targetRoot)
    await writeFile(path.join(f.targetRoot, 'foreign.txt'), 'keep')
    const result = await cliRun([
      'relocate', 'journals', '--source-home', f.sourceRoot, '--target-home', f.targetRoot,
      '--journal', `ptc-runs:${f.ptcRel}`,
    ])
    expect(result.code).not.toBe(0)
    expect(result.stdout.trim()).toBe('')
    expect(result.stderr).toContain('STATE_MIGRATION_TARGET_NOT_EMPTY')
    expect(await readFile(path.join(f.targetRoot, 'foreign.txt'), 'utf8')).toBe('keep')
    expect(await readStateRoot(f.sourceRoot)).not.toBeNull()
    await expect(stat(path.join(f.targetRoot, '.ih-neo-state.json'))).rejects.toMatchObject({ code: 'ENOENT' })
  }, 30000)

  it('accepts workspace-scoped ptc-mode and teammates-mode locators through runRelocateJournals', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'neo-cli-mode-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const workspace = path.join(root, 'workspace')
    await mkdir(workspace)
    const sourceRoot = path.join(root, 'source-home')
    const targetRoot = path.join(root, 'target-home')
    const wsSource = await localWorkspace(workspace, { home: sourceRoot })
    onTestFinished(() => wsSource.close())
    const wKey = path.basename(wsSource.root)
    const b1 = '7'.repeat(64)
    const b2 = '8'.repeat(64)
    await ptcMode(wsSource.storage, path.join(wsSource.root, '.ptc-mode'), 's', b1, undefined, { stateRoot: sourceRoot }).set(true)
    await teammatesMode(wsSource.storage, path.join(wsSource.root, '.teammates-mode'), 's', b2, undefined, { stateRoot: sourceRoot }).set(true)
    const receipt = await runRelocateJournals([
      '--source-home', sourceRoot,
      '--target-home', targetRoot,
      '--journal', `ptc-mode:sessions/${wKey}/.ptc-mode/${b1}`,
      '--journal', `teammates-mode:sessions/${wKey}/.teammates-mode/${b2}`,
    ])
    expect(receipt.journals.map((entry) => entry.area)).toEqual(['ptc-mode', 'teammates-mode'])
    expect(receipt.sourceRevoked).toBe(true)
    await expect(readStateRoot(sourceRoot)).resolves.toBeNull()
    const wsTarget = await localWorkspace(workspace, { home: targetRoot })
    onTestFinished(() => wsTarget.close())
    await expect(ptcMode(wsTarget.storage, path.join(wsTarget.root, '.ptc-mode'), 's', b1, undefined, { stateRoot: targetRoot }).read()).resolves.toMatchObject({ enabled: true })
    await expect(teammatesMode(wsTarget.storage, path.join(wsTarget.root, '.teammates-mode'), 's', b2, undefined, { stateRoot: targetRoot }).read()).resolves.toMatchObject({ enabled: true })
  })

  it('accepts explicit teammate-service event journal locator through runRelocateJournals', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'neo-cli-team-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const workspace = path.join(root, 'workspace')
    await mkdir(workspace)
    const sourceRoot = path.join(root, 'source-home')
    const targetRoot = path.join(root, 'target-home')
    const wsSource = await localWorkspace(workspace, { home: sourceRoot })
    onTestFinished(() => wsSource.close())
    const wKey = path.basename(wsSource.root)
    const sessionId = 'session-cli-team'
    const birth = 'a'.repeat(64)
    const config = { teamId: 'desktop-team:' + sessionId, rootId: sessionId, rootSessionId: sessionId, rootAuthorizedCapabilities: ['read', 'search', 'edit'], availableCapabilities: ['read', 'search', 'edit'] }
    const ledger = createTeammatesLedger(wsSource.storage, path.join(wsSource.root, '.teammates-service', birth.slice(0, 16), 'ledger'), { sessionId, birth, config, stateRoot: sourceRoot })
    await ledger.apply({ kind: 'member', id: sessionId }, { type: 'spawn', expectedRevision: 0, operationId: 'op-cli-team', name: 'alpha', role: 'implementer', description: 'cli team', brief: 'brief', kind: 'fresh' })
    const ids = teammatesLedgerIds(sessionId, birth)
    const relativePath = `sessions/${wKey}/.teammates-service/${birth.slice(0, 16)}/ledger/${ids.events}`
    const receipt = await runRelocateJournals(['--source-home', sourceRoot, '--target-home', targetRoot, '--journal', `teammates-events:${relativePath}`])
    expect(receipt.journals).toEqual([expect.objectContaining({ area: 'teammates-events', relativePath })])
    expect(receipt.sourceRevoked).toBe(true)
    const wsTarget = await localWorkspace(workspace, { home: targetRoot })
    onTestFinished(() => wsTarget.close())
    const target = createTeammatesLedger(wsTarget.storage, path.join(wsTarget.root, '.teammates-service', birth.slice(0, 16), 'ledger'), { sessionId, birth, config, stateRoot: targetRoot })
    await expect(target.read()).resolves.toMatchObject({ state: { revision: 1, members: expect.arrayContaining([expect.objectContaining({ name: 'alpha' })]) } })
  })

  it('accepts goals-v3 main journal locator through runRelocateJournals and preserves real goal state', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'neo-cli-goal-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const workspace = path.join(root, 'workspace')
    await mkdir(workspace)
    const sourceRoot = path.join(root, 'source-home')
    const targetRoot = path.join(root, 'target-home')
    const wsSource = await localWorkspace(workspace, { home: sourceRoot })
    onTestFinished(() => wsSource.close())
    const wKey = path.basename(wsSource.root)
    const birth = 'e'.repeat(64)
    const sessionId = 'session-cli-goal'
    const goalRoot = path.join(sourceRoot, 'goals-v3', wKey, wsSource.directoryId)
    const store = sessionGoalV3(wsSource.storage, goalRoot, sessionId, birth, async () => {}, { stateRoot: sourceRoot })
    await store.command('goal-1', () => ({
      type: 'create', actor: 'user', commandId: 'goal-1', expected: null,
      objective: 'CLI migrated goal', maxGoalRounds: 3, budgetTokens: 700,
    }))
    const before = await store.state()
    const relativePath = `goals-v3/${wKey}/${wsSource.directoryId}/${birth}`
    const receipt = await runRelocateJournals(['--source-home', sourceRoot, '--target-home', targetRoot, '--journal', `goals-v3:${relativePath}`])
    expect(receipt.journals).toEqual([expect.objectContaining({ area: 'goals-v3', relativePath })])
    expect(receipt.sourceRevoked).toBe(true)
    const wsTarget = await localWorkspace(workspace, { home: targetRoot })
    onTestFinished(() => wsTarget.close())
    const target = sessionGoalV3(wsTarget.storage, path.join(targetRoot, 'goals-v3', path.basename(wsTarget.root), wsTarget.directoryId), sessionId, birth, async () => {}, { stateRoot: targetRoot })
    expect(await target.state()).toEqual(before)
    await expect(store.state()).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
  })

  it('relocate journals-retain is dry-run by default, applies only explicit verified cleanup via spawned Node24 CLI, and repeats idempotently', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'neo-cli-retain-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const workspace = path.join(root, 'workspace')
    await mkdir(workspace)
    const ws = await localWorkspace(workspace, { home: path.join(root, 'home') })
    onTestFinished(() => ws.close())
    const sourceRoot = path.join(root, 'source-home')
    const targetRoot = path.join(root, 'target-home')
    await ensureStateRoot(sourceRoot)
    const b = 'f'.repeat(64)
    const header = { kind: 'ih-neo/ptc-runs', schema: 1, sessionId: 'cli-retain', birth: b }
    const rel = `ptc-runs/${w}/${d}/${b}`
    const journal = boundFeatureJournal(ws.storage, path.join(sourceRoot, 'ptc-runs', w, d), b, header, { stateRoot: sourceRoot })
    await journal.append(0, { run: 'retain-me' })
    const sourceFile = path.join(sourceRoot, rel, FILE)
    const targetFile = path.join(targetRoot, rel, FILE)
    const bytes = await readFile(sourceFile)
    await runRelocateJournals(['--source-home', sourceRoot, '--target-home', targetRoot, '--journal', `ptc-runs:${rel}`])
    const base = ['relocate', 'journals-retain', '--source-home', sourceRoot, '--target-home', targetRoot, '--journal', `ptc-runs:${rel}`]
    const dry = await cliRun(base)
    expect(dry.code, dry.stderr).toBe(0)
    const dryPlan = JSON.parse(dry.stdout.trim())
    expect(dryPlan).toMatchObject({ ok: true, eligible: true, alreadyRetained: false })
    expect(dryPlan.journals[0]).toMatchObject({ area: 'ptc-runs', relativePath: rel, status: 'eligible', sha256: sha(bytes), bytes: bytes.length })
    expect(await readFile(sourceFile)).toEqual(bytes)
    expect(await readFile(targetFile)).toEqual(bytes)
    const bad = await cliRun([...base, '--apply', '--forged'])
    expect(bad.code).not.toBe(0)
    expect(bad.stderr).toContain('CLI_RELOCATE_JOURNAL_USAGE')
    expect(bad.stdout.trim()).toBe('')
    expect(await readFile(sourceFile)).toEqual(bytes)
    const applied = await cliRun([...base, '--apply'])
    expect(applied.code, applied.stderr).toBe(0)
    const receipt = JSON.parse(applied.stdout.trim())
    expect(receipt).toMatchObject({ ok: true, applied: true })
    expect(receipt.results).toEqual([{ area: 'ptc-runs', relativePath: rel, status: 'removed', sha256: sha(bytes), bytes: bytes.length }])
    await expect(stat(sourceFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(targetFile)).toEqual(bytes)
    await expect(readStateRoot(targetRoot)).resolves.toMatchObject({ stateId: dryPlan.stateId })
    await expect(readStateRoot(sourceRoot)).resolves.toBeNull()
    const again = await cliRun([...base, '--apply'])
    expect(again.code, again.stderr).toBe(0)
    expect(JSON.parse(again.stdout.trim())).toMatchObject({ ok: true, applied: false, results: [{ status: 'already-retained' }] })
  }, 30000)

  it('spawned CLI rerun recovers crash checkpoints with recovered receipt and no duplicate work', async () => {
    for (const point of ['afterRevoke', 'afterPublish']) {
      const root = await mkdtemp(path.join(tmpdir(), `neo-cli-recover-${point}-`))
      onTestFinished(() => rm(root, { recursive: true, force: true }))
      const workspace = path.join(root, 'workspace')
      await mkdir(workspace)
      const ws = await localWorkspace(workspace, { home: path.join(root, 'home') })
      onTestFinished(() => ws.close())
      const sourceRoot = path.join(root, 'source-home')
      const targetRoot = path.join(root, 'target-home')
      await ensureStateRoot(sourceRoot)
      const b = '9'.repeat(64)
      const rel = `ptc-runs/${w}/${d}/${b}`
      const journal = boundFeatureJournal(ws.storage, path.join(sourceRoot, 'ptc-runs', w, d), b, {
        kind: 'ih-neo/ptc-runs', schema: 1, sessionId: 'cli-recover', birth: b,
      }, { stateRoot: sourceRoot })
      await journal.append(0, { run: 'recover-cli' })
      const bytes = await readFile(path.join(sourceRoot, rel, FILE))
      const input = { sourceRoot, targetRoot, journals: [{ area: 'ptc-runs', relativePath: rel }] }
      await expect(migrateBoundStateJournals(input, { testCrashAt: point })).rejects.toMatchObject({ code: 'STATE_MIGRATION_TEST_CRASH' })
      const result = await cliRun(['relocate', 'journals', '--source-home', sourceRoot, '--target-home', targetRoot, '--journal', `ptc-runs:${rel}`])
      expect(result.code, result.stderr).toBe(0)
      const receipt = JSON.parse(result.stdout.trim())
      expect(receipt).toMatchObject({
        ok: true, recovered: true, recovery: point === 'afterPublish' ? 'alreadyPublished' : 'resumed',
        journals: [expect.objectContaining({ area: 'ptc-runs', relativePath: rel, sha256: sha(bytes), bytes: bytes.length })],
      })
      expect(await readStateRoot(targetRoot)).toMatchObject({ stateId: receipt.stateId })
      await expect(readStateRoot(sourceRoot)).resolves.toBeNull()
      expect(await readFile(path.join(targetRoot, rel, FILE))).toEqual(bytes)
    }
  }, 40000)

  it('relocate journals-repair is a read-only plan by default, applies explicit verified missing copies through spawned Node24 CLI, and repeats idempotently', async () => {
    const f = await setup()
    const stateId = (await readStateRoot(f.sourceRoot)).stateId
    const ptcBytes = await readFile(f.ptcFile)
    const goalBytes = await readFile(f.goalFile)
    await runRelocateJournals([
      '--source-home', f.sourceRoot,
      '--target-home', f.targetRoot,
      '--journal', `ptc-runs:${f.ptcRel}`,
      '--journal', `goal-v3-runs:${f.goalRel}`,
    ])
    const targetGoalFile = path.join(f.targetRoot, f.goalRel, FILE)
    await rm(path.join(f.targetRoot, 'goal-v3-runs'), { recursive: true })
    await expect(stat(targetGoalFile)).rejects.toMatchObject({ code: 'ENOENT' })
    const targetBefore = (await readdir(f.targetRoot, { recursive: true })).sort()
    const plan = await runRelocateJournalsRepair(['--source-home', f.sourceRoot, '--target-home', f.targetRoot])
    expect(plan).toMatchObject({ ok: true, stateId, eligible: true, alreadyComplete: false })
    expect(plan.journals).toEqual([
      { area: 'goal-v3-runs', relativePath: f.goalRel, status: 'missing', sha256: sha(goalBytes), bytes: goalBytes.length },
      { area: 'ptc-runs', relativePath: f.ptcRel, status: 'already-present', sha256: sha(ptcBytes), bytes: ptcBytes.length },
    ])
    expect((await readdir(f.targetRoot, { recursive: true })).sort()).toEqual(targetBefore)
    await expect(stat(targetGoalFile)).rejects.toMatchObject({ code: 'ENOENT' })
    for (const bad of [
      ['--target-home', f.targetRoot],
      ['--source-home', f.sourceRoot],
      ['--source-home', f.sourceRoot, '--target-home', f.targetRoot, '--journal', 'ptc-runs'],
      ['--source-home', f.sourceRoot, '--target-home', f.targetRoot, '--forged'],
    ]) {
      await expect(runRelocateJournalsRepair(bad)).rejects.toMatchObject({ code: 'CLI_RELOCATE_JOURNAL_USAGE', publicMessage: expect.stringContaining('relocate journals-repair') })
    }
    const applied = await cliRun([
      'relocate', 'journals-repair',
      '--source-home', f.sourceRoot,
      '--target-home', f.targetRoot,
      '--journal', `goal-v3-runs:${f.goalRel}`,
      '--apply',
    ])
    expect(applied.code, applied.stderr).toBe(0)
    const receipt = JSON.parse(applied.stdout.trim())
    expect(receipt).toMatchObject({ ok: true, applied: true, stateId })
    expect(receipt.results).toEqual([
      { area: 'goal-v3-runs', relativePath: f.goalRel, status: 'repaired', sha256: sha(goalBytes), bytes: goalBytes.length },
    ])
    expect(JSON.stringify(receipt)).not.toContain('goal-one')
    expect(await readFile(targetGoalFile)).toEqual(goalBytes)
    await expect(readStateRoot(f.sourceRoot)).resolves.toBeNull()
    expect(await readStateRoot(f.targetRoot)).toMatchObject({ stateId })
    const again = await cliRun(['relocate', 'journals-repair', '--source-home', f.sourceRoot, '--target-home', f.targetRoot, '--apply'])
    expect(again.code, again.stderr).toBe(0)
    const repeated = JSON.parse(again.stdout.trim())
    expect(repeated).toMatchObject({ ok: true, applied: false })
    expect(repeated.results.map((item) => item.status)).toEqual(['already-present', 'already-present'])
    expect(await readFile(targetGoalFile)).toEqual(goalBytes)
    expect(await readFile(f.goalFile)).toEqual(goalBytes)
  }, 40000)

  it('spawned CLI journals-repair refuses conflicting target bytes with nonzero exit and never overwrites/merges', async () => {
    const f = await setup()
    await runRelocateJournals([
      '--source-home', f.sourceRoot,
      '--target-home', f.targetRoot,
      '--journal', `ptc-runs:${f.ptcRel}`,
      '--journal', `goal-v3-runs:${f.goalRel}`,
    ])
    const targetGoalFile = path.join(f.targetRoot, f.goalRel, FILE)
    const goalBytes = await readFile(f.goalFile)
    const conflictBytes = Buffer.concat([goalBytes, Buffer.from('conflict\n')])
    await writeFile(targetGoalFile, conflictBytes)
    const result = await cliRun(['relocate', 'journals-repair', '--source-home', f.sourceRoot, '--target-home', f.targetRoot, '--apply'])
    expect(result.code).not.toBe(0)
    expect(result.stdout.trim()).toBe('')
    expect(result.stderr).toContain('STATE_REPAIR_CONFLICT')
    expect(await readFile(targetGoalFile)).toEqual(conflictBytes)
    expect(await readFile(f.goalFile)).toEqual(goalBytes)
  }, 30000)

  it('spawned CLI journals-repair --apply prints truthful partial {ok:false,applied:true} receipt and exits nonzero when first item repaired and second source is corrupted, then resumes after restore', async () => {
    const f = await setup()
    const stateId = (await readStateRoot(f.sourceRoot)).stateId
    const ptcBytes = await readFile(f.ptcFile)
    const goalBytes = await readFile(f.goalFile)
    await runRelocateJournals([
      '--source-home', f.sourceRoot,
      '--target-home', f.targetRoot,
      '--journal', `ptc-runs:${f.ptcRel}`,
      '--journal', `goal-v3-runs:${f.goalRel}`,
    ])
    const targetGoalFile = path.join(f.targetRoot, f.goalRel, FILE)
    const targetPtcFile = path.join(f.targetRoot, f.ptcRel, FILE)
    await rm(path.join(f.targetRoot, 'goal-v3-runs'), { recursive: true })
    await rm(path.join(f.targetRoot, 'ptc-runs'), { recursive: true })
    const corrupted = Buffer.concat([ptcBytes, Buffer.from('corrupted-unverified-row\n')])
    await writeFile(f.ptcFile, corrupted)
    const args = ['relocate', 'journals-repair', '--source-home', f.sourceRoot, '--target-home', f.targetRoot, '--apply']
    const partial = await cliRun(args)
    expect(partial.code).not.toBe(0)
    expect(partial.stderr.trim()).toBe('')
    const receipt = JSON.parse(partial.stdout.trim())
    expect(receipt).toMatchObject({ ok: false, applied: true, stateId })
    expect(receipt.results).toEqual([
      { area: 'goal-v3-runs', relativePath: f.goalRel, status: 'repaired', sha256: sha(goalBytes), bytes: goalBytes.length },
      expect.objectContaining({ area: 'ptc-runs', relativePath: f.ptcRel, status: 'failed' }),
    ])
    expect(receipt.results[1].reason).toEqual(expect.any(String))
    // First repaired item is retained; corrupted second item was not published.
    expect(await readFile(targetGoalFile)).toEqual(goalBytes)
    await expect(stat(targetPtcFile)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(f.ptcFile)).toEqual(corrupted)
    expect(await readFile(f.goalFile)).toEqual(goalBytes)
    expect(await readStateRoot(f.targetRoot)).toMatchObject({ stateId })
    await expect(readStateRoot(f.sourceRoot)).resolves.toBeNull()
    // Restore original source bytes: rerun repairs only remaining missing item and exits 0.
    await writeFile(f.ptcFile, ptcBytes)
    const resumed = await cliRun(args)
    expect(resumed.code, resumed.stderr).toBe(0)
    const resumedReceipt = JSON.parse(resumed.stdout.trim())
    expect(resumedReceipt).toMatchObject({ ok: true, applied: true, stateId })
    expect(resumedReceipt.results).toEqual([
      { area: 'goal-v3-runs', relativePath: f.goalRel, status: 'already-present', sha256: sha(goalBytes), bytes: goalBytes.length },
      { area: 'ptc-runs', relativePath: f.ptcRel, status: 'repaired', sha256: sha(ptcBytes), bytes: ptcBytes.length },
    ])
    expect(await readFile(targetPtcFile)).toEqual(ptcBytes)
    expect(await readFile(targetGoalFile)).toEqual(goalBytes)
  }, 40000)
})
