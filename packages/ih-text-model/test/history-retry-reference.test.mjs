import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { ihTextModel, MODEL_CONTEXT_REJECTED_BEFORE_OUTPUT } from '@ih-neo/ih-text-model'

const ignore = () => {}
const unverified = { code: 'MODEL_ACTIVE_CONTEXT_RESET_UNVERIFIED' }
const invalidWindow = { code: 'MODEL_ACTIVE_CONTEXT_WINDOW_INVALID' }
const end = { type: 'end' }
const user = (content) => ({ role: 'user', content })
const tool = {
  name: 'lookup',
  description: 'Look up an item',
  inputSchema: { type: 'object', properties: { item: { type: 'string' } } },
}
const call = { id: 'lookup-1', name: 'lookup', argumentsJson: '{"item":"A"}' }
const output = { type: 'text/chunk', text: 'Checking A.' }
const toolFrame = { type: 'tool_call', call: { id: call.id, name: call.name, args: { item: 'A' } } }
const batch = [output, toolFrame, end]
const older = [user('Earlier question'), { role: 'assistant', content: 'Archived answer. '.repeat(50) }]
const retained = [user('Keep item A.'), { role: 'assistant', content: 'Item A is selected.' }]
const bytes = (messages) => Buffer.byteLength(JSON.stringify(messages))

function recovery(history = retained) {
  return {
    sessionId: 'session',
    inputId: 'input',
    start: 8,
    step: 8,
    signal: new AbortController().signal,
    contextRetry: 1,
    activeContextEpoch: 1,
    historyMessageCount: history.length,
    historyWindow: {
      completedTurns: 2,
      includedTurns: history.length ? 1 : 0,
      dialogueOnlyTurns: 0,
      fullBytes: bytes([...older, ...(history.length ? history : retained)]),
      selectedBytes: bytes(history),
      budgetBytes: bytes(history),
      configuredBytes: 256,
      budgetSource: 'default',
      reason: 'estimated-input',
      firstTurnEnd: 3,
      throughRevision: 6,
    },
    messages: [...history, user('Look it up.')],
    tools: [tool],
  }
}

function follow({ contextRetry: _retry, ...request }, calls = [call]) {
  return {
    ...request,
    step: request.step + 2,
    messages: [
      ...request.messages,
      { role: 'assistant', content: output.text, toolCalls: calls },
      { role: 'tool', callId: calls[0].id, content: 'Item A costs 5.' },
    ],
  }
}

// The core records the completed reply and queued user messages together in steer/applied.
function steer({ contextRetry: _retry, ...request }, answer, ...guidance) {
  return {
    ...request,
    step: request.step + guidance.length + 1,
    messages: [...request.messages, { role: 'assistant', content: answer }, ...guidance.map(user)],
  }
}

// Compute each packet independently from the encoder's inputs, excluding all local coordinates.
function evidence(protocol, { systemPrompt, messages, tools }, checked = false) {
  const body = JSON.stringify({ systemPrompt, messages, tools })
  const gaps = ['limit-unverified', 'protocol-contract-unavailable']
  if (protocol === 'gemini') gaps.push('extension-unchecked')
  return {
    measurement: {
      payloadIdentity: {
        version: 2,
        kind: 'http-json-body',
        id: createHash('sha256').update(body).digest('hex'),
      },
      packet: { sizeKind: 'http-json-body', bodyBytes: Buffer.byteLength(body), signatureBytes: 0 },
      input: {
        version: 1,
        protocol,
        modelId: 'fixture',
        expectedModelId: 'fixture',
        coverage: 'complete',
        uncertainties: [],
        overriddenInputFields: [],
        components: { replayedReasoning: { heuristicTokens: 0 }, opaqueContinuation: { heuristicTokens: 0 } },
      },
    },
    validation: {
      version: 1,
      route: protocol,
      contract: protocol === 'gemini' ? 'gemini-v1' : 'anthropic-v1',
      coverage: 'final-protocol',
      native: 'absent',
      status: checked ? 'checked' : 'partial',
      gaps: checked ? [] : gaps,
      issues: [],
      omittedIssueCount: 0,
    },
  }
}

function fixture(protocol, { replies = [], withReference = true, checkedAt } = {}) {
  const prepared = []
  const sent = []
  const stream = vi.fn()
  const referenceStream = vi.fn()
  const reference = vi.fn(async (wire) => ({ ...evidence(protocol, wire), stream: referenceStream }))
  const client = {
    protocol,
    activeContextReset: 'stateless',
    stream,
    prepareActiveContextReference: withReference ? reference : undefined,
    async prepare(wire) {
      const packet = evidence(protocol, wire, prepared.length === checkedAt)
      prepared.push({ wire, ...packet })
      return {
        ...packet,
        async *stream() {
          const frames = replies[sent.length] ?? [end]
          sent.push(wire)
          yield* frames
        },
      }
    },
  }
  const model = ihTextModel(client, 'Scope A', undefined, { namespace: 'fixture' })
  function expectTraffic(dispatches, references) {
    expect(sent).toHaveLength(dispatches)
    expect(reference).toHaveBeenCalledTimes(references)
    expect(stream).not.toHaveBeenCalled()
    expect(referenceStream).not.toHaveBeenCalled()
  }
  return { model, prepared, sent, reference, expectTraffic }
}

describe.each(['anthropic-messages', 'gemini'])('%s first history retry', (protocol) => {
  it('issues the selected smaller request once after a verified pre-output rejection', async () => {
    const cause = Object.assign(new Error('Synthetic input limit'), {
      code: 'CONTEXT_WINDOW_EXCEEDED',
      httpStatus: 400,
      modelFailure: {
        code: 'CONTEXT_WINDOW_EXCEEDED',
        reason: 'context-limit',
        httpStatus: 400,
        inputTokens: 501,
        contextLimit: 500,
        ...(protocol === 'gemini'
          ? { providerCode: 'INVALID_ARGUMENT' }
          : { providerType: 'invalid_request_error' }),
      },
    })
    const { model, prepared, sent, reference, expectTraffic } = fixture(protocol, {
      replies: [[{ type: 'error', error: cause }]],
    })
    const retry = recovery()
    const { contextRetry: _retry, activeContextEpoch: _epoch, ...initial } = retry
    const { fullBytes } = retry.historyWindow
    const expanded = await model.prepare({
      ...initial,
      messages: [...older, ...retry.messages],
      historyMessageCount: older.length + retained.length,
      historyWindow: {
        ...retry.historyWindow,
        fullyRetained: true,
        includedTurns: 2,
        selectedBytes: fullBytes,
        budgetBytes: fullBytes,
        reason: 'history-budget',
      },
    })
    expectTraffic(0, 0)
    const emit = vi.fn()
    const rejected = await expanded.generate(emit).catch((error) => error)
    expect(rejected.code).toBe(MODEL_CONTEXT_REJECTED_BEFORE_OUTPUT)
    expect(rejected.cause).toBe(cause)
    expect(model.isContextRejection(rejected)).toBe(true)
    expect(model.isContextRejection(cause)).toBe(false)
    expect(emit).not.toHaveBeenCalled()
    expectTraffic(1, 0)

    const selected = await model.prepare(retry)
    expect(selected.measurement.bodyBytes).toBeLessThan(expanded.measurement.bodyBytes)
    expectTraffic(1, 1)
    const witness = reference.mock.calls[0][0]
    expect(Object.keys(witness).sort()).toEqual(['messages', 'signal', 'systemPrompt', 'tools'])
    expect(witness.signal).toBe(retry.signal)
    expect(witness.systemPrompt).toBe(prepared[1].wire.systemPrompt)
    expect(witness.systemPrompt).toContain('Scope A')
    expect(witness.messages).toStrictEqual(retry.messages)
    expect(witness.messages[0]).not.toBe(prepared[1].wire.messages[0])
    expect(witness.tools).toStrictEqual(retry.tools)
    expect(witness.tools[0].inputSchema).not.toBe(tool.inputSchema)
    expect(Object.isFrozen(witness.tools[0].inputSchema.properties)).toBe(true)
    await expect(selected.generate(emit)).resolves.toStrictEqual(end)
    await expect(selected.generate(emit)).rejects.toMatchObject({ code: 'MODEL_STEP_ALREADY_USED' })
    expectTraffic(2, 1)
    expect(sent[0]).toBe(prepared[0].wire)
    expect(sent[1]).toBe(prepared[1].wire)
    expect(sent[1].messages).toStrictEqual(retry.messages)
    expect(sent[1]).not.toHaveProperty('contextRetry')
    expect(sent[1]).not.toHaveProperty('activeContextEpoch')
  })

  it('admits an explicitly empty completed prefix and invalidates a competing passive handle', async () => {
    const { model, sent, expectTraffic } = fixture(protocol)
    const retry = recovery([])
    const stale = await model.prepare(retry)
    expectTraffic(0, 1)
    await expect(model.generate(retry, ignore)).resolves.toStrictEqual(end)
    await expect(stale.generate(ignore)).rejects.toMatchObject(unverified)
    await expect(model.generate(retry, ignore)).rejects.toMatchObject(unverified)
    const next = { ...retry, contextRetry: undefined }
    await expect(model.generate(next, ignore)).rejects.toMatchObject(unverified)
    expect(sent[0].messages).toStrictEqual([user('Look it up.')])
    expectTraffic(1, 2)
  })

  it('requires an independent reference even with complete local token coverage', async () => {
    const { model, prepared, expectTraffic } = fixture(protocol, { withReference: false })
    const retry = recovery()
    await expect(model.prepare(retry)).rejects.toMatchObject(unverified)
    await expect(model.generate(retry, ignore)).rejects.toMatchObject(unverified)
    expect(prepared).toHaveLength(2)
    expectTraffic(0, 0)
  })

  it.each([
    ['missing recovery marker', { contextRetry: undefined }],
    ['second recovery marker', { contextRetry: 2 }],
    ['later epoch', { activeContextEpoch: 2 }],
    ['aside', { purpose: 'aside' }],
    ['review', { purpose: 'review' }],
    ['summary', { purpose: 'summary' }],
    ['missing history window', { historyWindow: undefined }],
    ['no live user', { historyMessageCount: 3 }],
    ['live assistant before the user', { historyMessageCount: 1 }],
    ['negative boundary', { historyMessageCount: -1 }, invalidWindow],
    ['fractional boundary', { historyMessageCount: 1.5 }, invalidWindow],
    ['oversized boundary', { historyMessageCount: 4 }, invalidWindow],
    ['old continuation', { continuation: {} }, { code: 'MODEL_CONTINUATION_MISMATCH' }],
  ])('refuses %s before reference preparation', async (_, change, error = unverified) => {
    const { model, expectTraffic } = fixture(protocol)
    await expect(model.generate({ ...recovery(), ...change }, ignore)).rejects.toMatchObject(error)
    expectTraffic(0, 0)
  })

  it.each([
    ['unspecified budget', { budgetSource: undefined }],
    ['explicit budget', { budgetSource: 'explicit' }],
    ['unspecified reason', { reason: undefined }],
    ['history budget', { reason: 'history-budget' }],
    ['request byte limit', { reason: 'request-bytes' }],
    ['fully retained history', { fullyRetained: true }],
    ['unchanged size', { fullBytes: bytes(retained) }],
    ['larger selection', { fullBytes: bytes(retained) - 1 }],
    ['incomparable sizes', { selectedBytes: NaN }],
  ])('refuses a window with %s', async (_, change) => {
    const { model, expectTraffic } = fixture(protocol)
    const retry = recovery()
    const historyWindow = { ...retry.historyWindow, ...change }
    await expect(model.generate({ ...retry, historyWindow }, ignore)).rejects.toMatchObject(unverified)
    expectTraffic(0, 0)
  })

  it('leaves a recovery marker without an epoch off the reference path', async () => {
    const { model, expectTraffic } = fixture(protocol)
    await model.prepare({ ...recovery(), activeContextEpoch: undefined })
    expectTraffic(0, 0)
  })

  it('keeps an outputs projection on the strict path even with matching history coordinates', async () => {
    const { model, expectTraffic } = fixture(protocol)
    const activeContext = {
      mode: 'outputs',
      epoch: 1,
      step: 8,
      throughRevision: 6,
      reason: 'provider-rejected',
      coveredBatches: 1,
      coveredCalls: 1,
      coveredErrors: 0,
      originalBytes: 100,
      projectedBytes: 20,
      savedBytes: 80,
    }
    await expect(model.generate({ ...recovery(), activeContext }, ignore)).rejects.toMatchObject(unverified)
    expectTraffic(0, 0)
  })

  it('distinguishes a missing boundary from an explicit zero for user-only input', async () => {
    const { model, expectTraffic } = fixture(protocol)
    const request = { ...recovery([]), historyMessageCount: undefined }
    await expect(model.generate(request, ignore)).rejects.toMatchObject(unverified)
    expectTraffic(0, 0)
  })

  it('rejects complete but unwitnessed tool exchanges inside the historical prefix', async () => {
    const { model, expectTraffic } = fixture(protocol)
    const history = [...follow(recovery([])).messages, { role: 'assistant', content: 'Done.' }]
    await expect(model.generate(recovery(history), ignore)).rejects.toMatchObject(unverified)
    expectTraffic(0, 0)
  })

  it('does not authorize an exchange by preparing the first step', async () => {
    const { model, expectTraffic } = fixture(protocol)
    const retry = recovery()
    await model.prepare(retry)
    await expect(model.generate(follow(retry), ignore)).rejects.toMatchObject(invalidWindow)
    expectTraffic(0, 1)
  })

  it.each([0, 1])(
    'delivers steering after the completed public answer with %i tools offered',
    async (count) => {
      const parts = [' A costs', ' 5.\n', '確認。 ']
      const answer = parts.join('')
      const { model, sent, reference, expectTraffic } = fixture(protocol, {
        replies: [[...parts.map((text) => ({ type: 'text/chunk', text })), end], [output, end]],
      })
      const retry = { ...recovery(), tools: count ? [tool] : [] }
      const next = steer(retry, answer, 'Compare B.', 'Use the same units.')
      const selected = await model.prepare(retry)
      await expect(model.prepare(next)).rejects.toMatchObject(unverified)
      const chunks = []
      await expect(selected.generate((text) => chunks.push(text))).resolves.toStrictEqual(end)
      expect(chunks).toEqual(parts)
      await expect(selected.generate(ignore)).rejects.toMatchObject({ code: 'MODEL_STEP_ALREADY_USED' })
      expectTraffic(1, 1)

      const stale = await model.prepare(next)
      const ready = await model.prepare({ ...next, messages: structuredClone(next.messages) })
      expectTraffic(1, 3)
      expect(reference.mock.calls.at(-1)[0].messages).toStrictEqual(next.messages)
      await expect(ready.generate(ignore)).resolves.toStrictEqual(end)
      await expect(stale.generate(ignore)).rejects.toMatchObject(unverified)
      await expect(ready.generate(ignore)).rejects.toMatchObject({ code: 'MODEL_STEP_ALREADY_USED' })
      await expect(model.generate(next, ignore)).rejects.toMatchObject(unverified)
      expect(sent[1].messages).toStrictEqual(next.messages)
      expect(sent[1].requestScope).toBe(sent[0].requestScope)

      const again = steer(next, output.text, 'Only compare A.')
      await expect(model.generate(again, ignore)).resolves.toStrictEqual(end)
      expect(sent[2].messages).toStrictEqual(again.messages)
      expectTraffic(3, 4)
    },
  )

  it('requires the same flight, intact prefix, exact answer and nonempty steering', async () => {
    const { model, expectTraffic } = fixture(protocol, { replies: [[output, end]] })
    const retry = recovery()
    await model.generate(retry, ignore)
    const next = steer(retry, output.text, 'Compare B.')
    const { messages, historyWindow } = next
    const assistant = messages.at(-2)
    const guide = messages.at(-1)
    for (const change of [
      { signal: new AbortController().signal },
      { sessionId: 'another' },
      { inputId: 'another' },
      { start: next.start + 1 },
      { purpose: 'review' },
      { activeContextEpoch: 2 },
      { contextRetry: 1 },
      { historyMessageCount: 1 },
      { historyMessageOffset: 1 },
      { historyWindow: { ...historyWindow, throughRevision: historyWindow.throughRevision + 1 } },
      { historyWindow: { ...historyWindow, selectedBytes: historyWindow.selectedBytes + 1 } },
      { messages: [user('Keep item B.'), ...messages.slice(1)] },
      { messages: [...retained, user('Replace it.'), assistant, guide] },
      { messages: retry.messages },
      { messages: [...retry.messages, guide] },
      { messages: [...retry.messages, assistant] },
      { messages: [...retry.messages, assistant, user('   ')] },
      { messages: [...retry.messages, { ...assistant, content: '' }, guide] },
      { messages: [...retry.messages, { ...assistant, content: 'Checking B.' }, guide] },
      { messages: [...retry.messages, { ...assistant, toolCalls: [] }, guide] },
      { messages: [...retry.messages, { ...assistant, providerContinuation: { signed: true } }, guide] },
      { messages: [...retry.messages, { ...assistant, thinkingBlocks: [{ signed: true }] }, guide] },
      { messages: [...follow(retry).messages, guide] },
      { messages: [...messages, { role: 'tool', callId: call.id, content: 'unrequested' }] },
      { messages: [...messages, assistant, guide] },
    ]) {
      await expect(model.generate({ ...next, ...change }, ignore)).rejects.toMatchObject(unverified)
    }
    expectTraffic(1, 1)
    await expect(model.generate(next, ignore)).resolves.toStrictEqual(end)
    expectTraffic(2, 2)
  })

  it('preserves settled tools across steering and requires a fresh proof for the next packet', async () => {
    const { model, reference, sent, prepared, expectTraffic } = fixture(protocol, {
      replies: [batch, [output, end], batch],
    })
    const retry = recovery()
    const first = await model.generate(retry, ignore)
    await expect(model.prepare(steer(retry, output.text, 'Skip the tool.'))).rejects.toMatchObject(unverified)
    const afterTools = follow(retry, first.calls)
    await expect(model.generate(afterTools, ignore)).resolves.toStrictEqual(end)
    const next = steer(afterTools, output.text, 'Repeat the lookup.')
    const changed = structuredClone(next.messages)
    changed.at(-3).content = 'Edited receipt.'
    await expect(model.prepare({ ...next, messages: changed })).rejects.toMatchObject(unverified)
    expectTraffic(2, 2)

    reference.mockResolvedValueOnce({})
    await expect(model.generate(next, ignore)).rejects.toMatchObject(unverified)
    const altered = await model.prepare(next)
    prepared.at(-1).measurement.payloadIdentity.id = prepared[0].measurement.payloadIdentity.id
    await expect(altered.generate(ignore)).rejects.toMatchObject(unverified)
    expectTraffic(2, 4)
    const second = await model.generate(next, ignore)
    expect(second).toStrictEqual({ type: 'tools', calls: [call] })
    expect(sent[2].messages).toStrictEqual([...sent[1].messages, ...next.messages.slice(-2)])
    expectTraffic(3, 5)
  })

  it('does not witness a partial answer, even while closing a stream that already signalled end', async () => {
    const failed = new Error('Synthetic close failure')
    const retry = recovery()
    const next = steer(retry, output.text, 'Compare B.')
    async function* interrupted() {
      yield output
      await expect(model.prepare(next)).rejects.toMatchObject(unverified)
      yield end
      await expect(model.prepare(next)).rejects.toMatchObject(unverified)
      throw failed
    }
    const { model, expectTraffic } = fixture(protocol, { replies: [interrupted()] })
    await expect(model.generate(retry, ignore)).rejects.toBe(failed)
    await expect(model.generate(next, ignore)).rejects.toMatchObject(unverified)
    expectTraffic(1, 1)
  })

  it.each([
    ['missing text', [end]],
    ['reasoning only', [{ type: 'reasoning', text: output.text }, end]],
    ['private continuation', [output, { ...end, providerContinuation: { signed: true } }]],
    ['private thinking', [output, { ...end, thinkingBlocks: [{ signed: true }] }]],
  ])('does not use %s to authorize an ordinary answer', async (_, frames) => {
    const { model, expectTraffic } = fixture(protocol, { replies: [frames] })
    const retry = recovery()
    await expect(model.generate(retry, ignore)).resolves.toStrictEqual(end)
    await expect(model.generate(steer(retry, output.text, 'Compare B.'), ignore)).rejects.toMatchObject(
      unverified,
    )
    expectTraffic(1, 1)
  })

  it('rechecks the same prefix and the settled ordinary exchange before issuing the follow-up', async () => {
    const { model, reference, sent, expectTraffic } = fixture(protocol, { replies: [batch] })
    const retry = recovery()
    const emit = vi.fn()
    const reply = await model.generate(retry, emit)
    expect(reply).toStrictEqual({ type: 'tools', calls: [call] })
    expect(emit).toHaveBeenCalledExactlyOnceWith(output.text)
    expectTraffic(1, 1)

    const next = follow(retry, reply.calls)
    const ready = await model.prepare({
      ...next,
      historyMessageOffset: 0,
      messages: structuredClone(next.messages),
    })
    expectTraffic(1, 2)
    const expected = [
      ...retry.messages,
      { role: 'assistant', content: output.text, toolCalls: [toolFrame.call] },
      { role: 'tool', toolCallId: call.id, content: 'Item A costs 5.' },
    ]
    expect(reference.mock.calls[1][0].messages).toStrictEqual(expected)
    await expect(ready.generate(ignore)).resolves.toStrictEqual(end)
    await expect(model.generate(next, ignore)).rejects.toMatchObject(unverified)
    expectTraffic(2, 2)
    expect(sent[1].messages).toStrictEqual(expected)
    expect(sent[1].requestScope).toBeDefined()
    expect(sent[1].requestScope).toBe(sent[0].requestScope)
  })

  it('binds the exchange to its signal, turn and epoch', async () => {
    const { model, expectTraffic } = fixture(protocol, { replies: [batch] })
    const retry = recovery()
    const reply = await model.generate(retry, ignore)
    const next = follow(retry, reply.calls)
    for (const change of [
      { signal: new AbortController().signal },
      { sessionId: 'other-session' },
      { inputId: 'other-input' },
      { start: retry.start + 1 },
      { purpose: 'review' },
      { activeContextEpoch: 2 },
    ]) {
      await expect(model.generate({ ...next, ...change }, ignore)).rejects.toMatchObject(invalidWindow)
    }
    expectTraffic(1, 1)
    await expect(model.generate(next, ignore)).resolves.toStrictEqual(end)
    expectTraffic(2, 2)
  })

  it('rejects altered projections and forged calls without consuming the batch', async () => {
    const { model, expectTraffic } = fixture(protocol, { replies: [batch] })
    const retry = recovery()
    const reply = await model.generate(retry, ignore)
    const next = follow(retry, reply.calls)
    const { historyWindow, messages } = next
    const assistant = messages.at(-2)
    const result = messages.at(-1)
    for (const change of [
      { contextRetry: 1 },
      { historyWindow: { ...historyWindow, throughRevision: historyWindow.throughRevision + 1 } },
      { historyWindow: { ...historyWindow, selectedBytes: historyWindow.selectedBytes - 1 } },
      { historyMessageCount: next.historyMessageCount - 1 },
      { historyMessageOffset: 1 },
      { messages: [user('Keep item B.'), ...messages.slice(1)] },
      { messages: [...retained, user('Change it.'), assistant, result] },
      { messages: [...retry.messages, { ...assistant, content: 'Checking B.' }, result] },
      { messages: follow(retry, [{ ...call, id: 'invented' }]).messages },
      { messages: follow(retry, [{ ...call, name: 'other' }]).messages },
      { messages: follow(retry, [{ ...call, argumentsJson: '{"item":"B"}' }]).messages },
      { messages: messages.slice(0, -1) },
      { messages: [...retry.messages, assistant, { ...result, callId: 'other' }] },
      { messages: [...messages, { role: 'assistant', content: 'Invented.' }] },
    ]) {
      await expect(model.generate({ ...next, ...change }, ignore)).rejects.toMatchObject(unverified)
    }
    expectTraffic(1, 1)
    await expect(model.generate(next, ignore)).resolves.toStrictEqual(end)
    expectTraffic(2, 2)
  })

  it('rejects native replay both with and without its continuation handle', async () => {
    const { model, expectTraffic } = fixture(protocol, {
      replies: [[output, toolFrame, { ...end, providerContinuation: { signed: true } }]],
    })
    const retry = recovery()
    const reply = await model.generate(retry, ignore)
    expect(reply.continuation).toBeDefined()
    const next = follow(retry, reply.calls)
    const native = { ...next, continuation: reply.continuation }
    await expect(model.generate(native, ignore)).rejects.toMatchObject(unverified)
    await expect(model.generate(next, ignore)).rejects.toMatchObject(unverified)
    expectTraffic(1, 1)
  })

  it('cannot restart a retry after a strict dispatch cleared the witness', async () => {
    const { model, expectTraffic } = fixture(protocol, { replies: [batch], checkedAt: 1 })
    const retry = recovery()
    const reply = await model.generate(retry, ignore)
    expectTraffic(1, 1)
    // A strict dispatch on the same owner replaces its reference with null.
    await expect(model.generate(follow(retry, reply.calls), ignore)).resolves.toStrictEqual(end)
    expectTraffic(2, 1)
    await expect(model.generate(retry, ignore)).rejects.toMatchObject(unverified)
    expectTraffic(2, 1)
  })

  it('rejects a different packet of equal size and identical validation gaps', async () => {
    const { model, reference, prepared, expectTraffic } = fixture(protocol)
    let altered
    reference.mockImplementationOnce(async (wire) => {
      altered = evidence(protocol, { ...wire, systemPrompt: wire.systemPrompt.replace('Scope A', 'Scope B') })
      return altered
    })
    await expect(model.generate(recovery(), ignore)).rejects.toMatchObject(unverified)
    expectTraffic(0, 1)
    expect(altered.validation).toEqual(prepared[0].validation)
    expect(altered.measurement.packet).toEqual(prepared[0].measurement.packet)
    expect(altered.measurement.payloadIdentity.id).not.toBe(prepared[0].measurement.payloadIdentity.id)
  })

  it('checks the original identity again at dispatch, including on a witnessed follow-up', async () => {
    const { model, prepared, expectTraffic } = fixture(protocol, { replies: [batch] })
    const retry = recovery()
    const reply = await model.generate(retry, ignore)
    const next = follow(retry, reply.calls)
    const selected = await model.prepare(next)
    expectTraffic(1, 2)
    prepared[1].measurement.payloadIdentity.id = prepared[0].measurement.payloadIdentity.id
    await expect(selected.generate(ignore)).rejects.toMatchObject(unverified)
    expectTraffic(1, 2)
    await expect(model.generate(next, ignore)).resolves.toStrictEqual(end)
    expectTraffic(2, 3)
  })
})
