import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http2'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { crc32 } from 'node:zlib'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'
import { createModelRuntime } from '@ih-neo/model-runtime'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import {
  emptyRegistry,
  memoryConfigStore,
  memoryCredentials,
} from '../../model-runtime/test/helpers.mjs'
import { openRuntime, runtimeEntries } from '../src/runtime-modules.mjs'
import { selectModel, modelDirectory } from '../src/model.mjs'
import { createLegacyModelClientBuilder } from '../src/legacy-model-bridge.mjs'
import { contextReference } from '../src/context-reference.mjs'
import { setModelRuntimeFactoryForTest } from '../src/model-runtime-host.mjs'

const profileId = 'aws-proof'
const modelId = 'claude-proof'
const identity = Object.freeze({
  version: 1,
  runtimeId: 'runtime-proof',
  bindingLifetimeId: 'binding-proof',
  authEpoch: 'epoch-proof',
  scope: 'binding-credential',
  coldCompatible: false,
})
const fakeCredentials = {
  accessKeyId: 'proof-access-key',
  secretAccessKey: 'proof-secret-key',
}
const streamHeaders = {
  'content-type': 'application/vnd.amazon.eventstream',
  'x-amzn-requestid': 'aws-proof-request',
}

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

function eventFrame(type, payload) {
  const fields = Object.entries({
    ':message-type': 'event',
    ':event-type': type,
    ':content-type': 'application/json',
  }).map(([name, value]) => {
    const key = Buffer.from(name)
    const data = Buffer.from(value)
    const length = Buffer.alloc(2)
    length.writeUInt16BE(data.length)
    return Buffer.concat([Buffer.from([key.length]), key, Buffer.from([7]), length, data])
  })
  const headers = Buffer.concat(fields)
  const body = Buffer.from(JSON.stringify(payload))
  const prelude = Buffer.alloc(12)
  prelude.writeUInt32BE(16 + headers.length + body.length)
  prelude.writeUInt32BE(headers.length, 4)
  prelude.writeUInt32BE(crc32(prelude.subarray(0, 8)), 8)
  const frame = Buffer.concat([prelude, headers, body])
  const end = Buffer.alloc(4)
  end.writeUInt32BE(crc32(frame))
  return Buffer.concat([frame, end])
}

function eventStreamFrames(text = 'neo-bedrock-ok', usage = { inputTokens: 12, outputTokens: 3, cacheReadInputTokens: 5, cacheWriteInputTokens: 2, totalTokens: 20 }) {
  return [
    eventFrame('messageStart', { role: 'assistant' }),
    eventFrame('contentBlockDelta', { contentBlockIndex: 0, delta: { text } }),
    eventFrame('contentBlockStop', { contentBlockIndex: 0 }),
    eventFrame('messageStop', { stopReason: 'end_turn' }),
    eventFrame('metadata', { usage }),
  ]
}

function bedrockHandler(options = {}) {
  const state = { requests: [], destroyed: 0 }
  const handler = {
    async handle(request, handlerOptions = {}) {
      const chunks = []
      for await (const chunk of request.body ?? []) {
        chunks.push(typeof chunk === 'number' ? Buffer.from([chunk]) : Buffer.from(chunk))
      }
      const entry = {
        method: request.method,
        hostname: request.hostname,
        path: request.path,
        query: request.query,
        headers: request.headers,
        body: Buffer.concat(chunks).toString('utf8'),
        abortSignal: handlerOptions.abortSignal,
        isEventStream: handlerOptions.isEventStream,
      }
      state.requests.push(entry)
      if (options.onRequest) await options.onRequest(request, handlerOptions, entry)
      if (options.respond) return options.respond(request, handlerOptions, entry)
      return {
        response: {
          statusCode: 200,
          headers: streamHeaders,
          body: Readable.from(options.frames ?? eventStreamFrames(options.text)),
        },
      }
    },
    destroy() {
      state.destroyed += 1
    },
  }
  return { handler, state }
}

function bedrockRequest(overrides = {}) {
  return {
    systemPrompt: 'System.',
    tools: [],
    messages: [{ role: 'user', content: 'hello' }],
    signal: new AbortController().signal,
    ...overrides,
  }
}

async function collect(stream) {
  const events = []
  for await (const event of stream) events.push(event)
  return events
}

async function profileBedrock({
  handler,
  state,
  template: templateOverrides = {},
  credentialRefs = {},
  waitRef = { current: { firstResponseSeconds: 300, progressSeconds: 300 } },
} = {}) {
  const transport = handler ? { handler, state } : bedrockHandler()
  const actualHandler = handler ?? transport.handler
  const actualState = state ?? transport.state
  const template = {
    name: profileId,
    displayName: 'AWS Proof',
    protocol: 'bedrock',
    region: 'us-west-2',
    profile: 'neo-bedrock-proof',
    runtimeOptions: { requestHandler: actualHandler },
    executionIdentity: identity,
    models: [modelId],
    defaultModel: modelId,
    inputModalities: ['text'],
    ...templateOverrides,
  }
  const load = vi.fn(async (entry) => {
    throw new Error('Legacy runtime entry must not load for Bedrock: ' + entry)
  })
  const bridge = createLegacyModelClientBuilder(load)
  const built = []
  const runtime = createModelRuntime({
    configStore: memoryConfigStore({
      providers: {},
      defaultModel: { provider: profileId, model: modelId },
    }),
    credentials: memoryCredentials(credentialRefs),
    registry: {
      list: () => [template],
      get: (name) => (name === profileId ? template : undefined),
    },
    buildClient(profile, model, extra) {
      built.push({ profile, model })
      return bridge(profile, model, extra)
    },
    readModelWait: async () => waitRef.current,
    readModelRetryLimit: async () => 5,
  })
  return { runtime, load, built, state: actualState, handler: actualHandler, template, waitRef }
}

async function installAwsProfileFixture() {
  const dir = await mkdtemp(path.join(tmpdir(), 'neo-bedrock-proof-aws-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const config = path.join(dir, 'config')
  const credentials = path.join(dir, 'credentials')
  await writeFile(config, '[profile neo-bedrock-proof]\nregion = eu-central-1\n')
  await writeFile(
    credentials,
    '[neo-bedrock-proof]\naws_access_key_id = profile-access-key\naws_secret_access_key = profile-secret-key\n',
  )
  vi.stubEnv('AWS_CONFIG_FILE', config)
  vi.stubEnv('AWS_SHARED_CREDENTIALS_FILE', credentials)
  delete process.env.AWS_PROFILE
  vi.stubEnv('AWS_PROFILE', '')
}

test('runtimeEntries is empty and runtime.load rejects retired llm-bedrock and llm-openai even though the gateway fixture still stores them', async () => {
  expect(runtimeEntries).toEqual([])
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
  await expect(injected('llm-bedrock')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
  expect(requested).toEqual([])
  await expect(injected('llm-openai')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
  expect(requested).toEqual([])
  if (process.env.IH_AUDIT_GATEWAY) {
    const gatewayLoad = await openRuntime(process.env.IH_AUDIT_GATEWAY)
    onTestFinished(() => gatewayLoad.close())
    await expect(gatewayLoad('llm-bedrock')).rejects.toMatchObject({
      code: 'RUNTIME_ENTRY_UNQUALIFIED',
    })
    await expect(gatewayLoad('llm-openai')).rejects.toMatchObject({
      code: 'RUNTIME_ENTRY_UNQUALIFIED',
    })
  }
})

test('bridge maps exactly the Neo Bedrock config fields, preserves native hooks/execution identity and uses the real SDK without host fetch', async () => {
  const { handler, state } = bedrockHandler({ text: 'bridge-neo-ok' })
  const systemFetch = vi.fn(() => {
    throw new Error('Bedrock must not use host fetch')
  })
  const globalFetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Bedrock must not use global fetch'))
  onTestFinished(() => globalFetch.mockRestore())
  const loads = []
  const builder = createLegacyModelClientBuilder(async (entry) => {
    loads.push(entry)
    throw new Error('Bedrock must not load legacy adapter')
  }, { fetch: systemFetch })
  const provider = {
    name: 'aws-bridge',
    displayName: 'AWS Bridge',
    protocol: 'bedrock',
    region: 'us-west-2',
    profile: 'neo-bedrock-proof',
    executionIdentity: identity,
    inputModalities: ['text'],
    runtimeOptions: {
      credentials: fakeCredentials,
      requestHandler: handler,
    },
  }
  await installAwsProfileFixture()
  const client = builder(provider, 'claude-bridge', { top_k: 9 })
  const descriptor = Object.getOwnPropertyDescriptor(client, 'validateBeforeSnapshot')
  expect(descriptor).toMatchObject({ enumerable: false, configurable: false, writable: false })
  expect(Object.getOwnPropertyDescriptor(client, 'dispose')).toMatchObject({
    enumerable: false,
    configurable: false,
    writable: false,
  })
  expect(() => {
    client.validateBeforeSnapshot = () => {}
  }).toThrow(TypeError)
  expect(client.executionIdentity).toBeUndefined()
  const prepared = await client.prepare(
    bedrockRequest({
      maxOutputTokens: 96,
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            {
              type: 'image',
              image: {
                mediaType: 'image/png',
                dataBase64:
                  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgljAAAABtAEyjrQGtAAAAAElFTkSuQmCC',
              },
            },
          ],
        },
      ],
    }),
  )
  expect(client.executionIdentity).toBe(identity)
  expect(loads).toEqual([])
  expect(prepared.measurement).toMatchObject({
    input: { protocol: 'bedrock', providerId: 'aws-bridge', modelId: 'claude-bridge' },
    packet: { sizeKind: 'sdk-command-estimate' },
    output: { capSupport: 'supported', effectiveCap: 96, configuredCap: 96 },
  })
  expect(prepared.validation).toMatchObject({
    version: 1,
    route: 'bedrock',
    contract: 'bedrock-v1',
    coverage: 'final-protocol',
  })
  const confirmations = []
  const events = await collect(
    prepared.stream({
      confirmExecution(confirmation) {
        confirmations.push(confirmation)
      },
    }),
  )
  expect(confirmations).toHaveLength(1)
  expect(confirmations[0].identity).toEqual(identity)
  expect(events.find((event) => event.type === 'text/chunk')?.text).toBe('bridge-neo-ok')
  expect(events.find((event) => event.type === 'usage')?.usage).toEqual({
    inputTokens: 12,
    outputTokens: 3,
    cacheReadTokens: 5,
    cacheCreationTokens: 2,
    inputTokenSemantics: 'excludes-cache',
  })
  expect(events.at(-1)).toEqual({ type: 'end' })
  expect(state.requests).toHaveLength(1)
  const sent = state.requests[0]
  expect(sent.method).toBe('POST')
  expect(sent.hostname).toBe('bedrock-runtime.us-west-2.amazonaws.com')
  expect(sent.path).toBe('/model/claude-bridge/converse-stream')
  expect(sent.headers.authorization).toMatch(
    /^AWS4-HMAC-SHA256 Credential=proof-access-key\/\d{8}\/us-west-2\/bedrock\/aws4_request/,
  )
  const body = JSON.parse(sent.body)
  expect(body.additionalModelRequestFields).toEqual({ top_k: 9 })
  expect(body.inferenceConfig).toEqual({ maxTokens: 96 })
  expect(body.messages).toEqual([
    {
      role: 'user',
      content: [
        { text: 'look' },
        { text: '[image omitted: model is text-only; base64:iVBORw0K]' },
      ],
    },
  ])
  expect(systemFetch).not.toHaveBeenCalled()
  expect(globalFetch).not.toHaveBeenCalled()
  await client.dispose()
  await client.dispose()
  expect(state.destroyed).toBe(1)
})

test('profile Bedrock selected facade auto-finalizes real SDK clients across prepare/stream, repeated streams and dispose', async () => {
  await installAwsProfileFixture()
  const { handler, state } = bedrockHandler({ text: 'profile-neo-ok' })
  const fixture = await profileBedrock({ handler, state })
  const restore = setModelRuntimeFactoryForTest(async () => fixture.runtime)
  onTestFinished(() => restore())
  const selected = await selectModel(fixture.load, {
    profile: profileId,
    model: modelId,
    maxOutputTokens: 128,
  })
  expect(selected.protocol).toBe('bedrock')
  expect(fixture.load).not.toHaveBeenCalled()
  expect(Object.getOwnPropertyDescriptor(selected, 'dispose')).toMatchObject({
    enumerable: false,
    configurable: false,
    writable: false,
  })
  expect(() => {
    selected.dispose = () => {}
  }).toThrow(TypeError)
  const prepared = await selected.prepare(bedrockRequest({ systemPrompt: 'profile system' }))
  expect(prepared.validation).toMatchObject({
    version: 1,
    route: 'bedrock',
    contract: 'bedrock-v1',
  })
  expect(prepared.measurement).toMatchObject({
    input: { protocol: 'bedrock', providerId: profileId, modelId },
    packet: { sizeKind: 'sdk-command-estimate' },
    output: { capSupport: 'supported', effectiveCap: 128, configuredCap: 128 },
  })
  expect(prepared.measurement).not.toHaveProperty('packet.bodyBytes')
  expect(state.destroyed).toBe(0)
  const first = await collect(prepared.stream())
  expect(first.find((event) => event.type === 'text/chunk')?.text).toBe('profile-neo-ok')
  expect(first.find((event) => event.type === 'usage')?.usage).toEqual({
    inputTokens: 12,
    outputTokens: 3,
    cacheReadTokens: 5,
    cacheCreationTokens: 2,
    inputTokenSemantics: 'excludes-cache',
  })
  expect(first.at(-1)).toEqual({ type: 'end' })
  expect(state.requests).toHaveLength(1)
  expect(state.requests[0].headers.authorization).toMatch(
    /^AWS4-HMAC-SHA256 Credential=profile-access-key\/\d{8}\/us-west-2\/bedrock\/aws4_request/,
  )
  expect(state.requests[0].path).toBe(`/model/${modelId}/converse-stream`)
  expect(JSON.parse(state.requests[0].body)).toMatchObject({
    system: [{ text: 'profile system' }],
    messages: [{ role: 'user', content: [{ text: 'hello' }] }],
    inferenceConfig: { maxTokens: 128 },
  })
  expect(state.destroyed).toBe(1)

  // The same prepared handle can be streamed again, but never against the
  // disposed SDK: the facade re-prepares on a fresh owned binding.
  const second = await collect(prepared.stream())
  expect(second.at(-1)).toEqual({ type: 'end' })
  expect(state.requests).toHaveLength(2)
  expect(state.destroyed).toBe(2)

  const direct = await collect(selected.stream(bedrockRequest()))
  expect(direct.at(-1)).toEqual({ type: 'end' })
  expect(state.requests).toHaveLength(3)
  expect(state.destroyed).toBe(3)

  const capped = await selected.prepare(bedrockRequest())
  const limited = capped.withOutputCap(64)
  expect(limited.measurement.output).toMatchObject({ effectiveCap: 64, configuredCap: 64 })
  const limitedEvents = await collect(limited.stream())
  expect(limitedEvents.at(-1)).toEqual({ type: 'end' })
  expect(state.requests).toHaveLength(4)
  expect(JSON.parse(state.requests[3].body).inferenceConfig).toEqual({ maxTokens: 64 })
  expect(state.destroyed).toBe(4)

  await Promise.all([selected.dispose(), selected.dispose()])
  await selected.dispose()
  expect(state.destroyed).toBe(4)
  await expect(selected.prepare(bedrockRequest())).rejects.toMatchObject({
    code: 'MODEL_CLIENT_DISPOSED',
  })
  await expect(collect(selected.stream(bedrockRequest()))).rejects.toMatchObject({
    code: 'MODEL_CLIENT_DISPOSED',
  })
})

test('abandoned selected clients and prepared-only inspections dispose their owned real SDK exactly once', async () => {
  await installAwsProfileFixture()
  const { handler, state } = bedrockHandler()
  const fixture = await profileBedrock({ handler, state })
  const restore = setModelRuntimeFactoryForTest(async () => fixture.runtime)
  onTestFinished(() => restore())
  const abandoned = await selectModel(fixture.load, {
    profile: profileId,
    model: modelId,
  })
  expect(state.destroyed).toBe(0)
  await abandoned.dispose()
  expect(state.destroyed).toBe(1)

  const inspected = await selectModel(fixture.load, {
    profile: profileId,
    model: modelId,
  })
  const prepared = await inspected.prepare(bedrockRequest())
  expect(prepared.measurement.packet.sizeKind).toBe('sdk-command-estimate')
  expect(state.destroyed).toBe(1)
  await inspected.dispose()
  await inspected.dispose()
  expect(state.destroyed).toBe(2)
  expect(state.requests).toHaveLength(0)
})

test('selected facade disposes the real SDK after safe SDK error and caller abort', async () => {
  await installAwsProfileFixture()
  const canary = 'sk-bedrock-canary-wiring-9f3a'
  const rejecting = bedrockHandler({
    respond() {
      return {
        response: {
          statusCode: 403,
          headers: {
            'content-type': 'application/json',
            'x-amzn-requestid': 'aws-wiring-error',
          },
          body: Readable.from([
            Buffer.from(
              JSON.stringify({
                message: `denied ${canary}`,
                __type: 'UnrecognizedClientException',
              }),
            ),
          ]),
        },
      }
    },
  })
  const errorFixture = await profileBedrock({
    handler: rejecting.handler,
    state: rejecting.state,
  })
  const restoreError = setModelRuntimeFactoryForTest(async () => errorFixture.runtime)
  const selectedError = await selectModel(errorFixture.load, {
    profile: profileId,
    model: modelId,
  })
  const failedEvents = await collect(selectedError.stream(bedrockRequest()))
  const failed = failedEvents.find((event) => event.type === 'error')
  expect(failed).toMatchObject({
    type: 'error',
    error: { code: 'AUTH', message: 'bedrock request failed (AUTH)', httpStatus: 403 },
  })
  expect(failed.error.cause).toBeUndefined()
  expect(failedEvents.filter((event) => event.type !== 'activity')).toHaveLength(1)
  expect(JSON.stringify(failedEvents)).not.toContain(canary)
  expect(rejecting.state.destroyed).toBe(1)
  restoreError()

  let startedResolve
  const started = new Promise((resolve) => {
    startedResolve = resolve
  })
  const aborting = bedrockHandler({
    async onRequest(_request, options) {
      startedResolve()
      await new Promise((_resolve, reject) => {
        const abort = () =>
          reject(
            Object.assign(new Error(`abort ${canary}`), {
              name: 'AbortError',
              code: 'ABORTED',
              cause: new Error(`raw ${canary}`),
            }),
          )
        if (options.abortSignal?.aborted) abort()
        else options.abortSignal?.addEventListener('abort', abort, { once: true })
      })
    },
  })
  const abortFixture = await profileBedrock({
    handler: aborting.handler,
    state: aborting.state,
  })
  const restoreAbort = setModelRuntimeFactoryForTest(async () => abortFixture.runtime)
  onTestFinished(() => restoreAbort())
  const selectedAbort = await selectModel(abortFixture.load, {
    profile: profileId,
    model: modelId,
  })
  const controller = new AbortController()
  const pending = collect(
    selectedAbort.stream(bedrockRequest({ signal: controller.signal })),
  ).then(
    () => null,
    (error) => error,
  )
  await started
  controller.abort(new Error(`caller ${canary}`))
  const aborted = await pending
  expect(aborted).toMatchObject({
    name: 'AbortError',
    code: 'ABORTED',
    message: 'Model request aborted',
  })
  expect(aborted.cause).toBeUndefined()
  expect(String(aborted.message)).not.toContain(canary)
  expect(aborting.state.destroyed).toBe(1)

  const selectedPreAborted = await selectModel(abortFixture.load, {
    profile: profileId,
    model: modelId,
  })
  const preAborted = new AbortController()
  preAborted.abort(new Error(`pre-aborted ${canary}`))
  const immediate = await collect(
    selectedPreAborted.stream(bedrockRequest({ signal: preAborted.signal })),
  ).then(
    () => null,
    (error) => error,
  )
  expect(immediate).toMatchObject({
    name: 'AbortError',
    code: 'ABORTED',
    message: 'Model request aborted',
  })
  expect(immediate.cause).toBeUndefined()
  expect(String(immediate.message)).not.toContain(canary)
  expect(aborting.state.requests).toHaveLength(1)
  expect(aborting.state.destroyed).toBe(2)
})

test('retry wrapper keeps one real SDK until recovery and disposes it exactly once after the final attempt', async () => {
  await installAwsProfileFixture()
  const canary = 'retry-canary-bedrock'
  let attempts = 0
  const transport = bedrockHandler({
    respond() {
      attempts += 1
      if (attempts === 1) {
        return {
          response: {
            statusCode: 500,
            headers: {
              'content-type': 'application/json',
              'x-amzn-requestid': 'retry-first',
            },
            body: Readable.from([
              Buffer.from(
                JSON.stringify({
                  message: `busy ${canary}`,
                  __type: 'InternalServerException',
                }),
              ),
            ]),
          },
        }
      }
      return {
        response: {
          statusCode: 200,
          headers: streamHeaders,
          body: Readable.from(eventStreamFrames('recovered-neo-ok')),
        },
      }
    },
  })
  const fixture = await profileBedrock({
    handler: transport.handler,
    state: transport.state,
    template: {
      retryPolicy: {
        mode: 'normal',
        maxRetries: 1,
        retryableCodes: ['SERVER'],
        backoff: { initialDelayMs: 1, maxDelayMs: 1, jitterRatio: 0 },
      },
      modelWait: { firstResponseMs: 1000, progressMs: 1000 },
    },
  })
  const restore = setModelRuntimeFactoryForTest(async () => fixture.runtime)
  onTestFinished(() => restore())
  const selected = await selectModel(fixture.load, {
    profile: profileId,
    model: modelId,
  })
  const events = await collect(selected.stream(bedrockRequest()))
  expect(events.filter((event) => event.type === 'retry').map((event) => event.retry.phase)).toEqual([
    'waiting',
    'attempting',
    'recovered',
  ])
  expect(events.find((event) => event.type === 'text/chunk')?.text).toBe('recovered-neo-ok')
  expect(events.at(-1)).toEqual({ type: 'end' })
  expect(transport.state.requests).toHaveLength(2)
  expect(JSON.stringify(events)).not.toContain(canary)
  expect(transport.state.destroyed).toBe(1)
  await selected.dispose()
  expect(transport.state.destroyed).toBe(1)
})

test('Bedrock native witness raw gate rejects stateful providerContinuation getters before snapshot and disposes the prepared owner', async () => {
  await installAwsProfileFixture()
  const { handler, state } = bedrockHandler()
  const fixture = await profileBedrock({ handler, state })
  const restore = setModelRuntimeFactoryForTest(async () => fixture.runtime)
  onTestFinished(() => restore())
  const selected = await selectModel(fixture.load, {
    profile: profileId,
    model: modelId,
  })
  let getterCalls = 0
  const continuation = {
    kind: 'bedrock',
    model: modelId,
    providerId: profileId,
    reasoningBlocks: [{ reasoningText: { text: 'why', signature: 'sig-valid-wiring' } }],
    contentOrder: [{ kind: 'reasoning', index: 0 }, { kind: 'text', text: 'history' }],
    producerWitness: {
      version: 1,
      messagesPrefixId: 'a'.repeat(64),
      inputSurfaceId: 'b'.repeat(64),
      callsId: 'c'.repeat(64),
      callCount: 0,
    },
  }
  const message = { role: 'assistant', content: 'history' }
  Object.defineProperty(message, 'providerContinuation', {
    enumerable: true,
    configurable: true,
    get() {
      getterCalls += 1
      return continuation
    },
  })
  const request = {
    systemPrompt: 'S',
    tools: [],
    messages: [{ role: 'user', content: 'q' }, message],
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
        route: 'bedrock',
        contract: 'bedrock-v1',
        status: 'invalid',
        coverage: 'final-protocol',
        native: 'incompatible',
        issues: [{ rule: 'native-replay', site: 'native' }],
      },
    },
  })
  expect(getterCalls).toBe(0)
  expect(state.requests).toHaveLength(0)
  expect(state.destroyed).toBe(1)
})

test('model-runtime binding rebuild disposes the retired real SDK once and reacquires a fresh owner for an old prepared handle', async () => {
  await installAwsProfileFixture()
  const { handler, state } = bedrockHandler({ text: 'rebuild-neo-ok' })
  const fixture = await profileBedrock({ handler, state })
  const resolved = await fixture.runtime.resolveModel({})
  expect(resolved.status).toBe('ready')
  const binding = resolved.binding.client
  expect(Object.getOwnPropertyDescriptor(binding, 'dispose')).toMatchObject({
    enumerable: false,
    configurable: false,
    writable: false,
  })
  const first = await binding.prepare(bedrockRequest())
  expect(fixture.built).toHaveLength(1)
  expect(state.destroyed).toBe(0)
  fixture.waitRef.current = { firstResponseSeconds: 60, progressSeconds: 60 }
  const second = await binding.prepare(bedrockRequest({ systemPrompt: 'second generation' }))
  expect(fixture.built).toHaveLength(2)
  expect(state.destroyed).toBe(1)
  const firstEvents = await collect(first.stream())
  expect(firstEvents.find((event) => event.type === 'text/chunk')?.text).toBe('rebuild-neo-ok')
  expect(firstEvents.at(-1)).toEqual({ type: 'end' })
  expect(state.requests).toHaveLength(1)
  expect(state.destroyed).toBe(1)
  const secondEvents = await collect(second.stream())
  expect(secondEvents.at(-1)).toEqual({ type: 'end' })
  expect(state.requests).toHaveLength(2)
  expect(state.destroyed).toBe(1)
  await Promise.all([binding.dispose(), binding.dispose()])
  await binding.dispose()
  expect(state.destroyed).toBe(2)
})

test('profile facade rejects reacquisition after changed partial-identity route config and disposes the fresh SDK', async () => {
  await installAwsProfileFixture()
  const { handler, state } = bedrockHandler({ text: 'partial-before-change' })
  const fixture = await profileBedrock({
    handler,
    state,
    template: { headers: { 'x-proof-partial': 'one' } },
  })
  const initial = await fixture.runtime.resolveModel({})
  expect(initial.status).toBe('ready')
  expect(initial.binding.contextMetadata.identityCoverage).toBe('partial')
  const restore = setModelRuntimeFactoryForTest(async () => fixture.runtime)
  onTestFinished(() => restore())
  const selected = await selectModel(fixture.load, {
    profile: profileId,
    model: modelId,
  })
  const first = await collect(selected.stream(bedrockRequest()))
  expect(first.at(-1)).toEqual({ type: 'end' })
  expect(state.requests).toHaveLength(1)
  expect(state.destroyed).toBe(1)

  fixture.template.region = 'eu-west-1'
  const failure = await collect(selected.stream(bedrockRequest())).then(
    () => null,
    (error) => error,
  )
  expect(failure).toMatchObject({ code: 'MODEL_BINDING_CHANGED' })
  expect(state.requests).toHaveLength(1)
  expect(state.destroyed).toBe(2)
  await selected.dispose()
  expect(state.destroyed).toBe(2)
})

test('API-key Bedrock profile facade reacquires fresh SDKs across consecutive streams despite random per-resolve execution identity', async () => {
  await installAwsProfileFixture()
  const { handler, state } = bedrockHandler({ text: 'api-key-consecutive' })
  const fixture = await profileBedrock({
    handler,
    state,
    credentialRefs: { BEDROCK_KEY: 'file-secret' },
    template: { apiKeyEnv: 'BEDROCK_KEY' },
  })
  const restore = setModelRuntimeFactoryForTest(async () => fixture.runtime)
  onTestFinished(() => restore())
  const selected = await selectModel(fixture.load, {
    profile: profileId,
    model: modelId,
  })
  const first = await collect(selected.stream(bedrockRequest()))
  expect(first.at(-1)).toEqual({ type: 'end' })
  expect(state.requests).toHaveLength(1)
  expect(state.destroyed).toBe(1)
  const prepared = await selected.prepare(bedrockRequest({ systemPrompt: 'second API-key operation' }))
  const second = await collect(prepared.stream())
  expect(second.find((event) => event.type === 'text/chunk')?.text).toBe('api-key-consecutive')
  expect(second.at(-1)).toEqual({ type: 'end' })
  expect(state.requests).toHaveLength(2)
  expect(state.destroyed).toBe(2)
  expect(fixture.built).toHaveLength(2)
  await selected.dispose()
  expect(state.destroyed).toBe(2)
})

test('selected facade dispose waits for an active profile stream before destroying the real SDK', async () => {
  await installAwsProfileFixture()
  const frames = eventStreamFrames('profile-midstream-ok')
  const gate = Promise.withResolvers()
  const transport = bedrockHandler({
    respond() {
      const body = Readable.from(
        (async function* () {
          yield frames[0]
          yield frames[1]
          await gate.promise
          for (const frame of frames.slice(2)) yield frame
        })(),
      )
      return {
        response: { statusCode: 200, headers: streamHeaders, body },
      }
    },
  })
  const fixture = await profileBedrock({ handler: transport.handler, state: transport.state })
  const restore = setModelRuntimeFactoryForTest(async () => fixture.runtime)
  onTestFinished(() => restore())
  onTestFinished(() => gate.resolve())
  const selected = await selectModel(fixture.load, {
    profile: profileId,
    model: modelId,
  })
  const firstText = Promise.withResolvers()
  const events = []
  const consuming = (async () => {
    for await (const event of selected.stream(bedrockRequest())) {
      events.push(event)
      if (event.type === 'text/chunk') firstText.resolve()
    }
  })()
  await firstText.promise
  let disposed = false
  const disposing = selected.dispose().then(() => {
    disposed = true
  })
  await new Promise((resolve) => setTimeout(resolve, 25))
  expect(disposed).toBe(false)
  expect(transport.state.destroyed).toBe(0)
  gate.resolve()
  await consuming
  await disposing
  expect(disposed).toBe(true)
  expect(events.find((event) => event.type === 'text/chunk')?.text).toBe('profile-midstream-ok')
  expect(events.at(-1)).toEqual({ type: 'end' })
  expect(transport.state.destroyed).toBe(1)
})

test('selected facade dispose waits for an active direct Bedrock stream over loopback HTTP/2', async () => {
  const frames = eventStreamFrames('direct-midstream-ok', { inputTokens: 4, outputTokens: 2, totalTokens: 6 })
  const gate = Promise.withResolvers()
  const sessions = new Set()
  let wroteFirst = Promise.withResolvers()
  const server = createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(200, streamHeaders)
      res.write(frames[0])
      res.write(frames[1])
      wroteFirst.resolve()
      void gate.promise.then(() => {
        for (const frame of frames.slice(2)) res.write(frame)
        res.end()
      })
    })
  })
  server.on('session', (session) => {
    sessions.add(session)
    session.on('close', () => sessions.delete(session))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(async () => {
    gate.resolve()
    for (const session of sessions) session.destroy()
    await new Promise((resolve) => server.close(resolve))
  })
  vi.stubEnv('IH_NEO_PROTOCOL', 'bedrock')
  vi.stubEnv('IH_NEO_BASE_URL', 'http://127.0.0.1:' + server.address().port)
  vi.stubEnv('AWS_REGION', 'us-east-1')
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'direct-midstream-key')
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'direct-midstream-secret')
  vi.stubEnv('AWS_PROFILE', '')
  const load = vi.fn(async (entry) => {
    throw new Error('Direct Bedrock must not load legacy runtime entry: ' + entry)
  })
  const selected = await selectModel(load, { model: 'claude-direct' })
  const firstText = Promise.withResolvers()
  const events = []
  const consuming = (async () => {
    for await (const event of selected.stream(bedrockRequest())) {
      events.push(event)
      if (event.type === 'text/chunk') firstText.resolve()
    }
  })()
  await wroteFirst.promise
  await firstText.promise
  let disposed = false
  const disposing = selected.dispose().then(() => {
    disposed = true
  })
  await new Promise((resolve) => setTimeout(resolve, 25))
  expect(disposed).toBe(false)
  gate.resolve()
  await consuming
  await disposing
  expect(disposed).toBe(true)
  expect(events.find((event) => event.type === 'text/chunk')?.text).toBe('direct-midstream-ok')
  expect(events.at(-1)).toEqual({ type: 'end' })
})

test('direct bedrock route uses the Neo AWS SDK with a loopback endpoint, native reasoning controls and no legacy load or host fetch', async () => {
  const requests = []
  const sessions = new Set()
  const server = createServer((req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      requests.push({
        method: req.headers[':method'],
        url: req.headers[':path'],
        headers: req.headers,
        body: JSON.parse(Buffer.concat(chunks).toString('utf8')),
      })
      res.writeHead(200, streamHeaders)
      for (const frame of eventStreamFrames('direct-bedrock-ok', { inputTokens: 8, outputTokens: 2, totalTokens: 10 })) {
        res.write(frame)
      }
      res.end()
    })
  })
  server.on('session', (session) => {
    sessions.add(session)
    session.on('close', () => sessions.delete(session))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(async () => {
    for (const session of sessions) session.destroy()
    await new Promise((resolve) => server.close(resolve))
  })
  const baseUrl = 'http://127.0.0.1:' + server.address().port
  vi.stubEnv('IH_NEO_PROTOCOL', 'bedrock')
  vi.stubEnv('IH_NEO_BASE_URL', baseUrl)
  vi.stubEnv('IH_NEO_IMAGE_INPUT', '0')
  vi.stubEnv('AWS_REGION', 'us-east-1')
  vi.stubEnv('AWS_ACCESS_KEY_ID', 'direct-access-key')
  vi.stubEnv('AWS_SECRET_ACCESS_KEY', 'direct-secret-key')
  vi.stubEnv('AWS_PROFILE', '')
  const globalFetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(
    new Error('Direct Bedrock must not use global fetch'),
  )
  onTestFinished(() => globalFetch.mockRestore())
  const load = vi.fn(async (entry) => {
    throw new Error('Direct Bedrock must not load legacy runtime entry: ' + entry)
  })
  const selected = await selectModel(load, {
    model: 'claude-direct',
    maxOutputTokens: 64,
  })
  expect(selected.protocol).toBe('bedrock')
  expect(load).not.toHaveBeenCalled()
  // Existing gateway semantics mark direct Bedrock stateless, while the only
  // reference encoders remain Messages/Gemini; no Bedrock reference is invented.
  expect(selected.activeContextReset).toBe('stateless')
  expect(selected.prepareActiveContextReference).toBeUndefined()
  expect(contextReference(load, 'bedrock', 'claude-direct', 64)).toBeUndefined()
  const prepared = await selected.prepare(
    bedrockRequest({
      systemPrompt: 'direct system',
      reasoningEffort: undefined,
      maxOutputTokens: undefined,
    }),
  )
  expect(prepared.validation).toMatchObject({
    version: 1,
    route: 'bedrock',
    contract: 'bedrock-v1',
  })
  expect(prepared.measurement).toMatchObject({
    input: { protocol: 'bedrock', modelId: 'claude-direct', providerId: expect.stringMatching(/^neo-/) },
    packet: { sizeKind: 'sdk-command-estimate' },
    output: { capSupport: 'supported', effectiveCap: 64, configuredCap: 64 },
  })
  expect(globalFetch).not.toHaveBeenCalled()
  const events = await collect(prepared.stream())
  expect(events.find((event) => event.type === 'text/chunk')?.text).toBe('direct-bedrock-ok')
  expect(events.find((event) => event.type === 'usage')?.usage).toEqual({
    inputTokens: 8,
    outputTokens: 2,
    inputTokenSemantics: 'excludes-cache',
  })
  expect(events.at(-1)).toEqual({ type: 'end' })
  expect(requests).toHaveLength(1)
  expect(requests[0].url).toBe('/model/claude-direct/converse-stream')
  expect(requests[0].headers.authorization).toMatch(
    /^AWS4-HMAC-SHA256 Credential=direct-access-key\/\d{8}\/us-east-1\/bedrock\/aws4_request/,
  )
  expect(requests[0].body).toMatchObject({
    system: [{ text: 'direct system' }],
    messages: [{ role: 'user', content: [{ text: 'hello' }] }],
    inferenceConfig: { maxTokens: 64 },
  })
  await selected.dispose()
})

test('direct protocol names keep their order and modelDirectory preserves all Bedrock reasoning controls', async () => {
  const load = vi.fn(async (entry) => {
    throw new Error('Unexpected legacy load: ' + entry)
  })
  vi.stubEnv('IH_NEO_PROTOCOL', 'bogus')
  vi.stubEnv('IH_NEO_BASE_URL', 'https://fixture.invalid')
  await expect(selectModel(load, { model: 'fixture' })).rejects.toMatchObject({
    code: 'INVALID_PROTOCOL',
    publicMessage: 'Choose one of: chat, responses, messages, gemini, bedrock.',
  })
  const scratch = await mkdtemp(path.join(tmpdir(), 'neo-bedrock-directory-'))
  onTestFinished(() => rm(scratch, { recursive: true, force: true }))
  const config = path.join(scratch, 'config')
  await mkdir(config)
  vi.stubEnv('IH_CONFIG_DIR', config)
  vi.stubEnv('IH_NEO_PROTOCOL', 'bedrock')
  const { choices } = await modelDirectory(load, { profile: null, model: 'claude-direct' })
  expect(choices).toEqual([
    expect.objectContaining({
      profile: null,
      model: 'claude-direct',
      protocol: 'bedrock',
      reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
    }),
  ])
  expect(load).not.toHaveBeenCalled()
})

test('model-work background review disposes its selected Bedrock owner and leaves no live SDK after completion', async () => {
  await installAwsProfileFixture()
  const { handler, state } = bedrockHandler({ text: 'review-ok' })
  const fixture = await profileBedrock({ handler, state })
  const restore = setModelRuntimeFactoryForTest(async () => fixture.runtime)
  onTestFinished(() => restore())
  const root = await mkdtemp(path.join(tmpdir(), 'neo-bedrock-work-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const project = path.join(root, 'project')
  await mkdir(project)
  await writeFile(path.join(project, 'stock.txt'), 'Blue crates remaining = 17\n')
  const ws = await localWorkspace(project, {
    home: path.join(root, 'state'),
    runtime: { load: fixture.load },
  })
  try {
    const sessionId = 'bedrock-work'
    await withResource(await ws.location(sessionId).writer(false), () => {})
    await withResource(ws.backgroundJobs(), async (jobs) => {
      const started = await ws.modelWork.start(
        sessionId,
        {
          kind: 'review',
          operationId: 'bedrock-review',
          selection: { profile: profileId, model: modelId },
          brief: 'Inspect stock.',
          files: ['stock.txt'],
        },
        jobs,
        ws.load.signal,
      )
      const job = await jobs.join(sessionId, started.id)
      expect(job).toMatchObject({ status: 'completed' })
    })
    expect(fixture.built.length).toBeGreaterThan(0)
    expect(fixture.state.destroyed).toBe(fixture.built.length)
    expect(fixture.state.requests.length).toBeGreaterThan(0)
  } finally {
    await ws.close()
  }
})

test('workflow step lifecycle disposes its selected Bedrock owner after execution and leaves no live SDK', async () => {
  await installAwsProfileFixture()
  const { handler, state } = bedrockHandler({ text: 'workflow-ok' })
  const fixture = await profileBedrock({ handler, state })
  const restore = setModelRuntimeFactoryForTest(async () => fixture.runtime)
  onTestFinished(() => restore())
  const root = await mkdtemp(path.join(tmpdir(), 'neo-bedrock-workflow-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const project = path.join(root, 'project')
  await mkdir(project)
  const ws = await localWorkspace(project, {
    home: path.join(root, 'state'),
    runtime: { load: fixture.load },
  })
  try {
    const sessionId = 'bedrock-flow'
    await withResource(await ws.location(sessionId).writer(false), () => {})
    const definition = {
      name: 'Bedrock workflow',
      steps: [{ name: 'Say hi', text: 'Say hi.' }],
    }
    const result = await ws.workflow(sessionId, 'run-one', {
      action: 'start',
      definition,
      selection: { profile: profileId, model: modelId },
    })
    expect(result).toMatchObject({ phase: 'completed', completed: 1 })
    expect(fixture.built.length).toBeGreaterThan(0)
    expect(fixture.state.destroyed).toBe(fixture.built.length)
    expect(fixture.state.requests).toHaveLength(1)
  } finally {
    await ws.close()
  }
})

test('model-work disposes a resolved Bedrock client when abort fires before background launch', async () => {
  await installAwsProfileFixture()
  const { handler, state } = bedrockHandler({ text: 'must-not-run' })
  const fixture = await profileBedrock({ handler, state })
  const controller = new AbortController()
  let abortOnce = true
  const wrappedRuntime = {
    ...fixture.runtime,
    async resolveModel(input) {
      const result = await fixture.runtime.resolveModel(input)
      if (abortOnce && input?.sessionSelection?.model === modelId) {
        abortOnce = false
        controller.abort()
      }
      return result
    },
  }
  const restore = setModelRuntimeFactoryForTest(async () => wrappedRuntime)
  onTestFinished(() => restore())
  const root = await mkdtemp(path.join(tmpdir(), 'neo-bedrock-work-abort-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const project = path.join(root, 'project')
  await mkdir(project)
  await writeFile(path.join(project, 'stock.txt'), 'stock\n')
  const ws = await localWorkspace(project, {
    home: path.join(root, 'state'),
    runtime: { load: fixture.load },
  })
  try {
    const sessionId = 'bedrock-abort-work'
    await withResource(await ws.location(sessionId).writer(false), () => {})
    await withResource(ws.backgroundJobs(), async (jobs) => {
      const failure = await ws.modelWork
        .start(
          sessionId,
          {
            kind: 'review',
            operationId: 'aborted-before-launch',
            selection: { profile: profileId, model: modelId },
            brief: 'Inspect stock.',
            files: ['stock.txt'],
          },
          jobs,
          controller.signal,
        )
        .then(
          () => null,
          (error) => error,
        )
      expect(failure).not.toBeNull()
      expect(await jobs.list(sessionId)).toEqual([])
    })
    expect(fixture.built.length).toBeGreaterThan(0)
    expect(fixture.state.destroyed).toBe(fixture.built.length)
    expect(fixture.state.requests).toHaveLength(0)
  } finally {
    await ws.close()
  }
})

test('model-work disposes its owned Bedrock SDK on runner stage failure and when jobs.start launches no runner', async () => {
  await installAwsProfileFixture()
  const { handler, state } = bedrockHandler({ text: 'unused' })
  const fixture = await profileBedrock({ handler, state })
  const restore = setModelRuntimeFactoryForTest(async () => fixture.runtime)
  onTestFinished(() => restore())
  const root = await mkdtemp(path.join(tmpdir(), 'neo-bedrock-work-stage-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const project = path.join(root, 'project')
  await mkdir(project)
  await writeFile(path.join(project, 'stock.txt'), 'stock\n')
  const ws = await localWorkspace(project, {
    home: path.join(root, 'state'),
    runtime: { load: fixture.load },
  })
  try {
    const sessionId = 'bedrock-stage-work'
    await withResource(await ws.location(sessionId).writer(false), () => {})
    await withResource(ws.backgroundJobs(), async (jobs) => {
      const originalStart = jobs.start.bind(jobs)
      jobs.start = (origin, runner, signal, ...rest) =>
        originalStart(
          origin,
          (active, _stage, events) =>
            runner(
              active,
              async () => {
                throw new Error('synthetic stage failure')
              },
              events,
            ),
          signal,
          ...rest,
        )
      try {
        const started = await ws.modelWork.start(
          sessionId,
          {
            kind: 'review',
            operationId: 'stage-failure',
            selection: { profile: profileId, model: modelId },
            brief: 'Inspect stock.',
            files: ['stock.txt'],
          },
          jobs,
          ws.load.signal,
        )
        const job = await jobs.join(sessionId, started.id)
        expect(job.status).not.toBe('completed')
      } finally {
        jobs.start = originalStart
      }
      expect(fixture.built.length).toBeGreaterThan(0)
      expect(fixture.state.destroyed).toBe(fixture.built.length)
      expect(fixture.state.requests).toHaveLength(0)

      const builtBefore = fixture.built.length
      jobs.start = async () => ({ id: 'existing-job-without-launch', status: 'stopped', owned: false })
      try {
        const result = await ws.modelWork.start(
          sessionId,
          {
            kind: 'review',
            operationId: 'duplicate-no-launch',
            selection: { profile: profileId, model: modelId },
            brief: 'Inspect stock.',
            files: ['stock.txt'],
          },
          jobs,
          ws.load.signal,
        )
        expect(result).toMatchObject({ id: 'existing-job-without-launch', status: 'stopped' })
      } finally {
        jobs.start = originalStart
      }
      expect(fixture.built.length).toBe(builtBefore + 1)
      expect(fixture.state.destroyed).toBe(fixture.built.length)
      expect(fixture.state.requests).toHaveLength(0)
    })
  } finally {
    await ws.close()
  }
})
