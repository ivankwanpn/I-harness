import { describe, expect, it } from 'vitest'
import {
  TEAMMATE_RECOVERY_CODES,
  getMember,
  pendingMessages,
  planTeammates,
  replayTeammates,
  resolveMember,
  transitionTeammates,
  waitMessages,
} from '@ih-neo/teammates'
import {
  HOST,
  assertDeepFrozen,
  driver,
  effectsOf,
  memberActor,
  messageById,
  rootActor,
} from './support.mjs'

/** Spawn + launch alpha, acknowledge the initial brief and start turn-alpha-1. */
function runningAlpha(brief = 'Initial task') {
  const h = driver()
  h.spawnLaunched('alpha', 'implementer', brief === undefined ? {} : { brief })
  const alpha = h.member('alpha')
  if (brief !== undefined) {
    const initial = h.state.messages.find((m) => m.to === alpha.id && m.kind === 'initial')
    h.ack(initial.id, alpha.id, 'in-alpha-1')
  }
  h.startTurn(alpha.id, 'turn-alpha-1')
  return { h, alpha: h.member('alpha') }
}

function quarantine(h, memberId, code = 'orphan-running') {
  return h.apply(HOST, { type: 'recover-quarantine', memberId, code })
}

describe('recovery quarantine marker', () => {
  it('exposes recovery:null on every healthy member and keeps both host-attested codes', () => {
    expect(TEAMMATE_RECOVERY_CODES).toEqual(['orphan-running', 'dispatch-ambiguous'])
    expect(Object.isFrozen(TEAMMATE_RECOVERY_CODES)).toBe(true)

    const h = driver()
    expect(h.member('root').recovery).toBeNull()
    h.spawn('accepted-only')
    expect(h.member('accepted-only').recovery).toBeNull()
    h.spawnLaunched('alpha')
    expect(h.member('alpha').recovery).toBeNull()
    h.startTurn('alpha', 'turn-a-1')
    expect(h.member('alpha').recovery).toBeNull()

    // Absent the marker, sends, interrupts and terminal facts behave as before.
    h.send('root', { kind: 'name', name: 'alpha' }, 'ordinary running-target mail', 'msg-ordinary')
    const delivered = effectsOf(h.state, 'deliver-message').filter((e) => e.toMemberId === h.member('alpha').id)
    expect(delivered).toHaveLength(1)
    h.finishTurn('alpha', 'turn-a-1', 'turn-completed', 'done')
    expect(h.member('alpha')).toMatchObject({ status: 'idle', recovery: null, activeTurnId: null })
  })

  it('is host-only and rejects member spoofing, overrides and non-running members', () => {
    const { h, alpha } = runningAlpha()
    const base = { type: 'recover-quarantine', memberId: alpha.id, code: 'orphan-running' }

    // Neither the root nor the target member can quarantine through a member actor.
    h.reject(rootActor, base, 'unauthorized')
    h.reject(memberActor(alpha.id), base, 'unauthorized')
    h.reject(memberActor('root'), { ...base, code: 'dispatch-ambiguous' }, 'unauthorized')
    h.reject(null, base, 'invalid-actor')
    h.reject({ kind: 'member', id: alpha.id, host: true }, base, 'invalid-actor')

    // Identity, turnId and marker come from the host actor and stored state only.
    h.reject(HOST, { ...base, actor: HOST }, 'invalid-command')
    h.reject(HOST, { ...base, turnId: 'turn-alpha-2' }, 'invalid-command')
    h.reject(HOST, { ...base, recovery: { code: 'orphan-running', turnId: 'turn-alpha-1' } }, 'invalid-command')
    h.reject(HOST, { ...base, summary: 'operator note' }, 'invalid-command')
    h.reject(HOST, { ...base, code: 'quarantined' }, 'invalid-command')
    h.reject(HOST, { type: 'recover-quarantine', memberId: alpha.id }, 'invalid-command')
    h.reject(HOST, { ...base, memberId: 'bad id' }, 'invalid-member')
    h.reject(HOST, { ...base, memberId: 'missing-member' }, 'member-not-found')

    // Accepted, idle, offline and dead members cannot carry a running-turn quarantine.
    h.spawn('beta')
    h.reject(HOST, { type: 'recover-quarantine', memberId: h.member('beta').id, code: 'orphan-running' }, 'invalid-transition')
    h.reject(HOST, { type: 'recover-quarantine', memberId: 'root', code: 'orphan-running' }, 'invalid-transition')

    const d = driver()
    d.spawnLaunched('offline-one')
    const offline = d.member('offline-one')
    d.apply(HOST, { type: 'member-offline', memberId: offline.id })
    d.reject(HOST, { type: 'recover-quarantine', memberId: offline.id, code: 'orphan-running' }, 'invalid-transition')
    d.spawnLaunched('dead-one')
    const dead = d.member('dead-one')
    d.apply(HOST, { type: 'dispose', memberId: dead.id })
    d.reject(HOST, { type: 'recover-quarantine', memberId: dead.id, code: 'orphan-running' }, 'member-not-live')

    // Nothing above changed the running target or revision.
    expect(h.member(alpha.id)).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-alpha-1',
      wakeId: null,
      recovery: null,
    })

    const before = h.state.revision
    const applied = quarantine(h, alpha.id, 'orphan-running')
    expect(applied.state.revision).toBe(before + 1)
    expect(h.member(alpha.id)).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-alpha-1',
      wakeId: null,
      recovery: { code: 'orphan-running', turnId: 'turn-alpha-1' },
    })
    expect(applied.event.actor).toEqual(HOST)
    expect(applied.event.command).toEqual({
      type: 'recover-quarantine',
      expectedRevision: before,
      memberId: alpha.id,
      code: 'orphan-running',
    })
    expect(getMember(applied.state, alpha.id).recovery).toEqual({
      code: 'orphan-running',
      turnId: 'turn-alpha-1',
    })
    assertDeepFrozen(applied.state)
    assertDeepFrozen(applied.event)

    // Command-level retries are not silently idempotent; exact event duplicates are (replay tests).
    h.reject(HOST, { type: 'recover-quarantine', memberId: alpha.id, code: 'orphan-running' }, 'already-quarantined')
    h.reject(HOST, { type: 'recover-quarantine', memberId: alpha.id, code: 'dispatch-ambiguous' }, 'already-quarantined')

    // A host may quarantine a running root too, with the other recovery code.
    const r = driver()
    r.startTurn('root', 'turn-root-1')
    const rq = quarantine(r, 'root', 'dispatch-ambiguous')
    expect(r.member('root')).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-root-1',
      recovery: { code: 'dispatch-ambiguous', turnId: 'turn-root-1' },
    })
    expect(effectsOf(rq, 'start-turn')).toEqual([])
    expect(effectsOf(rq, 'deliver-message')).toEqual([])
  })
})

describe('quarantine guards while the turn remains running', () => {
  it('suppresses delivery, new turns and interrupts while retaining pending mail and requests', () => {
    const { h, alpha } = runningAlpha()
    h.send('root', { kind: 'id', id: alpha.id }, 'queued follow-up', 'msg-queued-1')
    h.apply(rootActor, { type: 'interrupt', requestId: 'req-1', target: { kind: 'id', id: alpha.id } })

    // Before quarantine both effects are outstanding.
    expect(effectsOf(h.state, 'deliver-message').map((e) => e.messageId)).toEqual(['msg-queued-1'])
    expect(effectsOf(h.state, 'interrupt-turn').map((e) => e.requestId)).toEqual(['req-1'])
    expect(effectsOf(h.state, 'start-turn')).toEqual([])

    const q = quarantine(h, alpha.id, 'dispatch-ambiguous')
    const qState = q.state
    expect(qState.revision).toBe(h.state.revision)
    expect(qState.members.find((m) => m.id === alpha.id).recovery).toEqual({
      code: 'dispatch-ambiguous',
      turnId: 'turn-alpha-1',
    })

    // The complete outbox has no work for the quarantined target, in any category.
    expect(effectsOf(qState, 'deliver-message')).toEqual([])
    expect(effectsOf(qState, 'start-turn')).toEqual([])
    expect(effectsOf(qState, 'interrupt-turn')).toEqual([])
    expect(effectsOf(qState, 'launch-member')).toEqual([])
    expect(planTeammates(qState)).toEqual(q.effects)

    // Pending mail is retained, still unacknowledged and unconsumed; never auto-acked.
    expect(messageById(qState, 'msg-queued-1')).toMatchObject({
      status: 'pending',
      delivery: null,
      completion: null,
      to: alpha.id,
      body: 'queued follow-up',
    })
    expect(pendingMessages(qState, alpha.id).map((m) => m.id)).toEqual(['msg-queued-1'])
    expect(qState.messages.filter((m) => m.to === alpha.id && m.status === 'acknowledged')).toHaveLength(1)

    // The earlier pending interrupt stays pending but unplanned until a host terminal fact.
    expect(qState.interrupts).toMatchObject([
      { requestId: 'req-1', targetId: alpha.id, turnId: 'turn-alpha-1', status: 'pending' },
    ])

    // Quarantined members are still addressable identities for reads, not for new work.
    expect(resolveMember(qState, { kind: 'id', id: alpha.id }).id).toBe(alpha.id)
    expect(resolveMember(qState, { kind: 'name', name: 'alpha' }).id).toBe(alpha.id)
    expect(waitMessages(qState, memberActor(alpha.id))).toEqual([])
    expect(waitMessages(qState, rootActor)).toEqual([])
    expect(waitMessages(qState, HOST)).toEqual([])

    // No new mail, interrupt, turn, offline transition or disposal while flagged.
    const messageCount = qState.messages.length
    h.reject(rootActor, { type: 'send', messageId: 'msg-blocked-id', target: { kind: 'id', id: alpha.id }, body: 'blocked' }, 'target-quarantined')
    h.reject(rootActor, { type: 'send', messageId: 'msg-blocked-name', target: { kind: 'name', name: 'alpha' }, body: 'blocked' }, 'target-quarantined')
    h.reject(memberActor(alpha.id), { type: 'send', messageId: 'msg-blocked-self', target: { kind: 'name', name: 'lead' }, body: 'blocked' }, 'member-quarantined')
    h.reject(memberActor(alpha.id), { type: 'send', messageId: 'msg-blocked-lead', target: { kind: 'id', id: 'root' }, body: 'blocked' }, 'member-quarantined')
    h.reject(rootActor, { type: 'interrupt', requestId: 'req-2', target: { kind: 'name', name: 'alpha' } }, 'target-quarantined')
    h.reject(memberActor(alpha.id), { type: 'interrupt', requestId: 'req-3', target: { kind: 'name', name: 'lead' } }, 'member-quarantined')
    h.reject(HOST, { type: 'turn-started', memberId: alpha.id, turnId: 'turn-alpha-2' }, 'member-quarantined')
    h.reject(HOST, { type: 'member-offline', memberId: alpha.id }, 'member-quarantined')
    h.reject(HOST, { type: 'dispose', memberId: alpha.id }, 'member-quarantined')

    expect(h.state.messages).toHaveLength(messageCount)
    expect(h.member(alpha.id)).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-alpha-1',
      recovery: { code: 'dispatch-ambiguous', turnId: 'turn-alpha-1' },
    })
    expect(h.state.interrupts.filter((i) => i.targetId === alpha.id)).toHaveLength(1)
    expect(effectsOf(h.state, 'deliver-message')).toEqual([])
    expect(effectsOf(h.state, 'start-turn')).toEqual([])
    expect(effectsOf(h.state, 'interrupt-turn')).toEqual([])
  })

  it('blocks a quarantined root from spawning or acting and suppresses mail planned for it', () => {
    const h = driver()
    h.spawnLaunched('alpha', 'implementer', { brief: 'work' })
    const alpha = h.member('alpha')
    const initial = h.state.messages.find((m) => m.kind === 'initial' && m.to === alpha.id)
    h.ack(initial.id, alpha.id, 'in-alpha-1')
    h.startTurn(alpha.id, 'turn-alpha-1')
    h.apply(rootActor, { type: 'interrupt', requestId: 'req-1', target: { kind: 'id', id: alpha.id } })

    // Root starts a turn while the child completes, so completion mail is pending to a running root.
    h.startTurn('root', 'turn-root-1')
    h.apply(HOST, { type: 'interrupt-result', requestId: 'req-1', outcome: 'interrupted', summary: 'stopped' })
    expect(messageById(h.state, h.state.messages.find((m) => m.kind === 'completion').id).status).toBe('pending')
    expect(effectsOf(h.state, 'deliver-message').some((e) => e.toMemberId === 'root')).toBe(true)

    const q = quarantine(h, 'root', 'orphan-running')
    expect(q.state.members.find((m) => m.id === 'root')).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-root-1',
      recovery: { code: 'orphan-running', turnId: 'turn-root-1' },
    })
    expect(effectsOf(q.state, 'deliver-message')).toEqual([])
    expect(effectsOf(q.state, 'start-turn')).toEqual([])
    expect(effectsOf(q.state, 'interrupt-turn')).toEqual([])
    expect(waitMessages(q.state, rootActor)).toEqual([])
    expect(pendingMessages(q.state, 'root')).toHaveLength(1)

    h.reject(rootActor, { type: 'spawn', operationId: 'op-beta', name: 'beta', role: 'reviewer', description: 'beta', kind: 'fresh' }, 'member-quarantined')
    h.reject(rootActor, { type: 'send', messageId: 'msg-root-blocked', target: { kind: 'id', id: alpha.id }, body: 'blocked' }, 'member-quarantined')
    h.reject(memberActor(alpha.id), { type: 'send', messageId: 'msg-to-root-blocked', target: { kind: 'id', id: 'root' }, body: 'blocked' }, 'target-quarantined')
    h.reject(HOST, { type: 'member-offline', memberId: 'root' }, 'member-quarantined')
    h.reject(HOST, { type: 'dispose', memberId: 'root' }, 'member-quarantined')

    // Only a matching root terminal fact settles it; root has no parent notification.
    const completionsBefore = h.state.messages.filter((m) => m.kind === 'completion').length
    const settled = h.apply(HOST, { type: 'turn-failed', memberId: 'root', turnId: 'turn-root-1', summary: 'orphaned' })
    expect(settled.state.members.find((m) => m.id === 'root')).toMatchObject({ status: 'idle', activeTurnId: null, recovery: null })
    expect(settled.state.messages.filter((m) => m.kind === 'completion')).toHaveLength(completionsBefore)
    expect(settled.state.messages.some((m) => m.kind === 'completion' && m.from === 'root')).toBe(false)
  })
})

describe('quarantine settlement', () => {
  it('keeps the marker on mismatched or non-terminal facts, then clears it atomically with the matching receipt', () => {
    const { h, alpha } = runningAlpha()
    h.send('root', { kind: 'id', id: alpha.id }, 'queued follow-up', 'msg-queued-1')
    h.apply(rootActor, { type: 'interrupt', requestId: 'req-1', target: { kind: 'id', id: alpha.id } })
    quarantine(h, alpha.id, 'orphan-running')
    const flaggedRevision = h.state.revision

    // Wrong turn for the right member, right turn for the wrong member, and non-terminal facts cannot clear it.
    h.reject(HOST, { type: 'turn-completed', memberId: alpha.id, turnId: 'turn-other', summary: 'nope' }, 'turn-not-active')
    h.reject(HOST, { type: 'turn-failed', memberId: alpha.id, turnId: 'turn-other', summary: 'nope' }, 'turn-not-active')
    h.reject(HOST, { type: 'turn-stopped', memberId: alpha.id, turnId: 'turn-other' }, 'turn-not-active')
    h.reject(HOST, { type: 'turn-interrupted', memberId: alpha.id, turnId: 'turn-other' }, 'turn-not-active')
    h.reject(HOST, { type: 'turn-completed', memberId: 'root', turnId: 'turn-alpha-1' }, 'turn-not-active')
    h.reject(HOST, { type: 'interrupt-result', requestId: 'req-1', outcome: 'not-interrupted' }, 'member-quarantined')
    h.reject(memberActor(rootActor.id), { type: 'turn-completed', memberId: alpha.id, turnId: 'turn-alpha-1' }, 'unauthorized')
    h.reject(null, { type: 'turn-completed', memberId: alpha.id, turnId: 'turn-alpha-1' }, 'invalid-actor')

    expect(h.state.revision).toBe(flaggedRevision)
    expect(h.member(alpha.id)).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-alpha-1',
      recovery: { code: 'orphan-running', turnId: 'turn-alpha-1' },
    })
    expect(h.state.receipts).toEqual([])
    expect(h.state.messages.some((m) => m.kind === 'completion')).toBe(false)
    expect(effectsOf(h.state, 'deliver-message')).toEqual([])
    expect(effectsOf(h.state, 'start-turn')).toEqual([])
    expect(effectsOf(h.state, 'interrupt-turn')).toEqual([])

    // Matching verified terminal fact clears recovery in the same event as the existing completion behavior.
    const done = h.apply(HOST, {
      type: 'turn-completed',
      memberId: alpha.id,
      turnId: 'turn-alpha-1',
      summary: 'verified finished',
    })
    expect(done.state.revision).toBe(flaggedRevision + 1)
    const settledAlpha = done.state.members.find((m) => m.id === alpha.id)
    expect(settledAlpha).toMatchObject({ status: 'idle', activeTurnId: null, recovery: null })
    expect(settledAlpha.wakeId).toMatch(/^~tm-w-/)
    expect(done.state.receipts).toEqual([
      { memberId: alpha.id, turnId: 'turn-alpha-1', status: 'completed', summary: 'verified finished' },
    ])
    expect(done.state.interrupts).toMatchObject([
      { requestId: 'req-1', targetId: alpha.id, turnId: 'turn-alpha-1', status: 'ended' },
    ])
    expect(h.member('root').wakeId).toMatch(/^~tm-w-/)

    // Queued mail survived untouched and is now delivered/planned again; no auto-ack or consumption.
    expect(messageById(done.state, 'msg-queued-1')).toMatchObject({ status: 'pending', delivery: null })
    const completions = done.state.messages.filter((m) => m.kind === 'completion')
    expect(completions).toHaveLength(1)
    expect(completions[0]).toMatchObject({
      from: alpha.id,
      to: 'root',
      body: 'verified finished',
      status: 'pending',
      delivery: null,
      completion: { outcome: 'completed', summary: 'verified finished' },
    })
    const deliveries = effectsOf(done, 'deliver-message')
    expect(deliveries.map((e) => e.messageId).sort()).toEqual(['msg-queued-1', completions[0].id].sort())
    const starts = effectsOf(done, 'start-turn')
    expect(starts.find((e) => e.memberId === alpha.id)).toMatchObject({
      wakeId: settledAlpha.wakeId,
      pendingMessageIds: ['msg-queued-1'],
      resume: false,
    })
    expect(starts.find((e) => e.memberId === 'root')).toMatchObject({
      wakeId: h.member('root').wakeId,
      pendingMessageIds: [completions[0].id],
      resume: false,
    })
    expect(effectsOf(done, 'interrupt-turn')).toEqual([])
    expect(waitMessages(done.state, memberActor(alpha.id)).map((m) => m.id)).toEqual(['msg-queued-1'])

    // Repeating the same terminal fact is rejected, never a second receipt or notification.
    h.reject(HOST, { type: 'turn-completed', memberId: alpha.id, turnId: 'turn-alpha-1', summary: 'verified finished' }, 'turn-not-active')
    h.reject(HOST, { type: 'turn-failed', memberId: alpha.id, turnId: 'turn-alpha-1' }, 'turn-not-active')
    expect(h.state.receipts).toHaveLength(1)
    expect(h.state.messages.filter((m) => m.kind === 'completion')).toHaveLength(1)

    // The member is healthy again and can be messaged or quarantined on a later turn.
    h.send('root', { kind: 'name', name: 'alpha' }, 'new work after settlement', 'msg-after-1')
    expect(messageById(h.state, 'msg-after-1').status).toBe('pending')
    h.startTurn(alpha.id, 'turn-alpha-2')
    const second = quarantine(h, alpha.id, 'dispatch-ambiguous')
    expect(second.state.members.find((m) => m.id === alpha.id).recovery).toEqual({
      code: 'dispatch-ambiguous',
      turnId: 'turn-alpha-2',
    })
  })

  for (const [type, status] of [
    ['turn-completed', 'completed'],
    ['turn-failed', 'failed'],
    ['turn-stopped', 'stopped'],
    ['turn-interrupted', 'interrupted'],
  ]) {
    it(`clears recovery with a matching ${type} receipt and one parent notification`, () => {
      const { h, alpha } = runningAlpha(undefined)
      quarantine(h, alpha.id, status === 'failed' ? 'dispatch-ambiguous' : 'orphan-running')
      expect(effectsOf(h.state, 'deliver-message')).toEqual([])

      const result = h.apply(HOST, { type, memberId: alpha.id, turnId: 'turn-alpha-1', summary: `terminal ${status}` })
      const member = result.state.members.find((m) => m.id === alpha.id)
      expect(member).toMatchObject({ status: 'idle', activeTurnId: null, recovery: null })
      expect(result.state.receipts).toEqual([
        { memberId: alpha.id, turnId: 'turn-alpha-1', status, summary: `terminal ${status}` },
      ])
      const completions = result.state.messages.filter((m) => m.kind === 'completion')
      expect(completions).toHaveLength(1)
      expect(completions[0].completion).toEqual({ outcome: status, summary: `terminal ${status}` })
      expect(completions[0].status).toBe('pending')
      expect(effectsOf(result, 'deliver-message').map((e) => e.messageId)).toEqual([completions[0].id])
      expect(effectsOf(result, 'start-turn').filter((e) => e.memberId === alpha.id)).toEqual([])
    })
  }

  it('clears recovery when an attested interrupted interrupt-result settles the matching turn', () => {
    const { h, alpha } = runningAlpha(undefined)
    h.apply(rootActor, { type: 'interrupt', requestId: 'req-1', target: { kind: 'id', id: alpha.id } })
    quarantine(h, alpha.id, 'dispatch-ambiguous')
    expect(effectsOf(h.state, 'interrupt-turn')).toEqual([])

    const result = h.apply(HOST, { type: 'interrupt-result', requestId: 'req-1', outcome: 'interrupted', summary: 'operator verified stop' })
    const member = result.state.members.find((m) => m.id === alpha.id)
    expect(member).toMatchObject({ status: 'idle', activeTurnId: null, recovery: null })
    expect(result.state.receipts).toEqual([
      { memberId: alpha.id, turnId: 'turn-alpha-1', status: 'interrupted', summary: 'operator verified stop' },
    ])
    expect(result.state.interrupts).toMatchObject([{ requestId: 'req-1', status: 'interrupted' }])
    const completions = result.state.messages.filter((m) => m.kind === 'completion')
    expect(completions).toHaveLength(1)
    expect(completions[0].completion).toEqual({ outcome: 'interrupted', summary: 'operator verified stop' })
  })
})

describe('quarantine replay and strict validation', () => {
  function quarantinedHistory() {
    const h = driver()
    h.spawnLaunched('alpha', 'implementer', { brief: 'Initial task' })
    const alpha = h.member('alpha')
    const initial = h.state.messages.find((m) => m.kind === 'initial' && m.to === alpha.id)
    h.ack(initial.id, alpha.id, 'in-alpha-1')
    h.startTurn(alpha.id, 'turn-alpha-1')
    h.send('root', { kind: 'id', id: alpha.id }, 'queued follow-up', 'msg-queued-1')
    h.apply(rootActor, { type: 'interrupt', requestId: 'req-1', target: { kind: 'id', id: alpha.id } })
    const q = quarantine(h, alpha.id, 'dispatch-ambiguous')
    return { h, alpha: h.member(alpha.id), q }
  }

  it('replays active and settled quarantine exactly, including exact duplicates, and stays frozen', () => {
    const { h, alpha, q } = quarantinedHistory()
    const midway = h.replay()
    expect(midway.revision).toBe(q.state.revision)
    expect(midway.members.find((m) => m.id === alpha.id)).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-alpha-1',
      recovery: { code: 'dispatch-ambiguous', turnId: 'turn-alpha-1' },
    })
    expect(planTeammates(midway)).toEqual(planTeammates(h.state))
    expect(effectsOf(midway, 'deliver-message')).toEqual([])
    expect(effectsOf(midway, 'start-turn')).toEqual([])
    expect(effectsOf(midway, 'interrupt-turn')).toEqual([])
    assertDeepFrozen(midway)

    const settled = h.apply(HOST, { type: 'turn-completed', memberId: alpha.id, turnId: 'turn-alpha-1', summary: 'finished' })
    expect(h.replay()).toEqual(settled.state)
    assertDeepFrozen(h.replay())

    // Exact duplicate quarantine event immediately after itself and interspersed after later events.
    const duplicateQuarantine = [...h.events.slice(0, q.event.seq), q.event, ...h.events.slice(q.event.seq)]
    expect(replayTeammates(h.initial, JSON.parse(JSON.stringify(duplicateQuarantine)))).toEqual(settled.state)
    expect(h.replay([...h.events, q.event])).toEqual(settled.state)
    expect(h.replay([...h.events, settled.event, q.event, settled.event])).toEqual(settled.state)
    expect(h.replay().receipts).toHaveLength(1)
    expect(h.replay().messages.filter((m) => m.kind === 'completion')).toHaveLength(1)

    // Replaying only the pre-quarantine prefix has no marker and plans delivery again.
    const prefix = replayTeammates(h.initial, JSON.parse(JSON.stringify(h.events.slice(0, q.event.seq - 1))))
    expect(prefix.members.find((m) => m.id === alpha.id).recovery).toBeNull()
    expect(effectsOf(prefix, 'deliver-message').map((e) => e.messageId)).toContain('msg-queued-1')
  })

  it('throws on quarantined history with member attribution, corrupt fields, conflicts or gaps', () => {
    const { h, alpha, q } = quarantinedHistory()
    const index = q.event.seq - 1
    const clone = () => JSON.parse(JSON.stringify(h.events))
    expect(() => replayTeammates(h.initial, clone())).not.toThrow()

    // Member actor spoofing a host-only quarantine event.
    for (const badActor of [memberActor(alpha.id), rootActor, { kind: 'host', id: 'forged' }, { kind: 'model' }, null]) {
      const events = clone()
      events[index].actor = badActor
      expect(() => replayTeammates(h.initial, events)).toThrow(TypeError)
    }

    // Corrupt or extended quarantine command shapes are rejected, never interpreted loosely.
    const commandMutations = [
      (c) => { c.code = 'operator-forced' },
      (c) => { delete c.code },
      (c) => { c.turnId = 'turn-other' },
      (c) => { c.recovery = { code: 'orphan-running', turnId: 'turn-alpha-1' } },
      (c) => { c.actor = HOST },
      (c) => { c.summary = 'operator note' },
      (c) => { delete c.memberId },
      (c) => { c.memberId = 42 },
      (c) => { c.expectedRevision = 'bad' },
    ]
    for (const mutate of commandMutations) {
      const events = clone()
      mutate(events[index].command)
      expect(() => replayTeammates(h.initial, events)).toThrow(TypeError)
    }

    // Extra event fields, conflicting reuse of the quarantine sequence and gaps all throw.
    const extraField = clone()
    extraField[index].recovery = { code: 'orphan-running', turnId: 'turn-alpha-1' }
    expect(() => replayTeammates(h.initial, extraField)).toThrow(TypeError)

    const conflictingCode = clone()
    conflictingCode[index].command.code = 'orphan-running'
    // Re-deciding a first-occurrence event under a different valid code is a consistent alternate history...
    expect(replayTeammates(h.initial, conflictingCode).members.find((m) => m.id === alpha.id).recovery).toEqual({
      code: 'orphan-running',
      turnId: 'turn-alpha-1',
    })
    // ...but reusing the applied quarantine sequence for a different event is a conflict.
    const conflictingReuse = clone()
    conflictingReuse.push({ ...clone()[index], command: { ...clone()[index].command, code: 'orphan-running' } })
    expect(() => replayTeammates(h.initial, conflictingReuse)).toThrow(TypeError)

    const wrongTurn = clone()
    wrongTurn[index].command.expectedRevision = index - 1
    expect(() => replayTeammates(h.initial, wrongTurn)).toThrow(TypeError)

    const gap = clone()
    gap.splice(index - 1, 1)
    expect(() => replayTeammates(h.initial, gap)).toThrow(TypeError)

    const laterQuarantine = clone()
    const terminal = h.apply(HOST, { type: 'turn-completed', memberId: alpha.id, turnId: 'turn-alpha-1', summary: 'finished' })
    expect(() => replayTeammates(h.initial, [...laterQuarantine, q.event, terminal.event])).not.toThrow()
    // Reusing the quarantine sequence for a different applied command conflicts with history.
    const swap = clone()
    swap[index] = JSON.parse(JSON.stringify(terminal.event))
    expect(() => replayTeammates(h.initial, swap)).toThrow(TypeError)
  })
})
