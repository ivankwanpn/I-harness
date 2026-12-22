import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import {
  createLegacyModelClientBuilder,
  createLegacyProtocolRegistry,
  createRetryingClient,
  createWaitingGuard,
  resolveRetryPolicy,
  retryErrorCode,
} from '../src/legacy-model-bridge.mjs'

const legacyOracle = process.env.IH_LEGACY_ORACLE === '1' ? process.env.IH_AUDIT_GATEWAY : undefined

const identity = Object.freeze({
  version: 1,
  runtimeId: 'runtime',
  bindingLifetimeId: 'binding',
  authEpoch: 'epoch',
  scope: 'binding-credential',
  coldCompatible: false,
})

function chatResponse(text = 'neo-ok', usage) {
  const frames = [
    {
      choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
    },
    {
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
      ...(usage ? { usage } : {}),
    },
  ]
  return new Response(
    frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n',
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

function responsesSse(frames) {
  return frames.map((frame) => `data: ${JSON.stringify(frame)}\n\n`).join('')
}

function responsesTextResponse(text = 'done', usage = { input_tokens: 11, output_tokens: 3 }) {
  const item = {
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    status: 'completed',
    content: [{ type: 'output_text', text, annotations: [] }],
  }
  return new Response(
    responsesSse([
      {
        type: 'response.output_text.delta',
        item_id: 'msg_1',
        output_index: 0,
        content_index: 0,
        delta: text,
      },
      {
        type: 'response.output_text.done',
        item_id: 'msg_1',
        output_index: 0,
        content_index: 0,
        text,
      },
      { type: 'response.output_item.done', output_index: 0, item },
      { type: 'response.completed', response: { status: 'completed', output: [item], usage } },
    ]),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  )
}

const responsesRequest = () => ({
  messages: [{ role: 'user', content: 'hello' }],
  tools: [],
  systemPrompt: 'system',
  signal: new AbortController().signal,
})

test('chat profiles use the Neo OpenAI-compatible adapter with injected host fetch and never load the retired legacy entry', async () => {
  const loads = []
  const captured = []
  const fetch = async (url, init) => {
    captured.push({
      url: String(url),
      init,
      headers: new Headers(init.headers),
      body: JSON.parse(init.body),
    })
    return chatResponse('neo-profile-ok', {
      prompt_tokens: 12,
      completion_tokens: 3,
      prompt_tokens_details: { cached_tokens: 7 },
      prompt_cache_hit_tokens: 8,
    })
  }
  const build = createLegacyModelClientBuilder(async (entry) => {
    loads.push(entry)
    throw new Error('Retired or unexpected legacy adapter load: ' + entry)
  }, { fetch })
  const profile = {
    name: 'deepseek',
    displayName: 'DeepSeek',
    protocol: 'openai-compatible',
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'synthetic',
    executionIdentity: identity,
    inputModalities: ['text', 'image'],
    promptCache: { mode: 'automatic', retention: '5m' },
    headers: { 'x-fixture': 'yes', Authorization: 'Bearer must-not-override' },
    maxTokensField: 'max_completion_tokens',
    usageInStream: false,
  }
  const client = build(profile, 'deepseek-chat', {
    temperature: 0.2,
    reasoning_effort: 'high',
  })
  expect(client.executionIdentity).toBeUndefined()
  const signal = new AbortController().signal
  const pending = client.prepare({
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    systemPrompt: 'system',
    maxOutputTokens: 321,
    reasoningEffort: 'low',
    signal,
  })
  expect(pending).toBeInstanceOf(Promise)
  const prepared = await pending
  expect(client.executionIdentity).toBe(identity)
  expect(loads).toEqual([])
  expect(captured).toHaveLength(0)
  expect(prepared.validation).toMatchObject({
    version: 1,
    route: 'openai-compatible',
    contract: 'chat-v1',
    coverage: 'final-protocol',
  })
  expect(prepared.measurement.input.protocol).toBe('openai-compatible')
  expect(prepared.measurement.output).toMatchObject({
    capSupport: 'supported',
    effectiveCap: 321,
    configuredCap: 321,
  })
  const events = []
  for await (const event of prepared.stream()) events.push(event)
  expect(loads).toEqual([])
  expect(captured).toHaveLength(1)
  const call = captured[0]
  expect(call.url).toBe('https://api.deepseek.com/v1/chat/completions')
  expect(call.init.redirect).toBe('error')
  expect(call.init.method).toBe('POST')
  expect(call.headers.get('authorization')).toBe('Bearer synthetic')
  expect(call.headers.get('x-fixture')).toBe('yes')
  expect(call.headers.get('content-type')).toBe('application/json')
  expect(call.body).toMatchObject({
    model: 'deepseek-chat',
    stream: true,
    temperature: 0.2,
    reasoning_effort: 'low',
    max_completion_tokens: 321,
    messages: [
      { role: 'system', content: 'system' },
      { role: 'user', content: 'hello' },
    ],
    tools: [],
  })
  expect(call.body).not.toHaveProperty('stream_options')
  expect(call.body).not.toHaveProperty('prompt_cache_key')
  expect(events.find((event) => event.type === 'text/chunk')?.text).toBe('neo-profile-ok')
  expect(events.find((event) => event.type === 'usage')?.usage).toMatchObject({
    inputTokens: 12,
    outputTokens: 3,
    cacheReadTokens: 8,
  })
  expect(events.at(-1)).toEqual({ type: 'end' })
})

test('XAI chat profiles retain the official route and prompt cache off removes manual controls', async () => {
  const captured = []
  const fetch = async (url, init) => {
    captured.push({ url: String(url), init, body: JSON.parse(init.body) })
    return chatResponse('xai-ok')
  }
  const build = createLegacyModelClientBuilder(
    async () => {
      throw new Error('Chat must not load a legacy adapter')
    },
    { fetch },
  )
  const client = build(
    {
      name: 'xai',
      displayName: 'XAI',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.x.ai',
      apiKey: 'synthetic',
      promptCache: { mode: 'off' },
      headers: { 'x-fixture': 'yes' },
      maxTokensField: 'max_tokens',
      usageInStream: true,
    },
    'grok-4',
    { prompt_cache_key: 'manual-key', prompt_cache_retention: '1h', reasoning_effort: 'high' },
  )
  const request = {
    messages: [{ role: 'user', content: 'hello' }],
    tools: [],
    systemPrompt: '',
    signal: new AbortController().signal,
  }
  const prepared = await client.prepare(request)
  for await (const event of prepared.stream()) void event
  expect(captured).toHaveLength(1)
  const call = captured[0]
  expect(call.url).toBe('https://api.x.ai/v1/chat/completions')
  expect(call.init.redirect).toBe('error')
  expect(call.body).toMatchObject({
    model: 'grok-4',
    reasoning_effort: 'high',
    stream_options: { include_usage: true },
  })
  expect(call.body).not.toHaveProperty('prompt_cache_key')
  expect(call.body).not.toHaveProperty('prompt_cache_retention')
})

test('Neo chat executionIdentity survives wait and retry wrappers, with retries outside the adapter', async () => {
  let calls = 0
  const fetch = async () => {
    calls += 1
    if (calls === 1)
      return new Response(JSON.stringify({ error: { message: 'busy' } }), {
        status: 500,
        headers: { 'content-type': 'application/json' },
      })
    return chatResponse('after-retry')
  }
  const build = createLegacyModelClientBuilder(
    async () => {
      throw new Error('Chat must not load a legacy adapter')
    },
    { fetch },
  )
  const client = build(
    {
      name: 'retry-neo',
      displayName: 'Retry Neo',
      protocol: 'openai-compatible',
      baseUrl: 'https://api.openai.com',
      apiKey: 'synthetic',
      executionIdentity: identity,
      modelWait: { firstResponseMs: 1000, progressMs: 1000 },
      retryPolicy: {
        mode: 'normal',
        maxRetries: 1,
        retryableCodes: ['SERVER'],
        backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
      },
    },
    'gpt-x',
  )
  const prepared = await client.prepare({
    messages: [{ role: 'user', content: 'hi' }],
    tools: [],
    systemPrompt: '',
    signal: new AbortController().signal,
  })
  expect(client.executionIdentity).toBe(identity)
  const events = []
  for await (const event of prepared.stream()) events.push(event)
  expect(calls).toBe(2)
  expect(events.filter((event) => event.type === 'retry').map((event) => event.retry.phase)).toEqual([
    'waiting',
    'attempting',
    'recovered',
  ])
  expect(events.find((event) => event.type === 'text/chunk')?.text).toBe('after-retry')
  expect(events.filter((event) => event.type !== 'activity').at(-1)).toEqual({ type: 'end' })
})

test('registry is empty, the builder maps Responses to the Neo adapter with injected fetch without loading legacy, and Bedrock uses the Neo AWS SDK adapter', async () => {
  const registry = createLegacyProtocolRegistry()
  expect(registry.list()).toEqual([])
  expect(registry.get('anything')).toBeUndefined()
  const captured = []
  const loads = []
  const fetch = async (url, init) => {
    captured.push({
      url: String(url),
      init,
      headers: new Headers(init.headers),
      body: JSON.parse(init.body),
    })
    return responsesTextResponse('neo-responses-ok')
  }
  const build = createLegacyModelClientBuilder(async (entry) => {
    loads.push(entry)
    throw new Error('Responses must not load a legacy adapter: ' + entry)
  }, { fetch })
  const profile = {
    name: 'route',
    displayName: 'Route',
    protocol: 'openai-responses',
    baseUrl: 'https://gateway.example.test/v1',
    apiKey: 'key',
    executionIdentity: identity,
    inputModalities: ['text', 'image'],
    promptCache: { mode: 'automatic', retention: '5m' },
    headers: { 'x-fixture': 'yes' },
  }
  const client = build(profile, 'model-x', { temperature: 0.2, reasoning: { effort: 'high' } })
  expect(client.executionIdentity).toBeUndefined()
  const prepared = await client.prepare({
    ...responsesRequest(),
    maxOutputTokens: 123,
    reasoningEffort: 'low',
  })
  expect(client.executionIdentity).toBe(identity)
  expect(loads).toEqual([])
  expect(captured).toHaveLength(0)
  expect(prepared.validation).toMatchObject({
    version: 1,
    route: 'openai-responses',
    contract: 'responses-v1',
    coverage: 'final-protocol',
  })
  expect(prepared.measurement.input).toMatchObject({
    protocol: 'openai-responses',
    modelId: 'model-x',
    providerId: 'route',
  })
  expect(prepared.measurement.output).toMatchObject({
    capSupport: 'supported',
    effectiveCap: 123,
    configuredCap: 123,
  })
  const confirmations = []
  const events = []
  for await (const event of prepared.stream({
    confirmExecution(confirmation) {
      confirmations.push(confirmation)
    },
  }))
    events.push(event)
  expect(loads).toEqual([])
  expect(captured).toHaveLength(1)
  const call = captured[0]
  expect(call.url).toBe('https://gateway.example.test/v1/responses')
  expect(call.init.method).toBe('POST')
  expect(call.init.redirect).toBeUndefined()
  expect(call.headers.get('authorization')).toBe('Bearer key')
  expect(call.headers.get('x-fixture')).toBe('yes')
  expect(call.headers.get('content-type')).toBe('application/json')
  expect(call.body).toMatchObject({
    model: 'model-x',
    instructions: 'system',
    input: [{ role: 'user', content: 'hello' }],
    stream: true,
    temperature: 0.2,
    reasoning: { effort: 'low', summary: 'auto' },
    max_output_tokens: 123,
    tools: [],
  })
  expect(confirmations).toHaveLength(1)
  expect(confirmations[0].identity).toEqual(identity)
  expect(events.find((event) => event.type === 'text/chunk')?.text).toBe('neo-responses-ok')
  expect(events.find((event) => event.type === 'usage')?.usage).toMatchObject({
    inputTokens: 11,
    outputTokens: 3,
  })
  expect(events.at(-1)).toEqual({ type: 'end' })

  const runtimeOptions = {
    endpoint: 'https://bedrock.invalid',
    credentials: { accessKeyId: 'test-access', secretAccessKey: 'test-secret' },
    requestHandler: {
      async handle() {
        throw new Error('unexpected transport')
      },
      destroy() {},
    },
  }
  const bedrock = build(
    {
      name: 'aws',
      displayName: 'AWS',
      protocol: 'bedrock',
      executionIdentity: identity,
      inputModalities: ['text'],
      region: 'us-west-2',
      profile: 'fixture-profile',
      runtimeOptions,
    },
    'claude',
  )
  const beforeBedrock = loads.length
  const preparedBedrock = await bedrock.prepare({ messages: [], tools: [], systemPrompt: '', signal: new AbortController().signal })
  expect(loads).toHaveLength(beforeBedrock)
  expect(preparedBedrock.validation).toMatchObject({
    route: 'bedrock',
    contract: 'bedrock-v1',
  })
  expect(preparedBedrock.measurement.packet.sizeKind).toBe('sdk-command-estimate')
  expect(preparedBedrock.measurement.input).toMatchObject({
    protocol: 'bedrock',
    modelId: 'claude',
    providerId: 'aws',
  })
  expect(preparedBedrock.measurement.output.capSupport).toBe('supported')
  expect(Object.getOwnPropertyDescriptor(bedrock, 'dispose')).toMatchObject({
    enumerable: false,
    configurable: false,
    writable: false,
  })
  await bedrock.dispose()
})

test('owns modelWait timeout and activity behavior around the real Neo Responses adapter without importing the legacy seam', async () => {
  const loads = []
  const fetch = async (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    })
  const client = createLegacyModelClientBuilder(async (entry) => {
    loads.push(entry)
    throw new Error('Responses must not load a legacy adapter: ' + entry)
  }, { fetch })(
    {
      name: 'wait',
      displayName: 'Wait',
      protocol: 'openai-responses',
      baseUrl: 'https://gateway.example.test/v1',
      apiKey: 'synthetic',
      modelWait: { firstResponseMs: 25, progressMs: 25 },
    },
    'model',
  )
  const prepared = await client.prepare(responsesRequest())
  expect(prepared.validation).toMatchObject({ route: 'openai-responses', contract: 'responses-v1' })
  const events = []
  let failure
  try {
    for await (const event of prepared.stream()) events.push(event)
  } catch (error) {
    failure = error
  }
  expect(loads).toEqual([])
  expect(failure).toMatchObject({ code: 'TIMEOUT', phase: 'first-response' })
  expect(failure.message).toBe('Model request timed out waiting for first response')
  expect(events.some((event) => event.type === 'activity' && event.activity.phase === 'connecting')).toBe(true)
})

test('retries retryable Neo Responses failures with the configured policy and preserves prepared fields', async () => {
  let attempts = 0
  const fetch = async () => {
    attempts += 1
    if (attempts === 1)
      return new Response(JSON.stringify({ error: { message: 'rate limited' } }), {
        status: 429,
        headers: { 'content-type': 'application/json' },
      })
    return responsesTextResponse('retried')
  }
  const client = createLegacyModelClientBuilder(async () => {
    throw new Error('Responses must not load a legacy adapter')
  }, { fetch })(
    {
      name: 'retry',
      displayName: 'Retry',
      protocol: 'openai-responses',
      baseUrl: 'https://gateway.example.test/v1',
      apiKey: 'synthetic',
      retryPolicy: {
        mode: 'normal',
        maxRetries: 1,
        retryableCodes: ['RATE_LIMIT'],
        backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
      },
    },
    'model',
  )
  const prepared = await client.prepare(responsesRequest())
  expect(prepared.validation).toMatchObject({
    version: 1,
    route: 'openai-responses',
    contract: 'responses-v1',
    coverage: 'final-protocol',
  })
  expect(prepared.retryPolicy).toEqual({ mode: 'normal', maxRetries: 1 })
  const events = []
  for await (const event of prepared.stream()) events.push(event)
  expect(attempts).toBe(2)
  expect(events.map((event) => event.type)).toEqual([
    'retry',
    'retry',
    'retry',
    'text/chunk',
    'usage',
    'end',
  ])
  expect(events[0].retry).toMatchObject({ phase: 'waiting', attempt: 1, maxRetries: 1, code: 'RATE_LIMIT' })
  expect(events[1].retry).toMatchObject({ phase: 'attempting', attempt: 1 })
  expect(events[2].retry).toMatchObject({ phase: 'recovered', attempt: 1 })
  expect(events[3].text).toBe('retried')
})

test('stream-only clients get a fallback prepared request and enforce wait timeout through the focused waiting wrapper', async () => {
  const raw = {
    async *stream() {
      await new Promise(() => {})
    },
  }
  const guarded = createWaitingGuard(raw, { firstResponseMs: 25, progressMs: 25 })
  const prepared = await guarded.prepare({ messages: [], signal: new AbortController().signal })
  expect(prepared.measurement.input.coverage).toBe('neutral-only')
  expect(typeof prepared.withOutputCap).toBe('function')
  let failure
  try {
    for await (const event of prepared.stream()) void event
  } catch (error) {
    failure = error
  }
  expect(failure).toMatchObject({ code: 'TIMEOUT', phase: 'first-response' })
})

test('stream-only clients retry through fallback prepared requests and the focused waiting guard', async () => {
  let attempts = 0
  const raw = {
    async *stream() {
      attempts += 1
      if (attempts === 1) {
        yield { type: 'error', error: Object.assign(new Error('rate limited'), { code: 'RATE_LIMIT' }) }
        return
      }
      yield { type: 'text/chunk', text: 'stream-only-retried' }
      yield { type: 'end' }
    },
  }
  const guarded = createWaitingGuard(raw, { firstResponseMs: 1000, progressMs: 1000 })
  const retrying = createRetryingClient(
    guarded,
    resolveRetryPolicy({
      mode: 'normal',
      maxRetries: 1,
      retryableCodes: ['RATE_LIMIT'],
      backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
    }),
  )
  const prepared = await retrying.prepare({ messages: [], signal: new AbortController().signal })
  expect(prepared.measurement.input.coverage).toBe('neutral-only')
  const events = []
  for await (const event of prepared.stream()) events.push(event)
  expect(attempts).toBe(2)
  expect(events.filter((event) => event.type === 'retry').map((event) => event.retry.phase)).toEqual([
    'waiting',
    'attempting',
    'recovered',
  ])
  expect(events.find((event) => event.type === 'text/chunk')?.text).toBe('stream-only-retried')
})

test('a waiting guard carries the original limit to the retry owner without leaking it to the raw client', async () => {
  const calls = []
  const raw = {
    async *stream(request) {
      calls.push(request)
      yield { type: 'error', error: Object.assign(Error('fixture'), { code: 'SERVER', httpStatus: 503 }) }
    },
  }
  const retrying = createRetryingClient(raw, resolveRetryPolicy({
    mode: 'normal', maxRetries: 5, backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
  }))
  const prepared = await createWaitingGuard(retrying, { firstResponseMs: 2000, progressMs: 2000 })
    .prepare({ messages: [], signal: new AbortController().signal })
  const run = retryBudget => Array.fromAsync(prepared.stream({ retryBudget }))
  await expect(run({ retriesUsed: 1, maxRetries: '2' })).rejects.toMatchObject({ code: 'MODEL_RETRY_UNCONFIRMED' })
  expect(calls).toHaveLength(0)
  await expect(run({ retriesUsed: 2, maxRetries: 2 })).rejects.toMatchObject({ code: 'SERVER' })
  expect(calls).toHaveLength(1)
  expect(calls[0]).not.toHaveProperty('retryBudget')
})

test('cancellation during retry backoff stops without another attempt through the focused retrying wrapper', async () => {
  let attempts = 0
  const raw = {
    async *stream() {
      attempts += 1
      yield { type: 'error', error: Object.assign(new Error('rate limited'), { code: 'RATE_LIMIT' }) }
    },
  }
  const retrying = createRetryingClient(
    raw,
    resolveRetryPolicy({
      mode: 'normal',
      maxRetries: 2,
      retryableCodes: ['RATE_LIMIT'],
      backoff: { initialDelayMs: 1000, maxDelayMs: 1000, jitterRatio: 0 },
    }),
  )
  const controller = new AbortController()
  const prepared = await retrying.prepare({ signal: controller.signal })
  const events = []
  let failure
  try {
    for await (const event of prepared.stream()) {
      events.push(event)
      if (event.type === 'retry' && event.retry.phase === 'waiting') controller.abort()
    }
  } catch (error) {
    failure = error
  }
  expect(failure).toMatchObject({ name: 'AbortError' })
  expect(attempts).toBe(1)
  expect(events.map((event) => event.type)).toEqual(['retry'])
  expect(events[0].retry.delayMs).toBe(1000)
})

test.each([
  ['wait', { modelWait: { firstResponseMs: 1000, progressMs: 1000 } }],
  [
    'wait+retry',
    {
      modelWait: { firstResponseMs: 1000, progressMs: 1000 },
      retryPolicy: {
        mode: 'normal',
        maxRetries: 1,
        retryableCodes: ['RATE_LIMIT'],
        backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
      },
    },
  ],
])(
  'Neo Responses request and control callbacks execute once through new %s wrappers',
  async (_label, wrapperProfile) => {
    const counts = { validate: [], issue: [], confirm: [] }
    const callbacks = (side) => ({
      validateBeforeTransport: () => counts.validate.push(side),
      onTransportIssue: () => counts.issue.push(side),
      confirmExecution: () => counts.confirm.push(side),
    })
    const calls = []
    const loads = []
    const fetch = async (url, init) => {
      calls.push({ url: String(url), init })
      return responsesTextResponse('ok')
    }
    const client = createLegacyModelClientBuilder(
      async (entry) => {
        loads.push(entry)
        throw new Error('Responses must not load a legacy adapter: ' + entry)
      },
      { fetch },
    )(
      {
        name: 'callbacks',
        displayName: 'Callbacks',
        protocol: 'openai-responses',
        baseUrl: 'https://gateway.example.test/v1',
        apiKey: 'synthetic',
        ...wrapperProfile,
      },
      'model',
    )
    const prepared = await client.prepare({
      ...responsesRequest(),
      ...callbacks('request'),
    })
    const events = []
    for await (const event of prepared.stream(callbacks('control'))) events.push(event)
    expect(events.filter((event) => event.type !== 'activity').at(-1)).toEqual({ type: 'end' })
    expect(counts).toEqual({
      validate: ['request', 'control'],
      issue: ['request', 'control'],
      confirm: ['request', 'control'],
    })
    expect(loads).toEqual([])
    expect(calls).toHaveLength(1)
    expect(String(calls[0].url)).toBe('https://gateway.example.test/v1/responses')
  },
)

test('Neo Responses wrappers preserve callback isolation and validation throw semantics', async () => {
  const makeClient = async (requestCallbacks, controlCallbacks, fetch) => {
    const client = createLegacyModelClientBuilder(
      async () => {
        throw new Error('Responses must not load a legacy adapter')
      },
      { fetch },
    )(
      {
        name: 'callbacks-edge',
        displayName: 'Callbacks edge',
        protocol: 'openai-responses',
        baseUrl: 'https://gateway.example.test/v1',
        apiKey: 'synthetic',
        modelWait: { firstResponseMs: 1000, progressMs: 1000 },
        retryPolicy: {
          mode: 'normal',
          maxRetries: 1,
          retryableCodes: ['RATE_LIMIT'],
          backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
        },
      },
      'model',
    )
    const prepared = await client.prepare({
      ...responsesRequest(),
      ...requestCallbacks,
    })
    return prepared.stream(controlCallbacks)
  }
  // A throwing liveness observer is isolated and does not suppress the other observer or execution.
  const isolated = []
  const isolatedFetch = async () => {
    isolated.push('executed')
    return responsesTextResponse('isolated-ok')
  }
  const isolatedStream = makeClient(
    {
      onTransportIssue: () => {
        isolated.push('request')
        throw new Error('observer failure')
      },
    },
    { onTransportIssue: () => isolated.push('control') },
    isolatedFetch,
  )
  const isolatedEvents = []
  for await (const event of await isolatedStream) isolatedEvents.push(event)
  expect(isolated).toEqual(['request', 'control', 'executed'])
  expect(isolatedEvents.filter((event) => event.type !== 'activity').at(-1)).toEqual({ type: 'end' })
  expect(isolatedEvents.find((event) => event.type === 'text/chunk')?.text).toBe('isolated-ok')
  // A validation throw is not isolated: it stops before the other validator and before execution.
  const validation = []
  const marker = Object.assign(new Error('validation rejected'), { code: 'INVALID_ARGUMENT' })
  const validationFetch = async () => {
    validation.push('executed')
    return responsesTextResponse('must-not-run')
  }
  const validationStream = makeClient(
    {
      validateBeforeTransport: () => {
        validation.push('request')
        throw marker
      },
    },
    { validateBeforeTransport: () => validation.push('control') },
    validationFetch,
  )
  let failure
  try {
    for await (const event of await validationStream) void event
  } catch (error) {
    failure = error
  }
  expect(failure).toBe(marker)
  expect(validation).toEqual(['request'])
})

if (legacyOracle) {
  const oldSeam = async () => {
    const from = createRequire(path.join(path.resolve(legacyOracle), 'cli', 'package.json'))
    return import(pathToFileURL(from.resolve('@i-harness/llm-seam')).href)
  }

  test('retry classification and policy resolution match the old llm-seam implementation', async () => {
    const seam = await oldSeam()
    const report = {
      version: 1,
      route: 'openai-compatible',
      contract: 'chat-v1',
      status: 'invalid',
      coverage: 'final-protocol',
      native: 'absent',
      issues: [{ rule: 'output-range', site: 'generation' }],
      gaps: [],
      omittedIssueCount: 0,
    }
    const shapes = [
      new Error('The selected model is at capacity'),
      Object.assign(new Error('upstream busy'), {
        code: 'server_error',
        modelFailure: { reason: 'output-limit' },
      }),
      Object.assign(new Error('rate limited'), {
        code: 'rate_limit_exceeded',
        modelFailure: { reason: 'output-limit' },
      }),
      Object.assign(new Error('bad request'), {
        code: 'invalid_request_error',
        modelFailure: { code: 'INVALID_ARGUMENT', reason: 'output-limit', validation: report },
      }),
      Object.assign(new Error('oops'), {
        modelFailure: { code: 'NOT_A_REAL_CODE', reason: 'schema' },
      }),
      Object.assign(new Error('rate limit from text'), { modelFailure: { code: 'MYSTERY' } }),
      Object.assign(new Error('quota exceeded'), { httpStatus: 500 }),
      { name: 'AbortError', message: 'aborted' },
      { name: 'SSEParseError', message: 'syntax' },
      { code: 'context_length_exceeded', message: 'x' },
      { message: 'prompt is too long' },
      { code: 'invalid_api_key', httpStatus: 503, message: 'x' },
      'model is at capacity',
    ]
    for (const shape of shapes) {
      expect(retryErrorCode(shape), JSON.stringify(shape)).toBe(seam.retryErrorCode(shape))
    }
    expect(resolveRetryPolicy()).toEqual(seam.resolveRetryPolicy())
    for (const policy of [
      { mode: 'normal' },
      { mode: 'normal', maxRetries: 0, retryableCodes: ['RATE_LIMIT'], backoff: { initialDelayMs: 2, maxDelayMs: 9, jitterRatio: 0 } },
      { mode: 'always', backoff: { initialDelayMs: 3, maxDelayMs: 4 } },
    ]) {
      expect(resolveRetryPolicy(policy)).toEqual(seam.resolveRetryPolicy(policy))
    }
    for (const invalid of [
      { mode: 'normal', maxRetries: -1 },
      { mode: 'normal', retryableCodes: [] },
      { mode: 'normal', retryableCodes: ['A', 'A'] },
      { mode: 'always', backoff: { initialDelayMs: 0 } },
      { mode: 'weird' },
    ]) {
      expect(() => resolveRetryPolicy(invalid)).toThrow()
      let oldMessage
      try {
        seam.resolveRetryPolicy(invalid)
      } catch (error) {
        oldMessage = error.message
      }
      expect(() => resolveRetryPolicy(invalid)).toThrow(oldMessage)
    }
  })
}
