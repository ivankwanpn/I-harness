import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { replaySessionGoal, transitionSessionGoal } from '@ih-neo/session-goal'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import {
  SESSION_GOAL_V3_JOURNAL_KIND,
  migrateBoundStateJournals,
  readStateRoot,
  sessionGoalV3,
  localWorkspace,
  relocateNativeSession,
  verifyNativeRelocation,
  withResource,
} from '@ih-neo/local-session'
import { featureJournal } from '../src/feature-journal.mjs'
import { identity } from '../src/relocation/inventory.mjs'

const sessionId = 'relocated-goal-v3'
const generationFile = 'session.v' + neoCommitLog.COMMIT_LOG_GENERATION + '.jsonl'
const rowContent = (records) =>
  records.slice(1).map(({ at, entries, ops }) => ({ at, entries, ops }))
const v3Header = (birth) => ({
  kind: SESSION_GOAL_V3_JOURNAL_KIND,
  schema: 1,
  sessionId,
  birth,
})

async function fixture() {
  const base = await mkdtemp(path.join(tmpdir(), 'neo-goal-v3-reloc-'))
  onTestFinished(() => rm(base, { recursive: true, force: true }))
  const args = {
    sessionId,
    sourceWorkspace: path.join(base, 'source-work'),
    sourceHome: path.join(base, 'source-state'),
    destinationWorkspace: path.join(base, 'destination-work'),
    destinationHome: path.join(base, 'destination-state'),
    archiveRoot: path.join(base, 'archive'),
  }
  await mkdir(args.sourceWorkspace)
  const git = (...command) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@invalid',
        '-c',
        'core.hooksPath=' + path.join(base, 'no-hooks'),
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.autocrlf=false',
        ...command,
      ],
      { cwd: args.sourceWorkspace, windowsHide: true, encoding: 'utf8' },
    ).trim()
  git('init', '-q', '--template=')
  await writeFile(path.join(args.sourceWorkspace, 'price.mjs'), 'export const price = 3\n')
  git('add', '.')
  git('commit', '-qm', 'price')
  return args
}

async function rawJournal(storage, root, id) {
  return withResource(await storage.openCommitLog({ root, sessionId: id }, 'read'), (log) => ({
    header: log.header(),
    records: log.records(),
  }))
}

async function populate(args, format = 'unbound') {
  let birth
  let state
  let legacy
  let created
  let edited
  await withResource(await localWorkspace(args.sourceWorkspace, { home: args.sourceHome }), async (ws) => {
    const loc = ws.location(sessionId, { propose: true })
    await withResource(await loc.writer(false), async (log) => {
      expect(log.header().schema).toBe(4)
      for (const fact of [
        { type: 'input/admitted', inputId: 'first', text: 'Keep the goal.', origin: { kind: 'human' } },
        { type: 'turn/start', inputId: 'first' },
        { type: 'turn/end', inputId: 'first', start: 2, answer: 'Done.' },
      ])
        await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact: fact } }] })
      birth = log.records()[0].digest
      // Only the older, unbound snapshot format can move to a new workspace
      // with a new birth. Current writes bind to a state owner. Exercise both
      // public entry points without ever stripping an existing binding.
      const work = await identity(args.sourceWorkspace)
      const journalRoot = path.join(args.sourceHome, 'goals-v3', work.key, work.directoryId)
      const writer = format === 'bound' ? loc.goalV3Port(log)
        : sessionGoalV3(ws.storage, journalRoot, sessionId, birth, ws.assertWorkspace)
      created = await writer.apply({
        type: 'create',
        actor: 'user',
        commandId: 'goal-1',
        expected: null,
        objective: 'Relocate this goal exactly',
        maxGoalRounds: 4,
        budgetTokens: 1000,
      })
      const port = loc.goalV3Port(log)
      edited = await port.apply({
        type: 'edit',
        actor: 'user',
        commandId: 'edit-1',
        expected: created.goal.ref,
        objective: 'Relocated objective',
      })
      await port.apply({
        type: 'pause',
        actor: 'user',
        commandId: 'pause-1',
        expected: edited.goal.ref,
      })
      const paused = await port.state()
      const resumed = await port.apply({
        type: 'resume',
        actor: 'user',
        commandId: 'resume-1',
        expected: paused.goal.ref,
      })
      await port.apply({
        type: 'record-usage',
        actor: 'host',
        commandId: 'usage-1',
        expected: resumed.goal.ref,
        tokens: 25,
      })
      const admitted = await port.apply({
        type: 'admit-round',
        actor: 'host',
        commandId: 'admit-1',
        expected: resumed.goal.ref,
      })
      await port.apply({
        type: 'close-round',
        actor: 'host',
        commandId: 'close-1',
        expected: admitted.goal.ref,
      })
    })
    legacy = await ws.goal(sessionId, {
      type: 'create',
      actor: 'user',
      commandId: 'legacy-1',
      expected: null,
      objective: 'Legacy goal stays separate',
    })
    state = await (await ws.goalV3(sessionId, birth)).state()
  })
  return { birth, state, legacy, events: [created.event, edited.event] }
}

async function refused(args, code = 'TRANSFER_STATE_MISMATCH') {
  await expect(relocateNativeSession(args)).rejects.toMatchObject({ code })
  await expect(stat(args.destinationWorkspace)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(args.archiveRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  for (const area of ['sessions', 'transfers'])
    await expect(stat(path.join(args.destinationHome, area))).rejects.toMatchObject({ code: 'ENOENT' })
}

describe('relocation of durable goal v3 journals', () => {
  it('keeps bound goals out of single-session copies and migrates them with the state owner', async () => {
    const args = await fixture()
    const { birth, state } = await populate(args, 'bound')
    const work = await identity(args.sourceWorkspace)
    const journal = ['goals-v3', work.key, work.directoryId, birth]
    const source = path.join(args.sourceHome, ...journal, generationFile)
    const original = await readFile(source)
    const owner = await readStateRoot(args.sourceHome)
    expect(owner.stateId).toMatch(/^[0-9a-f]{64}$/)
    await refused(args, 'TRANSFER_UNSUPPORTED_SCOPE')
    expect(await readFile(source)).toEqual(original)
    expect(await readStateRoot(args.sourceHome)).toEqual(owner)

    const migrated = await migrateBoundStateJournals({
      sourceRoot: args.sourceHome,
      targetRoot: args.destinationHome,
      journals: [{ area: 'goals-v3', relativePath: journal.join('/') }],
    })
    expect(migrated.stateId).toBe(owner.stateId)
    expect(await readStateRoot(args.destinationHome)).toEqual(owner)
    expect(await readFile(path.join(args.destinationHome, ...journal, generationFile))).toEqual(original)
    const reopen = (home) => sessionGoalV3(
      neoCommitLog, path.join(home, ...journal.slice(0, -1)), sessionId, birth, async () => {}, { stateRoot: home },
    )
    expect(await reopen(args.destinationHome).state()).toEqual(state)
    await expect(reopen(args.sourceHome).state()).rejects.toMatchObject({ code: 'RELOCATION_REQUIRED' })
  }, 30000)

  it('preserves unbound v3 journal rows exactly, rebinds the header birth, and keeps legacy goals separate', async () => {
    const args = await fixture()
    const { birth, state, legacy, events } = await populate(args)
    const oldWork = await identity(args.sourceWorkspace)
    const oldV3Root = path.join(args.sourceHome, 'goals-v3', oldWork.key, oldWork.directoryId)
    const oldLegacyRoot = path.join(args.sourceHome, 'goals', oldWork.key, oldWork.directoryId)
    let sourceV3
    let sourceLegacyRows
    await withResource(await localWorkspace(args.sourceWorkspace, { home: args.sourceHome }), async (ws) => {
      sourceV3 = await rawJournal(ws.storage, oldV3Root, birth)
      sourceLegacyRows = await rawJournal(ws.storage, oldLegacyRoot, birth)
      expect(await (await ws.goalV3(sessionId, birth)).state()).toEqual(state)
      expect(await ws.goal(sessionId)).toEqual(legacy)
    })
    expect(sourceV3.header).toEqual(v3Header(birth))
    expect(sourceV3.records).toHaveLength(8)
    expect(sourceLegacyRows.header.kind).toBe('ih-neo/session-goal')

    const proof = await relocateNativeSession(args)
    const newWork = await identity(args.destinationWorkspace)
    const copy = proof.copied.find((c) => c.kind === SESSION_GOAL_V3_JOURNAL_KIND)
    expect(copy).toBeTruthy()
    expect(copy.sourcePath).toBe(path.join('goals-v3', oldWork.key, oldWork.directoryId, birth, generationFile))
    expect(copy.targetPath).toBe(
      path.join('goals-v3', newWork.key, newWork.directoryId, proof.target.birth, generationFile),
    )
    expect(copy.source.birth).not.toBe(copy.target.birth)
    expect(proof.copied.some((c) => c.kind === 'ih-neo/session-goal')).toBe(true)
    const archived = proof.archiveEntries.find((e) => e.kind === SESSION_GOAL_V3_JOURNAL_KIND)
    expect(archived).toMatchObject({
      path: copy.sourcePath.split(path.sep).join('/'),
      sha256: copy.sourceFile,
      records: 8,
    })
    expect(await readFile(path.join(args.archiveRoot, 'original', copy.sourcePath))).toEqual(
      await readFile(path.join(args.sourceHome, copy.sourcePath)),
    )

    const newV3Root = path.join(args.destinationHome, 'goals-v3', newWork.key, newWork.directoryId)
    const newLegacyRoot = path.join(args.destinationHome, 'goals', newWork.key, newWork.directoryId)
    let destinationV3
    await withResource(
      await localWorkspace(args.destinationWorkspace, { home: args.destinationHome }),
      async (ws) => {
        destinationV3 = await rawJournal(ws.storage, newV3Root, proof.target.birth)
        expect(destinationV3.header).toEqual(v3Header(proof.target.birth))
        // Only the birth header binding changed; every stored v3 event payload is exact.
        // The commit-log digest chain is recomputed for the new birth as for any journal copy.
        expect(rowContent(destinationV3.records)).toEqual(rowContent(sourceV3.records))
        expect(destinationV3.records).toHaveLength(8)
        expect((await rawJournal(ws.storage, newLegacyRoot, proof.target.birth)).header).toMatchObject({
          kind: 'ih-neo/session-goal',
          sessionId,
          birth: proof.target.birth,
        })
        await expect(ws.goalV3(sessionId, birth)).rejects.toMatchObject({
          code: 'GOAL_V3_BIRTH_MISMATCH',
        })
        const port = await ws.goalV3(sessionId, proof.target.birth)
        expect(await port.state()).toEqual(state)
        expect(await port.lookup('edit-1')).toEqual(events[1].command)
        expect(await port.lookup('goal-1')).toEqual(events[0].command)
        expect(await ws.goal(sessionId)).toEqual(legacy)

        // The relocated journal stays writable and the legacy goal store is still independent.
        const reader = await ws.location(sessionId).read()
        await withResource(reader, async (log) => {
          const loc = ws.location(sessionId)
          const next = await loc.goalV3Port(log).apply({
            type: 'admit-round',
            actor: 'host',
            commandId: 'relocated-admit',
            expected: state.goal.ref,
          })
          expect(next).toMatchObject({ status: 'applied', seq: 8 })
          expect(await loc.goalV3Port(log).state()).toMatchObject({
            seq: 8,
            goal: { status: 'active', roundsStarted: 2, roundsClosed: 1, openRound: 2, usedTokens: 25 },
          })
          expect(await loc.goalPort(log).read()).toEqual(legacy)
        })
        const after = await rawJournal(ws.storage, newV3Root, proof.target.birth)
        expect(rowContent(after.records.slice(0, 8))).toEqual(rowContent(sourceV3.records))
        expect(after.records).toHaveLength(9)
      },
    )
    expect(await verifyNativeRelocation(args)).toMatchObject({ verified: true })
  }, 30000)

  it('rejects tampered rows, mixed journals, wrong header births and stray files before archiving', async () => {
    const cases = [
      [
        'tampered row',
        'TRANSFER_STATE_MISMATCH',
        async (args, data) => {
          const work = await identity(args.sourceWorkspace)
          const root = path.join(args.sourceHome, 'goals-v3', work.key, work.directoryId)
          const journal = featureJournal(neoCommitLog, root, data.birth, v3Header(data.birth))
          const tampered = { ...data.events[1], extra: 'not-canonical' }
          await journal.append(data.state.seq, tampered)
        },
      ],
      [
        'legacy event mixed into v3 rows',
        'TRANSFER_STATE_MISMATCH',
        async (args, data) => {
          const work = await identity(args.sourceWorkspace)
          const root = path.join(args.sourceHome, 'goals-v3', work.key, work.directoryId)
          const journal = featureJournal(neoCommitLog, root, data.birth, v3Header(data.birth))
          const legacyEvent = transitionSessionGoal(replaySessionGoal(sessionId), {
            type: 'create',
            actor: 'user',
            commandId: 'legacy-row',
            expected: null,
            objective: 'Legacy row',
          }).event
          await journal.append(data.state.seq, legacyEvent)
        },
      ],
      [
        'legacy journal placed in goals-v3',
        'TRANSFER_STATE_MISMATCH',
        async (args, data) => {
          const work = await identity(args.sourceWorkspace)
          const root = path.join(args.sourceHome, 'goals-v3', work.key, work.directoryId)
          await rm(path.join(root, data.birth), { recursive: true, force: true })
          const legacyEvent = transitionSessionGoal(replaySessionGoal(sessionId), {
            type: 'create',
            actor: 'user',
            commandId: 'legacy-row',
            expected: null,
            objective: 'Legacy row',
          }).event
          await featureJournal(neoCommitLog, root, data.birth, {
            kind: 'ih-neo/session-goal',
            schema: 1,
            sessionId,
            birth: data.birth,
          }).append(0, legacyEvent)
        },
      ],
      [
        'v3 journal placed in legacy goals',
        'TRANSFER_STATE_MISMATCH',
        async (args, data) => {
          const work = await identity(args.sourceWorkspace)
          const root = path.join(args.sourceHome, 'goals', work.key, work.directoryId)
          await rm(path.join(root, data.birth), { recursive: true, force: true })
          await featureJournal(neoCommitLog, root, data.birth, v3Header(data.birth)).append(
            0,
            data.events[0],
          )
        },
      ],
      [
        'v3 header bound to another birth',
        'TRANSFER_STATE_MISMATCH',
        async (args, data) => {
          const work = await identity(args.sourceWorkspace)
          const root = path.join(args.sourceHome, 'goals-v3', work.key, work.directoryId)
          await rm(path.join(root, data.birth), { recursive: true, force: true })
          await featureJournal(neoCommitLog, root, data.birth, {
            ...v3Header(data.birth),
            birth: 'e'.repeat(64),
          }).append(0, data.events[0])
        },
      ],
      [
        'stray file inside the v3 journal directory',
        'TRANSFER_UNSUPPORTED_STATE',
        async (args, data) => {
          const work = await identity(args.sourceWorkspace)
          const root = path.join(args.sourceHome, 'goals-v3', work.key, work.directoryId)
          await writeFile(path.join(root, data.birth, 'notes.txt'), 'not a journal')
        },
      ],
    ]
    for (const [name, code, corrupt] of cases) {
      const args = await fixture()
      const data = await populate(args)
      const work = await identity(args.sourceWorkspace)
      const sourceFile = path.join(
        args.sourceHome,
        'goals-v3',
        work.key,
        work.directoryId,
        data.birth,
        generationFile,
      )
      await corrupt(args, data)
      const before = await readFile(sourceFile)
      await refused(args, code)
      expect(await readFile(sourceFile), name).toEqual(before)
    }
  }, 60000)

  it('reopened workspace rejects a journal tampered after relocation', async () => {
    const args = await fixture()
    const { state, events } = await populate(args)
    const proof = await relocateNativeSession(args)
    const work = await identity(args.destinationWorkspace)
    const root = path.join(args.destinationHome, 'goals-v3', work.key, work.directoryId)
    await featureJournal(neoCommitLog, root, proof.target.birth, v3Header(proof.target.birth)).append(
      state.seq,
      { ...events[0], seq: state.seq + 1, objective: 'tampered' },
    )
    await withResource(
      await localWorkspace(args.destinationWorkspace, { home: args.destinationHome }),
      async (ws) => {
        const port = await ws.goalV3(sessionId, proof.target.birth)
        await expect(port.read()).rejects.toMatchObject({ code: 'GOAL_V3_JOURNAL_INVALID' })
        await expect(port.state()).rejects.toMatchObject({ code: 'GOAL_V3_JOURNAL_INVALID' })
        await expect(port.apply({ ...events[0], commandId: 'after-tamper', expected: state.goal.ref })).rejects.toMatchObject({
          code: 'GOAL_V3_JOURNAL_INVALID',
        })
        const raw = await rawJournal(ws.storage, root, proof.target.birth)
        expect(raw.records).toHaveLength(state.seq + 2)
      },
    )
  }, 30000)
})
