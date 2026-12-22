import { expect, it, vi } from 'vitest'
import { ihTextModel, MODEL_RETRY_DECLINED, MODEL_RETRY_UNCONFIRMED } from '@ih-neo/ih-text-model'

const ignore = () => {}
const request = () => ({
  sessionId: 's',
  inputId: 'i',
  start: 1,
  messages: [{ role: 'user', content: 'question' }],
  signal: new AbortController().signal,
})
const retry = (phase) => ({ type: 'retry', retry: { phase, detail: 'provider-only' } })
const modes = ['direct', 'prepared']

it.each(modes)('refuses a %s producer offering another attempt after partial tool arguments', async mode => {
  const resumed = vi.fn()
  const generate = await generation(mode, { ...request(), onRetryWait: vi.fn() }, async function* (wire) {
    wire.onStreamActivity('tool-arguments')
    yield retry('waiting')
    yield retry('attempting')
    resumed()
  })
  await expect(generate()).rejects.toMatchObject({ code: 'MODEL_RETRY_AFTER_OUTPUT' })
  expect(resumed).not.toHaveBeenCalled()
})

it.each(modes)(
  'rechecks authority after backoff, before the next %s request is counted or issued',
  async (mode) => {
    const calls = []
    let authorized = true
    const input = {
      ...request(),
      onRetryWait: vi.fn(() => (authorized ? undefined : false)),
      beforeRetry: vi.fn(async (n) => {
        calls.push(['check', n])
        return authorized ? undefined : false
      }),
      onUsage: vi.fn(),
      onActivity: vi.fn(),
    }
    const generate = await generation(mode, input, async function* (wire) {
      expect(wire).not.toHaveProperty('beforeRetry')
      try {
        yield retry('waiting')
        authorized = false
        yield retry('attempting')
        calls.push('issued')
        yield { type: 'end' }
      } finally {
        calls.push('closed')
      }
    })
    await expect(generate()).rejects.toMatchObject({ code: MODEL_RETRY_DECLINED })
    expect(input.onRetryWait.mock.calls).toEqual([[1]])
    expect(input.onUsage).not.toHaveBeenCalled()
    expect(input.onActivity.mock.calls).toEqual([['retry-wait']])
    expect(calls).toEqual([['check', 2], 'closed'])
  },
)
it.each(modes)('refuses an unregistered retry or an unavailable authority on the %s path', async (mode) => {
  for (const wait of [false, true]) {
    const beforeRetry = vi.fn(() => {
      throw Error('no policy')
    })
    const resumed = vi.fn()
    const generate = await generation(mode, { ...request(), beforeRetry }, async function* () {
      if (wait) yield retry('waiting')
      yield retry('attempting')
      resumed()
      yield { type: 'end' }
    })
    await expect(generate()).rejects.toMatchObject({ code: MODEL_RETRY_UNCONFIRMED })
    expect(beforeRetry).toHaveBeenCalledTimes(Number(wait))
    expect(resumed).not.toHaveBeenCalled()
  }
})

async function generation(mode, input, stream) {
  const model = ihTextModel({
    stream,
    async prepare(wire) {
      return { stream: () => stream(wire) }
    },
  })
  if (mode === 'direct') return () => model.generate(input, ignore)
  const prepared = await model.prepare(input)
  return () => prepared.generate(ignore)
}

it.each(modes)('blocks the next %s pull and activity until the failed attempt is confirmed', async (mode) => {
  const entered = Promise.withResolvers()
  const written = Promise.withResolvers()
  const events = []
  const input = {
    ...request(),
    onUsage: (update) => events.push(update),
    onActivity: (phase) => events.push(phase),
    onRetryWait: vi.fn((attempt) => {
      events.push(['confirm', attempt])
      entered.resolve()
      return written.promise
    }),
  }
  const generate = await generation(mode, input, async function* () {
    yield { type: 'usage', usage: { inputTokens: 5 } }
    yield retry('waiting')
    events.push('pull')
    yield retry('attempting')
    yield { type: 'usage', usage: { inputTokens: 7 } }
    yield retry('waiting')
    yield retry('attempting')
    yield retry('recovered')
    yield { type: 'end' }
  })
  expect(events).toEqual([])
  const result = generate()
  await Promise.race([entered.promise, result])
  await new Promise(setImmediate)
  const before = [{ attempt: 1, usage: { inputTokens: 5 } }, ['confirm', 1]]
  try {
    expect(events).toEqual(before)
  } finally {
    written.resolve()
  }
  await expect(result).resolves.toEqual({ type: 'end' })
  expect(input.onRetryWait.mock.calls).toEqual([[1], [2]])
  expect(events).toEqual([
    ...before,
    'retry-wait',
    'pull',
    { attempt: 2 },
    'retrying',
    { attempt: 2, usage: { inputTokens: 7 } },
    ['confirm', 2],
    'retry-wait',
    { attempt: 3 },
    'retrying',
  ])
})

it.each(modes)(
  'counts only attempting without a usage listener and preserves the %s prompt',
  async (mode) => {
    const input = { ...request(), instructions: 'task' }
    const requests = []
    const onRetryWait = vi.fn()
    for (const callbacks of [{}, { onRetryWait }]) {
      const phases = []
      const observed = {
        ...input,
        ...callbacks,
        onActivity: (phase) => phases.push(phase),
      }
      const generate = await generation(mode, observed, async function* (wire) {
        const { onStreamActivity, ...payload } = wire
        expect(onStreamActivity).toBeTypeOf('function')
        requests.push(payload)
        yield retry('waiting')
        yield retry('waiting')
        yield retry('attempting')
        yield retry('waiting')
        yield { type: 'end' }
      })
      await expect(generate()).resolves.toEqual({ type: 'end' })
      expect(phases).toEqual(['retry-wait', 'retry-wait', 'retrying', 'retry-wait'])
    }
    expect(onRetryWait.mock.calls).toEqual([[1], [1], [2]])
    expect(requests[0]).toStrictEqual({
      messages: input.messages,
      tools: [],
      baseInstructions: 'task',
      systemPrompt: 'task',
      signal: input.signal,
    })
    expect(requests[1]).toStrictEqual(requests[0])
  },
)

it.each(modes)('closes a declined %s retry without announcing or pulling it', async (mode) => {
  const events = []
  const input = {
    ...request(),
    onUsage: (update) => events.push(update),
    onActivity: (phase) => events.push(phase),
    onRetryWait(attempt) {
      events.push(['confirmed', attempt])
      return mode === 'direct' ? false : Promise.resolve(false)
    },
  }
  const generate = await generation(mode, input, async function* (wire) {
    try {
      yield { type: 'usage', usage: { inputTokens: 3 } }
      yield retry('waiting')
      events.push('unexpected pull')
      yield retry('attempting')
      yield { type: 'end' }
    } finally {
      await new Promise(setImmediate)
      wire.onStreamActivity('response-start')
      events.push('closed')
      if (mode === 'prepared') throw Error('synthetic-private cleanup')
    }
  })
  const error = await generate().catch((cause) => cause)
  expect(events).toEqual([{ attempt: 1, usage: { inputTokens: 3 } }, ['confirmed', 1], 'closed'])
  expect(MODEL_RETRY_DECLINED).toBe('MODEL_RETRY_DECLINED')
  expect(error).toMatchObject({ code: MODEL_RETRY_DECLINED, message: MODEL_RETRY_DECLINED })
  expect(error).not.toHaveProperty('cause')
  if (mode === 'prepared') await expect(generate()).rejects.toMatchObject({ code: 'MODEL_STEP_ALREADY_USED' })
})

it.each(modes)('prioritizes cancellation over a declined %s retry through stream closure', async (mode) => {
  const controller = new AbortController()
  const reason = Error('stopped')
  const input = {
    ...request(),
    signal: controller.signal,
    onRetryWait() {
      if (mode === 'direct') controller.abort(reason)
      return false
    },
  }
  const next = vi.fn()
  const generate = await generation(mode, input, async function* () {
    try {
      yield retry('waiting')
      next()
      yield retry('attempting')
    } finally {
      if (mode === 'prepared') controller.abort(reason)
    }
  })
  await expect(generate()).rejects.toBe(reason)
  expect(next).not.toHaveBeenCalled()
})

it.each(modes)('closes the %s stream before exposing only a stable confirmation error', async (mode) => {
  const events = []
  const failure = Object.assign(Error('synthetic-private'), { code: 'internal', raw: 'synthetic-private' })
  const input = {
    ...request(),
    onActivity: (phase) => events.push(phase),
    onRetryWait() {
      if (mode === 'direct') throw failure
      return Promise.reject(failure)
    },
  }
  const generate = await generation(mode, input, async function* () {
    try {
      events.push('dispatch')
      yield retry('waiting')
      events.push('unexpected retry')
      yield retry('attempting')
    } finally {
      await new Promise(setImmediate)
      events.push('closed')
      throw Error('synthetic-private cleanup')
    }
  })
  const error = await generate().catch((cause) => cause)
  expect(events).toEqual(['dispatch', 'closed'])
  expect(MODEL_RETRY_UNCONFIRMED).toBe('MODEL_RETRY_UNCONFIRMED')
  expect(error).toBeInstanceOf(Error)
  expect(error).toMatchObject({ code: MODEL_RETRY_UNCONFIRMED, message: MODEL_RETRY_UNCONFIRMED })
  expect(error).not.toHaveProperty('cause')
  expect(Object.keys(error)).toEqual(['code'])
  expect(error.stack).not.toContain('synthetic-private')
  if (mode === 'prepared') await expect(generate()).rejects.toMatchObject({ code: 'MODEL_STEP_ALREADY_USED' })
})

it.each(modes)(
  'preserves cancellation during %s confirmation even if writing or closing fails',
  async (mode) => {
    const controller = new AbortController()
    const reason = Error('stopped')
    const events = []
    const input = {
      ...request(),
      signal: controller.signal,
      onActivity: (phase) => events.push(phase),
      async onRetryWait() {
        await Promise.resolve()
        controller.abort(reason)
        if (mode === 'prepared') throw Error('write failed')
      },
    }
    const generate = await generation(mode, input, async function* () {
      try {
        yield retry('waiting')
        events.push('unexpected retry')
        yield retry('attempting')
      } finally {
        events.push('closed')
        throw Error('close failed')
      }
    })
    await expect(generate()).rejects.toBe(reason)
    expect(events).toEqual(['closed'])
  },
)

it.each(['before waiting', 'on retry-wait'])('does not advance a stream cancelled %s', async (when) => {
  const controller = new AbortController()
  const events = []
  const input = {
    ...request(),
    signal: controller.signal,
    onRetryWait(attempt) {
      events.push(attempt)
    },
    onActivity(phase) {
      events.push(phase)
      controller.abort(Error('stopped on activity'))
    },
  }
  const generate = await generation('direct', input, async function* () {
    if (when === 'before waiting') controller.abort(Error('already stopped'))
    yield retry('waiting')
    events.push('unexpected retry')
    yield retry('attempting')
  })
  const result = await generate().catch((error) => error)
  expect(result).toBe(controller.signal.reason)
  expect(events).toEqual(when === 'before waiting' ? [] : [1, 'retry-wait'])
})

it.each(modes)('rejects re-entry into the same %s request while confirmation is pending', async (mode) => {
  const send = vi.fn()
  let nested
  const input = {
    ...request(),
    async onRetryWait() {
      nested = await generate().catch((error) => error)
    },
  }
  const generate = await generation(mode, input, async function* () {
    send()
    if (send.mock.calls.length === 1) yield retry('waiting')
    yield { type: 'end' }
  })
  await expect(generate()).resolves.toEqual({ type: 'end' })
  expect(nested).toMatchObject({ code: 'MODEL_STEP_ALREADY_USED' })
  expect(send).toHaveBeenCalledTimes(1)
})
