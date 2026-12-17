import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { closeSystemFetch } from '@ih-neo/http-transport'
import { openRuntime, runtimeEntries } from '../src/runtime-modules.mjs'
import { selectModel } from '../src/model.mjs'

const pngBase64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgljAAAABtAEyjrQGtAAAAAElFTkSuQmCC'

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await closeSystemFetch()
})

async function chatServer(handler) {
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

function sendChat(res, text, usage) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.write(
    `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: text }, finish_reason: null }] })}\n\n`,
  )
  res.write(
    `data: ${JSON.stringify({
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      ...(usage ? { usage } : {}),
    })}\n\n`,
  )
  res.end('data: [DONE]\n\n')
}

async function collect(prepared) {
  const events = []
  for await (const event of prepared.stream()) events.push(event)
  return events
}

test('runtimeEntries is empty and runtime.load rejects every retired adapter including llm-openai even though the gateway fixture still stores them', async () => {
  expect(runtimeEntries).toEqual([])
  expect(runtimeEntries).not.toContain('llm-openai-compatible')
  expect(runtimeEntries).not.toContain('llm-anthropic')
  expect(runtimeEntries).not.toContain('llm-bedrock')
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
  await expect(injected('llm-openai-compatible')).rejects.toMatchObject({
    code: 'RUNTIME_ENTRY_UNQUALIFIED',
  })
  await expect(injected('llm-anthropic')).rejects.toMatchObject({
    code: 'RUNTIME_ENTRY_UNQUALIFIED',
  })
  await expect(injected('llm-gemini')).rejects.toMatchObject({
    code: 'RUNTIME_ENTRY_UNQUALIFIED',
  })
  await expect(injected('llm-openai')).rejects.toMatchObject({
    code: 'RUNTIME_ENTRY_UNQUALIFIED',
  })
  expect(requested).toEqual([])

  if (process.env.IH_AUDIT_GATEWAY) {
    const gatewayLoad = await openRuntime(process.env.IH_AUDIT_GATEWAY)
    onTestFinished(() => gatewayLoad.close())
    await expect(gatewayLoad('llm-openai-compatible')).rejects.toMatchObject({
      code: 'RUNTIME_ENTRY_UNQUALIFIED',
    })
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

test('direct Chat resolves through the Neo adapter and systemFetch, streaming prepared events with scoped promptCache and images', async () => {
  const peer = await chatServer((_req, res) => {
    sendChat(res, 'direct-neo-ok', {
      prompt_tokens: 20,
      completion_tokens: 4,
      prompt_tokens_details: { cached_tokens: 6 },
    })
  })
  onTestFinished(() => peer.close())
  const load = vi.fn(async (entry) => {
    throw new Error('Legacy runtime entry must not be loaded for direct Chat: ' + entry)
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.url)
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-direct')
  vi.stubEnv('IH_NEO_PROMPT_CACHE', 'automatic')
  vi.stubEnv('IH_NEO_IMAGE_INPUT', '1')
  const selected = await selectModel(load, {
    model: 'fixture-chat',
    maxOutputTokens: 64,
    reasoningEffort: 'high',
  })
  expect(selected.protocol).toBe('openai-compatible')
  expect(selected.imageInput).toBe(true)
  expect(load).not.toHaveBeenCalled()
  const signal = new AbortController().signal
  const prepared = await selected.prepare({
    signal,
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
    tools: [],
    promptCache: { key: 'neo_direct_scoped_key' },
  })
  expect(prepared.validation).toMatchObject({
    version: 1,
    route: 'openai-compatible',
    contract: 'chat-v1',
    coverage: 'final-protocol',
  })
  expect(prepared.measurement.input.protocol).toBe('openai-compatible')
  expect(prepared.measurement.output).toMatchObject({ effectiveCap: 64, configuredCap: 64 })
  const events = await collect(prepared)
  expect(events.find((event) => event.type === 'text/chunk')?.text).toBe('direct-neo-ok')
  expect(events.find((event) => event.type === 'usage')?.usage).toMatchObject({
    inputTokens: 20,
    outputTokens: 4,
    cacheReadTokens: 6,
  })
  expect(events.at(-1)).toEqual({ type: 'end' })
  expect(load).not.toHaveBeenCalled()
  expect(peer.requests).toHaveLength(1)
  const [scoped] = peer.requests
  expect(scoped.method).toBe('POST')
  expect(scoped.url).toBe('/v1/chat/completions')
  expect(scoped.headers.authorization).toBe('Bearer synthetic-direct')
  expect(scoped.headers['content-type']).toBe('application/json')
  expect(scoped.body).toMatchObject({
    model: 'fixture-chat',
    stream: true,
    max_tokens: 64,
    reasoning_effort: 'high',
    prompt_cache_key: 'neo_direct_scoped_key',
    tools: [],
  })
  expect(scoped.body.messages).toEqual([
    { role: 'system', content: 'direct system' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'look' },
        {
          type: 'image_url',
          image_url: { url: `data:image/png;base64,${pngBase64}` },
        },
      ],
    },
  ])

  await collect(
    await selected.prepare({
      signal,
      systemPrompt: '',
      messages: [{ role: 'user', content: 'no explicit key' }],
      tools: [],
    }),
  )
  expect(peer.requests[1].body).not.toHaveProperty('prompt_cache_key')
  await collect(
    await selected.prepare({
      signal,
      systemPrompt: '',
      messages: [{ role: 'user', content: 'explicitly off' }],
      tools: [],
      promptCache: { key: 'must_not_send', mode: 'off' },
    }),
  )
  expect(peer.requests[2].body).not.toHaveProperty('prompt_cache_key')
})

test('profile runtime Chat constructs a real Neo adapter with host fetch and mapped provider settings', async () => {
  const peer = await chatServer((_req, res) => {
    sendChat(res, 'profile-neo-ok', { prompt_tokens: 30, completion_tokens: 5 })
  })
  onTestFinished(() => peer.close())
  const scratch = await mkdtemp(path.join(tmpdir(), 'neo-chat-profile-'))
  onTestFinished(() => rm(scratch, { recursive: true, force: true }))
  const config = path.join(scratch, 'config')
  await mkdir(config)
  const settingsPath = path.join(config, 'settings.json')
  await writeFile(
    settingsPath,
    JSON.stringify({
      llm: {
        providers: {
          'neo-chat-profile': {
            displayName: 'Neo Chat Profile',
            protocol: 'openai-completions',
            baseURL: peer.url,
            apiKeyEnv: 'NEO_CHAT_PROOF_KEY',
            models: [{ id: 'profile-chat', name: 'Profile Chat' }],
            maxTokensField: 'max_completion_tokens',
            usageInStream: false,
            headers: { 'x-profile-header': 'yes' },
            promptCache: { mode: 'off' },
          },
        },
        defaultModel: { provider: 'neo-chat-profile', model: 'profile-chat' },
      },
    }),
  )
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('NEO_CHAT_PROOF_KEY', 'synthetic-profile')
  const load = vi.fn(async (entry) => {
    throw new Error('Legacy runtime entry must not be loaded for profile Chat: ' + entry)
  })
  const selected = await selectModel(load, {
    profile: 'neo-chat-profile',
    model: 'profile-chat',
    maxOutputTokens: 88,
    reasoningEffort: 'low',
  })
  expect(selected.protocol).toBe('openai-compatible')
  expect(load).not.toHaveBeenCalled()
  const prepared = await selected.prepare({
    signal: new AbortController().signal,
    systemPrompt: 'profile system',
    messages: [{ role: 'user', content: 'profile hello' }],
    tools: [],
  })
  expect(prepared.validation).toMatchObject({
    route: 'openai-compatible',
    contract: 'chat-v1',
    coverage: 'final-protocol',
  })
  expect(prepared.measurement.input.providerId).toBe('neo-chat-profile')
  expect(prepared.measurement.input.modelId).toBe('profile-chat')
  const events = await collect(prepared)
  expect(events.find((event) => event.type === 'text/chunk')?.text).toBe('profile-neo-ok')
  expect(events.at(-1)).toEqual({ type: 'end' })
  expect(load).not.toHaveBeenCalled()
  expect(peer.requests).toHaveLength(1)
  const [request] = peer.requests
  expect(request.url).toBe('/v1/chat/completions')
  expect(request.headers.authorization).toBe('Bearer synthetic-profile')
  expect(request.headers['x-profile-header']).toBe('yes')
  expect(request.headers['content-type']).toBe('application/json')
  expect(request.body).toMatchObject({
    model: 'profile-chat',
    stream: true,
    reasoning_effort: 'low',
    max_completion_tokens: 88,
    messages: [
      { role: 'system', content: 'profile system' },
      { role: 'user', content: 'profile hello' },
    ],
    tools: [],
  })
  expect(request.body).not.toHaveProperty('stream_options')
  expect(request.body).not.toHaveProperty('prompt_cache_key')
})

test('direct Chat caller abort cancels the host fetch through the Neo adapter', async () => {
  const arrived = Promise.withResolvers()
  const peer = await chatServer(async (_req, res) => {
    arrived.resolve()
    await new Promise((resolve) => res.once('close', resolve))
  })
  onTestFinished(() => peer.close())
  const load = vi.fn(async () => {
    throw new Error('Direct Chat must not load a legacy adapter')
  })
  vi.stubEnv('IH_NEO_BASE_URL', peer.url)
  vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
  vi.stubEnv('IH_NEO_API_KEY', 'synthetic-direct')
  const selected = await selectModel(load, { model: 'fixture-chat' })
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
    message: 'openai-compatible request aborted by the caller',
  })
  expect(failure.cause).toBeUndefined()
  expect(load).not.toHaveBeenCalled()
})
