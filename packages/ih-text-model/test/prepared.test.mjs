import { expect, it, vi } from 'vitest'
import { ihTextModel } from '@ih-neo/ih-text-model'
const inputs = [
  'system',
  'toolSchemas',
  'visibleText',
  'toolArguments',
  'toolResults',
  'replayedReasoning',
  'opaqueContinuation',
  'images',
  'otherInput',
  'framing',
]
const evidence = {
  packet: { sizeKind: 'http-json-body', bodyBytes: 798 },
  input: {
    coverage: 'complete',
    components: Object.fromEntries(inputs.map((k) => [k, { heuristicTokens: 3 }])),
  },
  output: { effectiveCap: 100 },
}
const request = () => ({
  sessionId: 's',
  inputId: 'i',
  start: 2,
  messages: [Object.freeze({ role: 'user', content: 'original' })],
  signal: new AbortController().signal,
  tools: [{ name: 'read', description: 'read', inputSchema: { type: 'object' } }],
})
it('issues a prepared handle only once, with the exact selected payload and same-turn private replay', async () => {
  const wires = [],
    sent = [],
    activity = []
  const client = {
    contextLimits: { contextTokens: 1000, inputTokens: 950, capacityDomain: 'shared-context' },
    stream: vi.fn(),
    async prepare(wire) {
      wires.push(wire)
      wire.onStreamActivity('response-start')
      return {
        measurement: evidence,
        async *stream() {
          sent.push(wire)
          wire.onStreamActivity('response-start')
          if (wire.messages.at(-1).role === 'user') {
            yield { type: 'tool_call', call: { id: 'c', name: 'read', args: { key: 'x' } } }
            yield { type: 'end', providerContinuation: { sealed: 'private-native-data' } }
          } else {
            yield { type: 'text/chunk', text: 'done' }
            yield { type: 'end' }
          }
        },
      }
    },
  }
  const model = ihTextModel(client, 'task'),
    req = { ...request(), onActivity: (p) => activity.push(p) }
  const unused = await model.prepare(req)
  expect(sent).toEqual([])
  expect(activity).toEqual([])
  expect(unused.measurement).toMatchObject({
    bodyBytes: 798,
    estimatedInputTokens: 30,
    inputCeilingTokens: 900,
    ceilingBasis: 'shared-minus-output',
    effectiveOutputCap: 100,
  })
  const chosen = await model.prepare(req),
    step = await chosen.generate(() => {})
  expect(sent).toEqual([wires[1]])
  expect(activity).toEqual(['receiving'])
  await expect(chosen.generate(() => {})).rejects.toMatchObject({ code: 'MODEL_STEP_ALREADY_USED' })
  const next = {
    ...req,
    continuation: step.continuation,
    messages: [
      ...req.messages,
      { role: 'assistant', content: '', toolCalls: step.calls },
      { role: 'tool', content: 'receipt', callId: 'c' },
    ],
  }
  const prepared = await model.prepare(next)
  expect(wires.at(-1).messages[1].providerContinuation).toEqual({ sealed: 'private-native-data' })
  expect(JSON.stringify(prepared.measurement)).not.toContain('private')
  const text = []
  expect(await prepared.generate((chunk) => text.push(chunk))).toEqual({ type: 'end' })
  expect(text).toEqual(['done'])
  await expect(model.prepare({ ...next, inputId: 'different' })).rejects.toMatchObject({
    code: 'MODEL_CONTINUATION_MISMATCH',
  })
  expect(client.stream).not.toHaveBeenCalled()
  expect(sent).toHaveLength(2)
})
it('separates an SDK estimate and partial coverage from exact body size, and will not issue after cancellation', async () => {
  const controller = new AbortController(),
    wireStream = vi.fn()
  const model = ihTextModel({
    contextLimits: { contextTokens: 1000, capacityDomain: 'unknown' },
    stream: vi.fn(),
    prepare: async () => ({
      measurement: {
        packet: { sizeKind: 'sdk-command-estimate', bodyBytes: 400 },
        input: { coverage: 'incomplete' },
        output: { effectiveCap: 900 },
      },
      stream: wireStream,
    }),
  })
  const step = await model.prepare({ ...request(), signal: controller.signal })
  expect(step.measurement).toEqual({
    coverage: 'incomplete',
    inputCeilingTokens: 1000,
    ceilingBasis: 'context-upper-bound',
    effectiveOutputCap: 900,
  })
  controller.abort()
  await expect(step.generate(() => {})).rejects.toBe(controller.signal.reason)
  expect(wireStream).not.toHaveBeenCalled()
})
