import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import {
  createLegacyModelClientBuilder,
  createLegacyProtocolRegistry,
  resolveRetryPolicy,
  retryErrorCode,
} from '../src/legacy-model-bridge.mjs'

const gateway = process.env.IH_AUDIT_GATEWAY

const identity = Object.freeze({
  version: 1,
  runtimeId: 'runtime',
  bindingLifetimeId: 'binding',
  authEpoch: 'epoch',
  scope: 'binding-credential',
  coldCompatible: false,
})

function fakeAdapter(captured, streamFactory) {
  return new Proxy(
    {},
    {
      get(_target, property) {
        if (typeof property !== 'string' || !property.startsWith('create')) return undefined
        return (config) => {
          captured.push({ factory: property, config })
          return {
            async prepare(request) {
              return {
                measurement: { marker: 'measurement' },
                validation: { marker: 'validation' },
                retryPolicy: { mode: 'off', maxRetries: 0 },
                withOutputCap(cap) {
                  return this
                },
                stream: (control) => streamFactory(control ?? request, config),
              }
            },
            stream: (request) => streamFactory(request, config),
          }
        }
      },
    },
  )
}

test('registry is empty and the builder loads only the selected registered adapter with the legacy config shape', async () => {
  const registry = createLegacyProtocolRegistry()
  expect(registry.list()).toEqual([])
  expect(registry.get('anything')).toBeUndefined()
  const captured = []
  const loads = []
  const resolveCodexAuth = async () => ({ accessToken: 'token', accountId: 'account' })
  const adapter = fakeAdapter(captured, async function* () {
    yield { type: 'end' }
  })
  const load = async (entry) => {
    loads.push(entry)
    return adapter
  }
  const build = createLegacyModelClientBuilder(load)
  const base = {
    name: 'route',
    displayName: 'Route',
    baseUrl: 'https://fixture.invalid/v1',
    apiKey: 'key',
    executionIdentity: identity,
    inputModalities: ['text', 'image'],
    promptCache: { mode: 'automatic', retention: '5m' },
    headers: { 'x-fixture': 'yes' },
  }
  const cases = [
    [
      'responses',
      {
        ...base,
        protocol: 'openai-responses',
        codexSubscription: true,
        resolveCodexAuth,
      },
      'llm-openai',
      'createOpenAIClient',
    ],
    [
      'chat',
      {
        ...base,
        protocol: 'openai-compatible',
        maxTokensField: 'max_completion_tokens',
        usageInStream: false,
      },
      'llm-openai-compatible',
      'createOpenAICompatibleClient',
    ],
    [
      'messages',
      { ...base, protocol: 'anthropic-messages' },
      'llm-anthropic',
      'createAnthropicClient',
    ],
    ['gemini', { ...base, protocol: 'gemini' }, 'llm-gemini', 'createGeminiClient'],
  ]
  for (const [label, profile, entry, factory] of cases) {
    const before = loads.length
    const client = build(profile, 'model-x', { reasoning: 'high' })
    expect(loads).toHaveLength(before)
    const prepared = await client.prepare({ signal: new AbortController().signal })
    expect(prepared.measurement).toEqual({ marker: 'measurement' })
    expect(loads).toHaveLength(before + 1)
    expect(loads.at(-1)).toBe(entry)
    const last = captured.at(-1)
    expect(last.factory).toBe(factory)
    expect(last.config).toMatchObject({
      apiKey: 'key',
      baseUrl: base.baseUrl,
      model: 'model-x',
      providerId: 'route',
      executionIdentity: identity,
      options: { reasoning: 'high' },
      inputModalities: ['text', 'image'],
      promptCache: profile.promptCache,
      headers: profile.headers,
    })
    if (label === 'responses') {
      expect(last.config.codexSubscription).toBe(true)
      expect(last.config.resolveCodexAuth).toBe(resolveCodexAuth)
    }
    if (label === 'chat') {
      expect(last.config.maxTokensField).toBe('max_completion_tokens')
      expect(last.config.usageInStream).toBe(false)
    }
  }
  const runtimeOptions = { endpoint: 'https://bedrock.invalid' }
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
  await bedrock.prepare({})
  expect(loads.at(-1)).toBe('llm-bedrock')
  expect(captured.at(-1)).toMatchObject({
    factory: 'createBedrockClient',
    config: {
      model: 'claude',
      providerId: 'aws',
      executionIdentity: identity,
      inputModalities: ['text'],
      region: 'us-west-2',
      profile: 'fixture-profile',
      runtimeOptions,
    },
  })
})

test('owns modelWait timeout and activity behavior without importing the legacy seam', async () => {
  const loads = []
  const adapter = fakeAdapter([], () => (async function* () {
    await new Promise(() => {})
  })())
  const load = async (entry) => {
    loads.push(entry)
    return adapter
  }
  const client = createLegacyModelClientBuilder(load)(
    {
      name: 'wait',
      displayName: 'Wait',
      protocol: 'openai-compatible',
      modelWait: { firstResponseMs: 25, progressMs: 25 },
    },
    'model',
  )
  const prepared = await client.prepare({ signal: new AbortController().signal })
  const events = []
  let failure
  try {
    for await (const event of prepared.stream()) events.push(event)
  } catch (error) {
    failure = error
  }
  expect(loads).toEqual(['llm-openai-compatible'])
  expect(failure).toMatchObject({ code: 'TIMEOUT', phase: 'first-response' })
  expect(failure.message).toBe('Model request timed out waiting for first response')
  expect(events.some((event) => event.type === 'activity' && event.activity.phase === 'connecting')).toBe(true)
})

test('retries retryable failures with the configured policy and preserves prepared fields', async () => {
  let attempts = 0
  const adapter = fakeAdapter([], () => (async function* () {
    attempts += 1
    if (attempts === 1) {
      yield { type: 'error', error: Object.assign(new Error('rate limited'), { code: 'RATE_LIMIT' }) }
      return
    }
    yield { type: 'text/chunk', text: 'retried' }
    yield { type: 'end' }
  })())
  const client = createLegacyModelClientBuilder(async () => adapter)(
    {
      name: 'retry',
      displayName: 'Retry',
      protocol: 'openai-compatible',
      retryPolicy: {
        mode: 'normal',
        maxRetries: 1,
        retryableCodes: ['RATE_LIMIT'],
        backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
      },
    },
    'model',
  )
  const prepared = await client.prepare({ signal: new AbortController().signal })
  expect(prepared.validation).toEqual({ marker: 'validation' })
  expect(prepared.retryPolicy).toEqual({ mode: 'normal', maxRetries: 1 })
  const events = []
  for await (const event of prepared.stream()) events.push(event)
  expect(attempts).toBe(2)
  expect(events.map((event) => event.type)).toEqual(['retry', 'retry', 'retry', 'text/chunk', 'end'])
  expect(events[0].retry).toMatchObject({ phase: 'waiting', attempt: 1, maxRetries: 1, code: 'RATE_LIMIT' })
  expect(events[1].retry).toMatchObject({ phase: 'attempting', attempt: 1 })
  expect(events[2].retry).toMatchObject({ phase: 'recovered', attempt: 1 })
  expect(events[3].text).toBe('retried')
})

test('stream-only clients get a fallback prepared request and enforce wait timeout', async () => {
  const raw = {
    async *stream() {
      await new Promise(() => {})
    },
  }
  const client = createLegacyModelClientBuilder(async () => ({
    createOpenAICompatibleClient: () => raw,
  }))(
    {
      name: 'stream-only-wait',
      displayName: 'Stream only wait',
      protocol: 'openai-compatible',
      modelWait: { firstResponseMs: 25, progressMs: 25 },
    },
    'model',
  )
  const prepared = await client.prepare({ messages: [], signal: new AbortController().signal })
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

test('stream-only clients retry through fallback prepared requests and waiting guard', async () => {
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
  const client = createLegacyModelClientBuilder(async () => ({
    createOpenAICompatibleClient: () => raw,
  }))(
    {
      name: 'stream-only-retry',
      displayName: 'Stream only retry',
      protocol: 'openai-compatible',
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
  const prepared = await client.prepare({ messages: [], signal: new AbortController().signal })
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

test('cancellation during retry backoff stops without another attempt', async () => {
  let attempts = 0
  const adapter = fakeAdapter([], () => (async function* () {
    attempts += 1
    yield { type: 'error', error: Object.assign(new Error('rate limited'), { code: 'RATE_LIMIT' }) }
  })())
  const client = createLegacyModelClientBuilder(async () => adapter)(
    {
      name: 'retry-cancel',
      displayName: 'Retry cancel',
      protocol: 'openai-compatible',
      retryPolicy: {
        mode: 'normal',
        maxRetries: 2,
        retryableCodes: ['RATE_LIMIT'],
        backoff: { initialDelayMs: 1000, maxDelayMs: 1000, jitterRatio: 0 },
      },
    },
    'model',
  )
  const controller = new AbortController()
  const prepared = await client.prepare({ signal: controller.signal })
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

if (gateway) {
  const oldSeam = async () => {
    const from = createRequire(path.join(path.resolve(gateway), 'cli', 'package.json'))
    return import(pathToFileURL(from.resolve('@i-harness/llm-seam')).href)
  }
  const callbackControl = (seam, onExecute) =>
    seam.preparedModelClient(async (request) => {
      const prepared = {
        measurement: { input: {}, output: {}, packet: {} },
        retryPolicy: { mode: 'off', maxRetries: 0 },
        withOutputCap() {
          return prepared
        },
        async *stream(control) {
          const actual = seam.preparedControls(request, control)
          yield* onExecute(actual)
        },
      }
      return prepared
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
    'real legacy preparedControls callbacks execute once through new %s wrappers',
    async (_label, wrapperProfile) => {
      const seam = await oldSeam()
      const counts = { validate: [], issue: [], confirm: [] }
      const callbacks = (side) => ({
        validateBeforeTransport: () => counts.validate.push(side),
        onTransportIssue: () => counts.issue.push(side),
        confirmExecution: () => counts.confirm.push(side),
      })
      const raw = callbackControl(seam, async function* (control) {
        control.validateBeforeTransport?.()
        control.onTransportIssue?.()
        control.confirmExecution?.({})
        yield { type: 'end' }
      })
      const client = createLegacyModelClientBuilder(async () => ({
        createOpenAICompatibleClient: () => raw,
      }))(
        {
          name: 'callbacks',
          displayName: 'Callbacks',
          protocol: 'openai-compatible',
          ...wrapperProfile,
        },
        'model',
      )
      const prepared = await client.prepare({
        messages: [],
        signal: new AbortController().signal,
        ...callbacks('request'),
      })
      const events = []
      for await (const event of prepared.stream(callbacks('control'))) events.push(event)
      expect(events.at(-1)).toEqual({ type: 'end' })
      expect(counts).toEqual({
        validate: ['request', 'control'],
        issue: ['request', 'control'],
        confirm: ['request', 'control'],
      })
    },
  )

  test('real legacy preparedControls preserves callback isolation and validation throw semantics', async () => {
    const seam = await oldSeam()
    const makeClient = async (requestCallbacks, controlCallbacks, execute) => {
      const raw = callbackControl(seam, execute)
      const client = createLegacyModelClientBuilder(async () => ({
        createOpenAICompatibleClient: () => raw,
      }))(
        {
          name: 'callbacks-edge',
          displayName: 'Callbacks edge',
          protocol: 'openai-compatible',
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
        messages: [],
        signal: new AbortController().signal,
        ...requestCallbacks,
      })
      return prepared.stream(controlCallbacks)
    }
    // A throwing liveness observer is isolated and does not suppress the other observer or execution.
    const isolated = []
    const isolatedStream = makeClient(
      {
        onTransportIssue: () => {
          isolated.push('request')
          throw new Error('observer failure')
        },
      },
      { onTransportIssue: () => isolated.push('control') },
      async function* (control) {
        control.onTransportIssue?.()
        isolated.push('executed')
        yield { type: 'end' }
      },
    )
    const isolatedEvents = []
    for await (const event of await isolatedStream) isolatedEvents.push(event)
    expect(isolated).toEqual(['request', 'control', 'executed'])
    expect(isolatedEvents.filter((event) => event.type !== 'activity')).toEqual([{ type: 'end' }])
    // A validation throw is not isolated: it stops before the other validator and before execution.
    const validation = []
    const marker = Object.assign(new Error('validation rejected'), { code: 'INVALID_ARGUMENT' })
    const validationStream = makeClient(
      {
        validateBeforeTransport: () => {
          validation.push('request')
          throw marker
        },
      },
      { validateBeforeTransport: () => validation.push('control') },
      async function* (control) {
        control.validateBeforeTransport?.()
        validation.push('executed')
        yield { type: 'end' }
      },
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
