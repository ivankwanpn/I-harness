import { expect, it, vi } from 'vitest'
import { meteredModel } from '@ih-neo/model-usage'

const request = () => ({
  sessionId: 'synthetic-session',
  inputId: 'synthetic-input',
  start: 1,
  step: 1,
  signal: new AbortController().signal,
  messages: [{ role: 'user', content: 'synthetic prompt' }],
})

it('forwards adapter-published opaque extensions and other attested capabilities through the metering wrapper', async () => {
  const extensions = Object.freeze([
    Object.freeze({ capability: 'native-programmatic', bind: () => Object.freeze({ capability: 'native-programmatic', payload: Object.freeze({}) }) }),
    Object.freeze({ capability: 'opaque-extension', bind: () => Object.freeze({ capability: 'opaque-extension', payload: Object.freeze({}) }) }),
  ])
  const futureCapability = Object.freeze({ mode: 'opaque' })
  const rejection = Error('rejected before output')
  const record = vi.fn()
  const generate = vi.fn(async (r) => {
    r.onUsage({ attempt: 1, usage: { inputTokens: 5, outputTokens: 2 } })
    return { type: 'end' }
  })
  const preparedGenerate = vi.fn(async () => ({ type: 'end' }))
  const prepare = vi.fn(async () => ({ measurement: { coverage: 'unknown' }, generate: preparedGenerate }))
  const isContextRejection = vi.fn((error) => error === rejection)
  const model = meteredModel(
    {
      extensions,
      activeContextReset: 'request-scope',
      futureCapability,
      isContextRejection,
      generate,
      prepare,
    },
    { record, recordError: vi.fn() },
  )

  expect(model.extensions).toBe(extensions)
  expect(model.activeContextReset).toBe('request-scope')
  expect(model.futureCapability).toBe(futureCapability)
  expect(model.isContextRejection).not.toBe(isContextRejection)
  expect(model.isContextRejection(rejection)).toBe(true)
  expect(model.isContextRejection(new Error('ordinary'))).toBe(false)
  expect(isContextRejection).toHaveBeenCalledTimes(2)

  await expect(model.generate(request(), () => {})).resolves.toEqual({ type: 'end' })
  expect(generate).toHaveBeenCalledTimes(1)
  const prepared = await model.prepare(request())
  expect(prepared.measurement).toEqual({ coverage: 'unknown' })
  await expect(prepared.generate(() => {})).resolves.toEqual({ type: 'end' })
  expect(prepare).toHaveBeenCalledTimes(1)
  expect(preparedGenerate).toHaveBeenCalledTimes(1)
  expect(record).toHaveBeenCalledTimes(2)
})

it('does not invent absent capabilities on the metering wrapper', () => {
  const model = meteredModel(
    { async generate() { return { type: 'end' } } },
    { record: vi.fn(), recordError: vi.fn() },
  )
  expect(model).not.toHaveProperty('extensions')
  expect(model).not.toHaveProperty('activeContextReset')
  expect(model).not.toHaveProperty('isContextRejection')
  expect(model).not.toHaveProperty('prepare')
})
