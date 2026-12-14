import { expect, it } from 'vitest'
import { ihTextModel } from '@ih-neo/ih-text-model'

const tools = [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }]
const user = (content) => Object.freeze({ role: 'user', content })
const call = (id) => Object.freeze({ id, name: 'read', argumentsJson: '{"key":"fixture"}' })
const assistant = (...calls) =>
  Object.freeze({
    role: 'assistant',
    content: '',
    toolCalls: Object.freeze(calls),
  })
const result = (callId, content) => Object.freeze({ role: 'tool', callId, content })
const request = (messages) => ({
  messages: Object.freeze(messages),
  sessionId: 'session',
  inputId: 'input',
  start: 0,
  signal: new AbortController().signal,
  tools,
})
const frame = (id) => ({ type: 'tool_call', call: { id, name: 'read', args: { key: 'fixture' } } })
const wireIds = (messages) =>
  messages.flatMap((message) => {
    if (message.role === 'tool') return [message.toolCallId]
    return message.toolCalls?.map(({ id }) => id) ?? []
  })

function sharedPrefixLength(before, after) {
  const changed = before.findIndex(
    (message, index) => JSON.stringify(message) !== JSON.stringify(after[index]),
  )
  return changed === -1 ? before.length : changed
}

it('keeps the serialized public replay prefix across independent flights when IDs recur and when a real ID matches an earlier alias', async () => {
  const wires = []
  const model = ihTextModel({
    async *stream({ messages }) {
      wires.push(messages)
      if (messages.length === 5) yield frame('c')
      if (messages.length === 7) {
        for (const id of ['call_neo_1', 'c', 'd', 'call_neo_3']) yield frame(id)
      }
      yield { type: 'end' }
    },
  })
  const first = call('c')
  const history = [
    user('first'),
    assistant(first),
    result('c', 'first result'),
    Object.freeze({ role: 'assistant', content: 'done' }),
    user('next'),
  ]
  const initial = request(history)
  const second = await model.generate(initial, () => {})
  expect(second).toEqual({ type: 'tools', calls: [first] })
  const next = Object.freeze([...history, assistant(...second.calls), result('c', 'second result')])
  const third = await model.generate(request(next), () => {})
  expect(wireIds(wires[0])).toEqual(['c', 'c'])
  expect(sharedPrefixLength(wires[0], wires[1])).toBe(5)
  expect(wireIds(wires[1])).toEqual(['c', 'c', 'call_neo_1', 'call_neo_1'])
  const thirdIds = ['call_neo_1', 'c', 'd', 'call_neo_3']
  expect(third).toEqual({ type: 'tools', calls: thirdIds.map(call) })

  const extended = Object.freeze([
    ...next,
    assistant(...third.calls),
    result('d', 'third d'),
    result('call_neo_3', 'third call_neo_3'),
    result('c', 'third c'),
    result('call_neo_1', 'third call_neo_1'),
  ])
  const journal = JSON.stringify(extended)
  await model.generate(request(extended), () => {})
  expect(sharedPrefixLength(wires[1], wires[2])).toBe(7)
  expect(wires[2][7].toolCalls.map(({ id }) => id)).toEqual(['call_neo_2', 'call_neo_3', 'd', 'call_neo_4'])
  expect(wires[2].slice(8).map(({ toolCallId, content }) => [toolCallId, content])).toEqual([
    ['d', 'third d'],
    ['call_neo_4', 'third call_neo_3'],
    ['call_neo_3', 'third c'],
    ['call_neo_2', 'third call_neo_1'],
  ])
  expect(JSON.stringify(extended)).toBe(journal)
})

it('echoes the outstanding provider ID even when public history already used it; a cold public replay keeps the earlier assignment', async () => {
  const payloads = [],
    model = ihTextModel({
      async *stream({ messages }) {
        payloads.push(messages)
        if (payloads.length === 1) yield frame('again')
        yield { type: 'end' }
      },
    })
  const old = [user('old'), assistant(call('again')), result('again', 'historical'), user('now')],
    initial = request(old)
  const returned = await model.generate(initial, () => {})
  const tail = [...old, assistant(...returned.calls), result('again', 'current')]
  await model.generate({ ...initial, messages: tail }, () => {})
  expect(wireIds(payloads[1])).toEqual(['call_neo_1', 'call_neo_1', 'again', 'again'])
  await model.generate(request([...tail, user('next public turn')]), () => {})
  expect(wireIds(payloads[2])).toEqual(['again', 'again', 'call_neo_1', 'call_neo_1'])
})
it('passes distinct public IDs and result details through on the prepared wire', async () => {
  const model = ihTextModel({
    async *stream() {
      throw new Error('expected the prepared path')
    },
    async prepare({ messages }) {
      expect(messages).toEqual([
        { role: 'user', content: 'inspect' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'call_neo_1', name: 'read', args: { key: 'fixture' } },
            { id: 'read:alpha', name: 'read', args: { key: 'fixture' } },
          ],
        },
        { role: 'tool', toolCallId: 'read:alpha', content: 'E_FIXTURE: missing', isError: true },
        { role: 'tool', toolCallId: 'call_neo_1', content: 'present' },
      ])
      return {
        async *stream() {
          yield { type: 'end' }
        },
      }
    },
  })
  const prepared = await model.prepare(
    request([
      user('inspect'),
      assistant(call('call_neo_1'), call('read:alpha')),
      Object.freeze({ ...result('read:alpha', 'missing'), errorCode: 'E_FIXTURE', isError: true }),
      result('call_neo_1', 'present'),
    ]),
  )
  expect(await prepared.generate(() => {})).toEqual({ type: 'end' })
})

it('protects all retained native IDs and keeps concurrent public projections independent', async () => {
  const wires = new Map()
  const model = ihTextModel({
    async *stream({ messages, signal }) {
      wires.set(signal, messages)
      switch (messages.at(-1).content) {
        case 'pin c':
          yield frame('c')
          yield { type: 'end', providerContinuation: { id: 'c' } }
          return
        case 'pin alias':
          yield frame('call_neo_1')
          yield { type: 'end', thinkingBlocks: [{ id: 'call_neo_1' }] }
          return
        case 'issue public':
          yield frame('c')
          yield frame('call_neo_1')
          break
        case 'repin c':
          yield frame('c')
          yield { type: 'end', providerContinuation: { id: 'c' } }
          return
      }
      yield { type: 'end' }
    },
  })
  const initial = request([user('inspect'), assistant(call('c')), result('c', 'old'), user('pin c')])
  const pinned = await model.generate(initial, () => {})
  const next = Object.freeze([...initial.messages, assistant(...pinned.calls), result('c', 'pin alias')])
  const publicFlight = { ...request(next), sessionId: 'other session', inputId: 'other input' }
  const [secondPin] = await Promise.all([
    model.generate({ ...initial, messages: next, continuation: pinned.continuation }, () => {}),
    model.generate(publicFlight, () => {}),
  ])
  expect(wireIds(wires.get(publicFlight.signal))).toEqual(['c', 'c', 'call_neo_1', 'call_neo_1'])
  expect(wires.get(publicFlight.signal)[4].providerContinuation).toBeUndefined()
  expect(wireIds(wires.get(initial.signal))).toEqual(['call_neo_1', 'call_neo_1', 'c', 'c'])
  expect(wires.get(initial.signal)[4].providerContinuation).toEqual({ id: 'c' })
  await expect(
    model.generate(
      {
        ...initial,
        messages: Object.freeze([...initial.messages, assistant(call('changed')), next.at(-1)]),
        continuation: pinned.continuation,
      },
      () => {},
    ),
  ).rejects.toMatchObject({ code: 'MODEL_CONTINUATION_MISMATCH' })

  const withBothPins = Object.freeze([
    ...next,
    assistant(...secondPin.calls),
    result('call_neo_1', 'issue public'),
  ])
  const publicStep = await model.generate(
    { ...initial, messages: withBothPins, continuation: secondPin.continuation },
    () => {},
  )
  expect(publicStep.calls).toEqual(['c', 'call_neo_1'].map(call))
  const protectedWire = wires.get(initial.signal)
  expect(wireIds(protectedWire)).toEqual(['call_neo_2', 'call_neo_2', 'c', 'c', 'call_neo_1', 'call_neo_1'])
  expect(protectedWire[4].providerContinuation).toEqual({ id: 'c' })
  expect(protectedWire[6].thinkingBlocks).toEqual([{ id: 'call_neo_1' }])

  const tail = [assistant(...publicStep.calls), result('call_neo_1', 'public alias')]
  await model.generate(
    {
      ...initial,
      messages: Object.freeze([...withBothPins, ...tail, result('c', 'public c')]),
      continuation: publicStep.continuation,
    },
    () => {},
  )
  const appended = wires.get(initial.signal)
  expect(sharedPrefixLength(protectedWire, appended)).toBe(8)
  expect(wireIds(appended.slice(8))).toEqual(['call_neo_3', 'call_neo_4', 'call_neo_4', 'call_neo_3'])

  await expect(
    model.generate(
      {
        ...initial,
        messages: Object.freeze([...withBothPins, ...tail, result('c', 'repin c')]),
        continuation: publicStep.continuation,
      },
      () => {},
    ),
  ).rejects.toMatchObject({ code: 'MODEL_CONTINUATION_CALL_ID_CONFLICT' })
})
