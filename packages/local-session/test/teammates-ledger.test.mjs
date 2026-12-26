import { mkdir, readdir } from 'node:fs/promises'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import { transitionTeammates } from '@ih-neo/teammates'
import {
  TEAMMATES_DISPATCH_JOURNAL_KIND as PUBLIC_DISPATCH_KIND,
  TEAMMATES_LEDGER_KIND as PUBLIC_LEDGER_KIND,
  createTeammatesLedger as publicCreateTeammatesLedger,
  teammatesLedgerIds as publicTeammatesLedgerIds,
} from '@ih-neo/local-session'
import { featureJournal } from '../src/feature-journal.mjs'
import {
  TEAMMATES_DISPATCH_JOURNAL_KIND,
  TEAMMATES_LEDGER_KIND,
  createTeammatesLedger,
  teammatesLedgerIds,
} from '../src/teammates-ledger.mjs'
import {
  BIRTH,
  CONFIG,
  ROOT_ACTOR,
  SESSION,
  createFixture,
  spawnCommand,
  teammatesConfig,
} from './teammates-fixture.mjs'

const rawRows = async (storage, root, id) => {
  const log = await storage.openCommitLog({ root, sessionId: id }, 'read')
  try {
    return {
      header: log.header(),
      rows: log.records().slice(1).map((record) => record.ops.find((op) => op.kind === 'meta')?.patch.value),
    }
  } finally {
    await log.close()
  }
}

describe('durable teammates feature journals', () => {
  it('replays mixed default and override admissions independently of the current limit', async () => {
    const f = await createFixture({ faulty: false })
    const original = f.ledger()
    const first = await original.apply(ROOT_ACTOR, spawnCommand())
    expect(first.event).not.toHaveProperty('maxActiveSubagents')
    let limit = 1
    const ledger = f.ledger({ maxActiveSubagents: async () => limit })
    const spawn = n => spawnCommand({ operationId: 'fresh-' + n, name: 'agent-' + n, expectedRevision: n })
    expect(await ledger.apply(ROOT_ACTOR, spawn(1))).toMatchObject({
      status: 'rejected', code: 'capacity', capacity: { active: 1, limit: 1 },
    })
    limit = 5
    for (let n = 1; n < 5; n++) {
      expect(await ledger.apply(ROOT_ACTOR, spawn(n))).toMatchObject({
        status: 'applied', event: { maxActiveSubagents: 5 },
      })
    }
    limit = 1
    expect(await ledger.apply(ROOT_ACTOR, spawn(4))).toMatchObject({ status: 'duplicate' })
    expect(await ledger.apply(ROOT_ACTOR, spawn(5))).toMatchObject({ status: 'rejected', capacity: { active: 5, limit: 1 } })
    const reopened = f.ledger({ maxActiveSubagents: 2 })
    expect(reopened.headerDigest).toBe(original.headerDigest)
    expect((await reopened.read()).events).toHaveLength(5)
    const { state } = await original.read()
    expect(await reopened.capacity(state)).toEqual({ active: 5, limit: 2 })
    expect(await f.restart({ maxActiveSubagents: 1 }).plan()).toHaveLength(5)
    expect(f.world.calls).toEqual([])
  })

  it('rejects an unverified limit before recording new work, while leaving prior receipts readable', async () => {
    const f = await createFixture({ faulty: false })
    for (const value of [null, 0, -1, 1.25, '8', Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => f.ledger({ maxActiveSubagents: value })).toThrow(/maxActiveSubagents/)
    }
    const ledger = f.ledger({ maxActiveSubagents: () => { throw Error('unreadable') } })
    await expect(ledger.apply(ROOT_ACTOR, spawnCommand())).rejects.toMatchObject({ code: 'TEAMMATE_CAPACITY_UNAVAILABLE' })
    expect((await ledger.read()).events).toEqual([])
    expect(f.world.calls).toEqual([])
  })

  it('is exported from the public entry and reads empty state without creating storage', async () => {
    expect(publicCreateTeammatesLedger).toBe(createTeammatesLedger)
    expect(publicTeammatesLedgerIds).toBe(teammatesLedgerIds)
    expect(PUBLIC_LEDGER_KIND).toBe(TEAMMATES_LEDGER_KIND)
    expect(PUBLIC_DISPATCH_KIND).toBe(TEAMMATES_DISPATCH_JOURNAL_KIND)
    expect(TEAMMATES_LEDGER_KIND).toBe('ih-neo/teammates')
    expect(TEAMMATES_DISPATCH_JOURNAL_KIND).toBe('ih-neo/teammates-dispatch')

    const f = await createFixture({ faulty: false })
    expect(await readdir(f.directory)).toEqual([])
    expect(await f.supervisor.replay()).toMatchObject({ revision: 0, events: [], state: { version: 1 } })
    expect(await f.supervisor.plan()).toEqual([])
    expect(await f.supervisor.wait(ROOT_ACTOR)).toEqual([])
    const inspected = await f.supervisor.inspect()
    expect(inspected).toMatchObject({
      sessionId: SESSION,
      birth: BIRTH,
      rootId: SESSION,
      revision: 0,
      events: [],
      effects: [],
      dispatches: [],
      ambiguous: [],
      unresolved: [],
    })
    expect(await readdir(f.directory)).toEqual([])
    expect(f.world.calls).toEqual([])
    const ledger = f.ledger()
    expect(ledger.ids).toEqual(f.ids)
    expect(await ledger.read()).toMatchObject({ state: { revision: 0 }, events: [] })
    expect(await ledger.readDispatches()).toEqual([])
    expect(await readdir(f.directory)).toEqual([])
  })

  it('serializes transitions, rejects stale expected revisions and is idempotent for exact duplicates', async () => {
    const f = await createFixture({ faulty: false })
    const ledger = f.ledger()
    const spawn = spawnCommand()
    const first = await ledger.apply(ROOT_ACTOR, spawn)
    expect(first).toMatchObject({
      status: 'applied',
      revision: 1,
      event: {
        version: 1,
        seq: 1,
        revision: 1,
        actor: ROOT_ACTOR,
        command: { type: 'spawn', description: 'Implement slice A', expectedRevision: 0 },
      },
      effects: [expect.objectContaining({ type: 'launch-member', operationId: 'spawn-alpha-1' })],
    })
    const stored = await ledger.read()
    expect(stored.events).toEqual([first.event])

    // Exact duplicate of the raw command (including padded description) returns its original event.
    const duplicate = await f.ledger().apply(ROOT_ACTOR, spawn)
    expect(duplicate).toMatchObject({ status: 'duplicate', event: first.event, revision: 1 })
    expect((await ledger.read()).events).toEqual([first.event])

    const stale = await ledger.apply(
      ROOT_ACTOR,
      spawnCommand({ operationId: 'spawn-beta', name: 'beta', expectedRevision: 0 }),
    )
    expect(stale).toMatchObject({ status: 'rejected', code: 'stale-revision', revision: 1 })
    expect((await ledger.read()).events).toHaveLength(1)

    const next = await ledger.apply(
      ROOT_ACTOR,
      spawnCommand({ operationId: 'spawn-beta', name: 'beta', expectedRevision: 1 }),
    )
    expect(next).toMatchObject({ status: 'applied', revision: 2, event: { seq: 2, revision: 2 } })
    expect((await ledger.read()).events).toHaveLength(2)
  })

  it('serializes concurrent writers against the same durable event journal with one winner', async () => {
    const f = await createFixture({ faulty: false })
    const first = f.ledger()
    const second = f.ledger()
    const [a, b] = await Promise.all([
      first.apply(ROOT_ACTOR, spawnCommand({ operationId: 'op-a', name: 'alpha' })),
      second.apply(ROOT_ACTOR, spawnCommand({ operationId: 'op-b', name: 'beta' })),
    ])
    expect([a.status, b.status].sort()).toEqual(['applied', 'rejected'])
    expect([a, b].find((result) => result.status === 'rejected')).toMatchObject({ code: 'stale-revision' })
    const stored = await first.read()
    expect(stored.state.revision).toBe(1)
    expect(stored.events).toHaveLength(1)
    expect(stored.state.members).toHaveLength(2)
  })

  it('persists only canonical pure TeammateEvent values in the event journal and separates dispatch records', async () => {
    const f = await createFixture({ faulty: false })
    const result = await f.supervisor.dispatch(ROOT_ACTOR, spawnCommand())
    expect(result.status).toBe('applied')
    const eventRaw = await rawRows(neoCommitLog, f.root, f.ids.events)
    const dispatchRaw = await rawRows(neoCommitLog, f.root, f.ids.dispatches)

    expect(eventRaw.header).toEqual({
      kind: 'ih-neo/teammates',
      schema: 1,
      sessionId: SESSION,
      birth: BIRTH,
      rootId: SESSION,
      config: {
        teamId: CONFIG.teamId,
        rootId: CONFIG.rootId,
        rootSessionId: CONFIG.rootSessionId,
        rootAuthorizedCapabilities: [...CONFIG.rootAuthorizedCapabilities],
        availableCapabilities: [...CONFIG.availableCapabilities],
        limits: CONFIG.limits,
      },
    })
    expect(dispatchRaw.header).toMatchObject({
      kind: 'ih-neo/teammates-dispatch',
      schema: 1,
      sessionId: SESSION,
      birth: BIRTH,
      rootId: SESSION,
      config: eventRaw.header.config,
      eventLedger: expect.stringMatching(/^[0-9a-f]{64}$/),
    })
    expect(dispatchRaw.header.eventLedger).not.toBe(f.ids.events)
    expect(eventRaw.rows.length).toBeGreaterThanOrEqual(4)
    for (const [index, row] of eventRaw.rows.entries()) {
      expect(Object.keys(row).sort()).toEqual(['actor', 'command', 'revision', 'seq', 'teamId', 'version'])
      expect(row).toMatchObject({
        version: 1,
        teamId: CONFIG.teamId,
        seq: index + 1,
        revision: index + 1,
      })
      expect(row).not.toHaveProperty('kind')
      expect(row).not.toHaveProperty('dispatchId')
      expect(row).not.toHaveProperty('receipt')
    }
    expect(eventRaw.rows[0]).toEqual(result.event)
    expect(dispatchRaw.rows.length).toBeGreaterThanOrEqual(6)
    for (const row of dispatchRaw.rows) {
      expect(['intent', 'result', 'ambiguous']).toContain(row.kind)
      expect(row).not.toHaveProperty('command')
      expect(row).not.toHaveProperty('actor')
    }
    expect(new Set(dispatchRaw.rows.map((row) => row.dispatchId)).size).toBe(3)
    expect((await f.supervisor.replay()).events).toEqual(eventRaw.rows)
  })

  it('fails closed when the same session birth is opened with a changed config, root identity or foreign kind', async () => {
    const f = await createFixture({ faulty: false })
    await f.ledger().apply(ROOT_ACTOR, spawnCommand())
    const changedLimits = f.ledger({
      config: teammatesConfig({ limits: { ...CONFIG.limits, maxMembers: 9 } }),
    })
    await expect(changedLimits.read()).rejects.toMatchObject({ code: 'FEATURE_JOURNAL_INVALID' })
    const changedRoot = f.ledger({ config: teammatesConfig({ rootId: 'other-root' }) })
    await expect(changedRoot.read()).rejects.toMatchObject({ code: 'FEATURE_JOURNAL_INVALID' })
    const changedCapabilities = f.ledger({
      config: teammatesConfig({ rootAuthorizedCapabilities: ['read'] }),
    })
    await expect(changedCapabilities.read()).rejects.toMatchObject({ code: 'FEATURE_JOURNAL_INVALID' })

    // A different birth is a different journal namespace, not a mixed history.
    const otherBirth = createTeammatesLedger(f.storage, f.root, {
      sessionId: SESSION,
      birth: 'd'.repeat(64),
      config: CONFIG,
    })
    expect(await otherBirth.read()).toMatchObject({ state: { revision: 0 }, events: [] })

    // A legacy agent-team feature journal at the teammates commit-log id cannot be read as teammates.
    const legacy = await createFixture({ faulty: false })
    await mkdir(legacy.root, { recursive: true })
    const legacyLog = await neoCommitLog.createCommitLog(
      { root: legacy.root, sessionId: legacy.ids.events },
      {
        header: { kind: 'ih-neo/agent-team', schema: 1, sessionId: SESSION, birth: BIRTH },
        ops: [{ kind: 'meta', patch: { value: { legacy: true } } }],
      },
    )
    await legacyLog.close()
    await expect(legacy.ledger().read()).rejects.toMatchObject({ code: 'FEATURE_JOURNAL_INVALID' })
  })

  it('rejects non-canonical, duplicate, extra-field and legacy-shaped rows in the event journal', async () => {
    const f = await createFixture({ faulty: false })
    const ledger = f.ledger()
    const valid = transitionTeammates(ledger.initial, ROOT_ACTOR, spawnCommand()).event
    const cases = [
      [{ version: 1, teamId: CONFIG.teamId, revision: 1, command: valid.command }],
      [{ ...valid, extra: true }],
      [{ ...valid, command: { ...valid.command, description: '  Implement slice A  ' } }],
      [{ ...valid, teamId: 'another-team' }],
    ]
    for (const rows of cases) {
      const current = await createFixture({ faulty: false })
      const currentLedger = current.ledger()
      const raw = featureJournal(current.storage, current.root, current.ids.events, currentLedger.eventHeader)
      await raw.append(0, rows[0])
      await expect(currentLedger.read()).rejects.toMatchObject({ code: 'TEAMMATES_LEDGER_INVALID' })
    }

    const duplicateFixture = await createFixture({ faulty: false })
    const duplicateLedger = duplicateFixture.ledger()
    const raw = featureJournal(
      duplicateFixture.storage,
      duplicateFixture.root,
      duplicateFixture.ids.events,
      duplicateLedger.eventHeader,
    )
    await raw.append(0, valid)
    await raw.append(1, valid)
    await expect(duplicateLedger.read()).rejects.toMatchObject({ code: 'TEAMMATES_LEDGER_INVALID' })
  })

  it('rejects malformed dispatch rows, orphan results, duplicate intents and non-outbox intents', async () => {
    // Orphan result without a prior intent.
    const orphanFixture = await createFixture({ faulty: false })
    const orphanLedger = orphanFixture.ledger()
    const orphanLog = featureJournal(
      orphanFixture.storage,
      orphanFixture.root,
      orphanFixture.ids.dispatches,
      orphanLedger.dispatchHeader,
    )
    await orphanLog.append(0, {
      version: 1,
      kind: 'result',
      dispatchId: 'teammates-dispatch-' + 'a'.repeat(64),
      receipt: { sessionId: 'session-orphan' },
    })
    await expect(orphanLedger.readDispatches()).rejects.toMatchObject({
      code: 'TEAMMATES_DISPATCH_JOURNAL_INVALID',
    })

    // Duplicate intent for the same outbox effect.
    const duplicateFixture = await createFixture({ faulty: false })
    const duplicateLedger = duplicateFixture.ledger()
    const applied = await duplicateLedger.apply(ROOT_ACTOR, spawnCommand())
    const effect = applied.effects[0]
    const intent = await duplicateLedger.claimDispatch(effect, 1)
    expect(intent).toMatchObject({ effectType: 'launch-member', effectKey: 'spawn-alpha-1', status: 'intent' })
    const duplicateLog = featureJournal(
      duplicateFixture.storage,
      duplicateFixture.root,
      duplicateFixture.ids.dispatches,
      duplicateLedger.dispatchHeader,
    )
    await duplicateLog.append(1, {
      version: 1,
      kind: 'intent',
      dispatchId: intent.dispatchId,
      effectType: intent.effectType,
      effectKey: intent.effectKey,
      effect: effect,
      eventRevision: 1,
    })
    await expect(duplicateLedger.readDispatches()).rejects.toMatchObject({
      code: 'TEAMMATES_DISPATCH_JOURNAL_INVALID',
    })

    // An intent whose effect is not in the outbox at the recorded revision is rejected by the supervisor.
    const outsideFixture = await createFixture({ faulty: false })
    const outsideLedger = outsideFixture.ledger()
    await outsideLedger.apply(ROOT_ACTOR, spawnCommand())
    const fakeEffect = {
      type: 'start-turn',
      wakeId: '~tm-w-fake',
      memberId: 'missing-member',
      sessionId: 'missing-session',
      resume: false,
      pendingMessageIds: [],
    }
    const claimed = await outsideLedger.claimDispatch(fakeEffect, 1)
    expect(claimed).toMatchObject({ status: 'intent' })
    await expect(outsideFixture.supervisor.inspect()).rejects.toMatchObject({
      code: 'TEAMMATES_DISPATCH_JOURNAL_INVALID',
    })

    // Receipts with extra fields or wrong types are refused before persistence.
    const receiptFixture = await createFixture({ faulty: false })
    const receiptLedger = receiptFixture.ledger()
    const launch = (await receiptLedger.apply(ROOT_ACTOR, spawnCommand())).effects[0]
    const receiptIntent = await receiptLedger.claimDispatch(launch, 1)
    await expect(
      receiptLedger.finishDispatch(receiptIntent.dispatchId, {
        kind: 'result',
        receipt: { sessionId: 'session-x', extra: true },
      }),
    ).rejects.toMatchObject({ code: 'TEAMMATES_DISPATCH_JOURNAL_INVALID' })
    expect((await receiptLedger.readDispatches())[0].status).toBe('intent')
  })

  it('validates ids, config binding to the local session and host authorization shape', () => {
    expect(teammatesLedgerIds(SESSION, BIRTH)).toEqual(fixtureIds())
    expect(() => teammatesLedgerIds('', BIRTH)).toThrow(TypeError)
    expect(() => teammatesLedgerIds(SESSION, '')).toThrow(TypeError)
    expect(() => createTeammatesLedger(neoCommitLog, '', { sessionId: SESSION, birth: BIRTH, config: CONFIG })).toThrow(
      TypeError,
    )
    expect(() =>
      createTeammatesLedger(neoCommitLog, path.join(SESSION, 'root'), {
        sessionId: SESSION,
        birth: BIRTH,
        config: teammatesConfig({ rootSessionId: 'different-session' }),
      }),
    ).toThrow(TypeError)
    expect(() =>
      createTeammatesLedger(neoCommitLog, path.join(SESSION, 'root'), {
        sessionId: SESSION,
        birth: BIRTH,
        config: teammatesConfig({ role: 'lead' }),
      }),
    ).toThrow(TypeError)
  })
})

function fixtureIds() {
  return teammatesLedgerIds(SESSION, BIRTH)
}
