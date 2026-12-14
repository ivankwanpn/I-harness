import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { ihTextModel } from '@ih-neo/ih-text-model'

const ignore = () => {}
const unverified = { code: 'MODEL_ACTIVE_CONTEXT_RESET_UNVERIFIED' }
const tool = {
  name: 'read',
  description: 'Read',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
}
const call = { id: 'real', name: 'read', argumentsJson: '{"path":"fixture"}' }
const text = { role: 'user', content: 'Use the retained result.' }
const marker = { role: 'assistant', content: 'Evidence receipt with no native exchange.' }
const nudge = { role: 'user', content: 'Continue from the tool evidence.' }
const current = () => ({
  sessionId: 's',
  inputId: 'i',
  start: 1,
  signal: new AbortController().signal,
  activeContext: {
    mode: 'exchanges',
    epoch: 1,
    step: 6,
    throughRevision: 6,
    reason: 'request-bytes',
    coveredBatches: 1,
    coveredCalls: 1,
    coveredErrors: 0,
    originalBytes: 90,
    projectedBytes: 10,
    savedBytes: 80,
  },
  messages: [text, marker, nudge],
  tools: [tool],
})

function fakeEvidence(wire, extra) {
  const body = JSON.stringify({
    messages: wire.messages,
    system: wire.systemPrompt,
    tools: wire.tools,
    ...extra,
  })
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
        protocol: 'gemini',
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
      route: 'gemini',
      contract: 'gemini-v1',
      coverage: 'final-protocol',
      native: 'absent',
      status: 'partial',
      gaps: ['limit-unverified', 'protocol-contract-unavailable', 'extension-unchecked'],
      issues: [],
      omittedIssueCount: 0,
    },
  }
}

function localFixture({ original, reference, native = false, batches = [call] } = {}) {
  const sent = [],
    referenceStream = vi.fn()
  const prepareActiveContextReference = vi.fn(async (wire) => ({
    ...(reference?.(wire) ?? fakeEvidence(wire)),
    stream: referenceStream,
  }))
  const client = {
    protocol: 'gemini',
    activeContextReset: 'stateless',
    stream: vi.fn(),
    prepareActiveContextReference,
    async prepare(wire) {
      return {
        ...(original?.(wire) ?? fakeEvidence(wire)),
        async *stream() {
          sent.push(wire)
          const next = batches[sent.length - 1]
          if (next) {
            yield {
              type: 'tool_call',
              call: { id: next.id, name: next.name, args: JSON.parse(next.argumentsJson) },
            }
            yield { type: 'end', ...(native && { providerContinuation: { signed: true } }) }
          } else {
            yield { type: 'end' }
          }
        },
      }
    },
  }
  return {
    model: ihTextModel(client, 'approved system', undefined, { namespace: 'fixture' }),
    client,
    sent,
    referenceStream,
  }
}

it('witnesses text before dispatch and extends only with a settled ordinary batch from that same owner', async () => {
  const { model, client, sent, referenceStream } = localFixture()
  const req = current()
  const prepared = await model.prepare(req)
  const witness = client.prepareActiveContextReference.mock.calls[0][0]
  expect(Object.keys(witness).sort()).toEqual(['messages', 'signal', 'systemPrompt', 'tools'])
  expect(witness.systemPrompt).toBe('approved system')
  expect(witness.messages).toEqual(req.messages)
  expect(witness.messages[0]).not.toBe(req.messages[0])
  expect(witness.tools[0].inputSchema).not.toBe(tool.inputSchema)
  expect(Object.isFrozen(witness.tools[0].inputSchema.properties)).toBe(true)
  expect(sent).toEqual([])
  const followup = {
    ...req,
    messages: [
      ...req.messages,
      { role: 'assistant', content: '', toolCalls: [call] },
      { role: 'tool', callId: 'real', content: 'actual receipt' },
    ],
  }
  await expect(model.prepare(followup)).rejects.toMatchObject(unverified)
  expect(await prepared.generate(ignore)).toEqual({ type: 'tools', calls: [call] })
  for (const wrong of [
    { ...followup, signal: new AbortController().signal },
    { ...followup, activeContext: { ...req.activeContext, epoch: 2 } },
    { ...followup, activeContext: undefined },
    { ...followup, messages: [{ ...text, content: 'altered projection' }, ...followup.messages.slice(1)] },
    {
      ...followup,
      messages: [
        ...req.messages,
        { role: 'assistant', content: '', toolCalls: [{ ...call, argumentsJson: '{"path":"replacement"}' }] },
        followup.messages.at(-1),
      ],
    },
    { ...followup, messages: followup.messages.slice(0, -1) },
    {
      ...followup,
      messages: [...followup.messages, { role: 'assistant', content: 'Unwitnessed assistant output' }],
    },
  ]) {
    await expect(model.generate(wrong, ignore)).rejects.toMatchObject(unverified)
  }
  expect(sent).toHaveLength(1)
  const stale = await model.prepare(followup)
  await expect(model.generate(followup, ignore)).resolves.toEqual({ type: 'end' })
  await expect(stale.generate(ignore)).rejects.toMatchObject(unverified)
  expect(sent).toHaveLength(2)
  expect(sent[1].messages.at(-1)).toEqual({ role: 'tool', content: 'actual receipt', toolCallId: 'real' })
  expect(referenceStream).not.toHaveBeenCalled()
  expect(client.stream).not.toHaveBeenCalled()
})

it('keeps a checkpoint nudge and admits two separately witnessed reads on the same cut', async () => {
  const second = { id: 'second-read', name: 'read', argumentsJson: '{"path":"followup"}' }
  const { model, client, sent, referenceStream } = localFixture({ batches: [call, second] })
  const base = current()
  let request = {
    ...base,
    activeContextEpoch: 1,
    messages: [text, marker, { ...nudge, source: 'turn-checkpoint' }],
  }
  for (const [index, expected] of [call, second].entries()) {
    const reply = await model.generate(request, ignore)
    expect(reply).toEqual({ type: 'tools', calls: [expected] })
    request = {
      ...request,
      messages: [
        ...request.messages,
        { role: 'assistant', content: '', toolCalls: reply.calls },
        { role: 'tool', callId: expected.id, content: `Evidence page ${index + 1}` },
      ],
    }
  }
  await expect(model.generate(request, ignore)).resolves.toEqual({ type: 'end' })
  expect(sent).toHaveLength(3)
  expect(sent.map(({ requestScope }) => requestScope)).toEqual(Array(3).fill(sent[0].requestScope))
  expect(client.prepareActiveContextReference).toHaveBeenCalledTimes(3)
  expect(referenceStream).not.toHaveBeenCalled()
  for (const { messages } of sent) {
    expect(messages[2]).toEqual(nudge)
    expect(messages[1].content).toBe(base.messages[1].content)
  }
  expect(
    sent
      .at(-1)
      .messages.filter(({ role }) => role === 'tool')
      .map(({ toolCallId }) => toolCallId),
  ).toEqual([call.id, second.id])
})

it('keeps the reference off ordinary requests and other protocol siblings', async () => {
  const { model, client } = localFixture()
  const ordinary = { ...current(), activeContext: undefined }
  await model.prepare(ordinary)
  expect(client.prepareActiveContextReference).not.toHaveBeenCalled()
  await expect(model.prepare({ ...current(), messages: [text, marker] })).rejects.toMatchObject(unverified)
  expect(client.prepareActiveContextReference).not.toHaveBeenCalled()
  for (const protocol of ['openai-compatible', 'openai-responses', 'bedrock']) {
    const sibling = ihTextModel({ ...client, protocol })
    await expect(sibling.prepare(current())).rejects.toMatchObject(unverified)
    expect(client.prepareActiveContextReference).not.toHaveBeenCalled()
  }
})

it('leaves native suffixes on the strict path and can witness a freshly detached text projection', async () => {
  const { model, sent } = localFixture({ native: true })
  const req = current()
  const reply = await model.generate(req, ignore)
  expect(reply.continuation).toBeDefined()
  await expect(
    model.generate(
      {
        ...req,
        continuation: reply.continuation,
        messages: [
          ...req.messages,
          { role: 'assistant', content: '', toolCalls: reply.calls },
          { role: 'tool', callId: 'real', content: 'receipt' },
        ],
      },
      ignore,
    ),
  ).rejects.toMatchObject(unverified)
  const detached = {
    ...req,
    activeContextEpoch: 1,
    activeContext: { ...req.activeContext, mode: 'detached', epoch: 2, throughRevision: 8 },
    messages: [text, { role: 'assistant', content: 'New verified text evidence.' }, nudge],
  }
  await expect(model.generate(detached, ignore)).resolves.toEqual({ type: 'end' })
  expect(sent).toHaveLength(2)
})

it('refuses matching findings with different packet identity, byte counts, or unsafe native facts', async () => {
  const change = (edit) => (wire) => {
    const evidence = fakeEvidence(wire)
    edit(evidence)
    return evidence
  }
  for (const original of [
    (wire) => fakeEvidence(wire, { vendor_context: { resume: 'old' } }),
    change(({ measurement }) => {
      measurement.packet.bodyBytes++
    }),
    change(({ measurement }) => {
      measurement.payloadIdentity.version = 1
    }),
    change(({ measurement }) => {
      measurement.payloadIdentity.kind = 'sdk-command-estimate'
    }),
    change(({ measurement }) => {
      measurement.input.modelId = measurement.input.expectedModelId = 'other'
    }),
    change(({ measurement }) => {
      measurement.packet.signatureBytes = 9
    }),
    change(({ measurement }) => {
      measurement.input.overriddenInputFields = ['messages']
    }),
    change(({ validation }) => {
      validation.gaps.push('remote-input-unavailable')
    }),
    change(({ validation }) => {
      validation.gaps.push('native-contract-unavailable')
    }),
  ]) {
    const { model, sent } = localFixture({ original })
    await expect(model.generate(current(), ignore)).rejects.toMatchObject(unverified)
    expect(sent).toEqual([])
  }
  const { model, sent } = localFixture({
    reference: change(({ measurement }) => {
      measurement.input.uncertainties = ['external-cached-content']
    }),
  })
  await expect(model.prepare(current())).rejects.toMatchObject(unverified)
  expect(sent).toEqual([])
})

it('checks original payload identity again when issuing a selected prepared handle', async () => {
  let preparedEvidence
  const { model, sent, referenceStream } = localFixture({
    original(wire) {
      preparedEvidence = fakeEvidence(wire)
      return preparedEvidence
    },
  })
  const prepared = await model.prepare(current())
  preparedEvidence.measurement.payloadIdentity.id = 'f'.repeat(64)
  await expect(prepared.generate(ignore)).rejects.toMatchObject(unverified)
  expect(sent).toEqual([])
  expect(referenceStream).not.toHaveBeenCalled()
})

const gateway = process.env.IH_TEXT_MODEL_FIXTURE_GATEWAY
it.skipIf(!gateway)(
  'matches both packaged encoders and rejects ambiguous same-gap packets from the real Gateway',
  async () => {
    const from = createRequire(path.join(gateway, 'cli', 'package.json'))
    const load = (entry) => import(pathToFileURL(from.resolve('@i-harness/' + entry)).href)
    const [{ createAnthropicClient }, { createGeminiClient }] = await Promise.all([
      load('llm-anthropic'),
      load('llm-gemini'),
    ])
    const dispatch = vi.fn(() => {
      throw new Error('Dry fixture must not dispatch')
    })
    vi.stubGlobal('fetch', dispatch)
    try {
      for (const [protocol, factory, config, hostile] of [
        [
          'anthropic-messages',
          createAnthropicClient,
          { model: 'qa-local', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:1' },
          { temperature: 0.4 },
        ],
        [
          'gemini',
          createGeminiClient,
          { model: 'gemini-2.5-flash', apiKey: 'fixture', baseUrl: 'http://127.0.0.1:1/v1' },
          { vendor_context: { resume: 'old' } },
        ],
      ]) {
        // The reference owns the public options decision. Forward only the approved ordinary cap.
        const reference = factory(config)
        const prepareActiveContextReference = vi.fn((wire) =>
          reference.prepare({ ...wire, maxOutputTokens: 512 }),
        )
        const wrap = (client) =>
          ihTextModel({
            ...client,
            protocol,
            activeContextReset: 'stateless',
            prepare: (wire) => client.prepare({ ...wire, maxOutputTokens: 512 }),
            prepareActiveContextReference,
          })
        const req = current()
        const safe = factory(config)
        await expect(wrap(safe).prepare(req)).resolves.toMatchObject({
          measurement: { coverage: 'complete', effectiveOutputCap: 512 },
        })
        const changedText = ihTextModel(
          {
            ...safe,
            protocol,
            activeContextReset: 'stateless',
            prepare: (wire) => safe.prepare({ ...wire, systemPrompt: 'scope B', maxOutputTokens: 512 }),
            prepareActiveContextReference,
          },
          'scope A',
        )
        await expect(changedText.generate(req, ignore)).rejects.toMatchObject(unverified)
        const canonical = prepareActiveContextReference.mock.calls.at(-1)[0]
        const [scopeA, scopeB] = await Promise.all([
          prepareActiveContextReference(canonical),
          safe.prepare({ ...canonical, systemPrompt: 'scope B', maxOutputTokens: 512 }),
        ])
        expect(scopeB.validation.gaps).toEqual(scopeA.validation.gaps)
        expect(scopeB.measurement.packet.bodyBytes).toBe(scopeA.measurement.packet.bodyBytes)
        expect(scopeB.measurement.payloadIdentity.id).not.toBe(scopeA.measurement.payloadIdentity.id)
        const differentCap = ihTextModel({
          ...safe,
          protocol,
          activeContextReset: 'stateless',
          prepare: (wire) => safe.prepare({ ...wire, maxOutputTokens: 512 }),
          prepareActiveContextReference: (wire) => reference.prepare({ ...wire, maxOutputTokens: 513 }),
        })
        await expect(differentCap.prepare(req)).rejects.toMatchObject(unverified)
        const changed = factory({ ...config, options: hostile })
        const wire = { ...prepareActiveContextReference.mock.calls[0][0], maxOutputTokens: 512 }
        const [normal, opaque] = await Promise.all([safe.prepare(wire), changed.prepare(wire)])
        expect([...normal.validation.gaps].sort()).toEqual([...opaque.validation.gaps].sort())
        expect(normal.measurement.input.coverage).toBe(opaque.measurement.input.coverage)
        expect(normal.measurement.payloadIdentity.id).not.toBe(opaque.measurement.payloadIdentity.id)
        await expect(wrap(changed).generate(req, ignore)).rejects.toMatchObject(unverified)
        if (protocol === 'gemini') {
          const remote = factory({ ...config, options: { cachedContent: 'cachedContents/fixture' } })
          await expect(wrap(remote).generate(req, ignore)).rejects.toMatchObject(unverified)
        }
      }
      expect(dispatch).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  },
)
