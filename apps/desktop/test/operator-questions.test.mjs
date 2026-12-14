import { it, expect } from 'vitest'
import { createOperatorQuestions } from '@ih-neo/local-session'
const args = {
  questions: [
    {
      id: 'place',
      label: '位置',
      question: '工作區說明要放哪裡？',
      options: [{ id: 'root', label: '專案根目錄', description: '全專案共用。' }],
    },
  ],
}
const setup = () => {
  let now = 0
  const timers = new Map(),
    events = [],
    a = new AbortController(),
    ctx = {
      sessionId: 'A',
      inputId: 'review',
      start: 2,
      request: 4,
      callId: 'question-one',
      signal: a.signal,
    }
  const broker = createOperatorQuestions((id, item) => events.push({ id, item }), {
    getIdleMs: async () => 100,
    now: () => now,
    schedule: (fn, ms) => {
      const key = {}
      timers.set(key, { due: now + ms, fn })
      return key
    },
    unschedule: (k) => timers.delete(k),
  })
  const tick = (t) => {
    now = t
    for (const { due, fn } of [...timers.values()]) if (due <= now) fn()
  }
  const commit = (result, step = 4, call = 'question-one') =>
    broker.committed('A', {
      revision: step + 1,
      fact: {
        type: 'tool/result',
        inputId: 'review',
        start: 2,
        request: step,
        callId: call,
        content: result.content,
      },
    })
  return { broker, ctx, tick, commit, events, timers, a }
}
it('moves the idle deadline only for operator interaction and never turns absence into an option or an approval', async () => {
  const f = setup(),
    p = f.broker.tool.execute(args, f.ctx)
  await Promise.resolve()
  const q = f.broker.get('A')
  expect(q.deadline).toBe(100)
  f.tick(80)
  expect(f.broker.get('A').deadline).toBe(100)
  expect(f.broker.touch('A', q.token).deadline).toBe(180)
  f.tick(101)
  expect(f.broker.get('A')).not.toBeNull()
  f.tick(180)
  const outcome = await p
  expect(JSON.parse(outcome.content)).toEqual({
    requestId: q.requestId,
    status: 'dismissed',
    reason: 'idle-timeout',
  })
  expect(f.broker.get('A')).toBeNull()
  f.commit(outcome)
  expect(f.timers.size).toBe(0)
  const repeat = JSON.parse(
    (await f.broker.tool.execute(args, { ...f.ctx, request: 7, callId: 'again' })).content,
  )
  expect(repeat).toMatchObject({ status: 'dismissed', reason: 'idle-timeout' })
  expect(repeat.requestId).not.toBe(q.requestId)
})
it('keeps a choice unsubmitted and can commit an explicit free-text reply exactly once', async () => {
  const f = setup(),
    p = f.broker.tool.execute(args, f.ctx)
  await Promise.resolve()
  const q = f.broker.get('A')
  expect(() => f.broker.answer('B', q.token, { requestId: q.requestId, status: 'dismissed' })).toThrow()
  expect(() =>
    f.broker.answer('A', q.token, { requestId: q.requestId, status: 'answered', answers: [] }),
  ).toThrow()
  const response = {
    requestId: q.requestId,
    status: 'answered',
    answers: [{ questionId: 'place', kind: 'text', text: '放在 docs 目錄' }],
  }
  const ack = f.broker.answer('A', q.token, response),
    result = await p
  f.tick(500)
  f.commit(result)
  expect(await ack).toMatchObject({ status: 'answered', revision: 5 })
  expect(f.broker.answer('A', q.token, response)).toEqual(await ack)
  expect(f.timers.size).toBe(0)
})
it('allows an intentional indefinite wait and explicit skip without a synthetic answer', async () => {
  const f = setup(),
    p = f.broker.tool.execute(args, f.ctx)
  await Promise.resolve()
  const q = f.broker.get('A')
  f.broker.reconfigure(null)
  f.tick(99999)
  expect(f.broker.get('A').deadline).toBeNull()
  const reply = { requestId: q.requestId, status: 'dismissed' },
    ack = f.broker.answer('A', q.token, reply),
    result = await p
  expect(JSON.parse(result.content)).toEqual(reply)
  f.commit(result)
  await ack
  expect(f.broker.get('A')).toBeNull()
})
