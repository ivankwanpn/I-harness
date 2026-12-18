import { expect } from 'vitest'
import {
  TEAMMATE_CAPABILITIES,
  createTeammates,
  planTeammates,
  replayTeammates,
  transitionTeammates,
} from '@ih-neo/teammates'

export const ALL_CAPABILITIES = [...TEAMMATE_CAPABILITIES]
export const HOST = { kind: 'host' }
export const rootActor = { kind: 'member', id: 'root' }
export const memberActor = (id) => ({ kind: 'member', id })

export const DEFAULT_LIMITS = {
  maxMembers: 6,
  maxNameChars: 16,
  maxDescriptionChars: 80,
  maxBriefChars: 120,
  maxMessageChars: 64,
  maxSummaryChars: 40,
}

export const DEFAULT_OPTIONS = {
  teamId: 'team-1',
  rootId: 'root',
  rootSessionId: 'session-root',
  rootAuthorizedCapabilities: ALL_CAPABILITIES,
  availableCapabilities: ALL_CAPABILITIES,
  limits: DEFAULT_LIMITS,
}

export function createInitial(overrides = {}) {
  return createTeammates({ ...DEFAULT_OPTIONS, ...overrides })
}

export function driver(overrides = {}) {
  const initial = createInitial(overrides)
  let state = initial
  const events = []

  function apply(actor, fields, revision = state.revision) {
    const command = { ...fields, expectedRevision: revision }
    const before = state
    const result = transitionTeammates(state, actor, command)
    expect(result.kind, JSON.stringify(result)).toBe('applied')
    expect(result.event.version).toBe(1)
    expect(result.event.teamId).toBe(state.teamId)
    expect(result.event.seq).toBe(before.revision + 1)
    expect(result.event.revision).toBe(before.revision + 1)
    expect(result.event.actor).toEqual(actor)
    expect(result.event.command.type).toBe(command.type)
    expect(result.event.command.expectedRevision).toBe(revision)
    expect(result.effects).toEqual(planTeammates(result.state))
    events.push(result.event)
    state = result.state
    return result
  }

  function reject(actor, fields, code, revision = state.revision) {
    const command = { ...fields, expectedRevision: revision }
    const before = state
    const result = transitionTeammates(before, actor, command)
    expect(result.kind, JSON.stringify(result)).toBe('rejected')
    if (code !== undefined) expect(result.code, JSON.stringify(result)).toBe(code)
    expect(state).toBe(before)
    return result
  }

  function replay(extraEvents = events) {
    return replayTeammates(initial, JSON.parse(JSON.stringify(extraEvents)))
  }

  function reopen() {
    state = replay()
    return state
  }

  function member(nameOrId) {
    return (
      state.members.find((item) => item.status !== 'dead' && (item.id === nameOrId || item.name === nameOrId)) ??
      state.members.find((item) => item.id === nameOrId || item.name === nameOrId)
    )
  }

  function spawn(name, role = 'implementer', extra = {}) {
    const fields = {
      type: 'spawn',
      operationId: `op-${name}-${extra.spawnNumber ?? 1}`,
      name,
      role,
      description: `${role} ${name}`,
      kind: 'fresh',
      ...extra,
    }
    delete fields.spawnNumber
    return apply(rootActor, fields)
  }

  function launch(nameOrId, sessionId, operationId) {
    const target = member(nameOrId)
    if (!target) throw new Error(`No member ${nameOrId}`)
    return apply(HOST, {
      type: 'member-launched',
      operationId: operationId ?? target.spawnOperationId,
      memberId: target.id,
      sessionId,
    })
  }

  function spawnLaunched(name, role = 'implementer', extra = {}) {
    const spawned = spawn(name, role, extra)
    const created = spawned.state.members.find((item) => item.name === name)
    const sessionId = extra.sessionId ?? `session-${name}-${extra.spawnNumber ?? 1}`
    const launched = launch(created.id, sessionId)
    return { ...launched, member: launched.state.members.find((item) => item.id === created.id) }
  }

  function startTurn(nameOrId, turnId) {
    const target = member(nameOrId)
    if (!target) throw new Error(`No member ${nameOrId}`)
    return apply(HOST, { type: 'turn-started', memberId: target.id, turnId })
  }

  function finishTurn(nameOrId, turnId, type = 'turn-completed', summary) {
    const target = member(nameOrId)
    if (!target) throw new Error(`No member ${nameOrId}`)
    return apply(HOST, {
      type,
      memberId: target.id,
      turnId,
      ...(summary !== undefined ? { summary } : {}),
    })
  }

  function send(actorId, target, body, messageId) {
    const fields = {
      type: 'send',
      messageId: messageId ?? `msg-${actorId}-${state.messages.length + 1}`,
      target,
      body,
    }
    return apply(memberActor(actorId), fields)
  }

  function ack(messageId, nameOrId, inputId, turnId) {
    const target = member(nameOrId)
    if (!target) throw new Error(`No member ${nameOrId}`)
    return apply(HOST, {
      type: 'message-acked',
      messageId,
      memberId: target.id,
      inputId,
      ...(turnId !== undefined ? { turnId } : {}),
    })
  }

  return {
    get initial() {
      return initial
    },
    get state() {
      return state
    },
    get events() {
      return events
    },
    apply,
    reject,
    replay,
    reopen,
    member,
    spawn,
    launch,
    spawnLaunched,
    startTurn,
    finishTurn,
    send,
    ack,
  }
}

export function effectsOf(resultOrState, type) {
  const effects = Array.isArray(resultOrState)
    ? resultOrState
    : 'effects' in resultOrState
      ? resultOrState.effects
      : planTeammates(resultOrState)
  return effects.filter((effect) => effect.type === type)
}

export function messageById(state, id) {
  return state.messages.find((message) => message.id === id)
}

export function assertDeepFrozen(value, seen = new Set()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return
  seen.add(value)
  expect(Object.isFrozen(value), 'expected frozen object').toBe(true)
  for (const key of Reflect.ownKeys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor && Object.hasOwn(descriptor, 'value')) assertDeepFrozen(descriptor.value, seen)
  }
}
