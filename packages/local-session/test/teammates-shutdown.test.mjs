import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import * as native from '@ih-neo/session-commit-log'
import { openTextEventHistory } from '@ih-neo/commit-log-journal'
import {
  createTeammatesLedger,
  createTeammatesService,
  localWorkspace,
} from '@ih-neo/local-session'
import { BIRTH, CONFIG, SESSION, teammatesConfig } from './teammates-fixture.mjs'

const binding = { version: 1, model: 'fixture', profile: null, fingerprint: 'f'.repeat(64) }
const actorConfig = teammatesConfig({
  limits: { ...CONFIG.limits, maxMessageChars: 2048, maxSummaryChars: 1024 },
})
const ROOT_OPTIONS = Object.freeze({ sessionId: SESSION, birth: BIRTH, memberId: SESSION })

async function waitFor(predicate, label = 'condition') {
  for (let attempt = 0; attempt < 500; attempt++) {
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
        from: effect.fromMemberId,
        body: effect.body,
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

async function createEnvironment(storage) {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-teammates-shutdown-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const workspaceDir = path.join(directory, 'workspace')
  await mkdir(workspaceDir)
  await writeFile(path.join(workspaceDir, 'task.txt'), 'hello\n')
  const home = path.join(directory, 'home')
  const ws = await localWorkspace(workspaceDir, { home, storage })
  onTestFinished(() => ws.close().catch(() => {}))
  const ledgerRoot = path.join(directory, 'teammates-ledger')
  const rootSink = createRootSink()
  return { directory, workspaceDir, home, ws, ledgerRoot, rootSink }
}

function createHeldModel(mode) {
  const state = {
    generateCalls: [],
    waiters: [],
    abortObserved: 0,
  }
  const factory = ({ name, role }) => ({
    binding,
    generate(request, emit) {
      state.generateCalls.push({ name, role, inputId: request.inputId })
      request.onUsage?.({
        attempt: 1,
        usage: { inputTokens: 13, outputTokens: 5, inputTokenSemantics: 'includes-cache' },
      })
      if (mode === 'abortable') {
        return new Promise((resolve, reject) => {
          const onAbort = () => {
            state.abortObserved++
            reject(request.signal.reason ?? new Error('aborted by graceful shutdown'))
          }
          if (request.signal.aborted) onAbort()
          else request.signal.addEventListener('abort', onAbort, { once: true })
        })
      }
      if (mode === 'release') {
        return new Promise((resolve) => {
          state.waiters.push({
            release: (answer = 'completed before shutdown') => {
              emit(answer)
              resolve({ type: 'end' })
            },
            request,
          })
        })
      }
      // stubborn: completely ignores request.signal.abort and stays pending.
      return new Promise((resolve) => {
        state.waiters.push({
          release: (answer = 'late stubborn completion') => {
            emit(answer)
            resolve({ type: 'end' })
          },
          request,
        })
      })
    },
  })
  state.factory = factory
  return state
}

function createService(env, modelFactory) {
  return createTeammatesService({
    workspace: env.ws,
    root: ROOT_OPTIONS,
    config: actorConfig,
    ledgerRoot: env.ledgerRoot,
    modelFactory,
    rootSink: env.rootSink,
  })
}

async function spawnAlpha(service) {
  const spawned = await service.spawn({
    role: 'implementer',
    description: 'Shutdown fixture child',
    prompt: 'Hold a live turn for shutdown testing.',
    name: 'alpha',
    operationId: `op-shutdown-alpha-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  })
  expect(spawned.status).toBe('applied')
  return spawned.member
}

async function childInputStatus(env, member, inputId) {
  const log = await env.ws.location(member.sessionId, { workspaceEdits: true }).read(true)
  if (!log) return undefined
  try {
    return openTextEventHistory(log).inputs.find((input) => input.inputId === inputId)?.status
  } finally {
    await log.close().catch(() => {})
  }
}

describe('G3 Phase3b bounded graceful teammate shutdown', () => {
  it('cancels an abortable live child turn, records one truthful terminal receipt without pumping root delivery, and shutdown is idempotent', async () => {
    const env = await createEnvironment()
    const model = createHeldModel('abortable')
    const service = await createService(env, model.factory)
    let closed = false
    try {
      const alpha = await spawnAlpha(service)
      await waitFor(() => model.generateCalls.length === 1, 'abortable child model request')
      const before = await service.inspect()
      const running = before.state.members.find((member) => member.id === alpha.id)
      expect(running).toMatchObject({ status: 'running', recovery: null })
      expect(running.activeTurnId).toBeTruthy()

      const summary = await service.shutdown({ deadlineMs: 1500 })
      expect(summary).toMatchObject({ timedOut: false, pendingTurns: [] })
      expect(summary.requestedTurns).toEqual([running.activeTurnId])
      expect(summary.finishedTurns).toEqual([running.activeTurnId])
      expect(model.abortObserved).toBe(1)
      expect(model.generateCalls).toHaveLength(1)

      const after = await service.inspect()
      expect(after.state.members.find((member) => member.id === alpha.id)).toMatchObject({
        status: 'idle',
        activeTurnId: null,
        recovery: null,
        wakeId: null,
      })
      expect(after.state.receipts).toHaveLength(1)
      const receipt = after.state.receipts[0]
      expect(receipt).toMatchObject({ memberId: alpha.id, turnId: running.activeTurnId })
      expect(['stopped', 'interrupted']).toContain(receipt.status)
      const parsed = JSON.parse(receipt.summary)
      expect(parsed.status).toMatch(/^(stopped|cancelled|interrupted)$/)
      const completions = after.state.messages.filter((message) => message.kind === 'completion')
      expect(completions).toHaveLength(1)
      expect(completions[0]).toMatchObject({
        from: alpha.id,
        to: SESSION,
        status: 'pending',
        delivery: null,
        body: receipt.summary,
        completion: { outcome: receipt.status, summary: receipt.summary },
      })
      // During shutdown the terminal fact is durable but no new delivery/root paid turn is pumped.
      expect(env.rootSink.rootInputs).toEqual([])
      expect(env.rootSink.rootTurns).toEqual([])
      expect(after.effects.some((effect) => effect.type === 'deliver-message' && effect.toMemberId === SESSION)).toBe(true)
      expect(after.unresolved).toEqual([])

      // Repeated shutdown is the same idempotent result and never starts more work.
      const repeated = await service.shutdown({ deadlineMs: 60_000 })
      expect(repeated).toEqual(summary)
      expect(model.generateCalls).toHaveLength(1)
      expect(env.rootSink.rootInputs).toEqual([])
      expect(env.rootSink.rootTurns).toEqual([])
      expect((await service.inspect()).state.receipts).toHaveLength(1)

      await expect(
        service.send({ target: 'alpha', message: 'must be rejected during shutdown', messageId: 'msg-after-shutdown' }),
      ).rejects.toMatchObject({ code: 'TEAMMATE_SERVICE_SHUTTING_DOWN' })
      expect(model.generateCalls).toHaveLength(1)
      await service.close()
      closed = true
    } finally {
      if (!closed) await service.close().catch(() => {})
    }
  }, 30_000)

  it('preserves a completed turn when completion commits before shutdown cancellation, with no duplicate or interrupted overwrite', async () => {
    const env = await createEnvironment()
    const model = createHeldModel('release')
    const service = await createService(env, model.factory)
    let closed = false
    try {
      const alpha = await spawnAlpha(service)
      await waitFor(() => model.generateCalls.length === 1, 'completion-race child model request')
      const running = (await service.inspect()).state.members.find((member) => member.id === alpha.id)
      expect(running).toMatchObject({ status: 'running', recovery: null })

      // Release completion and wait until the child's real journal has committed completed.
      model.waiters[0].release('completed answer wins the race')
      await waitFor(async () => {
        const status = await childInputStatus(env, running, running.activeTurnId)
        if (status === 'completed') return true
        return (await service.inspect()).state.receipts.length > 0
      }, 'child completed journal commit or pure receipt')
      const journalStatus = await childInputStatus(env, running, running.activeTurnId)
      if (journalStatus) expect(journalStatus).toBe('completed')

      const summary = await service.shutdown({ deadlineMs: 2000 })
      expect(summary.timedOut).toBe(false)
      expect(summary.requestedTurns).not.toContain(running.activeTurnId)
      expect(summary.pendingTurns).toEqual([])
      const after = await service.inspect()
      expect(after.state.members.find((member) => member.id === alpha.id)).toMatchObject({
        status: 'idle',
        activeTurnId: null,
        recovery: null,
      })
      expect(after.state.receipts).toHaveLength(1)
      const receipt = after.state.receipts[0]
      expect(receipt).toMatchObject({ memberId: alpha.id, turnId: running.activeTurnId, status: 'completed' })
      expect(JSON.parse(receipt.summary)).toEqual({
        status: 'completed',
        answer: 'completed answer wins the race',
        usage: {
          knownInputTokens: 13, outputTokens: 5, totalTokens: 18,
          scope: 'turn', attempts: 1, totalReports: 1, cacheReadTokens: null, cacheMissTokens: null, cacheReadReports: 0,
        },
      })
      expect(after.state.receipts.some((item) => item.status === 'interrupted' || item.status === 'stopped')).toBe(false)
      const completions = after.state.messages.filter((message) => message.kind === 'completion')
      expect(completions).toHaveLength(1)
      expect(completions[0].completion).toEqual({ outcome: 'completed', summary: receipt.summary })
      const rootInputsAtShutdown = env.rootSink.rootInputs.length
      expect(rootInputsAtShutdown).toBeLessThanOrEqual(1)
      if (rootInputsAtShutdown === 1) expect(env.rootSink.rootInputs[0].body).toBe(receipt.summary)
      const rootTurnsAtShutdown = env.rootSink.rootTurns.length
      expect(rootTurnsAtShutdown).toBeLessThanOrEqual(1)

      expect(await service.shutdown()).toEqual(summary)
      expect(env.rootSink.rootInputs).toHaveLength(rootInputsAtShutdown)
      expect(env.rootSink.rootTurns).toHaveLength(rootTurnsAtShutdown)
      expect((await service.inspect()).state.receipts).toHaveLength(1)
      expect((await service.inspect()).state.messages.filter((message) => message.kind === 'completion')).toHaveLength(1)
      expect(model.generateCalls).toHaveLength(1)
      await service.close()
      closed = true
    } finally {
      for (const waiter of model.waiters) waiter.release()
      if (!closed) await service.close().catch(() => {})
    }
  }, 30_000)

  it('does not count a late cancel as issued when the final journal write is already durable', async () => {
    const stored = Promise.withResolvers()
    const release = Promise.withResolvers()
    // Delay only the acknowledgement. A reader can already see the terminal
    // event while the session writer still has the previous in-memory state.
    function hold(log) {
      if (log.header().kind !== 'ih-neo/text-session') return log
      return new Proxy(log, {
        get(target, property) {
          if (property !== 'append') return Reflect.get(target, property)
          return async (input) => {
            const record = await log.append(input)
            if (record.ops?.[0]?.patch?.neoTextFact?.type === 'turn/end') {
              stored.resolve(true)
              await release.promise
            }
            return record
          }
        },
      })
    }
    const env = await createEnvironment({
      ...native,
      async createCommitLog(...args) { return hold(await native.createCommitLog(...args)) },
      async openCommitLog(...args) {
        const log = await native.openCommitLog(...args)
        return args[1] === 'write' ? hold(log) : log
      },
    })
    const model = createHeldModel('release')
    const service = await createService(env, model.factory)
    try {
      const alpha = await spawnAlpha(service)
      await waitFor(() => model.waiters.length === 1)
      const active = (await service.inspect()).state.members.find(m => m.id === alpha.id)
      model.waiters[0].release('Already saved')
      await stored.promise
      expect(await childInputStatus(env, active, active.activeTurnId)).toBe('completed')
      const pending = service.shutdown({ deadlineMs: 4000 })
      await new Promise(resolve => setImmediate(resolve))
      release.resolve()
      const summary = await pending
      expect(summary.timedOut).toBe(false)
      expect(model.waiters[0].request.signal.aborted).toBe(false)
      expect(summary.requestedTurns).toEqual([])
      expect(summary.finishedTurns).toEqual([active.activeTurnId])
      expect((await service.inspect()).state.receipts).toMatchObject([{ status: 'completed' }])
    } finally {
      release.resolve()
      for (const waiter of model.waiters) waiter.release()
      await service.close()
    }
  }, 15000)

  it('returns bounded for a stubborn model ignoring abort, fabricates no terminal, and a reopened service quarantines it with zero model calls', async () => {
    const env = await createEnvironment()
    const stubborn = createHeldModel('stubborn')
    const oldService = await createService(env, stubborn.factory)
    let oldClosed = false
    let newService
    let ws2
    try {
      const alpha = await spawnAlpha(oldService)
      await waitFor(() => stubborn.generateCalls.length === 1, 'stubborn child model request')
      const running = (await oldService.inspect()).state.members.find((member) => member.id === alpha.id)
      expect(running).toMatchObject({ status: 'running', recovery: null })

      const summary = await oldService.shutdown({ deadlineMs: 150 })
      expect(summary).toMatchObject({ timedOut: true, finishedTurns: [] })
      expect(summary.requestedTurns).toEqual([running.activeTurnId])
      expect(summary.pendingTurns).toEqual([running.activeTurnId])
      expect(stubborn.waiters[0].request.signal.aborted).toBe(true)
      expect(stubborn.generateCalls).toHaveLength(1)

      const after = await oldService.inspect()
      expect(after.state.members.find((member) => member.id === alpha.id)).toMatchObject({
        status: 'running',
        activeTurnId: running.activeTurnId,
        recovery: null,
      })
      expect(after.state.receipts).toEqual([])
      expect(after.state.messages.some((message) => message.kind === 'completion')).toBe(false)
      expect(after.effects).toEqual([])
      expect(env.rootSink.rootInputs).toEqual([])
      expect(env.rootSink.rootTurns).toEqual([])
      expect(await oldService.shutdown({ deadlineMs: 5000 })).toBe(summary)
      expect(stubborn.generateCalls).toHaveLength(1)

      // Reopen from the same files while the abandoned old host still exists: passive prepass quarantines it.
      ws2 = await localWorkspace(env.workspaceDir, { home: env.home })
      const guard = { factory: 0, generate: 0 }
      const guardFactory = () => {
        guard.factory++
        return {
          binding,
          generate() {
            guard.generate++
            throw new Error('reopened service must not call a model for a quarantined orphan')
          },
        }
      }
      newService = await createTeammatesService({
        workspace: ws2,
        root: ROOT_OPTIONS,
        config: actorConfig,
        ledgerRoot: env.ledgerRoot,
        modelFactory: guardFactory,
        rootSink: env.rootSink,
      })
      expect(guard).toEqual({ factory: 0, generate: 0 })
      expect(newService.restored).toEqual([])
      expect(newService.recovery).toEqual([
        expect.objectContaining({
          memberId: alpha.id,
          action: 'quarantined',
          code: 'orphan-running',
          reason: expect.stringMatching(/still marked started/i),
        }),
      ])
      const reopened = await newService.inspect()
      expect(reopened.state.members.find((member) => member.id === alpha.id)).toMatchObject({
        status: 'running',
        activeTurnId: running.activeTurnId,
        recovery: { code: 'orphan-running', turnId: running.activeTurnId },
      })
      expect(reopened.state.receipts).toEqual([])
      expect(reopened.effects).toEqual([])
      expect(reopened.unresolved).toEqual([])
      expect(env.rootSink.rootInputs).toEqual([])
      expect(env.rootSink.rootTurns).toEqual([])
      expect(guard).toEqual({ factory: 0, generate: 0 })
      const listed = await newService.listAgents()
      expect(listed.agents.find((agent) => agent.id === alpha.id)).toMatchObject({
        status: 'blocked',
        blocked: true,
        recovery: { code: 'orphan-running', turnId: running.activeTurnId },
      })
      let sleeps = 0
      const waited = await newService.waitAgent(
        { targets: ['alpha'], timeoutMs: 60_000 },
        {
          sleep: async () => {
            sleeps++
          },
        },
      )
      expect(sleeps).toBe(0)
      expect(waited).toMatchObject({
        timedOut: false,
        messages: [],
        blocked: true,
        blockedAgents: [expect.objectContaining({ id: alpha.id, status: 'blocked', blocked: true })],
      })
      await expect(
        newService.send({ target: 'alpha', message: 'blocked orphan', messageId: 'msg-blocked-orphan' }),
      ).rejects.toMatchObject({ code: 'TEAMMATE_COMMAND_REJECTED', result: { code: 'target-quarantined' } })
      expect(guard).toEqual({ factory: 0, generate: 0 })
      expect(stubborn.generateCalls).toHaveLength(1)

      await newService.close()
      newService = undefined
      // Late settlement of the old stubborn turn is ignored for pure reporting; cleanup finishes without leak.
      stubborn.waiters[0].release('late stubborn completion ignored')
      await oldService.close()
      oldClosed = true
      const reader = createTeammatesLedger(ws2.storage, env.ledgerRoot, {
        sessionId: SESSION,
        birth: BIRTH,
        config: actorConfig,
      })
      const finalPure = await reader.read()
      expect(finalPure.state.members.find((member) => member.id === alpha.id)).toMatchObject({
        status: 'running',
        recovery: { code: 'orphan-running', turnId: running.activeTurnId },
      })
      expect(finalPure.state.receipts).toEqual([])
      expect(stubborn.generateCalls).toHaveLength(1)
      await ws2.close()
      ws2 = undefined
    } finally {
      for (const waiter of stubborn.waiters) waiter.release()
      if (newService) await newService.close().catch(() => {})
      if (!oldClosed) await oldService.close().catch(() => {})
      if (ws2) await ws2.close().catch(() => {})
    }
  }, 30_000)

  it('does not start a new turn from queued follow-up work delivered during a running turn while closing', async () => {
    const env = await createEnvironment()
    const model = createHeldModel('abortable')
    const service = await createService(env, model.factory)
    let closed = false
    try {
      const alpha = await spawnAlpha(service)
      await waitFor(() => model.generateCalls.length === 1, 'initial abortable child model request')
      const sent = await service.send({
        target: 'alpha',
        message: 'Queued follow-up that must not start during shutdown.',
        messageId: 'msg-queued-shutdown',
      })
      expect(sent.status).toBe('applied')
      // Follow-up is acknowledged into the running child session but has not started a new turn.
      const before = await service.inspect()
      expect(before.state.messages.find((message) => message.id === 'msg-queued-shutdown')).toMatchObject({
        status: 'acknowledged',
      })
      expect(model.generateCalls).toHaveLength(1)

      const summary = await service.shutdown({ deadlineMs: 1500 })
      expect(summary.timedOut).toBe(false)
      expect(summary.pendingTurns).toEqual([])
      expect(model.generateCalls).toHaveLength(1)
      const after = await service.inspect()
      expect(after.state.receipts).toHaveLength(1)
      expect(['stopped', 'interrupted']).toContain(after.state.receipts[0].status)
      // No new turn-started receipt for the queued follow-up and no root delivery/wake during shutdown.
      expect(after.state.members.find((member) => member.id === alpha.id)).toMatchObject({
        status: 'idle',
        activeTurnId: null,
        recovery: null,
      })
      expect(env.rootSink.rootInputs).toEqual([])
      expect(env.rootSink.rootTurns).toEqual([])
      expect(await service.shutdown()).toEqual(summary)
      expect(model.generateCalls).toHaveLength(1)
      await service.close()
      closed = true
    } finally {
      if (!closed) await service.close().catch(() => {})
    }
  }, 30_000)
})
