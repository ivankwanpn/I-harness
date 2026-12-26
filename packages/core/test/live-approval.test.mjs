import { expect, it, onTestFinished, vi } from 'vitest'
import { completedTextTurns, decodeTurnFact, openTextSession, replayTextHistory } from '@ih-neo/core'

const call = (id, name = 'inspect') => ({ id, name, argumentsJson: '{}' })
const tool = (name, execute, options) => ({
  definition: { name, description: name, inputSchema: { type: 'object' } },
  effect: 'read',
  execute,
  ...options,
})
const end = { type: 'end' }
const done = { content: 'done' }
const batch = (...calls) => ({ type: 'tools', calls })
const state = (policy, revision = 2) => ({ inputId: 'a', start: 2, revision, policy })
const change = (s, policy, revision = s.approvalState().revision) => s.setApproval('a', 2, revision, policy)
const events = (records, type) => records.filter((r) => r.fact.type === type).map((r) => r.fact)

function memory(records = []) {
  const observers = new Set()
  return {
    records,
    sessionId: 'fixture',
    supportsToolFacts: true,
    async read() {
      return structuredClone(records)
    },
    subscribe(listener) {
      observers.add(listener)
      return () => observers.delete(listener)
    },
    async append(after, fact) {
      if (after !== records.length) throw Error('stale append')
      const record = { revision: after + 1, fact: structuredClone(fact) }
      records.push(record)
      for (const listener of observers) listener(structuredClone(record))
      return record
    },
  }
}

async function open({
  journal = memory(),
  calls = [call('one')],
  generate = vi.fn(async (req) =>
    req.inputId === 'a' && req.messages.at(-1).role === 'user' ? batch(...calls) : end,
  ),
  execute = vi.fn(async () => done),
  tools = [tool('inspect', execute)],
  requestApproval = vi.fn(async () => 'allow'),
  ...options
} = {}) {
  const session = await openTextSession(journal, { generate }, { tools, requestApproval, ...options })
  onTestFinished(() => session.close())
  return { session, records: journal.records, generate, execute, requestApproval }
}

it('changes the next dispatch during generation without resending, editing admission or changing model steps', async () => {
  const issued = Promise.withResolvers()
  const release = Promise.withResolvers()
  const generate = vi.fn(async (req, emit) => {
    if (req.inputId === 'a' && req.step === req.start) {
      issued.resolve(req)
      await release.promise
      emit('looking')
      return batch(call('one'))
    }
    emit('answer')
    return end
  })
  const { session, records, requestApproval, execute } = await open({ generate })
  expect(session.approvalState()).toBeUndefined()
  await session.submit('a', 'first')
  const first = await issued.promise
  try {
    expect(session.approvalState()).toEqual(state('scoped'))
    expect(Object.isFrozen(session.approvalState())).toBe(true)
    await session.submit('b', 'next')
    const changed = await change(session, 'ask-all')
    expect(changed).toEqual(state('ask-all', 4))
    expect(session.approvalState()).toEqual(changed)
    expect(await change(session, 'ask-all')).toEqual(changed)
    expect(records[3].fact).toEqual({
      type: 'turn/approval-policy',
      inputId: 'a',
      start: 2,
      previousRevision: 2,
      policy: 'ask-all',
    })
    expect(first.signal.aborted).toBe(false)
    expect(first.approval).toBeUndefined()
    expect(generate).toHaveBeenCalledOnce()
    expect((await session.submit('a', 'first', { approval: 'scoped' })).approval).toBeUndefined()
    await expect(session.submit('a', 'first', { approval: 'ask-all' })).rejects.toMatchObject({
      code: 'INPUT_ID_CONFLICT',
    })
  } finally {
    release.resolve()
  }
  await session.settled('b')
  expect(session.approvalState()).toBeUndefined()
  expect(execute).toHaveBeenCalledOnce()
  expect(requestApproval).toHaveBeenCalledOnce()
  expect(requestApproval.mock.calls[0][3]).toEqual({
    policy: 'ask-all',
    revision: 4,
    confirmEachCall: false,
    reevaluated: false,
  })
  expect(generate.mock.calls.map(([req]) => req.step)).toEqual([2, 7, 9])
  const [firstTurn, nextTurn] = completedTextTurns(records)
  expect(firstTurn.revisions).toEqual([1, 5, 7, 8])
  expect(firstTurn.messages.map((m) => m.content)).toEqual(['first', 'looking', 'done', 'answer'])
  expect(nextTurn.messages.map((m) => m.content)).toEqual(['next', 'answer'])
  expect(replayTextHistory(records)).toEqual(session.snapshot())
  expect(session.input('b').approval).toBeUndefined()
})

it('orders a switch from the request receipt before dispatch and records even an implicit allow', async () => {
  const execute = vi.fn(async () => done)
  const { session, records, requestApproval } = await open({
    calls: [call('missing', 'absent'), call('read'), call('write', 'edit'), call('confirm', 'special')],
    tools: [
      tool('inspect', execute),
      tool('edit', execute, { effect: 'write' }),
      tool('special', execute, { confirmEachCall: true }),
    ],
  })
  session.subscribe(({ record }) => {
    if (record?.fact.type === 'tool/request') return change(session, 'ask-changes')
  })
  await session.submit('a', 'task', { approval: 'ask-all' })
  expect((await session.settled('a')).status).toBe('completed')
  expect(requestApproval.mock.calls.map(([c, , effect, info]) => [c.id, effect, info])).toEqual([
    ['write', 'write', { policy: 'ask-changes', revision: 4, confirmEachCall: false, reevaluated: false }],
    ['confirm', 'read', { policy: 'ask-changes', revision: 4, confirmEachCall: true, reevaluated: false }],
  ])
  expect(events(records, 'tool/approval').map((f) => [f.callId, f.policy, f.source])).toEqual([
    ['read', 'ask-changes', 'policy'],
    ['write', 'ask-changes', 'responder'],
    ['confirm', 'ask-changes', 'responder'],
  ])
  expect(events(records, 'tool/result')[0].errorCode).toBe('TOOL_UNAVAILABLE')
  expect(execute).toHaveBeenCalledTimes(3)
  expect(session.input('a').approval).toBe('ask-all')
  expect(replayTextHistory(records)).toEqual(session.snapshot())
})

it.each([
  ['scoped', 'ask-all'],
  ['ask-changes', 'ask-all'],
  ['ask-all', 'scoped'],
])(
  'keeps the running call under %s and applies %s to its sibling, including on cold replay',
  async (from, to) => {
    const started = Promise.withResolvers()
    const result = Promise.withResolvers()
    const execute = vi.fn(async (_, ctx) => {
      if (ctx.callId === 'running') {
        started.resolve(ctx)
        return result.promise
      }
      return done
    })
    const calls = [call('running'), call('sibling')]
    const { session, records, requestApproval, generate } = await open({ execute, calls })
    await session.submit('a', 'task', { approval: from })
    const context = await started.promise
    const signal = context.signal
    try {
      const changed = await change(session, to)
      expect(changed).toEqual(state(to, from === 'ask-all' ? 5 : 4))
      expect(events(records, 'turn/approval-policy')[0].call).toEqual(
        from === 'ask-all' ? undefined : { request: 3, callId: 'running', phase: 'dispatched' },
      )
      expect(context.signal).toBe(signal)
      expect(signal.aborted).toBe(false)
      expect(execute).toHaveBeenCalledOnce()
      expect(generate).toHaveBeenCalledOnce()
      const cold = await open({ journal: memory(structuredClone(records)) })
      expect(cold.session.unconfirmedTurn).toBe('a')
      expect(cold.session.approvalState()).toBeUndefined()
      await expect(change(cold.session, from, changed.revision)).rejects.toMatchObject({
        code: 'APPROVAL_TARGET_CLOSED',
      })
      expect(cold.generate).not.toHaveBeenCalled()
      expect(cold.execute).not.toHaveBeenCalled()
    } finally {
      result.resolve(done)
    }
    expect((await session.settled('a')).status).toBe('completed')
    expect(execute.mock.calls.map(([, ctx]) => ctx.callId)).toEqual(['running', 'sibling'])
    expect(requestApproval.mock.calls.map(([c]) => c.id)).toEqual([
      from === 'ask-all' ? 'running' : 'sibling',
    ])
    expect(generate).toHaveBeenCalledTimes(2)
    expect(events(records, 'tool/approval').at(-1)).toMatchObject({
      request: 3,
      callId: 'sibling',
      policy: to,
      source: to === 'scoped' ? 'policy' : 'responder',
    })
    expect(replayTextHistory(records)).toEqual(session.snapshot())
  },
)

it.each(['scoped', 'ask-changes', 'delegate', 'full-access'])(
  'revokes only the pending question and requires a new human decision even under %s',
  async (policy) => {
    const old = Promise.withResolvers()
    const fresh = Promise.withResolvers()
    const entered = Promise.withResolvers()
    const again = Promise.withResolvers()
    const identities = new WeakMap()
    const questions=[]
    const requestApproval = vi.fn((call, ctx, effect, info, approvalSignal) => {
      questions.push({signal:ctx.signal,approvalSignal})
      identities.set(ctx, info.revision)
      if (info.reevaluated) {
        again.resolve({ call, ctx, effect, info })
        return fresh.promise
      }
      entered.resolve(ctx)
      return old.promise
    })
    const { session, records, execute, generate } = await open({ requestApproval, separateApprovalSignal:true })
    await session.submit('a', 'task', { approval: 'ask-all' })
    const original = await entered.promise
    const turnSignal = generate.mock.calls[0][0].signal
    expect(await change(session, policy)).toEqual(state(policy, 4))
    const retry = await again.promise
    expect(original.signal.aborted).toBe(true)
    expect(turnSignal.aborted).toBe(false)
    expect(questions[0].signal).toBe(turnSignal)
    expect(questions[0].approvalSignal.aborted).toBe(true)
    expect(questions[1].approvalSignal.aborted).toBe(false)
    expect(retry.call).toBe(requestApproval.mock.calls[0][0])
    expect(retry.ctx).not.toBe(original)
    expect(retry.ctx).toMatchObject({ request: 3, callId: 'one' })
    expect(retry.ctx.signal.aborted).toBe(false)
    expect(retry.info).toEqual({ policy, revision: 4, reevaluated: true, confirmEachCall: false })
    old.resolve('deny')
    expect(events(records, 'tool/approval')).toEqual([])
    expect(execute).not.toHaveBeenCalled()
    fresh.resolve('allow')
    expect((await session.settled('a')).status).toBe('completed')
    expect(requestApproval).toHaveBeenCalledTimes(2)
    expect(execute).toHaveBeenCalledOnce()
    const executed = execute.mock.calls[0][1]
    expect(executed).toBe(retry.ctx)
    expect(identities.get(executed)).toBe(4)
    expect(executed.signal).toBe(turnSignal)
    expect(questions[1].signal).toBe(executed.signal)
    expect(original.signal.aborted).toBe(true)
    expect(events(records, 'turn/approval-policy')[0].call).toEqual({
      request: 3,
      callId: 'one',
      phase: 'pending',
    })
    expect(events(records, 'tool/approval')).toEqual([
      {
        type: 'tool/approval',
        inputId: 'a',
        start: 2,
        request: 3,
        callId: 'one',
        decision: 'allow',
        policy,
        source: 'responder',
      },
    ])
    expect(replayTextHistory(records)).toEqual(session.snapshot())
  },
)

it.each(['scoped', 'ask-all', 'delegate', 'full-access'])(
  'a policy switch to %s cannot auto-approve an already pending nested call', async policy => {
    const original = Promise.withResolvers(), entered = Promise.withResolvers()
    const execute = vi.fn(async () => done)
    const program = tool('program', async (_, ctx) => {
      const old = await ctx.invokeNestedTool(call('pending', 'write'))
      const next = await ctx.invokeNestedTool(call('fresh', 'write'))
      return { content: JSON.stringify([old, next]) }
    })
    const questions = []
    const { session, records } = await open({
      nestedToolCalls: true, separateApprovalSignal: true, calls: [call('outer', 'program')],
      tools: [program, tool('write', execute, { effect: 'write' })],
      requestApproval(call, ctx, _effect, info, signal) {
        questions.push([call.id, info.policy, info.reevaluated])
        if (questions.length === 1) { entered.resolve(signal); return original.promise }
        // Simulate a host that routes reevaluated calls to a person who declines.
        return Promise.resolve(info.reevaluated ? 'deny' : 'allow')
      },
    })
    await session.submit('a', 'task', { approval: 'ask-changes' })
    const oldSignal = await entered.promise
    await change(session, policy)
    expect(oldSignal.aborted).toBe(true)
    original.resolve('allow')
    expect((await session.settled('a')).status).toBe('completed')
    expect(questions).toEqual([
      ['pending', 'ask-changes', false], ['pending', policy, true],
      ...(policy === 'scoped' ? [] : [['fresh', policy, false]]),
    ])
    expect(execute.mock.calls.map(([, ctx]) => ctx.callId)).toEqual(['fresh'])
    expect(JSON.parse(events(records, 'tool/result')[0].content)).toMatchObject([
      { errorCode: 'TOOL_APPROVAL_DENIED' }, done,
    ])
    expect(events(records, 'tool/approval')).toEqual([])
    expect(replayTextHistory(records)).toEqual(session.snapshot())
  },
)

it('keeps a nested question on human review across successive revocations', async () => {
  const first = Promise.withResolvers(), again = Promise.withResolvers()
  const pending = [Promise.withResolvers(), Promise.withResolvers()]
  const execute = vi.fn(async () => done)
  const questions = []
  const { session } = await open({
    nestedToolCalls: true, calls: [call('outer', 'program')],
    tools: [
      tool('program', (_, ctx) => ctx.invokeNestedTool(call('inner', 'write'))),
      tool('write', execute, { effect: 'write' }),
    ],
    requestApproval(_call, ctx, _effect, info) {
      questions.push([info.policy, info.reevaluated])
      if (questions.length === 1) { first.resolve(ctx); return pending[0].promise }
      if (questions.length === 2) { again.resolve(ctx); return pending[1].promise }
      return Promise.resolve('deny')
    },
  })
  await session.submit('a', 'task', { approval: 'ask-changes' })
  const original = await first.promise
  await change(session, 'delegate')
  const revised = await again.promise
  await change(session, 'full-access')
  for (const answer of pending) answer.resolve('allow')
  expect((await session.settled('a')).status).toBe('completed')
  expect(original.signal.aborted && revised.signal.aborted).toBe(true)
  expect(questions).toEqual([['ask-changes', false], ['delegate', true], ['full-access', true]])
  expect(execute).not.toHaveBeenCalled()
})

it('ignores a raced allow and a late rejection across repeated switches, and records only the last denial', async () => {
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const old = Promise.withResolvers()
  const late = Promise.withResolvers()
  const requestApproval = vi.fn((call, ctx, effect, info) => {
    if (info.revision === 2) {
      first.resolve(ctx)
      return old.promise
    }
    if (info.revision === 4) {
      second.resolve(ctx)
      return late.promise
    }
    return Promise.resolve('deny')
  })
  const { session, records, execute } = await open({ requestApproval })
  await session.submit('a', 'task', { approval: 'ask-all' })
  const original = await first.promise
  old.resolve('allow')
  await change(session, 'ask-changes')
  const revised = await second.promise
  await change(session, 'scoped')
  late.reject(Error('abandoned card'))
  expect((await session.settled('a')).status).toBe('completed')
  expect([original, revised].every((ctx) => ctx.signal.aborted)).toBe(true)
  expect(execute).not.toHaveBeenCalled()
  expect(requestApproval.mock.calls.map(([, , , i]) => [i.revision, i.reevaluated])).toEqual([
    [2, false],
    [4, true],
    [5, true],
  ])
  expect(events(records, 'tool/approval').map((f) => [f.policy, f.decision])).toEqual([['scoped', 'deny']])
  expect(events(records, 'tool/result')[0].errorCode).toBe('TOOL_APPROVAL_DENIED')
  expect(replayTextHistory(records)).toEqual(session.snapshot())
})

it('honors an interruption notified before the approval append returns, before issuing any write', async () => {
  const journal = memory()
  const append = journal.append
  journal.append = async (after, fact) => {
    const receipt = await append(after, fact)
    if (fact.type === 'tool/approval')
      await append(receipt.revision, { type: 'turn/interrupted', inputId: fact.inputId, start: fact.start })
    return receipt
  }
  const write = vi.fn(async () => done)
  const { session, records, generate } = await open({
    journal,
    tools: [tool('inspect', write, { effect: 'write' })],
  })
  await session.submit('a', 'task', { approval: 'ask-all' })
  expect((await session.settled('a')).status).toBe('interrupted')
  expect(write).not.toHaveBeenCalled()
  expect(generate).toHaveBeenCalledOnce()
  expect(events(records, 'tool/result')).toEqual([])
  expect(session.approvalState()).toBeUndefined()
  expect(replayTextHistory(records)).toEqual(session.snapshot())
  await session.submit('b', 'next')
  expect((await session.settled('b')).status).toBe('completed')
})

it('keeps the approved dispatch when the overlapping receipt only queues another input', async () => {
  const journal = memory()
  const append = journal.append
  journal.append = async (after, fact) => {
    const receipt = await append(after, fact)
    if (fact.type === 'tool/approval')
      await append(receipt.revision, { type: 'input/admitted', inputId: 'b', text: 'next' })
    return receipt
  }
  const { session, records, execute } = await open({ journal })
  await session.submit('a', 'task', { approval: 'ask-all' })
  expect((await session.settled('a')).status).toBe('completed')
  expect((await session.settled('b')).status).toBe('completed')
  expect(execute).toHaveBeenCalledOnce()
  expect(events(records, 'tool/approval')).toHaveLength(1)
  expect(replayTextHistory(records)).toEqual(session.snapshot())
})

it('orders the committed decision and dispatch together ahead of a switch queued by its receipt listener', async () => {
  const order = []
  const execute = vi.fn(async (_, ctx) => {
    order.push(ctx.callId)
    return done
  })
  const { session, records, requestApproval } = await open({ execute, calls: [call('first'), call('next')] })
  session.subscribe(({ record }) => {
    const f = record?.fact
    if (f?.type === 'tool/approval' && f.callId === 'first') return change(session, 'scoped')
    if (f?.type === 'turn/approval-policy') order.push('changed')
  })
  await session.submit('a', 'task', { approval: 'ask-all' })
  await session.settled('a')
  expect(order).toEqual(['first', 'changed', 'next'])
  expect(requestApproval).toHaveBeenCalledOnce()
  expect(events(records, 'tool/approval')[0]).toEqual({
    type: 'tool/approval',
    inputId: 'a',
    start: 2,
    request: 3,
    callId: 'first',
    decision: 'allow',
  })
  expect(replayTextHistory(records)).toEqual(session.snapshot())
})

it('allows the read-only claimant to switch without lending a live capability to any model step', async () => {
  const read = vi.fn(async () => done)
  const write = vi.fn(async () => done)
  const journal = memory()
  const openToolDiscovery = vi.fn(() => undefined)
  const { session, generate, requestApproval, records } = await open({
    journal,
    openToolDiscovery,
    calls: [call('read', 'read_file'), call('write', 'edit_file')],
    tools: [
      tool('read_file', read, { requiresLiveAdmission: false }),
      tool('edit_file', write, { effect: 'write' }),
    ],
  })
  const ready = Promise.withResolvers()
  session.subscribe(({ record }) => {
    if (record?.fact.type === 'tool/request') ready.resolve(change(session, 'ask-changes'))
  })
  await session.submit('a', 'task', { allowLiveTools: false, approval: 'ask-all' })
  expect(await ready.promise).toEqual(state('ask-changes', 4))
  expect((await session.settled('a')).status).toBe('completed')
  expect(openToolDiscovery.mock.calls).toEqual([[false, 'ask-all', expect.any(Function)]])
  expect(openToolDiscovery.mock.calls[0][2]()).toBe(false)
  expect(generate.mock.calls.map(([r]) => r.tools.map((t) => t.name))).toEqual([['read_file'], ['read_file']])
  expect(read).toHaveBeenCalledOnce()
  expect(write).not.toHaveBeenCalled()
  expect(requestApproval).not.toHaveBeenCalled()
  expect(events(records, 'tool/result').map((f) => f.errorCode)).toEqual([undefined, 'TOOL_UNAVAILABLE'])
  expect(events(records, 'tool/approval').map((f) => [f.callId, f.policy])).toEqual([['read', 'ask-changes']])
  expect(replayTextHistory(records)).toEqual(session.snapshot())
})

it('refuses a passive reader sharing an active journal, even with the exact id, start and revision', async () => {
  const journal = memory()
  const entered = Promise.withResolvers()
  const answer = Promise.withResolvers()
  const owner = await open({
    journal,
    tools: [tool('inspect', async () => done, { requiresLiveAdmission: false })],
    requestApproval: () => {
      entered.resolve()
      return answer.promise
    },
  })
  await owner.session.submit('a', 'task', { approval: 'ask-all', allowLiveTools: false })
  await entered.promise
  const reader = await open({ journal })
  expect(reader.session.approvalState()).toBeUndefined()
  await expect(change(reader.session, 'full-access', 2)).rejects.toMatchObject({
    code: 'APPROVAL_TARGET_CLOSED',
  })
  expect(owner.session.approvalState()).toEqual(state('ask-all'))
  expect(events(journal.records, 'turn/approval-policy')).toHaveLength(0)
  expect(reader.execute).not.toHaveBeenCalled()
  expect(reader.generate).not.toHaveBeenCalled()
  answer.resolve('deny')
  await owner.session.settled('a')
})

it('keeps scoped per-call tools closed even under a later permissive policy or deferred selection', async () => {
  const blocked = vi.fn(async () => done)
  const delayed = tool('delayed', blocked, { confirmEachCall: true })
  const existing = tool('special', blocked, { confirmEachCall: true })
  const discover = vi.fn(() => ({
    tool: tool('discover', async () => done),
    takeSelected: vi.fn().mockReturnValueOnce([delayed]).mockReturnValue([]),
  }))
  const generate = vi
    .fn()
    .mockResolvedValueOnce(batch(call('pick', 'discover'), call('same', 'delayed'), call('old', 'special')))
    .mockResolvedValueOnce(batch(call('future', 'delayed')))
    .mockResolvedValueOnce(end)
  const { session, records, requestApproval } = await open({
    generate,
    tools: [existing],
    openToolDiscovery: discover,
  })
  session.subscribe(({ record }) => {
    if (record?.fact.type === 'tool/request' && record.revision === 3) return change(session, 'full-access')
  })
  await session.submit('a', 'task')
  expect((await session.settled('a')).status).toBe('completed')
  expect(discover.mock.calls).toEqual([[true, 'scoped', expect.any(Function)]])
  expect(discover.mock.calls[0][2]()).toBe(true)
  expect(generate.mock.calls[0][0].tools.map((t) => t.name)).toEqual(['discover'])
  expect(requestApproval.mock.calls.map(([c]) => c.id)).toEqual(['pick'])
  expect(blocked).not.toHaveBeenCalled()
  expect(generate.mock.calls.slice(1).map(([r]) => r.tools.map((t) => t.name))).toEqual([
    ['discover'],
    ['discover'],
  ])
  expect(events(records, 'tool/result').map((f) => f.errorCode)).toEqual([
    undefined,
    'TOOL_UNAVAILABLE',
    'TOOL_APPROVAL_UNAVAILABLE',
    'TOOL_APPROVAL_UNAVAILABLE',
  ])
  expect(replayTextHistory(records)).toEqual(session.snapshot())
})

it('does not use reevaluation to authorize a confirmEachCall tool under scoped', async () => {
  const entered = Promise.withResolvers()
  const old = Promise.withResolvers()
  const run = vi.fn(async () => done)
  const { session, records, requestApproval } = await open({
    tools: [tool('inspect', run, { confirmEachCall: true })],
    requestApproval: vi.fn((_, ctx) => {
      entered.resolve(ctx)
      return old.promise
    }),
  })
  await session.submit('a', 'task', { approval: 'ask-changes' })
  const context = await entered.promise
  await change(session, 'scoped')
  old.resolve('allow')
  expect((await session.settled('a')).status).toBe('completed')
  expect(context.signal.aborted).toBe(true)
  expect(requestApproval).toHaveBeenCalledOnce()
  expect(run).not.toHaveBeenCalled()
  expect(events(records, 'tool/result')[0].errorCode).toBe('TOOL_APPROVAL_UNAVAILABLE')
  expect(events(records, 'tool/approval')).toEqual([])
  expect(replayTextHistory(records)).toEqual(session.snapshot())
})

it('rejects another batch from a model step offered no tools after switching to scoped', async () => {
  const entered = Promise.withResolvers()
  const old = Promise.withResolvers()
  const write = vi.fn(async () => done)
  const generate = vi
    .fn()
    .mockResolvedValueOnce(batch(call('one')))
    .mockResolvedValueOnce(batch(call('two')))
    .mockResolvedValue(end)
  const { session, records } = await open({
    generate,
    tools: [tool('inspect', write, { confirmEachCall: true })],
    requestApproval: () => {
      entered.resolve()
      return old.promise
    },
  })
  await session.submit('a', 'task', { approval: 'ask-all' })
  await entered.promise
  await session.submit('b', 'next')
  await change(session, 'scoped')
  old.resolve('allow')
  expect(await session.settled('a')).toMatchObject({ status: 'failed', code: 'TEXT_TURN_REQUIRES_TOOL' })
  expect((await session.settled('b')).status).toBe('completed')
  // b starts scoped and cannot use this tool either. An independently
  // admitted turn with per-call approvals can offer it again.
  await session.submit('c', 'fresh with approval', { approval: 'ask-all' })
  expect((await session.settled('c')).status).toBe('completed')
  expect(generate.mock.calls.map(([r]) => [r.inputId, r.tools.length])).toEqual([
    ['a', 1],
    ['a', 0],
    ['b', 0],
    ['c', 1],
  ])
  expect(write).not.toHaveBeenCalled()
  expect(events(records, 'tool/request')).toHaveLength(1)
  expect(events(records, 'tool/result')).toHaveLength(1)
  expect(replayTextHistory(records)).toEqual(session.snapshot())
})

it.each([undefined, 100])(
  'refreshes stale pricing and the actual tool list with byte limit %s',
  async (limit) => {
    const journal = memory()
    const preparing = Promise.withResolvers()
    const release = Promise.withResolvers()
    const sent = []
    const prepare = vi.fn(async (req) => {
      if (req.step === req.start && !sent.length && req.approval === 'ask-all') {
        preparing.resolve(req)
        await release.promise
      }
      return {
        measurement: { coverage: 'unknown', bodyBytes: req.tools.length ? 120 : 90 },
        async generate() {
          sent.push(req)
          return sent.length === 1 ? batch(call('one')) : end
        },
      }
    })
    const execute = vi.fn(async () => done)
    const fallback = vi.fn(async () => end)
    const session = await openTextSession(
      journal,
      { prepare, generate: fallback },
      { tools: [tool('inspect', execute, { confirmEachCall: true })], maxRequestBytes: limit },
    )
    onTestFinished(() => session.close())
    await session.submit('a', 'task', { approval: 'ask-all' })
    const original = await preparing.promise
    try {
      await change(session, 'scoped')
      expect(original.signal.aborted).toBe(false)
      expect(original.approval).toBe('ask-all')
      expect(original.tools).toHaveLength(1)
      expect(sent).toHaveLength(0)
    } finally {
      release.resolve()
    }
    const outcome = await session.settled('a')
    expect(sent.map((r) => [r.step, r.approval, r.tools.length])).toEqual([[2, 'scoped', 0]])
    expect(outcome).toMatchObject({ status: 'failed', code: 'TEXT_TURN_REQUIRES_TOOL' })
    expect(prepare).toHaveBeenCalledTimes(2)
    expect(fallback).not.toHaveBeenCalled()
    expect(execute).not.toHaveBeenCalled()
    expect(events(journal.records, 'tool/request')).toEqual([])
  },
)

it('orders a prepared send behind an earlier policy write without blocking the subsequent tool', async () => {
  const journal = memory()
  const append = journal.append
  const writing = Promise.withResolvers()
  const commit = Promise.withResolvers()
  journal.append = async (after, fact) => {
    if (fact.type === 'turn/approval-policy') {
      writing.resolve()
      await commit.promise
    }
    return append(after, fact)
  }
  const preparing = Promise.withResolvers()
  const release = Promise.withResolvers()
  const sent = []
  const execute = vi.fn(async () => done)
  const requestApproval = vi.fn(async () => 'allow')
  const model = {
    generate: vi.fn(async () => end),
    async prepare(req) {
      preparing.resolve()
      await release.promise
      return {
        measurement: { coverage: 'unknown' },
        async generate() {
          sent.push([req.approval, req.tools.length])
          return sent.length === 1 ? batch(call('one')) : end
        },
      }
    },
  }
  const session = await openTextSession(journal, model, {
    tools: [tool('inspect', execute)],
    requestApproval,
  })
  onTestFinished(() => session.close())
  await session.submit('a', 'task', { approval: 'ask-changes' })
  await preparing.promise
  const changed = change(session, 'ask-all')
  await writing.promise
  release.resolve()
  try {
    // Allow the passive preparation to finish while its predecessor is still writing.
    await new Promise((resolve) => setImmediate(resolve))
    expect(sent).toEqual([])
  } finally {
    commit.resolve()
    await changed
  }
  expect((await session.settled('a')).status).toBe('completed')
  expect(sent).toEqual([
    ['ask-all', 1],
    ['ask-all', 1],
  ])
  expect(requestApproval).toHaveBeenCalledOnce()
  expect(requestApproval.mock.calls[0][3]).toMatchObject({ policy: 'ask-all', revision: 3 })
  expect(execute).toHaveBeenCalledOnce()
  expect(events(journal.records, 'tool/request')).toHaveLength(1)
})

it('refreshes a passive retry without repeating a tool or allowing a second provider retry', async () => {
  const journal = memory()
  const rejection = Object.assign(Error('context rejected'), { code: 'CONTEXT_REJECTED' })
  const execute = vi.fn(async () => done)
  const sent = []
  let switched = false
  const model = {
    generate: vi.fn(async () => end),
    activeContextReset: 'stateless',
    isContextRejection: (cause) => cause === rejection,
    async prepare(req) {
      if (req.contextRetry && !switched) {
        switched = true
        await change(session, 'ask-all')
      }
      return {
        measurement: { coverage: 'unknown', bodyBytes: req.contextRetry ? 90 : 120 },
        async generate() {
          sent.push([req.step, req.approval, req.contextRetry])
          if (req.step === req.start) return batch(call('one'))
          throw rejection
        },
      }
    },
  }
  const session = await openTextSession(journal, model, {
    tools: [tool('inspect', execute)],
    openActiveTurnWindow: () => ({
      reader: tool('reader', async () => done),
      prepare: ({ step, entries }) => ({
        step,
        batchCount: 1,
        maxCoveredBatches: 1,
        project: (_, mode) =>
          mode === 'outputs'
            ? {
                mode,
                step,
                messages: [entries[0].message],
                throughRevision: step,
                coveredBatches: 1,
                coveredCalls: 1,
                coveredErrors: 0,
                originalBytes: 120,
                projectedBytes: 90,
                savedBytes: 30,
              }
            : undefined,
      }),
    }),
  })
  onTestFinished(() => session.close())
  await session.submit('a', 'task', { approval: 'ask-changes' })
  expect(await session.settled('a')).toMatchObject({ status: 'failed', code: 'CONTEXT_REJECTED' })
  expect(sent).toEqual([
    [2, 'ask-changes', undefined],
    [4, 'ask-changes', undefined],
    [4, 'ask-all', 1],
  ])
  expect(execute).toHaveBeenCalledOnce()
  expect(events(journal.records, 'tool/request')).toHaveLength(1)
  expect(replayTextHistory(journal.records)).toEqual(session.snapshot())
})

it('keeps an issued model request intact but applies the switch to the requested tool', async () => {
  const issued = Promise.withResolvers()
  const release = Promise.withResolvers()
  const execute = vi.fn(async () => done)
  const generate = vi.fn(async (req) => {
    if (req.step !== req.start) return end
    issued.resolve(req)
    return release.promise
  })
  const { session, records, requestApproval } = await open({
    generate,
    tools: [tool('inspect', execute, { confirmEachCall: true })],
  })
  await session.submit('a', 'task', { approval: 'ask-all' })
  const original = await issued.promise
  try {
    await change(session, 'scoped')
    expect(original.signal.aborted).toBe(false)
    expect(original.approval).toBe('ask-all')
    expect(original.tools).toHaveLength(1)
    expect(generate).toHaveBeenCalledOnce()
  } finally {
    release.resolve(batch(call('one')))
  }
  expect((await session.settled('a')).status).toBe('completed')
  expect(events(records, 'tool/request')).toHaveLength(1)
  expect(events(records, 'tool/result')[0].errorCode).toBe('TOOL_APPROVAL_UNAVAILABLE')
  expect(generate.mock.calls.map(([r]) => [r.approval, r.tools.length])).toEqual([
    ['ask-all', 1],
    ['scoped', 0],
  ])
  expect(requestApproval).not.toHaveBeenCalled()
  expect(execute).not.toHaveBeenCalled()
})

it('revokes a signal captured by a four-argument approval responder without stopping the turn',async()=>{
  const captured=Promise.withResolvers()
  let pending=false
  const {session,generate,execute}=await open({
    requestApproval:async(_call,ctx,_effect,info)=>{
      if(info.reevaluated){
        if(pending)throw Error('old approval still open')
        return 'allow'
      }
      pending=true
      const signal=ctx.signal
      const reply=Promise.withResolvers()
      signal.addEventListener('abort',()=>{pending=false;reply.reject(signal.reason)},{once:true})
      captured.resolve(signal)
      return reply.promise
    }
  })
  await session.submit('a','task',{approval:'ask-all'})
  const old=await captured.promise
  await change(session,'ask-changes')
  expect(old.aborted).toBe(true)
  expect((await session.settled('a')).status).toBe('completed')
  expect(execute).toHaveBeenCalledOnce()
  expect(execute.mock.calls[0][1].signal).toBe(generate.mock.calls[0][0].signal)
})

it('rejects mismatched, invalid and stale changes before they can revoke a valid question', async () => {
  const initial = Promise.withResolvers()
  const retry = Promise.withResolvers()
  const delayed = Promise.withResolvers()
  const { session, records } = await open({
    requestApproval: (_, ctx, effect, info) => {
      ;(info.reevaluated ? retry : initial).resolve(ctx)
      return delayed.promise
    },
  })
  await expect(change(session, 'ask-all', 2)).rejects.toMatchObject({ code: 'APPROVAL_TARGET_CLOSED' })
  await session.submit('a', 'task', { approval: 'delegate' })
  const original = await initial.promise
  await expect(session.setApproval('other', 2, 2, 'scoped')).rejects.toMatchObject({
    code: 'APPROVAL_TARGET_CLOSED',
  })
  await expect(session.setApproval('a', 99, 2, 'scoped')).rejects.toMatchObject({
    code: 'APPROVAL_TARGET_CLOSED',
  })
  await expect(change(session, 'bogus')).rejects.toMatchObject({ code: 'INVALID_APPROVAL_POLICY' })
  await expect(change(session, 'ask-all', 3)).rejects.toMatchObject({ code: 'APPROVAL_REVISION_CONFLICT' })
  expect(original.signal.aborted).toBe(false)
  const winner = change(session, 'ask-all', 2)
  const lost = change(session, 'scoped', 2)
  await expect(winner).resolves.toEqual(state('ask-all', 4))
  await expect(lost).rejects.toMatchObject({ code: 'APPROVAL_REVISION_CONFLICT' })
  const active = await retry.promise
  await expect(change(session, 'ask-all', 2)).rejects.toMatchObject({ code: 'APPROVAL_REVISION_CONFLICT' })
  expect(active.signal.aborted).toBe(false)
  delayed.resolve('deny')
  await session.settled('a')
  await expect(change(session, 'scoped', 4)).rejects.toMatchObject({ code: 'APPROVAL_TARGET_CLOSED' })
  expect(events(records, 'turn/approval-policy')).toHaveLength(1)
  await session.close()
  await expect(change(session, 'scoped', 4)).rejects.toMatchObject({ code: 'SESSION_CLOSED' })
})

it('refuses changes in a text-only journal without disturbing generation', async () => {
  const issued = Promise.withResolvers()
  const complete = Promise.withResolvers()
  const { session, records } = await open({
    journal: { ...memory(), supportsToolFacts: false },
    tools: [],
    generate: async () => {
      issued.resolve()
      return complete.promise
    },
  })
  await session.submit('a', 'task')
  await issued.promise
  try {
    await expect(change(session, 'ask-all')).rejects.toMatchObject({ code: 'JOURNAL_TOOL_SUPPORT_REQUIRED' })
    expect(records).toHaveLength(2)
  } finally {
    complete.resolve(end)
  }
  expect((await session.settled('a')).status).toBe('completed')
})

it('preserves a late result on stop and refuses changes while the tool drains', async () => {
  const issued = Promise.withResolvers()
  const late = Promise.withResolvers()
  const execute = vi.fn(async (_, ctx) => {
    issued.resolve(ctx)
    return late.promise
  })
  const { session, records, requestApproval } = await open({
    calls: [call('issued'), call('never')],
    tools: [tool('inspect', execute, { effect: 'write' })],
  })
  await session.submit('a', 'task')
  const context = await issued.promise
  let stopping
  try {
    await change(session, 'ask-all')
    stopping = session.cancel('a')
    expect(session.approvalState()).toBeUndefined()
    await expect(change(session, 'scoped', 4)).rejects.toMatchObject({ code: 'APPROVAL_TARGET_CLOSED' })
    expect(context.signal.aborted).toBe(true)
  } finally {
    late.resolve({ content: 'late' })
  }
  expect((await stopping).status).toBe('stopped')
  expect(requestApproval).not.toHaveBeenCalled()
  expect(execute).toHaveBeenCalledOnce()
  expect(events(records, 'tool/result').map((f) => f.content)).toEqual(['late'])
  expect(replayTextHistory(records)).toEqual(session.snapshot())
})

it.each(['turn/approval-policy', 'tool/approval'])(
  'dispatches nothing after a failed %s append and never repeats the interrupted claim',
  async (type) => {
    const journal = memory()
    const append = journal.append
    journal.append = async (after, fact) => {
      if (fact.type === type) throw Error('append failed')
      return append(after, fact)
    }
    const execute = vi.fn(async () => done)
    const generate = vi.fn(async () => batch(call('one')))
    const requestApproval = vi.fn(async () => 'allow')
    const session = await openTextSession(
      journal,
      { generate },
      { tools: [tool('inspect', execute)], requestApproval },
    )
    const changed = Promise.withResolvers()
    session.subscribe(({ record }) => {
      if (record?.fact.type === 'tool/request') changed.resolve(change(session, 'ask-changes'))
    })
    try {
      await session.submit('a', 'task', { approval: 'ask-all' })
      const stopped = expect(session.settled('a')).rejects.toMatchObject({ code: 'APPEND_FAILED' })
      if (type === 'turn/approval-policy')
        await expect(changed.promise).rejects.toMatchObject({ code: 'APPEND_FAILED' })
      else await expect(changed.promise).resolves.toEqual(state('ask-changes', 4))
      await stopped
      expect(session.approvalState()).toBeUndefined()
      expect(execute).not.toHaveBeenCalled()
      expect(requestApproval).not.toHaveBeenCalled()
    } finally {
      await session.close().catch(() => {})
    }
    const reader = await open({ journal })
    expect(reader.session.unconfirmedTurn).toBe('a')
    expect(reader.generate).not.toHaveBeenCalled()
    expect(reader.execute).not.toHaveBeenCalled()
  },
)

const policyChange = {
  type: 'turn/approval-policy',
  inputId: 'a',
  start: 2,
  previousRevision: 2,
  policy: 'scoped',
  call: { request: 3, callId: 'one', phase: 'pending' },
}
const approved = {
  type: 'tool/approval',
  inputId: 'a',
  start: 2,
  request: 3,
  callId: 'one',
  decision: 'allow',
  policy: 'scoped',
  source: 'responder',
}
const resultFact = { type: 'tool/result', inputId: 'a', start: 2, request: 3, callId: 'one', content: 'ok' }
const prefix = [
  { type: 'input/admitted', inputId: 'a', text: 'task', approval: 'ask-all' },
  { type: 'turn/start', inputId: 'a' },
  { type: 'tool/request', inputId: 'a', start: 2, text: '', calls: [call('one'), call('two')] },
]
const log = (...facts) => facts.map((fact, index) => ({ fact, revision: index + 1 }))

it('owns nested call markers and checks policy, source and marker for duplicate receipts', () => {
  const copy = structuredClone(policyChange)
  const decoded = decodeTurnFact(copy)
  copy.call.callId = 'altered'
  expect(decoded).toEqual(policyChange)
  expect(Object.isFrozen(decoded.call)).toBe(true)
  const records = log(...prefix, policyChange, approved)
  expect(() => replayTextHistory([...records, ...structuredClone(records)])).not.toThrow()
  for (const other of [
    { revision: 4, fact: copy },
    { revision: 4, fact: { ...policyChange, policy: 'ask-changes' } },
    { revision: 4, fact: { ...policyChange, call: { ...policyChange.call, phase: 'dispatched' } } },
    { revision: 5, fact: { ...approved, source: 'policy' } },
    { revision: 5, fact: { ...approved, policy: 'ask-all' } },
  ])
    expect(() => replayTextHistory([...records, other])).toThrow()
})

it('rejects malformed controls and incomplete or impossible decision metadata when decoding', () => {
  const { policy, source, ...legacy } = approved
  const invalid = [
    { ...policyChange, previousRevision: 0 },
    { ...policyChange, previousRevision: 2.25 },
    { ...policyChange, policy: 'unknown' },
    { ...policyChange, extra: 'value' },
    { ...policyChange, call: { ...policyChange.call, phase: 'done' } },
    { ...policyChange, call: { ...policyChange.call, extra: true } },
    { ...policyChange, call: { ...policyChange.call, request: 0 } },
    { ...policyChange, call: { ...policyChange.call, callId: '' } },
    { ...legacy, policy },
    { ...legacy, source },
    { ...approved, policy: 'unknown' },
    { ...approved, source: 'unknown' },
    { ...approved, source: 'policy', policy: 'ask-all' },
    { ...approved, source: 'policy', decision: 'deny' },
  ]
  for (const fact of invalid) expect(() => decodeTurnFact(fact)).toThrow()
})

it('rejects stale or forged authority, missing receipts and approvals carried past the same call', () => {
  const { policy, source, ...legacy } = approved
  const { call: pending, ...changeOnly } = policyChange
  const dispatched = { ...policyChange, call: { ...pending, phase: 'dispatched' } }
  const originalScoped = [{ ...prefix[0], approval: 'scoped' }, ...prefix.slice(1)]
  const reasked = [...prefix, policyChange]
  const invalid = [
    [...prefix, { ...policyChange, inputId: 'b' }],
    [...prefix, { ...policyChange, start: 1 }],
    [...prefix, { ...policyChange, previousRevision: 3 }],
    [...prefix, { ...policyChange, policy: 'ask-all' }],
    [...prefix, { ...policyChange, call: { ...pending, callId: 'two' } }],
    [...prefix, { ...policyChange, call: { ...pending, request: 4 } }],
    [...prefix, dispatched],
    [...prefix, legacy, policyChange],
    [...prefix, changeOnly, approved],
    [...prefix, approved],
    [...prefix, resultFact],
    [...originalScoped, legacy],
    [...reasked, legacy],
    [...reasked, { ...approved, policy: 'ask-all' }],
    [...reasked, { ...approved, source: 'policy' }],
    [...reasked, approved, approved],
    [...reasked, resultFact],
    [...reasked, { ...approved, decision: 'deny' }, resultFact],
    [...reasked, approved, resultFact, { ...resultFact, callId: 'two' }],
    [...originalScoped, { ...dispatched, policy: 'ask-all' }, resultFact, { ...resultFact, callId: 'two' }],
  ]
  for (const facts of invalid) expect(() => replayTextHistory(log(...facts))).toThrow()
  expect(() => replayTextHistory(log(...prefix, legacy, resultFact))).not.toThrow()
  expect(() => replayTextHistory(log(...originalScoped, resultFact))).not.toThrow()
})

it('does not let a journal notification authorize an active claimant without its own append receipt', async () => {
  const journal = memory()
  const entered = Promise.withResolvers()
  const old = Promise.withResolvers()
  const { session, execute } = await open({
    journal,
    requestApproval: (_, ctx) => {
      entered.resolve(ctx)
      return old.promise
    },
  })
  await session.submit('a', 'task', { approval: 'ask-all' })
  const context = await entered.promise
  const stopped = expect(session.settled('a')).rejects.toMatchObject({ code: 'INVALID_RECEIPT' })
  await journal.append(3, policyChange)
  await stopped
  expect(context.signal.aborted).toBe(true)
  old.resolve('allow')
  await session.close()
  expect(execute).not.toHaveBeenCalled()
  expect(session.approvalState()).toBeUndefined()
  expect(events(journal.records, 'tool/approval')).toEqual([])
})

it('does not restart a switched tool after it reports an unknown external outcome', async () => {
  const issued = Promise.withResolvers()
  const release = Promise.withResolvers()
  const run = vi.fn(async () => {
    issued.resolve()
    return release.promise
  })
  const { session, records, generate, requestApproval } = await open({
    calls: [call('one'), call('two')],
    tools: [tool('inspect', run, { effect: 'write' })],
  })
  await session.submit('a', 'task')
  await issued.promise
  try {
    await change(session, 'ask-all')
    await change(session, 'ask-changes')
  } finally {
    release.resolve({ content: 'unknown', outcomeUnknown: true, errorCode: 'TOOL_TIMEOUT_OUTCOME_UNKNOWN' })
  }
  await expect(session.settled('a')).rejects.toMatchObject({ code: 'TURN_OUTCOME_UNKNOWN' })
  expect(session.approvalState()).toBeUndefined()
  expect(run).toHaveBeenCalledOnce()
  expect(generate).toHaveBeenCalledOnce()
  expect(requestApproval).not.toHaveBeenCalled()
  expect(session.unconfirmedTurn).toBe('a')
  const cold = await open({ journal: memory(structuredClone(records)) })
  expect(cold.session.unconfirmedTurn).toBe('a')
  expect(cold.generate).not.toHaveBeenCalled()
  expect(cold.execute).not.toHaveBeenCalled()
})

it('keeps a tool context in a plain in-memory journal without changing its saved result', async () => {
  const generate = vi.fn().mockResolvedValueOnce(batch(call('one'))).mockResolvedValue(end)
  const { session, records } = await open({
    generate, execute: async () => ({ content: 'same', modelContext: '{"detail":"context"}' }),
  })
  await session.submit('test', 'read')
  expect((await session.settled('test')).status).toBe('completed')
  expect(JSON.parse(generate.mock.calls[1][0].messages.at(-1).content)).toEqual({
    result: 'same', modelContext: { detail: 'context' },
  })
  expect(events(records, 'tool/result')[0]).not.toHaveProperty('modelContext')
})

it('attaches recovery to a plain session without paging, history selection or a projection', async () => {
  const generate = vi.fn().mockResolvedValueOnce(batch(call('write', 'change'))).mockResolvedValue(end)
  const { session } = await open({
    generate,
    tools: [tool('change', async () => ({
      content: 'incomplete', outcomeUnknown: true, errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN',
    }), { effect: 'write' })],
    effectRecovery: { check: () => undefined, observe: () => true, notice: 'Check the original.' },
  })
  await session.submit('a', 'run')
  expect((await session.settled('a')).status).toBe('completed')
  expect(generate).toHaveBeenCalledTimes(2)
  expect(JSON.parse(generate.mock.calls[1][0].messages.at(-1).content)).toEqual({
    result: 'incomplete', modelContext: { recovery: 'Check the original.' },
  })
})

it.each([1, 2])('adds live recovery guidance to the projected inline result only (cap %i)', async maxParallelToolCalls => {
  const raw = 'PRIVATE_RECEIPT_SENTINEL'
  const projected = '{"result":"projected"}'
  const notice = 'Check before retrying.'
  const generate = vi.fn()
    .mockResolvedValueOnce(batch(call('write', 'program'), call('stale')))
    .mockResolvedValueOnce(batch(call('verify')))
    .mockResolvedValue(end)
  const { session, records } = await open({
    maxParallelToolCalls, generate,
    journal: { ...memory(), supportsResultContext: true },
    tools: [
      tool('program', async () => ({
        content: raw, inline: true, outcomeUnknown: true, errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN',
      }), { effect: 'write' }),
      tool('inspect', async () => done),
    ],
    completedContext: {
      inputText: () => undefined,
      toolResultText: (_, fact) => fact.content === raw ? projected : undefined,
    },
    effectRecovery: { check: () => undefined, observe: () => true, notice },
  })
  await session.submit('a', 'run')
  expect((await session.settled('a')).status).toBe('completed')
  expect(generate).toHaveBeenCalledTimes(3)
  for (const [{ messages }] of generate.mock.calls.slice(1)) {
    expect(JSON.stringify(messages)).not.toContain(raw)
    const result = messages.find(m => m.callId === 'write')
    expect(JSON.parse(result.content)).toEqual({ result: 'projected', modelContext: { recovery: notice } })
  }
  const [original] = events(records, 'tool/result')
  expect(original).toMatchObject({ callId: 'write', content: raw, errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN' })
  expect(original).not.toHaveProperty('modelContext')
  await session.submit('b', 'next')
  await session.settled('b')
  expect(generate.mock.calls.at(-1)[0].messages.find(m => m.callId === 'write').content).toBe(projected)
  expect(JSON.stringify(records)).not.toContain(notice)
})

it.each([1, 2])('a late nested result cannot release the interrupted tail of a newer batch (cap %i)', async maxParallelToolCalls => {
  const journal = memory()
  const started = Promise.withResolvers(), release = Promise.withResolvers()
  const unknown = { content: 'unconfirmed', errorCode: 'TOOL_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true }
  const run = vi.fn(async (_, ctx) => {
    if (ctx.outerCallId === 'A') {
      started.resolve()
      await release.promise
    }
    return unknown
  })
  let late
  const entry = tool('run_code', async (_, ctx) => {
    const nested = {
      ...call('inner-' + ctx.callId, 'run_command'), argumentsJson: JSON.stringify({ command: ctx.callId }),
    }
    if (ctx.callId !== 'A') return ctx.invokeNestedTool(nested)
    const controller = new AbortController()
    late = ctx.invokeNestedTool(nested, { signal: controller.signal })
    await started.promise
    controller.abort()
    return unknown
  }, { effect: 'write' })
  const append = journal.append
  journal.append = async (after, fact) => {
    if (fact.type === 'tool/result' && fact.callId === 'B') {
      // B has already interrupted [B, C]. Let the older A finish before C is considered.
      release.resolve()
      await late
    }
    return append(after, fact)
  }
  const generate = vi.fn()
    .mockResolvedValueOnce(batch(call('A', 'run_code')))
    .mockResolvedValueOnce(batch(call('B', 'run_code'), call('C', 'run_code')))
    .mockResolvedValue(end)
  const observe = vi.fn(() => true)
  const { session, records } = await open({
    journal, generate, maxParallelToolCalls, nestedToolCalls: true, toolEntry: () => entry,
    tools: [tool('run_command', run, { effect: 'execute' })],
    effectRecovery: { check: () => undefined, observe },
  })
  await session.submit('a', 'run')
  expect((await session.settled('a')).status).toBe('completed')
  expect(await late).toMatchObject(unknown)
  expect(run.mock.calls.map(([, ctx]) => ctx.outerCallId)).toEqual(['A', 'B'])
  expect(observe.mock.calls.map(([ctx]) => ctx.callId)).toEqual(['A', 'inner-B', 'B'])
  expect(events(records, 'tool/result').map(f => [f.callId, f.errorCode])).toEqual([
    ['A', unknown.errorCode], ['B', unknown.errorCode], ['C', 'TOOL_CANCELLED_BEFORE_DISPATCH'],
  ])
  expect(generate).toHaveBeenCalledTimes(3)
  expect(generate.mock.calls[2][0].messages.at(-1)).toMatchObject({ callId: 'C', isError: true })
})
