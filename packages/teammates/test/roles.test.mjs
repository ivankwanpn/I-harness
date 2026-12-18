import { describe, expect, it } from 'vitest'
import {
  CHILD_TEAMMATE_ROLES,
  ROOT_NAME,
  ROOT_ROLE,
  TEAMMATE_CAPABILITIES,
  TEAMMATE_ROLES,
  TEAMMATE_ROLE_CATALOG,
  createTeammates,
  deriveCapabilities,
  effectiveCapabilities,
  transitionTeammates,
} from '@ih-neo/teammates'

const ALL = [...TEAMMATE_CAPABILITIES]

describe('trusted role ceilings', () => {
  it('exports one frozen coordinator and exactly five spawnable child roles', () => {
    expect(ROOT_NAME).toBe('lead')
    expect(ROOT_ROLE).toBe('coordinator')
    expect(CHILD_TEAMMATE_ROLES).toEqual([
      'architect',
      'implementer',
      'test_engineer',
      'reviewer',
      'diagnostician',
    ])
    expect(TEAMMATE_ROLES).toEqual(['coordinator', ...CHILD_TEAMMATE_ROLES])
    expect(Object.isFrozen(TEAMMATE_CAPABILITIES)).toBe(true)
    expect(Object.isFrozen(TEAMMATE_ROLE_CATALOG)).toBe(true)
    for (const role of TEAMMATE_ROLES) {
      const definition = TEAMMATE_ROLE_CATALOG[role]
      expect(definition.role).toBe(role)
      expect(Object.isFrozen(definition)).toBe(true)
      expect(Object.isFrozen(definition.allowlist)).toBe(true)
      expect(definition.spawnable).toBe(role !== 'coordinator')
    }
    expect(TEAMMATE_ROLE_CATALOG.coordinator.allowlist).toEqual(ALL)
    expect(TEAMMATE_ROLE_CATALOG.architect.allowlist).toEqual(['read', 'search'])
    expect(TEAMMATE_ROLE_CATALOG.reviewer.allowlist).toEqual(['read', 'search'])
    expect(TEAMMATE_ROLE_CATALOG.implementer.allowlist).toEqual([
      'read',
      'search',
      'edit',
      'testExecute',
      'command',
    ])
    expect(TEAMMATE_ROLE_CATALOG.test_engineer.allowlist).toEqual([
      'read',
      'search',
      'testExecute',
    ])
    expect(TEAMMATE_ROLE_CATALOG.diagnostician.allowlist).toEqual([
      'read',
      'search',
      'testExecute',
    ])
    // Delegate/interrupt are coordinator ceilings only. No child gets them by default.
    for (const role of CHILD_TEAMMATE_ROLES) {
      expect(TEAMMATE_ROLE_CATALOG[role].allowlist).not.toContain('delegate')
      expect(TEAMMATE_ROLE_CATALOG[role].allowlist).not.toContain('interrupt')
    }
  })

  it('derives only the three-way intersection in canonical order', () => {
    const all = deriveCapabilities({ role: 'implementer', rootAuthorized: ALL, available: ALL })
    expect(all).toEqual(['read', 'search', 'edit', 'testExecute', 'command'])
    expect(Object.isFrozen(all)).toBe(true)

    expect(
      deriveCapabilities({
        role: 'implementer',
        rootAuthorized: ['command', 'read', 'testExecute', 'delegate'],
        available: ['read', 'testExecute', 'edit'],
      }),
    ).toEqual(['read', 'testExecute'])

    expect(
      deriveCapabilities({
        role: 'architect',
        rootAuthorized: ALL,
        available: ALL,
      }),
    ).toEqual(['read', 'search'])

    expect(
      deriveCapabilities({
        role: 'coordinator',
        rootAuthorized: ['read', 'delegate', 'interrupt', 'edit'],
        available: ['interrupt', 'read', 'delegate'],
      }),
    ).toEqual(['read', 'delegate', 'interrupt'])

    expect(
      deriveCapabilities({ role: 'reviewer', rootAuthorized: ['edit', 'command'], available: ALL }),
    ).toEqual([])
    expect(deriveCapabilities({ role: 'implementer', rootAuthorized: [], available: ALL })).toEqual([])
    expect(deriveCapabilities({ role: 'implementer', rootAuthorized: ALL, available: [] })).toEqual([])
  })

  it('never elevates from role text, names, prototype keys or unknown capability strings', () => {
    for (const role of [
      'lead',
      'root',
      'admin',
      'implementer ',
      'Implementer',
      '__proto__',
      'constructor',
      'toString',
      'hasOwnProperty',
      '',
      null,
      undefined,
      7,
      { role: 'coordinator' },
      ['coordinator'],
    ]) {
      expect(deriveCapabilities({ role, rootAuthorized: ALL, available: ALL })).toEqual([])
    }
    const unknownCapabilities = deriveCapabilities({
      role: 'implementer',
      rootAuthorized: ['read', 'sudo', 'edit', null, 3, 'delegate', 'READ'],
      available: ['read', 'sudo', 'edit', 'command', undefined],
    })
    expect(unknownCapabilities).toEqual(['read', 'edit'])
    expect(deriveCapabilities({ role: 'implementer', rootAuthorized: ALL, available: ALL })).not.toContain(
      'delegate',
    )
    expect(() => deriveCapabilities({ role: 'implementer', rootAuthorized: 'read', available: ALL })).toThrow(
      TypeError,
    )
    expect(() => deriveCapabilities({ role: 'implementer', rootAuthorized: ALL, available: null })).toThrow(
      TypeError,
    )
  })

  it('binds state policy as fail-closed ceilings for each non-dead member', () => {
    const initial = createTeammates({
      teamId: 'team-caps',
      rootId: 'root',
      rootSessionId: 'root-session',
      rootAuthorizedCapabilities: ['read', 'search', 'edit', 'command', 'delegate', 'interrupt'],
      availableCapabilities: ALL,
      limits: { maxMessageChars: 64 },
    })
    expect(effectiveCapabilities(initial, 'root')).toEqual([
      'read',
      'search',
      'edit',
      'command',
      'delegate',
      'interrupt',
    ])
    expect(Object.isFrozen(effectiveCapabilities(initial, 'root'))).toBe(true)
    const actor = { kind: 'member', id: 'root' }
    let state = initial
    const apply = (command) => {
      const result = transitionTeammates(state, actor, { ...command, expectedRevision: state.revision })
      expect(result.kind).toBe('applied')
      state = result.state
      return result
    }
    const spawned = apply({
      type: 'spawn',
      operationId: 'op-reviewer',
      name: 'checker',
      role: 'reviewer',
      description: 'Review changes',
      kind: 'fresh',
    })
    const reviewer = spawned.state.members.find((member) => member.name === 'checker')
    expect(effectiveCapabilities(state, reviewer.id)).toEqual(['read', 'search'])
    const launched = transitionTeammates(state, { kind: 'host' }, {
      type: 'member-launched',
      expectedRevision: state.revision,
      operationId: 'op-reviewer',
      memberId: reviewer.id,
      sessionId: 'session-reviewer',
    })
    expect(launched.kind).toBe('applied')
    state = launched.state
    const engineer = apply({
      type: 'spawn',
      operationId: 'op-engineer',
      name: 'engineer',
      role: 'implementer',
      description: 'Implement changes',
      kind: 'fresh',
    }).state.members.find((member) => member.name === 'engineer')
    // The root ceiling omits testExecute, so even an available allowed capability is not effective.
    expect(effectiveCapabilities(state, engineer.id)).toEqual(['read', 'search', 'edit', 'command'])
    expect(effectiveCapabilities(state, 'unknown-member')).toEqual([])

    const disposed = transitionTeammates(state, { kind: 'host' }, {
      type: 'dispose',
      expectedRevision: state.revision,
      memberId: reviewer.id,
    })
    expect(disposed.kind).toBe('applied')
    expect(effectiveCapabilities(disposed.state, reviewer.id)).toEqual([])
  })

  it('defaults to zero authorized and zero available capabilities; options reject unknown capabilities', () => {
    const initial = createTeammates({ teamId: 't', rootId: 'r', rootSessionId: 's' })
    expect(initial.policy.rootAuthorizedCapabilities).toEqual([])
    expect(initial.policy.availableCapabilities).toEqual([])
    expect(effectiveCapabilities(initial, 'r')).toEqual([])
    expect(() =>
      createTeammates({
        teamId: 't',
        rootId: 'r',
        rootSessionId: 's',
        rootAuthorizedCapabilities: ['sudo'],
      }),
    ).toThrow(TypeError)
    expect(() =>
      createTeammates({
        teamId: 't',
        rootId: 'r',
        rootSessionId: 's',
        availableCapabilities: ['edit', 'edit', 3],
      }),
    ).toThrow(TypeError)
  })

  it('keeps Desktop-like concrete availability truthful for every role and never grants test_engineer edit', () => {
    // Desktop currently wires only read/search/edit; abstract test/command/coordination
    // ceilings are not effective until an actual host mapping exists.
    const desktop = {
      rootAuthorized: ['read', 'search', 'edit'],
      available: ['read', 'search', 'edit'],
    }
    const effective = Object.fromEntries(
      TEAMMATE_ROLES.map((role) => [role, deriveCapabilities({ role, ...desktop })]),
    )
    expect(effective).toEqual({
      coordinator: ['read', 'search', 'edit'],
      architect: ['read', 'search'],
      implementer: ['read', 'search', 'edit'],
      test_engineer: ['read', 'search'],
      reviewer: ['read', 'search'],
      diagnostician: ['read', 'search'],
    })
    for (const role of TEAMMATE_ROLES) {
      expect(effective[role]).not.toContain('testExecute')
      expect(effective[role]).not.toContain('command')
      expect(effective[role]).not.toContain('delegate')
      expect(effective[role]).not.toContain('interrupt')
    }
    // Even when the root authorizes edit and testExecute, the test engineer ceiling
    // forbids edit and the reviewer/architect stay read-only.
    expect(
      deriveCapabilities({ role: 'test_engineer', rootAuthorized: ALL, available: ALL }),
    ).toEqual(['read', 'search', 'testExecute'])
    expect(
      deriveCapabilities({ role: 'test_engineer', rootAuthorized: ['edit', 'command'], available: ALL }),
    ).toEqual([])
    expect(
      deriveCapabilities({ role: 'reviewer', rootAuthorized: ['read', 'search', 'edit'], available: ALL }),
    ).toEqual(['read', 'search'])
    expect(
      deriveCapabilities({ role: 'architect', rootAuthorized: ['read', 'search', 'edit'], available: ALL }),
    ).toEqual(['read', 'search'])
    // Implementer edit requires root authorization and availability; when either is
    // absent, the effective capability set has no edit.
    expect(deriveCapabilities({ role: 'implementer', ...desktop })).toEqual(['read', 'search', 'edit'])
    expect(
      deriveCapabilities({ role: 'implementer', rootAuthorized: ['read', 'search'], available: ['read', 'search', 'edit'] }),
    ).toEqual(['read', 'search'])
    expect(
      deriveCapabilities({ role: 'implementer', rootAuthorized: ['read', 'search', 'edit'], available: ['read', 'search'] }),
    ).toEqual(['read', 'search'])
    // A future concrete test/command provider is still bounded by the role ceiling.
    expect(
      deriveCapabilities({ role: 'implementer', rootAuthorized: ALL, available: [...ALL] }),
    ).toEqual(['read', 'search', 'edit', 'testExecute', 'command'])
    expect(
      deriveCapabilities({ role: 'test_engineer', rootAuthorized: ALL, available: [...ALL] }),
    ).toEqual(['read', 'search', 'testExecute'])
    expect(
      deriveCapabilities({ role: 'diagnostician', rootAuthorized: ALL, available: [...ALL] }),
    ).toEqual(['read', 'search', 'testExecute'])
  })
})
