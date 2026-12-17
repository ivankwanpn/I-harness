import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { closeSystemFetch } from '@ih-neo/http-transport'
import { openRuntime, protocolAdapters, runtimeEntries } from '../src/runtime-modules.mjs'
import { selectModel, modelDirectory } from '../src/model.mjs'
import { createLegacyModelClientBuilder } from '../src/legacy-model-bridge.mjs'
import { contextReference } from '../src/context-reference.mjs'
import { subscriptionProfile } from '../src/subscription-route.mjs'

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

async function responsesServer(handler) {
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

function sendResponses(res, frames, headers = {}) {
  res.writeHead(200, { 'content-type': 'text/event-stream', ...headers })
  for (const frame of frames) res.write(`data: ${JSON.stringify(frame)}\n\n`)
  res.end()
}

function richFrames({
  text = 'Hello world',
  reasoning = 'Let me check.',
  tool = { id: 'call_read', name: 'read', args: { path: 'b.txt' } },
  usage = {
    input_tokens: 120,
    input_tokens_details: { cached_tokens: 30, cache_write_tokens: 10 },
    output_tokens: 12,
  },
} = {}) {
  const output = []
  const frames = []
  let index = 0
  if (reasoning) {
    frames.push({
      type: 'response.output_item.added',
      output_index: index,
      item: { id: 'rs_1', type: 'reasoning', summary: [] },
    })
    frames.push({
      type: 'response.reasoning_summary_text.delta',
      item_id: 'rs_1',
      summary_index: 0,
      delta: reasoning,
    })
    frames.push({
      type: 'response.output_item.done',
      output_index: index,
      item: {
        id: 'rs_1',
        type: 'reasoning',
        summary: [{ type: 'summary_text', text: reasoning }],
        encrypted_content: 'enc-rich-1',
        status: 'completed',
      },
    })
    output.push({
      id: 'rs_1',
      type: 'reasoning',
      summary: [{ type: 'summary_text', text: reasoning }],
      encrypted_content: 'enc-rich-1',
      status: 'completed',
    })
    index++
  }
  if (tool) {
    const argsJson = JSON.stringify(tool.args)
    frames.push({
      type: 'response.output_item.added',
      output_index: index,
      item: {
        id: 'fc_1',
        type: 'function_call',
        call_id: tool.id,
        name: tool.name,
        arguments: '',
        status: 'in_progress',
      },
    })
    frames.push({
      type: 'response.function_call_arguments.delta',
      item_id: 'fc_1',
      output_index: index,
      delta: argsJson.slice(0, 5),
    })
    frames.push({
      type: 'response.function_call_arguments.delta',
      item_id: 'fc_1',
      output_index: index,
      delta: argsJson.slice(5),
    })
    frames.push({
      type: 'response.function_call_arguments.done',
      item_id: 'fc_1',
      output_index: index,
      name: tool.name,
      arguments: argsJson,
    })
    frames.push({
      type: 'response.output_item.done',
      output_index: index,
      item: {
        id: 'fc_1',
        type: 'function_call',
        call_id: tool.id,
        name: tool.name,
        arguments: argsJson,
        status: 'completed',
      },
    })
    output.push({
      id: 'fc_1',
      type: 'function_call',
      call_id: tool.id,
      name: tool.name,
      arguments: argsJson,
      status: 'completed',
    })
    index++
  }
  if (text) {
    frames.push({
      type: 'response.output_item.added',
      output_index: index,
      item: { id: 'msg_1', type: 'message', role: 'assistant', status: 'in_progress', content: [] },
    })
    frames.push({
      type: 'response.output_text.delta',
      item_id: 'msg_1',
      output_index: index,
      content_index: 0,
      delta: text,
    })
    frames.push({
      type: 'response.output_text.done',
      item_id: 'msg_1',
      output_index: index,
      content_index: 0,
      text,
    })
    const item = {
      id: 'msg_1',
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text, annotations: [] }],
    }
    frames.push({ type: 'response.output_item.done', output_index: index, item })
    output.push(item)
    index++
  }
  frames.push({
    type: 'response.completed',
    response: { status: 'completed', output, usage },
  })
  return frames
}

const textFrames = (text, usage = { input_tokens: 11, output_tokens: 3 }) =>
  richFrames({ text, reasoning: null, tool: null, usage })

async function collect(stream) {
  const events = []
  for await (const event of stream) events.push(event)
  return events
}

test('runtimeEntries and protocolAdapters are empty and runtime.load rejects llm-openai even though the gateway fixture still stores it', async () => {
  expect(runtimeEntries).toEqual([])
  expect(protocolAdapters).toEqual({})
  expect(Object.isFrozen(runtimeEntries)).toBe(true)
  expect(Object.isFrozen(protocolAdapters)).toBe(true)
  const requested = []
  const injected = await openRuntime({
    load: async (id) => {
      requested.push(id)
      return { marker: id }
    },
  })
  onTestFinished(() => injected.close())
  for (const id of ['llm-openai', 'llm-openai-compatible', 'llm-anthropic', 'llm-gemini', 'llm-bedrock'])
    await expect(injected(id)).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
  expect(requested).toEqual([])
  if (process.env.IH_AUDIT_GATEWAY) {
    const gatewayLoad = await openRuntime(process.env.IH_AUDIT_GATEWAY)
    onTestFinished(() => gatewayLoad.close())
    await expect(gatewayLoad('llm-openai')).rejects.toMatchObject({
      code: 'RUNTIME_ENTRY_UNQUALIFIED',
    })
  }
  // context-reference never opens a Responses encoder (only Messages/Gemini are stateless references).
  expect(contextReference(vi.fn(), 'openai-responses', 'gpt-5.2', 500, 'off')).toBeUndefined()
})

test('direct Responses resolves through the Neo adapter and host systemFetch, streaming reasoning, tools, text and usage', async () => {
  const peer = await responsesServer((_req, res) => sendResponses(res, richFrames()))
  onTestFinished(() => peer.close())
  const load = vi.fn(async (entry) => {
    throw new Error('Legacy runtime entry must not be loaded for direct Responses: ' + entry)
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.url)
  vi.stubEnv('IH_NEO_PROTOCOL', 'responses')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-direct')
  vi.stubEnv('IH_NEO_PROMPT_CACHE', 'automatic')
  vi.stubEnv('IH_NEO_IMAGE_INPUT', '1')
  const selected = await selectModel(load, {
    model: 'gpt-5.2',
    maxOutputTokens: 64,
    reasoningEffort: 'high',
  })
  expect(selected.protocol).toBe('openai-responses')
  expect(selected.imageInput).toBe(true)
  expect(selected.activeContextReset).toBe('stateless')
  expect(selected.prepareActiveContextReference).toBeUndefined()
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
    promptCache: { key: 'neo_direct_cache' },
  })
  expect(prepared.validation).toMatchObject({
    version: 1,
    route: 'openai-responses',
    contract: 'responses-v1',
    coverage: 'final-protocol',
  })
  expect(prepared.measurement.input).toMatchObject({
    protocol: 'openai-responses',
    modelId: 'gpt-5.2',
  })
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
  expect(
    events.filter((event) => event.type === 'text/chunk').map((event) => event.text).join(''),
  ).toBe('Hello world')
  expect(events.find((event) => event.type === 'usage')?.usage).toMatchObject({
    inputTokens: 120,
    cacheReadTokens: 30,
    cacheCreationTokens: 10,
    outputTokens: 12,
  })
  const end = events.at(-1)
  expect(end).toMatchObject({
    type: 'end',
    providerContinuation: {
      kind: 'openai-responses',
      model: 'gpt-5.2',
      providerId: expect.stringMatching(/^neo-/),
    },
  })
  expect(load).not.toHaveBeenCalled()
  expect(peer.requests).toHaveLength(1)
  const [request] = peer.requests
  expect(request.method).toBe('POST')
  expect(request.url).toBe('/v1/responses')
  expect(request.headers.authorization).toBe('Bearer synthetic-direct')
  expect(request.headers['content-type']).toBe('application/json')
  expect(request.body).toMatchObject({
    model: 'gpt-5.2',
    instructions: 'direct system',
    stream: true,
    tools: [{ type: 'function', name: 'read', description: 'Read file', parameters: readTool.inputSchema }],
    reasoning: { effort: 'high', summary: 'auto' },
    max_output_tokens: 64,
    prompt_cache_key: 'neo_direct_cache',
  })
  expect(request.body.input).toEqual([
    {
      role: 'user',
      content: [
        { type: 'input_text', text: 'look' },
        { type: 'input_image', image_url: `data:image/png;base64,${pngBase64}` },
      ],
    },
  ])
})

test('direct protocol names keep order and default chat, and modelDirectory launch keeps Responses reasoning controls', async () => {
  const load = vi.fn(async (entry) => {
    throw new Error('Unexpected legacy load: ' + entry)
  })
  vi.stubEnv('IH_NEO_PROTOCOL', 'bogus')
  vi.stubEnv('IH_NEO_BASE_URL', 'https://fixture.invalid')
  await expect(selectModel(load, { model: 'fixture' })).rejects.toMatchObject({
    code: 'INVALID_PROTOCOL',
    publicMessage: 'Choose one of: chat, responses, messages, gemini, bedrock.',
  })
  const scratch = await mkdtemp(path.join(tmpdir(), 'neo-responses-directory-'))
  onTestFinished(() => rm(scratch, { recursive: true, force: true }))
  const config = path.join(scratch, 'config')
  await mkdir(config)
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_PROTOCOL', 'responses')
  const { choices } = await modelDirectory(load, { profile: null, model: 'gpt-5.2' })
  expect(choices).toEqual([
    expect.objectContaining({
      profile: null,
      model: 'gpt-5.2',
      protocol: 'openai-responses',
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

test('direct Responses preserves official DeepSeek and xAI routes, headers, cache policy, reasoning, tools, images and usage', async () => {
  const calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input, init = {}) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      calls.push({
        url: href,
        init,
        headers: new Headers(init.headers),
        body: JSON.parse(init.body),
      })
      return new Response(
        textFrames('official-ok', {
          input_tokens: 20,
          input_tokens_details: { cached_tokens: 5 },
          output_tokens: 4,
        })
          .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
          .join(''),
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      )
    }),
  )
  const load = vi.fn(async (entry) => {
    throw new Error('Direct official Responses must not load a legacy adapter: ' + entry)
  })
  vi.stubEnv('IH_NEO_PROTOCOL', 'responses')
  vi.stubEnv('IH_NEO_BASE_URL', 'https://api.deepseek.com')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-deepseek')
  vi.stubEnv('IH_NEO_PROMPT_CACHE', 'automatic')
  vi.stubEnv('IH_NEO_IMAGE_INPUT', '1')
  const deepseek = await selectModel(load, { model: 'deepseek-reasoner', reasoningEffort: 'high' })
  expect(deepseek.protocol).toBe('openai-responses')
  const first = await deepseek.prepare({
    signal: new AbortController().signal,
    systemPrompt: '',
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
    promptCache: { key: 'deepseek-cached' },
  })
  const firstEvents = await collect(first.stream())
  expect(firstEvents.find((event) => event.type === 'text/chunk')?.text).toBe('official-ok')
  expect(firstEvents.find((event) => event.type === 'usage')?.usage).toMatchObject({
    inputTokens: 20,
    cacheReadTokens: 5,
    outputTokens: 4,
  })
  expect(calls).toHaveLength(1)
  expect(calls[0].url).toBe('https://api.deepseek.com/v1/responses')
  expect(calls[0].init.redirect).toBe('error')
  expect(calls[0].headers.get('authorization')).toBe('Bearer synthetic-deepseek')
  expect(calls[0].body).toMatchObject({
    model: 'deepseek-reasoner',
    instructions: '',
    stream: true,
    tools: [expect.objectContaining({ type: 'function', name: 'read' })],
    reasoning: { effort: 'high' },
    prompt_cache_key: 'deepseek-cached',
  })
  expect(calls[0].body.input).toEqual([
    {
      role: 'user',
      content: [
        { type: 'input_text', text: 'look' },
        { type: 'input_image', image_url: `data:image/png;base64,${pngBase64}` },
      ],
    },
  ])

  vi.stubEnv('IH_NEO_BASE_URL', 'https://api.x.ai')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-xai')
  vi.stubEnv('IH_NEO_PROMPT_CACHE', 'off')
  const xai = await selectModel(load, { model: 'grok-4', reasoningEffort: 'high' })
  const second = await xai.prepare({
    signal: new AbortController().signal,
    systemPrompt: '',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [readTool],
    promptCache: { mode: 'off' },
  })
  const secondEvents = await collect(second.stream())
  expect(secondEvents.find((event) => event.type === 'text/chunk')?.text).toBe('official-ok')
  expect(calls).toHaveLength(2)
  expect(calls[1].url).toBe('https://api.x.ai/v1/responses')
  expect(calls[1].init.redirect).toBe('error')
  expect(calls[1].headers.get('authorization')).toBe('Bearer synthetic-xai')
  expect(calls[1].body).toMatchObject({
    model: 'grok-4',
    stream: true,
    store: false,
    include: ['reasoning.encrypted_content'],
    tools: [expect.objectContaining({ type: 'function', name: 'read' })],
  })
  expect(calls[1].body).not.toHaveProperty('prompt_cache_key')
  expect(calls[1].body).not.toHaveProperty('prompt_cache_retention')
  expect(calls[1].body).not.toHaveProperty('prompt_cache_options')
  expect(load).not.toHaveBeenCalled()
})

test('profile Responses uses Neo with mapped settings, host fetch, loopback streaming and native replay', async () => {
  const peer = await responsesServer((_req, res) => sendResponses(res, richFrames()))
  onTestFinished(() => peer.close())
  const scratch = await mkdtemp(path.join(tmpdir(), 'neo-responses-profile-'))
  onTestFinished(() => rm(scratch, { recursive: true, force: true }))
  const config = path.join(scratch, 'config')
  await mkdir(config)
  await writeFile(
    path.join(config, 'settings.json'),
    JSON.stringify({
      llm: {
        providers: {
          'neo-responses-profile': {
            displayName: 'Neo Responses Profile',
            protocol: 'openai-responses',
            baseURL: peer.url,
            apiKeyEnv: 'NEO_RESPONSES_PROOF_KEY',
            models: [
              { id: 'gpt-5.2', name: 'Profile Responses', inputModalities: ['text', 'image'] },
            ],
            maxTokensField: 'max_completion_tokens',
            usageInStream: false,
            headers: { 'x-profile-header': 'yes', Authorization: 'Bearer must-not-override' },
            promptCache: { mode: 'automatic' },
          },
        },
        defaultModel: { provider: 'neo-responses-profile', model: 'gpt-5.2' },
      },
    }),
  )
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('NEO_RESPONSES_PROOF_KEY', 'synthetic-profile')
  const load = vi.fn(async (entry) => {
    throw new Error('Legacy runtime entry must not be loaded for profile Responses: ' + entry)
  })
  const selected = await selectModel(load, {
    profile: 'neo-responses-profile',
    model: 'gpt-5.2',
    maxOutputTokens: 88,
    reasoningEffort: 'high',
  })
  expect(selected.protocol).toBe('openai-responses')
  expect(selected.imageInput).toBe(true)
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
    promptCache: { key: 'profile-cache' },
  })
  expect(first.validation).toMatchObject({
    version: 1,
    route: 'openai-responses',
    contract: 'responses-v1',
    coverage: 'final-protocol',
  })
  expect(first.measurement.input).toMatchObject({
    protocol: 'openai-responses',
    providerId: 'neo-responses-profile',
    modelId: 'gpt-5.2',
  })
  expect(first.measurement.output).toMatchObject({ effectiveCap: 88, configuredCap: 88 })
  const events = await collect(first.stream())
  expect(events.filter((event) => event.type === 'reasoning').map((event) => event.text).join('')).toBe(
    'Let me check.',
  )
  expect(events.find((event) => event.type === 'tool_call')?.call).toEqual({
    id: 'call_read',
    name: 'read',
    args: { path: 'b.txt' },
  })
  expect(
    events.filter((event) => event.type === 'text/chunk').map((event) => event.text).join(''),
  ).toBe('Hello world')
  expect(events.find((event) => event.type === 'usage')?.usage).toMatchObject({
    inputTokens: 120,
    cacheReadTokens: 30,
    cacheCreationTokens: 10,
    outputTokens: 12,
  })
  const end = events.at(-1)
  expect(end).toMatchObject({
    type: 'end',
    providerContinuation: {
      kind: 'openai-responses',
      model: 'gpt-5.2',
      providerId: 'neo-responses-profile',
    },
  })
  expect(load).not.toHaveBeenCalled()
  expect(peer.requests).toHaveLength(1)
  const [request] = peer.requests
  expect(request.url).toBe('/v1/responses')
  expect(request.headers.authorization).toBe('Bearer synthetic-profile')
  expect(request.headers['x-profile-header']).toBe('yes')
  expect(request.headers['content-type']).toBe('application/json')
  expect(request.body).toMatchObject({
    model: 'gpt-5.2',
    instructions: 'profile system',
    stream: true,
    tools: [expect.objectContaining({ type: 'function', name: 'read' })],
    reasoning: { effort: 'high', summary: 'auto' },
    max_output_tokens: 88,
    prompt_cache_key: 'profile-cache',
  })
  expect(request.body.input).toEqual([
    {
      role: 'user',
      content: [
        { type: 'input_text', text: 'look' },
        { type: 'input_image', image_url: `data:image/png;base64,${pngBase64}` },
      ],
    },
  ])
  expect(request.body).not.toHaveProperty('max_completion_tokens')
  expect(request.body).not.toHaveProperty('max_tokens')
  expect(request.body).not.toHaveProperty('stream_options')

  const second = await selected.prepare({
    signal,
    systemPrompt: 'profile system',
    messages: [
      { role: 'user', content: 'profile hello' },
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
    route: 'openai-responses',
    contract: 'responses-v1',
    native: 'unverified',
  })
  const secondEvents = await collect(second.stream())
  expect(secondEvents.find((event) => event.type === 'text/chunk')?.text).toBeDefined()
  expect(secondEvents.at(-1)).toMatchObject({ type: 'end' })
  expect(load).not.toHaveBeenCalled()
  expect(peer.requests).toHaveLength(2)
  expect(peer.requests[1].body.input).toContainEqual(
    expect.objectContaining({ type: 'reasoning', encrypted_content: 'enc-rich-1' }),
  )
})

test('profile API-key Responses retries outside the Neo adapter through the production runtime profile', async () => {
  let attempts = 0
  const peer = await responsesServer((_req, res) => {
    attempts += 1
    if (attempts === 1) {
      res.writeHead(500, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: 'busy upstream' } }))
      return
    }
    sendResponses(res, textFrames('after-retry'))
  })
  onTestFinished(() => peer.close())
  const scratch = await mkdtemp(path.join(tmpdir(), 'neo-responses-profile-retry-'))
  onTestFinished(() => rm(scratch, { recursive: true, force: true }))
  const config = path.join(scratch, 'config')
  await mkdir(config)
  await writeFile(
    path.join(config, 'settings.json'),
    JSON.stringify({
      modelWait: { firstResponseSeconds: 5, progressSeconds: 5 },
      modelRetryLimit: 1,
      llm: {
        providers: {
          'neo-responses-retry': {
            displayName: 'Neo Responses Retry',
            protocol: 'openai-responses',
            baseURL: peer.url,
            apiKeyEnv: 'NEO_RESPONSES_RETRY_KEY',
            models: [{ id: 'gpt-5.2' }],
          },
        },
      },
    }),
  )
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('NEO_RESPONSES_RETRY_KEY', 'synthetic-retry')
  const load = vi.fn(async (entry) => {
    throw new Error('Legacy runtime entry must not be loaded for profile Responses retry: ' + entry)
  })
  const selected = await selectModel(load, { profile: 'neo-responses-retry', model: 'gpt-5.2' })
  const prepared = await selected.prepare({
    signal: new AbortController().signal,
    systemPrompt: 'retry system',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
  })
  expect(prepared.validation).toMatchObject({
    route: 'openai-responses',
    contract: 'responses-v1',
    coverage: 'final-protocol',
  })
  const events = await collect(prepared.stream())
  expect(attempts).toBe(2)
  expect(peer.requests).toHaveLength(2)
  expect(peer.requests.every((request) => request.headers.authorization === 'Bearer synthetic-retry')).toBe(
    true,
  )
  expect(events.filter((event) => event.type === 'retry').map((event) => event.retry.phase)).toEqual([
    'waiting',
    'attempting',
    'recovered',
  ])
  expect(events.find((event) => event.type === 'text/chunk')?.text).toBe('after-retry')
  expect(events.filter((event) => event.type !== 'activity').at(-1)).toEqual({ type: 'end' })
  expect(load).not.toHaveBeenCalled()
})

test('profile API-key Responses aborts caller streams without leaking the reason and redacts HTTP and provider failures', async () => {
  const canary = 'SECRET_RESPONSES_CANARY'
  const arrived = Promise.withResolvers()
  const peer = await responsesServer(async (_req, res, entry) => {
    const marker = JSON.stringify(entry.body?.input ?? [])
    if (marker.includes('wait-forever')) {
      arrived.resolve()
      await new Promise((resolve) => res.once('close', resolve))
      return
    }
    if (marker.includes('http-failure')) {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { message: canary } }))
      return
    }
    if (marker.includes('inline-failure')) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(
        `data: ${JSON.stringify({
          type: 'response.failed',
          response: {
            status: 'failed',
            error: { code: 'insufficient_quota', message: canary },
            usage: { input_tokens: 5, output_tokens: 0 },
          },
        })}\n\n`,
      )
      return
    }
    sendResponses(res, textFrames('unexpected'))
  })
  onTestFinished(() => peer.close())
  const scratch = await mkdtemp(path.join(tmpdir(), 'neo-responses-profile-failures-'))
  onTestFinished(() => rm(scratch, { recursive: true, force: true }))
  const config = path.join(scratch, 'config')
  await mkdir(config)
  await writeFile(
    path.join(config, 'settings.json'),
    JSON.stringify({
      modelWait: { firstResponseSeconds: 5, progressSeconds: 5 },
      llm: {
        providers: {
          'neo-responses-failures': {
            displayName: 'Neo Responses Failures',
            protocol: 'openai-responses',
            baseURL: peer.url,
            apiKeyEnv: 'NEO_RESPONSES_FAILURE_KEY',
            models: [{ id: 'gpt-5.2' }],
          },
        },
      },
    }),
  )
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('NEO_RESPONSES_FAILURE_KEY', 'synthetic-failure')
  const load = vi.fn(async (entry) => {
    throw new Error('Legacy runtime entry must not be loaded for profile Responses failures: ' + entry)
  })
  const selected = await selectModel(load, { profile: 'neo-responses-failures', model: 'gpt-5.2' })
  const send = (text, signal = new AbortController().signal) =>
    selected.stream({
      signal,
      systemPrompt: '',
      messages: [{ role: 'user', content: text }],
      tools: [],
    })

  const controller = new AbortController()
  const iterator = send('wait-forever', controller.signal)[Symbol.asyncIterator]()
  const abortEvents = []
  const pending = (async () => {
    try {
      while (true) {
        const result = await iterator.next()
        if (result.done) return null
        abortEvents.push(result.value)
      }
    } catch (error) {
      return error
    }
  })()
  await arrived.promise
  expect(peer.requests).toHaveLength(1)
  controller.abort(new Error('caller reason must not leak'))
  const failure = await pending
  expect(failure).toMatchObject({
    name: 'AbortError',
    code: 'ABORTED',
    message: 'Model request aborted',
  })
  expect(failure.cause).toBeUndefined()
  expect(String(failure)).not.toContain('caller reason')

  const httpFailure = await collect(send('http-failure'))
  expect(httpFailure.filter((event) => event.type !== 'activity')).toEqual([
    expect.objectContaining({
      type: 'error',
      error: expect.objectContaining({
        code: 'AUTH',
        message: 'openai request failed: 401',
        httpStatus: 401,
      }),
    }),
  ])
  expect(JSON.stringify(httpFailure)).not.toContain(canary)

  const inlineFailure = await collect(send('inline-failure'))
  const inlineEvents = inlineFailure.filter((event) => event.type !== 'activity')
  expect(inlineEvents.at(-1)).toMatchObject({
    type: 'error',
    error: expect.objectContaining({ code: 'QUOTA', message: 'Model quota is exhausted.' }),
  })
  expect(inlineEvents.filter((event) => event.type === 'error')).toHaveLength(1)
  expect(inlineEvents.some((event) => event.type === 'end')).toBe(false)
  expect(inlineEvents.every((event) => ['usage', 'error'].includes(event.type))).toBe(true)
  expect(JSON.stringify(inlineFailure)).not.toContain(canary)
  expect(load).not.toHaveBeenCalled()
})

test('profile Responses Codex subscription invokes resolveCodexAuth on every physical attempt and repeated prepared stream, keeping affinity and hiding tokens', async () => {
  const tokens = [
    'codex-access-token-1-secret',
    'codex-access-token-2-secret',
    'codex-access-token-3-secret',
    'codex-access-token-4-secret',
  ]
  const accounts = ['account-1', 'account-1', 'account-1', 'account-2']
  const epochs = ['epoch-1', 'epoch-2', 'epoch-3', 'epoch-4']
  let resolverCalls = 0
  const resolveCodexAuth = async () => {
    const index = resolverCalls++
    return {
      accessToken: tokens[index],
      accountId: accounts[index],
      authEpoch: epochs[index],
    }
  }
  const calls = []
  let fetchCalls = 0
  const fetch = async (url, init) => {
    const index = fetchCalls++
    calls.push({
      url: String(url),
      init,
      headers: new Headers(init.headers),
      body: JSON.parse(init.body),
    })
    if (index === 0) {
      return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      })
    }
    return new Response(
      textFrames('codex-neo-ok', { input_tokens: 100, output_tokens: 4 })
        .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
        .join(''),
      {
        status: 200,
        headers: {
          'content-type': 'text/event-stream',
          ...(index === 1 ? { 'x-codex-turn-state': 'turn-state-1' } : {}),
        },
      },
    )
  }
  const loads = []
  const build = createLegacyModelClientBuilder(
    async (entry) => {
      loads.push(entry)
      throw new Error('Responses subscription must not load a legacy adapter: ' + entry)
    },
    { fetch },
  )
  const profile = {
    name: 'codex-route',
    displayName: 'Codex Route',
    protocol: 'openai-responses',
    baseUrl: 'https://chatgpt.com/backend-api/codex',
    apiKey: 'sk-api-key-must-not-be-used',
    codexSubscription: true,
    resolveCodexAuth,
    executionIdentity: { ...identity, scope: 'managed-subscription' },
    promptCache: { mode: 'automatic' },
    modelWait: { firstResponseMs: 1000, progressMs: 1000 },
    retryPolicy: {
      mode: 'normal',
      maxRetries: 1,
      retryableCodes: ['RATE_LIMIT'],
      backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    },
  }
  const client = build(profile, 'gpt-5.1-codex')
  expect(client.executionIdentity).toBeUndefined()
  const prepared = await client.prepare({
    systemPrompt: 'codex system',
    messages: [{ role: 'user', content: 'hello codex' }],
    tools: [readTool],
    requestScope: { sessionId: 'session-1', turnId: 'turn-1' },
    signal: new AbortController().signal,
  })
  expect(resolverCalls).toBe(0)
  expect(client.executionIdentity).toEqual(profile.executionIdentity)
  const confirmations = []
  const secondEvents = await collect(
    prepared.stream({
      confirmExecution(confirmation) {
        confirmations.push(confirmation)
      },
    }),
  )
  expect(resolverCalls).toBe(2)
  expect(calls).toHaveLength(2)
  expect(secondEvents.filter((event) => event.type === 'retry').map((event) => event.retry.phase)).toEqual([
    'waiting',
    'attempting',
    'recovered',
  ])
  expect(secondEvents.find((event) => event.type === 'text/chunk')?.text).toBe('codex-neo-ok')
  expect(secondEvents.filter((event) => event.type !== 'activity').at(-1)).toEqual({ type: 'end' })

  const thirdEvents = await collect(
    prepared.stream({
      confirmExecution(confirmation) {
        confirmations.push(confirmation)
      },
    }),
  )
  expect(resolverCalls).toBe(3)
  expect(calls).toHaveLength(3)
  expect(thirdEvents.find((event) => event.type === 'text/chunk')?.text).toBe('codex-neo-ok')
  expect(thirdEvents.filter((event) => event.type !== 'activity').at(-1)).toEqual({ type: 'end' })
  const fourthEvents = await collect(
    prepared.stream({
      confirmExecution(confirmation) {
        confirmations.push(confirmation)
      },
    }),
  )
  expect(resolverCalls).toBe(4)
  expect(calls).toHaveLength(4)
  expect(fourthEvents.find((event) => event.type === 'text/chunk')?.text).toBe('codex-neo-ok')
  expect(fourthEvents.filter((event) => event.type !== 'activity').at(-1)).toEqual({ type: 'end' })
  expect(loads).toEqual([])
  expect(confirmations.map((confirmation) => confirmation.identity.authEpoch)).toEqual(epochs)
  expect(confirmations.map((confirmation) => confirmation.identity.scope)).toEqual([
    'managed-subscription',
    'managed-subscription',
    'managed-subscription',
    'managed-subscription',
  ])

  const sessionHash = 'ih_' + createHash('sha256').update('session-1').digest('hex').slice(0, 48)
  for (const [index, call] of calls.entries()) {
    expect(call.url).toBe('https://chatgpt.com/backend-api/codex/responses')
    expect(call.init.redirect).toBe('error')
    expect(call.headers.get('authorization')).toBe('Bearer ' + tokens[index])
    expect(call.headers.get('chatgpt-account-id')).toBe(accounts[index])
    expect(call.headers.get('originator')).toBe('i-harness')
    expect(call.headers.get('thread-id')).toBe('session-1')
    expect(call.headers.get('session-id')).toBe(sessionHash)
    // First success captures the turn token; the next same-account stream sends
    // it; switching accounts resets per-client affinity and drops the token.
    expect(call.headers.get('x-codex-turn-state')).toBe(index === 2 ? 'turn-state-1' : null)
    expect(call.headers.get('authorization')).not.toContain('sk-api-key-must-not-be-used')
    expect(call.body).toMatchObject({
      model: 'gpt-5.1-codex',
      instructions: 'codex system',
      stream: true,
      store: false,
      prompt_cache_key: sessionHash,
      tools: [
        {
          type: 'namespace',
          name: 'ih',
          tools: [expect.objectContaining({ type: 'function', name: 'read' })],
        },
      ],
    })
    expect(call.body).not.toHaveProperty('max_output_tokens')
  }

  const surfaces = [prepared.measurement, prepared.validation, prepared.textOutput, secondEvents, thirdEvents, fourthEvents, confirmations, client]
  for (const surface of surfaces) {
    const serialized = JSON.stringify(surface)
    for (const canary of [...tokens, ...accounts]) expect(serialized).not.toContain(canary)
    expect(serialized).not.toContain('sk-api-key-must-not-be-used')
  }
})

test('profile Responses Codex subscription resolver failure becomes one fixed AUTH error without calling fetch or leaking resolver material', async () => {
  const canary = 'SECRET_RESOLVER_TOKEN_CANARY'
  let calls = 0
  const fetch = async () => {
    calls += 1
    return new Response('must-not-run', { status: 200 })
  }
  const build = createLegacyModelClientBuilder(
    async () => {
      throw new Error('Responses subscription must not load a legacy adapter')
    },
    { fetch },
  )
  const client = build(
    {
      name: 'codex-route',
      displayName: 'Codex Route',
      protocol: 'openai-responses',
      baseUrl: 'https://chatgpt.com/backend-api/codex',
      codexSubscription: true,
      executionIdentity: { ...identity, scope: 'managed-subscription' },
      resolveCodexAuth: async () => {
        throw Object.assign(new Error('resolver failed with ' + canary), {
          token: canary,
          cause: new Error('nested ' + canary),
        })
      },
    },
    'gpt-5.1-codex',
  )
  const events = await collect(
    client.stream({
      systemPrompt: '',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [],
      signal: new AbortController().signal,
    }),
  )
  expect(calls).toBe(0)
  expect(events).toHaveLength(1)
  expect(events[0]).toMatchObject({
    type: 'error',
    error: { code: 'AUTH', message: 'Unable to resolve account credentials' },
  })
  expect(JSON.stringify(events)).not.toContain(canary)
  expect(events[0].error.cause).toBeUndefined()
  expect(events[0].error.token).toBeUndefined()
})

test('production profile subscription resolves through the real Neo runtime, invokes the real codex callback per prepared stream, and rotates live tokens', async () => {
  const scratch = await mkdtemp(path.join(tmpdir(), 'neo-responses-subscription-'))
  onTestFinished(() => rm(scratch, { recursive: true, force: true }))
  const config = path.join(scratch, 'config')
  const directory = path.join(config, 'coding-plans', 'openai-codex')
  const settingsPath = path.join(config, 'settings.json')
  const managementPath = path.join(directory, 'management.json')
  await mkdir(directory, { recursive: true })
  const accountId = 'responses-account-id'
  const workspaceId = 'responses-workspace'
  const profileId = subscriptionProfile(accountId)
  const future = Date.now() + 3_600_000
  const management = (accessToken, sessionId = 'responses-session') => ({
    version: 1,
    redemptions: [],
    profile: {
      status: 'connected',
      accountId,
      subject: 'responses-subject',
      workspaceId,
      sessionId,
      email: 'responses@example.invalid',
      accessToken,
      expiresAt: future,
      view: { plan: 'plus' },
    },
  })
  await writeFile(managementPath, JSON.stringify(management('codex-production-token-a')))
  await writeFile(
    settingsPath,
    JSON.stringify({
      llm: {
        providers: {
          [profileId]: {
            displayName: 'ChatGPT Subscription',
            protocol: 'openai-responses',
            oauthProvider: 'openai-codex',
            oauthAccountId: accountId,
            models: [{ id: 'gpt-5.1-codex' }],
          },
        },
        defaultModel: { provider: profileId, model: 'gpt-5.1-codex' },
      },
    }),
  )
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('HOME', path.join(scratch, 'home'))
  vi.stubEnv('USERPROFILE', path.join(scratch, 'home'))
  vi.stubEnv('NO_PROXY', '*')
  vi.stubEnv('no_proxy', '*')
  const calls = []
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input, init = {}) => {
      const href = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      const index = calls.length
      calls.push({
        url: href,
        headers: new Headers(init.headers),
        body: init.body ? JSON.parse(init.body) : undefined,
      })
      return new Response(
        textFrames('subscription-profile-ok', { input_tokens: 50, output_tokens: 6 })
          .map((frame) => `data: ${JSON.stringify(frame)}\n\n`)
          .join(''),
        {
          status: 200,
          headers: {
            'content-type': 'text/event-stream',
            ...(index === 0 ? { 'x-codex-turn-state': 'production-turn-state' } : {}),
          },
        },
      )
    }),
  )
  const load = vi.fn(async (entry) => {
    throw new Error('Legacy runtime entry must not be loaded for subscription Responses: ' + entry)
  })
  const selected = await selectModel(load, { profile: profileId, model: 'gpt-5.1-codex' })
  expect(selected.protocol).toBe('openai-responses')
  expect(selected.billingKind).toBe('subscription')
  expect(load).not.toHaveBeenCalled()
  const signal = new AbortController().signal
  const prepared = await selected.prepare({
    signal,
    systemPrompt: 'subscription system',
    messages: [{ role: 'user', content: 'hello subscription' }],
    tools: [readTool],
    requestScope: { sessionId: 'session-production-1', turnId: 'turn-1' },
  })
  expect(prepared.validation).toMatchObject({
    route: 'openai-responses-subscription',
    contract: 'subscription-v1',
    coverage: 'final-protocol',
  })
  const firstEvents = await collect(prepared.stream())
  expect(firstEvents.find((event) => event.type === 'text/chunk')?.text).toBe('subscription-profile-ok')
  expect(firstEvents.find((event) => event.type === 'usage')?.usage).toMatchObject({
    inputTokens: 50,
    outputTokens: 6,
  })
  expect(firstEvents.at(-1)).toMatchObject({ type: 'end' })
  expect(calls).toHaveLength(1)
  expect(calls[0].url).toBe('https://chatgpt.com/backend-api/codex/responses')
  expect(calls[0].headers.get('authorization')).toBe('Bearer codex-production-token-a')
  expect(calls[0].headers.get('chatgpt-account-id')).toBe(workspaceId)
  expect(calls[0].headers.get('originator')).toBe('i-harness')
  expect(calls[0].headers.get('thread-id')).toBe('session-production-1')
  expect(calls[0].body).toMatchObject({
    model: 'gpt-5.1-codex',
    instructions: 'subscription system',
    store: false,
    stream: true,
    tools: [
      {
        type: 'namespace',
        name: 'ih',
        tools: [expect.objectContaining({ type: 'function', name: 'read' })],
      },
    ],
  })
  expect(calls[0].body).not.toHaveProperty('max_output_tokens')
  const sessionHash = 'ih_' + createHash('sha256').update('session-production-1').digest('hex').slice(0, 48)
  expect(calls[0].headers.get('session-id')).toBe(sessionHash)
  expect(calls[0].body.prompt_cache_key).toBe(sessionHash)

  // Rotate the live account token on disk between physical streams. The real
  // runtime-created callback reads the account service again before each fetch.
  await writeFile(managementPath, JSON.stringify(management('codex-production-token-b')))
  const secondEvents = await collect(prepared.stream())
  expect(secondEvents.find((event) => event.type === 'text/chunk')?.text).toBe('subscription-profile-ok')
  expect(secondEvents.at(-1)).toMatchObject({ type: 'end' })
  expect(calls).toHaveLength(2)
  expect(calls[1].url).toBe('https://chatgpt.com/backend-api/codex/responses')
  expect(calls[1].headers.get('authorization')).toBe('Bearer codex-production-token-b')
  expect(calls[1].headers.get('chatgpt-account-id')).toBe(workspaceId)
  expect(calls[1].headers.get('x-codex-turn-state')).toBe('production-turn-state')
  expect(calls[1].headers.get('thread-id')).toBe('session-production-1')
  expect(JSON.stringify([firstEvents, secondEvents, prepared.measurement, prepared.validation, selected])).not.toContain(
    'codex-production-token',
  )
  expect(load).not.toHaveBeenCalled()
})
