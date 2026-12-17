import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { closeSystemFetch } from '@ih-neo/http-transport'
import { createGeminiClient, geminiModelsURL } from '@ih-neo/model-gemini'
import { ihTextModel } from '@ih-neo/ih-text-model'
import { openRuntime, runtimeEntries } from '../src/runtime-modules.mjs'
import { selectModel, modelDirectory } from '../src/model.mjs'
import { createLegacyModelClientBuilder } from '../src/legacy-model-bridge.mjs'
import { contextReference } from '../src/context-reference.mjs'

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

async function geminiServer(handler) {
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

function sendGemini(res, frames) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`)
  res.end()
}

const directFrames = [
  {
    candidates: [
      {
        index: 0,
        content: {
          role: 'model',
          parts: [{ text: 'Let me check.', thought: true, thoughtSignature: 'sig_thought' }],
        },
      },
    ],
  },
  {
    candidates: [
      {
        index: 0,
        content: {
          role: 'model',
          parts: [
            {
              functionCall: { id: 'call_read', name: 'read', args: { path: 'b.txt' } },
              thoughtSignature: 'sig_call',
            },
          ],
        },
      },
    ],
  },
  {
    candidates: [
      {
        index: 0,
        content: {
          role: 'model',
          parts: [{ text: 'Hello world', thoughtSignature: 'sig_text' }],
        },
      },
    ],
  },
  {
    candidates: [{ index: 0, finishReason: 'STOP' }],
    usageMetadata: {
      promptTokenCount: 120,
      cachedContentTokenCount: 30,
      candidatesTokenCount: 45,
      thoughtsTokenCount: 5,
      totalTokenCount: 170,
    },
  },
]

const profileFrames = [
  {
    candidates: [
      {
        index: 0,
        content: {
          role: 'model',
          parts: [{ text: 'step by step', thought: true, thoughtSignature: 'sig-p-thought' }],
        },
      },
    ],
  },
  {
    candidates: [
      {
        index: 0,
        content: {
          role: 'model',
          parts: [{ text: 'profile-neo-ok', thoughtSignature: 'sig-p-text' }],
        },
      },
    ],
    usageMetadata: {
      promptTokenCount: 200,
      cachedContentTokenCount: 50,
      candidatesTokenCount: 14,
      thoughtsTokenCount: 6,
      totalTokenCount: 220,
    },
  },
  { candidates: [{ index: 0, finishReason: 'STOP' }] },
]

function textFrames(text, usage) {
  return [
    { candidates: [{ index: 0, content: { role: 'model', parts: [{ text }] } }] },
    {
      candidates: [{ index: 0, finishReason: 'STOP' }],
      ...(usage ? { usageMetadata: usage } : {}),
    },
  ]
}

async function collect(stream) {
  const events = []
  for await (const event of stream) events.push(event)
  return events
}

const invalidContinuations = [
  [
    'accessor',
    (model = 'gemini-2.5-flash', providerId = 'route') => {
      const continuation = { kind: 'gemini', model, providerId, callSignatures: [] }
      Object.defineProperty(continuation, 'producerWitness', {
        enumerable: true,
        configurable: true,
        get: () => witness(),
      })
      return continuation
    },
  ],
  [
    'inherited',
    (model = 'gemini-2.5-flash', providerId = 'route') =>
      Object.assign(Object.create({ producerWitness: witness() }), {
        kind: 'gemini',
        model,
        providerId,
        callSignatures: [],
      }),
  ],
  [
    'non-enumerable',
    (model = 'gemini-2.5-flash', providerId = 'route') => {
      const continuation = { kind: 'gemini', model, providerId, callSignatures: [] }
      Object.defineProperty(continuation, 'producerWitness', {
        enumerable: false,
        configurable: true,
        writable: true,
        value: witness(),
      })
      return continuation
    },
  ],
  [
    'own-data',
    (model = 'gemini-2.5-flash', providerId = 'route') => ({
      kind: 'gemini',
      model,
      providerId,
      callSignatures: [],
      producerWitness: witness(),
    }),
  ],
]

function requestWithContinuation(continuation) {
  return {
    systemPrompt: 'S',
    tools: [],
    messages: [
      { role: 'user', content: 'q' },
      {
        role: 'assistant',
        content: 'history',
        providerContinuation: continuation,
      },
    ],
    signal: new AbortController().signal,
  }
}

function requestWithContinuationGetter(getterCalls, model = 'gemini-2.5-flash', providerId = 'route') {
  const continuation = { kind: 'gemini', model, providerId, callSignatures: [], textSignature: 'sig' }
  const message = { role: 'assistant', content: 'history' }
  Object.defineProperty(message, 'providerContinuation', {
    enumerable: true,
    configurable: true,
    get: () => {
      getterCalls.count += 1
      return continuation
    },
  })
  return {
    systemPrompt: 'S',
    tools: [],
    messages: [{ role: 'user', content: 'q' }, message],
    signal: new AbortController().signal,
  }
}

function requestWithTopLevelMessagesGetter(getterCalls) {
  const benign = [
    { role: 'user', content: 'q' },
    {
      role: 'assistant',
      content: 'history',
      providerContinuation: {
        kind: 'gemini',
        model: 'gemini-2.5-flash',
        providerId: 'route',
        callSignatures: [],
        textSignature: 'sig-benign',
      },
    },
  ]
  const malicious = [
    { role: 'user', content: 'q' },
    {
      role: 'assistant',
      content: 'history',
      providerContinuation: {
        kind: 'gemini',
        model: 'gemini-2.5-flash',
        providerId: 'route',
        callSignatures: [],
        producerWitness: witness(),
      },
    },
  ]
  const request = { systemPrompt: 'S', tools: [], signal: new AbortController().signal }
  Object.defineProperty(request, 'messages', {
    enumerable: true,
    configurable: true,
    get: () => {
      getterCalls.count += 1
      return getterCalls.count === 1 ? benign : malicious
    },
  })
  return request
}

function resetReferenceRequest() {
  return {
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
  }
}

test('runtimeEntries is empty and runtime.load rejects retired llm-gemini and llm-openai even though the gateway fixture still stores them', async () => {
  expect(runtimeEntries).toEqual([])
  expect(runtimeEntries).not.toContain('llm-gemini')
  expect(runtimeEntries).not.toContain('llm-bedrock')
  expect(runtimeEntries).not.toContain('llm-openai')
  const requested = []
  const injected = await openRuntime({
    load: async (id) => {
      requested.push(id)
      return { marker: id }
    },
  })
  onTestFinished(() => injected.close())
  await expect(injected('llm-gemini')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
  expect(requested).toEqual([])
  await expect(injected('llm-openai')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
  expect(requested).toEqual([])
  if (process.env.IH_AUDIT_GATEWAY) {
    const gatewayLoad = await openRuntime(process.env.IH_AUDIT_GATEWAY)
    onTestFinished(() => gatewayLoad.close())
    await expect(gatewayLoad('llm-gemini')).rejects.toMatchObject({
      code: 'RUNTIME_ENTRY_UNQUALIFIED',
    })
    await expect(gatewayLoad('llm-openai')).rejects.toMatchObject({
      code: 'RUNTIME_ENTRY_UNQUALIFIED',
    })
  }
})

test('direct Gemini resolves through the Neo adapter and host systemFetch, streaming thinking, tools, usage and native replay', async () => {
  const peer = await geminiServer((_req, res) => {
    if (peer.requests.length === 1) sendGemini(res, directFrames)
    else
      sendGemini(
        res,
        textFrames('follow-up-ok', {
          promptTokenCount: 210,
          cachedContentTokenCount: 40,
          candidatesTokenCount: 8,
          totalTokenCount: 218,
        }),
      )
  })
  onTestFinished(() => peer.close())
  const load = vi.fn(async (entry) => {
    throw new Error('Legacy runtime entry must not be loaded for direct Gemini: ' + entry)
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.url)
  vi.stubEnv('IH_NEO_PROTOCOL', 'gemini')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-direct')
  vi.stubEnv('IH_NEO_PROMPT_CACHE', 'automatic')
  vi.stubEnv('IH_NEO_IMAGE_INPUT', '1')
  const selected = await selectModel(load, {
    model: 'gemini-2.5-flash',
    maxOutputTokens: 64,
    reasoningEffort: 'high',
  })
  expect(selected.protocol).toBe('gemini')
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
  })
  expect(prepared.validation).toMatchObject({
    version: 1,
    route: 'gemini',
    contract: 'gemini-v1',
    coverage: 'final-protocol',
  })
  expect(prepared.measurement.input.protocol).toBe('gemini')
  expect(prepared.measurement.input.modelId).toBe('gemini-2.5-flash')
  expect(prepared.measurement.output).toMatchObject({ effectiveCap: 64, configuredCap: 64 })
  const events = await collect(prepared.stream())
  expect(events.filter((event) => event.type === 'reasoning').map((event) => event.text).join('')).toBe(
    'Let me check.',
  )
  expect(events.find((event) => event.type === 'tool_call')?.call).toEqual({
    id: 'call_read',
    name: 'read',
    args: { path: 'b.txt' },
  })
  expect(events.filter((event) => event.type === 'text/chunk').map((event) => event.text).join('')).toBe(
    'Hello world',
  )
  expect(events.find((event) => event.type === 'usage')?.usage).toMatchObject({
    inputTokens: 120,
    cacheReadTokens: 30,
    outputTokens: 50,
    inputTokenSemantics: 'includes-cache',
  })
  const end = events.at(-1)
  expect(end).toMatchObject({
    type: 'end',
    providerContinuation: {
      kind: 'gemini',
      model: 'gemini-2.5-flash',
      providerId: expect.stringMatching(/^neo-/),
      callSignatures: ['sig_call'],
      thoughtParts: [{ text: 'Let me check.', thoughtSignature: 'sig_thought' }],
      textSignature: 'sig_text',
      partOrder: [
        { kind: 'reasoning', index: 0 },
        { kind: 'tool', index: 0 },
        { kind: 'text', text: 'Hello world', thoughtSignature: 'sig_text' },
      ],
      callBindings: [{ id: 'call_read', name: 'read', argsJson: '{"path":"b.txt"}' }],
    },
  })
  expect(load).not.toHaveBeenCalled()
  expect(peer.requests).toHaveLength(1)
  const [request] = peer.requests
  expect(request.method).toBe('POST')
  expect(request.url).toBe('/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse')
  expect(request.headers['x-goog-api-key']).toBe('synthetic-direct')
  expect(request.headers['content-type']).toBe('application/json')
  expect(request.headers.authorization).toBeUndefined()
  expect(request.body).toMatchObject({
    systemInstruction: { parts: [{ text: 'direct system' }] },
    tools: [
      {
        functionDeclarations: [
          {
            name: 'read',
            description: 'Read file',
            parameters: { type: 'object', properties: { path: { type: 'string' } } },
          },
        ],
      },
    ],
    generationConfig: {
      thinkingConfig: { thinkingBudget: 16384, includeThoughts: true },
      maxOutputTokens: 64,
    },
  })
  expect(request.body.contents).toEqual([
    {
      role: 'user',
      parts: [
        { text: 'look' },
        { inlineData: { mimeType: 'image/png', data: pngBase64 } },
      ],
    },
  ])
  expect(request.body).not.toHaveProperty('cachedContent')
  expect(request.body).not.toHaveProperty('model')

  // Native replay: the continuation from the first response is sent back as signed parts.
  const second = await selected.prepare({
    signal: new AbortController().signal,
    systemPrompt: 'direct system',
    messages: [
      { role: 'user', content: 'look' },
      {
        role: 'assistant',
        content: 'Hello world',
        toolCalls: [{ id: 'call_read', name: 'read', args: { path: 'b.txt' } }],
        providerContinuation: end.providerContinuation,
      },
      { role: 'tool', toolCallId: 'call_read', content: '{"content":"file data"}' },
      { role: 'user', content: 'follow up' },
    ],
    tools: [readTool],
  })
  expect(second.validation).toMatchObject({
    route: 'gemini',
    contract: 'gemini-v1',
    native: 'preserved',
  })
  const secondEvents = await collect(second.stream())
  expect(secondEvents.find((event) => event.type === 'text/chunk')?.text).toBe('follow-up-ok')
  expect(peer.requests).toHaveLength(2)
  expect(peer.requests[1].body.contents).toEqual([
    { role: 'user', parts: [{ text: 'look' }] },
    {
      role: 'model',
      parts: [
        { text: 'Let me check.', thought: true, thoughtSignature: 'sig_thought' },
        {
          functionCall: { id: 'call_read', name: 'read', args: { path: 'b.txt' } },
          thoughtSignature: 'sig_call',
        },
        { text: 'Hello world', thoughtSignature: 'sig_text' },
      ],
    },
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            id: 'call_read',
            name: 'read',
            response: { content: 'file data' },
          },
        },
      ],
    },
    { role: 'user', parts: [{ text: 'follow up' }] },
  ])
  expect(load).not.toHaveBeenCalled()
})

test('direct protocol names keep order and default chat, and modelDirectory launch keeps gemini reasoning controls', async () => {
  const load = vi.fn(async (entry) => {
    throw new Error('Unexpected legacy load: ' + entry)
  })
  vi.stubEnv('IH_NEO_PROTOCOL', 'bogus')
  vi.stubEnv('IH_NEO_BASE_URL', 'https://fixture.invalid')
  await expect(selectModel(load, { model: 'fixture' })).rejects.toMatchObject({
    code: 'INVALID_PROTOCOL',
    publicMessage: 'Choose one of: chat, responses, messages, gemini, bedrock.',
  })
  const scratch = await mkdtemp(path.join(tmpdir(), 'neo-gemini-directory-'))
  onTestFinished(() => rm(scratch, { recursive: true, force: true }))
  const config = path.join(scratch, 'config')
  await mkdir(config)
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_PROTOCOL', 'gemini')
  const { choices } = await modelDirectory(load, { profile: null, model: 'gemini-2.5-flash' })
  expect(choices).toEqual([
    expect.objectContaining({
      profile: null,
      model: 'gemini-2.5-flash',
      protocol: 'gemini',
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

test('gemini profiles use Neo with mapped settings and host fetch, then replay native thinking through profile runtime wrappers', async () => {
  const peer = await geminiServer((_req, res) => {
    if (peer.requests.length === 1) sendGemini(res, profileFrames)
    else
      sendGemini(
        res,
        textFrames('follow-up-ok', {
          promptTokenCount: 210,
          cachedContentTokenCount: 40,
          candidatesTokenCount: 8,
          totalTokenCount: 218,
        }),
      )
  })
  onTestFinished(() => peer.close())
  const scratch = await mkdtemp(path.join(tmpdir(), 'neo-gemini-profile-'))
  onTestFinished(() => rm(scratch, { recursive: true, force: true }))
  const config = path.join(scratch, 'config')
  await mkdir(config)
  await writeFile(
    path.join(config, 'settings.json'),
    JSON.stringify({
      llm: {
        providers: {
          'neo-gemini-profile': {
            displayName: 'Neo Gemini Profile',
            protocol: 'gemini',
            baseURL: peer.url,
            apiKeyEnv: 'NEO_GEMINI_PROOF_KEY',
            models: [
              { id: 'gemini-2.5-flash', name: 'Profile Gemini', inputModalities: ['text', 'image'] },
            ],
            maxTokensField: 'max_completion_tokens',
            usageInStream: false,
            headers: { 'x-profile-header': 'yes', 'x-goog-api-key': 'must-not-override' },
            promptCache: { mode: 'automatic' },
          },
        },
        defaultModel: { provider: 'neo-gemini-profile', model: 'gemini-2.5-flash' },
      },
    }),
  )
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('NEO_GEMINI_PROOF_KEY', 'synthetic-profile')
  const load = vi.fn(async (entry) => {
    throw new Error('Legacy runtime entry must not be loaded for profile Gemini: ' + entry)
  })
  const selected = await selectModel(load, {
    profile: 'neo-gemini-profile',
    model: 'gemini-2.5-flash',
    maxOutputTokens: 88,
    reasoningEffort: 'high',
  })
  expect(selected.protocol).toBe('gemini')
  expect(load).not.toHaveBeenCalled()
  const signal = new AbortController().signal
  const first = await selected.prepare({
    signal,
    systemPrompt: 'profile system',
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
  })
  expect(first.validation).toMatchObject({
    version: 1,
    route: 'gemini',
    contract: 'gemini-v1',
    coverage: 'final-protocol',
  })
  expect(first.measurement.input).toMatchObject({
    protocol: 'gemini',
    providerId: 'neo-gemini-profile',
    modelId: 'gemini-2.5-flash',
  })
  expect(first.measurement.output).toMatchObject({ effectiveCap: 88, configuredCap: 88 })
  const events = await collect(first.stream())
  expect(events.filter((event) => event.type === 'reasoning').map((event) => event.text).join('')).toBe(
    'step by step',
  )
  expect(events.find((event) => event.type === 'text/chunk')?.text).toBe('profile-neo-ok')
  expect(
    events.find((event) => event.type === 'usage' && event.usage.inputTokens !== undefined)?.usage,
  ).toMatchObject({
    inputTokens: 200,
    cacheReadTokens: 50,
    outputTokens: 20,
    inputTokenSemantics: 'includes-cache',
  })
  const end = events.at(-1)
  expect(end).toMatchObject({
    type: 'end',
    providerContinuation: {
      kind: 'gemini',
      model: 'gemini-2.5-flash',
      providerId: 'neo-gemini-profile',
      callSignatures: [],
      thoughtParts: [{ text: 'step by step', thoughtSignature: 'sig-p-thought' }],
      textSignature: 'sig-p-text',
    },
  })
  expect(load).not.toHaveBeenCalled()
  expect(peer.requests).toHaveLength(1)
  const [request] = peer.requests
  expect(request.url).toBe('/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse')
  expect(request.headers['x-goog-api-key']).toBe('synthetic-profile')
  expect(request.headers['x-profile-header']).toBe('yes')
  expect(request.headers['content-type']).toBe('application/json')
  expect(request.headers.authorization).toBeUndefined()
  expect(request.body).toMatchObject({
    systemInstruction: { parts: [{ text: 'profile system' }] },
    tools: [
      {
        functionDeclarations: [
          {
            name: 'read',
            description: 'Read file',
            parameters: { type: 'object', properties: { path: { type: 'string' } } },
          },
        ],
      },
    ],
    generationConfig: {
      thinkingConfig: { thinkingBudget: 16384, includeThoughts: true },
      maxOutputTokens: 88,
    },
  })
  expect(request.body.contents).toEqual([
    {
      role: 'user',
      parts: [
        { text: 'look' },
        { inlineData: { mimeType: 'image/png', data: pngBase64 } },
      ],
    },
  ])
  expect(request.body).not.toHaveProperty('max_completion_tokens')
  expect(request.body).not.toHaveProperty('stream_options')
  expect(request.body).not.toHaveProperty('cachedContent')
  expect(request.body).not.toHaveProperty('prompt_cache_key')

  const second = await selected.prepare({
    signal,
    systemPrompt: 'profile system',
    messages: [
      { role: 'user', content: 'profile hello' },
      {
        role: 'assistant',
        content: 'profile-neo-ok',
        providerContinuation: end.providerContinuation,
      },
      { role: 'user', content: 'follow up' },
    ],
    tools: [],
  })
  expect(second.validation).toMatchObject({
    route: 'gemini',
    contract: 'gemini-v1',
    native: 'preserved',
  })
  const secondEvents = await collect(second.stream())
  expect(secondEvents.find((event) => event.type === 'text/chunk')?.text).toBe('follow-up-ok')
  expect(peer.requests).toHaveLength(2)
  expect(peer.requests[1].body.contents).toEqual([
    { role: 'user', parts: [{ text: 'profile hello' }] },
    {
      role: 'model',
      parts: [
        { text: 'step by step', thought: true, thoughtSignature: 'sig-p-thought' },
        { text: 'profile-neo-ok', thoughtSignature: 'sig-p-text' },
      ],
    },
    { role: 'user', parts: [{ text: 'follow up' }] },
  ])
  expect(load).not.toHaveBeenCalled()
})

test('gemini profile builder maps only GeminiConfig fields, removes cachedContent when promptCache is off, and retries outside the Neo adapter', async () => {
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
      return new Response(JSON.stringify({ error: { message: 'busy', status: 'INTERNAL' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    return new Response(
      textFrames('after-retry', {
        promptTokenCount: 12,
        candidatesTokenCount: 3,
        totalTokenCount: 15,
      })
        .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
        .join(''),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
  }
  const build = createLegacyModelClientBuilder(
    async (entry) => {
      loads.push(entry)
      throw new Error('Gemini must not load a legacy adapter: ' + entry)
    },
    { fetch },
  )
  const client = build(
    {
      name: 'route',
      displayName: 'Route',
      protocol: 'gemini',
      baseUrl: 'https://gateway.example.test',
      apiKey: 'synthetic',
      executionIdentity: identity,
      inputModalities: ['text', 'image'],
      promptCache: { mode: 'off' },
      headers: { 'x-fixture': 'yes', 'x-goog-api-key': 'must-not-override' },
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
    'gemini-2.5-flash',
    { temperature: 0.2, cachedContent: 'cachedContents/manual' },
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
    route: 'gemini',
    contract: 'gemini-v1',
    coverage: 'final-protocol',
  })
  expect(prepared.measurement.input).toMatchObject({
    protocol: 'gemini',
    modelId: 'gemini-2.5-flash',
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
  expect(events.find((event) => event.type === 'text/chunk')?.text).toBe('after-retry')
  expect(events.filter((event) => event.type !== 'activity').at(-1)).toEqual({ type: 'end' })
  const [call] = calls
  expect(call.url).toBe(
    'https://gateway.example.test/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
  )
  expect(call.init.redirect).toBe('error')
  expect(call.headers.get('x-goog-api-key')).toBe('synthetic')
  expect(call.headers.get('content-type')).toBe('application/json')
  expect(call.headers.get('x-fixture')).toBe('yes')
  expect(call.headers.get('authorization')).toBeNull()
  expect(call.body).toMatchObject({
    temperature: 0.2,
    systemInstruction: { parts: [{ text: 'system' }] },
    tools: [
      {
        functionDeclarations: [
          {
            name: 'read',
            description: 'Read file',
            parameters: { type: 'object', properties: { path: { type: 'string' } } },
          },
        ],
      },
    ],
    generationConfig: {
      thinkingConfig: { thinkingBudget: 16384, includeThoughts: true },
      maxOutputTokens: 2048,
    },
  })
  expect(call.body.contents).toEqual([
    {
      role: 'user',
      parts: [
        { text: 'hello' },
        { inlineData: { mimeType: 'image/png', data: pngBase64 } },
      ],
    },
  ])
  expect(call.body).not.toHaveProperty('cachedContent')
  expect(call.body).not.toHaveProperty('max_completion_tokens')
  expect(call.body).not.toHaveProperty('stream_options')
  expect(call.body).not.toHaveProperty('prompt_cache_key')
})

test('profile runtime wrappers reject invalid native Gemini witnesses and stateful getters before host fetch', async () => {
  const peer = await geminiServer((_req, res) => sendGemini(res, textFrames('must-not-run')))
  onTestFinished(() => peer.close())
  const scratch = await mkdtemp(path.join(tmpdir(), 'neo-gemini-invalid-profile-'))
  onTestFinished(() => rm(scratch, { recursive: true, force: true }))
  const config = path.join(scratch, 'config')
  await mkdir(config)
  await writeFile(
    path.join(config, 'settings.json'),
    JSON.stringify({
      llm: {
        providers: {
          'neo-gemini-invalid': {
            displayName: 'Invalid Witness Route',
            protocol: 'gemini',
            baseURL: peer.url,
            apiKeyEnv: 'NEO_GEMINI_INVALID_KEY',
            models: [{ id: 'gemini-2.5-flash' }],
          },
        },
        defaultModel: { provider: 'neo-gemini-invalid', model: 'gemini-2.5-flash' },
      },
    }),
  )
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('NEO_GEMINI_INVALID_KEY', 'synthetic-profile')
  const load = vi.fn(async (entry) => {
    throw new Error('Legacy runtime entry must not be loaded for profile Gemini: ' + entry)
  })
  const selected = await selectModel(load, {
    profile: 'neo-gemini-invalid',
    model: 'gemini-2.5-flash',
  })
  expect(selected.protocol).toBe('gemini')
  const getterCalls = { count: 0 }
  const cases = [
    ...invalidContinuations.map(([name, make]) => [
      name,
      () => requestWithContinuation(make('gemini-2.5-flash', 'neo-gemini-invalid')),
    ]),
    [
      'message-provider-continuation-getter',
      () => requestWithContinuationGetter(getterCalls, 'gemini-2.5-flash', 'neo-gemini-invalid'),
    ],
    ['request-messages-getter', () => requestWithTopLevelMessagesGetter(getterCalls)],
  ]
  for (const [_name, makeRequest] of cases) {
    const failure = await selected.prepare(makeRequest()).then(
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
          route: 'gemini',
          contract: 'gemini-v1',
          status: 'invalid',
          native: 'incompatible',
        },
      },
    })
    const events = await collect(selected.stream(makeRequest()))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'error',
      error: { code: 'INVALID_ARGUMENT', message: 'Model request rejected locally: native-replay' },
    })
  }
  expect(getterCalls.count).toBe(0)
  expect(peer.requests).toHaveLength(0)
  expect(load).not.toHaveBeenCalled()
})

test('direct Gemini rejects invalid native witnesses and stateful getters before host fetch', async () => {
  const peer = await geminiServer((_req, res) => sendGemini(res, textFrames('must-not-run')))
  onTestFinished(() => peer.close())
  const load = vi.fn(async (entry) => {
    throw new Error('Direct Gemini must not load a legacy adapter: ' + entry)
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.url)
  vi.stubEnv('IH_NEO_PROTOCOL', 'gemini')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-direct')
  const selected = await selectModel(load, { model: 'gemini-2.5-flash' })
  const getterCalls = { count: 0 }
  const cases = [
    ...invalidContinuations.map(([name, make]) => [name, () => requestWithContinuation(make())]),
    ['message-provider-continuation-getter', () => requestWithContinuationGetter(getterCalls)],
    ['request-messages-getter', () => requestWithTopLevelMessagesGetter(getterCalls)],
  ]
  for (const [_name, makeRequest] of cases) {
    const failure = await selected.prepare(makeRequest()).then(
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
          route: 'gemini',
          contract: 'gemini-v1',
          status: 'invalid',
          native: 'incompatible',
        },
      },
    })
    const events = await collect(selected.stream(makeRequest()))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'error',
      error: { code: 'INVALID_ARGUMENT', message: 'Model request rejected locally: native-replay' },
    })
  }
  expect(getterCalls.count).toBe(0)
  expect(peer.requests).toHaveLength(0)
  expect(load).not.toHaveBeenCalled()
})

test('production wait and retry wrappers reject invalid native Gemini witnesses before snapshotting or fetching', async () => {
  const fetch = vi.fn(async () => {
    throw new Error('fetch must not be called for a rejected native witness')
  })
  const client = createLegacyModelClientBuilder(
    async (entry) => {
      throw new Error('Gemini must not load a legacy adapter: ' + entry)
    },
    { fetch },
  )(
    {
      name: 'route',
      displayName: 'Route',
      protocol: 'gemini',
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
    'gemini-2.5-flash',
  )
  expect(Object.getOwnPropertyDescriptor(client, 'validateBeforeSnapshot')).toMatchObject({
    enumerable: false,
    configurable: false,
    writable: false,
  })
  const getterCalls = { count: 0 }
  const cases = [
    ...invalidContinuations.map(([name, make]) => [name, () => requestWithContinuation(make())]),
    ['message-provider-continuation-getter', () => requestWithContinuationGetter(getterCalls)],
    ['request-messages-getter', () => requestWithTopLevelMessagesGetter(getterCalls)],
  ]
  for (const [_name, makeRequest] of cases) {
    const failure = await client.prepare(makeRequest()).then(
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
          route: 'gemini',
          contract: 'gemini-v1',
          status: 'invalid',
          native: 'incompatible',
        },
      },
    })
    const events = await collect(client.stream(makeRequest()))
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      type: 'error',
      error: { code: 'INVALID_ARGUMENT', message: 'Model request rejected locally: native-replay' },
    })
  }
  expect(getterCalls.count).toBe(0)
  expect(fetch).not.toHaveBeenCalled()
})

test('plain native Gemini continuation survives production wait and retry wrappers and preserves thinking replay', async () => {
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url: String(url), body: JSON.parse(init.body) })
    return new Response(
      textFrames('Done.')
        .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
        .join(''),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
  }
  const client = createLegacyModelClientBuilder(
    async (entry) => {
      throw new Error('Gemini must not load a legacy adapter: ' + entry)
    },
    { fetch },
  )(
    {
      name: 'route',
      displayName: 'Route',
      protocol: 'gemini',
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
    'gemini-2.5-flash',
  )
  const prepared = await client.prepare({
    systemPrompt: 'S',
    tools: [],
    messages: [
      { role: 'user', content: 'q' },
      {
        role: 'assistant',
        content: 'history',
        providerContinuation: {
          kind: 'gemini',
          model: 'gemini-2.5-flash',
          providerId: 'route',
          callSignatures: [],
          thoughtParts: [{ text: 'plan', thoughtSignature: 'sig-plan' }],
          textSignature: 'sig-history',
        },
      },
      { role: 'user', content: 'next' },
    ],
    signal: new AbortController().signal,
  })
  expect(prepared.validation).toMatchObject({
    route: 'gemini',
    contract: 'gemini-v1',
    native: 'preserved',
  })
  const events = await collect(prepared.stream())
  expect(events.find((event) => event.type === 'text/chunk')?.text).toBe('Done.')
  expect(events.at(-1)).toEqual({ type: 'end' })
  expect(calls).toHaveLength(1)
  expect(calls[0].url).toBe(
    'https://gateway.example.test/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
  )
  expect(calls[0].body.contents).toEqual([
    { role: 'user', parts: [{ text: 'q' }] },
    {
      role: 'model',
      parts: [
        { text: 'plan', thought: true, thoughtSignature: 'sig-plan' },
        { text: 'history', thoughtSignature: 'sig-history' },
      ],
    },
    { role: 'user', parts: [{ text: 'next' }] },
  ])
})

test('context-reference Gemini encoder matches the direct Neo client URL and body without sending', async () => {
  const issue = vi.fn(() => {
    throw Error('The reference has no right to send')
  })
  const blocked = vi.fn(() => {
    throw Error('The reference must not fetch')
  })
  vi.stubGlobal('fetch', blocked)
  const load = vi.fn(async (id) => {
    throw Error('context-reference must not load a legacy adapter: ' + id)
  })
  expect(geminiModelsURL()).toBe('https://generativelanguage.googleapis.com/v1beta/models')
  expect(geminiModelsURL('https://generativelanguage.googleapis.com')).toBe(
    'https://generativelanguage.googleapis.com/v1beta/models',
  )
  expect(geminiModelsURL('https://generativelanguage.googleapis.com/v1beta')).toBe(
    'https://generativelanguage.googleapis.com/v1beta/models',
  )
  expect(geminiModelsURL('https://generativelanguage.googleapis.com/v1beta/')).toBe(
    'https://generativelanguage.googleapis.com/v1beta/models',
  )
  const proof = contextReference(load, 'gemini', 'gemini-2.5-flash', 500, 'off')
  const signal = new AbortController().signal
  const wire = {
    signal,
    systemPrompt: 'S',
    messages: [{ role: 'user', content: 'original' }],
    tools: [],
    previous_response_id: 'unrelated',
    options: { cachedContent: 'unrelated' },
    onTransportIssue: issue,
  }
  const result = await proof(wire)
  expect(issue).not.toHaveBeenCalled()
  expect(blocked).not.toHaveBeenCalled()
  expect(load).not.toHaveBeenCalled()
  const sent = []
  const reference = createGeminiClient({
    model: 'gemini-2.5-flash',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: '',
    promptCache: { mode: 'off' },
    fetch: async (url, init) => {
      sent.push({ url: String(url), method: init.method, headers: init.headers, body: JSON.parse(init.body) })
      return new Response(
        textFrames('ok')
          .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
          .join(''),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    },
  })
  const prepared = await reference.prepare({
    systemPrompt: 'S',
    messages: [{ role: 'user', content: 'original' }],
    tools: [],
    signal,
    maxOutputTokens: 500,
    promptCache: { mode: 'off' },
  })
  expect(result).toEqual({ measurement: prepared.measurement, validation: prepared.validation })
  expect(result.validation).toMatchObject({ route: 'gemini', contract: 'gemini-v1' })
  await collect(prepared.stream())
  expect(sent).toHaveLength(1)
  expect(sent[0].url).toBe(
    'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
  )
  expect(sent[0].method).toBe('POST')
  expect(sent[0].headers).toEqual({ 'Content-Type': 'application/json', 'x-goog-api-key': '' })
  expect(sent[0].body).toEqual({
    contents: [{ role: 'user', parts: [{ text: 'original' }] }],
    systemInstruction: { parts: [{ text: 'S' }] },
    generationConfig: { maxOutputTokens: 500 },
  })
  expect(blocked).not.toHaveBeenCalled()
  expect(load).not.toHaveBeenCalled()
})

test('direct Gemini context reset reference matches the primary packet for non-default effort and output budget', async () => {
  const peer = await geminiServer((_req, res) => sendGemini(res, textFrames('must-not-run')))
  onTestFinished(() => peer.close())
  const load = vi.fn(async (entry) => {
    throw new Error('Direct Gemini must not load a legacy adapter: ' + entry)
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.url)
  vi.stubEnv('IH_NEO_PROTOCOL', 'gemini')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-direct')
  const selected = await selectModel(load, {
    model: 'gemini-2.5-flash',
    maxOutputTokens: 512,
    reasoningEffort: 'high',
  })
  expect(selected.activeContextReset).toBe('stateless')
  expect(typeof selected.prepareActiveContextReference).toBe('function')
  const primary = await selected.prepare(resetReferenceRequest())
  expect(primary.validation).toMatchObject({
    route: 'gemini',
    contract: 'gemini-v1',
    status: 'partial',
  })
  expect(primary.validation.gaps).toContain('protocol-contract-unavailable')
  expect(primary.measurement.output).toMatchObject({
    effectiveCap: 512,
    configuredCap: 512,
    reasoningBudget: 16384,
  })
  const model = ihTextModel(selected, 'fixture system')
  const prepared = await model.prepare(resetReferenceRequest())
  expect(prepared.measurement).toMatchObject({
    coverage: 'complete',
    effectiveOutputCap: 512,
  })
  expect(prepared.measurement.bodyBytes).toBeGreaterThan(0)
  expect(peer.requests).toHaveLength(0)
  expect(load).not.toHaveBeenCalled()
})

test('profile Gemini context reset reference matches the primary packet for non-default effort and output budget', async () => {
  const peer = await geminiServer((_req, res) => sendGemini(res, textFrames('must-not-run')))
  onTestFinished(() => peer.close())
  const scratch = await mkdtemp(path.join(tmpdir(), 'neo-gemini-reset-profile-'))
  onTestFinished(() => rm(scratch, { recursive: true, force: true }))
  const config = path.join(scratch, 'config')
  await mkdir(config)
  await writeFile(
    path.join(config, 'settings.json'),
    JSON.stringify({
      llm: {
        providers: {
          'neo-gemini-reset': {
            displayName: 'Neo Gemini Reset',
            protocol: 'gemini',
            baseURL: peer.url,
            apiKeyEnv: 'NEO_GEMINI_RESET_KEY',
            models: [{ id: 'gemini-2.5-flash', name: 'Profile Gemini' }],
          },
        },
        defaultModel: { provider: 'neo-gemini-reset', model: 'gemini-2.5-flash' },
      },
    }),
  )
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('NEO_GEMINI_RESET_KEY', 'synthetic-profile')
  const load = vi.fn(async (entry) => {
    throw new Error('Profile Gemini must not load a legacy adapter: ' + entry)
  })
  const selected = await selectModel(load, {
    profile: 'neo-gemini-reset',
    model: 'gemini-2.5-flash',
    maxOutputTokens: 512,
    reasoningEffort: 'high',
  })
  expect(selected.protocol).toBe('gemini')
  expect(selected.activeContextReset).toBe('stateless')
  expect(typeof selected.prepareActiveContextReference).toBe('function')
  const primary = await selected.prepare(resetReferenceRequest())
  expect(primary.validation).toMatchObject({
    route: 'gemini',
    contract: 'gemini-v1',
    status: 'partial',
  })
  expect(primary.validation.gaps).toContain('protocol-contract-unavailable')
  expect(primary.measurement.output).toMatchObject({
    effectiveCap: 512,
    configuredCap: 512,
    reasoningBudget: 16384,
  })
  const model = ihTextModel(selected, 'fixture system')
  const prepared = await model.prepare(resetReferenceRequest())
  expect(prepared.measurement).toMatchObject({
    coverage: 'complete',
    effectiveOutputCap: 512,
  })
  expect(prepared.measurement.bodyBytes).toBeGreaterThan(0)
  expect(peer.requests).toHaveLength(0)
  expect(load).not.toHaveBeenCalled()
})

test('direct Gemini caller abort cancels the host fetch through the Neo adapter without leaking the reason', async () => {
  const arrived = Promise.withResolvers()
  const peer = await geminiServer(async (_req, res) => {
    arrived.resolve()
    await new Promise((resolve) => res.once('close', resolve))
  })
  onTestFinished(() => peer.close())
  const load = vi.fn(async () => {
    throw new Error('Direct Gemini must not load a legacy adapter')
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.url)
  vi.stubEnv('IH_NEO_PROTOCOL', 'gemini')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-direct')
  const selected = await selectModel(load, { model: 'gemini-2.5-flash' })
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
    message: 'gemini request aborted by the caller',
  })
  expect(failure.cause).toBeUndefined()
  expect(JSON.stringify(failure)).not.toContain('caller reason')
  expect(load).not.toHaveBeenCalled()
})

test('direct Gemini delivery failures are sanitized error events without a terminal end', async () => {
  const canary = 'SECRET_DELIVERY_CANARY'
  const peer = await geminiServer((_req, res, entry) => {
    const marker = JSON.stringify(entry.body?.contents ?? [])
    if (marker.includes('http-failure')) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 500, status: 'INTERNAL', message: canary } }))
      return
    }
    if (marker.includes('inline-error')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(`data: ${JSON.stringify({ error: { code: 500, status: 'INTERNAL', message: canary } })}\n\n`)
      return
    }
    if (marker.includes('truncated')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(
        `data: ${JSON.stringify({
          candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'partial' }] } }],
        })}\n\n`,
      )
      res.end()
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: {"type": "${canary}", broken}\n\n`)
  })
  onTestFinished(() => peer.close())
  const load = vi.fn(async () => {
    throw new Error('Direct Gemini must not load a legacy adapter')
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.url)
  vi.stubEnv('IH_NEO_PROTOCOL', 'gemini')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-direct')
  const selected = await selectModel(load, { model: 'gemini-2.5-flash' })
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
    error: { code: 'SERVER', message: 'gemini request failed: 500', httpStatus: 500 },
  })
  expect(JSON.stringify(httpFailure)).not.toContain(canary)
  const inlineError = await collect(send('inline-error'))
  expect(inlineError).toHaveLength(1)
  expect(inlineError[0]).toMatchObject({
    type: 'error',
    error: { code: 'SERVER', message: 'Model service failed.' },
  })
  expect(JSON.stringify(inlineError)).not.toContain(canary)
  const truncated = await collect(send('truncated'))
  expect(truncated.some((event) => event.type === 'text/chunk' && event.text === 'partial')).toBe(true)
  expect(truncated.at(-1)).toMatchObject({
    type: 'error',
    error: { code: 'TRANSPORT', message: 'Gemini stream ended without a finishReason' },
  })
  expect(truncated.some((event) => event.type === 'end')).toBe(false)
  const malformed = await collect(send('malformed'))
  expect(malformed).toHaveLength(1)
  expect(malformed[0]).toMatchObject({
    type: 'error',
    error: { name: 'SSEParseError', message: 'malformed SSE chunk' },
  })
  expect(JSON.stringify(malformed)).not.toContain(canary)
  expect(peer.requests).toHaveLength(4)
  expect(load).not.toHaveBeenCalled()
})
