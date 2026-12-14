import { expect, it, vi } from 'vitest'
import { ihTextModel } from '@ih-neo/ih-text-model'
const defs = [
  {
    name: 'read_file',
    description: 'Read a file',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  },
]
const user = Object.freeze({ role: 'user', content: 'inspect' })
const request = {
  sessionId: 's',
  inputId: 'i',
  start: 2,
  messages: [user],
  tools: defs,
  signal: new AbortController().signal,
}
const first = { type: 'tool_call', call: { id: 'c', name: 'read_file', args: { path: 'x' } } }
it('pairs duplicate historical call IDs on the wire, keeping the latest native call and journal IDs intact', async () => {
  const payloads = []
  const adapter = ihTextModel({
    async *stream(r) {
      payloads.push(r)
      if (r.messages.at(-1).role === 'user') {
        yield first
        yield { type: 'end', providerContinuation: { origin: 'unchanged' } }
      } else yield { type: 'end' }
    },
  })
  const exchange = (id, content) => [
    { role: 'assistant', content: '', toolCalls: [{ id, name: 'read_file', argumentsJson: '{}' }] },
    { role: 'tool', callId: id, content },
  ]
  const prior = [...exchange('call_neo_1', 'reserved'), ...exchange('c', 'old'), user]
  const r = { ...request, messages: prior }
  const current = await adapter.generate(r, () => {})
  await adapter.generate(
    {
      ...r,
      continuation: current.continuation,
      messages: [
        ...prior,
        { role: 'assistant', content: '', toolCalls: current.calls },
        { role: 'tool', callId: 'c', content: 'new' },
      ],
    },
    () => {},
  )
  const m = payloads.at(-1).messages
  expect(m[2].toolCalls[0].id).toBe('call_neo_2')
  expect(m[3]).toMatchObject({ toolCallId: 'call_neo_2', content: 'old' })
  expect(m[5]).toMatchObject({ toolCalls: [{ id: 'c' }], providerContinuation: { origin: 'unchanged' } })
  expect(m[6]).toMatchObject({ toolCallId: 'c', content: 'new' })
  expect(prior[2].toolCalls[0].id).toBe('c')
})
it('keeps requests provisional until a real terminal and preserves private continuation only in the original flight', async () => {
  const observed = []
  const adapter = ihTextModel({
    async *stream(r) {
      observed.push(r)
      if (r.messages.at(-1).role === 'user') {
        yield { type: 'text/chunk', text: 'look' }
        yield first
        yield {
          type: 'end',
          providerContinuation: { kind: 'test', opaque: 'private-fixture' },
          thinkingBlocks: [{ type: 'redacted_thinking', data: 'private-fixture' }],
        }
      } else {
        yield { type: 'text/chunk', text: 'done' }
        yield { type: 'end' }
      }
    },
  })
  const steps = await adapter.generate(request, () => {})
  expect(steps.calls).toEqual([{ id: 'c', name: 'read_file', argumentsJson: '{"path":"x"}' }])
  expect(JSON.stringify(steps)).not.toContain('private-fixture')
  const ctx = {
    ...request,
    continuation: steps.continuation,
    messages: [
      user,
      { role: 'assistant', content: 'look', toolCalls: steps.calls },
      { role: 'tool', content: '42', callId: 'c' },
    ],
  }
  expect(await adapter.generate(ctx, () => {})).toEqual({ type: 'end' })
  expect(observed[1].messages[1]).toMatchObject({
    toolCalls: [first.call],
    providerContinuation: { opaque: 'private-fixture' },
  })
  expect(observed[1].messages[2]).toEqual({ role: 'tool', toolCallId: 'c', content: '42' })
  await expect(adapter.generate({ ...ctx, inputId: 'foreign' }, () => {})).rejects.toMatchObject({
    code: 'MODEL_CONTINUATION_MISMATCH',
  })
  await expect(
    adapter.generate({ ...ctx, messages: [{ ...user }, ...ctx.messages.slice(1)] }, () => {}),
  ).rejects.toMatchObject({ code: 'MODEL_CONTINUATION_MISMATCH' })
  const fresh = await adapter.generate({ ...ctx, continuation: undefined }, () => {})
  expect(fresh.type).toBe('end')
  expect(observed.at(-1).messages[1].providerContinuation).toBeUndefined()
})
it.each([
  [[first], 'MODEL_END_MISSING'],
  [[first, first, { type: 'end' }], 'MODEL_INVALID_TOOL_CALL'],
  [[{ ...first, call: { name: 'read_file', args: {} } }, { type: 'end' }], 'MODEL_INVALID_TOOL_CALL'],
  [[first, { type: 'end', truncated: true }], 'MODEL_TRUNCATED'],
  [[first, { type: 'end' }, { type: 'text/chunk', text: 'late' }], 'MODEL_EVENT_AFTER_END'],
])('rejects a malformed tool batch before returning it (%s)', async (frames, code) => {
  const model = ihTextModel({
    async *stream() {
      yield* frames
    },
  })
  await expect(model.generate(request, vi.fn())).rejects.toMatchObject({ code })
})
