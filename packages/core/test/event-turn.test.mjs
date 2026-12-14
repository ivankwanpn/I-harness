import { expect, it, vi } from 'vitest'
import { openTextSession, replayTextHistory } from '@ih-neo/core'

it('keeps original image references immutable and refuses images on a text-only journal before appending', async () => {
  const image = {
    sha256: 'a'.repeat(64),
    mediaType: 'image/png',
    name: 'screen.png',
    bytes: 123,
    width: 2,
    height: 2,
  }
  const j = journal()
  j.store.supportsToolFacts = false
  const s = await openTextSession(j.store, echo())
  try {
    await expect(s.submit('one', '', { images: [image] })).rejects.toMatchObject({
      code: 'JOURNAL_IMAGE_SUPPORT_REQUIRED',
    })
    expect(j.data).toHaveLength(0)
    expect(() =>
      replayTextHistory([
        {
          revision: 1,
          fact: {
            type: 'input/admitted',
            inputId: 'one',
            text: '',
            images: [{ ...image, dataBase64: 'AQID' }],
          },
        },
      ]),
    ).toThrow()
    expect(() =>
      replayTextHistory([
        { revision: 1, fact: { type: 'input/admitted', inputId: 'one', text: '', images: new Array(1) } },
      ]),
    ).toThrow()
    const valid = replayTextHistory([
      { revision: 1, fact: { type: 'input/admitted', inputId: 'one', text: '', images: [image] } },
    ])
    image.name = 'changed'
    expect(valid.inputs[0].images[0].name).toBe('screen.png')
  } finally {
    await s.close()
  }
})

it('never substitutes a fixed model for a queued input carrying another binding', async () => {
  const fact = {
    type: 'input/admitted',
    inputId: 'p',
    text: 'original',
    binding: {
      version: 1,
      profile: 'selected',
      model: 'cedar',
      fingerprint: 'a'.repeat(64),
    },
  }
  const j = journal([{ revision: 1, fact }])
  j.store.supportsToolFacts = true
  const fallback = echo()
  const s = await openTextSession(j.store, fallback)
  try {
    expect(await s.settled('p')).toMatchObject({
      status: 'failed',
      component: 'session',
      code: 'MODEL_BINDING_REQUIRED',
    })
    expect(fallback.generate).not.toHaveBeenCalled()
    expect(replayTextHistory(j.data).inputs[0].binding).toEqual(fact.binding)
    expect(() =>
      replayTextHistory([
        {
          revision: 1,
          fact: {
            ...fact,
            binding: { ...fact.binding, authorization: 'not a binding field' },
          },
        },
      ]),
    ).toThrow()
  } finally {
    await s.close()
  }
})

it('stops an outstanding cold model binding before any provider step is issued', async () => {
  const binding = { version: 1, profile: null, model: 'local', fingerprint: 'b'.repeat(64) }
  const j = journal([{ revision: 1, fact: { type: 'input/admitted', inputId: 'id', text: 'go', binding } }])
  const start = Promise.withResolvers(),
    resume = Promise.withResolvers(),
    model = echo()
  const s = await openTextSession(j.store, model, {
    restoreModel: async (_binding, signal) => {
      start.resolve(signal)
      await resume.promise
      return model
    },
  })
  try {
    const signal = await start.promise
    const stopping = s.cancel('id')
    if (!signal.aborted) await new Promise((done) => signal.addEventListener('abort', done, { once: true }))
    resume.resolve()
    expect((await stopping).status).toBe('stopped')
    expect(model.generate).not.toHaveBeenCalled()
  } finally {
    resume.resolve()
    await s.close()
  }
})

// A single-writer journal with the same compare-and-append contract as the disk port.
function journal(initial = []) {
  const data = structuredClone(initial),
    listeners = new Set()
  const push = (record) => {
    for (const listener of listeners) listener(record)
  }
  const store = {
    sessionId: 's',
    read: vi.fn(async () => data.slice()),
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    append: vi.fn(async (after, fact) => {
      if (data.length !== after) throw Error('revision conflict')
      const record = { revision: after + 1, fact: structuredClone(fact) }
      data.push(record)
      push(record)
      return record
    }),
  }
  return { store, data, push, listeners }
}
const echo = () => ({
  generate: vi.fn(async (request, onText) => {
    onText('reply:' + request.messages.at(-1).content)
    return { type: 'end' }
  }),
})
const deferred = () => Promise.withResolvers()

it.each(['writing the claim', 'preparing the model', 'writing a stop', 'losing the stop'])(
  'drains an unissued turn on close while %s without dispatch or false success',
  async (phase) => {
    const queue = new AbortController(),
      entered = deferred(),
      exit = deferred()
    const j = journal(),
      append = j.store.append,
      model = echo()
    const hold = async () => {
      entered.resolve()
      await exit.promise
    }
    j.store.append = async (after, fact) => {
      if (fact.type === 'turn/start') {
        if (phase === 'writing the claim') await hold()
        if (phase.includes('stop')) queue.abort()
      }
      if (fact.type === 'turn/stopped' && phase.includes('stop')) {
        await hold()
        if (phase === 'losing the stop') throw Error('could not persist stop')
      }
      return append(after, fact)
    }
    if (phase === 'preparing the model') {
      model.prepare = async () => {
        await hold()
        return { measurement: {}, generate: model.generate }
      }
    }
    const s = await openTextSession(j.store, model, { queueSignal: queue.signal })
    await s.submit('x', 'do not dispatch')
    await entered.promise
    queue.abort()
    const drained = s.close()
    exit.resolve()
    const failed = phase === 'losing the stop'
    if (failed) await expect(drained).rejects.toMatchObject({ code: 'APPEND_FAILED', inputId: 'x' })
    else await drained
    expect(model.generate).not.toHaveBeenCalled()
    expect(j.data.filter((r) => r.fact.type === 'turn/stopped')).toHaveLength(failed ? 0 : 1)
    expect(j.listeners.size).toBe(0)
    const cold = await openTextSession(j.store, model)
    try {
      expect(cold.unconfirmedTurn).toBe(failed ? 'x' : undefined)
      expect(cold.input('x').status).toBe(failed ? 'started' : 'stopped')
      expect(model.generate).not.toHaveBeenCalled()
    } finally {
      await cold.close()
    }
  },
)

it('leaves the next admission queued when owner shutdown starts during the current settlement', async () => {
  const lifetime = new AbortController(),
    j = journal(),
    first = deferred(),
    release = deferred()
  const observed = []
  const model = {
    async generate(req) {
      observed.push(req.inputId)
      if (req.inputId === 'a') {
        first.resolve()
        await release.promise
      }
      return { type: 'end' }
    },
  }
  const session = await openTextSession(j.store, model, { queueSignal: lifetime.signal })
  try {
    await session.submit('a', 'first')
    await first.promise
    const b = await session.submit('b', 'preserve this draft')
    lifetime.abort()
    release.resolve()
    expect(await session.settled('a')).toMatchObject({ status: 'completed' })
    // Reading an admission by its original ID must also wait behind any pending claim.
    expect(await session.submit('b', 'preserve this draft')).toMatchObject({
      admitted: b.admitted,
      status: 'queued',
    })
    expect(session.queueDormant).toBe(true)
    await expect(session.resumeQueuedInput('b', b.admitted)).rejects.toMatchObject({ code: 'SESSION_CLOSED' })
    expect(observed).toEqual(['a'])
  } finally {
    release.resolve()
    await session.close()
  }
  expect(j.data.some((r) => r.fact.type === 'turn/start' && r.fact.inputId === 'b')).toBe(false)
  const later = await openTextSession(j.store, model)
  try {
    expect(await later.settled('b')).toMatchObject({ status: 'completed' })
    expect(observed).toEqual(['a', 'b'])
  } finally {
    await later.close()
  }
})

it('does not claim a cold queue when its owner started draining during open', async () => {
  const lifetime = new AbortController(),
    model = echo()
  const j = journal([{ revision: 1, fact: { type: 'input/admitted', inputId: 'b', text: 'stays queued' } }])
  j.store.read.mockImplementationOnce(async () => {
    lifetime.abort()
    return j.data.slice()
  })
  const s = await openTextSession(j.store, model, { queueSignal: lifetime.signal })
  try {
    expect(await s.submit('b', 'stays queued')).toMatchObject({ status: 'queued' })
    expect(j.store.append).not.toHaveBeenCalled()
    expect(model.generate).not.toHaveBeenCalled()
  } finally {
    await s.close()
  }
})

it('settles a claim that committed during shutdown without starting the model', async () => {
  const lifetime = new AbortController(),
    model = echo(),
    j = journal()
  const s = await openTextSession(j.store, model, { queueSignal: lifetime.signal })
  s.subscribe((event) => {
    if (event.type === 'committed' && event.record.fact.type === 'turn/start') lifetime.abort()
  })
  try {
    await s.submit('x', 'claimed')
    expect(await s.settled('x')).toMatchObject({ status: 'stopped' })
    expect(model.generate).not.toHaveBeenCalled()
    expect(j.data.map((r) => r.fact.type)).toEqual(['input/admitted', 'turn/start', 'turn/stopped'])
  } finally {
    await s.close()
  }
})

it('sleeps at idle and dispatches once after durable admission and start, even with repeated notices', async () => {
  vi.useFakeTimers()
  const j = journal(),
    model = echo(),
    s = await openTextSession(j.store, model)
  try {
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(vi.getTimerCount()).toBe(0)
    expect(j.store.read).toHaveBeenCalledTimes(1)
    expect(j.store.append).not.toHaveBeenCalled()
    expect(model.generate).not.toHaveBeenCalled()
    const order = []
    s.subscribe((event) => order.push(event.type === 'committed' ? event.record.fact.type : event.type))
    await Promise.all([s.submit('i', '  ask  '), s.submit('i', '  ask  ')])
    expect(await s.settled('i')).toMatchObject({ status: 'completed', answer: 'reply:  ask  ' })
    for (const entry of j.data) j.push(structuredClone(entry))
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(order).toEqual(['input/admitted', 'turn/start', 'model/activity', 'assistant/chunk', 'turn/end'])
    expect(model.generate).toHaveBeenCalledTimes(1)
    expect(j.store.read).toHaveBeenCalledTimes(1)
    expect(j.store.append).toHaveBeenCalledTimes(3)
    await expect(s.submit('i', 'changed')).rejects.toMatchObject({ code: 'INPUT_ID_CONFLICT' })
    const cold = replayTextHistory(j.data)
    expect(cold).toEqual(s.snapshot())
    expect(cold.messages).toEqual([
      { role: 'user', content: '  ask  ' },
      { role: 'assistant', content: 'reply:  ask  ' },
    ])
  } finally {
    await s.close()
    vi.useRealTimers()
  }
})

it('joins the startup snapshot and ordered notifications without a lost wake', async () => {
  const j = journal(),
    reading = deferred(),
    resume = deferred(),
    model = echo()
  j.store.read.mockImplementationOnce(async () => {
    const cut = j.data.slice()
    reading.resolve()
    await resume.promise
    return cut
  })
  const opening = openTextSession(j.store, model)
  await reading.promise
  const admitted = await j.store.append(0, {
    type: 'input/admitted',
    inputId: 'cold',
    text: 'before open returned',
  })
  j.push(admitted)
  resume.resolve()
  const s = await opening
  try {
    expect((await s.settled('cold')).status).toBe('completed')
    expect(model.generate).toHaveBeenCalledTimes(1)
  } finally {
    await s.close()
  }
})

it('wakes the next queued input on settlement, skips explicitly cancelled work and uses only committed context', async () => {
  const j = journal(),
    first = deferred(),
    finish = deferred(),
    contexts = []
  const model = {
    async generate(req, send) {
      contexts.push(req.messages.map((m) => m.content))
      if (req.inputId === 'a') {
        first.resolve()
        await finish.promise
      }
      send('answer ' + req.inputId)
      return { type: 'end' }
    },
  }
  const s = await openTextSession(j.store, model)
  try {
    await s.submit('a', 'first')
    await first.promise
    await s.submit('b', 'discard')
    await s.submit('c', 'third')
    expect((await s.cancel('b')).status).toBe('cancelled')
    expect(contexts).toHaveLength(1)
    finish.resolve()
    await s.settled('c')
    expect(contexts).toEqual([['first'], ['first', 'answer a', 'third']])
    expect(j.data.filter((r) => r.fact.type === 'turn/start').map((r) => r.fact.inputId)).toEqual(['a', 'c'])
  } finally {
    finish.resolve()
    await s.close()
  }
})

it('requires provider quiescence before confirming a live stop and discards late deltas', async () => {
  const j = journal(),
    began = deferred(),
    abortSeen = deferred(),
    cleaned = deferred()
  let late
  const model = {
    async generate(req, send) {
      late = send
      send('preview')
      req.signal.addEventListener('abort', () => abortSeen.resolve(), { once: true })
      began.resolve()
      await cleaned.promise
      req.signal.throwIfAborted()
      return { type: 'end' }
    },
  }
  const s = await openTextSession(j.store, model),
    pieces = []
  s.subscribe((e) => {
    if (e.type === 'assistant/chunk') pieces.push(e.text)
  })
  try {
    await s.submit('stop', 'please')
    await began.promise
    await expect(s.acknowledgeInterruption('stop', 2)).rejects.toMatchObject({
      code: 'NOT_AN_ORPHANED_CLAIM',
    })
    const stopping = s.cancel('stop')
    await abortSeen.promise
    expect(s.snapshot().inputs[0].status).toBe('started')
    late('too late')
    cleaned.resolve()
    expect((await stopping).status).toBe('stopped')
    late('after release')
    expect(pieces).toEqual(['preview'])
    expect(s.snapshot().messages).toEqual([])
  } finally {
    cleaned.resolve()
    await s.close()
  }
})

it('preserves a real cleanup failure during a stop', async () => {
  const j = journal(),
    began = deferred(),
    native = Object.assign(Error('original cleanup failure'), { code: 'MODEL_CLEANUP' })
  const s = await openTextSession(j.store, {
    async generate(req) {
      const aborted = new Promise((resolve) => req.signal.addEventListener('abort', resolve, { once: true }))
      began.resolve()
      await aborted
      throw native
    },
  })
  const faults = []
  s.subscribe((e) => {
    if (e.type === 'fault') faults.push(e.error)
  })
  try {
    await s.submit('i', 'hi')
    await began.promise
    expect(await s.cancel('i')).toMatchObject({ status: 'failed', code: 'MODEL_CLEANUP' })
    expect(faults[0].cause).toBe(native)
  } finally {
    await s.close()
  }
})

it('isolates model failure from storage and the following request', async () => {
  const j = journal(),
    original = Object.assign(Error('upstream'), { code: 'UPSTREAM_END_MISSING' }),
    faults = []
  const model = {
    async generate(req, send) {
      if (req.inputId === 'bad') {
        send('partial')
        throw original
      }
      expect(req.messages.map((m) => m.content)).toEqual(['again'])
      send('ok')
      return { type: 'end' }
    },
  }
  const s = await openTextSession(j.store, model)
  s.subscribe((e) => {
    if (e.type === 'fault') faults.push(e.error)
  })
  try {
    await s.submit('bad', 'failed text')
    expect(await s.settled('bad')).toMatchObject({ status: 'failed', code: 'UPSTREAM_END_MISSING' })
    expect(s.snapshot().messages).toEqual([])
    expect(faults[0]).toMatchObject({ component: 'model', inputId: 'bad', cause: original })
    await s.submit('good', 'again')
    expect((await s.settled('good')).answer).toBe('ok')
  } finally {
    await s.close()
  }
})

it.each(['input/admitted', 'turn/start', 'turn/end'])(
  'fences an uncertain journal write at %s',
  async (type) => {
    const j = journal(),
      append = j.store.append.getMockImplementation(),
      native = Object.assign(Error('disk full'), { code: 'ENOSPC' }),
      model = echo()
    j.store.append.mockImplementation(async (after, fact) => {
      if (fact.type === type) throw native
      return append(after, fact)
    })
    const s = await openTextSession(j.store, model),
      faults = []
    s.subscribe((e) => {
      if (e.type === 'fault') faults.push(e.error)
    })
    try {
      const attempt = async () => {
        await s.submit('i', 'ask')
        return s.settled('i')
      }
      await expect(attempt()).rejects.toMatchObject({
        component: 'journal',
        code: 'APPEND_FAILED',
        cause: native,
      })
      expect(faults.map((e) => e.component)).toEqual(['journal'])
      expect(model.generate).toHaveBeenCalledTimes(type === 'turn/end' ? 1 : 0)
      expect(s.snapshot().messages).toEqual([])
      await expect(s.submit('second', 'next')).rejects.toMatchObject({ component: 'journal' })
    } finally {
      await s.close()
    }
  },
)

it('recovers a physically committed answer after a lost receipt without a second dispatch', async () => {
  const j = journal(),
    append = j.store.append.getMockImplementation(),
    model = echo()
  j.store.append.mockImplementation(async (after, fact) => {
    const r = await append(after, fact)
    if (fact.type === 'turn/end') throw Error('lost acknowledgment')
    return r
  })
  const s = await openTextSession(j.store, model)
  await s.submit('i', 'once')
  await expect(s.settled('i')).rejects.toMatchObject({ component: 'journal' })
  await s.close()
  const reopened = await openTextSession(j.store, model)
  try {
    expect((await reopened.submit('i', 'once')).status).toBe('completed')
    expect((await reopened.settled('i')).answer).toBe('reply:once')
    expect(model.generate).toHaveBeenCalledTimes(1)
  } finally {
    await reopened.close()
  }
})

it('a lost claim receipt never issues an upstream call, even after a restart', async () => {
  const j = journal(),
    append = j.store.append.getMockImplementation(),
    model = echo()
  j.store.append.mockImplementation(async (after, fact) => {
    const receipt = await append(after, fact)
    if (fact.type === 'turn/start') throw Error('claim acknowledged on disk only')
    return receipt
  })
  const first = await openTextSession(j.store, model)
  await first.submit('lost', 'keep my text')
  await expect(first.settled('lost')).rejects.toMatchObject({ component: 'journal' })
  await first.close()
  const resumed = await openTextSession(j.store, model)
  try {
    expect(resumed.unconfirmedTurn).toBe('lost')
    expect((await resumed.submit('lost', 'keep my text')).status).toBe('started')
    expect(model.generate).not.toHaveBeenCalled()
  } finally {
    await resumed.close()
  }
})

it('does not act on a receipt for a different submission', async () => {
  const j = journal(),
    model = echo()
  j.store.append.mockResolvedValueOnce({
    revision: 1,
    fact: { type: 'input/admitted', inputId: 'other', text: 'other' },
  })
  const session = await openTextSession(j.store, model)
  await expect(session.submit('mine', 'original')).rejects.toMatchObject({
    component: 'journal',
    code: 'INVALID_RECEIPT',
  })
  expect(session.snapshot().revision).toBe(0)
  expect(model.generate).not.toHaveBeenCalled()
  await session.close()
})

it('cold replay of a started turn reports uncertainty and preserves the bytes and original input', async () => {
  const records = [
    { revision: 1, fact: { type: 'input/admitted', inputId: 'i', text: 'original' } },
    { revision: 2, fact: { type: 'turn/start', inputId: 'i' } },
  ]
  const j = journal(records),
    model = echo(),
    s = await openTextSession(j.store, model)
  try {
    expect(s.unconfirmedTurn).toBe('i')
    j.push(j.data[1])
    await expect(s.settled('i')).rejects.toMatchObject({ code: 'TURN_OUTCOME_UNKNOWN' })
    await expect(s.cancel('i')).rejects.toMatchObject({ code: 'TURN_OUTCOME_UNKNOWN' })
    expect((await s.submit('i', 'original')).status).toBe('started')
    await expect(s.submit('new', 'later')).rejects.toMatchObject({ code: 'TURN_OUTCOME_UNKNOWN' })
    expect(model.generate).not.toHaveBeenCalled()
    expect(j.data).toEqual(records)
  } finally {
    await s.close()
  }
})

it('refuses a divergent or gapped history and detaches the subscriber that failed to open', async () => {
  const first = { revision: 1, fact: { type: 'input/admitted', inputId: 'a', text: 'original' } }
  for (const bad of [
    { ...first, revision: 3 },
    { revision: 1, fact: { ...first.fact, text: 'changed' } },
    {
      revision: 2,
      fact: { type: 'input/admitted', inputId: 'b', text: 'unrecognised delivery', route: 'next-step' },
    },
    { revision: 2, fact: { type: 'turn/end', inputId: 'a', start: 1, answer: 'invented' } },
  ]) {
    const j = journal([first, bad]),
      model = echo()
    await expect(openTextSession(j.store, model)).rejects.toMatchObject({
      component: 'journal',
      code: 'OPEN_FAILED',
    })
    expect(j.listeners.size).toBe(0)
    expect(model.generate).not.toHaveBeenCalled()
  }
})

it('acknowledges only the exact orphaned claim and executes only a distinct, newly admitted input', async () => {
  const j = journal([
    { revision: 1, fact: { type: 'input/admitted', inputId: 'old', text: 'kept' } },
    { revision: 2, fact: { type: 'turn/start', inputId: 'old' } },
  ])
  const model = echo(),
    s = await openTextSession(j.store, model)
  try {
    await expect(s.acknowledgeInterruption('old', 3)).rejects.toMatchObject({ code: 'CLAIM_MISMATCH' })
    expect((await s.acknowledgeInterruption('old', 2)).status).toBe('interrupted')
    await s.acknowledgeInterruption('old', 2)
    expect((await s.submit('old', 'kept')).status).toBe('interrupted')
    expect(model.generate).not.toHaveBeenCalled()
    await s.submit('new', 'next')
    expect((await s.settled('new')).status).toBe('completed')
    expect(j.data.filter((r) => r.fact.type === 'turn/interrupted')).toHaveLength(1)
    expect(model.generate).toHaveBeenCalledTimes(1)
  } finally {
    await s.close()
  }
})

it('waits for a live provider on close, including close requested from a synchronous chunk listener', async () => {
  const j = journal(),
    started = deferred(),
    release = deferred()
  let closing,
    joined = false
  const s = await openTextSession(j.store, {
    async generate(req, send) {
      send('first')
      started.resolve()
      await release.promise
      req.signal.throwIfAborted()
      return { type: 'end' }
    },
  })
  s.subscribe((n) => {
    if (n.type === 'assistant/chunk')
      closing = s.close().then(() => {
        joined = true
      })
  })
  await s.submit('i', 'hi')
  await started.promise
  await Promise.resolve()
  expect(joined).toBe(false)
  release.resolve()
  await closing
  expect(j.listeners.size).toBe(0)
  expect(j.data.map((r) => r.fact.type)).toEqual(['input/admitted', 'turn/start'])
})

it('a failing view cannot abort model work or overwrite the primary outcome', async () => {
  const j = journal(),
    s = await openTextSession(j.store, echo()),
    faults = []
  s.subscribe((e) => {
    if (e.type === 'assistant/chunk') throw Error('view')
  })
  s.subscribe((e) => {
    if (e.type === 'fault') faults.push(e.error)
  })
  try {
    await s.submit('i', 'hello')
    expect((await s.settled('i')).status).toBe('completed')
    expect(faults.map((e) => e.component)).toEqual(['observer'])
  } finally {
    await s.close()
  }
})

it('keeps the original failure and allows an explicit retry of the original detach', async () => {
  const j = journal(),
    subscribe = j.store.subscribe.bind(j.store),
    cause = Error('detach failed')
  let attempts = 0
  j.store.subscribe = (fn) => {
    const detach = subscribe(fn)
    return () => {
      if (++attempts === 1) throw cause
      detach()
    }
  }
  const session = await openTextSession(j.store, echo())
  await expect(session.close()).rejects.toMatchObject({ component: 'journal', code: 'DETACH_FAILED', cause })
  expect(j.listeners.size).toBe(1)
  await session.close()
  expect(j.listeners.size).toBe(0)
})

it('rebuilds ten thousand committed turns once, with zero historical dispatch or idle rescans', async () => {
  const records = []
  for (let i = 0; i < 10000; i++) {
    const inputId = 'i-' + i,
      start = records.length + 2
    records.push(
      { revision: start - 1, fact: { type: 'input/admitted', inputId, text: 'q' + i } },
      { revision: start, fact: { type: 'turn/start', inputId } },
      { revision: start + 1, fact: { type: 'turn/end', inputId, start, answer: 'a' + i } },
    )
  }
  const j = journal(records),
    model = echo(),
    session = await openTextSession(j.store, model)
  try {
    expect(j.store.read).toHaveBeenCalledTimes(1)
    expect(model.generate).not.toHaveBeenCalled()
    expect(session.snapshot().revision).toBe(30000)
    await session.submit('new', 'next')
    expect((await session.settled('new')).status).toBe('completed')
    expect(model.generate).toHaveBeenCalledTimes(1)
    expect(model.generate.mock.calls[0][0].messages).toHaveLength(20001)
    expect(j.store.read).toHaveBeenCalledTimes(1)
    expect(j.store.append).toHaveBeenCalledTimes(3)
  } finally {
    await session.close()
  }
})
