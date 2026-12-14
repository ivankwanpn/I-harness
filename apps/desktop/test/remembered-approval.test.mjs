import { it, expect } from 'vitest'
import { toolApprovals } from '../src/tool-approvals.mjs'
const config = {
  workspace: 'project-a',
  birth: 'original',
  proposalRef: 'branch-a',
  policy: 'ask-changes',
  modelWork: { model: 'economy', fingerprint: 'route-a', files: [{ path: 'account.txt', version: 'a' }] },
}
it('uses a confirmed session grant beyond three calls, rejects retired approvals and stops on revocation', async () => {
  const shows = [],
    notes = [],
    broker = toolApprovals((_id, v) => {
      if (v) shows.push(v)
    }),
    signal = new AbortController().signal
  const begin = (i, source = config, args = '{"x":1}') =>
    broker.ask(
      { name: 'start_readonly_review', id: 'call-' + i, argumentsJson: args },
      { sessionId: 's', inputId: 'input-' + i, start: i, request: i, signal },
      'execute',
      source,
      (v) => notes.push(v),
    )
  const end = (i, decision = 'allow') =>
    broker.committed('s', {
      revision: i + 1,
      fact: {
        type: 'tool/approval',
        inputId: 'input-' + i,
        start: i,
        request: i,
        callId: 'call-' + i,
        decision,
      },
    })
  let p = begin(1)
  const first = shows[0]
  expect(() => broker.decide('s', first.token, 'allow', 'three')).toThrow(
    expect.objectContaining({ code: 'APPROVAL_CLOSED' }),
  )
  expect(broker.get('s')).toEqual(first)
  const ack = broker.decide('s', first.token, 'allow', 'session')
  expect(await p).toBe('allow')
  expect(broker.grants('s', 'original')).toEqual([])
  end(1)
  await ack
  for (const i of [2, 3, 4]) {
    expect(await begin(i)).toBe('allow')
    end(i)
  }
  expect(shows).toHaveLength(1)
  const [active] = broker.grants('s', 'original')
  expect(active.remaining).toBeNull()
  expect(broker.revoke('s', 'original', active.id)).toBe(true)
  expect(broker.grants('s', 'original')).toEqual([])
  p = begin(7)
  const deny = broker.decide('s', shows.at(-1).token, 'deny')
  expect(await p).toBe('deny')
  end(7, 'deny')
  await deny
  expect(notes.map((n) => n.kind)).toEqual([
    'creating-grant',
    'consuming-grant',
    'consuming-grant',
    'consuming-grant',
  ])
  p = begin(5)
  const sticky = broker.decide('s', shows.at(-1).token, 'allow', 'session')
  await p
  end(5)
  await sticky
  p = begin(6, { ...config, modelWork: { ...config.modelWork, fingerprint: 'new-route' } })
  expect(broker.get('s')).not.toBeNull()
  const changed = broker.decide('s', shows.at(-1).token, 'deny')
  await p
  end(6, 'deny')
  await changed
  const [grant] = broker.grants('s', 'original')
  expect(broker.revoke('s', 'different-birth', grant.id)).toBe(false)
  expect(broker.revoke('s', 'original', grant.id)).toBe(true)
  p = begin(7)
  expect(broker.get('s')).not.toBeNull()
  const last = broker.decide('s', shows.at(-1).token, 'deny')
  await p
  end(7, 'deny')
  await last
})
