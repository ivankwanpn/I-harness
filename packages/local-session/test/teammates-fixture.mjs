import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { onTestFinished } from 'vitest'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import { TEAMMATE_CAPABILITIES } from '@ih-neo/teammates'
import {
  createTeammatesLedger,
  createTeammatesSupervisor,
  teammatesLedgerIds,
} from '@ih-neo/local-session'

export const SESSION = 'teammates-local-session'
export const BIRTH = 'b'.repeat(64)
export const ALL = [...TEAMMATE_CAPABILITIES]
export const ROOT_ACTOR = Object.freeze({ kind: 'member', id: SESSION })

export function teammatesConfig(overrides = {}) {
  return {
    teamId: 'team-local-1',
    rootId: SESSION,
    rootSessionId: SESSION,
    rootAuthorizedCapabilities: ALL,
    availableCapabilities: ALL,
    limits: {
      maxMembers: 4,
      maxNameChars: 24,
      maxDescriptionChars: 160,
      maxBriefChars: 400,
      maxMessageChars: 1024,
      maxSummaryChars: 160,
    },
    ...overrides,
  }
}

export const CONFIG = Object.freeze(teammatesConfig())

export function spawnCommand(overrides = {}) {
  return {
    type: 'spawn',
    expectedRevision: 0,
    operationId: 'spawn-alpha-1',
    name: 'alpha',
    role: 'implementer',
    description: '  Implement slice A  ',
    brief: 'Read the design and implement slice A.',
    kind: 'fresh',
    ...overrides,
  }
}

export function memberActor(state, name) {
  const member = state.members.find((item) => item.name === name && item.status !== 'dead')
  if (!member) throw new Error(`No active member named ${name}`)
  return { kind: 'member', id: member.id }
}

export function createWorld() {
  const world = {
    calls: [],
    launched: new Map(),
    inbox: new Map(),
    turns: new Map(),
    nextInput: 1,
    nextTurn: 1,
    interruptOutcome: 'interrupted',
    interruptSummary: 'Stopped by host',
    launchHook: null,
    deliverHook: null,
    startHook: null,
    interruptHook: null,
  }
  const record = (kind, effect) => world.calls.push({ kind, effect: JSON.parse(JSON.stringify(effect)) })
  const host = {
    async launchMember(effect) {
      record('launchMember', effect)
      if (world.launchHook) await world.launchHook(effect, world)
      if (world.launched.has(effect.operationId)) return world.launched.get(effect.operationId)
      const receipt = { sessionId: `session-${world.launched.size + 1}` }
      world.launched.set(effect.operationId, receipt)
      return receipt
    },
    async deliverMessage(effect) {
      record('deliverMessage', effect)
      if (world.deliverHook) await world.deliverHook(effect, world)
      if (world.inbox.has(effect.deliveryKey)) return world.inbox.get(effect.deliveryKey)
      const receipt = { inputId: `input-${world.nextInput++}` }
      world.inbox.set(effect.deliveryKey, receipt)
      return receipt
    },
    async startTurn(effect) {
      record('startTurn', effect)
      if (world.startHook) await world.startHook(effect, world)
      if (world.turns.has(effect.wakeId)) return world.turns.get(effect.wakeId)
      const receipt = { turnId: `turn-${world.nextTurn++}` }
      world.turns.set(effect.wakeId, receipt)
      return receipt
    },
    async interruptTurn(effect) {
      record('interruptTurn', effect)
      if (world.interruptHook) await world.interruptHook(effect, world)
      if (world.interruptOutcome === 'not-interrupted') return { outcome: 'not-interrupted' }
      return {
        outcome: 'interrupted',
        ...(world.interruptSummary !== undefined ? { summary: world.interruptSummary } : {}),
      }
    },
  }
  return {
    world,
    host,
    calls(kind) {
      return world.calls.filter((call) => call.kind === kind)
    },
  }
}

export function createFaultyStorage(base = neoCommitLog) {
  const faults = []
  let ids = null
  const crash = () =>
    Object.assign(new Error('synthetic crash at durable boundary'), {
      code: 'SYNTHETIC_CRASH',
      publicMessage: 'synthetic crash at durable boundary',
    })
  const journalOf = (sessionId) => {
    if (!ids) return 'other'
    if (sessionId === ids.events) return 'events'
    if (sessionId === ids.dispatches) return 'dispatches'
    return 'other'
  }
  const rowMeta = (recordLike) => {
    const value = recordLike?.ops?.[0]?.patch?.value
    return {
      kind:
        value && typeof value === 'object' && !Array.isArray(value) && typeof value.kind === 'string'
          ? value.kind
          : 'event',
      dispatchId: typeof value?.dispatchId === 'string' ? value.dispatchId : undefined,
    }
  }
  const consume = (journal, phase, meta) => {
    const index = faults.findIndex(
      (fault) =>
        (fault.journal === 'any' || fault.journal === journal) &&
        fault.phase === phase &&
        (!fault.rowKind || fault.rowKind === 'any' || fault.rowKind === meta.kind) &&
        (!fault.dispatchId || fault.dispatchId === meta.dispatchId),
    )
    return index < 0 ? null : faults.splice(index, 1)[0]
  }
  const wrap = (log, journal) => {
    const wrapped = Object.create(log)
    wrapped.append = async (input) => {
      const preview =
        typeof input === 'function'
          ? input({ lastRecord: log.records().at(-1), entryCount: log.records().length - 1 })
          : input
      const beforeMeta =
        journal === 'events' ? { kind: 'event', dispatchId: undefined } : rowMeta({ ops: preview?.ops })
      const before = consume(journal, 'before', beforeMeta)
      if (before) throw before.error
      const saved = await log.append(input)
      const afterMeta = journal === 'events' ? { kind: 'event', dispatchId: undefined } : rowMeta(saved)
      const after = consume(journal, 'after', afterMeta)
      if (after) throw after.error
      return saved
    }
    return wrapped
  }
  return {
    ...base,
    ids(value) {
      ids = value
    },
    fail(fault) {
      faults.push({
        journal: 'any',
        phase: 'after',
        rowKind: 'any',
        error: crash(),
        ...fault,
      })
    },
    pending() {
      return faults.length
    },
    async openCommitLog(options, mode, ...rest) {
      const log = await base.openCommitLog(options, mode, ...rest)
      return wrap(log, journalOf(options.sessionId))
    },
    async createCommitLog(options, input, ...rest) {
      const log = await base.createCommitLog(options, input, ...rest)
      return wrap(log, journalOf(options.sessionId))
    },
  }
}

export async function createFixture(options = {}) {
  const directory = await mkdtemp(path.join(tmpdir(), 'neo-teammates-local-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const root = path.join(directory, 'teammates')
  const config = options.config ?? teammatesConfig()
  const ids = teammatesLedgerIds(SESSION, BIRTH)
  const storage = options.faulty === false ? neoCommitLog : createFaultyStorage(neoCommitLog)
  storage.ids?.(ids)
  const hostWorld = createWorld()
  const host = options.host ?? hostWorld.host
  const makeSupervisor = (overrides = {}) =>
    createTeammatesSupervisor({
      storage,
      root,
      sessionId: SESSION,
      birth: BIRTH,
      config,
      host,
      ...overrides,
    })
  let supervisor = makeSupervisor()
  const restart = (overrides = {}) => {
    supervisor = makeSupervisor(overrides)
    return supervisor
  }
  const ledger = (overrides = {}) =>
    createTeammatesLedger(storage, root, {
      sessionId: SESSION,
      birth: BIRTH,
      config,
      ...overrides,
    })
  return {
    directory,
    root,
    config,
    ids,
    storage,
    world: hostWorld.world,
    host,
    calls: hostWorld.calls,
    get supervisor() {
      return supervisor
    },
    makeSupervisor,
    restart,
    ledger,
  }
}
