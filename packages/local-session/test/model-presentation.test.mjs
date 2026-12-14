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
