import { tmpdir } from 'node:os'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ihTextModel } from '@ih-neo/ih-text-model'
import { createOpenAIClient } from '@ih-neo/model-openai-responses'

const ignore = () => {}
const original = '{"path":"demo","offset":null,"maxBytes":null,"version":null,"inline":null}'
const normalized = '{"path":"demo"}'
const call = (id, args) => ({
  type: 'function_call',
  call_id: id,
  name: 'read_file',
  namespace: 'ih',
  arguments: args,
})
const reason = { id: 'rs_fixture', type: 'reasoning', summary: [], encrypted_content: 'fixture' }

function follow(request, reply) {
  return {
    ...request,
    continuation: reply.continuation,
    messages: [
      ...request.messages,
      { role: 'assistant', content: '', toolCalls: structuredClone(reply.calls) },
      ...reply.calls.map(({ id }) => ({ role: 'tool', callId: id, content: 'result ' + id })),
    ],
  }
}

async function fixture(...outputs) {
  const bodies = []
  vi.stubEnv('no_proxy', '*')
  vi.stubEnv('NO_PROXY', '*')
  vi.stubGlobal('fetch', async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    const output = outputs.shift() ?? []
    const events = [
      ...output.map((item, output_index) => ({ type: 'response.output_item.done', output_index, item })),
      { type: 'response.completed', response: { id: 'resp_fixture', status: 'completed', output } },
    ]
    return new Response(events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''), {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  onTestFinished(() => {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })
  const client = createOpenAIClient({
    model: 'gpt-6.2-astra',
    apiKey: '',
    codexSubscription: true,
    resolveCodexAuth: async () => ({ accountId: 'fixture', accessToken: 'fixture' }),
    // The test stubs global fetch; the Neo adapter only uses this host-injected transport.
    fetch: (input, init) => globalThis.fetch(input, init),
  })
  const route = { ...client, protocol: 'openai-responses', billingKind: 'subscription' }
  const createModel = (options) =>
    ihTextModel(route, 'Inspect the fixture', undefined, { namespace: 'fixture', ...options })
  const controller = new AbortController()
  // Only bind the directory to obtain the public definition. All tool results are synthetic.
  const { workspaceReadTool } = await import('@ih-neo/workspace-tools')
  const { definition } = await workspaceReadTool(tmpdir())
  const request = {
    sessionId: 'session',
    inputId: 'input',
    start: 2,
    signal: controller.signal,
    messages: [{ role: 'user', content: 'Inspect demo' }],
    tools: [definition],
  }
  return { model: createModel(), request, bodies, controller, route, createModel }
}

describe('Neo subscription tool replay', () => {
  it.each(['replay', 'between', 'public', 'below'])('limits subscription replay (%s)', async (limit) => {
    const { model, request, bodies, route, createModel } = await fixture(
      [call('a', original)],
      [],
      [call('b', original)],
    )
    const record = vi.fn()
    const receipts = new WeakMap()
    const subscriptionHistory = { record, lookup: (call) => receipts.get(call) }
    const seed = createModel({ subscriptionHistory })
    const prior = follow(request, await seed.generate(request, ignore))
    expect(await seed.generate(prior, ignore)).toStrictEqual({ type: 'end' })

    const history = structuredClone(prior.messages)
    const [{ index, shape }] = record.mock.calls[0][1]
    const completed = history[1].toolCalls[index]
    receipts.set(completed, shape)
    const current = {
      ...request,
      inputId: 'next',
      start: 7,
      signal: new AbortController().signal,
      historyMessageCount: history.length,
      messages: [...history, { role: 'user', content: 'Read demo again' }],
    }
    // Price both complete bodies locally, including the live call's original arguments.
    const probe = follow(current, { calls: [{ ...completed, id: 'b', argumentsJson: original }] })
    const plain = (await model.prepare(probe)).measurement
    const replay = (await seed.prepare(probe)).measurement
    expect(replay.bodyBytes).toBeGreaterThan(plain.bodyBytes)
    const maxRequestBytes = {
      replay: replay.bodyBytes,
      between: Math.floor((plain.bodyBytes + replay.bodyBytes) / 2),
      public: plain.bodyBytes,
      below: plain.bodyBytes - 1,
    }[limit]
    const prepare = vi.spyOn(route, 'prepare')
    const limited = createModel({ subscriptionHistory, maxRequestBytes })
    const reply = await (await limited.prepare(current)).generate(ignore)
    expect(reply.calls).toStrictEqual([{ id: 'b', name: 'read_file', argumentsJson: normalized }])
    expect(bodies[2].input).toContainEqual(call('a', original))

    prepare.mockClear()
    const step = await limited.prepare(follow(current, reply))
    expect(prepare.mock.settledResults.map(({ value }) => value.measurement.packet.bodyBytes)).toStrictEqual(
      limit === 'replay' ? [replay.bodyBytes] : [replay.bodyBytes, plain.bodyBytes],
    )
    expect(step.measurement).toStrictEqual(limit === 'replay' ? replay : plain)
    expect(bodies).toHaveLength(3)
    if (limit === 'below') {
      expect(step.measurement.bodyBytes).toBeGreaterThan(maxRequestBytes)
      return
    }
    expect(await step.generate(ignore)).toStrictEqual({ type: 'end' })
    await expect(step.generate(ignore)).rejects.toMatchObject({ code: 'MODEL_STEP_ALREADY_USED' })
    expect(bodies).toHaveLength(4)
    expect(Buffer.byteLength(JSON.stringify(bodies[3]))).toBe(step.measurement.bodyBytes)
    const previous = limit === 'replay' ? original : normalized
    expect(bodies[3].input).toStrictEqual([
      ...bodies[2].input.map((item) => (item.type === 'function_call' ? call('a', previous) : item)),
      call('b', original),
      { type: 'function_call_output', call_id: 'b', output: 'result b' },
    ])
  })

  it('extends the full input with original calls before and after native continuation', async () => {
    const first = [call('a', original), call('b', '{"version":null,"path":"demo"}')]
    const second = [reason, call('c', '{"path":"demo","offset":0,"version":null,"inline":false}')]
    const { model, request, bodies } = await fixture(first, second)
    const one = await model.generate(request, ignore)
    expect(one.calls).toStrictEqual(
      ['a', 'b'].map((id) => ({ id, name: 'read_file', argumentsJson: normalized })),
    )
    const next = follow(request, one)
    const unused = await model.prepare(next)
    const two = await (await model.prepare(next)).generate(ignore)
    await expect(unused.generate(ignore)).rejects.toMatchObject({ code: 'MODEL_CONTINUATION_MISMATCH' })
    expect(two.calls).toStrictEqual([
      { id: 'c', name: 'read_file', argumentsJson: '{"path":"demo","offset":0,"inline":false}' },
    ])
    await model.generate(follow(next, two), ignore)
    expect(bodies).toHaveLength(3)
    expect(bodies[0].prompt_cache_key).toBeTruthy()
    for (const [index, output] of [first, second].entries()) {
      const previous = bodies[index],
        current = bodies[index + 1]
      const results = output
        .filter((item) => item.type === 'function_call')
        .map(({ call_id }) => ({ type: 'function_call_output', call_id, output: 'result ' + call_id }))
      expect(current.input).toStrictEqual([...previous.input, ...output, ...results])
      expect(current.tools).toStrictEqual(previous.tools)
      expect(current.prompt_cache_key).toBe(previous.prompt_cache_key)
    }
    expect(JSON.stringify([one, two, next.messages])).not.toContain('null')
  })

  it.each([false, true])(
    'rejects a changed call or foreign turn before dispatch (native=%s)',
    async (native) => {
      const { model, request, bodies } = await fixture([...(native ? [reason] : []), call('a', original)])
      const next = follow(request, await model.generate(request, ignore))
      const mismatch = { code: 'MODEL_CONTINUATION_MISMATCH' }
      await expect(model.prepare({ ...next, inputId: 'other' })).rejects.toMatchObject(mismatch)
      await expect(model.prepare({ ...next, signal: new AbortController().signal })).rejects.toMatchObject(
        mismatch,
      )
      next.messages[1].toolCalls[0].argumentsJson = '{"path":"edited"}'
      await expect(model.generate(next, ignore)).rejects.toMatchObject(mismatch)
      expect(bodies).toHaveLength(1)
      await model.generate({ ...next, continuation: undefined }, ignore)
      expect(bodies[1].input.find((item) => item.type === 'function_call')).toStrictEqual(
        call('a', '{"path":"edited"}'),
      )
    },
  )

  it('keeps identical public calls in overlapping flights separate and retires completed replay', async () => {
    const a = call('same', original)
    const b = call('same', '{"path":"demo","inline":null}')
    const { model, request, bodies } = await fixture([a], [b])
    const other = { ...request, signal: new AbortController().signal }
    const left = follow(request, await model.generate(request, ignore))
    const right = follow(other, await model.generate(other, ignore))
    expect(left.messages).toStrictEqual(right.messages)
    const unused = await model.prepare(left)
    await model.generate(right, ignore)
    await model.generate(left, ignore)
    const mismatch = { code: 'MODEL_CONTINUATION_MISMATCH' }
    await expect(model.prepare(left)).rejects.toMatchObject(mismatch)
    await expect(unused.generate(ignore)).rejects.toMatchObject(mismatch)
    const replayed = bodies.slice(2).map(({ input }) => input.find((item) => item.type === 'function_call'))
    expect(replayed).toStrictEqual([b, a])
  })

  it('keeps public IDs reusable and skips the handle when arguments are unchanged', async () => {
    const first = call('again', original)
    const second = call('again', normalized)
    const { model, request, bodies } = await fixture([first], [reason, second], [], [second])
    const next = follow(request, await model.generate(request, ignore))
    await model.generate(follow(next, await model.generate(next, ignore)), ignore)
    expect(bodies[2].input.filter((item) => item.type === 'function_call')).toStrictEqual([
      { ...first, call_id: 'call_neo_1' },
      second,
    ])
    expect(await model.generate(request, ignore)).toStrictEqual({
      type: 'tools',
      calls: [{ id: 'again', name: 'read_file', argumentsJson: normalized }],
    })
  })

  it('discards a provisional tool call when a later SSE item cancels the stream', async () => {
    const message = {
      type: 'message',
      id: 'msg_fixture',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: 'stop here' }],
    }
    const { model, request, controller, bodies } = await fixture([call('a', original), message])
    const stop = new Error('cancelled')
    // Neo adapters mask caller-supplied abort reasons behind one fixed safe
    // AbortError; the provisional tool call must still be discarded.
    await expect(model.generate(request, () => controller.abort(stop))).rejects.toMatchObject({
      name: 'AbortError',
      code: 'ABORTED',
      message: 'Model request aborted',
    })
    const fresh = follow(
      { ...request, signal: new AbortController().signal },
      { calls: [{ id: 'a', name: 'read_file', argumentsJson: normalized }] },
    )
    await model.generate(fresh, ignore)
    expect(bodies[1].input.find((item) => item.type === 'function_call')).toStrictEqual(call('a', normalized))
  })

  it('keeps a cancelled prepared continuation out of a new turn with the same public history', async () => {
    const { model, request, controller, bodies } = await fixture([call('a', original)])
    const next = follow(request, await model.generate(request, ignore))
    const prepared = await model.prepare(next)
    controller.abort()
    await expect(prepared.generate(ignore)).rejects.toBe(controller.signal.reason)
    const fresh = { ...next, signal: new AbortController().signal }
    await expect(model.prepare(fresh)).rejects.toMatchObject({ code: 'MODEL_CONTINUATION_MISMATCH' })
    await model.generate({ ...fresh, inputId: 'other', continuation: undefined }, ignore)
    expect(bodies).toHaveLength(2)
    expect(bodies[1].input.find((item) => item.type === 'function_call')).toStrictEqual(call('a', normalized))
  })
})
