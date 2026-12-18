import { describe, expect, it } from 'vitest'
import { transitionTeammates } from '@ih-neo/teammates'
import { teammatesDispatchId } from '../src/teammates-ledger.mjs'
import {
  ROOT_ACTOR,
  createFixture,
  memberActor,
  spawnCommand,
} from './teammates-fixture.mjs'

const effectTypes = (list) => list.map((item) => item.effectType ?? item.type)

async function spawnRunning(f) {
  const spawned = await f.supervisor.dispatch(ROOT_ACTOR, spawnCommand())
  expect(spawned.status).toBe('applied')
  expect(spawned.revision).toBe(4)
  return spawned.state.members.find((member) => member.name === 'alpha')
}

async function childIdleRootRunning(f) {
  const alpha = await spawnRunning(f)
  const done = await f.supervisor.report({
    type: 'turn-completed',
    expectedRevision: 4,
    memberId: alpha.id,
    turnId: 'turn-1',
  })
  expect(done.status).toBe('applied')
  expect(done.revision).toBe(7)
  return alpha
}

describe('crash recovery at durable dispatch boundaries', () => {
  it('resumes fresh launch effects once after a crash following the durable spawn transition', async () => {
    const f = await createFixture()
    f.storage.fail({ journal: 'events', phase: 'after', rowKind: 'event' })
    await expect(f.supervisor.dispatch(ROOT_ACTOR, spawnCommand())).rejects.toThrow('synthetic crash')
    expect((await f.ledger().read()).state.revision).toBe(1)
    expect(await f.ledger().readDispatches()).toEqual([])
    expect(f.world.calls).toEqual([])

    f.restart()
    const execution = await f.supervisor.execute()
    expect(effectTypes(execution.executed)).toEqual(['launch-member', 'deliver-message', 'start-turn'])
    expect(f.calls('launchMember')).toHaveLength(1)
    expect(f.calls('deliverMessage')).toHaveLength(1)
    expect(f.calls('startTurn')).toHaveLength(1)
    const inspected = await f.supervisor.inspect()
    expect(inspected.revision).toBe(4)
    expect(inspected.dispatches.map((entry) => entry.status)).toEqual(['result', 'result', 'result'])
    expect(inspected.effects).toEqual([])
    expect(inspected.unresolved).toEqual([])
    expect(inspected.state.members.find((member) => member.name === 'alpha')).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-1',
    })
  })

  it('treats a crash before the intent as never handed to the host and executes it on restart', async () => {
    const f = await createFixture()
    f.storage.fail({ journal: 'dispatches', phase: 'before', rowKind: 'intent' })
    await expect(f.supervisor.dispatch(ROOT_ACTOR, spawnCommand())).rejects.toThrow('synthetic crash')
    expect((await f.ledger().read()).state.revision).toBe(1)
    expect(await f.ledger().readDispatches()).toEqual([])
    expect(f.world.calls).toEqual([])

    f.restart()
    const execution = await f.supervisor.execute()
    expect(effectTypes(execution.executed)).toEqual(['launch-member', 'deliver-message', 'start-turn'])
    expect(f.calls('launchMember')).toHaveLength(1)
    expect(f.calls('deliverMessage')).toHaveLength(1)
    expect(f.calls('startTurn')).toHaveLength(1)
    await expect(f.supervisor.replay()).resolves.toMatchObject({ revision: 4 })
  })

  it('fences a durable intent with no host call after restart and never executes it automatically', async () => {
    const f = await createFixture()
    f.storage.fail({ journal: 'dispatches', phase: 'after', rowKind: 'intent' })
    await expect(f.supervisor.dispatch(ROOT_ACTOR, spawnCommand())).rejects.toThrow('synthetic crash')
    expect((await f.ledger().read()).state.revision).toBe(1)
    const entries = await f.ledger().readDispatches()
    expect(entries).toHaveLength(1)
    expect(entries[0]).toMatchObject({ status: 'intent', effectType: 'launch-member' })
    expect(f.world.calls).toEqual([])

    f.restart()
    const first = await f.supervisor.execute()
    expect(first.executed).toEqual([])
    expect(first.recovered).toEqual([])
    expect(first.ambiguous).toEqual([
      expect.objectContaining({ effectType: 'launch-member', effectKey: 'spawn-alpha-1' }),
    ])
    expect(f.world.calls).toEqual([])
    await f.supervisor.execute()
    expect(f.world.calls).toEqual([])
    const inspected = await f.supervisor.inspect()
    expect(inspected.revision).toBe(1)
    expect(inspected.dispatches[0]).toMatchObject({ status: 'ambiguous', receipt: null })
    expect(inspected.ambiguous).toHaveLength(1)
    expect(inspected.unresolved).toEqual([inspected.dispatches[0].dispatchId])
    expect(inspected.state.members.find((member) => member.name === 'alpha')).toMatchObject({
      status: 'accepted',
      sessionId: null,
    })
  })

  it('never repeats launchMember when the port completed but its result was not persisted', async () => {
    const f = await createFixture()
    f.storage.fail({ journal: 'dispatches', phase: 'before', rowKind: 'result' })
    await expect(f.supervisor.dispatch(ROOT_ACTOR, spawnCommand())).rejects.toThrow('synthetic crash')
    expect((await f.ledger().read()).state.revision).toBe(1)
    expect((await f.ledger().readDispatches())[0].status).toBe('intent')
    expect(f.calls('launchMember')).toHaveLength(1)

    f.restart()
    const execution = await f.supervisor.execute()
    expect(execution.executed).toEqual([])
    expect(execution.recovered).toEqual([])
    expect(execution.ambiguous).toHaveLength(1)
    expect(f.calls('launchMember')).toHaveLength(1)
    expect(f.calls('deliverMessage')).toEqual([])
    expect(f.calls('startTurn')).toEqual([])
    const inspected = await f.supervisor.inspect()
    expect(inspected.revision).toBe(1)
    expect(inspected.dispatches[0]).toMatchObject({ status: 'ambiguous', receipt: null })
    expect(inspected.effects).toHaveLength(1)
    await f.supervisor.execute()
    expect(f.calls('launchMember')).toHaveLength(1)
  })

  it('reconciles a durable launch result to member-launched after restart and continues without recalling launchMember', async () => {
    const f = await createFixture()
    f.storage.fail({ journal: 'dispatches', phase: 'after', rowKind: 'result' })
    await expect(f.supervisor.dispatch(ROOT_ACTOR, spawnCommand())).rejects.toThrow('synthetic crash')
    expect((await f.ledger().read()).state.revision).toBe(1)
    expect((await f.ledger().readDispatches())[0]).toMatchObject({
      status: 'result',
      receipt: { sessionId: 'session-1' },
    })
    expect(f.calls('launchMember')).toHaveLength(1)

    f.restart()
    const execution = await f.supervisor.execute()
    expect(effectTypes(execution.executed)).toEqual(['deliver-message', 'start-turn'])
    expect(effectTypes(execution.recovered)).toEqual([
      'launch-member',
      'deliver-message',
      'start-turn',
    ])
    expect(execution.recovered[0]).toMatchObject({ status: 'applied' })
    expect(f.calls('launchMember')).toHaveLength(1)
    expect(f.calls('deliverMessage')).toHaveLength(1)
    expect(f.calls('startTurn')).toHaveLength(1)
    const inspected = await f.supervisor.inspect()
    expect(inspected.revision).toBe(4)
    expect(inspected.events.map((event) => event.command.type)).toEqual([
      'spawn',
      'member-launched',
      'message-acked',
      'turn-started',
    ])
    expect(inspected.dispatches.map((entry) => entry.status)).toEqual(['result', 'result', 'result'])
    expect(inspected.unresolved).toEqual([])
  })

  it('continues delivery and turn start after a crash following the launch fact without recalling launchMember', async () => {
    const f = await createFixture()
    f.world.launchHook = async () => {
      f.storage.fail({ journal: 'events', phase: 'after', rowKind: 'event' })
    }
    await expect(f.supervisor.dispatch(ROOT_ACTOR, spawnCommand())).rejects.toThrow('synthetic crash')
    const mid = await f.ledger().read()
    expect(mid.state.revision).toBe(2)
    expect(mid.state.members.find((member) => member.name === 'alpha')).toMatchObject({
      status: 'idle',
      sessionId: 'session-1',
      activeTurnId: null,
    })
    expect(f.calls('launchMember')).toHaveLength(1)
    expect(f.calls('deliverMessage')).toEqual([])
    expect(f.calls('startTurn')).toEqual([])

    f.restart()
    const execution = await f.supervisor.execute()
    expect(effectTypes(execution.executed)).toEqual(['deliver-message', 'start-turn'])
    expect(f.calls('launchMember')).toHaveLength(1)
    expect(f.calls('deliverMessage')).toHaveLength(1)
    expect(f.calls('startTurn')).toHaveLength(1)
    const inspected = await f.supervisor.inspect()
    expect(inspected.revision).toBe(4)
    expect(inspected.effects).toEqual([])
    expect(inspected.unresolved).toEqual([])
  })

  it('fences an unconfirmed delivery intent without retrying deliverMessage, while wait remains read-only', async () => {
    const f = await createFixture()
    await spawnRunning(f)
    f.storage.fail({ journal: 'dispatches', phase: 'before', rowKind: 'result' })
    await expect(
      f.supervisor.dispatch(ROOT_ACTOR, {
        type: 'send',
        expectedRevision: 4,
        messageId: 'msg-crash-1',
        target: { kind: 'name', name: 'alpha' },
        body: 'Deliver through a crashing host',
      }),
    ).rejects.toThrow('synthetic crash')
    const mid = await f.ledger().read()
    expect(mid.state.revision).toBe(5)
    expect(mid.state.messages.find((message) => message.id === 'msg-crash-1')).toMatchObject({
      status: 'pending',
      delivery: null,
    })
    expect(f.calls('deliverMessage')).toHaveLength(2)

    f.restart()
    const execution = await f.supervisor.execute()
    expect(execution.executed).toEqual([])
    expect(execution.recovered).toEqual([])
    expect(execution.ambiguous).toEqual([
      expect.objectContaining({ effectType: 'deliver-message', effectKey: '~tm-deliver:msg-crash-1' }),
    ])
    expect(f.calls('deliverMessage')).toHaveLength(2)
    const actor = memberActor(mid.state, 'alpha')
    const firstWait = await f.supervisor.wait(actor)
    const secondWait = await f.supervisor.wait(actor)
    expect(firstWait.map((message) => message.id)).toEqual(['msg-crash-1'])
    expect(secondWait).toEqual(firstWait)
    expect(f.calls('deliverMessage')).toHaveLength(2)
    expect((await f.supervisor.plan()).map((effect) => effect.deliveryKey)).toEqual([
      '~tm-deliver:msg-crash-1',
    ])
    await f.supervisor.execute()
    expect(f.calls('deliverMessage')).toHaveLength(2)
    expect((await f.supervisor.inspect()).ambiguous).toHaveLength(1)
  })

  it('fences delivery after a crash following its durable intent, and de-duplicates after a crash following its result', async () => {
    const beforePort = await createFixture()
    await spawnRunning(beforePort)
    beforePort.storage.fail({ journal: 'dispatches', phase: 'after', rowKind: 'intent' })
    await expect(
      beforePort.supervisor.dispatch(ROOT_ACTOR, {
        type: 'send',
        expectedRevision: 4,
        messageId: 'msg-before-port',
        target: { kind: 'name', name: 'alpha' },
        body: 'Intent only',
      }),
    ).rejects.toThrow('synthetic crash')
    expect((await beforePort.ledger().read()).state.revision).toBe(5)
    expect(beforePort.calls('deliverMessage')).toHaveLength(1)
    beforePort.restart()
    const beforePortExecution = await beforePort.supervisor.execute()
    expect(beforePortExecution.executed).toEqual([])
    expect(beforePortExecution.ambiguous).toHaveLength(1)
    expect(beforePort.calls('deliverMessage')).toHaveLength(1)
    expect(
      (await beforePort.ledger().read()).state.messages.find((message) => message.id === 'msg-before-port'),
    ).toMatchObject({ status: 'pending', delivery: null })

    const afterResult = await createFixture()
    await spawnRunning(afterResult)
    afterResult.storage.fail({ journal: 'dispatches', phase: 'after', rowKind: 'result' })
    await expect(
      afterResult.supervisor.dispatch(ROOT_ACTOR, {
        type: 'send',
        expectedRevision: 4,
        messageId: 'msg-after-result',
        target: { kind: 'name', name: 'alpha' },
        body: 'Committed target input',
      }),
    ).rejects.toThrow('synthetic crash')
    const afterMid = await afterResult.ledger().read()
    expect(afterMid.state.revision).toBe(5)
    expect(afterMid.state.messages.find((message) => message.id === 'msg-after-result')).toMatchObject({
      status: 'pending',
      delivery: null,
    })
    expect(afterResult.calls('deliverMessage')).toHaveLength(2)
    afterResult.restart()
    const afterExecution = await afterResult.supervisor.execute()
    expect(afterExecution.executed).toEqual([])
    expect(effectTypes(afterExecution.recovered)).toEqual(['deliver-message'])
    expect(afterResult.calls('deliverMessage')).toHaveLength(2)
    const recovered = await afterResult.supervisor.replay()
    expect(recovered.revision).toBe(6)
    expect(recovered.state.messages.find((message) => message.id === 'msg-after-result')).toMatchObject({
      status: 'acknowledged',
      delivery: { inputId: 'input-2', turnId: null },
    })
    expect((await afterResult.supervisor.inspect()).unresolved).toEqual([])
  })

  it('never repeats startTurn when its intent is ambiguous or its durable result needs fact recovery', async () => {
    const beforeResult = await createFixture()
    await childIdleRootRunning(beforeResult)
    const send = {
      type: 'send',
      expectedRevision: 7,
      messageId: 'msg-start-crash',
      target: { kind: 'name', name: 'alpha' },
      body: 'Start another turn',
    }
    const predicted = transitionTeammates((await beforeResult.supervisor.replay()).state, ROOT_ACTOR, send)
    const startEffect = predicted.effects.find((effect) => effect.type === 'start-turn')
    const startDispatchId = teammatesDispatchId(beforeResult.ledger().headerDigest, startEffect)
    beforeResult.storage.fail({
      journal: 'dispatches',
      phase: 'before',
      rowKind: 'result',
      dispatchId: startDispatchId,
    })
    await expect(beforeResult.supervisor.dispatch(ROOT_ACTOR, send)).rejects.toThrow('synthetic crash')
    const mid = await beforeResult.ledger().read()
    expect(mid.state.revision).toBe(9)
    expect(mid.state.messages.find((message) => message.id === 'msg-start-crash').status).toBe('acknowledged')
    expect(beforeResult.calls('startTurn')).toHaveLength(3)
    expect(beforeResult.calls('deliverMessage')).toHaveLength(3)
    beforeResult.restart()
    const ambiguous = await beforeResult.supervisor.execute()
    expect(ambiguous.executed).toEqual([])
    expect(ambiguous.ambiguous).toEqual([
      expect.objectContaining({ effectType: 'start-turn', effectKey: startEffect.wakeId }),
    ])
    expect(beforeResult.calls('startTurn')).toHaveLength(3)
    expect((await beforeResult.supervisor.inspect()).state.members.find((member) => member.name === 'alpha')).toMatchObject({
      status: 'idle',
    })
    expect((await beforeResult.supervisor.inspect()).unresolved).toHaveLength(1)

    const afterResult = await createFixture()
    await childIdleRootRunning(afterResult)
    const predictedAfter = transitionTeammates((await afterResult.supervisor.replay()).state, ROOT_ACTOR, send)
    const startEffectAfter = predictedAfter.effects.find((effect) => effect.type === 'start-turn')
    const startDispatchIdAfter = teammatesDispatchId(afterResult.ledger().headerDigest, startEffectAfter)
    afterResult.storage.fail({
      journal: 'dispatches',
      phase: 'after',
      rowKind: 'result',
      dispatchId: startDispatchIdAfter,
    })
    await expect(afterResult.supervisor.dispatch(ROOT_ACTOR, send)).rejects.toThrow('synthetic crash')
    expect((await afterResult.ledger().read()).state.revision).toBe(9)
    expect(afterResult.calls('startTurn')).toHaveLength(3)
    afterResult.restart()
    const recovered = await afterResult.supervisor.execute()
    expect(recovered.executed).toEqual([])
    expect(effectTypes(recovered.recovered)).toEqual(['start-turn'])
    expect(afterResult.calls('startTurn')).toHaveLength(3)
    const final = await afterResult.supervisor.inspect()
    expect(final.revision).toBe(10)
    expect(final.state.members.find((member) => member.name === 'alpha')).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-3',
    })
    expect(final.effects).toEqual([])
    expect(final.unresolved).toEqual([])
  })

  it('never repeats interruptTurn across an ambiguous intent or a durable result awaiting interrupt-result recovery', async () => {
    const beforeResult = await createFixture()
    const alphaBefore = await spawnRunning(beforeResult)
    const interrupt = {
      type: 'interrupt',
      expectedRevision: 4,
      requestId: 'req-crash-1',
      target: { kind: 'name', name: 'alpha' },
    }
    const predicted = transitionTeammates((await beforeResult.supervisor.replay()).state, ROOT_ACTOR, interrupt)
    const interruptEffect = predicted.effects[0]
    const interruptDispatchId = teammatesDispatchId(beforeResult.ledger().headerDigest, interruptEffect)
    beforeResult.storage.fail({
      journal: 'dispatches',
      phase: 'before',
      rowKind: 'result',
      dispatchId: interruptDispatchId,
    })
    await expect(beforeResult.supervisor.dispatch(ROOT_ACTOR, interrupt)).rejects.toThrow('synthetic crash')
    expect(beforeResult.calls('interruptTurn')).toHaveLength(1)
    expect((await beforeResult.ledger().read()).state.interrupts[0].status).toBe('pending')
    beforeResult.restart()
    const ambiguous = await beforeResult.supervisor.execute()
    expect(ambiguous.executed).toEqual([])
    expect(ambiguous.ambiguous).toEqual([
      expect.objectContaining({ effectType: 'interrupt-turn', effectKey: 'req-crash-1' }),
    ])
    expect(beforeResult.calls('interruptTurn')).toHaveLength(1)
    const stillRunning = await beforeResult.supervisor.inspect()
    expect(stillRunning.revision).toBe(5)
    expect(stillRunning.state.members.find((member) => member.id === alphaBefore.id)).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-1',
    })
    expect(stillRunning.state.messages.filter((message) => message.kind === 'completion')).toEqual([])
    expect(stillRunning.ambiguous).toHaveLength(1)

    const afterResult = await createFixture()
    const alphaAfter = await spawnRunning(afterResult)
    const predictedAfter = transitionTeammates((await afterResult.supervisor.replay()).state, ROOT_ACTOR, interrupt)
    const interruptEffectAfter = predictedAfter.effects[0]
    const interruptDispatchIdAfter = teammatesDispatchId(afterResult.ledger().headerDigest, interruptEffectAfter)
    afterResult.storage.fail({
      journal: 'dispatches',
      phase: 'after',
      rowKind: 'result',
      dispatchId: interruptDispatchIdAfter,
    })
    await expect(afterResult.supervisor.dispatch(ROOT_ACTOR, interrupt)).rejects.toThrow('synthetic crash')
    expect(afterResult.calls('interruptTurn')).toHaveLength(1)
    expect((await afterResult.ledger().read()).state.revision).toBe(5)
    expect((await afterResult.ledger().read()).state.interrupts[0].status).toBe('pending')
    afterResult.restart()
    const recovered = await afterResult.supervisor.execute()
    expect(effectTypes(recovered.executed)).toEqual(['deliver-message', 'start-turn'])
    expect(effectTypes(recovered.recovered)).toEqual([
      'interrupt-turn',
      'deliver-message',
      'start-turn',
    ])
    expect(afterResult.calls('interruptTurn')).toHaveLength(1)
    expect(afterResult.calls('deliverMessage')).toHaveLength(2)
    expect(afterResult.calls('startTurn')).toHaveLength(2)
    const final = await afterResult.supervisor.inspect()
    expect(final.revision).toBe(8)
    expect(final.state.interrupts[0].status).toBe('interrupted')
    expect(final.state.members.find((member) => member.id === alphaAfter.id)).toMatchObject({
      status: 'idle',
      activeTurnId: null,
    })
    expect(final.state.members.find((member) => member.id === 'teammates-local-session')).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-2',
    })
    expect(final.state.receipts).toEqual([
      {
        memberId: alphaAfter.id,
        turnId: 'turn-1',
        status: 'interrupted',
        summary: 'Stopped by host',
      },
    ])
    expect(final.unresolved).toEqual([])
    await afterResult.supervisor.execute()
    expect(afterResult.calls('interruptTurn')).toHaveLength(1)
  })
})
