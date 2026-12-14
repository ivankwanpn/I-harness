import { expect, it, vi } from 'vitest'
import { contextReference } from '../src/context-reference.mjs'

it.each([
  ['gemini', 'llm-gemini', 'createGeminiClient'],
  ['anthropic-messages', 'llm-anthropic', 'createAnthropicClient'],
])('uses only the local %s encoder to identify a candidate body', async (protocol, pkg, name) => {
  const issue = vi.fn(() => {
    throw Error('The reference has no right to send')
  })
  const measurement = { payloadIdentity: { version: 2 } },
    validation = { version: 1 }
  const prepare = vi.fn(async () => ({ measurement, validation, stream: issue }))
  const factory = vi.fn(() => ({ prepare, stream: issue }))
  const load = vi.fn(async (id) => {
    expect(id).toBe(pkg)
    return { [name]: factory }
  })
  const proof = contextReference(load, protocol, 'selected-model', 500, 'off'),
    signal = new AbortController().signal
  const request = {
    signal,
    systemPrompt: 'S',
    messages: [{ role: 'user', content: 'original' }],
    tools: [],
    previous_response_id: 'unrelated',
    options: { cachedContent: 'unrelated' },
    onTransportIssue: issue,
  }
  expect(await proof(request)).toEqual({ measurement, validation })
  expect(factory.mock.calls[0][0]).toEqual({
    apiKey: '',
    model: 'selected-model',
    baseUrl: expect.stringMatching(/^https:\/\//),
    promptCache: { mode: 'off' },
  })
  expect(prepare.mock.calls[0][0]).toEqual({
    signal,
    systemPrompt: 'S',
    messages: request.messages,
    tools: [],
    promptCache: { mode: 'off' },
    maxOutputTokens: 500,
  })
  await proof(request)
  expect(factory).toHaveBeenCalledTimes(1)
  expect(issue).not.toHaveBeenCalled()
})
it('does not open a client for an unknown route or a cancelled calculation', async () => {
  const load = vi.fn()
  expect(contextReference(load, 'custom', 'model')).toBeUndefined()
  const signal = AbortSignal.abort(new Error('stopped'))
  await expect(contextReference(load, 'gemini', 'model')({ signal })).rejects.toThrow('stopped')
  expect(load).not.toHaveBeenCalled()
})
