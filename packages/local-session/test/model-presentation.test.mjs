import { it, expect, onTestFinished, vi } from 'vitest'
import { presentModel } from '../src/model-presentation.mjs'
it('stores only provider display text and one current attempt, without adding it to another model input', async () => {
  const rows = [],
    events = [],
    body = [],
    model = {
      async prepare(req) {
        body.push(req.messages)
        return {
          measurement: {
            coverage: 'complete',
            estimatedInputTokens: 20,
            inputCeilingTokens: 200,
            ceilingBasis: 'input-limit',
          },
          async generate(emit) {
            req.onReasoningText?.('Public verification summary.')
            req.onUsage?.({
              attempt: 1,
              usage: { inputTokens: 90, cacheReadTokens: 50, inputTokenSemantics: 'includes-cache' },
            })
            emit('Done')
            return { type: 'end' }
          },
        }
      },
    },
    adapter = presentModel(
      model,
      { record: async (r) => rows.push(r) },
      { model: 'book', profile: 'account' },
      (e) => events.push(e),
    )
  const message = [{ role: 'user', content: 'Check the ledger.' }],
    request = {
      messages: message,
      tools: [],
      sessionId: 'A',
      inputId: 'x',
      start: 3,
      step: 3,
      signal: new AbortController().signal,
    }
  const unused = await adapter.prepare(request)
  expect(rows).toEqual([])
  const step = await adapter.prepare(request)
  await step.generate(() => {})
  await (await adapter.prepare({ ...request, inputId: 'next', start: 7, step: 7 })).generate(() => {})
  expect(rows[0]).toMatchObject({
    quality: 'reported',
    capacity: 200,
    input: 90,
    text: 'Public verification summary.',
    status: 'completed',
    step: 3,
  })
  expect(body.every((m) => m === message)).toBe(true)
  expect(rows.every((row) => !Object.hasOwn(row, 'partialAnswer'))).toBe(true)
  expect(rows.every((row) => !Object.hasOwn(row, 'stream'))).toBe(true)
  expect(JSON.stringify(message)).not.toContain('verification summary')
  expect(events.filter((e) => e.type === 'model/reasoning-text')).toHaveLength(2)
})
it('keeps a provider without visible reasoning silent and never converts an absent measurement into zero', async () => {
  const rows = [],
    events = [],
    adapter = presentModel(
      {
        async generate(_r, emit) {
          emit('OK')
          return { type: 'end' }
        },
      },
      { record: async (r) => rows.push(r) },
      { model: 'simple' },
      (e) => events.push(e),
    )
  await adapter.generate(
    {
      messages: [],
      tools: [],
      sessionId: 'A',
      inputId: 'x',
      start: 1,
      step: 1,
      signal: new AbortController().signal,
    },
    () => {},
  )
  expect(rows).toEqual([])
  expect(events).toEqual([])
})

it.each(['direct', 'prepared'])('keeps incomplete %s answer chunks separate from reasoning', async (mode) => {
  const rows = [], events = []
  let issued = 0
  const generate = (request, emit) => {
    issued++
    request.onReasoningText('Visible reasoning')
    emit('  中斷')
    emit(' 🧪\r\n')
    // No successful terminal receipt.
  }
  const model = presentModel({
    generate,
    async prepare(request) {
      return { generate: emit => generate(request, emit) }
    },
  }, { record: row => rows.push(row) }, null, event => events.push(event))
  const request = { sessionId: 'S', inputId: 'q', start: 2, step: 4, signal: new AbortController().signal }
  const output = []
  if (mode === 'direct') await model.generate(request, text => output.push(text))
  else {
    await model.prepare(request)
    expect(rows).toEqual([])
    await (await model.prepare(request)).generate(text => output.push(text))
  }
  expect(issued).toBe(1)
  expect(output).toEqual(['  中斷', ' 🧪\r\n'])
  expect(rows).toMatchObject([{
    inputId: 'q', start: 2, step: 4, status: 'incomplete',
    text: 'Visible reasoning', partialAnswer: output.join(''),
    stream: { phase: 'answering', lastProgress: { phase: 'answering', at: expect.any(Number) } },
  }])
  expect(events.at(-1)).toEqual({ type: 'model/presentation', reading: rows[0] })
})

it('keeps a stopped answer visible on a failed save without confirming it or accepting late output', async () => {
  const controller = new AbortController()
  const events = []
  const model = presentModel({
    async generate(_request, emit) {
      emit('Seen before stop')
      controller.abort()
      emit('late')
      controller.signal.throwIfAborted()
    },
  }, { async record() { throw Error('private path') } }, null, event => events.push(event))
  const signal = controller.signal
  await expect(model.generate({ inputId: 'q', start: 7, signal }, () => {})).rejects.toBe(signal.reason)
  expect(events).toMatchObject([{
    type: 'model/presentation-unconfirmed', inputId: 'q', start: 7, step: 7, partialAnswer: 'Seen before stop',
  }])
  expect(JSON.stringify(events)).not.toContain('private path')
})

it('retains the last reported progress callback across quiet periods without inferring later fragments', async () => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100)
  onTestFinished(() => clock.mockRestore())
  const rows = [], events = [], phases = []
  const controller = new AbortController()
  const model = presentModel({
    async prepare(request) {
      return { async generate() {
        request.onActivity('requesting')
        request.onActivity('receiving')
        clock.mockReturnValue(200)
        request.onActivity('tool-arguments')
        // Only one observation for this phase. Neither a quiet event nor
        // the eventual disconnect establishes a new argument timestamp.
        clock.mockReturnValue(300)
        request.onActivity('quiet')
        clock.mockReturnValue(400)
        controller.abort(new Error('private stream error'))
        request.onActivity('tool-arguments')
        controller.signal.throwIfAborted()
      } }
    },
  }, { record: row => rows.push(row) }, null, event => events.push(event))
  const prepared = await model.prepare({
    inputId: 'q', start: 2, step: 5, signal: controller.signal, messages: [{ role: 'user', content: 'private' }],
    onActivity: phase => phases.push(phase),
  })
  expect(rows).toEqual([])
  await expect(prepared.generate(() => {})).rejects.toBe(controller.signal.reason)
  expect(phases).toEqual(['requesting', 'receiving', 'tool-arguments', 'quiet'])
  expect(rows).toHaveLength(1)
  expect(rows[0].stream).toEqual({ phase: 'quiet', at: 300, lastProgress: { phase: 'tool-arguments', at: 200 } })
  expect(events).toEqual([{ type: 'model/presentation', reading: rows[0] }])
  expect(JSON.stringify(events)).not.toContain('private')
})

it.each([false, true])('uses a direct stop source with only the activity actually observed (repeated %s)', async repeated => {
  const clock = vi.spyOn(Date, 'now').mockReturnValue(100)
  onTestFinished(() => clock.mockRestore())
  const rows = []
  const controller = new AbortController()
  const model = presentModel({
    async generate(r) {
      if (repeated) {
        r.onActivity('tool-arguments')
        clock.mockReturnValue(200)
        r.onActivity('tool-arguments')
      }
      clock.mockReturnValue(300)
      controller.abort({ stopSource: 'compaction', reason: 'private detail' })
      r.signal.throwIfAborted()
    },
  }, { record: row => rows.push(row) })
  await expect(model.generate({ inputId: 'q', start: 1, signal: controller.signal }, () => {}))
    .rejects.toBe(controller.signal.reason)
  const progress = { phase: 'tool-arguments', at: 200 }
  expect(rows[0].stream).toEqual({
    stopSource: 'compaction', ...(repeated && { ...progress, lastProgress: progress }),
  })
})

it.each(['requesting', 'receiving', 'quiet', 'retry-wait', 'retrying'])(
  'does not count %s as model output or log an unrecognized phase', async phase => {
    const rows = []
    const model = presentModel({
      async generate(r) {
        r.onActivity(phase)
        r.onActivity('private arguments')
        throw Error('private failure')
      },
    }, { record: row => rows.push(row) })
    await expect(model.generate({ inputId: 'q', start: 1, signal: new AbortController().signal }, () => {}))
      .rejects.toThrow('private failure')
    expect(rows[0].status).toBe('failed')
    expect(rows[0].stream).toEqual({ phase, at: expect.any(Number) })
    expect(JSON.stringify(rows)).not.toContain('private')
  })

it.each(['operator', 'compaction', 'shutdown', 'goal-control', 'authority', 'unknown'])(
  'records only a verified stop source (%s) in an incomplete presentation', async source => {
    const turn = new AbortController(), sample = new AbortController()
    const rows = []
    const model = presentModel({
      async generate(r) {
        r.onActivity('reasoning')
        turn.abort({ stopSource: source, message: 'private detail' })
        sample.abort({ stopSource: 'unknown', params: 'private arguments' })
        r.signal.throwIfAborted()
      },
    }, { record: row => rows.push(row) })
    await expect(model.generate({
      inputId: 'q', start: 1, signal: sample.signal, turnSignal: turn.signal,
    }, () => {})).rejects.toBe(sample.signal.reason)
    expect(rows[0].stream).toEqual({
      phase: 'reasoning', at: expect.any(Number), lastProgress: { phase: 'reasoning', at: expect.any(Number) },
      ...(source !== 'unknown' && { stopSource: source }),
    })
    expect(JSON.stringify(rows)).not.toContain('private')
  })
