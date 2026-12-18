import { describe, expect, it } from 'vitest'
import {
  TEAMMATE_DISPOSITION_MAX_REASON,
  operatorDispositionRecipients,
  planTeammates,
  replayTeammates,
} from '@ih-neo/teammates'
import { HOST, driver, memberActor, rootActor } from './support.mjs'

function quarantinedAlpha() {
  const h = driver()
  h.spawnLaunched('alpha', 'implementer', { brief: 'Initial' })
  const alpha = h.member('alpha')
  const initial = h.state.messages.find((m) => m.to === alpha.id && m.kind === 'initial')
  h.ack(initial.id, alpha.id, 'in-initial')
  h.startTurn(alpha.id, 'turn-a-1')
  h.send('root', { kind: 'name', name: 'alpha' }, 'acked inbound', 'msg-acked')
  h.ack('msg-acked', alpha.id, 'in-acked')
  h.send('root', { kind: 'name', name: 'alpha' }, 'pending inbound', 'msg-pending')
  h.send(alpha.id, { kind: 'id', id: 'root' }, 'outbound pending', 'msg-out')
  h.apply(memberActor('root'), { type: 'interrupt', requestId: 'req-1', target: { kind: 'id', id: alpha.id } })
  h.apply(HOST, { type: 'recover-quarantine', memberId: alpha.id, code: 'orphan-running' })
  return { h, alpha }
}

const abandon = (alpha, extra = {}) => ({
  type: 'operator-abandon-quarantine',
  memberId: alpha.id,
  turnId: 'turn-a-1',
  code: 'orphan-running',
  reason: '  verified operator decision  ',
  operatorId: 'desktop-window',
  ...extra,
})

describe('operator-abandon-quarantine disposition', () => {
  it('is host-only, protects root, validates reason/operator and exact recovery match', () => {
    const { h, alpha } = quarantinedAlpha()
    const command = abandon(alpha)
    h.reject(memberActor(alpha.id), command, 'unauthorized')
    h.reject(rootActor, command, 'unauthorized')
    h.reject(HOST, abandon(alpha, { memberId: 'root' }), 'root-protected')
    h.reject(HOST, abandon(alpha, { reason: ' \n\t ' }), 'invalid-reason')
    h.reject(HOST, abandon(alpha, { reason: 'x'.repeat(TEAMMATE_DISPOSITION_MAX_REASON + 1) }), 'invalid-reason')
    h.reject(HOST, abandon(alpha, { reason: '\ud800' }), 'invalid-reason')
    h.reject(HOST, abandon(alpha, { operatorId: 'bad operator' }), 'invalid-operator')
    h.reject(HOST, abandon(alpha, { turnId: 'turn-a-2' }), 'recovery-mismatch')
    h.reject(HOST, abandon(alpha, { code: 'dispatch-ambiguous' }), 'recovery-mismatch')
    h.reject(HOST, { ...command, actor: HOST }, 'invalid-command')
    h.reject(HOST, { ...command, outcome: 'abandoned-unknown' }, 'invalid-command')

    const healthy = driver()
    healthy.spawnLaunched('beta')
    const beta = healthy.member('beta')
    healthy.reject(HOST, abandon(beta), 'not-quarantined')

    expect(h.member(alpha.id)).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-a-1',
      recovery: { code: 'orphan-running', turnId: 'turn-a-1' },
      disposition: null,
      lateTerminalFact: null,
    })
  })

  it('records one host event and canonical notices, cancels pending inbound/interrupts, and replays strictly', () => {
    const { h, alpha } = quarantinedAlpha()
    const before = h.state
    const event = h.apply(HOST, abandon(alpha))
    expect(event.event.revision).toBe(before.revision + 1)
    expect(event.event.command.reason).toBe('verified operator decision')
    expect(h.state.revision).toBe(before.revision + 1)
    expect(h.state.version).toBe(1)
    expect(h.member(alpha.id)).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-a-1',
      wakeId: null,
      recovery: { code: 'orphan-running', turnId: 'turn-a-1' },
      disposition: {
        outcome: 'abandoned-unknown',
        code: 'orphan-running',
        turnId: 'turn-a-1',
        operatorId: 'desktop-window',
        reason: 'verified operator decision',
      },
      lateTerminalFact: null,
    })
    expect(h.state.receipts).toEqual(before.receipts)
    expect(h.state.messages.find((m) => m.id === 'msg-acked')).toEqual(before.messages.find((m) => m.id === 'msg-acked'))
    expect(h.state.messages.find((m) => m.id === 'msg-pending')).toMatchObject({ status: 'cancelled' })
    expect(h.state.messages.find((m) => m.id === 'msg-out')).toMatchObject({ status: 'pending' })
    expect(h.state.interrupts.find((i) => i.requestId === 'req-1')).toMatchObject({ status: 'cancelled' })
    const notices = h.state.messages.filter((m) => m.kind === 'operator-disposition')
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      from: alpha.id,
      to: 'root',
      status: 'pending',
      completion: null,
      notice: {
        outcome: 'abandoned-unknown',
        memberId: alpha.id,
        turnId: 'turn-a-1',
        code: 'orphan-running',
        operatorId: 'desktop-window',
        reason: 'verified operator decision',
      },
    })
    expect(notices[0].id).toMatch(/^~tm-d-/)
    expect(notices[0].body).toMatch(/NOT a successful completion/)
    expect(notices[0].body).toMatch(/side effects are unknown/)
    expect(notices[0].body).toMatch(/token cost is unknown/)
    expect(notices[0].body).toMatch(/Do not retry as if no side effects occurred/)
    const effects = planTeammates(h.state)
    expect(effects.some((e) => e.type === 'deliver-message' && e.toMemberId === alpha.id)).toBe(false)
    expect(effects.some((e) => e.type === 'start-turn' && e.memberId === alpha.id)).toBe(false)
    expect(effects.some((e) => e.type === 'interrupt-turn' && e.targetMemberId === alpha.id)).toBe(false)
    expect(effects.some((e) => e.type === 'deliver-message' && e.kind === 'operator-disposition')).toBe(true)
    expect(replayTeammates(h.initial, h.events)).toEqual(h.state)
    h.reject(HOST, abandon(alpha), 'already-disposed')
    h.reject(HOST, abandon(alpha, { reason: 'different' }), 'already-disposed')
    h.reject(HOST, abandon(alpha, { operatorId: 'other-operator' }), 'already-disposed')
  })

  it('keeps only a late terminal audit fact without receipts/messages/effects and rejects conflicts or other operations', () => {
    const { h, alpha } = quarantinedAlpha()
    h.apply(HOST, abandon(alpha))
    const before = h.state
    const beforeEffects = planTeammates(before)
    const late = h.apply(HOST, {
      type: 'turn-completed',
      memberId: alpha.id,
      turnId: 'turn-a-1',
      summary: 'late real completion',
    })
    expect(late.event.revision).toBe(before.revision + 1)
    expect(h.member(alpha.id)).toMatchObject({
      status: 'running',
      activeTurnId: 'turn-a-1',
      recovery: { code: 'orphan-running', turnId: 'turn-a-1' },
      disposition: before.members.find((m) => m.id === alpha.id).disposition,
      lateTerminalFact: { turnId: 'turn-a-1', status: 'completed', summary: 'late real completion' },
    })
    expect(h.state.receipts).toEqual(before.receipts)
    expect(h.state.messages).toEqual(before.messages)
    expect(h.state.interrupts).toEqual(before.interrupts)
    expect(planTeammates(h.state)).toEqual(beforeEffects)
    expect(replayTeammates(h.initial, h.events)).toEqual(h.state)
    h.reject(HOST, { type: 'turn-completed', memberId: alpha.id, turnId: 'turn-a-1', summary: 'late real completion' }, 'duplicate-turn')
    h.reject(HOST, { type: 'turn-failed', memberId: alpha.id, turnId: 'turn-a-1', summary: 'late real completion' }, 'duplicate-turn')
    h.reject(HOST, { type: 'turn-completed', memberId: alpha.id, turnId: 'turn-a-1', summary: 'conflicting summary' }, 'duplicate-turn')
    h.reject(HOST, { type: 'turn-completed', memberId: alpha.id, turnId: 'turn-a-other', summary: 'other' }, 'turn-not-active')
    h.reject(HOST, { type: 'turn-started', memberId: alpha.id, turnId: 'turn-a-2' }, 'member-quarantined')
    h.reject(HOST, { type: 'interrupt-result', requestId: 'req-1', outcome: 'interrupted' }, 'interrupt-not-pending')
    h.reject(memberActor(alpha.id), { type: 'send', messageId: 'msg-after', target: { kind: 'name', name: 'root' }, body: 'no' }, 'member-quarantined')
    h.reject(HOST, { type: 'dispose', memberId: alpha.id }, 'member-quarantined')
    expect(h.member(alpha.id).disposition.outcome).toBe('abandoned-unknown')
  })

  it('selects root plus one distinct healthy non-root parent, never duplicate root and never wakes a quarantined recipient', () => {
    const state = { rootId: 'root', members: [] }
    const member = { id: 'leaf', parentId: 'parent', status: 'running', recovery: { code: 'orphan-running', turnId: 'leaf-1' }, disposition: null }
    const healthy = { id: 'parent', parentId: 'root', status: 'idle', recovery: null, disposition: null }
    expect(operatorDispositionRecipients({ ...state, members: [healthy] }, member)).toEqual(['root', 'parent'])
    // Parent already disposed, blocked/quarantined, accepted or dead is not a recipient; root remains exactly once.
    for (const parent of [
      { ...healthy, recovery: { code: 'dispatch-ambiguous', turnId: 'parent-1' }, status: 'running' },
      { ...healthy, disposition: { outcome: 'abandoned-unknown' } },
      { ...healthy, status: 'accepted' },
      { ...healthy, status: 'dead' },
    ])
      expect(operatorDispositionRecipients({ ...state, members: [parent] }, member)).toEqual(['root'])
    expect(operatorDispositionRecipients({ ...state, members: [healthy] }, { ...member, parentId: 'root' })).toEqual(['root'])
  })
})
