import { afterEach, expect, it, vi } from 'vitest'
import { contextReference } from '../src/context-reference.mjs'

afterEach(() => {
  vi.unstubAllGlobals()
})

it('uses the Neo Gemini encoder for local gemini references without loading a legacy adapter or sending', async () => {
  const issue = vi.fn(() => {
    throw Error('The reference has no right to send')
  })
  const blocked = vi.fn(() => {
    throw Error('The reference must not fetch')
  })
  vi.stubGlobal('fetch', blocked)
  const load = vi.fn(async (id) => {
    throw Error('gemini must not load a legacy adapter: ' + id)
  })
  const proof = contextReference(load, 'gemini', 'selected-model', 500, 'off')
  const signal = new AbortController().signal
  const request = {
    signal,
    systemPrompt: 'S',
    messages: [{ role: 'user', content: 'original' }],
    tools: [],
    previous_response_id: 'unrelated',
    options: { cachedContent: 'unrelated' },
    onTransportIssue: issue,
  }
  const result = await proof(request)
  expect(load).not.toHaveBeenCalled()
  expect(issue).not.toHaveBeenCalled()
  expect(blocked).not.toHaveBeenCalled()
  expect(result.validation).toMatchObject({
    version: 1,
    route: 'gemini',
    contract: 'gemini-v1',
    coverage: 'final-protocol',
  })
  expect(result.measurement.input.protocol).toBe('gemini')
  expect(result.measurement.input.modelId).toBe('selected-model')
  expect(result.measurement.output).toMatchObject({
    capSupport: 'supported',
    effectiveCap: 500,
    configuredCap: 500,
  })
  await proof(request)
  expect(load).not.toHaveBeenCalled()
  expect(blocked).not.toHaveBeenCalled()
})
it('uses the Neo Anthropic encoder for local anthropic-messages references without loading a legacy adapter', async () => {
  const issue = vi.fn(() => {
    throw Error('The reference has no right to send')
  })
  const load = vi.fn(async (id) => {
    throw Error('anthropic-messages must not load a legacy adapter: ' + id)
  })
  const proof = contextReference(load, 'anthropic-messages', 'selected-model', 500, 'off')
  const signal = new AbortController().signal
  const result = await proof({
    signal,
    systemPrompt: 'S',
    messages: [{ role: 'user', content: 'original' }],
    tools: [],
    onTransportIssue: issue,
  })
  expect(load).not.toHaveBeenCalled()
  expect(issue).not.toHaveBeenCalled()
  expect(result.validation).toMatchObject({
    version: 1,
    route: 'anthropic-messages',
    contract: 'anthropic-v1',
    coverage: 'final-protocol',
  })
  expect(result.measurement.input.protocol).toBe('anthropic-messages')
  expect(result.measurement.output).toMatchObject({
    capSupport: 'supported',
    effectiveCap: 500,
    configuredCap: 500,
  })
  await expect(
    contextReference(load, 'anthropic-messages', 'selected-model')({
      signal: AbortSignal.abort(new Error('stopped')),
    }),
  ).rejects.toThrow('stopped')
  expect(load).not.toHaveBeenCalled()
})
it('does not open a client for an unknown route or a cancelled calculation', async () => {
  const load = vi.fn()
  expect(contextReference(load, 'custom', 'model')).toBeUndefined()
  const signal = AbortSignal.abort(new Error('stopped'))
  await expect(contextReference(load, 'gemini', 'model')({ signal })).rejects.toThrow('stopped')
  await expect(contextReference(load, 'anthropic-messages', 'model')({ signal })).rejects.toThrow(
    'stopped',
  )
  expect(load).not.toHaveBeenCalled()
})
