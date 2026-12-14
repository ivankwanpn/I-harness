import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, vi } from 'vitest'
import { activeContextResetForGateway, ihTextModel } from '@ih-neo/ih-text-model'

const request = () => ({
  sessionId: 's',
  inputId: 'i',
  start: 1,
  activeContextEpoch: 1,
  signal: new AbortController().signal,
  messages: [{ role: 'user', content: 'fixture evidence' }],
})
function localProjection(mode = 'outputs') {
  const { activeContextEpoch: _epoch, ...base } = request()
  return {
    ...base,
    activeContext: {
      mode,
      epoch: 1,
      step: 2,
      throughRevision: 6,
      reason: 'request-bytes',
      coveredBatches: 1,
      coveredCalls: 1,
      coveredErrors: 0,
      originalBytes: 100,
      projectedBytes: 70,
      savedBytes: 30,
    },
    messages: [
      ...base.messages,
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: 'call_fixture', name: 'read', argumentsJson: '{"signature":"ordinary tool argument"}' },
        ],
      },
      { role: 'tool', callId: 'call_fixture', content: 'fixture result' },
    ],
  }
}
const ignore = () => {}
const unverified = { code: 'MODEL_ACTIVE_CONTEXT_RESET_UNVERIFIED' }
const protocols = ['openai-compatible', 'openai-responses', 'anthropic-messages', 'gemini', 'bedrock']

function capability(route, patch = {}) {
  return {
    version: 1,
    capability: {
      version: 1,
      route,
      evidenceId: 'adapter-budget-v1:' + route,
      packetKind: route === 'bedrock' ? 'sdk-command-estimate' : 'http-json-body',
      outputParameter:
        route === 'anthropic-messages'
          ? 'required'
          : route === 'openai-responses-subscription'
            ? 'unsupported'
            : 'optional',
      ...patch,
    },
  }
}

it('requires factory provenance or matching named-profile capability for the known routes', () => {
  for (const protocol of protocols) {
    expect(activeContextResetForGateway({ source: 'direct', protocol })).toBe('stateless')
    const named = { source: 'named-profile', protocol }
    expect(activeContextResetForGateway(named)).toBeUndefined()
    expect(activeContextResetForGateway({ ...named, budgetBinding: capability(protocol) })).toBe('stateless')
    for (const patch of [
      { version: 2 },
      { evidenceId: 'unknown' },
      { packetKind: 'unknown' },
      { outputParameter: 'unknown' },
      { route: 'custom' },
    ]) {
      expect(
        activeContextResetForGateway({ ...named, budgetBinding: capability(protocol, patch) }),
      ).toBeUndefined()
    }
  }
  expect(
    activeContextResetForGateway({ source: 'direct', protocol: 'openai-responses-subscription' }),
  ).toBeUndefined()
  const named = { source: 'named-profile', budgetBinding: capability('openai-responses-subscription') }
  expect(activeContextResetForGateway({ ...named, protocol: 'openai-compatible' })).toBeUndefined()
  expect(activeContextResetForGateway({ ...named, protocol: 'openai-responses' })).toBe('request-scope')
  expect(activeContextResetForGateway({ source: 'direct', protocol: 'custom' })).toBeUndefined()
})

it('reports only a usable opt-in and requires final evidence on either first-step entry point', async () => {
  const stream = vi.fn(),
    sendPrepared = vi.fn()
  const protocol = 'openai-responses'
  const incomplete = {
    measurement: {
      packet: { sizeKind: 'http-json-body' },
      input: {
        version: 1,
        protocol,
        modelId: 'fixture',
        expectedModelId: 'fixture',
        coverage: 'complete',
        uncertainties: [],
        overriddenInputFields: [],
      },
    },
    validation: {
      version: 1,
      route: protocol,
      contract: 'responses-v1',
      coverage: 'final-protocol',
      status: 'partial',
      native: 'absent',
      issues: [],
      omittedIssueCount: 0,
      gaps: ['extension-unchecked'],
    },
    stream: sendPrepared,
  }
  const noPrepared = ihTextModel({ protocol, activeContextReset: 'stateless', stream })
  expect(noPrepared.activeContextReset).toBeUndefined()
  await expect(noPrepared.generate(request(), ignore)).rejects.toMatchObject({
    code: 'MODEL_ACTIVE_CONTEXT_RESET_UNSUPPORTED',
  })
  const prepare = vi.fn(async () => incomplete)
  const unknown = ihTextModel({ protocol, prepare, stream })
  expect(unknown.activeContextReset).toBeUndefined()
  await expect(unknown.prepare(request())).rejects.toMatchObject({
    code: 'MODEL_ACTIVE_CONTEXT_RESET_UNSUPPORTED',
  })
  expect(prepare).not.toHaveBeenCalled()
  const selected = ihTextModel({ protocol, activeContextReset: 'stateless', prepare, stream })
  expect(selected.activeContextReset).toBe('stateless')
  await expect(selected.prepare(request())).rejects.toMatchObject(unverified)
  await expect(selected.generate(request(), ignore)).rejects.toMatchObject(unverified)
  expect(prepare).toHaveBeenCalledTimes(2)
  expect(sendPrepared).not.toHaveBeenCalled()
  expect(stream).not.toHaveBeenCalled()
  const verified = { ...incomplete, validation: { ...incomplete.validation, status: 'checked', gaps: [] } }
  for (const malformed of [
    { ...verified, validation: undefined },
    { ...verified, validation: { ...verified.validation, native: 'preserved' } },
    {
      ...verified,
      measurement: {
        ...verified.measurement,
        packet: { ...verified.measurement.packet, signatureBytes: 10 },
      },
    },
  ]) {
    prepare.mockResolvedValueOnce(malformed)
    await expect(selected.generate(request(), ignore)).rejects.toMatchObject(unverified)
  }
  sendPrepared.mockImplementationOnce(async function* () {
    yield { type: 'end' }
  })
  prepare.mockResolvedValueOnce(verified)
  await expect(selected.generate(request(), ignore)).resolves.toEqual({ type: 'end' })
  expect(sendPrepared).toHaveBeenCalledTimes(1)
  expect(stream).not.toHaveBeenCalled()
})

it('requires evidence at both entry points for a stateless projection without a wire epoch', async () => {
  const req = localProjection(),
    calls = [],
    wires = []
  const protocol = 'openai-responses'
  let gaps = []
  const stream = vi.fn()
  const prepare = async (wire) => {
    wires.push(wire)
    return {
      measurement: {
        packet: { sizeKind: 'http-json-body' },
        input: {
          version: 1,
          protocol,
          modelId: 'fixture',
          expectedModelId: 'fixture',
          coverage: 'complete',
          uncertainties: [],
          overriddenInputFields: [],
        },
      },
      validation: {
        version: 1,
        route: protocol,
        contract: 'responses-v1',
        coverage: 'final-protocol',
        status: gaps.length ? 'partial' : 'checked',
        native: 'absent',
        issues: [],
        omittedIssueCount: 0,
        gaps,
      },
      async *stream() {
        calls.push(wire)
        yield { type: 'end' }
      },
    }
  }
  const unknown = ihTextModel({ protocol, prepare, stream })
  const scoped = ihTextModel({ protocol, activeContextReset: 'request-scope', prepare, stream })
  for (const model of [unknown, scoped]) {
    await expect(model.generate(req, ignore)).rejects.toMatchObject({
      code: 'MODEL_ACTIVE_CONTEXT_RESET_UNSUPPORTED',
    })
  }
  const stateless = ihTextModel(
    { protocol, activeContextReset: 'stateless', prepare, stream },
    '',
    undefined,
    {
      namespace: 'fixture',
    },
  )
  await expect(stateless.prepare(localProjection('detached'))).rejects.toMatchObject({
    code: 'MODEL_ACTIVE_CONTEXT_EPOCH_INVALID',
  })
  expect(wires).toHaveLength(0)
  const baseline = await stateless.prepare({ ...req, activeContext: undefined })
  await baseline.generate(ignore)
  gaps = ['extension-unchecked']
  await expect(stateless.prepare(req)).rejects.toMatchObject(unverified)
  await expect(stateless.generate(req, ignore)).rejects.toMatchObject(unverified)
  gaps = []
  await expect(stateless.generate(req, ignore)).resolves.toEqual({ type: 'end' })
  expect(calls).toEqual([wires[0], wires[3]])
  expect(calls[1].requestScope).toBe(calls[0].requestScope)
  expect(calls[1].messages.at(-1)).toEqual({
    role: 'tool',
    toolCallId: 'call_fixture',
    content: 'fixture result',
  })
  expect(calls[1]).not.toHaveProperty('activeContext')
  expect(stream).not.toHaveBeenCalled()
  await expect(stateless.prepare({ ...req, activeContextEpoch: 1 })).resolves.toHaveProperty('generate')
  await expect(stateless.prepare({ ...req, activeContextEpoch: 1, continuation: {} })).rejects.toMatchObject({
    code: 'MODEL_CONTINUATION_MISMATCH',
  })
  await expect(
    stateless.prepare({ ...localProjection('detached'), activeContextEpoch: 1 }),
  ).rejects.toMatchObject({ code: 'MODEL_ACTIVE_CONTEXT_WINDOW_INVALID' })
})

const gateway = process.env.IH_TEXT_MODEL_FIXTURE_GATEWAY
it.skipIf(!gateway)(
  'validates the exact prepared input using all five installed Gateway adapters',
  async () => {
    const from = createRequire(path.join(gateway, 'cli', 'package.json'))
    const load = (entry) => import(pathToFileURL(from.resolve('@i-harness/' + entry)).href)
    const [
      { createOpenAIClient },
      { createOpenAICompatibleClient },
      { createAnthropicClient },
      { createGeminiClient },
      { createBedrockClient },
    ] = await Promise.all(
      ['llm-openai', 'llm-openai-compatible', 'llm-anthropic', 'llm-gemini', 'llm-bedrock'].map(load),
    )
    const send = vi.fn(),
      fetch = vi.fn()
    const sdk = { send }
    const config = { apiKey: 'fixture', model: 'fixture' }
    const req = request()
    const local = localProjection()
    const payload = { messages: req.messages, signal: req.signal, systemPrompt: '', tools: [] }
    const model = (client, protocol) =>
      ihTextModel({
        ...client,
        protocol,
        activeContextReset: activeContextResetForGateway({ source: 'direct', protocol }),
      })
    vi.stubGlobal('fetch', fetch)
    try {
      for (const [protocol, client] of [
        ['openai-compatible', createOpenAICompatibleClient(config)],
        ['openai-responses', createOpenAIClient(config)],
        ['anthropic-messages', createAnthropicClient({ ...config, model: 'claude-sonnet-4-6' })],
        ['gemini', createGeminiClient({ ...config, model: 'gemini-2.5-flash' })],
        ['bedrock', createBedrockClient(config, sdk)],
      ]) {
        await expect(model(client, protocol).prepare(req)).resolves.toMatchObject({
          measurement: { coverage: 'complete' },
        })
        const withTools = await client.prepare({
          ...payload,
          messages: [
            { role: 'user', content: 'fixture evidence' },
            {
              role: 'assistant',
              content: '',
              toolCalls: [
                { id: 'call_fixture', name: 'read', args: { signature: 'ordinary tool argument' } },
              ],
            },
            { role: 'tool', toolCallId: 'call_fixture', content: 'fixture result' },
          ],
        })
        expect(withTools.validation.native).toBe('absent')
        expect(withTools.measurement.packet.signatureBytes).toBe(0)
        await expect(model(client, protocol).prepare(local)).resolves.toMatchObject({
          measurement: { coverage: 'complete' },
        })
        await expect(
          model(client, protocol).prepare({ ...local, activeContextEpoch: 1 }),
        ).resolves.toMatchObject({
          measurement: { coverage: 'complete' },
        })
      }
      for (const options of [
        { previous_response_id: 'resp_fixture' },
        { conversation: { id: 'conv_fixture' } },
        { prompt: { id: 'pmpt_fixture' } },
      ]) {
        const client = createOpenAIClient({ ...config, options })
        const prepared = await client.prepare(payload)
        expect(prepared.measurement.input.coverage).toBe('incomplete')
        expect(prepared.validation.gaps).toContain('remote-input-unavailable')
        await expect(model(client, 'openai-responses').generate(req, ignore)).rejects.toMatchObject(
          unverified,
        )
        await expect(model(client, 'openai-responses').generate(local, ignore)).rejects.toMatchObject(
          unverified,
        )
      }
      const overridden = createOpenAIClient({ ...config, options: { input: 'a different prompt' } })
      expect((await overridden.prepare(payload)).measurement.input.overriddenInputFields).toContain(
        'messages',
      )
      await expect(model(overridden, 'openai-responses').generate(req, ignore)).rejects.toMatchObject(
        unverified,
      )
      const opaque = createOpenAIClient({ ...config, options: { vendor_context: { resume: 'fixture' } } })
      const prepared = await opaque.prepare(payload)
      expect(prepared.measurement.input.coverage).toBe('complete')
      expect(prepared.validation.gaps).toContain('extension-unchecked')
      await expect(model(opaque, 'openai-responses').generate(req, ignore)).rejects.toMatchObject(unverified)
      await expect(model(opaque, 'openai-responses').prepare(local)).rejects.toMatchObject(unverified)
      const cached = createGeminiClient({
        ...config,
        model: 'gemini-2.5-flash',
        options: { cachedContent: 'cachedContents/fixture' },
      })
      expect((await cached.prepare(payload)).measurement.input.uncertainties).toContain(
        'external-cached-content',
      )
      await expect(model(cached, 'gemini').generate(req, ignore)).rejects.toMatchObject(unverified)
      const extra = createBedrockClient({ ...config, options: { vendor_context: 'fixture' } }, sdk)
      expect((await extra.prepare(payload)).validation.gaps).toContain('extension-unchecked')
      await expect(model(extra, 'bedrock').generate(req, ignore)).rejects.toMatchObject(unverified)
      const promptArn = createBedrockClient(
        { ...config, model: 'arn:aws:bedrock:us-east-1:000000000000:prompt/FIXTURE:1' },
        sdk,
      )
      await expect(model(promptArn, 'bedrock').generate(req, ignore)).rejects.toMatchObject(unverified)
      const { describeRouteBudgetCapability } = await load('llm-seam')
      const profile = { protocol: 'openai-responses', codexSubscription: true }
      const budgetBinding = { version: 1, capability: describeRouteBudgetCapability(profile) }
      const scoped = ihTextModel({
        // Prepare only. This client has no credential resolver and the stream is never opened.
        ...createOpenAIClient({ apiKey: '', model: 'gpt-6.2-astra', codexSubscription: true }),
        protocol: profile.protocol,
        activeContextReset: activeContextResetForGateway({
          source: 'named-profile',
          protocol: profile.protocol,
          budgetBinding,
        }),
      })
      expect(scoped.activeContextReset).toBe('request-scope')
      await expect(scoped.prepare(req)).resolves.toMatchObject({ measurement: { coverage: 'complete' } })
      expect(fetch).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  },
)
