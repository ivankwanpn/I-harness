import { describe, expect, it } from 'vitest'
import {
  pendingMessages,
  planTeammates,
  waitMessages,
} from '@ih-neo/teammates'
import { HOST, driver, effectsOf, memberActor, messageById, rootActor } from './support.mjs'

function inbox() {
  const entries = new Map()
  let nextInputNumber = 1
  return {
    entries,
    dispatch(effect) {
      if (effect.type !== 'deliver-message') throw new Error(`Unexpected effect ${effect.type}`)
      if (entries.has(effect.deliveryKey)) return entries.get(effect.deliveryKey)
      const committed = {
        deliveryKey: effect.deliveryKey,
        messageId: effect.messageId,
        inputId: `target-input-${nextInputNumber++}`,
        turnId: null,
        body: effect.body,
      }
      entries.set(effect.deliveryKey, committed)
      return committed
    },
    get size() {
      return entries.size
    },
  }
}

describe('durable mail delivery and crash recovery', () => {
  it('does not use a new task to wake an offline member', () => {
    const h = driver()
    const { member } = h.spawnLaunched('worker')
    h.apply(HOST, { type: 'member-offline', memberId: member.id })
    const target = { kind: 'id', id: member.id }
    h.reject(rootActor, { type: 'send', messageId: 'new', target, body: 'next', newTask: true }, 'target-not-ready')
    expect(h.send('root', target, 'continue').event.command).not.toHaveProperty('newTask')
  })

  it('replays an explicit root assignment only at an idle boundary; ordinary follow-ups still queue', () => {
    const h = driver()
    const { member: alpha } = h.spawnLaunched('alpha', 'implementer', { brief: 'old task' })
    const command = { type: 'send', target: { kind: 'id', id: alpha.id }, messageId: 'split', body: 'handoff', newTask: true }
    h.reject(rootActor, command, 'target-not-ready')
    const first = h.state.messages.find(m => m.to === alpha.id)
    h.ack(first.id, alpha.id, 'input-old', 'old')
    h.startTurn(alpha.id, 'old')
    h.reject(rootActor, command, 'target-not-ready')
    h.finishTurn(alpha.id, 'old')
    const { member: peer } = h.spawnLaunched('beta')
    h.reject(memberActor(peer.id), command, 'root-required')
    h.reject(rootActor, { ...command, newTask: 'true' })
    const result = h.apply(rootActor, command)
    const outbox = state => planTeammates(state).find(e => e.messageId === 'split')
    expect(outbox(result.state)).toMatchObject({ newTask: true, body: 'handoff', toMemberId: alpha.id })
    expect(outbox(h.reopen())).toEqual(outbox(result.state))
    h.reject(rootActor, { ...command, messageId: 'also' }, 'target-not-ready')
    const follow = h.send('root', command.target, 'newTask: true is only text', 'follow')
    expect(follow.event.command).not.toHaveProperty('newTask')
    expect(h.replay()).toEqual(h.state)
  })

  it('redelivers after a crash before target commit and never inserts twice after target commit', () => {
    const h = driver()
    h.spawnLaunched('alpha', 'implementer', { brief: 'initial brief' })
    const alpha = h.member('alpha')
    const initial = h.state.messages.find((m) => m.to === alpha.id)
    h.ack(initial.id, alpha.id, 'input-initial', 'turn-a1')
    h.startTurn(alpha.id, 'turn-a1')

    // First message: crash after target commit, before durable message-acked event.
    const accepted = h.send('root', { kind: 'id', id: alpha.id }, 'first task', 'msg-first')
    const message = accepted.state.messages.find((m) => m.id === 'msg-first')
    expect(message.status).toBe('pending')
    const delivery = effectsOf(accepted, 'deliver-message')[0]
    expect(delivery).toEqual({
      type: 'deliver-message',
      deliveryKey: '~tm-deliver:msg-first',
      messageId: 'msg-first',
      kind: 'message',
      fromMemberId: 'root',
      toMemberId: alpha.id,
      sessionId: 'session-alpha-1',
      body: 'first task',
      resume: false,
    })

    const targetInbox = inbox()
    const committed = targetInbox.dispatch(delivery)
    expect(targetInbox.size).toBe(1)
    expect(committed).toMatchObject({ deliveryKey: '~tm-deliver:msg-first', messageId: 'msg-first', inputId: 'target-input-1' })

    // Crash: no message-acked event was appended. Replaying durable events still shows pending mail.
    h.reopen()
    expect(messageById(h.state, 'msg-first')).toMatchObject({ status: 'pending', delivery: null })
    const afterCrashPlan = planTeammates(h.state)
    expect(effectsOf(afterCrashPlan, 'deliver-message')).toHaveLength(1)
    expect(effectsOf(afterCrashPlan, 'deliver-message')[0].deliveryKey).toBe(delivery.deliveryKey)
    expect(waitMessages(h.state, memberActor(alpha.id)).map((m) => m.id)).toEqual(['msg-first'])

    // Host reconciles the target history by deliveryKey. Dispatch is idempotent and inserts no duplicate.
    const reconciled = targetInbox.dispatch(effectsOf(afterCrashPlan, 'deliver-message')[0])
    expect(reconciled.inputId).toBe(committed.inputId)
    expect(targetInbox.size).toBe(1)

    // Only now the host records the durable acknowledgement using the committed target input id.
    const acked = h.ack('msg-first', alpha.id, committed.inputId, 'turn-a1')
    expect(messageById(acked.state, 'msg-first')).toMatchObject({
      status: 'acknowledged',
      delivery: { inputId: 'target-input-1', turnId: 'turn-a1' },
    })
    expect(effectsOf(acked, 'deliver-message')).toEqual([])
    expect(targetInbox.size).toBe(1)
    h.reopen()
    expect(effectsOf(h.state, 'deliver-message')).toEqual([])
    expect(targetInbox.size).toBe(1)

    // Second message: crash before target commit. Same delivery key is planned again and committed once.
    const second = h.send('root', { kind: 'id', id: alpha.id }, 'second task', 'msg-second')
    const secondDelivery = effectsOf(second, 'deliver-message')[0]
    expect(secondDelivery.deliveryKey).toBe('~tm-deliver:msg-second')
    h.reopen()
    expect(effectsOf(h.state, 'deliver-message').map((e) => e.deliveryKey)).toEqual(['~tm-deliver:msg-second'])
    const secondCommit = targetInbox.dispatch(effectsOf(h.state, 'deliver-message')[0])
    expect(targetInbox.size).toBe(2)
    expect(secondCommit.inputId).not.toBe(committed.inputId)
    h.ack('msg-second', alpha.id, secondCommit.inputId)
    expect(effectsOf(h.state, 'deliver-message')).toEqual([])
    expect(targetInbox.size).toBe(2)
    expect(h.reopen()).toEqual(h.state)
  })

  it('keeps a durable start-turn request when all inputs were acknowledged before turn-started', () => {
    const h = driver()
    h.spawnLaunched('alpha', 'implementer', { brief: 'initial brief' })
    const alpha = h.member('alpha')
    const initial = h.state.messages.find((m) => m.to === alpha.id)
    const wakeBefore = alpha.wakeId
    expect(wakeBefore).toMatch(/^~tm-w-/)

    // Target commits the input and the host appends message-acked, but crashes before turn-started.
    h.ack(initial.id, alpha.id, 'target-input-1')
    expect(h.member(alpha.id)).toMatchObject({ status: 'idle', wakeId: wakeBefore })
    expect(pendingMessages(h.state, alpha.id)).toEqual([])
    h.reopen()
    expect(h.member(alpha.id)).toMatchObject({ status: 'idle', wakeId: wakeBefore })
    expect(effectsOf(h.state, 'deliver-message')).toEqual([])
    expect(effectsOf(h.state, 'start-turn')).toEqual([
      {
        type: 'start-turn',
        wakeId: wakeBefore,
        memberId: alpha.id,
        sessionId: 'session-alpha-1',
        resume: false,
        pendingMessageIds: [],
      },
    ])
    // Replaying never consumes or invents mail.
    expect(waitMessages(h.state, memberActor(alpha.id))).toEqual([])

    const started = h.startTurn(alpha.id, 'turn-alpha-1')
    expect(effectsOf(started, 'start-turn')).toEqual([])
    expect(h.member(alpha.id)).toMatchObject({ status: 'running', activeTurnId: 'turn-alpha-1', wakeId: null })
    expect(h.reopen()).toEqual(h.state)
  })

  it('delivers multiple pending messages in creation order and removes only acknowledged deliveries', () => {
    const h = driver()
    h.spawnLaunched('alpha', 'implementer', { brief: 'initial brief' })
    const alpha = h.member('alpha')
    const initial = h.state.messages.find((m) => m.to === alpha.id)
    h.startTurn(alpha.id, 'turn-alpha-1')
    h.ack(initial.id, alpha.id, 'input-initial')

    h.send('root', { kind: 'id', id: alpha.id }, 'first', 'msg-1')
    h.send('root', { kind: 'id', id: alpha.id }, 'second', 'msg-2')
    h.send('root', { kind: 'id', id: alpha.id }, 'third', 'msg-3')
    expect(effectsOf(h.state, 'deliver-message').map((e) => e.messageId)).toEqual(['msg-1', 'msg-2', 'msg-3'])
    expect(h.member(alpha.id).wakeId).toBeNull()
    expect(effectsOf(h.state, 'start-turn')).toEqual([])
    expect(waitMessages(h.state, memberActor(alpha.id)).map((m) => m.id)).toEqual(['msg-1', 'msg-2', 'msg-3'])

    // Acknowledge the middle message first: delivery order of the remainder is preserved.
    h.ack('msg-2', alpha.id, 'input-2')
    expect(effectsOf(h.state, 'deliver-message').map((e) => e.messageId)).toEqual(['msg-1', 'msg-3'])
    expect(waitMessages(h.state, memberActor(alpha.id)).map((m) => m.id)).toEqual(['msg-1', 'msg-3'])
    h.ack('msg-1', alpha.id, 'input-1')
    expect(effectsOf(h.state, 'deliver-message').map((e) => e.messageId)).toEqual(['msg-3'])
    h.ack('msg-3', alpha.id, 'input-3')
    expect(effectsOf(h.state, 'deliver-message')).toEqual([])
    expect(waitMessages(h.state, memberActor(alpha.id))).toEqual([])
    expect(messageById(h.state, 'msg-1').delivery.inputId).toBe('input-1')
    expect(messageById(h.state, 'msg-2').delivery.inputId).toBe('input-2')
    expect(messageById(h.state, 'msg-3').delivery.inputId).toBe('input-3')
    expect(h.reopen()).toEqual(h.state)
  })

  it('schedules committed child turns in order without redelivering mail or waking a busy lead', () => {
    const h = driver()
    h.startTurn('root', 'lead-turn')
    const { member } = h.spawnLaunched('alpha', 'test_engineer', { brief: 'Check this.' })
    const initial = h.state.messages[0].id
    const commit = id => h.apply(HOST, {
      type: 'message-acked', memberId: member.id, messageId: id, inputId: id, turnId: id, separateTurn: true,
    })
    commit(initial)
    h.startTurn(member.id, initial)
    for (const id of ['second', 'third']) {
      h.send('root', { kind: 'id', id: member.id }, 'Check ' + id, id)
      commit(id)
    }
    expect(planTeammates(h.reopen())).toEqual([])
    expect(waitMessages(h.state, memberActor(member.id))).toEqual([])
    h.finishTurn(member.id, initial, 'turn-interrupted')
    for (const ids of [['second', 'third'], ['third']]) {
      const before = h.reopen()
      const effects = planTeammates(before)
      expect(effectsOf(effects, 'start-turn')).toMatchObject([
        { memberId: member.id, pendingMessageIds: ids },
      ])
      const [notification] = effectsOf(effects, 'deliver-message')
      expect(notification).toMatchObject({ kind: 'completion', toMemberId: 'root' })
      h.ack(notification.messageId, 'root', notification.messageId, notification.messageId)
      h.startTurn(member.id, ids[0])
      h.finishTurn(member.id, ids[0], ids.length > 1 ? 'turn-failed' : 'turn-completed')
    }
    expect(effectsOf(h.reopen(), 'start-turn')).toEqual([])
    expect(h.state.receipts.map(r => r.turnId)).toEqual([initial, 'second', 'third'])
    h.finishTurn('root', 'lead-turn')
    expect(h.member('root').wakeId).not.toBeNull() // last notification is still pending
  })

  it('preserves earlier child acknowledgements without a separate turn binding on replay', () => {
    const h = driver()
    const { member } = h.spawnLaunched('alpha', 'reviewer', { brief: 'Review this.' })
    const initial = h.state.messages[0].id
    // Legacy custom hosts could already use the same input and turn ids.
    h.ack(initial, member.id, initial, initial)
    expect(effectsOf(h.reopen(), 'start-turn')).toMatchObject([{ pendingMessageIds: [] }])
    h.startTurn(member.id, initial)
    h.send('root', { kind: 'id', id: member.id }, 'More information', 'old-message')
    h.ack('old-message', member.id, 'old-message', 'old-message')
    h.finishTurn(member.id, initial, 'turn-completed')
    h.reopen()
    expect(h.member(member.id)).toMatchObject({ status: 'idle', wakeId: null })
    expect(effectsOf(h.state, 'start-turn').map(e => e.memberId)).toEqual(['root'])
  })

  it('wakes an idle member after a running turn ends with unacknowledged mail still pending', () => {
    const h = driver()
    h.spawnLaunched('alpha', 'implementer', { brief: 'initial brief' })
    const alpha = h.member('alpha')
    const initial = h.state.messages.find((m) => m.to === alpha.id)
    h.startTurn(alpha.id, 'turn-a1')
    h.ack(initial.id, alpha.id, 'input-initial')
    // Mail arrives while the member runs and is committed into the running turn.
    h.send('root', { kind: 'id', id: alpha.id }, 'while running', 'msg-running')
    expect(effectsOf(h.state, 'deliver-message').map((e) => e.messageId)).toEqual(['msg-running'])
    expect(effectsOf(h.state, 'start-turn')).toEqual([])
    h.ack('msg-running', alpha.id, 'input-running')
    expect(effectsOf(h.state, 'deliver-message')).toEqual([])
    const done = h.finishTurn(alpha.id, 'turn-a1', 'turn-completed')
    // No unacknowledged mail: finishing must not create a spurious wake for the child.
    expect(h.member(alpha.id)).toMatchObject({ status: 'idle', wakeId: null })
    expect(effectsOf(done, 'start-turn').filter((e) => e.memberId === alpha.id)).toEqual([])

    // Start another turn, send unacknowledged mail, then let the turn end.
    h.startTurn(alpha.id, 'turn-a2')
    h.send('root', { kind: 'id', id: alpha.id }, 'not yet acknowledged', 'msg-late')
    const ended = h.finishTurn(alpha.id, 'turn-a2', 'turn-completed', 'ended early')
    const late = messageById(h.state, 'msg-late')
    expect(late.status).toBe('pending')
    expect(h.member(alpha.id).wakeId).toMatch(/^~tm-w-/)
    expect(effectsOf(ended, 'deliver-message').find((e) => e.toMemberId === alpha.id).messageId).toBe('msg-late')
    expect(effectsOf(ended, 'start-turn').find((e) => e.memberId === alpha.id)).toMatchObject({
      pendingMessageIds: ['msg-late'],
      resume: false,
    })
  })
})

describe('derived parent completion notification', () => {
  it('is derived once from a terminal receipt, survives offline parent, and is redelivered by stable key', () => {
    const h = driver()
    h.spawnLaunched('alpha', 'implementer', { brief: 'initial brief' })
    const alpha = h.member('alpha')
    const initial = h.state.messages.find((m) => m.to === alpha.id)
    h.startTurn(alpha.id, 'turn-a1')
    h.ack(initial.id, alpha.id, 'input-a1', 'turn-a1')

    // Parent is offline before the child finishes.
    h.apply(HOST, { type: 'member-offline', memberId: 'root' })
    expect(h.member('root')).toMatchObject({ status: 'offline', wakeId: null })
    const done = h.finishTurn(alpha.id, 'turn-a1', 'turn-completed', 'first outcome')
    const completions = done.state.messages.filter((m) => m.kind === 'completion')
    expect(completions).toHaveLength(1)
    const completion = completions[0]
    expect(completion).toMatchObject({
      id: expect.stringMatching(/^~tm-c-/),
      kind: 'completion',
      from: alpha.id,
      to: 'root',
      body: 'first outcome',
      status: 'pending',
      delivery: null,
      completion: { outcome: 'completed', summary: 'first outcome' },
    })
    expect(done.state.receipts).toHaveLength(1)
    expect(h.member('root').status).toBe('offline')
    expect(h.member('root').wakeId).toMatch(/^~tm-w-/)

    const deliver = effectsOf(done, 'deliver-message')
    expect(deliver).toEqual([
      expect.objectContaining({
        deliveryKey: `~tm-deliver:${completion.id}`,
        messageId: completion.id,
        kind: 'completion',
        fromMemberId: alpha.id,
        toMemberId: 'root',
        sessionId: 'session-root',
        body: 'first outcome',
        resume: true,
      }),
    ])
    expect(effectsOf(done, 'start-turn')).toEqual([
      expect.objectContaining({
        memberId: 'root',
        sessionId: 'session-root',
        resume: true,
        pendingMessageIds: [completion.id],
      }),
    ])
    expect(waitMessages(h.state, rootActor).map((m) => m.id)).toEqual([completion.id])
    expect(pendingMessages(h.state, 'root')).toHaveLength(1)

    // Redelivery/replay before ack preserves the same stable id and delivery key.
    h.reopen()
    expect(h.state.messages.filter((m) => m.kind === 'completion')).toHaveLength(1)
    expect(effectsOf(h.state, 'deliver-message')[0].deliveryKey).toBe(deliver[0].deliveryKey)
    const parentInbox = inbox()
    const firstCommit = parentInbox.dispatch(effectsOf(h.state, 'deliver-message')[0])
    h.reopen()
    const secondCommit = parentInbox.dispatch(effectsOf(h.state, 'deliver-message')[0])
    expect(parentInbox.size).toBe(1)
    expect(secondCommit.inputId).toBe(firstCommit.inputId)

    // Host crashes again after target commit; reconciliation ack clears delivery but not the durable wake.
    h.ack(completion.id, 'root', firstCommit.inputId, 'root-turn-1')
    expect(effectsOf(h.state, 'deliver-message')).toEqual([])
    expect(effectsOf(h.state, 'start-turn')).toEqual([
      expect.objectContaining({ memberId: 'root', resume: true, pendingMessageIds: [] }),
    ])
    h.reopen()
    expect(effectsOf(h.state, 'start-turn')).toHaveLength(1)
    h.startTurn('root', 'root-turn-1')
    expect(h.member('root')).toMatchObject({ status: 'running', wakeId: null })

    // Duplicate terminal fact is rejected; no duplicate completion can be derived.
    h.reject(HOST, { type: 'turn-completed', memberId: alpha.id, turnId: 'turn-a1' }, 'turn-not-active')
    expect(h.state.messages.filter((m) => m.kind === 'completion')).toHaveLength(1)

    // A later turn of the same child produces a distinct completion notification, once.
    const followup = h.send('root', { kind: 'id', id: alpha.id }, 'follow-up', 'msg-followup')
    expect(effectsOf(followup, 'start-turn').find((e) => e.memberId === alpha.id)).toBeDefined()
    h.startTurn(alpha.id, 'turn-a2')
    h.ack('msg-followup', alpha.id, 'input-followup', 'turn-a2')
    const secondDone = h.finishTurn(alpha.id, 'turn-a2', 'turn-completed')
    const secondCompletions = secondDone.state.messages.filter((m) => m.kind === 'completion')
    expect(secondCompletions).toHaveLength(2)
    expect(secondCompletions[1].id).not.toBe(completion.id)
    expect(secondCompletions[1]).toMatchObject({
      from: alpha.id,
      to: 'root',
      body: 'completed',
      status: 'pending',
      completion: { outcome: 'completed', summary: null },
    })
    // Root is already running: delivery is queued without a start-turn, and still requires an ack.
    expect(effectsOf(secondDone, 'deliver-message').map((e) => e.messageId)).toEqual([secondCompletions[1].id])
    expect(effectsOf(secondDone, 'start-turn').filter((e) => e.memberId === 'root')).toEqual([])
    expect(waitMessages(h.state, rootActor).map((m) => m.id)).toEqual([secondCompletions[1].id])
    h.ack(secondCompletions[1].id, 'root', 'root-input-2', 'root-turn-1')
    expect(waitMessages(h.state, rootActor)).toEqual([])
    expect(h.reopen()).toEqual(h.state)

    // Finishing a root turn has no parent and therefore never derives a completion message.
    const rootFinished = h.finishTurn('root', 'root-turn-1', 'turn-completed', 'root done')
    expect(rootFinished.state.messages.filter((m) => m.kind === 'completion')).toHaveLength(2)
    expect(rootFinished.state.receipts.at(-1)).toMatchObject({ memberId: 'root', status: 'completed' })
  })

  it('derives distinct failure/stopped/interrupted completion outcomes with one notification each', () => {
    const h = driver()
    h.spawnLaunched('alpha', 'implementer', { brief: 'brief' })
    const alpha = h.member('alpha')
    const initial = h.state.messages.find((m) => m.to === alpha.id)
    h.ack(initial.id, alpha.id, 'in-0')
    for (const [index, type] of ['turn-failed', 'turn-stopped', 'turn-interrupted'].entries()) {
      const turnId = `turn-${index + 1}`
      h.startTurn(alpha.id, turnId)
      const result = h.finishTurn(alpha.id, turnId, type, `${type} summary`)
      const ended = result.state.messages.filter((m) => m.kind === 'completion' && m.from === alpha.id)
      expect(ended).toHaveLength(index + 1)
      const outcome = type.replace('turn-', '')
      expect(ended.at(-1)).toMatchObject({
        kind: 'completion',
        from: alpha.id,
        to: 'root',
        body: `${type} summary`,
        completion: { outcome, summary: `${type} summary` },
      })
      expect(result.state.receipts.at(-1)).toMatchObject({ memberId: alpha.id, turnId, status: outcome })
    }
    expect(h.state.messages.filter((m) => m.kind === 'completion' && m.from === alpha.id)).toHaveLength(3)
    const ids = h.state.messages.filter((m) => m.kind === 'completion' && m.from === alpha.id).map((m) => m.id)
    expect(new Set(ids).size).toBe(3)
  })
})

it('acknowledges a report without manufacturing a lead turn and keeps other mail actionable', () => {
  const h = driver()
  h.spawnLaunched('review', 'reviewer', { brief: 'Inspect limits' })
  const child = h.member('review')
  const first = h.state.messages.find(m => m.to === child.id)
  const passive = { type: 'message-acked', reportOnly: true, inputId: 'observed', memberId: child.id, messageId: first.id }
  h.reject(HOST, passive, 'invalid-message')
  h.ack(first.id, child.id, 'input-a1')
  h.startTurn(child.id, 'check')
  h.finishTurn(child.id, 'check', 'turn-completed', 'Clause 742')
  const completion = h.state.messages.find(m => m.kind === 'completion')
  const ack = { ...passive, memberId: 'root', messageId: completion.id }
  h.reject(rootActor, ack, 'unauthorized')
  h.reject(HOST, { ...ack, turnId: 'invented' }, 'invalid-command')
  h.reject(HOST, { ...ack, reportOnly: 'true' }, 'invalid-command')
  expect(h.member('root').wakeId).not.toBeNull()
  h.apply(HOST, ack)
  h.reopen()
  expect(messageById(h.state, completion.id)).toMatchObject({
    body: 'Clause 742', status: 'acknowledged', delivery: { inputId: 'observed', turnId: null, reportOnly: true },
  })
  expect(h.member('root')).toMatchObject({ status: 'idle', wakeId: null })
  expect(effectsOf(h.state, 'start-turn')).toHaveLength(0)
  expect(h.state.receipts.filter(r => r.memberId === 'root')).toHaveLength(0)

  h.startTurn(child.id, 'again')
  h.finishTurn(child.id, 'again', 'turn-completed', 'Another result')
  const next = h.state.messages.find(m => m.body === 'Another result')
  h.send(child.id, { kind: 'id', id: 'root' }, 'Another live message', 'user-message')
  h.apply(HOST, { ...ack, inputId: 'observed-2', messageId: next.id })
  h.reopen()
  expect(effectsOf(h.state, 'start-turn')).toMatchObject([{ memberId: 'root', pendingMessageIds: ['user-message'] }])
  h.reject(HOST, { ...ack, inputId: 'ordinary', messageId: 'user-message' }, 'invalid-message')
})
