import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { localWorkspace } from '@ih-neo/local-session'
import { createTeammateActorHost } from '../src/teammates-actor-host.mjs'
import { createTeammatesService, readTeammatesOperatorState } from '../src/teammates-service.mjs'
import { createTeammatesSupervisor } from '../src/teammates-supervisor.mjs'
import {
  BIRTH,
  CONFIG,
  ROOT_ACTOR,
  SESSION,
  spawnCommand,
  teammatesConfig,
} from './teammates-fixture.mjs'

const binding = { version: 1, model: 'fixture', profile: null, fingerprint: 'f'.repeat(64) }
const actorConfig = teammatesConfig({
  limits: { ...CONFIG.limits, maxMessageChars: 2048, maxSummaryChars: 1024 },
})

async function waitFor(predicate, label = 'condition') {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  throw new Error(`Timed out waiting for ${label}.`)
}

function createRootSink() {
  const rootInputs = []
  const rootTurns = []
  return {
    rootInputs,
    rootTurns,
    async deliverMessage(effect) {
      const input = {
        inputId: `root-input-${rootInputs.length + 1}`,
        messageId: effect.messageId,
        deliveryKey: effect.deliveryKey,
        body: effect.body,
        from: effect.fromMemberId,
        committed: true,
      }
      rootInputs.push(input)
      return { inputId: input.inputId }
    },
    async startTurn(effect) {
      const turn = { turnId: `root-turn-${rootTurns.length + 1}`, memberId: effect.memberId }
      rootTurns.push(turn)
      return { turnId: turn.turnId }
    },
  }
}

function terminalModelFactory(calls, answer = 'recovered answer') {
  return ({ name, role }) => ({
    binding,
    async generate(request, emit) {
      calls.generate.push({ name, role, inputId: request.inputId })
      request.onUsage?.({
        attempt: 1,
        usage: { inputTokens: 7, outputTokens: 3, inputTokenSemantics: 'includes-cache' },
      })
      emit(answer)
      return { type: 'end' }
    },
  })
}

function blockingModelFactory(calls, waiters) {
  return ({ name, role }) => ({
    binding,
    generate(request, emit) {
      calls.generate.push({ name, role, inputId: request.inputId })
      return new Promise((resolve) => {
        waiters.push({
          resolve,
          emit: (text) => emit?.(text),
          request,
        })
        request.signal.addEventListener(
          'abort',
          () => resolve({ type: 'aborted', reason: 'aborted' }),
          { once: true },
        )
      })
    },
  })
}

async function createEnvironment() {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-teammates-recovery-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const workspaceDir = path.join(directory, 'workspace')
  await mkdir(workspaceDir)
  await writeFile(path.join(workspaceDir, 'task.txt'), 'hello\n')
  const ws = await localWorkspace(workspaceDir, { home: path.join(directory, 'home') })
  onTestFinished(() => ws.close())
  const ledgerRoot = path.join(directory, 'teammates-ledger')
  const rootSink = createRootSink()
  return { directory, workspaceDir, ws, ledgerRoot, rootSink }
}

/**
 * A previous host process built from the same real local workspace, actor
 * bindings, supervisor journals and child text logs. Its child reportFact port
 * is deliberately a no-op capturing facts so the pure ledger can remain
 * `running` after the child journal already committed (or stays `started`).
 */
function createPreviousHost({ ws, ledgerRoot, rootSink, modelFactory, facts }) {
  let actorHost
  const host = {
    launchMember: (effect) => actorHost.ports.launchMember(effect),
    deliverMessage: (effect) =>
      effect.sessionId === SESSION && effect.toMemberId === SESSION
        ? rootSink.deliverMessage(effect)
        : actorHost.ports.deliverMessage(effect),
    startTurn: (effect) =>
      effect.sessionId === SESSION && effect.memberId === SESSION
        ? rootSink.startTurn(effect)
        : actorHost.ports.startTurn(effect),
    interruptTurn: (effect) =>
      effect.targetMemberId === SESSION
        ? Promise.reject(new Error('root is not interruptible'))
        : actorHost.ports.interruptTurn(effect),
  }
  const supervisor = createTeammatesSupervisor({
    storage: ws.storage,
    root: ledgerRoot,
    sessionId: SESSION,
    birth: BIRTH,
    config: actorConfig,
    host,
  })
  actorHost = createTeammateActorHost({
    workspace: ws,
    root: { sessionId: SESSION, birth: BIRTH },
    config: actorConfig,
    modelFactory,
    reportFact: async (fact) => {
      facts.push(JSON.parse(JSON.stringify(fact)))
      return { status: 'applied' }
    },
  })
  return { supervisor, actorHost }
}

function createSpyFactory() {
  const calls = { factory: [], generate: [] }
  const factory = (info) => {
    calls.factory.push({ name: info.name, role: info.role })
    return terminalModelFactory(calls, 'post-recovery answer')(info)
  }
  return { calls, factory }
}

function createService({ ws, ledgerRoot, rootSink, modelFactory }) {
  return createTeammatesService({
    workspace: ws,
    root: { sessionId: SESSION, birth: BIRTH, memberId: SESSION },
    config: actorConfig,
    ledgerRoot,
    modelFactory,
    rootSink,
  })
}

describe('G3 Phase2 passive recovery prepass in the real service', () => {
  it('recovers a committed terminal child fact once without opening the actor or model, then lazily activates on new work', async () => {
    const env = await createEnvironment()
    const oldCalls = { generate: [] }
    const facts = []
    const old = createPreviousHost({
      ws: env.ws,
      ledgerRoot: env.ledgerRoot,
      rootSink: env.rootSink,
      modelFactory: terminalModelFactory(oldCalls, 'recovered answer'),
      facts,
    })
    const spawned = await old.supervisor.dispatch(ROOT_ACTOR, spawnCommand())
    expect(spawned.status).toBe('applied')
    const alpha = spawned.state.members.find((member) => member.name === 'alpha')
    await waitFor(() => facts.length === 1, 'child terminal fact captured by previous host')
    expect(facts[0]).toMatchObject({ type: 'turn-completed', memberId: alpha.id, turnId: alpha.activeTurnId })
    expect(oldCalls.generate).toHaveLength(1)
    await old.actorHost.close()

    const spy = createSpyFactory()
    const service = await createService({
      ws: env.ws,
      ledgerRoot: env.ledgerRoot,
      rootSink: env.rootSink,
      modelFactory: spy.factory,
    })
    try {
      expect(spy.calls.factory).toEqual([])
      expect(spy.calls.generate).toEqual([])
      expect(service.restored).toEqual([])
      expect(service.recovery).toHaveLength(1)
      expect(service.recovery[0]).toMatchObject({
        memberId: alpha.id,
        action: 'terminal-recovered',
        childStatus: 'completed',
        fact: { type: 'turn-completed', memberId: alpha.id, turnId: alpha.activeTurnId },
      })
      expect(service.recovery[0].fact.summary).toBe(facts[0].summary)
      expect(JSON.parse(service.recovery[0].fact.summary)).toEqual({
        status: 'completed',
        answer: 'recovered answer',
        usage: {
          knownInputTokens: 7, outputTokens: 3, totalTokens: 10,
          scope: 'turn', attempts: 1, totalReports: 1, cacheReadTokens: null, cacheMissTokens: null, cacheReadReports: 0,
        },
      })

      const inspected = await service.inspect()
      const recovered = inspected.state.members.find((member) => member.id === alpha.id)
      expect(recovered).toMatchObject({ status: 'idle', activeTurnId: null, recovery: null, wakeId: null })
      expect(inspected.state.receipts).toEqual([
        {
          memberId: alpha.id,
          turnId: alpha.activeTurnId,
          status: 'completed',
          summary: facts[0].summary,
        },
      ])
      const completions = inspected.state.messages.filter((message) => message.kind === 'completion')
      expect(completions).toHaveLength(1)
      expect(completions[0]).toMatchObject({
        from: alpha.id,
        to: SESSION,
        body: facts[0].summary,
        completion: { outcome: 'completed', summary: facts[0].summary },
      })
      expect(inspected.effects).toEqual([])
      expect(inspected.unresolved).toEqual([])
      expect(env.rootSink.rootInputs).toHaveLength(1)
      expect(env.rootSink.rootInputs[0]).toMatchObject({
        from: alpha.id,
        body: facts[0].summary,
        messageId: completions[0].id,
        committed: true,
      })
      expect(env.rootSink.rootTurns).toHaveLength(1)
      expect(spy.calls.factory).toEqual([])
      expect(spy.calls.generate).toEqual([])

      const listed = await service.listAgents()
      expect(listed.agents.find((agent) => agent.id === alpha.id)).toEqual(
        expect.objectContaining({ status: 'idle', blocked: false, recovery: null }),
      )
      const waited = await service.waitAgent({ targets: ['alpha'], timeoutMs: 5000 })
      expect(waited).toMatchObject({ timedOut: false, messages: [], blocked: false, blockedAgents: [] })
      expect(waited.agents).toEqual([expect.objectContaining({ id: alpha.id, status: 'idle', blocked: false })])

      // Reporting the identical late fact again is idempotent: no second receipt or completion.
      const repeated = await service.reportFact(facts[0])
      expect(repeated.status).toBe('duplicate')
      expect(env.rootSink.rootInputs).toHaveLength(1)
      expect((await service.inspect()).state.receipts).toHaveLength(1)
      expect((await service.inspect()).state.messages.filter((message) => message.kind === 'completion')).toHaveLength(1)

      // A new intentional message lazily reopens the recovered actor and runs one real turn.
      const sent = await service.send({
        target: 'alpha',
        message: 'New work after recovery.',
        messageId: 'msg-after-recovery',
      })
      expect(sent.status).toBe('applied')
      await waitFor(() => env.rootSink.rootInputs.length === 2, 'post-recovery completion delivered to root')
      expect(spy.calls.factory).toHaveLength(1)
      expect(spy.calls.generate).toHaveLength(1)
      expect(JSON.parse(env.rootSink.rootInputs[1].body)).toMatchObject({
        status: 'completed',
        answer: 'post-recovery answer',
      })
      const final = await service.inspect()
      expect(final.state.members.find((member) => member.id === alpha.id)).toMatchObject({
        status: 'idle',
        recovery: null,
      })
      expect(final.state.receipts).toHaveLength(2)
      expect(final.effects).toEqual([])
      expect(final.unresolved).toEqual([])
    } finally {
      await service.close()
    }
  })

  it('quarantines an unresolved started child before any actor/model open, exposes blocked, persists across restart and settles once on a late terminal report', async () => {
    const env = await createEnvironment()
    const oldCalls = { generate: [] }
    const waiters = []
    const facts = []
    const old = createPreviousHost({
      ws: env.ws,
      ledgerRoot: env.ledgerRoot,
      rootSink: env.rootSink,
      modelFactory: blockingModelFactory(oldCalls, waiters),
      facts,
    })
    let service2
    let service3
    try {
      const spawned = await old.supervisor.dispatch(ROOT_ACTOR, spawnCommand())
      expect(spawned.status).toBe('applied')
      const alpha = spawned.state.members.find((member) => member.name === 'alpha')
      await waitFor(() => oldCalls.generate.length === 1 && waiters.length === 1, 'slow child model request')
      const pureBefore = await old.supervisor.replay()
      expect(pureBefore.state.members.find((member) => member.id === alpha.id)).toMatchObject({
        status: 'running',
        recovery: null,
      })
      expect(facts).toEqual([])

      const spy = createSpyFactory()
      service2 = await createService({
        ws: env.ws,
        ledgerRoot: env.ledgerRoot,
        rootSink: env.rootSink,
        modelFactory: spy.factory,
      })
      expect(spy.calls.factory).toEqual([])
      expect(spy.calls.generate).toEqual([])
      expect(service2.restored).toEqual([])
      expect(service2.recovery).toEqual([
        expect.objectContaining({
          memberId: alpha.id,
          action: 'quarantined',
          code: 'orphan-running',
          reason: expect.stringMatching(/still marked started/i),
        }),
      ])

      const inspected = await service2.inspect()
      expect(inspected.state.members.find((member) => member.id === alpha.id)).toMatchObject({
        status: 'running',
        activeTurnId: alpha.activeTurnId,
        recovery: { code: 'orphan-running', turnId: alpha.activeTurnId },
      })
      expect(inspected.state.receipts).toEqual([])
      expect(inspected.state.messages.some((message) => message.kind === 'completion')).toBe(false)
      expect(inspected.effects).toEqual([])
      expect(inspected.unresolved).toEqual([])
      expect(env.rootSink.rootInputs).toEqual([])
      expect(env.rootSink.rootTurns).toEqual([])
      expect(spy.calls.factory).toEqual([])
      expect(spy.calls.generate).toEqual([])

      const listed = await service2.listAgents()
      expect(listed.agents.find((agent) => agent.id === alpha.id)).toMatchObject({
        status: 'blocked',
        blocked: true,
        recovery: { code: 'orphan-running', turnId: alpha.activeTurnId },
        activeTurnId: alpha.activeTurnId,
      })
      let sleeps = 0
      const timing = {
        sleep: async () => {
          sleeps++
        },
      }
      const waited = await service2.waitAgent({ targets: ['alpha'], timeoutMs: 60_000 }, timing)
      expect(sleeps).toBe(0)
      expect(waited).toMatchObject({
        timedOut: false,
        messages: [],
        blocked: true,
        blockedAgents: [expect.objectContaining({ id: alpha.id, name: 'alpha', status: 'blocked', blocked: true })],
      })
      expect(waited.agents).toEqual([expect.objectContaining({ id: alpha.id, status: 'blocked', blocked: true })])
      const waitedAny = await service2.waitAgent({ timeoutMs: 60_000 }, timing)
      expect(sleeps).toBe(0)
      expect(waitedAny).toMatchObject({ timedOut: false, messages: [], blocked: true })
      expect(waitedAny.agents).toEqual([expect.objectContaining({ id: alpha.id, status: 'blocked', blocked: true })])

      await expect(
        service2.send({ target: 'alpha', message: 'must not dispatch', messageId: 'msg-blocked-1' }),
      ).rejects.toMatchObject({
        code: 'TEAMMATE_COMMAND_REJECTED',
        result: { status: 'rejected', code: 'target-quarantined' },
      })
      expect(spy.calls.factory).toEqual([])
      expect(spy.calls.generate).toEqual([])
      expect(env.rootSink.rootInputs).toEqual([])
      await service2.close()
      service2 = undefined

      // A new service sees the persisted marker without reading/opening the child or waking anything.
      const spy3 = createSpyFactory()
      service3 = await createService({
        ws: env.ws,
        ledgerRoot: env.ledgerRoot,
        rootSink: env.rootSink,
        modelFactory: spy3.factory,
      })
      expect(spy3.calls.factory).toEqual([])
      expect(spy3.calls.generate).toEqual([])
      expect(service3.restored).toEqual([])
      expect(service3.recovery).toEqual([
        expect.objectContaining({
          memberId: alpha.id,
          action: 'already-quarantined',
          code: 'orphan-running',
          turnId: alpha.activeTurnId,
        }),
      ])
      const restarted = await service3.inspect()
      expect(restarted.revision).toBe(inspected.revision)
      expect(restarted.state.members.find((member) => member.id === alpha.id)).toMatchObject({
        status: 'running',
        recovery: { code: 'orphan-running', turnId: alpha.activeTurnId },
      })
      expect(restarted.effects).toEqual([])
      expect(env.rootSink.rootInputs).toEqual([])
      expect(env.rootSink.rootTurns).toEqual([])
      const listedAfterRestart = await service3.listAgents()
      expect(listedAfterRestart.agents.find((agent) => agent.id === alpha.id)).toMatchObject({
        status: 'blocked',
        blocked: true,
        recovery: { code: 'orphan-running', turnId: alpha.activeTurnId },
      })
      expect((await service3.waitAgent({ targets: ['alpha'], timeoutMs: 60_000 }, timing)).blocked).toBe(true)
      expect(sleeps).toBe(0)

      // Explicit host-attested late terminal fact for the exact active turn clears once and delivers once.
      const lateSummary = JSON.stringify({
        status: 'completed',
        answer: 'late verified',
        usage: { knownInputTokens: null, outputTokens: null, totalTokens: null },
      })
      const lateFact = {
        type: 'turn-completed',
        memberId: alpha.id,
        turnId: alpha.activeTurnId,
        summary: lateSummary,
      }
      const settled = await service3.reportFact(lateFact)
      expect(settled.status).toBe('applied')
      const after = await service3.inspect()
      expect(after.state.members.find((member) => member.id === alpha.id)).toMatchObject({
        status: 'idle',
        activeTurnId: null,
        recovery: null,
      })
      expect(after.state.receipts).toEqual([
        { memberId: alpha.id, turnId: alpha.activeTurnId, status: 'completed', summary: lateSummary },
      ])
      expect(after.state.messages.filter((message) => message.kind === 'completion')).toHaveLength(1)
      expect(after.effects).toEqual([])
      expect(after.unresolved).toEqual([])
      expect(env.rootSink.rootInputs).toHaveLength(1)
      expect(env.rootSink.rootInputs[0]).toMatchObject({ from: alpha.id, body: lateSummary })
      expect(env.rootSink.rootTurns).toHaveLength(1)
      expect(spy3.calls.factory).toEqual([])
      expect(spy3.calls.generate).toEqual([])
      const listedSettled = await service3.listAgents()
      expect(listedSettled.agents.find((agent) => agent.id === alpha.id)).toMatchObject({
        status: 'idle',
        blocked: false,
        recovery: null,
      })
      const waitedSettled = await service3.waitAgent({ targets: ['alpha'], timeoutMs: 0 })
      expect(waitedSettled).toMatchObject({ timedOut: false, blocked: false, blockedAgents: [] })

      // Identical duplicate late report is idempotent; conflicting reuse is rejected without mutation.
      expect((await service3.reportFact(lateFact)).status).toBe('duplicate')
      expect(env.rootSink.rootInputs).toHaveLength(1)
      expect((await service3.inspect()).state.receipts).toHaveLength(1)
      expect((await service3.inspect()).state.messages.filter((message) => message.kind === 'completion')).toHaveLength(1)
      const conflicting = await service3.reportFact({
        ...lateFact,
        summary: JSON.stringify({ status: 'completed', answer: 'different', usage: {} }),
      })
      expect(conflicting.status).toBe('rejected')
      expect(conflicting.code).toBe('turn-not-active')
      expect((await service3.inspect()).state.receipts).toHaveLength(1)
      expect(env.rootSink.rootInputs).toHaveLength(1)
    } finally {
      if (service2) await service2.close().catch(() => {})
      if (service3) await service3.close().catch(() => {})
      for (const waiter of waiters) {
        waiter.emit('late child completion')
        waiter.resolve({ type: 'end' })
      }
      await old.actorHost.close().catch(() => {})
    }
  })

  it('quarantines with dispatch-ambiguous for queued inbound residue plus an ambiguous delivery dispatch, before effects', async () => {
    const env = await createEnvironment()
    const oldCalls = { generate: [] }
    const facts = []
    const old = createPreviousHost({
      ws: env.ws,
      ledgerRoot: env.ledgerRoot,
      rootSink: env.rootSink,
      modelFactory: terminalModelFactory(oldCalls, 'already committed'),
      facts,
    })
    let service
    try {
      const spawned = await old.supervisor.dispatch(ROOT_ACTOR, spawnCommand())
      const alpha = spawned.state.members.find((member) => member.name === 'alpha')
      await waitFor(() => facts.length === 1, 'child terminal fact captured by previous host')
      await old.actorHost.close()
      const revision = (await old.supervisor.replay()).revision
      const sent = await old.supervisor.dispatch(ROOT_ACTOR, {
        type: 'send',
        expectedRevision: revision,
        messageId: 'msg-residue-1',
        target: { kind: 'id', id: alpha.id },
        body: 'queued residue that must not auto-wake',
      })
      expect(sent.status).toBe('applied')
      expect(sent.execution.ambiguous.length).toBeGreaterThanOrEqual(1)
      const pending = (await old.supervisor.replay()).state.messages.find((message) => message.id === 'msg-residue-1')
      expect(pending).toMatchObject({ status: 'pending', to: alpha.id })

      const spy = createSpyFactory()
      service = await createService({
        ws: env.ws,
        ledgerRoot: env.ledgerRoot,
        rootSink: env.rootSink,
        modelFactory: spy.factory,
      })
      expect(spy.calls.factory).toEqual([])
      expect(spy.calls.generate).toEqual([])
      expect(service.restored).toEqual([])
      expect(service.recovery).toEqual([
        expect.objectContaining({
          memberId: alpha.id,
          action: 'quarantined',
          code: 'dispatch-ambiguous',
        }),
      ])
      const inspected = await service.inspect()
      expect(inspected.state.members.find((member) => member.id === alpha.id)).toMatchObject({
        status: 'running',
        recovery: { code: 'dispatch-ambiguous', turnId: alpha.activeTurnId },
      })
      expect(inspected.state.receipts).toEqual([])
      expect(inspected.state.messages.find((message) => message.id === 'msg-residue-1')).toMatchObject({
        status: 'pending',
        delivery: null,
      })
      expect(inspected.effects).toEqual([])
      expect(env.rootSink.rootInputs).toEqual([])
      expect(env.rootSink.rootTurns).toEqual([])
      expect(spy.calls.factory).toEqual([])
      expect(spy.calls.generate).toEqual([])
      const listed = await service.listAgents()
      expect(listed.agents.find((agent) => agent.id === alpha.id)).toMatchObject({
        status: 'blocked',
        blocked: true,
        recovery: { code: 'dispatch-ambiguous', turnId: alpha.activeTurnId },
      })
      const waited = await service.waitAgent({ targets: ['alpha'], timeoutMs: 60_000 })
      expect(waited).toMatchObject({ timedOut: false, messages: [], blocked: true })
    } finally {
      if (service) await service.close()
    }
  })

  it('records both concurrent child completions when reportFact races on the same expected revision', async () => {
    const env = await createEnvironment()
    const calls = { generate: [] }
    const waiters = []
    let service
    try {
      service = await createService({
        ws: env.ws,
        ledgerRoot: env.ledgerRoot,
        rootSink: env.rootSink,
        modelFactory: blockingModelFactory(calls, waiters),
      })
      const spawnedAlpha = await service.spawn({
        role: 'implementer',
        description: 'first concurrent child',
        prompt: 'First concurrent task.',
        name: 'alpha',
        operationId: 'op-concurrent-alpha',
      })
      expect(spawnedAlpha.status).toBe('applied')
      await waitFor(() => waiters.length === 1, 'alpha model started')
      const spawnedBeta = await service.spawn({
        role: 'reviewer',
        description: 'second concurrent child',
        prompt: 'Second concurrent task.',
        name: 'beta',
        operationId: 'op-concurrent-beta',
      })
      expect(spawnedBeta.status).toBe('applied')
      await waitFor(() => waiters.length === 2, 'beta model started')
      const alpha = spawnedAlpha.member
      const beta = spawnedBeta.member
      expect((await service.inspect()).state.receipts).toEqual([])

      // Release both child turns in the same tick so both watchers race reportFact.
      waiters[0].emit('alpha concurrent answer')
      waiters[1].emit('beta concurrent answer')
      waiters[0].resolve({ type: 'end' })
      waiters[1].resolve({ type: 'end' })
      await waitFor(async () => {
        const inspected = await service.inspect()
        return (
          inspected.state.receipts.length === 2 &&
          inspected.effects.length === 0 &&
          inspected.unresolved.length === 0
        )
      }, 'both concurrent completions durable')
      await waitFor(() => env.rootSink.rootInputs.length === 2, 'both completion notifications delivered to root')

      const inspected = await service.inspect()
      expect(inspected.state.receipts.map((receipt) => receipt.memberId).sort()).toEqual(
        [alpha.id, beta.id].sort(),
      )
      expect(inspected.state.receipts.every((receipt) => receipt.status === 'completed')).toBe(true)
      expect(
        inspected.state.members
          .filter((member) => member.id === alpha.id || member.id === beta.id)
          .map((member) => [member.name, member.status, member.recovery]),
      ).toEqual([
        ['alpha', 'idle', null],
        ['beta', 'idle', null],
      ])
      const completions = inspected.state.messages.filter((message) => message.kind === 'completion')
      expect(completions).toHaveLength(2)
      expect(new Set(completions.map((message) => message.from))).toEqual(new Set([alpha.id, beta.id]))
      expect(completions.every((message) => message.status === 'acknowledged')).toBe(true)
      expect(env.rootSink.rootInputs.map((input) => JSON.parse(input.body).answer).sort()).toEqual([
        'alpha concurrent answer',
        'beta concurrent answer',
      ])
      expect(inspected.effects).toEqual([])
      expect(inspected.unresolved).toEqual([])
      expect(service.recovery).toEqual([])

      // The actor watcher already reported both; re-reporting either identical fact is a no-op.
      const alphaReceipt = inspected.state.receipts.find((receipt) => receipt.memberId === alpha.id)
      const repeated = await service.reportFact({
        type: 'turn-completed',
        memberId: alpha.id,
        turnId: alphaReceipt.turnId,
        summary: alphaReceipt.summary,
      })
      expect(repeated.status).toBe('duplicate')
      expect(env.rootSink.rootInputs).toHaveLength(2)
      expect((await service.inspect()).state.receipts).toHaveLength(2)
    } finally {
      for (const waiter of waiters) {
        waiter.emit('cleanup completion')
        waiter.resolve({ type: 'end' })
      }
      if (service) await service.close().catch(() => {})
    }
  })

  it('records an operator abandoned-unknown disposition, persists it across restart, and audits a late real terminal without receipts or new model calls', async () => {
    const env = await createEnvironment()
    const oldCalls = { generate: [] }
    const waiters = []
    const facts = []
    const old = createPreviousHost({
      ws: env.ws,
      ledgerRoot: env.ledgerRoot,
      rootSink: env.rootSink,
      modelFactory: blockingModelFactory(oldCalls, waiters),
      facts,
    })
    let service2
    let service3
    try {
      const spawned = await old.supervisor.dispatch(ROOT_ACTOR, spawnCommand())
      const alpha = spawned.state.members.find((member) => member.name === 'alpha')
      await waitFor(() => oldCalls.generate.length === 1 && waiters.length === 1, 'old orphan child running')
      const spy = createSpyFactory()
      service2 = await createService({ ws: env.ws, ledgerRoot: env.ledgerRoot, rootSink: env.rootSink, modelFactory: spy.factory })
      expect(spy.calls.generate).toEqual([])
      expect((await service2.listAgents()).agents.find((agent) => agent.id === alpha.id)).toMatchObject({
        status: 'blocked',
        blocked: true,
        recovery: { code: 'orphan-running', turnId: alpha.activeTurnId },
      })
      const abandoned = await service2.operatorResolveQuarantine({
        memberId: alpha.id,
        turnId: alpha.activeTurnId,
        code: 'orphan-running',
        reason: '  operator confirmed abandoned  ',
      })
      expect(abandoned.status).toBe('applied')
      expect(abandoned.member).toMatchObject({
        status: 'abandoned-unknown',
        blocked: false,
        activeTurnId: alpha.activeTurnId,
        recovery: { code: 'orphan-running', turnId: alpha.activeTurnId },
        disposition: {
          outcome: 'abandoned-unknown',
          code: 'orphan-running',
          turnId: alpha.activeTurnId,
          operatorId: 'desktop-window',
          reason: 'operator confirmed abandoned',
        },
        lastReceipt: null,
        lateTerminalFact: null,
      })
      const listed2 = await service2.listAgents()
      expect(listed2.agents.find((agent) => agent.id === alpha.id)).toMatchObject({
        status: 'abandoned-unknown',
        blocked: false,
      })
      const waited2 = await service2.waitAgent({ targets: ['alpha'], timeoutMs: 5000 })
      expect(waited2).toMatchObject({ timedOut: false, outcome: 'abandoned-unknown', blocked: false, blockedAgents: [] })
      const state2 = await service2.inspect()
      const notices = state2.state.messages.filter((message) => message.kind === 'operator-disposition')
      expect(notices).toHaveLength(1)
      expect(notices[0]).toMatchObject({ to: SESSION, completion: null, notice: { outcome: 'abandoned-unknown', memberId: alpha.id } })
      expect(state2.state.receipts).toEqual([])
      expect(state2.state.messages.some((message) => message.kind === 'completion')).toBe(false)
      expect(env.rootSink.rootInputs).toHaveLength(1)
      expect(env.rootSink.rootInputs[0]).toMatchObject({ messageId: notices[0].id, body: expect.stringMatching(/NOT a successful completion/) })
      expect(spy.calls.factory).toEqual([])
      expect(spy.calls.generate).toEqual([])
      const duplicate = await service2.operatorResolveQuarantine({
        memberId: alpha.id,
        turnId: alpha.activeTurnId,
        code: 'orphan-running',
        reason: 'operator confirmed abandoned',
      })
      expect(duplicate.status).toBe('duplicate')
      await expect(
        service2.operatorResolveQuarantine({
          memberId: alpha.id,
          turnId: alpha.activeTurnId,
          code: 'orphan-running',
          reason: 'different explanation',
        }),
      ).resolves.toMatchObject({ status: 'rejected', code: 'already-disposed' })
      expect((await service2.inspect()).state.messages.filter((message) => message.kind === 'operator-disposition')).toHaveLength(1)
      expect(env.rootSink.rootInputs).toHaveLength(1)

      // A real terminal later committed by the old child is only audited.
      waiters[0].emit('late actual answer')
      waiters[0].resolve({ type: 'end' })
      await waitFor(() => facts.length === 1, 'old host captures late terminal')
      await old.actorHost.close()
      const passive = await readTeammatesOperatorState({
        workspace: env.ws,
        ledgerRoot: env.ledgerRoot,
        root: { sessionId: SESSION, birth: BIRTH },
        config: actorConfig,
      })
      expect(passive.abandonedAgents).toEqual([
        expect.objectContaining({ id: alpha.id, status: 'abandoned-unknown', blocked: false }),
      ])
      const spy3 = createSpyFactory()
      service3 = await createService({ ws: env.ws, ledgerRoot: env.ledgerRoot, rootSink: env.rootSink, modelFactory: spy3.factory })
      expect(spy3.calls.factory).toEqual([])
      expect(spy3.calls.generate).toEqual([])
      expect(env.rootSink.rootInputs).toHaveLength(1)
      const inspected3 = await service3.inspect()
      const member3 = inspected3.state.members.find((member) => member.id === alpha.id)
      expect(member3).toMatchObject({
        status: 'running',
        activeTurnId: alpha.activeTurnId,
        recovery: { code: 'orphan-running', turnId: alpha.activeTurnId },
        disposition: { outcome: 'abandoned-unknown', reason: 'operator confirmed abandoned' },
        lateTerminalFact: { turnId: alpha.activeTurnId, status: 'completed', summary: facts[0].summary },
      })
      expect(inspected3.state.receipts).toEqual([])
      expect(inspected3.state.messages.filter((message) => message.kind === 'operator-disposition')).toHaveLength(1)
      expect(inspected3.state.messages.some((message) => message.kind === 'completion')).toBe(false)
      const identicalLate = await service3.reportFact(facts[0])
      expect(identicalLate.status).toBe('duplicate')
      const conflictingLate = await service3.reportFact({
        ...facts[0],
        type: 'turn-failed',
        summary: JSON.stringify({ status: 'failed', answer: null, usage: { knownInputTokens: 0, outputTokens: 0, totalTokens: 0 } }),
      })
      expect(conflictingLate.status).toBe('rejected')
      expect((await service3.inspect()).state.members.find((member) => member.id === alpha.id)).toMatchObject({
        disposition: { outcome: 'abandoned-unknown' },
        lateTerminalFact: { status: 'completed', summary: facts[0].summary },
      })
      expect(env.rootSink.rootInputs).toHaveLength(1)
      expect(spy3.calls.generate).toEqual([])
    } finally {
      await service3?.close().catch(() => {})
      await service2?.close().catch(() => {})
      await old.actorHost.close().catch(() => {})
    }
  }, 30000)
})
