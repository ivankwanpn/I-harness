import { expect, it } from 'vitest'
import { HOST, driver, effectsOf, messageById, rootActor } from './support.mjs'

const messageId = 'teammate-report-' + 'a'.repeat(32)

it('allows a host to store one direct child report without claiming a root turn or settling the child', () => {
  const h = driver()
  const { member } = h.spawnLaunched('audit', 'reviewer')
  h.startTurn(member.id, 'work')
  h.send(member.id, { kind: 'id', id: 'root' }, 'Need a fixture', messageId)
  const ack = { type: 'message-acked', memberId: 'root', messageId, inputId: 'teammate:' + messageId, reportOnly: true }
  h.reject(rootActor, ack, 'unauthorized')
  h.reject(HOST, { ...ack, turnId: 'fake' }, 'invalid-command')
  h.apply(HOST, ack)
  h.reopen()
  expect(messageById(h.state, messageId)).toMatchObject({
    from: member.id, to: 'root', delivery: { reportOnly: true, turnId: null },
  })
  expect(h.member('root')).toMatchObject({ status: 'idle', wakeId: null })
  expect(h.member('audit')).toMatchObject({ status: 'running', activeTurnId: 'work' })
  expect(h.state.receipts).toEqual([])
  expect(effectsOf(h.state, 'start-turn')).toHaveLength(0)
  h.finishTurn(member.id, 'work', 'turn-completed', 'Verified')
  expect(effectsOf(h.state, 'deliver-message')).toMatchObject([
    { kind: 'completion', fromMemberId: member.id, toMemberId: 'root', body: 'Verified' },
  ])
  expect(h.member('root').wakeId).not.toBeNull()
})

it('refuses report-only acknowledgement for peer mail and ordinary messages to the lead', () => {
  const h = driver()
  const { member } = h.spawnLaunched('audit', 'reviewer')
  const { member: other } = h.spawnLaunched('build', 'implementer')
  const ack = { type:'message-acked', memberId:other.id, messageId, inputId:'fake', reportOnly:true }
  h.send(member.id, { kind:'id', id:other.id }, 'hello', messageId)
  h.reject(HOST, ack, 'invalid-message')
  h.send(member.id, { kind:'id', id:'root' }, 'hello', 'ordinary')
  h.reject(HOST, { ...ack, messageId:'ordinary', memberId:'root' }, 'invalid-message')
})
