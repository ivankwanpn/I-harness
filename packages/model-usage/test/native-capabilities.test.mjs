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

it('forwards adapter-attested capabilities, including hosted programmatic calling, through the metering wrapper', async () => {
  const nativeProgrammatic = Object.freeze({ mode: 'openai-hosted' })
  const nativeToolSearch = Object.freeze({ mode: 'hosted' })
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
      nativeProgrammatic,
      nativeToolSearch,
      activeContextReset: 'request-scope',
      futureCapability,
      isContextRejection,
      generate,
      prepare,
    },
    { record, recordError: vi.fn() },
  )

  expect(model.nativeProgrammatic).toBe(nativeProgrammatic)
  expect(model.nativeToolSearch).toBe(nativeToolSearch)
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
  expect(model).not.toHaveProperty('nativeProgrammatic')
  expect(model).not.toHaveProperty('nativeToolSearch')
  expect(model).not.toHaveProperty('activeContextReset')
  expect(model).not.toHaveProperty('isContextRejection')
  expect(model).not.toHaveProperty('prepare')
})
