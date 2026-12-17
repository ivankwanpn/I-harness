import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { closeSystemFetch } from '@ih-neo/http-transport'
import { ihTextModel } from '@ih-neo/ih-text-model'
import { openRuntime, runtimeEntries } from '../src/runtime-modules.mjs'
import { selectModel, modelDirectory } from '../src/model.mjs'
import { createLegacyModelClientBuilder } from '../src/legacy-model-bridge.mjs'

const pngBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgljAAAABtAEyjrQGtAAAAAElFTkSuQmCC'
const identity = Object.freeze({
  version: 1,
  runtimeId: 'runtime',
  bindingLifetimeId: 'binding',
  authEpoch: 'epoch',
  scope: 'binding-credential',
  coldCompatible: false,
})
const witness = () => ({
  version: 1,
  thinkingConfigId: 'a'.repeat(64),
  effortConfigId: 'b'.repeat(64),
  interleavedBeta: false,
  mode: 'adaptive',
  interleaving: 'disabled',
})
const readTool = {
  name: 'read',
  description: 'Read file',
  inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
}

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await closeSystemFetch()
})

async function messagesServer(handler) {
  const requests = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const packet = Buffer.concat(chunks)
    let body
    try {
      body = JSON.parse(packet.toString('utf8'))
    } catch {
      body = undefined
    }
    const entry = { method: req.method, url: req.url, headers: req.headers, body, bytes: packet }
    requests.push(entry)
    try {
      await handler(req, res, entry)
    } catch (error) {
      if (!res.headersSent) res.writeHead(500)
      res.end(String(error?.message ?? error))
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    url: 'http://127.0.0.1:' + server.address().port,
    requests,
    async close() {
      server.closeAllConnections()
      await new Promise((resolve) => server.close(resolve))
    },
  }
}

function sendMessages(res, frames) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const frame of frames)
    res.write(`event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`)
  res.end()
}

function textFrames(text, usage) {
  return [
    ...(usage ? [{ type: 'message_start', message: { usage } }] : []),
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]
}

const thinkingFrames = [
  {
    type: 'message_start',
    message: {
      usage: {
        input_tokens: 200,
        output_tokens: 1,
        cache_read_input_tokens: 50,
        cache_creation_input_tokens: 20,
        cache_creation: { ephemeral_5m_input_tokens: 12, ephemeral_1h_input_tokens: 8 },
      },
    },
  },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'step by step' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig-1' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'profile-neo-ok' } },
  { type: 'content_block_stop', index: 1 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 14 } },
  { type: 'message_stop' },
]

const directFrames = [
  {
    type: 'message_start',
    message: {
      usage: {
        input_tokens: 120,
        output_tokens: 1,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 20,
        cache_creation: { ephemeral_5m_input_tokens: 12, ephemeral_1h_input_tokens: 8 },
      },
    },
  },
  { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me ' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'check.' } },
  { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'sig_direct' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_1', name: 'read', input: {} } },
  { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
  { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '"b.txt"}' } },
  { type: 'content_block_stop', index: 1 },
  { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Hel' } },
  { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'lo world' } },
  { type: 'content_block_stop', index: 2 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 45 } },
  { type: 'message_stop' },
]

async function collect(stream) {
  const events = []
  for await (const event of stream) events.push(event)
  return events
}

test('runtimeEntries is empty and runtime.load rejects retired llm-anthropic, llm-gemini and llm-openai even though the gateway fixture still stores them', async () => {
  expect(runtimeEntries).toEqual([])
  expect(runtimeEntries).not.toContain('llm-anthropic')
  expect(runtimeEntries).not.toContain('llm-gemini')
  expect(runtimeEntries).not.toContain('llm-openai')
  const requested = []
  const injected = await openRuntime({
    load: async (id) => {
      requested.push(id)
      return { marker: id }
    },
  })
  onTestFinished(() => injected.close())
  await expect(injected('llm-anthropic')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
  await expect(injected('llm-gemini')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
  expect(requested).toEqual([])
  await expect(injected('llm-bedrock')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
  expect(requested).toEqual([])
  await expect(injected('llm-openai')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
  expect(requested).toEqual([])
  if (process.env.IH_AUDIT_GATEWAY) {
    const gatewayLoad = await openRuntime(process.env.IH_AUDIT_GATEWAY)
    onTestFinished(() => gatewayLoad.close())
    await expect(gatewayLoad('llm-anthropic')).rejects.toMatchObject({
      code: 'RUNTIME_ENTRY_UNQUALIFIED',
    })
    await expect(gatewayLoad('llm-gemini')).rejects.toMatchObject({
      code: 'RUNTIME_ENTRY_UNQUALIFIED',
    })
    await expect(gatewayLoad('llm-openai')).rejects.toMatchObject({
      code: 'RUNTIME_ENTRY_UNQUALIFIED',
    })
  }
})

test('direct Messages resolves through the Neo adapter and host systemFetch, streaming thinking, tool use, usage and cache', async () => {
  const peer = await messagesServer((_req, res) => sendMessages(res, directFrames))
  onTestFinished(() => peer.close())
  const load = vi.fn(async (entry) => {
    throw new Error('Legacy runtime entry must not be loaded for direct Messages: ' + entry)
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.url)
  vi.stubEnv('IH_NEO_PROTOCOL', 'messages')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-direct')
  vi.stubEnv('IH_NEO_PROMPT_CACHE', 'automatic')
  vi.stubEnv('IH_NEO_IMAGE_INPUT', '1')
  const selected = await selectModel(load, {
    model: 'claude-sonnet-4-6',
    maxOutputTokens: 64,
    reasoningEffort: 'high',
  })
  expect(selected.protocol).toBe('anthropic-messages')
  expect(selected.imageInput).toBe(true)
  expect(load).not.toHaveBeenCalled()
  const prepared = await selected.prepare({
    signal: new AbortController().signal,
    systemPrompt: 'direct system',
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'look' },
          { type: 'image', image: { mediaType: 'image/png', dataBase64: pngBase64 } },
        ],
      },
    ],
    tools: [readTool],
    promptCache: { key: 'neo_direct_scoped_key' },
  })
  expect(prepared.validation).toMatchObject({
    version: 1,
    route: 'anthropic-messages',
    contract: 'anthropic-v1',
    coverage: 'final-protocol',
  })
  expect(prepared.measurement.input.protocol).toBe('anthropic-messages')
  expect(prepared.measurement.output).toMatchObject({ effectiveCap: 64, configuredCap: 64 })
  const events = await collect(prepared.stream())
  expect(events.filter((event) => event.type === 'reasoning').map((event) => event.text).join('')).toBe(
    'Let me check.',
  )
  expect(events.find((event) => event.type === 'tool_call')?.call).toEqual({
    id: 'toolu_1',
    name: 'read',
    args: { path: 'b.txt' },
  })
  expect(events.filter((event) => event.type === 'text/chunk').map((event) => event.text).join('')).toBe(
    'Hello world',
  )
  const started = events.find(
    (event) => event.type === 'usage' && event.usage.inputTokens !== undefined,
  )
  expect(started?.usage).toMatchObject({
    inputTokens: 120,
    cacheReadTokens: 30,
    cacheCreationTokens: 20,
    inputTokenSemantics: 'excludes-cache',
  })
  expect(
    events.some((event) => event.type === 'usage' && event.usage.outputTokens === 45),
  ).toBe(true)
  const end = events.at(-1)
  expect(end).toMatchObject({
    type: 'end',
    thinkingBlocks: [{ type: 'thinking', thinking: 'Let me check.', signature: 'sig_direct' }],
    providerContinuation: {
      kind: 'anthropic',
      model: 'claude-sonnet-4-6',
      contentOrder: [
        { kind: 'reasoning', index: 0 },
        { kind: 'tool', index: 0 },
        { kind: 'text', text: 'Hello world' },
      ],
      producerWitness: expect.objectContaining({ version: 1, mode: 'adaptive' }),
    },
  })
  expect(load).not.toHaveBeenCalled()
  expect(peer.requests).toHaveLength(1)
  const [request] = peer.requests
  expect(request.method).toBe('POST')
  expect(request.url).toBe('/v1/messages')
  expect(request.headers['x-api-key']).toBe('synthetic-direct')
  expect(request.headers['anthropic-version']).toBe('2023-06-01')
  expect(request.headers['content-type']).toBe('application/json')
  expect(request.headers.authorization).toBeUndefined()
  expect(request.body).toMatchObject({
    model: 'claude-sonnet-4-6',
    stream: true,
    max_tokens: 64,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'high' },
    system: [{ type: 'text', text: 'direct system', cache_control: { type: 'ephemeral' } }],
    tools: [
      {
        name: 'read',
        description: 'Read file',
        input_schema: { type: 'object', properties: { path: { type: 'string' } } },
        cache_control: { type: 'ephemeral' },
      },
    ],
  })
  expect(request.body.messages).toEqual([
    {
      role: 'user',
      content: [
        { type: 'text', text: 'look' },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: pngBase64 },
          cache_control: { type: 'ephemeral' },
        },
      ],
    },
  ])
  expect(request.body).not.toHaveProperty('prompt_cache_key')
  expect(request.body).not.toHaveProperty('max_completion_tokens')
})

test('direct protocol names keep order and default chat, and modelDirectory launch keeps anthropic-messages controls', async () => {
  const load = vi.fn(async (entry) => {
    throw new Error('Unexpected legacy load: ' + entry)
  })
  vi.stubEnv('IH_NEO_PROTOCOL', 'bogus')
  vi.stubEnv('IH_NEO_BASE_URL', 'https://fixture.invalid')
  await expect(selectModel(load, { model: 'fixture' })).rejects.toMatchObject({
    code: 'INVALID_PROTOCOL',
    publicMessage: 'Choose one of: chat, responses, messages, gemini, bedrock.',
  })
  const scratch = await mkdtemp(path.join(tmpdir(), 'neo-messages-directory-'))
  onTestFinished(() => rm(scratch, { recursive: true, force: true }))
  const config = path.join(scratch, 'config')
  await mkdir(config)
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_PROTOCOL', 'messages')
  vi.stubEnv('IH_NEO_BASE_URL', 'https://api.anthropic.com')
  const { choices } = await modelDirectory(load, { profile: null, model: 'claude-sonnet-4-6' })
  expect(choices).toEqual([
    expect.objectContaining({
      profile: null,
      model: 'claude-sonnet-4-6',
      protocol: 'anthropic-messages',
      reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
    }),
  ])
  expect(load).not.toHaveBeenCalled()
  vi.stubEnv('IH_NEO_PROTOCOL', '')
  const { choices: defaultChoices } = await modelDirectory(load, { profile: null, model: 'default-model' })
  expect(defaultChoices).toEqual([
    expect.objectContaining({
      profile: null,
      model: 'default-model',
      protocol: 'openai-compatible',
      reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
    }),
  ])
})

test('direct Messages context reset reference matches the primary packet for non-default effort, budget and automatic cache', async () => {
  const peer = await messagesServer((_req, res) => sendMessages(res, textFrames('must-not-run')))
  onTestFinished(() => peer.close())
  const load = vi.fn(async (entry) => {
    throw new Error('Legacy runtime entry must not be loaded for direct Messages: ' + entry)
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.url)
  vi.stubEnv('IH_NEO_PROTOCOL', 'messages')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-direct')
  vi.stubEnv('IH_NEO_PROMPT_CACHE', 'automatic')
  const selected = await selectModel(load, {
    model: 'claude-sonnet-4-6',
    maxOutputTokens: 512,
    reasoningEffort: 'high',
  })
  expect(selected.activeContextReset).toBe('stateless')
  expect(typeof selected.prepareActiveContextReference).toBe('function')
  const request = () => ({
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
    messages: [
      { role: 'user', content: 'Use the retained result.' },
      { role: 'assistant', content: 'Evidence receipt with no native exchange.' },
      { role: 'user', content: 'Continue from the tool evidence.' },
    ],
    tools: [readTool],
  })
  const primary = await selected.prepare(request())
  expect(primary.validation).toMatchObject({
    route: 'anthropic-messages',
    contract: 'anthropic-v1',
  })
  expect(primary.validation.gaps).toContain('protocol-contract-unavailable')
  expect(primary.measurement.output).toMatchObject({
    effectiveCap: 512,
    configuredCap: 512,
  })
  const model = ihTextModel(selected, 'fixture system')
  const prepared = await model.prepare(request())
  expect(prepared.measurement).toMatchObject({
    coverage: 'complete',
    effectiveOutputCap: 512,
  })
  expect(peer.requests).toHaveLength(0)
  expect(load).not.toHaveBeenCalled()
})

test('messages profiles use Neo with mapped settings and host fetch, then replay native thinking through profile runtime wrappers', async () => {
  let turn = 0
  const peer = await messagesServer((_req, res) => {
    turn += 1
    if (turn === 1) sendMessages(res, thinkingFrames)
    else sendMessages(res, textFrames('follow-up-ok', { input_tokens: 210, cache_read_input_tokens: 40 }))
  })
  onTestFinished(() => peer.close())
  const scratch = await mkdtemp(path.join(tmpdir(), 'neo-messages-profile-'))
  onTestFinished(() => rm(scratch, { recursive: true, force: true }))
  const config = path.join(scratch, 'config')
  await mkdir(config)
  const settingsPath = path.join(config, 'settings.json')
  await writeFile(
    settingsPath,
    JSON.stringify({
      llm: {
        providers: {
          'neo-messages-profile': {
            displayName: 'Neo Messages Profile',
            protocol: 'anthropic-messages',
            baseURL: peer.url,
            apiKeyEnv: 'NEO_MESSAGES_PROOF_KEY',
            models: [{ id: 'claude-sonnet-4-6', name: 'Profile Messages' }],
            maxTokensField: 'max_completion_tokens',
            usageInStream: false,
            headers: {
              'x-profile-header': 'yes',
              'anthropic-beta': 'interleaved-thinking-2025-05-14',
            },
            promptCache: { mode: 'automatic', retention: '1h' },
          },
        },
        defaultModel: { provider: 'neo-messages-profile', model: 'claude-sonnet-4-6' },
      },
    }),
  )
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('NEO_MESSAGES_PROOF_KEY', 'synthetic-profile')
  const load = vi.fn(async (entry) => {
    throw new Error('Legacy runtime entry must not be loaded for profile Messages: ' + entry)
  })
  const selected = await selectModel(load, {
    profile: 'neo-messages-profile',
    model: 'claude-sonnet-4-6',
    maxOutputTokens: 88,
    reasoningEffort: 'low',
  })
  expect(selected.protocol).toBe('anthropic-messages')
  expect(load).not.toHaveBeenCalled()
  const signal = new AbortController().signal
  const first = await selected.prepare({
    signal,
    systemPrompt: 'profile system',
    messages: [{ role: 'user', content: 'profile hello' }],
    tools: [],
  })
  expect(first.validation).toMatchObject({
    version: 1,
    route: 'anthropic-messages',
    contract: 'anthropic-v1',
    coverage: 'final-protocol',
  })
  expect(first.measurement.input.providerId).toBe('neo-messages-profile')
  expect(first.measurement.input.modelId).toBe('claude-sonnet-4-6')
  expect(first.measurement.output).toMatchObject({ effectiveCap: 88, configuredCap: 88 })
  const events = await collect(first.stream())
  expect(events.find((event) => event.type === 'text/chunk')?.text).toBe('profile-neo-ok')
  expect(
    events.find((event) => event.type === 'usage' && event.usage.inputTokens !== undefined)?.usage,
  ).toMatchObject({ inputTokens: 200, cacheReadTokens: 50, cacheCreationTokens: 20 })
  expect(events.some((event) => event.type === 'usage' && event.usage.outputTokens === 14)).toBe(true)
  const end = events.at(-1)
  expect(end).toMatchObject({
    type: 'end',
    thinkingBlocks: [{ type: 'thinking', thinking: 'step by step', signature: 'sig-1' }],
    providerContinuation: {
      kind: 'anthropic',
      model: 'claude-sonnet-4-6',
      providerId: 'neo-messages-profile',
      prefixFingerprint: expect.any(String),
      producerWitness: expect.objectContaining({ version: 1, mode: 'adaptive' }),
    },
  })
  expect(load).not.toHaveBeenCalled()
  expect(peer.requests).toHaveLength(1)
  const [request] = peer.requests
  expect(request.url).toBe('/v1/messages')
  expect(request.headers['x-api-key']).toBe('synthetic-profile')
  expect(request.headers['anthropic-version']).toBe('2023-06-01')
  expect(request.headers['x-profile-header']).toBe('yes')
  expect(request.headers['anthropic-beta']).toBe('interleaved-thinking-2025-05-14')
  expect(request.headers['content-type']).toBe('application/json')
  expect(request.headers.authorization).toBeUndefined()
  expect(request.body).toMatchObject({
    model: 'claude-sonnet-4-6',
    stream: true,
    max_tokens: 88,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'low' },
    system: [{ type: 'text', text: 'profile system', cache_control: { type: 'ephemeral', ttl: '1h' } }],
    tools: [],
  })
  expect(request.body.messages).toEqual([
    {
      role: 'user',
      content: [{ type: 'text', text: 'profile hello', cache_control: { type: 'ephemeral', ttl: '1h' } }],
    },
  ])
  expect(request.body).not.toHaveProperty('max_completion_tokens')
  expect(request.body).not.toHaveProperty('stream_options')
  expect(request.body).not.toHaveProperty('prompt_cache_key')

  const second = await selected.prepare({
    signal,
    systemPrompt: 'profile system',
    messages: [
      { role: 'user', content: 'profile hello' },
      {
        role: 'assistant',
        content: 'profile-neo-ok',
        thinkingBlocks: end.thinkingBlocks,
        providerContinuation: end.providerContinuation,
      },
      { role: 'user', content: 'follow up' },
    ],
    tools: [],
  })
  expect(second.validation).toMatchObject({
    route: 'anthropic-messages',
    contract: 'anthropic-v1',
    native: 'preserved',
  })
  const secondEvents = await collect(second.stream())
  expect(secondEvents.find((event) => event.type === 'text/chunk')?.text).toBe('follow-up-ok')
  expect(peer.requests).toHaveLength(2)
  expect(peer.requests[1].body.messages).toMatchObject([
    { role: 'user' },
    {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'step by step', signature: 'sig-1' },
        { type: 'text', text: 'profile-neo-ok' },
      ],
    },
    { role: 'user', content: [{ type: 'text', text: 'follow up', cache_control: { type: 'ephemeral', ttl: '1h' } }] },
  ])
  expect(load).not.toHaveBeenCalled()
})

test('messages profile builder maps only AnthropicConfig fields and retries outside the Neo adapter with executionIdentity preserved', async () => {
  const calls = []
  const loads = []
  const fetch = async (url, init) => {
    calls.push({
      url: String(url),
      init,
      headers: new Headers(init.headers),
      body: JSON.parse(init.body),
    })
    if (calls.length === 1)
      return new Response(JSON.stringify({ error: { message: 'busy' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    return new Response(
      textFrames('after-retry', { input_tokens: 12, output_tokens: 3 })
        .map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`)
        .join(''),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
  }
  const build = createLegacyModelClientBuilder(
    async (entry) => {
      loads.push(entry)
      throw new Error('Messages must not load a legacy adapter: ' + entry)
    },
    { fetch },
  )
  const client = build(
    {
      name: 'route',
      displayName: 'Route',
      protocol: 'anthropic-messages',
      baseUrl: 'https://gateway.example.test',
      apiKey: 'synthetic',
      executionIdentity: identity,
      inputModalities: ['text', 'image'],
      promptCache: { mode: 'automatic', retention: '5m' },
      headers: { 'x-fixture': 'yes', 'anthropic-beta': 'interleaved-thinking-2025-05-14' },
      maxTokensField: 'max_completion_tokens',
      usageInStream: false,
      modelWait: { firstResponseMs: 1000, progressMs: 1000 },
      retryPolicy: {
        mode: 'normal',
        maxRetries: 1,
        retryableCodes: ['SERVER'],
        backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
      },
    },
    'claude-sonnet-4-6',
    { temperature: 0.2 },
  )
  expect(client.executionIdentity).toBeUndefined()
  const pending = client.prepare({
    messages: [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'hello' },
          { type: 'image', image: { mediaType: 'image/png', dataBase64: pngBase64 } },
        ],
      },
    ],
    tools: [readTool],
    systemPrompt: 'system',
    maxOutputTokens: 2048,
    reasoningEffort: 'high',
    signal: new AbortController().signal,
  })
  expect(pending).toBeInstanceOf(Promise)
  const prepared = await pending
  expect(client.executionIdentity).toBe(identity)
  expect(loads).toEqual([])
  expect(calls).toHaveLength(0)
  expect(prepared.validation).toMatchObject({
    version: 1,
    route: 'anthropic-messages',
    contract: 'anthropic-v1',
    coverage: 'final-protocol',
  })
  expect(prepared.measurement.input).toMatchObject({
    protocol: 'anthropic-messages',
    modelId: 'claude-sonnet-4-6',
    providerId: 'route',
  })
  expect(prepared.measurement.output).toMatchObject({
    capSupport: 'supported',
    effectiveCap: 2048,
    configuredCap: 2048,
  })
  const events = await collect(prepared.stream())
  expect(calls).toHaveLength(2)
  expect(events.filter((event) => event.type === 'retry').map((event) => event.retry.phase)).toEqual([
    'waiting',
    'attempting',
    'recovered',
  ])
  const started = events.find((event) => event.type === 'text/chunk')?.text
  expect(started).toBe('after-retry')
  expect(events.filter((event) => event.type !== 'activity').at(-1)).toEqual({ type: 'end' })
  const [call] = calls
  expect(call.url).toBe('https://gateway.example.test/v1/messages')
  expect(call.headers.get('x-api-key')).toBe('synthetic')
  expect(call.headers.get('anthropic-version')).toBe('2023-06-01')
  expect(call.headers.get('content-type')).toBe('application/json')
  expect(call.headers.get('x-fixture')).toBe('yes')
  expect(call.headers.get('anthropic-beta')).toBe('interleaved-thinking-2025-05-14')
  expect(call.headers.get('authorization')).toBeNull()
  expect(call.body).toMatchObject({
    model: 'claude-sonnet-4-6',
    stream: true,
    temperature: 0.2,
    max_tokens: 2048,
    thinking: { type: 'adaptive' },
    output_config: { effort: 'high' },
    system: [{ type: 'text', text: 'system', cache_control: { type: 'ephemeral', ttl: '5m' } }],
  })
  expect(call.body.messages).toEqual([
    {
      role: 'user',
      content: [
        { type: 'text', text: 'hello' },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: pngBase64 },
          cache_control: { type: 'ephemeral', ttl: '5m' },
        },
      ],
    },
  ])
  expect(call.body.tools[0]).toMatchObject({
    name: 'read',
    description: 'Read file',
    input_schema: readTool.inputSchema,
    cache_control: { type: 'ephemeral', ttl: '5m' },
  })
  expect(call.body).not.toHaveProperty('max_completion_tokens')
  expect(call.body).not.toHaveProperty('stream_options')
  expect(call.body).not.toHaveProperty('reasoning_effort')
})

test('profile runtime guarded and retrying Messages reject invalid native witnesses before host fetch', async () => {
  const peer = await messagesServer((_req, res) => sendMessages(res, textFrames('must-not-run')))
  onTestFinished(() => peer.close())
  const scratch = await mkdtemp(path.join(tmpdir(), 'neo-messages-invalid-profile-'))
  onTestFinished(() => rm(scratch, { recursive: true, force: true }))
  const config = path.join(scratch, 'config')
  await mkdir(config)
  await writeFile(
    path.join(config, 'settings.json'),
    JSON.stringify({
      llm: {
        providers: {
          'neo-messages-invalid': {
            displayName: 'Invalid Witness Route',
            protocol: 'anthropic-messages',
            baseURL: peer.url,
            apiKeyEnv: 'NEO_MESSAGES_INVALID_KEY',
            models: [{ id: 'claude-sonnet-4-6' }],
          },
        },
        defaultModel: { provider: 'neo-messages-invalid', model: 'claude-sonnet-4-6' },
      },
    }),
  )
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('NEO_MESSAGES_INVALID_KEY', 'synthetic-profile')
  const load = vi.fn(async (entry) => {
    throw new Error('Legacy runtime entry must not be loaded for profile Messages: ' + entry)
  })
  const selected = await selectModel(load, {
    profile: 'neo-messages-invalid',
    model: 'claude-sonnet-4-6',
  })
  expect(selected.protocol).toBe('anthropic-messages')
  const variants = [
    () => {
      const continuation = {
        kind: 'anthropic',
        model: 'claude-sonnet-4-6',
        providerId: 'neo-messages-invalid',
      }
      Object.defineProperty(continuation, 'producerWitness', {
        enumerable: true,
        configurable: true,
        get: () => witness(),
      })
      return continuation
    },
    () =>
      Object.assign(Object.create({ producerWitness: witness() }), {
        kind: 'anthropic',
        model: 'claude-sonnet-4-6',
        providerId: 'neo-messages-invalid',
      }),
    () => {
      const continuation = {
        kind: 'anthropic',
        model: 'claude-sonnet-4-6',
        providerId: 'neo-messages-invalid',
      }
      Object.defineProperty(continuation, 'producerWitness', {
        enumerable: false,
        configurable: true,
        writable: true,
        value: witness(),
      })
      return continuation
    },
  ]
  for (const makeContinuation of variants) {
    const request = {
      systemPrompt: 'S',
      tools: [],
      messages: [
        { role: 'user', content: 'q' },
        { role: 'assistant', content: 'history', providerContinuation: makeContinuation() },
      ],
      signal: new AbortController().signal,
    }
    const failure = await selected.prepare(request).then(
      () => null,
      (error) => error,
    )
    expect(failure).toMatchObject({
      code: 'INVALID_ARGUMENT',
      legacyErrorEvent: true,
      message: 'Model request rejected locally: native-replay',
      modelFailure: {
        code: 'INVALID_ARGUMENT',
        reason: 'native-replay',
        validation: {
          route: 'anthropic-messages',
          contract: 'anthropic-v1',
          status: 'invalid',
          native: 'incompatible',
        },
      },
    })
    const events = await collect(
      selected.stream({
        ...request,
        messages: [
          { role: 'user', content: 'q' },
          { role: 'assistant', content: 'history', providerContinuation: makeContinuation() },
        ],
      }),
    )
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'error',
      error: { code: 'INVALID_ARGUMENT', message: 'Model request rejected locally: native-replay' },
    })
  }
  expect(peer.requests).toHaveLength(0)
  expect(load).not.toHaveBeenCalled()
})

test('production wait and retry wrappers reject invalid native producer witnesses before snapshotting or fetching', async () => {
  const fetch = vi.fn(async () => {
    throw new Error('fetch must not be called for a rejected native witness')
  })
  const build = createLegacyModelClientBuilder(
    async (entry) => {
      throw new Error('Messages must not load a legacy adapter: ' + entry)
    },
    { fetch },
  )
  const client = build(
    {
      name: 'route',
      displayName: 'Route',
      protocol: 'anthropic-messages',
      baseUrl: 'https://gateway.example.test',
      apiKey: 'synthetic',
      modelWait: { firstResponseMs: 1000, progressMs: 1000 },
      retryPolicy: {
        mode: 'normal',
        maxRetries: 1,
        retryableCodes: ['SERVER'],
        backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
      },
    },
    'claude-sonnet-4-6',
  )
  expect(Object.getOwnPropertyDescriptor(client, 'validateBeforeSnapshot')).toMatchObject({
    enumerable: false,
    configurable: false,
    writable: false,
  })
  const variants = [
    () => {
      const continuation = { kind: 'anthropic', model: 'claude-sonnet-4-6', providerId: 'route' }
      Object.defineProperty(continuation, 'producerWitness', {
        enumerable: true,
        configurable: true,
        get: () => witness(),
      })
      return continuation
    },
    () =>
      Object.assign(Object.create({ producerWitness: witness() }), {
        kind: 'anthropic',
        model: 'claude-sonnet-4-6',
        providerId: 'route',
      }),
    () => {
      const continuation = { kind: 'anthropic', model: 'claude-sonnet-4-6', providerId: 'route' }
      Object.defineProperty(continuation, 'producerWitness', {
        enumerable: false,
        configurable: true,
        writable: true,
        value: witness(),
      })
      return continuation
    },
  ]
  const request = (continuation) => ({
    systemPrompt: 'S',
    tools: [],
    messages: [
      { role: 'user', content: 'q' },
      { role: 'assistant', content: 'history', providerContinuation: continuation },
    ],
    signal: new AbortController().signal,
  })
  for (const makeContinuation of variants) {
    const failure = await client.prepare(request(makeContinuation())).then(
      () => null,
      (error) => error,
    )
    expect(failure).toMatchObject({
      code: 'INVALID_ARGUMENT',
      legacyErrorEvent: true,
      message: 'Model request rejected locally: native-replay',
      modelFailure: {
        code: 'INVALID_ARGUMENT',
        reason: 'native-replay',
        validation: {
          route: 'anthropic-messages',
          contract: 'anthropic-v1',
          status: 'invalid',
          native: 'incompatible',
        },
      },
    })
    const events = await collect(client.stream(request(makeContinuation())))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'error',
      error: { code: 'INVALID_ARGUMENT', message: 'Model request rejected locally: native-replay' },
    })
  }
  expect(fetch).not.toHaveBeenCalled()
})

test('plain native witness survives production wait and retry wrappers and preserves thinking replay', async () => {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) })
    return new Response(
      textFrames('Done.').map((frame) => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
  }
  const client = createLegacyModelClientBuilder(
    async (entry) => {
      throw new Error('Messages must not load a legacy adapter: ' + entry)
    },
    { fetch },
  )(
    {
      name: 'route',
      displayName: 'Route',
      protocol: 'anthropic-messages',
      baseUrl: 'https://gateway.example.test',
      apiKey: 'synthetic',
      modelWait: { firstResponseMs: 1000, progressMs: 1000 },
      retryPolicy: {
        mode: 'normal',
        maxRetries: 1,
        retryableCodes: ['SERVER'],
        backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
      },
    },
    'claude-sonnet-4-6',
  )
  const prepared = await client.prepare({
    systemPrompt: 'S',
    tools: [],
    messages: [
      { role: 'user', content: 'q' },
      {
        role: 'assistant',
        content: 'history',
        thinkingBlocks: [{ type: 'redacted_thinking', data: 'opaque' }],
        providerContinuation: {
          kind: 'anthropic',
          model: 'claude-sonnet-4-6',
          providerId: 'route',
          producerWitness: witness(),
        },
      },
      { role: 'user', content: 'next' },
    ],
    signal: new AbortController().signal,
  })
  expect(prepared.validation).toMatchObject({
    route: 'anthropic-messages',
    contract: 'anthropic-v1',
    native: 'preserved',
  })
  const events = await collect(prepared.stream())
  expect(events.find((event) => event.type === 'text/chunk')?.text).toBe('Done.')
  expect(events.at(-1)).toEqual({ type: 'end' })
  expect(calls).toHaveLength(1)
  expect(calls[0].body.messages).toEqual([
    { role: 'user', content: 'q' },
    {
      role: 'assistant',
      content: [
        { type: 'redacted_thinking', data: 'opaque' },
        { type: 'text', text: 'history' },
      ],
    },
    { role: 'user', content: 'next' },
  ])
})

test('direct Messages caller abort cancels the host fetch through the Neo adapter without leaking the reason', async () => {
  const arrived = Promise.withResolvers()
  const peer = await messagesServer(async (_req, res) => {
    arrived.resolve()
    await new Promise((resolve) => res.once('close', resolve))
  })
  onTestFinished(() => peer.close())
  const load = vi.fn(async () => {
    throw new Error('Direct Messages must not load a legacy adapter')
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.url)
  vi.stubEnv('IH_NEO_PROTOCOL', 'messages')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-direct')
  const selected = await selectModel(load, { model: 'claude-sonnet-4-6' })
  const controller = new AbortController()
  const iterator = selected
    .stream({
      signal: controller.signal,
      systemPrompt: '',
      messages: [{ role: 'user', content: 'wait forever' }],
      tools: [],
    })
    [Symbol.asyncIterator]()
  const pending = iterator.next()
  await arrived.promise
  expect(peer.requests).toHaveLength(1)
  controller.abort(new Error('caller reason must not leak'))
  const failure = await pending.then(
    () => null,
    (error) => error,
  )
  expect(failure).toMatchObject({
    name: 'AbortError',
    code: 'ABORTED',
    message: 'anthropic request aborted by the caller',
  })
  expect(failure.cause).toBeUndefined()
  expect(JSON.stringify(failure)).not.toContain('caller reason')
  expect(load).not.toHaveBeenCalled()
})

test('direct Messages delivery failures are sanitized error events without a terminal end', async () => {
  const canary = 'SECRET_DELIVERY_CANARY'
  const peer = await messagesServer((_req, res, entry) => {
    const marker = JSON.stringify(entry.body?.messages ?? [])
    if (marker.includes('http-failure')) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: canary } }))
      return
    }
    if (marker.includes('truncated')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(
        `event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { usage: { input_tokens: 4 } } })}\n\n`,
      )
      res.write(
        `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } })}\n\n`,
      )
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`event: content_block_delta\ndata: {"type": "${canary}", broken}\n\n`)
  })
  onTestFinished(() => peer.close())
  const load = vi.fn(async () => {
    throw new Error('Direct Messages must not load a legacy adapter')
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.url)
  vi.stubEnv('IH_NEO_PROTOCOL', 'messages')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-direct')
  const selected = await selectModel(load, { model: 'claude-sonnet-4-6' })
  const send = (text) =>
    selected.stream({
      signal: new AbortController().signal,
      systemPrompt: '',
      messages: [{ role: 'user', content: text }],
      tools: [],
    })
  const httpFailure = await collect(send('http-failure'))
  expect(httpFailure).toHaveLength(1)
  expect(httpFailure[0]).toMatchObject({
    type: 'error',
    error: { code: 'SERVER', message: 'anthropic request failed: 500', httpStatus: 500 },
  })
  expect(JSON.stringify(httpFailure)).not.toContain(canary)
  const truncated = await collect(send('truncated'))
  expect(truncated.some((event) => event.type === 'text/chunk' && event.text === 'partial')).toBe(true)
  expect(truncated.at(-1)).toMatchObject({
    type: 'error',
    error: { code: 'TRANSPORT', message: 'Anthropic stream ended without message_stop' },
  })
  expect(truncated.some((event) => event.type === 'end')).toBe(false)
  const malformed = await collect(send('malformed'))
  expect(malformed).toHaveLength(1)
  expect(malformed[0]).toMatchObject({
    type: 'error',
    error: { name: 'SSEParseError', message: 'malformed SSE chunk' },
  })
  expect(JSON.stringify(malformed)).not.toContain(canary)
  expect(peer.requests).toHaveLength(3)
  expect(load).not.toHaveBeenCalled()
})
