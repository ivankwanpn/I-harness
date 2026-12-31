import { expect, it, onTestFinished, vi } from 'vitest'
import { cancelQueuedInput, openTextSession, replayTextHistory } from '@ih-neo/core'

const human = { kind: 'human' }
const host = { kind: 'host', purpose: 'automation' }
const goal = { kind: 'goal', goalId: 'g', revision: 1, round: 2 }
const admit = (inputId, origin) => ({ type: 'input/admitted', inputId, text: inputId, ...(origin && { origin }) })
const start = (inputId) => ({ type: 'turn/start', inputId })
const records = (facts) => facts.map((fact, i) => ({ revision: i + 1, fact }))
const end = { type: 'end' }

async function open(prefix, options = {}, generate = vi.fn(async () => end)) {
  const log = records(prefix)
  const listeners = new Set()
  const journal = {
    sessionId: 'foreground',
    supportsToolFacts: true,
    supportsTurnOrigin: true,
    read: async () => structuredClone(log),
    subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async append(after, fact) {
      if (after !== log.length) throw Error('Unexpected revision')
      const record = { revision: after + 1, fact: structuredClone(fact) }
      log.push(record)
      for (const listener of listeners) listener(record)
      return record
    },
  }
  const session = await openTextSession(journal, { generate }, options)
  onTestFinished(() => session.close())
  const facts = (type) => log.map(({ fact }) => fact).filter((fact) => fact.type === type)
  return { session, log, facts, generate, journal }
}

it('withdraws only a matching queued admission, settles its waiters and preserves a dormant queue', async () => {
  const { session, log, facts, generate, journal } = await open([
    admit('first', human), admit('middle', human), admit('last', host),
  ], { deferRestoredQueue: true })
  const changed = { code: 'QUEUE_CHANGED' }
  await expect(session.cancelQueuedInput('missing', 2)).rejects.toMatchObject(changed)
  await expect(session.cancelQueuedInput('middle', 1)).rejects.toMatchObject(changed)
  const waiting = session.settled('middle')
  const [one, two] = await Promise.allSettled([
    session.cancelQueuedInput('middle', 2), session.cancelQueuedInput('middle', 2),
  ])
  expect(one).toMatchObject({ status: 'fulfilled', value: { status: 'cancelled', admitted: 2 } })
  expect(two).toMatchObject({ status: 'rejected', reason: changed })
  expect(await waiting).toEqual(one.value)
  expect(session.queueDormant).toBe(true)
  expect(session.dormantThrough).toBe(3)
  expect(facts('input/cancelled')).toEqual([{ type: 'input/cancelled', inputId: 'middle' }])
  expect(facts('turn/start')).toEqual([])
  expect(generate).not.toHaveBeenCalled()
  await session.close()
  await expect(cancelQueuedInput(journal, 'first', 2)).rejects.toMatchObject(changed)
  expect(await cancelQueuedInput(journal, 'first', 1)).toMatchObject({ status: 'cancelled', inputId: 'first' })
  await expect(cancelQueuedInput(journal, 'first', 1)).rejects.toMatchObject(changed)
  expect(replayTextHistory(log).inputs.map(i => i.status)).toEqual(['cancelled', 'cancelled', 'queued'])
})

it('does not interrupt a claim that wins while the turn/start append is still in flight', async () => {
  const writing = Promise.withResolvers(), commit = Promise.withResolvers()
  const generating = Promise.withResolvers(), complete = Promise.withResolvers()
  const model = vi.fn(async request => {
    generating.resolve(request)
    await complete.promise
    return end
  })
  const { session, journal, facts } = await open([admit('claim', human)], { deferRestoredQueue: true }, model)
  const append = journal.append
  journal.append = async (revision, fact) => {
    if (fact.type === 'turn/start') {
      writing.resolve()
      await commit.promise
    }
    return append(revision, fact)
  }
  try {
    await session.resumeQueuedInput('claim', 1)
    await writing.promise
    expect(session.input('claim').status).toBe('queued')
    const withdraw = session.cancelQueuedInput('claim', 1)
    commit.resolve()
    await expect(withdraw).rejects.toMatchObject({ code: 'QUEUE_CHANGED' })
    const request = await generating.promise
    expect(request.signal.aborted).toBe(false)
    await expect(session.cancelQueuedInput('claim', 1)).rejects.toMatchObject({ code: 'QUEUE_CHANGED' })
    expect(request.signal.aborted).toBe(false)
    complete.resolve()
    expect((await session.settled('claim')).status).toBe('completed')
    await expect(session.cancelQueuedInput('claim', 1)).rejects.toMatchObject({ code: 'QUEUE_CHANGED' })
    expect(facts('input/cancelled')).toEqual([])
    expect(facts('turn/stopped')).toEqual([])
    expect(model).toHaveBeenCalledTimes(1)
  } finally {
    commit.resolve()
    complete.resolve()
  }
})

it('accepts only fresh human questions while a recovered queue is dormant', async () => {
  const { session, facts, generate, log } = await open([
    admit('lost', human), start('lost'), admit('older', human), admit('later', host),
  ], { deferRestoredQueue: true })
  await expect(session.submit('blocked', 'blocked', { origin: human })).rejects.toMatchObject({
    code: 'TURN_OUTCOME_UNKNOWN',
  })
  await session.acknowledgeInterruption('lost', 2, { deferQueue: true })
  await session.submit('older', 'older', { origin: human }) // Duplicate delivery is not a new question.
  await session.submit('automation', 'automation', { origin: host })
  await session.submit('goal', 'goal', { origin: goal })
  await session.submit('legacy', 'legacy')
  await session.submit('question', 'question', { origin: human })
  expect(await session.settled('question')).toMatchObject({ status: 'completed' })
  expect(generate.mock.calls.map(([r]) => r.inputId)).toEqual(['question'])
  expect(facts('turn/start')).toEqual([start('lost'), { ...start('question'), beforeQueued: 3 }])
  expect(session.queueDormant).toBe(true)
  await expect(session.resumeQueuedInput('later', 4)).rejects.toMatchObject({ code: 'QUEUE_CHANGED' })
  await expect(session.resumeQueuedInput('older', 4)).rejects.toMatchObject({ code: 'QUEUE_CHANGED' })
  expect(generate).toHaveBeenCalledOnce()

  await session.resumeQueuedInput('older', 3)
  await session.settled('legacy')
  const fifo = ['older', 'later', 'automation', 'goal', 'legacy']
  expect(generate.mock.calls.map(([r]) => r.inputId)).toEqual(['question', ...fifo])
  expect(facts('turn/start').slice(2)).toEqual(fifo.map(start))
  expect(replayTextHistory(log)).toEqual(session.snapshot())
})

it('never treats an invalid, stale or ineligible beforeQueued as a FIFO exception', () => {
  const prefix = [admit('head', human), admit('second', host)]
  const replay = (facts) => replayTextHistory(records(facts))
  const claim = { ...start('foreground'), beforeQueued: 1 }
  const queue = [...prefix, admit('foreground', human)]
  expect(replay([...queue, claim]).inputs.map((input) => input.status)).toEqual(['queued', 'queued', 'started'])
  for (const beforeQueued of [0, -1, 1.5, '1', null, undefined, 2, 3, Number.MAX_SAFE_INTEGER + 1])
    expect(() => replay([...queue, { ...claim, beforeQueued }])).toThrow('Invalid text-session history')
  for (const origin of [host, goal, undefined])
    expect(() => replay([...prefix, admit('foreground', origin), claim])).toThrow('Invalid text-session history')
  expect(() => replay([...queue, start('foreground')])).toThrow('Invalid text-session history')
  expect(() => replay([...queue, { type: 'input/cancelled', inputId: 'head' }, claim])).toThrow(
    'Invalid text-session history',
  )
  expect(() => replay([...queue, { ...start('head'), beforeQueued: 1 }])).toThrow('Invalid text-session history')
})

it('a drained queue signal still blocks a fresh question and an explicit resume', async () => {
  const drain = new AbortController()
  const { session, facts, generate } = await open([admit('waiting', human)], {
    deferRestoredQueue: true, queueSignal: drain.signal,
  })
  drain.abort()
  await session.submit('question', 'question', { origin: human })
  await expect(session.resumeQueuedInput('waiting', 1)).rejects.toMatchObject({ code: 'SESSION_CLOSED' })
  expect(facts('turn/start')).toEqual([])
  expect(generate).not.toHaveBeenCalled()
})

const call = (name) => ({ id: name, name, argumentsJson: '{}' })
const batch = (...names) => vi.fn(async (r) => r.step === r.start ? { type: 'tools', calls: names.map(call) } : end)
const tool = (name, overrides = {}) => ({
  definition: { name, description: name, inputSchema: { type: 'object' } },
  effect: 'read',
  execute: vi.fn(async () => ({ content: name })),
  ...overrides,
})

it.each(['first', 'after-tool'])('rechecks a human steer before sending a prepared %s request', async when => {
  const ready = Promise.withResolvers(), release = Promise.withResolvers()
  const read = tool('read')
  const toolsForInput = vi.fn(() => [read])
  const requests = []
  let paused = false
  const { session, facts, log } = await open([], {
    yieldToSteering: { waits: [], sampling: true },
    toolsForInput,
    async authorizeEffect(_id, kind) {
      if (kind === 'model' && !paused && (when === 'first' || requests.length === 1)) {
        paused = true
        ready.resolve()
        await release.promise
      }
      return true
    },
  }, async (r, emit) => {
    requests.push(r)
    if (when === 'after-tool' && requests.length === 1) return { type: 'tools', calls: [call('read')] }
    emit('done')
    return end
  })
  await session.submit('run', 'check', { origin: human })
  await ready.promise
  try {
    await session.steer('one', 'additional detail', { origin: human })
  } finally { release.resolve() }
  expect(await session.settled('run')).toMatchObject({ status: 'completed', answer: 'done' })
  expect(toolsForInput).toHaveBeenCalledOnce()
  expect(requests).toHaveLength(when === 'first' ? 1 : 2)
  expect(requests.at(-1).messages.at(-1)).toMatchObject({ role: 'user', content: 'additional detail' })
  expect(requests.at(-1).messages.filter(m => m.role === 'tool')).toHaveLength(when === 'first' ? 0 : 1)
  expect(read.execute).toHaveBeenCalledTimes(when === 'first' ? 0 : 1)
  expect(facts('steer/applied')).toHaveLength(1)
  expect(replayTextHistory(log)).toEqual(session.snapshot())
})

const images = [{ sha256: 'a'.repeat(64), mediaType: 'image/png', bytes: 69, width: 1, height: 1 }]

it('never converts an image-bearing host input into a text-only steering notice', async () => {
  const reading = Promise.withResolvers(), release = Promise.withResolvers()
  const read = tool('read', { async execute() {
    reading.resolve()
    await release.promise
    return { content: 'done' }
  } })
  const { session, facts } = await open([], {
    tools: [read],
    inlineHostInputs: (_, notices) => new Set(notices.map(n => n.inputId)),
  }, batch('read'))
  await session.submit('run', 'read', { origin: human })
  await reading.promise
  try {
    await session.submit('notice', 'report', { origin: host, images })
  } finally { release.resolve() }
  expect(await session.settled('notice')).toMatchObject({ status: 'completed', images })
  expect(facts('steer/admitted')).toEqual([])
})

it.each(['text', 'image'])('discards a stale provider batch overtaken by a %s steer before charging it', async kind => {
  const begun = Promise.withResolvers(), drain = Promise.withResolvers()
  const content = kind === 'text' ? 'review only' : ''
  const writer = tool('write', { effect: 'write' })
  const calls = []
  const { session, facts } = await open([], { maxToolCalls: 1, tools: [writer], yieldToSteering: { waits: [], sampling: true } },
    async (request, emit) => {
      calls.push(request)
      if (calls.length === 1) {
        request.onActivity('tool-arguments')
        begun.resolve()
        await drain.promise
        return { type: 'tools', calls: [call('write'), { ...call('write'), id: 'other' }], continuation: {} }
      }
      emit('used new input')
      return end
    })
  await session.submit('run', 'write', { origin: human })
  await begun.promise
  try {
    await session.steer('detail', content, { origin: human, ...(kind === 'image' && { images }) })
    expect(calls[0].signal.aborted).toBe(true)
    expect(calls[0].turnSignal.aborted).toBe(false)
  } finally { drain.resolve() }
  expect(await session.settled('run')).toMatchObject({ status: 'completed', answer: 'used new input' })
  expect(calls).toHaveLength(2)
  expect(calls[1].continuation).toBeUndefined()
  expect(calls[1].messages).toEqual([
    { role: 'user', content: 'write' },
    { role: 'user', content, ...(kind === 'image' && { images, imageInputId: 'run' }) },
  ])
  expect(facts('tool/request')).toEqual([])
  expect(writer.execute).not.toHaveBeenCalled()
})

it('keeps the earliest actual stop source on the turn and rejects arbitrary journal labels', async () => {
  const started = Promise.withResolvers()
  const { session, facts, log } = await open([], { yieldToSteering: { waits: [], sampling: true } },
    request => new Promise((_, reject) => {
      request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true })
      started.resolve()
    }))
  await session.submit('run', 'work', { origin: human })
  await started.promise
  await expect(session.cancel('run', 'other')).rejects.toMatchObject({ code: 'INVALID_STOP_SOURCE' })
  await Promise.all([session.cancel('run', 'operator'), session.cancel('run', 'shutdown')])
  expect(facts('turn/stopped')).toEqual([{ type: 'turn/stopped', inputId: 'run', start: 2, stopSource: 'operator' }])
  expect(replayTextHistory(log)).toEqual(session.snapshot())
  expect(() => replayTextHistory(records([admit('run', human), start('run'),
    { ...facts('turn/stopped')[0], stopSource: 'other' }]))).toThrow('Invalid text-session history')
})

it('fails closed before the first model call if the host cannot verify ownership', async () => {
  const authorizeEffect = vi.fn(async () => { throw Error('owner unavailable') })
  const { session, generate, facts } = await open([], { authorizeEffect })
  await session.submit('run', 'check')
  expect(await session.settled('run')).toMatchObject({ status: 'stopped' })
  expect(authorizeEffect.mock.calls).toEqual([['run', 'model', undefined]])
  expect(generate).not.toHaveBeenCalled()
  expect(facts('turn/stopped')).toMatchObject([{ stopSource: 'authority' }])
  expect(session.unconfirmedTurn).toBeUndefined()
})

it('rechecks the model after a successful serial tool without repeating its effect', async () => {
  const read = tool('read')
  const authorizeEffect = vi.fn(async () => read.execute.mock.calls.length === 0)
  const { session, generate, facts } = await open([], { tools: [read], authorizeEffect }, batch('read'))
  await session.submit('run', 'check')
  expect(await session.settled('run')).toMatchObject({ status: 'stopped' })
  expect(authorizeEffect.mock.calls.map(([, kind]) => kind)).toEqual(['model', 'tool', 'model'])
  expect(generate).toHaveBeenCalledOnce()
  expect(read.execute).toHaveBeenCalledOnce()
  expect(facts('tool/result')).toMatchObject([{ callId: 'read', content: 'read' }])
})

it.each([1, 2])('a durable approval cannot override lost authority with dispatch cap %i', async (cap) => {
  let owned = true
  const write = tool('write', { effect: 'write', confirmEachCall: true })
  const tail = tool('tail', { concurrencySafe: true })
  const requestApproval = vi.fn(async () => 'allow')
  const authorizeEffect = vi.fn(async () => owned)
  const { session, log, facts, generate } = await open([], {
    tools: [write, tail], maxParallelToolCalls: cap, requestApproval, authorizeEffect,
  }, batch('write', 'tail'))
  session.subscribe(({ record }) => {
    if (record?.fact.type === 'tool/approval') owned = false
  })
  await session.submit('run', 'uncertain write', { approval: 'full-access' })
  expect(await session.settled('run')).toMatchObject({ status: 'stopped' })
  expect(requestApproval).toHaveBeenCalledOnce()
  expect(requestApproval.mock.calls[0][3]).toMatchObject({ confirmEachCall: true })
  expect(facts('tool/approval')).toMatchObject([{ callId: 'write', decision: 'allow' }])
  expect(authorizeEffect.mock.calls).toEqual([['run', 'model', undefined], ['run', 'tool', 'write']])
  expect(write.execute).not.toHaveBeenCalled()
  expect(tail.execute).not.toHaveBeenCalled()
  expect(generate).toHaveBeenCalledOnce()
  // A pre-dispatch stop has no serial result. Parallel batches settle every call in order.
  expect(facts('turn/stopped')).toHaveLength(1)
  expect(facts('tool/result').map((fact) => [fact.callId, fact.errorCode])).toEqual(
    cap === 1 ? [] : ['write', 'tail'].map((id) => [id, 'TOOL_CANCELLED_BEFORE_DISPATCH']),
  )
  expect(replayTextHistory(log)).toEqual(session.snapshot())
})

async function pendingAuthorization(guard, options = {}) {
  const checking = Promise.withResolvers()
  const late = Promise.withResolvers()
  const write = tool('write', { effect: 'write' })
  const requestApproval = vi.fn(async () => 'allow')
  const fixture = await open([], {
    tools: [write], requestApproval, ...options,
    authorizeEffect(id, kind) {
      if (id !== 'run' || kind !== guard) return true
      checking.resolve()
      return late.promise
    },
  }, batch('write'))
  await fixture.session.submit('run', 'write', { approval: 'ask-all' })
  await checking.promise
  return { ...fixture, write, requestApproval, release: late.resolve }
}

it.each([
  ['model', true],
  ['model', false],
  ['tool', true],
  ['tool', false],
])('an interruption committed during the %s guard beats a late decision of %s', async (guard, decision) => {
  const { session, journal, log, generate, facts, write, release } = await pendingAuthorization(guard)
  try {
    if (guard === 'tool') expect(facts('tool/approval')).toMatchObject([{ callId: 'write', decision: 'allow' }])
    await journal.append(log.length, { type: 'turn/interrupted', inputId: 'run', start: 2 })
    expect(await session.settled('run')).toMatchObject({ status: 'interrupted' })
  } finally {
    release(decision)
  }
  await new Promise((resolve) => setImmediate(resolve))
  expect(write.execute).not.toHaveBeenCalled()
  expect(generate).toHaveBeenCalledTimes(guard === 'tool' ? 1 : 0)
  expect(facts('tool/result')).toEqual([])
  expect(facts('turn/interrupted')).toHaveLength(1)
  expect(facts('turn/stopped')).toHaveLength(0)
  generate.mockResolvedValueOnce(end)
  await session.submit('next', 'report only', { origin: human })
  expect(await session.settled('next')).toMatchObject({ status: 'completed' })
  expect(replayTextHistory(log)).toEqual(session.snapshot())
})

it('does not launch after a redirect was withdrawn during the final ownership check', async () => {
  const { session, facts, write, release } = await pendingAuthorization('tool', { yieldToSteering: { waits: [] } })
  try {
    expect(facts('tool/approval')).toMatchObject([{ decision: 'allow' }])
    await session.steer('s', 'Wait', { origin: human })
    await session.cancelSteer('s')
  } finally { release(true) }
  expect((await session.settled('run')).status).toBe('completed')
  expect(facts('tool/result')).toMatchObject([{ errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH' }])
  expect(write.execute).not.toHaveBeenCalled()
})

it('never lends a prior approval across a policy switch and switch back during authorization', async () => {
  const { session, log, facts, write, requestApproval, release } = await pendingAuthorization('tool')
  try {
    expect(facts('tool/approval')).toMatchObject([{ callId: 'write', decision: 'allow' }])
    const { start, revision } = session.approvalState()
    const changed = await session.setApproval('run', start, revision, 'scoped')
    await session.setApproval('run', start, changed.revision, 'ask-all')
  } finally {
    release(true)
  }
  expect(await session.settled('run')).toMatchObject({ status: 'completed' })
  expect(facts('turn/approval-policy').map((fact) => fact.policy)).toEqual(['scoped', 'ask-all'])
  expect(requestApproval).toHaveBeenCalledOnce()
  expect(write.execute).not.toHaveBeenCalled()
  expect(facts('tool/result')).toMatchObject([{ callId: 'write', errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH' }])
  expect(replayTextHistory(log)).toEqual(session.snapshot())
})

it('overlaps authorized read bodies while preserving request order for all receipts', async () => {
  const running = new Set()
  const secondCommitted = Promise.withResolvers()
  let peak = 0
  const names = ['first', 'second', 'third']
  const tools = names.map((name) => tool(name, {
    concurrencySafe: true,
    async execute() {
      running.add(name)
      peak = Math.max(peak, running.size)
      await new Promise((resolve) => setImmediate(resolve))
      running.delete(name)
      return { content: name }
    },
  }))
  const authorizeEffect = vi.fn(async (_id, _kind, name) => name === 'third' ? secondCommitted.promise : true)
  const { session, log, facts, generate } = await open([], {
    tools, authorizeEffect, maxParallelToolCalls: 2,
  }, batch(...names))
  // A prior sibling result can advance the journal while a valid guard is pending.
  session.subscribe(({ record }) => {
    if (record?.fact.type === 'tool/result' && record.fact.callId === 'second') secondCommitted.resolve(true)
  })
  await session.submit('run', 'batch')
  expect(await session.settled('run')).toMatchObject({ status: 'completed' })
  expect(peak).toBe(2)
  expect(authorizeEffect.mock.calls.map(([, kind, name]) => name ?? kind)).toEqual(['model', ...names, 'model'])
  expect(facts('tool/result').map((fact) => fact.callId)).toEqual(names)
  const results = generate.mock.calls[1][0].messages.filter((m) => m.role === 'tool')
  expect(results.map((m) => m.content)).toEqual(names)
  expect(replayTextHistory(log)).toEqual(session.snapshot())
})

it('a pending parallel guard cannot launch on a late allow after another guard revoked the batch', async () => {
  const tools = ['first', 'second', 'third'].map((name) => tool(name, { concurrencySafe: true }))
  const authorizeEffect = vi.fn(async (_id, kind, name) => {
    if (kind === 'model') return true
    if (name === 'first') return new Promise((resolve) => setImmediate(() => resolve(true)))
    return false
  })
  const { session, log, facts, generate } = await open([], {
    tools, authorizeEffect, maxParallelToolCalls: 2,
  }, batch('first', 'second', 'third'))
  await session.submit('run', 'batch')
  expect(await session.settled('run')).toMatchObject({ status: 'stopped' })
  expect(authorizeEffect.mock.calls.map(([, kind, name]) => name ?? kind)).toEqual(['model', 'first', 'second'])
  for (const entry of tools) expect(entry.execute).not.toHaveBeenCalled()
  expect(generate).toHaveBeenCalledOnce()
  expect(facts('tool/result').map((fact) => [fact.callId, fact.errorCode])).toEqual(
    ['first', 'second', 'third'].map((id) => [id, 'TOOL_CANCELLED_BEFORE_DISPATCH']),
  )
  expect(replayTextHistory(log)).toEqual(session.snapshot())
})

it('authorization of an outer program grants no authority to a nested effect', async () => {
  const write = tool('write', { effect: 'write' })
  const program = tool('program', {
    execute: vi.fn(async (_, context) => context.invokeNestedTool(call('write'))),
  })
  const authorizeEffect = vi.fn(async (_id, _kind, name) => name !== 'write')
  const { session, generate } = await open([], {
    tools: [write], toolEntry: () => program, nestedToolCalls: true, authorizeEffect,
    requestApproval: async () => 'allow',
  }, batch('program'))
  await session.submit('run', 'program', { approval: 'ask-changes' })
  expect(await session.settled('run')).toMatchObject({ status: 'stopped' })
  expect(authorizeEffect.mock.calls.map(([, kind, name]) => name ?? kind)).toEqual(['model', 'program', 'write'])
  expect(program.execute).toHaveBeenCalledOnce()
  expect(write.execute).not.toHaveBeenCalled()
  expect(generate).toHaveBeenCalledOnce()
})

it.each([1, 2])('prioritizes human steering during a read-only wait without issuing an old batch tail (cap %i)', async cap => {
  const ready = Promise.withResolvers()
  const external = Promise.withResolvers()
  const waiter = tool('wait_agent', { execute: vi.fn(async (_args, ctx) => {
    ready.resolve()
    return Promise.race([external.promise, new Promise((_, reject) =>
      ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason), { once: true }))])
  }) })
  const publish = tool('publish', { effect: 'write' })
  const {session, generate, facts, log} = await open([], {
    tools: [waiter, publish], authorizeEffect: () => true, maxParallelToolCalls: cap,
    yieldToSteering: { waits: ['wait_agent'] },
  }, batch('wait_agent', 'publish'))
  await session.submit('run', 'Wait for tests then publish', { origin: goal })
  await ready.promise
  const command = () => session.steer('change', 'Do not publish. Summarize only.', {origin:human})
  await command()
  await command()
  try {
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2), { timeout: 1300 })
  } finally { external.resolve({ content: 'Independent test completed.' }) }
  expect((await session.settled('run')).status).toBe('completed')
  expect(generate.mock.calls[1][0].messages.at(-1)).toMatchObject({role:'user',content:'Do not publish. Summarize only.'})
  expect(waiter.execute).toHaveBeenCalledOnce()
  expect(publish.execute).not.toHaveBeenCalled()
  expect(facts('tool/result').map(r => r.errorCode)).toEqual(['TOOL_WAIT_INTERRUPTED','TOOL_CANCELLED_BEFORE_DISPATCH'])
  expect(facts('steer/applied')).toHaveLength(1)
  expect(replayTextHistory(log)).toEqual(session.snapshot())
})

it('ends an outstanding approval on a new direction and leaves later user work available', async () => {
  const waiting = Promise.withResolvers()
  const publish = tool('publish', { effect: 'write' })
  const respond = Promise.withResolvers()
  const { session, generate, facts } = await open([], {
    tools: [publish], requestApproval: () => { waiting.resolve(); return respond.promise },
    yieldToSteering: { waits: ['wait_agent'] },
  }, batch('publish'))
  await session.submit('run', 'Publish the report', { origin: human, approval: 'ask-all' })
  await waiting.promise
  await session.steer('change', 'Use a different date.', { origin: human })
  try {
    await vi.waitFor(() => expect(generate).toHaveBeenCalledTimes(2), { timeout: 1300 })
  } finally { respond.resolve('allow') }
  expect((await session.settled('run')).status).toBe('completed')
  expect(publish.execute).not.toHaveBeenCalled()
  expect(facts('tool/result')[0].errorCode).toBe('TOOL_CANCELLED_BEFORE_DISPATCH')
})

it.each([1, 2])('a revoked approval stays revoked when steering is withdrawn before admission (cap %i)', async cap => {
  const waiting = Promise.withResolvers(), late = Promise.withResolvers()
  const publish = tool('publish', { effect: 'write' }), tail = tool('tail', { effect: 'write' })
  const requestApproval = vi.fn(() => { waiting.resolve(); return late.promise })
  const { session, facts, log } = await open([], {
    tools: [publish, tail], maxParallelToolCalls: cap, requestApproval, yieldToSteering: { waits: [] },
  }, batch('publish', 'tail'))
  await session.submit('run', 'Publish', { origin: human, approval: 'ask-all' })
  await waiting.promise
  await Promise.all([session.steer('s', 'Wait', { origin: human }), session.cancelSteer('s')])
  late.resolve('allow')
  expect((await session.settled('run')).status).toBe('completed')
  expect(session.steerState('s').status).toBe('cancelled')
  expect(requestApproval).toHaveBeenCalledOnce()
  expect(publish.execute).not.toHaveBeenCalled()
  expect(tail.execute).not.toHaveBeenCalled()
  expect(facts('tool/approval')).toEqual([])
  expect(facts('tool/result').map(f => f.errorCode)).toEqual(Array(2).fill('TOOL_CANCELLED_BEFORE_DISPATCH'))
  expect(replayTextHistory(log)).toEqual(session.snapshot())
})

it.each([1, 2])('distinguishes a closed approval from an audit failure (cap %i)', async cap => {
  for (const code of ['APPROVAL_CLOSED', 'AUDIT_FAILED']) {
    const publish = tool('publish', { effect: 'write' }), tail = tool('tail')
    const { session, facts, log } = await open([], {
      tools: [publish, tail], maxParallelToolCalls: cap,
      requestApproval: async () => { throw Object.assign(Error('question lost'), { code }) },
    }, batch('publish', 'tail'))
    await session.submit('run', 'Publish', { origin: human, approval: 'ask-changes' })
    const settled = await session.settled('run')
    expect(publish.execute).not.toHaveBeenCalled()
    expect(facts('tool/approval')).toEqual([])
    if (code === 'APPROVAL_CLOSED') {
      expect(settled.status).toBe('completed')
      expect(facts('tool/result').map(f => f.errorCode)).toEqual(['TOOL_APPROVAL_UNAVAILABLE', undefined])
      expect(tail.execute).toHaveBeenCalledOnce()
    } else {
      expect(settled).toMatchObject({ status: 'failed', code })
      expect(facts('tool/result')).toEqual([])
      expect(tail.execute).not.toHaveBeenCalled()
    }
    expect(replayTextHistory(log)).toEqual(session.snapshot())
  }
})

it('does not treat an input admitted before a live interruption as a fresh recovery request', async () => {
  const wait = Promise.withResolvers(), startWrite = Promise.withResolvers()
  const held = tool('held', { effect:'write', execute:vi.fn(() => {startWrite.resolve();return wait.promise}) })
  const generate = vi.fn(async r => r.inputId === 'live' ? {type:'tools',calls:[call('held')]} : end)
  const {session, facts} = await open([], {
    tools:[held], requestApproval:async () => 'allow', deferRestoredQueue:true,
  }, generate)
  await session.submit('live','Run', {origin:human,approval:'ask-all'})
  await startWrite.promise
  const old = await session.submit('before','Never send unless explicitly requested', {origin:human})
  wait.resolve({content:'Unknown',outcomeUnknown:true,errorCode:'TOOL_EXECUTION_OUTCOME_UNKNOWN'})
  await vi.waitFor(() => expect(session.unconfirmedTurn).toBe('live'))
  await session.acknowledgeInterruption('live',2,{deferQueue:true})
  await session.submit('after','What happened?', {origin:human})
  expect((await session.settled('after')).status).toBe('completed')
  expect(generate.mock.calls.map(([r]) => r.inputId)).toEqual(['live','after'])
  expect(session.input(old.inputId)).toMatchObject({status:'queued',admitted:old.admitted})
  expect(facts('turn/start').at(-1).beforeQueued).toBe(old.admitted)
})

it.each([1,2])('R3: reconciles in the original live turn and does not pay for or issue the remaining batch (cap %i)', async maxParallelToolCalls => {
  const writer = tool('write',{effect:'write',execute:vi.fn(async () => ({
    content:'original receipt',errorCode:'TOOL_EXECUTION_OUTCOME_UNKNOWN',outcomeUnknown:true,
  }))})
  const tail = tool('old_tail',{effect:'write'})
  const inspect = tool('inspect')
  let uncertain = 0
  const effectRecovery = {
    observe:(_ctx, _name, _args, _effect, result) => {
      if (result.outcomeUnknown) uncertain++
      return !!result.outcomeUnknown
    },
    check:(_id, name) => uncertain && name === 'write' ? 'Inspect the existing receipt.' : undefined,
  }
  const requestApproval = vi.fn(async () => 'allow')
  let initial = 0
  const model = vi.fn(async () => {
    initial++
    if (initial === 1) return {type:'tools',calls:[call('write'),call('old_tail')]}
    if (initial === 2) return {type:'tools',calls:[call('inspect'), {...call('write'),id:'replay'}]}
    return end
  })
  const { session, facts, log } = await open([],{
    tools:[writer,tail,inspect], requestApproval, maxParallelToolCalls, effectRecovery,
  }, model)
  await session.submit('work','Do it once',{origin:human,approval:'ask-changes'})
  expect((await session.settled('work')).status).toBe('completed')
  expect(uncertain).toBe(1)
  expect(writer.execute).toHaveBeenCalledOnce()
  expect(inspect.execute).toHaveBeenCalledOnce()
  expect(tail.execute).not.toHaveBeenCalled()
  expect(requestApproval).toHaveBeenCalledOnce()
  expect(facts('tool/result').map(f => f.errorCode)).toEqual([
    'TOOL_EXECUTION_OUTCOME_UNKNOWN', 'TOOL_CANCELLED_BEFORE_DISPATCH', undefined, 'TOOL_EFFECT_UNRESOLVED'])
  expect(model.mock.calls[1][0].messages.find(m=>m.callId==='write')?.content).toBe('original receipt')
  expect(model).toHaveBeenCalledTimes(3)
  expect(replayTextHistory(log)).toEqual(session.snapshot())
})
