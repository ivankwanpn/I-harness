import { expect, it, vi } from 'vitest'
import { ihTextModel } from '@ih-neo/ih-text-model'

const call = { id: 'provider-call', name: 'read', argumentsJson: '{}' }
const user = (content) => ({ role: 'user', content })
const toolPair = (calls, content) => [
  { role: 'assistant', content: '', toolCalls: calls },
  { role: 'tool', content, callId: calls[0].id },
]
const request = () => ({
  sessionId: 'session',
  inputId: 'input',
  start: 27,
  signal: new AbortController().signal,
  messages: [user('old window')],
  tools: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }],
})
const ignore = () => {}
const evidence = (scoped) => {
  const route = scoped ? 'openai-responses-subscription' : 'openai-responses'
  return {
    measurement: {
      packet: { sizeKind: 'http-json-body' },
      input: {
        protocol: route,
        version: 1,
        modelId: 'fixture',
        expectedModelId: 'fixture',
        coverage: 'complete',
        uncertainties: [],
        overriddenInputFields: [],
      },
    },
    validation: {
      version: 1,
      route,
      contract: scoped ? 'subscription-v1' : 'responses-v1',
      coverage: 'final-protocol',
      status: 'checked',
      native: 'absent',
      issues: [],
      omittedIssueCount: 0,
      gaps: [],
    },
  }
}
function resetClient(reset, stream) {
  return {
    protocol: 'openai-responses',
    activeContextReset: reset,
    stream,
    async prepare(wire) {
      return { ...evidence(reset === 'request-scope'), stream: () => stream(wire) }
    },
  }
}

it('preserves legacy cache keys and rotates the turn scope only when the dispatched turn changes', async () => {
  const wires = []
  const client = {
    async *stream(wire) {
      wires.push(wire)
      yield { type: 'end' }
    },
    async prepare(wire) {
      return { stream: () => client.stream(wire) }
    },
  }
  const model = ihTextModel(client, '', undefined, { namespace: 'workspace' })
  const base = request()
  const anotherTurn = { ...base, inputId: 'second', start: base.start + 1 }
  await model.generate(base, ignore)
  const candidate = await model.prepare(anotherTurn)
  await model.generate(base, ignore)
  expect(wires[1].requestScope).toBe(wires[0].requestScope)
  await candidate.generate(ignore)
  await model.generate(base, ignore)
  expect(new Set(wires.map((wire) => wire.requestScope)).size).toBe(3)
  expect(new Set(wires.map((wire) => wire.sessionId)).size).toBe(1)
  expect(wires.every((wire) => wire.promptCache.key === wire.sessionId)).toBe(true)
})

it('commits scoped resets on dispatch, preserves cache affinity and only replays state from the selected epoch', async () => {
  const prepared = [],
    issued = [],
    remote = new WeakMap()
  const client = {
    protocol: 'openai-responses',
    activeContextReset: 'request-scope',
    async *stream(wire) {
      issued.push({ wire, previous: remote.get(wire.requestScope) })
      remote.set(wire.requestScope, 'response-' + issued.length)
      if (wire.messages.at(-1).role === 'user')
        yield { type: 'tool_call', call: { id: call.id, name: call.name, args: {} } }
      yield { type: 'end', providerContinuation: { token: 'native-' + issued.length } }
    },
    async prepare(wire) {
      prepared.push(wire)
      return { ...evidence(true), stream: () => client.stream(wire) }
    },
  }
  const model = ihTextModel(client, '', undefined, { namespace: 'workspace', isSubagent: true })
  expect(model.activeContextReset).toBe('request-scope')
  const base = request()
  const original = await model.generate(base, ignore)
  const follow = {
    ...base,
    continuation: original.continuation,
    messages: [...base.messages, ...toolPair(original.calls, 'old result')],
  }
  const stale = await model.prepare(follow)
  const fresh = {
    ...base,
    activeContextEpoch: 1,
    messages: [user('Selected tool evidence with receipt and original path')],
  }
  const selected = await model.prepare(fresh)
  const unused = await model.prepare({ ...fresh, activeContextEpoch: 2 })
  const old = await model.prepare(follow)
  await old.generate(ignore)
  expect(prepared[3].requestScope).toBe(issued[0].wire.requestScope)
  expect(issued[1].previous).toBe('response-1')
  expect(issued[1].wire.messages.at(-2).providerContinuation).toEqual({ token: 'native-1' })
  expect(issued).toHaveLength(2)
  const current = await selected.generate(ignore)
  expect(current).toMatchObject({ type: 'tools', calls: [call] })
  expect(issued[2].previous).toBeUndefined()
  expect(issued[2].wire).toBe(prepared[1])
  expect(issued[2].wire.messages).toEqual(fresh.messages)
  expect(issued[2].wire).not.toHaveProperty('activeContextEpoch')
  await expect(stale.generate(ignore)).rejects.toMatchObject({ code: 'MODEL_ACTIVE_CONTEXT_EPOCH_STALE' })
  const next = {
    ...fresh,
    messages: [...fresh.messages, ...toolPair(current.calls, 'new result')],
  }
  await expect(
    model.generate({ ...next, continuation: original.continuation }, ignore),
  ).rejects.toMatchObject({ code: 'MODEL_CONTINUATION_MISMATCH' })
  await model.generate({ ...next, continuation: current.continuation }, ignore)
  expect(issued[3].previous).toBe('response-3')
  expect(issued[3].wire.messages.at(-2).providerContinuation).toEqual({ token: 'native-3' })
  expect(issued[3].wire.requestScope).toBe(issued[2].wire.requestScope)
  expect(issued[3].wire.requestScope.isSubagent).toBe(true)
  expect(issued[2].wire.requestScope.turnId).not.toBe(issued[0].wire.requestScope.turnId)
  expect(issued[2].wire.sessionId).not.toBe(issued[0].wire.sessionId)
  expect(new Set(issued.map(({ wire }) => wire.promptCache.key)).size).toBe(1)
  expect(unused).toHaveProperty('measurement')
  expect(issued).toHaveLength(4)
})

it('keeps a stateless route and historical IDs stable while dropping the old epoch live ID pin', async () => {
  const wires = []
  const model = ihTextModel(
    resetClient('stateless', async function* (wire) {
      wires.push(wire)
      if (wires.length !== 2) yield { type: 'tool_call', call: { id: call.id, name: call.name, args: {} } }
      yield { type: 'end' }
    }),
    '',
    undefined,
    { namespace: 'workspace' },
  )
  const base = request()
  await model.generate(base, ignore)
  // Two historical batches reuse the raw ID, with the last batch matching the outstanding call.
  const history = [user('first'), ...toolPair([call], 'one'), user('second'), ...toolPair([call], 'two')]
  const fresh = { ...base, activeContextEpoch: 1, historyMessageCount: history.length, messages: history }
  await model.generate(fresh, ignore)
  expect(wires[1].messages[1].toolCalls[0].id).toBe(call.id)
  expect(wires[1].messages.at(-1).toolCallId).toBe('call_neo_1')
  expect(wires[1].requestScope).toBe(wires[0].requestScope)
  expect(wires[1].promptCache).toEqual(wires[0].promptCache)
})

it('fails before client preparation for unknown reset capability, invalid epochs and active native tool data', async () => {
  const prepare = vi.fn()
  const base = request()
  const client = { protocol: 'openai-responses', prepare, stream: vi.fn() }
  await expect(ihTextModel(client).prepare({ ...base, activeContextEpoch: 1 })).rejects.toMatchObject({
    code: 'MODEL_ACTIVE_CONTEXT_RESET_UNSUPPORTED',
  })
  const model = ihTextModel({ ...client, activeContextReset: 'stateless' })
  for (const epoch of [0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])
    await expect(model.prepare({ ...base, activeContextEpoch: epoch })).rejects.toMatchObject({
      code: 'MODEL_ACTIVE_CONTEXT_EPOCH_INVALID',
    })
  const [assistant, result] = toolPair([call], 'orphaned')
  for (const active of [[result], [assistant], [assistant, result]])
    await expect(
      model.prepare({ ...base, activeContextEpoch: 1, messages: [...base.messages, ...active] }),
    ).rejects.toMatchObject({ code: 'MODEL_ACTIVE_CONTEXT_WINDOW_INVALID' })
  await expect(model.prepare({ ...base, activeContextEpoch: 1, continuation: {} })).rejects.toMatchObject({
    code: 'MODEL_CONTINUATION_MISMATCH',
  })
  expect(prepare).not.toHaveBeenCalled()
  expect(client.stream).not.toHaveBeenCalled()
})

it('does not forward late output or retain a late native reply from a superseded scope', async () => {
  const parked = Promise.withResolvers(),
    release = Promise.withResolvers()
  const base = request()
  const wires = []
  const model = ihTextModel(
    resetClient('request-scope', async function* (wire) {
      wires.push(wire)
      if (wires.length === 1) {
        parked.resolve()
        await release.promise
        yield { type: 'text/chunk', text: 'old output' }
      }
      if (wire.messages.at(-1).role === 'user')
        yield { type: 'tool_call', call: { id: call.id, name: call.name, args: {} } }
      yield { type: 'end', providerContinuation: { token: 'selected' } }
    }),
  )
  const emitOld = vi.fn()
  const old = model.generate(base, emitOld)
  const oldFailure = expect(old).rejects.toMatchObject({ code: 'MODEL_ACTIVE_CONTEXT_EPOCH_STALE' })
  await parked.promise
  const fresh = { ...base, activeContextEpoch: 3, messages: [user('new evidence')] }
  const current = await model.generate(fresh, ignore)
  release.resolve()
  await oldFailure
  expect(emitOld).not.toHaveBeenCalled()
  await model.generate(
    {
      ...fresh,
      continuation: current.continuation,
      messages: [...fresh.messages, ...toolPair(current.calls, 'new result')],
    },
    ignore,
  )
  expect(wires[1].requestScope).toBeDefined()
  expect(wires[2].requestScope).toBe(wires[1].requestScope)
  expect(wires[2].messages.at(-2).providerContinuation).toEqual({ token: 'selected' })
})
