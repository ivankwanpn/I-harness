import { describe, expect, it } from 'vitest'
import {
  TEAMMATES_PROTOCOL_VERSION,
  createTeammates,
  planTeammates,
  replayTeammates,
  transitionTeammates,
} from '@ih-neo/teammates'
import {
  ALL_CAPABILITIES,
  DEFAULT_LIMITS,
  HOST,
  assertDeepFrozen,
  createInitial,
  driver,
  rootActor,
} from './support.mjs'

function history(options = {}) {
  const h = driver(options)
  h.spawnLaunched('alpha', 'implementer', { brief: 'initial brief' })
  const alpha = h.member('alpha')
  const initialMail = h.state.messages.find((m) => m.to === alpha.id)
  h.startTurn(alpha.id, 'turn-alpha-1')
  h.ack(initialMail.id, alpha.id, 'input-alpha-0', 'turn-alpha-1')
  h.send('root', { kind: 'name', name: 'alpha' }, 'do the work', 'msg-work')
  h.ack('msg-work', alpha.id, 'input-alpha-1', 'turn-alpha-1')
  h.finishTurn(alpha.id, 'turn-alpha-1', 'turn-completed', 'work done')
  const completion = h.state.messages.find((m) => m.kind === 'completion')
  h.startTurn('root', 'turn-root-1')
  h.ack(completion.id, 'root', 'input-root-1', 'turn-root-1')
  h.spawn('beta', 'reviewer', { brief: 'review the result' })
  return h
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

describe('strict version-1 event replay', () => {
  it('rebuilds the exact frozen projection from persisted events and is deterministic', () => {
    const first = history()
    const second = history()
    expect(second.events).toEqual(first.events)
    expect(second.state).toEqual(first.state)
    const storedEvents = clone(first.events)
    const replayed = replayTeammates(first.initial, storedEvents)
    expect(replayed).toEqual(first.state)
    expect(replayed).not.toBe(first.state)
    expect(replayed.revision).toBe(first.events.length)
    expect(replayed.version).toBe(TEAMMATES_PROTOCOL_VERSION)
    assertDeepFrozen(replayed)
    assertDeepFrozen(replayed.members[0])
    assertDeepFrozen(replayed.messages[0])
    assertDeepFrozen(replayed.receipts[0])
    for (const event of first.events) assertDeepFrozen(event)
    assertDeepFrozen(planTeammates(replayed))
    expect(planTeammates(replayed)).toEqual(planTeammates(first.state))
    // Stored input is not mutated or frozen by replay.
    expect(Object.isFrozen(storedEvents)).toBe(false)
    expect(Object.isFrozen(storedEvents[0])).toBe(false)
    expect(storedEvents).toEqual(clone(first.events))
  })

  it('treats exact duplicates idempotently even when repeated or interspersed', () => {
    const h = history()
    const events = clone(h.events)
    expect(events.length).toBeGreaterThanOrEqual(8)
    expect(h.replay([...events, ...events])).toEqual(h.state)
    expect(h.replay([...events, events.at(-1), events.at(-1)])).toEqual(h.state)
    expect(
      h.replay([events[0], events[0], events[1], events[0], events[2], events[1], ...events.slice(2)]),
    ).toEqual(h.state)
    const repeatedBlock = [events[0], events[1], events[2], events[0], events[1], events[2], ...events.slice(3)]
    expect(h.replay(repeatedBlock)).toEqual(h.state)

    // JSON object key order does not change event identity.
    const reversedFirst = Object.fromEntries(Object.entries(events[0]).reverse())
    reversedFirst.command = Object.fromEntries(Object.entries(events[0].command).reverse())
    expect(h.replay([reversedFirst, ...events.slice(1)])).toEqual(h.state)
    const reversedSecond = Object.fromEntries(Object.entries(events[1]).reverse())
    expect(h.replay([events[0], reversedSecond, ...events.slice(1)])).toEqual(h.state)
    expect(h.state.revision).toBe(events.length)
  })

  it('rejects unknown versions, mixed teams, malformed envelopes and non-contiguous sequences', () => {
    const h = history()
    const events = clone(h.events)
    const badList = [
      // unknown protocol version
      [{ ...events[0], version: 2 }, ...events.slice(1)],
      // mixed teams
      [events[0], { ...events[1], teamId: 'team-2' }, ...events.slice(2)],
      // missing / extra fields
      [{ ...events[0], extra: true }, ...events.slice(1)],
      [Object.fromEntries(Object.entries(events[0]).filter(([key]) => key !== 'actor')), ...events.slice(1)],
      // seq must equal revision and both are contiguous from 1
      [{ ...events[0], seq: 0, revision: 0 }, ...events.slice(1)],
      [{ ...events[0], seq: 2 }, ...events.slice(1)],
      [{ ...events[0], revision: 2 }, ...events.slice(1)],
      [events[0], events[2], ...events.slice(2)],
      [events[0], events[2], events[1], ...events.slice(3)],
      // missing leading event
      events.slice(1),
      // dropped middle event
      [events[0], ...events.slice(2)],
      // NaN/non-numeric seq
      [{ ...events[0], seq: '1' }, ...events.slice(1)],
    ]
    for (const bad of badList) {
      expect(() => replayTeammates(h.initial, bad)).toThrow(TypeError)
    }
    expect(() => replayTeammates(h.initial, null)).toThrow(TypeError)
    expect(() => replayTeammates(h.initial, {})).toThrow(TypeError)
    expect(() => replayTeammates(h.state, events)).toThrow(TypeError)
    expect(() => replayTeammates(clone(h.initial), events)).toThrow(TypeError)
  })

  it('rejects conflicting reuse of a sequence and malformed or unauthorized commands', () => {
    const h = history()
    const events = clone(h.events)
    const spawnEvent = events[0]
    const launchEvent = events[1]

    const conflicts = [
      [spawnEvent, { ...spawnEvent, seq: 2, revision: 2 }],
      [spawnEvent, launchEvent, { ...launchEvent, command: { ...launchEvent.command, sessionId: 'other-session' } }],
      [spawnEvent, launchEvent, { ...launchEvent, actor: { kind: 'member', id: 'root' } }],
      [spawnEvent, launchEvent, { ...launchEvent, revision: 3 }],
      [spawnEvent, launchEvent, launchEvent, { ...launchEvent, seq: 2, revision: 2, command: { ...launchEvent.command, sessionId: 'changed' } }],
      // seq less than current but not matching the applied event at that index
      [...events.slice(0, 3), { ...events[0], seq: 2, revision: 2 }],
    ]
    for (const bad of conflicts) {
      expect(() => replayTeammates(h.initial, bad)).toThrow(TypeError)
    }

    const badCommands = [
      // Extra model-supplied authority fields are not part of the protocol shape.
      [spawnEvent, { ...launchEvent, command: { ...launchEvent.command, actor: { kind: 'host' } } }],
      // Stale expectedRevision embedded in history.
      [{ ...spawnEvent, command: { ...spawnEvent.command, expectedRevision: 1 } }],
      // Spawn role text cannot escalate to coordinator.
      [{ ...spawnEvent, command: { ...spawnEvent.command, role: 'coordinator' } }, launchEvent],
      // Member actor cannot issue a host fact.
      [spawnEvent, { ...launchEvent, actor: { kind: 'member', id: 'root' } }],
      // Host actor cannot send.
      [
        spawnEvent,
        launchEvent,
        {
          version: 1,
          teamId: 'team-1',
          seq: 3,
          revision: 3,
          actor: { kind: 'host' },
          command: { type: 'send', expectedRevision: 2, messageId: 'm', target: { kind: 'name', name: 'lead' }, body: 'x' },
        },
      ],
      // Wrong operation correlation at replay time.
      [
        spawnEvent,
        { ...launchEvent, command: { ...launchEvent.command, operationId: 'wrong-op' } },
      ],
      // Unknown command type.
      [
        {
          version: 1,
          teamId: 'team-1',
          seq: 1,
          revision: 1,
          actor: { kind: 'host' },
          command: { type: 'no-such-command', expectedRevision: 0 },
        },
      ],
    ]
    for (const bad of badCommands) {
      expect(() => replayTeammates(h.initial, bad)).toThrow(TypeError)
    }
  })

  it('replays using the supplied initial limits and policy; a mismatched initial projection fails', () => {
    const h = driver({ limits: { ...DEFAULT_LIMITS, maxMessageChars: 64 } })
    h.spawnLaunched('alpha', 'implementer')
    h.send('root', { kind: 'name', name: 'alpha' }, 'x'.repeat(40), 'long-message')
    const events = clone(h.events)
    expect(() => replayTeammates(h.initial, events)).not.toThrow()

    const narrow = createTeammates({
      teamId: 'team-1',
      rootId: 'root',
      rootSessionId: 'session-root',
      rootAuthorizedCapabilities: ALL_CAPABILITIES,
      availableCapabilities: ALL_CAPABILITIES,
      limits: { ...DEFAULT_LIMITS, maxMessageChars: 32 },
    })
    expect(() => replayTeammates(narrow, events)).toThrow(TypeError)
    expect(h.state.messages.find((m) => m.id === 'long-message').body).toHaveLength(40)
  })

  it('never invokes getters, rejects proxies, and never mutates state on failed replay', () => {
    const h = history()
    const before = h.state
    const events = clone(h.events)
    let touched = false
    const getterEvent = { ...events[0] }
    Object.defineProperty(getterEvent, 'command', {
      enumerable: true,
      get() {
        touched = true
        throw new Error('getter must not run')
      },
    })
    expect(() => replayTeammates(h.initial, [getterEvent])).toThrow(TypeError)
    expect(touched).toBe(false)

    const proxyEvent = new Proxy(events[0], {})
    expect(() => replayTeammates(h.initial, [{ ...proxyEvent }])).not.toThrow()
    expect(() => replayTeammates(h.initial, [proxyEvent])).toThrow(TypeError)

    let proxyTouched = false
    const evilCommand = new Proxy(events[0].command, {
      get() {
        proxyTouched = true
        return 'x'
      },
    })
    expect(() => replayTeammates(h.initial, [{ ...events[0], command: evilCommand }])).toThrow(TypeError)
    expect(proxyTouched).toBe(false)
    expect(h.state).toBe(before)
    expect(h.reopen()).toEqual(h.state)

    // Command transitions also reject invalid actors/commands without invoking getters.
    const getterCommand = { ...events[0].command }
    Object.defineProperty(getterCommand, 'operationId', {
      enumerable: true,
      get() {
        touched = true
        throw new Error('getter must not run')
      },
    })
    const rejected = transitionTeammates(createInitial(), rootActor, getterCommand)
    expect(rejected).toMatchObject({ kind: 'rejected', code: 'invalid-command' })
    expect(touched).toBe(false)
    expect(transitionTeammates(createInitial(), HOST, { type: 'send', expectedRevision: 0 })).toMatchObject({
      kind: 'rejected',
      code: 'invalid-command',
    })
  })
})
