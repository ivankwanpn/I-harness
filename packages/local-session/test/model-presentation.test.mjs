import { it, expect } from 'vitest'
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
