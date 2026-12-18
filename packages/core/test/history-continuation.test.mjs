import { expect, it } from 'vitest'
import { decodeTurnFact } from '@ih-neo/core'

const continuation = {
  kind: 'openai-responses',
  model: 'gpt-5.2',
  providerId: 'route',
  nativeToolSearch: { mode: 'hosted' },
  nativeItems: [
    { type: 'tool_search_call', id: 'ts_1', call_id: null, execution: 'server', arguments: { query: 'read' }, status: 'completed' },
    { type: 'tool_search_output', id: 'tso_1', call_id: null, execution: 'server', status: 'completed', tools: [{ type: 'function', name: 'read' }] },
  ],
  outputOrder: [{ kind: 'native', index: 0 }, { kind: 'native', index: 1 }, { kind: 'text', text: 'Answer.' }],
  replayEndpointFingerprint: 'endpoint',
}

it('keeps legacy facts without continuation unchanged and round-trips frozen optional continuation', () => {
  const old = decodeTurnFact({ type: 'turn/end', inputId: 'old', start: 2, answer: 'legacy' })
  expect(old).toEqual({ type: 'turn/end', inputId: 'old', start: 2, answer: 'legacy' })
  expect('providerContinuation' in old).toBe(false)

  const input = { ...continuation, nativeItems: structuredClone(continuation.nativeItems) }
  const decoded = decodeTurnFact({ type: 'turn/end', inputId: 'new', start: 2, answer: 'Answer.', providerContinuation: input })
  expect(decoded.providerContinuation).toEqual(continuation)
  expect(Object.isFrozen(decoded)).toBe(true)
  expect(Object.isFrozen(decoded.providerContinuation)).toBe(true)
  expect(Object.isFrozen(decoded.providerContinuation.nativeItems)).toBe(true)
  input.nativeItems[0].arguments.query = 'changed source'
  expect(decoded.providerContinuation.nativeItems[0].arguments.query).toBe('read')
  expect(decodeTurnFact(decoded)).toEqual(decoded)

  const request = decodeTurnFact({
    type: 'tool/request', inputId: 'new', start: 2, text: '', calls: [{ id: 'call_1', name: 'read', argumentsJson: '{}' }],
    providerContinuation: continuation,
  })
  expect(request.providerContinuation).toEqual(continuation)
  expect(decodeTurnFact(request)).toEqual(request)
})

it('rejects non-plain, cyclic, accessor, sparse and unbounded continuation data without invoking getters', () => {
  const base = { type: 'turn/end', inputId: 'bad', start: 2, answer: 'x' }
  for (const value of [null, 'text', 5, [], new Date(), { nested: undefined }, { number: Infinity }]) {
    expect(() => decodeTurnFact({ ...base, providerContinuation: value })).toThrow('Invalid text-session history')
  }
  const cyclic = { kind: 'openai-responses' }
  cyclic.self = cyclic
  expect(() => decodeTurnFact({ ...base, providerContinuation: cyclic })).toThrow('Invalid text-session history')
  let invoked = false
  const accessor = { kind: 'openai-responses' }
  Object.defineProperty(accessor, 'secret', { enumerable: true, get() { invoked = true; return 'no' } })
  expect(() => decodeTurnFact({ ...base, providerContinuation: accessor })).toThrow('Invalid text-session history')
  expect(invoked).toBe(false)
  const sparse = []
  sparse[1] = 'hole'
  expect(() => decodeTurnFact({ ...base, providerContinuation: { items: sparse } })).toThrow('Invalid text-session history')
  const deep = { value: 1 }
  let cursor = deep
  for (let i = 0; i < 70; i++) { cursor.next = {}; cursor = cursor.next }
  expect(() => decodeTurnFact({ ...base, providerContinuation: deep })).toThrow('Invalid text-session history')
})
