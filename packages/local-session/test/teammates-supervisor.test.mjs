import { describe, expect, it } from 'vitest'
import {
  BIRTH,
  CONFIG,
  ROOT_ACTOR,
  SESSION,
  createFixture,
  memberActor,
  spawnCommand,
} from './teammates-fixture.mjs'

const effectTypes = (list) => list.map((item) => item.effectType ?? item.type)

describe('durable local-session teammates supervisor', () => {
  it('persists a spawn transition before executing launch, delivery and start-turn through host ports', async () => {
    const f = await createFixture()
    const result = await f.supervisor.dispatch(ROOT_ACTOR, spawnCommand())
    expect(result.status).toBe('applied')
    expect(result.event).toMatchObject({
      version: 1,
      teamId: CONFIG.teamId,
      seq: 1,
      revision: 1,
      actor: ROOT_ACTOR,
      command: { type: 'spawn', description: 'Implement slice A', expectedRevision: 0 },
    })
    expect(result.revision).toBe(4)
    expect(result.effects).toEqual([])
    expect(effectTypes(result.execution.executed)).toEqual([
      'launch-member',
      'deliver-message',
      'start-turn',
    ])
    expect(effectTypes(result.execution.recovered)).toEqual([
      'launch-member',
      'deliver-message',
      'start-turn',
    ])
    expect(result.execution.recovered.every((entry) => entry.status === 'applied')).toBe(true)
    expect(result.execution.ambiguous).toEqual([])
    expect(result.execution.pendingFacts).toEqual([])

    const alpha = result.state.members.find((member) => member.name === 'alpha')
    expect(alpha).toMatchObject({
      role: 'implementer',
      parentId: SESSION,
      status: 'running',
      sessionId: 'session-1',
      activeTurnId: 'turn-1',
      wakeId: null,
      brief: 'Read the design and implement slice A.',
    })
    expect(result.state.members.find((member) => member.id === SESSION)).toMatchObject({
      name: 'lead',
      status: 'idle',
      wakeId: null,
    })
    expect(result.state.messages).toEqual([
      expect.objectContaining({
        kind: 'initial',
        from: SESSION,
        to: alpha.id,
        status: 'acknowledged',
        delivery: { inputId: 'input-1', turnId: null },
      }),
    ])
    expect(result.state.receipts).toEqual([])

    expect(f.calls('launchMember')).toHaveLength(1)
    expect(f.calls('launchMember')[0].effect).toMatchObject({
      type: 'launch-member',
      operationId: 'spawn-alpha-1',
      memberId: alpha.id,
      name: 'alpha',
      role: 'implementer',
      brief: 'Read the design and implement slice A.',
      kind: 'fresh',
    })
    expect(f.calls('deliverMessage')).toHaveLength(1)
    expect(f.calls('deliverMessage')[0].effect).toMatchObject({
      type: 'deliver-message',
      deliveryKey: `~tm-deliver:${result.state.messages[0].id}`,
      toMemberId: alpha.id,
      sessionId: 'session-1',
      body: 'Read the design and implement slice A.',
      resume: false,
    })
    expect(f.calls('startTurn')).toHaveLength(1)
    expect(f.calls('startTurn')[0].effect).toMatchObject({
      type: 'start-turn',
      memberId: alpha.id,
      sessionId: 'session-1',
      resume: false,
      pendingMessageIds: [],
    })

    const inspected = await f.supervisor.inspect()
    expect(inspected.revision).toBe(4)
    expect(inspected.events).toHaveLength(4)
    expect(inspected.events.map((event) => event.command.type)).toEqual([
      'spawn',
      'member-launched',
      'message-acked',
      'turn-started',
    ])
    expect(inspected.dispatches).toHaveLength(3)
    expect(effectTypes(inspected.dispatches)).toEqual(['launch-member', 'deliver-message', 'start-turn'])
    expect(inspected.dispatches.map((entry) => entry.status)).toEqual(['result', 'result', 'result'])
    expect(inspected.dispatches.map((entry) => entry.eventRevision)).toEqual([1, 2, 3])
    expect(inspected.dispatches.map((entry) => entry.receipt)).toEqual([
      { sessionId: 'session-1' },
      { inputId: 'input-1' },
      { turnId: 'turn-1' },
    ])
    expect(inspected.unresolved).toEqual([])
    expect(inspected.ambiguous).toEqual([])
    expect(inspected.config).toEqual({
      teamId: CONFIG.teamId,
      rootId: CONFIG.rootId,
      rootSessionId: CONFIG.rootSessionId,
      rootAuthorizedCapabilities: [...CONFIG.rootAuthorizedCapabilities],
      availableCapabilities: [...CONFIG.availableCapabilities],
      limits: CONFIG.limits,
    })

    // Exact duplicate idempotence returns the original event and repeats no host call.
    const beforeCalls = f.world.calls.length
    const duplicate = await f.supervisor.dispatch(ROOT_ACTOR, spawnCommand())
    expect(duplicate).toMatchObject({
      status: 'duplicate',
      event: result.event,
      revision: 4,
      effects: [],
      execution: { executed: [], recovered: [], ambiguous: [], pendingFacts: [] },
    })
    expect(f.world.calls.length).toBe(beforeCalls)
    expect((await f.supervisor.replay()).events).toHaveLength(4)

    const stale = await f.supervisor.dispatch(
      ROOT_ACTOR,
      spawnCommand({ operationId: 'spawn-beta', name: 'beta', expectedRevision: 0 }),
    )
    expect(stale).toMatchObject({ status: 'rejected', code: 'stale-revision', revision: 4 })
    expect(f.world.calls.length).toBe(beforeCalls)

    const forgedHost = await f.supervisor.dispatch({ kind: 'host' }, {
      type: 'turn-completed',
      expectedRevision: 4,
      memberId: alpha.id,
      turnId: 'turn-1',
    })
    expect(forgedHost).toMatchObject({ status: 'rejected', code: 'invalid-actor' })
    const memberFact = await f.supervisor.dispatch(memberActor(result.state, 'alpha'), {
      type: 'turn-completed',
      expectedRevision: 4,
      memberId: alpha.id,
      turnId: 'turn-1',
    })
    expect(memberFact).toMatchObject({ status: 'rejected', code: 'unauthorized' })
    const reportMemberCommand = await f.supervisor.report({
      type: 'send',
      expectedRevision: 4,
      messageId: 'msg-not-host',
      target: { kind: 'name', name: 'alpha' },
      body: 'not allowed',
    })
    expect(reportMemberCommand).toMatchObject({ status: 'rejected', code: 'invalid-command' })
    expect(f.world.calls.length).toBe(beforeCalls)
    expect((await f.supervisor.replay()).revision).toBe(4)
  })

  it('reports host turn facts, derives parent completion mail once, and pumps deliveries/turns through ports', async () => {
    const f = await createFixture()
    const spawned = await f.supervisor.dispatch(ROOT_ACTOR, spawnCommand())
    const alpha = spawned.state.members.find((member) => member.name === 'alpha')
    expect(spawned.revision).toBe(4)

    const done = await f.supervisor.report({
      type: 'turn-completed',
      expectedRevision: 4,
      memberId: alpha.id,
      turnId: 'turn-1',
      summary: 'Implemented slice A',
    })
    expect(done.status).toBe('applied')
    expect(done.event).toMatchObject({
      seq: 5,
      revision: 5,
      actor: { kind: 'host' },
      command: { type: 'turn-completed', memberId: alpha.id, turnId: 'turn-1', summary: 'Implemented slice A' },
    })
    expect(done.revision).toBe(7)
    expect(effectTypes(done.execution.executed)).toEqual(['deliver-message', 'start-turn'])
    expect(effectTypes(done.execution.recovered)).toEqual(['deliver-message', 'start-turn'])
    expect(done.effects).toEqual([])
    expect(done.state.receipts).toEqual([
      { memberId: alpha.id, turnId: 'turn-1', status: 'completed', summary: 'Implemented slice A' },
    ])
    expect(done.state.members.find((member) => member.id === alpha.id)).toMatchObject({
      status: 'idle',
      activeTurnId: null,
      wakeId: null,
    })
    expect(done.state.members.find((member) => member.id === SESSION)).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-2',
      wakeId: null,
    })
    const completion = done.state.messages.find((message) => message.kind === 'completion')
    expect(completion).toMatchObject({
      from: alpha.id,
      to: SESSION,
      body: 'Implemented slice A',
      status: 'acknowledged',
      delivery: { inputId: 'input-2', turnId: null },
      completion: { outcome: 'completed', summary: 'Implemented slice A' },
    })
    expect(f.calls('deliverMessage')).toHaveLength(2)
    expect(f.calls('deliverMessage')[1].effect).toMatchObject({
      kind: 'completion',
      toMemberId: SESSION,
      sessionId: SESSION,
      body: 'Implemented slice A',
    })
    expect(f.calls('startTurn')).toHaveLength(2)
    expect(f.calls('startTurn')[1].effect).toMatchObject({
      memberId: SESSION,
      sessionId: SESSION,
      pendingMessageIds: [],
    })
    const inspected = await f.supervisor.inspect()
    expect(inspected.dispatches).toHaveLength(5)
    expect(inspected.dispatches.every((entry) => entry.status === 'result')).toBe(true)

    // Replaying the exact same host fact is idempotent and produces no second completion or port call.
    const beforeCalls = f.world.calls.length
    const duplicate = await f.supervisor.report({
      type: 'turn-completed',
      expectedRevision: 4,
      memberId: alpha.id,
      turnId: 'turn-1',
      summary: 'Implemented slice A',
    })
    expect(duplicate).toMatchObject({ status: 'duplicate', event: done.event, revision: 7 })
    expect(duplicate.execution.executed).toEqual([])
    expect(f.world.calls.length).toBe(beforeCalls)
    expect((await f.supervisor.replay()).state.messages.filter((message) => message.kind === 'completion')).toHaveLength(1)

    // Sending while the target is idle produces delivery + wake/turn-start and commits the receipt input id.
    const sent = await f.supervisor.dispatch(ROOT_ACTOR, {
      type: 'send',
      expectedRevision: 7,
      messageId: 'msg-next',
      target: { kind: 'name', name: 'alpha' },
      body: 'Next task',
    })
    expect(sent.status).toBe('applied')
    expect(sent.event).toMatchObject({ seq: 8, revision: 8, command: { type: 'send', messageId: 'msg-next' } })
    expect(sent.revision).toBe(10)
    expect(effectTypes(sent.execution.executed)).toEqual(['deliver-message', 'start-turn'])
    expect(sent.state.members.find((member) => member.id === alpha.id)).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-3',
    })
    expect(sent.state.messages.find((message) => message.id === 'msg-next')).toMatchObject({
      status: 'acknowledged',
      delivery: { inputId: 'input-3', turnId: null },
    })
    expect(f.calls('deliverMessage')).toHaveLength(3)
    expect(f.calls('startTurn')).toHaveLength(3)

    // A transition appended through the bare ledger is not executed by a read-only wrapper.
    const pendingSend = await f.ledger().apply(ROOT_ACTOR, {
      type: 'send',
      expectedRevision: 10,
      messageId: 'msg-wait',
      target: { kind: 'name', name: 'alpha' },
      body: 'Hold for review',
    })
    expect(pendingSend.status).toBe('applied')
    expect(pendingSend.revision).toBe(11)
    expect(effectTypes(pendingSend.effects)).toEqual(['deliver-message'])
    const callsBeforeReads = f.world.calls.length
    const alphaActor = memberActor(pendingSend.state, 'alpha')
    const firstWait = await f.supervisor.wait(alphaActor)
    const secondWait = await f.supervisor.wait(alphaActor)
    expect(firstWait.map((message) => message.id)).toEqual(['msg-wait'])
    expect(secondWait).toEqual(firstWait)
    expect(await f.supervisor.wait(ROOT_ACTOR)).toEqual([])
    expect(await f.supervisor.wait({ kind: 'host' })).toEqual([])
    expect(f.world.calls.length).toBe(callsBeforeReads)

    const plan = await f.supervisor.plan()
    expect(effectTypes(plan)).toEqual(['deliver-message'])
    expect(plan[0].messageId).toBe('msg-wait')
    const replayed = await f.supervisor.replay()
    expect(replayed.revision).toBe(11)
    expect(replayed.events).toHaveLength(11)
    expect(replayed.state).toEqual(pendingSend.state)
    const inspectedPending = await f.supervisor.inspect()
    expect(inspectedPending.revision).toBe(11)
    expect(inspectedPending.dispatches).toHaveLength(7)
    expect(inspectedPending.effects).toEqual(plan)
    expect(f.world.calls.length).toBe(callsBeforeReads)

    const execution = await f.supervisor.execute()
    expect(effectTypes(execution.executed)).toEqual(['deliver-message'])
    expect(effectTypes(execution.recovered)).toEqual(['deliver-message'])
    expect(execution.ambiguous).toEqual([])
    expect(f.calls('deliverMessage')).toHaveLength(4)
    expect(await f.supervisor.wait(alphaActor)).toEqual([])
    const final = await f.supervisor.inspect()
    expect(final.revision).toBe(12)
    expect(final.effects).toEqual([])
    expect(final.dispatches).toHaveLength(8)
    expect(final.unresolved).toEqual([])
    expect(final.state.messages.find((message) => message.id === 'msg-wait')).toMatchObject({
      status: 'acknowledged',
      delivery: { inputId: 'input-4', turnId: null },
    })
  })

  it('executes interrupt-turn through its port and reports the host receipt and resulting completion once', async () => {
    const f = await createFixture()
    const spawned = await f.supervisor.dispatch(ROOT_ACTOR, spawnCommand())
    const alpha = spawned.state.members.find((member) => member.name === 'alpha')
    const interrupted = await f.supervisor.dispatch(ROOT_ACTOR, {
      type: 'interrupt',
      expectedRevision: 4,
      requestId: 'req-1',
      target: { kind: 'name', name: 'alpha' },
    })
    expect(interrupted.status).toBe('applied')
    expect(interrupted.event).toMatchObject({
      seq: 5,
      revision: 5,
      actor: ROOT_ACTOR,
      command: { type: 'interrupt', requestId: 'req-1' },
    })
    expect(interrupted.revision).toBe(8)
    expect(effectTypes(interrupted.execution.executed)).toEqual([
      'interrupt-turn',
      'deliver-message',
      'start-turn',
    ])
    expect(interrupted.state.interrupts).toEqual([
      {
        requestId: 'req-1',
        requestedBy: SESSION,
        targetId: alpha.id,
        turnId: 'turn-1',
        status: 'interrupted',
      },
    ])
    expect(interrupted.state.receipts).toEqual([
      { memberId: alpha.id, turnId: 'turn-1', status: 'interrupted', summary: 'Stopped by host' },
    ])
    expect(interrupted.state.members.find((member) => member.id === alpha.id)).toMatchObject({
      status: 'idle',
      activeTurnId: null,
    })
    expect(interrupted.state.members.find((member) => member.id === SESSION)).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-2',
    })
    expect(f.calls('interruptTurn')).toHaveLength(1)
    expect(f.calls('interruptTurn')[0].effect).toMatchObject({
      requestId: 'req-1',
      targetMemberId: alpha.id,
      sessionId: 'session-1',
      turnId: 'turn-1',
    })
    expect(f.calls('deliverMessage')).toHaveLength(2)
    expect(f.calls('startTurn')).toHaveLength(2)
    const inspected = await f.supervisor.inspect()
    expect(inspected.dispatches).toHaveLength(6)
    expect(effectTypes(inspected.dispatches)).toEqual([
      'launch-member',
      'deliver-message',
      'start-turn',
      'interrupt-turn',
      'deliver-message',
      'start-turn',
    ])
    expect(inspected.dispatches.every((entry) => entry.status === 'result')).toBe(true)

    const beforeCalls = f.world.calls.length
    const duplicate = await f.supervisor.dispatch(ROOT_ACTOR, {
      type: 'interrupt',
      expectedRevision: 4,
      requestId: 'req-1',
      target: { kind: 'name', name: 'alpha' },
    })
    expect(duplicate).toMatchObject({ status: 'duplicate', event: interrupted.event, revision: 8 })
    expect(f.world.calls.length).toBe(beforeCalls)

    // A not-interrupted result keeps the target running, produces no terminal receipt or notification.
    const other = await createFixture()
    other.world.interruptOutcome = 'not-interrupted'
    other.world.interruptSummary = undefined
    const otherSpawn = await other.supervisor.dispatch(ROOT_ACTOR, spawnCommand())
    const otherAlpha = otherSpawn.state.members.find((member) => member.name === 'alpha')
    const notInterrupted = await other.supervisor.dispatch(ROOT_ACTOR, {
      type: 'interrupt',
      expectedRevision: 4,
      requestId: 'req-ni',
      target: { kind: 'name', name: 'alpha' },
    })
    expect(notInterrupted.status).toBe('applied')
    expect(notInterrupted.revision).toBe(6)
    expect(effectTypes(notInterrupted.execution.executed)).toEqual(['interrupt-turn'])
    expect(notInterrupted.state.interrupts[0].status).toBe('not-interrupted')
    expect(notInterrupted.state.members.find((member) => member.id === otherAlpha.id)).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-1',
    })
    expect(notInterrupted.state.receipts).toEqual([])
    expect(notInterrupted.state.messages.filter((message) => message.kind === 'completion')).toEqual([])
    expect(other.calls('interruptTurn')).toHaveLength(1)
    expect(other.calls('deliverMessage')).toHaveLength(1)
    expect(other.calls('startTurn')).toHaveLength(1)
    expect((await other.supervisor.inspect()).dispatches).toHaveLength(4)
    expect(other.supervisor.sessionId).toBe(SESSION)
    expect(other.supervisor.birth).toBe(BIRTH)
    expect(other.supervisor.rootId).toBe(SESSION)
  })

  it('records port failures and invalid receipts as durable ambiguous outcomes and never retries them automatically', async () => {
    const f = await createFixture()
    f.world.launchHook = async () => {
      throw Object.assign(new Error('session creation result unknown'), { code: 'E_LOST' })
    }
    const failed = await f.supervisor.dispatch(ROOT_ACTOR, spawnCommand())
    expect(failed.status).toBe('applied')
    expect(failed.revision).toBe(1)
    expect(failed.execution.executed).toEqual([])
    expect(failed.execution.ambiguous).toEqual([
      expect.objectContaining({
        effectType: 'launch-member',
        effectKey: 'spawn-alpha-1',
        reason: 'session creation result unknown',
      }),
    ])
    expect(failed.effects).toEqual([expect.objectContaining({ type: 'launch-member' })])
    expect(failed.state.members.find((member) => member.name === 'alpha')).toMatchObject({
      status: 'accepted',
      sessionId: null,
    })
    expect(f.calls('launchMember')).toHaveLength(1)
    const inspected = await f.supervisor.inspect()
    expect(inspected.dispatches).toHaveLength(1)
    expect(inspected.dispatches[0]).toMatchObject({
      status: 'ambiguous',
      reason: 'session creation result unknown',
      receipt: null,
    })
    expect(inspected.ambiguous).toHaveLength(1)
    expect(inspected.unresolved).toEqual([inspected.dispatches[0].dispatchId])

    f.world.launchHook = null
    f.restart()
    const firstRestart = await f.supervisor.execute()
    expect(firstRestart.executed).toEqual([])
    expect(firstRestart.recovered).toEqual([])
    expect(firstRestart.ambiguous).toEqual([])
    expect(f.calls('launchMember')).toHaveLength(1)
    expect((await f.supervisor.replay()).revision).toBe(1)
    await f.supervisor.execute()
    expect(f.calls('launchMember')).toHaveLength(1)
    expect(f.calls('deliverMessage')).toEqual([])
    expect(f.calls('startTurn')).toEqual([])

    // Invalid host receipt shape is also recorded as ambiguous, never reported as a fact.
    const invalid = await createFixture()
    const original = invalid.host.launchMember
    invalid.host.launchMember = async (effect) => {
      await original(effect)
      return { sessionId: 'not a valid session id' }
    }
    const rejectedReceipt = await invalid.supervisor.dispatch(ROOT_ACTOR, spawnCommand())
    expect(rejectedReceipt.status).toBe('applied')
    expect(rejectedReceipt.execution.ambiguous).toEqual([
      expect.objectContaining({ effectType: 'launch-member', reason: expect.stringContaining('invalid') }),
    ])
    expect(rejectedReceipt.state.members.find((member) => member.name === 'alpha').status).toBe('accepted')
    expect(invalid.calls('launchMember')).toHaveLength(1)
    expect((await invalid.supervisor.inspect()).dispatches[0].status).toBe('ambiguous')
    await invalid.supervisor.execute()
    expect(invalid.calls('launchMember')).toHaveLength(1)
  })
})
