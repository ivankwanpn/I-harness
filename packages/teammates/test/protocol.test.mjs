import { describe, expect, it } from 'vitest'
import {
  ROOT_NAME,
  TEAMMATES_DEFAULT_LIMITS,
  createTeammates,
  effectiveCapabilities,
  getAncestors,
  getDescendants,
  getMember,
  isAncestor,
  pendingMessages,
  planTeammates,
  resolveMember,
  teammateCapacity,
  transitionTeammates,
  waitMessages,
} from '@ih-neo/teammates'
import {
  ALL_CAPABILITIES,
  DEFAULT_LIMITS,
  DEFAULT_OPTIONS,
  HOST,
  assertDeepFrozen,
  createInitial,
  driver,
  effectsOf,
  memberActor,
  messageById,
  rootActor,
} from './support.mjs'

const byName = { kind: 'name', name: 'alpha' }

describe('spawn acceptance, launch and initial brief', () => {
  it('persists acceptance before dispatch and only acknowledges mail from a committed target input id', () => {
    const h = driver()
    const initial = h.state
    expect(initial.version).toBe(1)
    expect(initial.revision).toBe(0)
    expect(initial.members).toHaveLength(1)
    expect(initial.members[0]).toMatchObject({
      id: 'root',
      name: ROOT_NAME,
      role: 'coordinator',
      parentId: null,
      depth: 0,
      sessionId: 'session-root',
      status: 'idle',
      activeTurnId: null,
      wakeId: null,
    })
    expect(planTeammates(initial)).toEqual([])
    assertDeepFrozen(initial)

    const spawned = h.spawn('worker-a', 'implementer', {
      brief: 'Inspect the repository and report.',
      description: '  Implements the requested slice.  ',
    })
    const child = h.member('worker-a')
    expect(spawned.event.command.description).toBe('Implements the requested slice.')
    expect(child).toMatchObject({
      name: 'worker-a',
      role: 'implementer',
      parentId: 'root',
      depth: 1,
      description: 'Implements the requested slice.',
      brief: 'Inspect the repository and report.',
      spawnOperationId: 'op-worker-a-1',
      sessionId: null,
      status: 'accepted',
      activeTurnId: null,
      wakeId: null,
    })
    expect(child.id).toMatch(/^~tm-m-/)
    expect(child.id).not.toBe('worker-a')
    expect(h.member('root').id).toBe('root')
    expect(isAncestor(h.state, 'root', child.id)).toBe(true)
    expect(isAncestor(h.state, child.id, 'root')).toBe(false)
    expect(getAncestors(h.state, child.id).map((m) => m.id)).toEqual(['root'])
    expect(getDescendants(h.state, 'root').map((m) => m.id)).toEqual([child.id])

    const initialMail = h.state.messages[0]
    expect(initialMail).toMatchObject({
      kind: 'initial',
      from: 'root',
      to: child.id,
      body: 'Inspect the repository and report.',
      status: 'pending',
      delivery: null,
      completion: null,
    })
    expect(initialMail.id).toMatch(/^~tm-i-/)
    expect(effectsOf(spawned, 'launch-member')).toEqual([
      {
        type: 'launch-member',
        operationId: 'op-worker-a-1',
        memberId: child.id,
        name: 'worker-a',
        role: 'implementer',
        description: 'Implements the requested slice.',
        brief: 'Inspect the repository and report.',
        kind: 'fresh',
      },
    ])
    expect(effectsOf(spawned, 'deliver-message')).toEqual([])
    expect(effectsOf(spawned, 'start-turn')).toEqual([])
    expect(pendingMessages(h.state, child.id)).toEqual([initialMail])
    expect(waitMessages(h.state, memberActor(child.id))).toEqual([initialMail])
    expect(h.reopen()).toEqual(h.state)
    assertDeepFrozen(h.state)
    assertDeepFrozen(spawned.event)

    const launched = h.launch(child.id, 'session-a')
    const activeChild = h.member('worker-a')
    expect(activeChild).toMatchObject({
      sessionId: 'session-a',
      status: 'idle',
      activeTurnId: null,
    })
    expect(activeChild.wakeId).toMatch(/^~tm-w-/)
    expect(effectsOf(launched, 'deliver-message')).toEqual([
      {
        type: 'deliver-message',
        deliveryKey: `~tm-deliver:${initialMail.id}`,
        messageId: initialMail.id,
        kind: 'initial',
        fromMemberId: 'root',
        toMemberId: child.id,
        sessionId: 'session-a',
        body: 'Inspect the repository and report.',
        resume: false,
      },
    ])
    expect(effectsOf(launched, 'start-turn')).toEqual([
      {
        type: 'start-turn',
        wakeId: activeChild.wakeId,
        memberId: child.id,
        sessionId: 'session-a',
        resume: false,
        pendingMessageIds: [initialMail.id],
      },
    ])

    const started = h.startTurn(child.id, 'turn-a-1')
    expect(h.member('worker-a')).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-a-1',
      wakeId: null,
    })
    // Delivery is still outstanding until the target input id is committed, but no extra turn may start.
    expect(effectsOf(started, 'deliver-message')).toHaveLength(1)
    expect(effectsOf(started, 'start-turn')).toEqual([])
    expect(messageById(h.state, initialMail.id).status).toBe('pending')
    expect(waitMessages(h.state, memberActor(child.id))).toHaveLength(1)

    const acked = h.ack(initialMail.id, child.id, 'input-a-1', 'turn-a-1')
    expect(messageById(acked.state, initialMail.id)).toMatchObject({
      status: 'acknowledged',
      delivery: { inputId: 'input-a-1', turnId: 'turn-a-1' },
    })
    expect(effectsOf(acked, 'deliver-message')).toEqual([])
    expect(effectsOf(acked, 'start-turn')).toEqual([])
    expect(waitMessages(acked.state, memberActor(child.id))).toEqual([])
    expect(pendingMessages(acked.state, child.id)).toEqual([])

    const done = h.finishTurn(child.id, 'turn-a-1', 'turn-completed', 'All checks pass.')
    expect(h.member('worker-a')).toMatchObject({
      status: 'idle',
      activeTurnId: null,
      wakeId: null,
    })
    const completions = h.state.messages.filter((message) => message.kind === 'completion')
    expect(completions).toHaveLength(1)
    const completion = completions[0]
    expect(completion).toMatchObject({
      id: expect.stringMatching(/^~tm-c-/),
      from: child.id,
      to: 'root',
      body: 'All checks pass.',
      status: 'pending',
      delivery: null,
      completion: { outcome: 'completed', summary: 'All checks pass.' },
    })
    expect(done.state.receipts).toEqual([
      { memberId: child.id, turnId: 'turn-a-1', status: 'completed', summary: 'All checks pass.' },
    ])
    expect(h.member('root').wakeId).toMatch(/^~tm-w-/)
    expect(effectsOf(done, 'deliver-message')).toEqual([
      expect.objectContaining({
        messageId: completion.id,
        kind: 'completion',
        fromMemberId: child.id,
        toMemberId: 'root',
        sessionId: 'session-root',
        body: 'All checks pass.',
        resume: false,
      }),
    ])
    expect(effectsOf(done, 'start-turn')).toEqual([
      expect.objectContaining({
        memberId: 'root',
        sessionId: 'session-root',
        resume: false,
        pendingMessageIds: [completion.id],
      }),
    ])

    const rootStarted = h.startTurn('root', 'turn-root-1')
    expect(effectsOf(rootStarted, 'deliver-message')).toHaveLength(1)
    expect(effectsOf(rootStarted, 'start-turn')).toEqual([])
    const rootAcked = h.ack(completion.id, 'root', 'input-root-1', 'turn-root-1')
    expect(effectsOf(rootAcked, 'deliver-message')).toEqual([])
    expect(effectsOf(rootAcked, 'start-turn')).toEqual([])

    // A duplicate terminal fact cannot generate a second notification.
    h.reject(HOST, { type: 'turn-completed', memberId: child.id, turnId: 'turn-a-1' }, 'turn-not-active')
    expect(h.state.messages.filter((message) => message.kind === 'completion')).toHaveLength(1)
    expect(h.reopen()).toEqual(h.state)
  })

  it('starts a turn packed with pending ids even after all inputs were acknowledged before turn-started', () => {
    const h = driver()
    h.spawn('alpha', 'implementer', { brief: 'initial brief' })
    h.launch('alpha', 'session-alpha')
    const initialMail = h.state.messages[0]
    const afterAck = h.ack(initialMail.id, 'alpha', 'input-early', 'turn-alpha-1')
    // Acking does not consume the durable wake request.
    expect(h.member('alpha').status).toBe('idle')
    expect(h.member('alpha').wakeId).toMatch(/^~tm-w-/)
    expect(effectsOf(afterAck, 'deliver-message')).toEqual([])
    expect(effectsOf(afterAck, 'start-turn')).toEqual([
      expect.objectContaining({
        memberId: h.member('alpha').id,
        pendingMessageIds: [],
      }),
    ])
    const started = h.startTurn('alpha', 'turn-alpha-1')
    expect(effectsOf(started, 'start-turn')).toEqual([])
    expect(effectsOf(started, 'deliver-message')).toEqual([])
    expect(h.member('alpha').status).toBe('running')
  })
})

describe('spawn policy, capacity, names, roles and bounds', () => {
  it('charges a child across admission, queued mail and interruption until its last turn settles', () => {
    const h = driver({ limits: { ...DEFAULT_LIMITS, maxMembers: 1 } })
    const usage = () => teammateCapacity(h.state)
    h.startTurn('root', 'parent')
    expect(usage()).toEqual({ active: 0, limit: 1 })
    h.spawnLaunched('idle', 'reviewer')
    h.apply(HOST, { type: 'member-offline', memberId: h.member('idle').id })
    h.spawn('alpha', 'reviewer', { brief: 'Inspect.' })
    expect(usage().active).toBe(1)
    h.launch('alpha', 'session-alpha')
    const alpha = h.member('alpha')
    expect(alpha.status).toBe('idle')
    expect(usage().active).toBe(1)
    const wake = { type: 'send', target: { kind: 'name', name: 'idle' }, messageId: 'wake', body: 'Inspect.' }
    h.reject(rootActor, wake, 'capacity')
    h.reject(HOST, { type: 'turn-started', memberId: h.member('idle').id, turnId: 'other' }, 'capacity')
    h.startTurn(alpha.id, 'first')
    h.ack(h.state.messages[0].id, alpha.id, 'first-input', 'first')
    h.send('root', byName, 'Follow up.', 'followup')
    h.apply(rootActor, { type: 'interrupt', target: byName, requestId: 'stop' })
    h.reject(rootActor, wake, 'capacity')
    h.apply(HOST, { type: 'interrupt-result', requestId: 'stop', outcome: 'interrupted' })
    expect(usage().active).toBe(1)
    h.reject(rootActor, wake, 'capacity')
    h.startTurn('alpha', 'again')
    h.ack('followup', alpha.id, 'next-input', 'again')
    h.finishTurn('alpha', 'again', 'turn-stopped')
    expect(usage().active).toBe(0)
    h.apply(rootActor, wake)
    expect(usage().active).toBe(1)
    expect(h.replay()).toEqual(h.state)
  })

  it('retains an uncertain slot until operator disposition without ever reactivating that child', () => {
    const h = driver({ limits: { ...DEFAULT_LIMITS, maxMembers: 1 } })
    const { member } = h.spawnLaunched('alpha')
    h.startTurn('alpha', 'first')
    h.apply(HOST, { type: 'recover-quarantine', memberId: member.id, code: 'orphan-running' })
    expect(teammateCapacity(h.state).active).toBe(1)
    h.apply(HOST, { type: 'operator-abandon-quarantine', memberId: member.id, code: 'orphan-running',
      turnId: 'first', operatorId: 'operator', reason: 'Checked the original work.' })
    expect(teammateCapacity(h.state).active).toBe(0)
    h.spawn('beta')
    h.reject(rootActor, { type: 'send', target: byName, messageId: 'late', body: 'Run again' }, 'target-quarantined')
    h.finishTurn('alpha', 'first')
    expect(teammateCapacity(h.state).active).toBe(1)
    expect(h.replay()).toEqual(h.state)
  })

  it('rejects malformed, reserved, role-escalating and over-bound spawns without changing state', () => {
    const limits = {
      ...DEFAULT_LIMITS,
      maxMembers: 3,
      maxNameChars: 8,
      maxDescriptionChars: 24,
      maxBriefChars: 20,
      maxMessageChars: 40,
      maxSummaryChars: 12,
    }
    const h = driver({ limits })
    const base = {
      type: 'spawn',
      operationId: 'op-invalid',
      name: 'valid',
      role: 'implementer',
      description: 'work',
      kind: 'fresh',
    }
    for (const role of ['coordinator', 'lead', 'root', 'admin', 'implementer ', 'Implementer', '__proto__']) {
      h.reject(rootActor, { ...base, role }, 'invalid-role')
    }
    h.reject(rootActor, { ...base, name: 'lead', role: 'implementer' }, 'name-reserved')
    for (const name of ['Worker', '1worker', 'bad name', 'bad/name', 'bad.name', 'bad:name', 'a'.repeat(9)]) {
      h.reject(rootActor, { ...base, name }, 'invalid-name')
    }
    for (const operationId of ['', ' ', 'op space', 'op\tcontrol', 'x'.repeat(257)]) {
      h.reject(rootActor, { ...base, operationId }, 'invalid-operation')
    }
    h.reject(rootActor, { ...base, description: '   ' }, 'invalid-description')
    h.reject(rootActor, { ...base, description: 'x'.repeat(25) }, 'invalid-description')
    h.reject(rootActor, { ...base, brief: '   ' }, 'invalid-brief')
    h.reject(rootActor, { ...base, brief: 'x'.repeat(21) }, 'invalid-brief')
    h.reject(rootActor, { ...base, kind: 'fork' }, 'invalid-command')
    h.reject(rootActor, { ...base, kind: undefined }, 'invalid-command')
    h.reject(rootActor, { ...base, roleName: 'lead', grants: ['edit'] }, 'invalid-command')
    h.reject(HOST, base, 'unauthorized')
    h.reject(memberActor('some-other-id'), base, 'root-required')
    expect(h.state.revision).toBe(0)
    expect(h.state.members).toHaveLength(1)
    expect(h.reopen()).toEqual(createInitial({ limits }))
  })

  it('reserves accepted children, frees capacity on dispose and keeps active names unique', () => {
    const h = driver({ limits: { ...DEFAULT_LIMITS, maxMembers: 2 } })
    const a = h.spawn('alpha', 'architect')
    const b = h.spawn('beta', 'reviewer')
    expect(h.state.members.filter((m) => m.status !== 'dead')).toHaveLength(3)
    h.reject(rootActor, { ...baseSpawn('gamma'), role: 'implementer' }, 'capacity')
    h.reject(rootActor, { ...baseSpawn('beta'), operationId: 'op-new-beta' }, 'name-taken')
    h.reject(rootActor, { ...baseSpawn('gamma'), operationId: 'op-alpha-1' }, 'duplicate-operation')

    const alpha = h.member('alpha')
    const disposed = h.apply(HOST, { type: 'dispose', memberId: alpha.id })
    expect(getMember(disposed.state, alpha.id)).toMatchObject({ status: 'dead', wakeId: null })
    expect(effectsOf(disposed, 'launch-member').map((effect) => effect.memberId)).toEqual([
      b.state.members.find((m) => m.name === 'beta').id,
    ])
    const gamma = h.spawn('gamma', 'diagnostician')
    expect(effectsOf(gamma, 'launch-member').map((effect) => effect.name)).toEqual(['beta', 'gamma'])

    // The same operation id can never be accepted again, even after its member is dead.
    h.reject(rootActor, { ...baseSpawn('delta'), operationId: 'op-alpha-1' }, 'duplicate-operation')
    expect(a.state.members.find((m) => m.name === 'alpha').status).toBe('accepted')
    expect(h.reopen()).toEqual(h.state)

    function baseSpawn(name) {
      return {
        type: 'spawn',
        operationId: `op-${name}`,
        name,
        role: 'implementer',
        description: 'work',
        kind: 'fresh',
      }
    }
  })

  it('validates launch correlation, session ids and root-only/closed actor rules', () => {
    const h = driver()
    h.spawn('alpha', 'implementer')
    const alpha = h.member('alpha')
    h.reject(HOST, {
      type: 'member-launched', operationId: 'wrong', memberId: alpha.id, sessionId: 'session-alpha',
    }, 'operation-mismatch')
    h.reject(HOST, {
      type: 'member-launched', operationId: alpha.spawnOperationId, memberId: 'missing', sessionId: 'session-alpha',
    }, 'member-not-found')
    h.reject(HOST, {
      type: 'member-launched', operationId: alpha.spawnOperationId, memberId: alpha.id, sessionId: 'bad session',
    }, 'invalid-session')
    h.reject(HOST, {
      type: 'member-launched', operationId: alpha.spawnOperationId, memberId: alpha.id, sessionId: 'session-root',
    }, 'session-in-use')
    h.reject(rootActor, {
      type: 'member-launched', operationId: alpha.spawnOperationId, memberId: alpha.id, sessionId: 'session-alpha',
    }, 'unauthorized')
    h.launch(alpha.id, 'session-alpha')
    h.reject(HOST, {
      type: 'member-launched', operationId: alpha.spawnOperationId, memberId: alpha.id, sessionId: 'session-other',
    }, 'invalid-transition')
    h.spawn('beta', 'reviewer')
    const beta = h.member('beta')
    h.reject(HOST, {
      type: 'member-launched', operationId: beta.spawnOperationId, memberId: beta.id, sessionId: 'session-alpha',
    }, 'session-in-use')
    assertDeepFrozen(h.state)
  })

  it('validates bounded configuration and reserved id namespaces', () => {
    for (const limits of [
      { maxMembers: 0 },
      { maxMembers: 1.5 },
      { maxMembers: Number.MAX_SAFE_INTEGER + 1 },
      { maxNameChars: 0 },
      { maxDescriptionChars: 0 },
      { maxBriefChars: 0 },
      { maxMessageChars: 31 },
      { maxSummaryChars: 0 },
      { unknown: 1 },
    ]) {
      expect(() => createTeammates({ ...DEFAULT_OPTIONS, limits })).toThrow(TypeError)
    }
    expect(() => createTeammates({ ...DEFAULT_OPTIONS, rootId: '~tm-m-evil' })).toThrow(TypeError)
    expect(() => createTeammates({ ...DEFAULT_OPTIONS, rootId: 'bad id' })).toThrow(TypeError)
    expect(() => createTeammates({ ...DEFAULT_OPTIONS, rootSessionId: '' })).toThrow(TypeError)
    expect(() => createTeammates({ ...DEFAULT_OPTIONS, teamId: 'bad team' })).toThrow(TypeError)
    expect(() => createTeammates({ ...DEFAULT_OPTIONS, extra: true })).toThrow(TypeError)
    expect(() => createTeammates({ ...DEFAULT_OPTIONS, limits: { ...DEFAULT_LIMITS, maxMembers: 1 } })).not.toThrow()
    // The lead does not consume the only child slot.
    const singleton = driver({ limits: { ...DEFAULT_LIMITS, maxMembers: 1 } })
    singleton.spawn('first', 'architect')
    singleton.reject(rootActor, {
      type: 'spawn', operationId: 'op-one', name: 'alpha', role: 'architect', description: 'work', kind: 'fresh',
    }, 'capacity')
  })

  it('accepts values exactly at each bound and defaults to eight simultaneous children', () => {
    const limits = {
      maxMembers: 2,
      maxNameChars: 8,
      maxDescriptionChars: 16,
      maxBriefChars: 12,
      maxMessageChars: 32,
      maxSummaryChars: 8,
    }
    const h = driver({ limits })
    h.spawn('abcdefgh', 'implementer', {
      operationId: 'op-exact-bounds',
      description: 'd'.repeat(16),
      brief: 'b'.repeat(12),
    })
    h.launch('abcdefgh', 'session-abcdefgh')
    const child = h.member('abcdefgh')
    const initial = h.state.messages.find((m) => m.to === child.id)
    h.startTurn(child.id, 'turn-bounds')
    h.ack(initial.id, child.id, 'input-bounds', 'turn-bounds')
    const sent = h.send('root', { kind: 'id', id: child.id }, 'm'.repeat(32), 'msg-exact-bounds')
    expect(sent.state.messages.find((m) => m.id === 'msg-exact-bounds').body).toHaveLength(32)
    const finished = h.finishTurn(child.id, 'turn-bounds', 'turn-completed', 's'.repeat(8))
    expect(finished.state.receipts.at(-1).summary).toHaveLength(8)
    expect(finished.state.messages.find((m) => m.kind === 'completion').body).toHaveLength(8)

    let state = createTeammates({
      teamId: 'default-team',
      rootId: 'root',
      rootSessionId: 'session-root',
      rootAuthorizedCapabilities: ALL_CAPABILITIES,
      availableCapabilities: ALL_CAPABILITIES,
    })
    expect(state.limits).toEqual(TEAMMATES_DEFAULT_LIMITS)
    for (let index = 0; index < 8; index++) {
      const result = transitionTeammates(state, rootActor, {
        type: 'spawn',
        expectedRevision: state.revision,
        operationId: `op-default-${index}`,
        name: `member-${index}`,
        role: 'architect',
        description: 'work',
        kind: 'fresh',
      })
      expect(result.kind).toBe('applied')
      state = result.state
    }
    expect(state.members).toHaveLength(9)
    const overflow = transitionTeammates(state, rootActor, {
      type: 'spawn',
      expectedRevision: state.revision,
      operationId: 'op-default-overflow',
      name: 'one-too-many',
      role: 'architect',
      description: 'work',
      kind: 'fresh',
    })
    expect(overflow).toMatchObject({ kind: 'rejected', code: 'capacity' })
  })
})

describe('mail acceptance, wait and acknowledgements', () => {
  it('returns pending mail to itself without consuming it and enforces message fields and ack facts', () => {
    const h = driver({ limits: { ...DEFAULT_LIMITS, maxMessageChars: 40 } })
    h.spawnLaunched('alpha', 'implementer', { brief: 'initial brief' })
    h.spawnLaunched('beta', 'reviewer', { brief: 'beta brief' })
    const alpha = h.member('alpha')
    const beta = h.member('beta')
    const initialId = messageById(h.state, h.state.messages.find((m) => m.to === alpha.id).id).id

    // Initial mail for beta stays pending, so both mailboxes are non-empty.
    const sent = h.send('root', byName, 'hello alpha')
    const hello = sent.state.messages.find((m) => m.body === 'hello alpha')
    expect(hello).toMatchObject({
      kind: 'message',
      from: 'root',
      to: alpha.id,
      body: 'hello alpha',
      status: 'pending',
      delivery: null,
      completion: null,
    })
    expect(effectsOf(sent, 'deliver-message').filter((e) => e.toMemberId === alpha.id).map((e) => e.messageId))
      .toEqual([initialId, hello.id])
    expect(effectsOf(sent, 'start-turn').filter((e) => e.memberId === alpha.id)[0].pendingMessageIds)
      .toEqual([initialId, hello.id])

    const revision = h.state.revision
    const firstWait = waitMessages(h.state, memberActor(alpha.id))
    const secondWait = waitMessages(h.state, memberActor(alpha.id))
    expect(firstWait.map((m) => m.body)).toEqual(['initial brief', 'hello alpha'])
    expect(secondWait).toEqual(firstWait)
    expect(firstWait).toEqual(pendingMessages(h.state, alpha.id))
    expect(h.state.revision).toBe(revision)
    expect(messageById(h.state, hello.id).status).toBe('pending')
    expect(waitMessages(h.state, rootActor)).toEqual([])
    expect(waitMessages(h.state, HOST)).toEqual([])
    expect(waitMessages(h.state, memberActor('missing'))).toEqual([])
    expect(waitMessages(h.state, { kind: 'host', extra: true })).toEqual([])

    h.reject(memberActor(alpha.id), {
      type: 'send', messageId: 'msg-self', target: { kind: 'id', id: alpha.id }, body: 'self',
    }, 'self-message')
    h.reject(HOST, {
      type: 'send', messageId: 'msg-host', target: byName, body: 'host cannot send',
    }, 'unauthorized')
    h.reject(memberActor('missing'), {
      type: 'send', messageId: 'msg-ghost', target: byName, body: 'ghost',
    }, 'member-not-live')
    h.reject(rootActor, {
      type: 'send', messageId: hello.id, target: byName, body: 'duplicate id',
    }, 'duplicate-message')
    h.reject(rootActor, {
      type: 'send', messageId: '~tm-user-forbidden', target: byName, body: 'reserved prefix',
    }, 'invalid-message')
    h.reject(rootActor, {
      type: 'send', messageId: 'msg-blank', target: byName, body: '  \n\t ',
    }, 'invalid-body')
    h.reject(rootActor, {
      type: 'send', messageId: 'msg-long', target: byName, body: 'x'.repeat(41),
    }, 'invalid-body')
    h.reject(rootActor, {
      type: 'send', messageId: 'msg-spoof', target: byName, body: 'spoof', sender: 'root', from: 'root',
    }, 'invalid-command')
    h.reject(rootActor, {
      type: 'send', messageId: 'msg-unknown-name', target: { kind: 'name', name: 'nobody' }, body: 'x',
    }, 'target-not-found')
    h.reject(rootActor, {
      type: 'send', messageId: 'msg-unknown-id', target: { kind: 'id', id: 'not-a-member' }, body: 'x',
    }, 'target-not-found')

    // A freshly accepted member has no durable target until the host confirms launch.
    const accepted = h.spawn('pending', 'architect')
    const pendingMember = h.member('pending')
    expect(effectsOf(accepted, 'launch-member')).toHaveLength(1)
    h.reject(rootActor, {
      type: 'send', messageId: 'msg-early', target: { kind: 'name', name: 'pending' }, body: 'too early',
    }, 'target-not-ready')

    // Auxiliary member-originated mail proves its recipient mailbox is separate.
    const alphaToRoot = h.send(alpha.id, { kind: 'name', name: 'lead' }, 'status update')
    const statusMessage = alphaToRoot.state.messages.find((m) => m.body === 'status update')
    expect(statusMessage.to).toBe('root')
    expect(waitMessages(h.state, rootActor).map((m) => m.id)).toEqual([statusMessage.id])
    expect(waitMessages(h.state, memberActor(alpha.id)).map((m) => m.id)).toEqual([initialId, hello.id])

    // Ack facts must name the real recipient and a unique committed target input id.
    h.reject(HOST, {
      type: 'message-acked', messageId: hello.id, memberId: 'root', inputId: 'input-wrong',
    }, 'not-recipient')
    h.reject(HOST, {
      type: 'message-acked', messageId: 'missing-msg', memberId: alpha.id, inputId: 'input-missing',
    }, 'message-not-found')
    h.reject(HOST, {
      type: 'message-acked', messageId: hello.id, memberId: alpha.id, inputId: 'bad input',
    }, 'invalid-input')
    h.reject(rootActor, {
      type: 'message-acked', messageId: hello.id, memberId: alpha.id, inputId: 'input-member',
    }, 'unauthorized')
    h.ack(initialId, alpha.id, 'input-alpha-1', 'turn-alpha-1')
    h.reject(HOST, {
      type: 'message-acked', messageId: initialId, memberId: alpha.id, inputId: 'input-alpha-1',
    }, 'message-not-pending')
    h.reject(HOST, {
      type: 'message-acked', messageId: hello.id, memberId: alpha.id, inputId: 'input-alpha-1',
    }, 'input-already-used')
    const finalAck = h.ack(hello.id, alpha.id, 'input-alpha-2')
    expect(messageById(finalAck.state, hello.id)).toMatchObject({
      status: 'acknowledged',
      delivery: { inputId: 'input-alpha-2', turnId: null },
    })
    expect(waitMessages(finalAck.state, memberActor(alpha.id))).toEqual([])
    expect(pendingMessages(finalAck.state, alpha.id)).toEqual([])
    // Pending beta mail and the root's status update were untouched.
    expect(pendingMessages(finalAck.state, beta.id)).toHaveLength(1)
    expect(pendingMessages(finalAck.state, 'root')).toHaveLength(1)
    expect(h.reopen()).toEqual(h.state)
  })
})

describe('interrupt authority and preserved queued mail', () => {
  it('allows sibling mail but denies sibling/self interrupts and lets only an ancestor interrupt', () => {
    const h = driver()
    h.spawnLaunched('alpha', 'implementer', { brief: 'alpha brief' })
    h.spawnLaunched('beta', 'reviewer', { brief: 'beta brief' })
    const alpha = h.member('alpha')
    const beta = h.member('beta')
    for (const name of ['alpha', 'beta']) {
      const own = h.member(name)
      const initial = h.state.messages.find((m) => m.to === own.id && m.kind === 'initial')
      h.startTurn(own.id, `turn-${name}-1`)
      h.ack(initial.id, own.id, `input-${name}-initial`, `turn-${name}-1`)
    }

    const siblingMail = h.send(alpha.id, { kind: 'name', name: 'beta' }, 'please review this evidence')
    const queued = siblingMail.state.messages.find((m) => m.body === 'please review this evidence')
    expect(queued).toMatchObject({ from: alpha.id, to: beta.id, status: 'pending' })
    expect(effectsOf(siblingMail, 'deliver-message').filter((e) => e.toMemberId === beta.id))
      .toEqual([expect.objectContaining({ messageId: queued.id, sessionId: 'session-beta-1', resume: false })])
    expect(effectsOf(siblingMail, 'start-turn').filter((e) => e.memberId === beta.id)).toEqual([])
    expect(waitMessages(h.state, memberActor(beta.id)).map((m) => m.id)).toEqual([queued.id])

    for (const [actorId, target, code] of [
      [alpha.id, { kind: 'name', name: 'beta' }, 'not-ancestor'],
      [beta.id, { kind: 'name', name: 'alpha' }, 'not-ancestor'],
      [alpha.id, { kind: 'id', id: alpha.id }, 'not-ancestor'],
      [beta.id, { kind: 'id', id: beta.id }, 'not-ancestor'],
      [alpha.id, { kind: 'name', name: 'lead' }, 'not-ancestor'],
    ]) {
      h.reject(memberActor(actorId), {
        type: 'interrupt', requestId: `req-denied-${actorId}`, target,
      }, code)
    }
    h.reject(HOST, {
      type: 'interrupt', requestId: 'req-host', target: { kind: 'name', name: 'beta' },
    }, 'unauthorized')
    h.reject(memberActor('missing'), {
      type: 'interrupt', requestId: 'req-ghost', target: { kind: 'name', name: 'beta' },
    }, 'member-not-live')

    const requested = h.apply(rootActor, { type: 'interrupt', requestId: 'req-1', target: { kind: 'name', name: 'beta' } })
    expect(requested.state.interrupts).toEqual([
      {
        requestId: 'req-1',
        requestedBy: 'root',
        targetId: beta.id,
        turnId: 'turn-beta-1',
        status: 'pending',
      },
    ])
    expect(effectsOf(requested, 'interrupt-turn')).toEqual([
      {
        type: 'interrupt-turn',
        requestId: 'req-1',
        targetMemberId: beta.id,
        sessionId: 'session-beta-1',
        turnId: 'turn-beta-1',
      },
    ])
    h.reject(rootActor, {
      type: 'interrupt', requestId: 'req-1', target: { kind: 'name', name: 'beta' },
    }, 'duplicate-request')
    h.reject(rootActor, {
      type: 'interrupt', requestId: 'req-2', target: { kind: 'name', name: 'beta' },
    }, 'interrupt-pending')

    const notInterrupted = h.apply(HOST, { type: 'interrupt-result', requestId: 'req-1', outcome: 'not-interrupted' })
    expect(notInterrupted.state.interrupts[0].status).toBe('not-interrupted')
    expect(h.member('beta')).toMatchObject({ status: 'running', activeTurnId: 'turn-beta-1' })
    expect(messageById(h.state, queued.id).status).toBe('pending')
    expect(h.state.receipts).toEqual([])
    expect(effectsOf(notInterrupted, 'interrupt-turn')).toEqual([])
    expect(effectsOf(notInterrupted, 'deliver-message').filter((e) => e.toMemberId === beta.id))
      .toEqual([expect.objectContaining({ messageId: queued.id })])

    const second = h.apply(rootActor, { type: 'interrupt', requestId: 'req-2', target: { kind: 'name', name: 'beta' } })
    expect(effectsOf(second, 'interrupt-turn')).toHaveLength(1)
    h.reject(HOST, {
      type: 'interrupt-result', requestId: 'req-2', outcome: 'not-interrupted', summary: 'not allowed',
    }, 'invalid-summary')
    const interrupted = h.apply(HOST, {
      type: 'interrupt-result', requestId: 'req-2', outcome: 'interrupted', summary: 'Stopped for review',
    })
    expect(interrupted.state.interrupts.find((i) => i.requestId === 'req-2').status).toBe('interrupted')
    expect(h.member('beta')).toMatchObject({
      status: 'idle',
      activeTurnId: null,
      sessionId: 'session-beta-1',
    })
    expect(messageById(h.state, queued.id)).toMatchObject({ status: 'pending', delivery: null })
    expect(waitMessages(h.state, memberActor(beta.id)).map((m) => m.id)).toEqual([queued.id])
    expect(interrupted.state.receipts).toEqual([
      { memberId: beta.id, turnId: 'turn-beta-1', status: 'interrupted', summary: 'Stopped for review' },
    ])
    expect(effectsOf(interrupted, 'interrupt-turn')).toEqual([])
    expect(effectsOf(interrupted, 'deliver-message').filter((e) => e.toMemberId === beta.id))
      .toEqual([expect.objectContaining({ messageId: queued.id, resume: false })])
    const betaWake = effectsOf(interrupted, 'start-turn').find((e) => e.memberId === beta.id)
    expect(betaWake).toMatchObject({
      memberId: beta.id,
      sessionId: 'session-beta-1',
      resume: false,
      pendingMessageIds: [queued.id],
    })
    // Terminal receipt also produced exactly one completion notification for the parent.
    expect(interrupted.state.messages.filter((m) => m.kind === 'completion' && m.from === beta.id)).toHaveLength(1)
    expect(effectsOf(interrupted, 'deliver-message').find((e) => e.toMemberId === 'root')).toBeDefined()

    // The preserved queue is delivered and acknowledged on the next turn.
    h.startTurn(beta.id, 'turn-beta-2')
    h.ack(queued.id, beta.id, 'input-beta-2', 'turn-beta-2')
    expect(messageById(h.state, queued.id).status).toBe('acknowledged')
    expect(h.reopen()).toEqual(h.state)
  })

  it('resolves pending interrupt requests on turn receipts and rejects stale request results', () => {
    const h = driver()
    h.spawnLaunched('beta', 'reviewer', { brief: 'beta brief' })
    const beta = h.member('beta')
    const initial = h.state.messages[0]
    h.ack(initial.id, beta.id, 'in-b0')
    h.startTurn(beta.id, 'turn-b1')
    h.apply(rootActor, { type: 'interrupt', requestId: 'req-1', target: { kind: 'id', id: beta.id } })
    const interrupted = h.apply(HOST, {
      type: 'turn-interrupted', memberId: beta.id, turnId: 'turn-b1', summary: 'Stopped directly',
    })
    expect(interrupted.state.interrupts[0].status).toBe('interrupted')
    h.reject(HOST, {
      type: 'interrupt-result', requestId: 'req-1', outcome: 'interrupted',
    }, 'interrupt-not-pending')
    h.startTurn(beta.id, 'turn-b2')
    h.reject(rootActor, {
      type: 'interrupt', requestId: 'req-1', target: { kind: 'id', id: beta.id },
    }, 'duplicate-request')
    h.reject(HOST, {
      type: 'interrupt-result', requestId: 'missing', outcome: 'interrupted',
    }, 'interrupt-not-found')

    // A normal completion supersedes a pending interrupt exactly once.
    h.apply(rootActor, { type: 'interrupt', requestId: 'req-2', target: { kind: 'id', id: beta.id } })
    const completed = h.apply(HOST, {
      type: 'turn-completed', memberId: beta.id, turnId: 'turn-b2', summary: 'Finished first',
    })
    expect(completed.state.interrupts.find((i) => i.requestId === 'req-2').status).toBe('ended')
    h.reject(HOST, {
      type: 'interrupt-result', requestId: 'req-2', outcome: 'interrupted',
    }, 'interrupt-not-pending')
    expect(completed.state.receipts.at(-1)).toMatchObject({ status: 'completed', summary: 'Finished first' })
    // A target without a running turn cannot be interrupted.
    h.reject(rootActor, {
      type: 'interrupt', requestId: 'req-3', target: { kind: 'id', id: beta.id },
    }, 'target-not-running')
  })
})

describe('offline cold-resumable targets and senders', () => {
  it('queues mail for an offline target with resume effects and refuses offline senders', () => {
    const h = driver()
    const alphaLaunch = h.spawnLaunched('alpha', 'implementer', { brief: 'first brief' })
    const alpha = alphaLaunch.member
    const firstInitial = h.state.messages.find((m) => m.to === alpha.id && m.kind === 'initial')
    h.ack(firstInitial.id, alpha.id, 'in-a0')
    h.startTurn(alpha.id, 'turn-a1')
    h.finishTurn(alpha.id, 'turn-a1', 'turn-completed', 'alpha done')
    const completion = h.state.messages.find((m) => m.kind === 'completion' && m.from === alpha.id)
    h.startTurn('root', 'turn-root-1')
    h.ack(completion.id, 'root', 'in-root-1', 'turn-root-1')
    h.finishTurn('root', 'turn-root-1', 'turn-completed')
    expect(h.member('root')).toMatchObject({ status: 'idle', wakeId: null })
    expect(h.member('alpha')).toMatchObject({ status: 'idle', wakeId: null })

    const offline = h.apply(HOST, { type: 'member-offline', memberId: alpha.id })
    expect(h.member(alpha.id)).toMatchObject({ status: 'offline', sessionId: 'session-alpha-1', activeTurnId: null })
    expect(effectsOf(offline, 'start-turn')).toEqual([])
    h.reject(HOST, { type: 'member-offline', memberId: alpha.id }, 'invalid-transition')

    const queued = h.send('root', { kind: 'id', id: alpha.id }, 'wake up when you can')
    const message = queued.state.messages.find((m) => m.body === 'wake up when you can')
    expect(message).toMatchObject({ status: 'pending', delivery: null, to: alpha.id })
    expect(h.member(alpha.id).status).toBe('offline')
    expect(effectsOf(queued, 'deliver-message')).toEqual([
      expect.objectContaining({
        messageId: message.id,
        sessionId: 'session-alpha-1',
        toMemberId: alpha.id,
        resume: true,
      }),
    ])
    expect(effectsOf(queued, 'start-turn')).toEqual([
      expect.objectContaining({
        memberId: alpha.id,
        sessionId: 'session-alpha-1',
        resume: true,
        pendingMessageIds: [message.id],
      }),
    ])
    expect(waitMessages(h.state, memberActor(alpha.id)).map((m) => m.id)).toEqual([message.id])
    h.reject(memberActor(alpha.id), {
      type: 'send', messageId: 'msg-offline-sender', target: { kind: 'name', name: 'lead' }, body: 'cannot send',
    }, 'member-not-live')

    const resumed = h.startTurn(alpha.id, 'turn-a2')
    expect(h.member(alpha.id)).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-a2',
      sessionId: 'session-alpha-1',
      wakeId: null,
    })
    expect(effectsOf(resumed, 'deliver-message')).toEqual([
      expect.objectContaining({ messageId: message.id, resume: false, sessionId: 'session-alpha-1' }),
    ])
    expect(effectsOf(resumed, 'start-turn')).toEqual([])
    h.ack(message.id, alpha.id, 'in-a2', 'turn-a2')

    // Root can go offline too and be woken by a live child's message.
    h.apply(HOST, { type: 'member-offline', memberId: 'root' })
    expect(h.member('root')).toMatchObject({ status: 'offline', wakeId: null })
    h.reject(rootActor, {
      type: 'send', messageId: 'msg-offline-root', target: { kind: 'name', name: 'alpha' }, body: 'offline root cannot send',
    }, 'member-not-live')
    h.reject(rootActor, {
      type: 'spawn', operationId: 'op-offline-root', name: 'beta', role: 'architect', description: 'work', kind: 'fresh',
    }, 'member-not-live')
    const toOfflineRoot = h.send(alpha.id, { kind: 'name', name: 'lead' }, 'message to offline lead')
    const toRoot = toOfflineRoot.state.messages.find((m) => m.body === 'message to offline lead')
    expect(toRoot).toMatchObject({ status: 'pending', to: 'root', from: alpha.id })
    expect(effectsOf(toOfflineRoot, 'deliver-message')).toEqual([
      expect.objectContaining({ messageId: toRoot.id, sessionId: 'session-root', resume: true, toMemberId: 'root' }),
    ])
    expect(effectsOf(toOfflineRoot, 'start-turn')).toEqual([
      expect.objectContaining({ memberId: 'root', sessionId: 'session-root', resume: true, pendingMessageIds: [toRoot.id] }),
    ])
    // Host cannot mark a running member offline without a terminal receipt first.
    h.reject(HOST, { type: 'member-offline', memberId: alpha.id }, 'invalid-transition')
    const rootResumed = h.startTurn('root', 'turn-root-2')
    expect(h.member('root').status).toBe('running')
    expect(effectsOf(rootResumed, 'deliver-message').find((e) => e.toMemberId === 'root').resume).toBe(false)
    expect(effectsOf(rootResumed, 'start-turn')).toEqual([])
    expect(h.reopen()).toEqual(h.state)
  })
})

describe('replacement, stale names and dead members', () => {
  it('cancels old mail on dispose, reuses the released name only for a new identity, and rejects stale targets', () => {
    const h = driver()
    h.spawnLaunched('worker', 'implementer', { brief: 'old brief' })
    const oldMember = h.member('worker')
    const oldInitial = h.state.messages.find((m) => m.to === oldMember.id && m.kind === 'initial')
    const oldDirect = h.send('root', { kind: 'name', name: 'worker' }, 'old hello')
    const oldMail = oldDirect.state.messages.find((m) => m.body === 'old hello')
    expect(oldMail.to).toBe(oldMember.id)

    const disposed = h.apply(HOST, { type: 'dispose', memberId: oldMember.id })
    expect(getMember(disposed.state, oldMember.id)).toMatchObject({
      status: 'dead',
      sessionId: 'session-worker-1',
      activeTurnId: null,
      wakeId: null,
    })
    expect(messageById(h.state, oldInitial.id)).toMatchObject({ status: 'cancelled', delivery: null })
    expect(messageById(h.state, oldMail.id)).toMatchObject({ status: 'cancelled', delivery: null })
    expect(effectsOf(disposed, 'deliver-message')).toEqual([])
    expect(effectsOf(disposed, 'start-turn')).toEqual([])
    expect(resolveMember(h.state, { kind: 'name', name: 'worker' })).toBeUndefined()
    expect(resolveMember(h.state, { kind: 'id', id: oldMember.id })).toBeUndefined()
    expect(waitMessages(h.state, memberActor(oldMember.id))).toEqual([])

    h.reject(rootActor, {
      type: 'send', messageId: 'msg-dead-name', target: { kind: 'name', name: 'worker' }, body: 'anyone?',
    }, 'target-unavailable')
    h.reject(rootActor, {
      type: 'send', messageId: 'msg-dead-id', target: { kind: 'id', id: oldMember.id }, body: 'anyone?',
    }, 'target-unavailable')
    h.reject(memberActor(oldMember.id), {
      type: 'send', messageId: 'msg-dead-actor', target: { kind: 'name', name: 'lead' }, body: 'ghost',
    }, 'member-not-live')

    const replacementSpawn = h.spawn('worker', 'reviewer', {
      spawnNumber: 2, operationId: 'op-worker-replacement', brief: 'new brief',
    })
    const newMember = h.member('worker')
    expect(newMember.id).not.toBe(oldMember.id)
    expect(newMember).toMatchObject({
      name: 'worker',
      role: 'reviewer',
      parentId: 'root',
      status: 'accepted',
      sessionId: null,
    })
    expect(effectsOf(replacementSpawn, 'launch-member')).toEqual([
      expect.objectContaining({ memberId: newMember.id, name: 'worker', role: 'reviewer', brief: 'new brief' }),
    ])
    expect(resolveMember(h.state, { kind: 'name', name: 'worker' })).toEqual(newMember)
    expect(resolveMember(h.state, { kind: 'id', id: oldMember.id })).toBeUndefined()
    expect(getMember(h.state, oldMember.id).status).toBe('dead')

    h.reject(rootActor, {
      type: 'send', messageId: 'msg-stale-id', target: { kind: 'id', id: oldMember.id }, body: 'stale',
    }, 'target-unavailable')

    const launched = h.launch(newMember.id, 'session-worker-2')
    const newInitial = h.state.messages.find((m) => m.to === newMember.id && m.kind === 'initial')
    expect(effectsOf(launched, 'deliver-message').map((e) => e.messageId)).toEqual([newInitial.id])
    expect(effectsOf(launched, 'deliver-message').every((e) => e.toMemberId === newMember.id)).toBe(true)

    const newMail = h.send('root', { kind: 'name', name: 'worker' }, 'new hello')
    const newHello = newMail.state.messages.find((m) => m.body === 'new hello')
    expect(newHello.to).toBe(newMember.id)
    expect(newHello.to).not.toBe(oldMail.to)
    expect(effectsOf(newMail, 'deliver-message').map((e) => e.messageId).sort()).toEqual(
      [newInitial.id, newHello.id].sort(),
    )
    expect(effectsOf(newMail, 'deliver-message').every((e) => e.toMemberId === newMember.id)).toBe(true)
    expect(effectsOf(newMail, 'deliver-message').some((e) => e.messageId === oldMail.id)).toBe(false)
    expect(effectsOf(newMail, 'start-turn')).toEqual([
      expect.objectContaining({
        memberId: newMember.id,
        pendingMessageIds: [newInitial.id, newHello.id],
      }),
    ])
    expect(messageById(h.state, oldMail.id).status).toBe('cancelled')
    expect(h.reopen()).toEqual(h.state)

    // Once non-dead descendants are gone the host may retire the root. No live member remains.
    h.apply(HOST, { type: 'dispose', memberId: newMember.id })
    const deadRoot = h.apply(HOST, { type: 'dispose', memberId: 'root' })
    expect(getMember(deadRoot.state, 'root')).toMatchObject({ status: 'dead', wakeId: null })
    expect(resolveMember(deadRoot.state, { kind: 'name', name: 'lead' })).toBeUndefined()
    expect(resolveMember(deadRoot.state, { kind: 'id', id: 'root' })).toBeUndefined()
    h.reject(rootActor, {
      type: 'spawn', operationId: 'op-after-root', name: 'late', role: 'architect', description: 'work', kind: 'fresh',
    }, 'member-not-live')
    h.reject(rootActor, {
      type: 'send', messageId: 'msg-dead-root', target: { kind: 'name', name: 'worker' }, body: 'hello?',
    }, 'member-not-live')
    h.reject(HOST, { type: 'turn-started', memberId: 'root', turnId: 'turn-after-dead' }, 'member-not-live')
    h.reject(HOST, { type: 'dispose', memberId: 'root' }, 'member-not-live')
  })
})

describe('dispose and host-only lifecycle guards', () => {
  it('requires interrupts and terminal receipts before dispose, and refuses disposing an ancestor first', () => {
    const h = driver()
    h.spawnLaunched('alpha', 'implementer', { brief: 'alpha brief' })
    const alpha = h.member('alpha')
    const initial = h.state.messages.find((m) => m.to === alpha.id)
    h.startTurn(alpha.id, 'turn-a1')
    h.ack(initial.id, alpha.id, 'in-a1', 'turn-a1')
    h.reject(HOST, { type: 'dispose', memberId: alpha.id }, 'member-busy')
    h.reject(HOST, { type: 'dispose', memberId: 'root' }, 'has-live-descendants')
    h.reject(memberActor('root'), { type: 'dispose', memberId: alpha.id }, 'unauthorized')
    const queued = h.send('root', { kind: 'id', id: alpha.id }, 'queue survives interruption')
    const mail = queued.state.messages.find((m) => m.body === 'queue survives interruption')
    h.apply(rootActor, { type: 'interrupt', requestId: 'req-1', target: { kind: 'id', id: alpha.id } })
    const interrupted = h.apply(HOST, { type: 'interrupt-result', requestId: 'req-1', outcome: 'interrupted' })
    expect(messageById(h.state, mail.id).status).toBe('pending')
    expect(h.member(alpha.id)).toMatchObject({ status: 'idle', activeTurnId: null })

    const disposed = h.apply(HOST, { type: 'dispose', memberId: alpha.id })
    expect(messageById(h.state, mail.id)).toMatchObject({ status: 'cancelled', delivery: null })
    expect(effectsOf(disposed, 'deliver-message').filter((e) => e.toMemberId === alpha.id)).toEqual([])
    expect(effectsOf(disposed, 'start-turn').filter((e) => e.memberId === alpha.id)).toEqual([])
    // Parent completion notification from the interrupted turn is still legitimate pending mail.
    const completion = h.state.messages.find((m) => m.kind === 'completion' && m.from === alpha.id)
    expect(completion.status).toBe('pending')
    expect(messageById(interrupted.state, completion.id)).toEqual(completion)
    h.apply(HOST, { type: 'dispose', memberId: 'root' })
    expect(h.state.members.every((m) => m.status === 'dead')).toBe(true)
  })

  it('rejects member impersonation of host facts, host impersonation of member commands, and invalid actors', () => {
    const h = driver()
    h.spawnLaunched('alpha', 'implementer')
    const alpha = h.member('alpha')
    const user = memberActor(alpha.id)

    const hostFacts = [
      { type: 'member-launched', operationId: alpha.spawnOperationId, memberId: alpha.id, sessionId: 'session-x' },
      { type: 'message-acked', messageId: 'any', memberId: alpha.id, inputId: 'input-x' },
      { type: 'turn-started', memberId: alpha.id, turnId: 'turn-x' },
      { type: 'turn-completed', memberId: alpha.id, turnId: 'turn-x' },
      { type: 'turn-failed', memberId: alpha.id, turnId: 'turn-x' },
      { type: 'turn-stopped', memberId: alpha.id, turnId: 'turn-x' },
      { type: 'turn-interrupted', memberId: alpha.id, turnId: 'turn-x' },
      { type: 'interrupt-result', requestId: 'req-x', outcome: 'interrupted' },
      { type: 'member-offline', memberId: alpha.id },
      { type: 'dispose', memberId: alpha.id },
    ]
    for (const fact of hostFacts) h.reject(user, fact, 'unauthorized')

    h.reject(HOST, { type: 'send', messageId: 'msg-host', target: { kind: 'name', name: 'alpha' }, body: 'x' }, 'unauthorized')
    h.reject(HOST, { type: 'interrupt', requestId: 'req-host', target: { kind: 'name', name: 'alpha' } }, 'unauthorized')
    h.reject(HOST, {
      type: 'spawn', operationId: 'op-host', name: 'beta', role: 'architect', description: 'x', kind: 'fresh',
    }, 'unauthorized')
    h.reject(user, {
      type: 'spawn', operationId: 'op-child', name: 'child', role: 'architect', description: 'x', kind: 'fresh',
    }, 'root-required')

    for (const actor of [
      null,
      undefined,
      {},
      { kind: 'bot' },
      { kind: 'host', role: 'lead' },
      { kind: 'member' },
      { kind: 'member', id: 'bad id' },
      { kind: 'member', id: 7 },
      { kind: 'member', id: 'root', role: 'coordinator', grants: ['edit'] },
      { id: 'root' },
    ]) {
      const result = transitionTeammates(h.state, actor, {
        type: 'send', expectedRevision: h.state.revision, messageId: 'msg-invalid-actor', target: { kind: 'name', name: 'alpha' }, body: 'x',
      })
      expect(result).toMatchObject({ kind: 'rejected', code: 'invalid-actor' })
    }
    const extra = transitionTeammates(h.state, HOST, {
      type: 'turn-started', expectedRevision: h.state.revision, memberId: alpha.id, turnId: 'turn-x', role: 'lead',
    })
    expect(extra).toMatchObject({ kind: 'rejected', code: 'invalid-command' })

    // Another team's member id is unrelated and cannot be addressed.
    const otherTeam = driver({ teamId: 'team-2' })
    otherTeam.spawnLaunched('foreign', 'architect')
    const foreign = otherTeam.member('foreign')
    h.reject(rootActor, {
      type: 'send', messageId: 'msg-foreign', target: { kind: 'id', id: foreign.id }, body: 'hello foreign',
    }, 'target-not-found')
    h.reject(rootActor, {
      type: 'send', messageId: 'msg-foreign-root', target: { kind: 'id', id: 'other-root' }, body: 'hello other root',
    }, 'target-not-found')

    // Accepted member cannot start a turn or be disposed while host reports no session.
    h.spawn('not-launched', 'reviewer')
    const pending = h.member('not-launched')
    h.reject(HOST, { type: 'turn-started', memberId: pending.id, turnId: 'turn-early' }, 'member-not-ready')
    h.reject(HOST, { type: 'member-offline', memberId: pending.id }, 'invalid-transition')
    h.reject(HOST, { type: 'turn-started', memberId: 'missing', turnId: 'turn-missing' }, 'member-not-found')
    h.startTurn(alpha.id, 'turn-a1')
    h.reject(HOST, { type: 'turn-started', memberId: alpha.id, turnId: 'turn-a2' }, 'turn-already-active')
    h.finishTurn(alpha.id, 'turn-a1', 'turn-failed', 'boom')
    h.reject(HOST, { type: 'turn-started', memberId: alpha.id, turnId: 'turn-a1' }, 'duplicate-turn')
    h.reject(HOST, { type: 'turn-started', memberId: alpha.id, turnId: 'bad turn' }, 'invalid-turn')
    h.reject(HOST, { type: 'turn-started', memberId: 'bad member', turnId: 'turn-a3' }, 'invalid-member')
    expect(h.reopen()).toEqual(h.state)
  })

  it('rejects malformed commands and untrusted projections', () => {
    const state = createInitial()
    for (const bad of [
      null,
      {},
      { type: 'unknown', expectedRevision: 0 },
      { type: 'spawn', expectedRevision: 0 },
      { type: 'spawn', expectedRevision: -1, operationId: 'op', name: 'a', role: 'architect', description: 'x', kind: 'fresh' },
      { type: 'send', expectedRevision: 0, messageId: 'm', target: { kind: 'name', name: 'alpha' }, body: 'x' },
      { type: 'send', expectedRevision: 0, messageId: 'm', target: { kind: 'id', id: 'x', extra: 1 }, body: 'x' },
      { type: 'turn-completed', expectedRevision: 0, memberId: 'root', turnId: 't', summary: 3 },
      { type: 'interrupt-result', expectedRevision: 0, requestId: 'r', outcome: 'maybe' },
      { type: 'member-unknown', expectedRevision: 0, memberId: 'root' },
    ]) {
      const result = transitionTeammates(state, HOST, bad)
      expect(result.kind).toBe('rejected')
      expect(['invalid-command', 'invalid-actor', 'unauthorized']).toContain(result.code)
    }
    expect(transitionTeammates(state, rootActor, {})).toMatchObject({ kind: 'rejected', code: 'invalid-command' })

    const clone = JSON.parse(JSON.stringify(state))
    expect(() => transitionTeammates(clone, rootActor, { type: 'spawn', expectedRevision: 0 })).toThrow(TypeError)
    expect(() => planTeammates(clone)).toThrow(TypeError)
    expect(() => waitMessages(clone, rootActor)).toThrow(TypeError)
    expect(() => getMember(clone, 'root')).toThrow(TypeError)
    expect(state).toEqual(createInitial())
    const key = (s) => s.members.map((m) => m.name).join(',')
    expect(key(state)).toBe('lead')
  })

  it('rejects stale expectedRevision before applying any command', () => {
    const h = driver()
    h.spawn('alpha', 'architect')
    const staleRevision = h.state.revision - 1
    for (const [actor, fields] of [
      [rootActor, { type: 'spawn', operationId: 'op-beta', name: 'beta', role: 'reviewer', description: 'work', kind: 'fresh' }],
      [HOST, { type: 'turn-started', memberId: 'root', turnId: 'turn-root' }],
      [memberActor(h.member('alpha').id), { type: 'send', messageId: 'msg-stale', target: { kind: 'name', name: 'lead' }, body: 'x' }],
    ]) {
      h.reject(actor, fields, 'stale-revision', staleRevision)
    }
    expect(h.state.revision).toBe(1)
    expect(h.events).toHaveLength(1)
    expect(effectiveCapabilities(h.state, h.member('alpha').id)).toEqual(['read', 'search'])
    expect(ALL_CAPABILITIES).toContain('delegate')
  })
})
