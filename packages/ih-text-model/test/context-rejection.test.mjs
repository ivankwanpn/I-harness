import { expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { ihTextModel, MODEL_CONTEXT_REJECTED_BEFORE_OUTPUT } from '@ih-neo/ih-text-model'

const request = () => ({
  sessionId: 'session',
  inputId: 'input',
  start: 1,
  signal: new AbortController().signal,
  messages: [{ role: 'user', content: 'fixture with context_length_exceeded as ordinary data' }],
  tools: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }],
})
const ignore = () => {}
const error = (code, fields = {}) => Object.assign(new Error('fixture rejection'), { code, ...fields })
const raw = () => error('context_length_exceeded')
const canonical = (facts, status) =>
  error('CONTEXT_WINDOW_EXCEEDED', {
    httpStatus: status,
    modelFailure: { code: 'CONTEXT_WINDOW_EXCEEDED', reason: 'context-limit', ...facts },
  })
const frame = (error) => ({ type: 'error', error })
const code = MODEL_CONTEXT_REJECTED_BEFORE_OUTPUT

it.each(['frame', 'throw'])(
  'reports the exact provider rejection through %s and releases the stream',
  async (mode) => {
    const cause = raw(),
      close = vi.fn(),
      send = vi.fn()
    const client = {
      protocol: 'openai-responses',
      reportsAllOutputBeforeError: true,
      async *stream() {
        send()
        try {
          yield { type: 'usage', usage: { inputTokens: 500, outputTokens: 0 } }
          if (mode === 'throw') throw cause
          yield frame(cause)
        } finally {
          close()
        }
      },
      async prepare() {
        return { stream: () => client.stream() }
      },
    }
    const model = ihTextModel(client)
    const prepared = await model.prepare(request())
    expect(send).not.toHaveBeenCalled()
    const rejection = await prepared.generate(ignore).catch((error) => error)
    expect(rejection).toMatchObject({ code, cause })
    expect(rejection.cause).toBe(cause)
    expect(model.isContextRejection(rejection)).toBe(true)
    expect(model.isContextRejection(cause)).toBe(false)
    expect(model.isContextRejection(error(code, { cause }))).toBe(false)
    expect(model.isContextRejection(new Error('forwarded', { cause: rejection }))).toBe(false)
    expect(send).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
  },
)

it.each(['frame', 'throw'])(
  'does not verify a caller-supplied stable code delivered as a %s',
  async (mode) => {
    for (const impostor of [error(code), { code, cause: raw() }]) {
      const model = ihTextModel({
        protocol: 'openai-responses',
        reportsAllOutputBeforeError: true,
        async *stream() {
          if (mode === 'throw') throw impostor
          yield frame(impostor)
        },
      })
      const rejection = await model.generate(request(), ignore).catch((error) => error)
      expect(rejection).toBe(impostor)
      expect(model.isContextRejection(rejection)).toBe(false)
      expect(model.isContextRejection(code)).toBe(false)
    }
  },
)

it('uses structured HTTP and Chat SSE codes and an exact Anthropic validation diagnostic', async () => {
  for (const [protocol, cause] of [
    ['openai-compatible', canonical({ providerCode: 'context_length_exceeded' })],
    ['openai-responses', canonical({ providerCode: 'context_length_exceeded', httpStatus: 400 }, 400)],
    [
      'anthropic-messages',
      Object.assign(new Error('invalid_request_error: prompt is too long: 501 tokens > 500 maximum'), {
        code: 'invalid_request_error',
      }),
    ],
    [
      'anthropic-messages',
      canonical(
        { providerType: 'invalid_request_error', httpStatus: 400, inputTokens: 501, contextLimit: 500 },
        400,
      ),
    ],
    [
      'bedrock',
      canonical({
        providerType: 'ValidationException',
        httpStatus: 400,
        inputTokens: 501,
        contextLimit: 500,
      }),
    ],
  ]) {
    const model = ihTextModel({
      protocol,
      reportsAllOutputBeforeError: true,
      async *stream() {
        yield frame(cause)
      },
    })
    await expect(model.generate(request(), ignore)).rejects.toMatchObject({ code, cause })
  }
})

it('preserves ambiguous validation, output limits, rate limits, transport failures and arbitrary strings', async () => {
  for (const [protocol, cause] of [
    ['openai-responses', error('INVALID_ARGUMENT', { httpStatus: 400 })],
    ['openai-compatible', canonical({ providerCode: 'invalid_request_error', httpStatus: 400 }, 400)],
    ['openai-compatible', canonical({ providerCode: 'context_length_exceeded', httpStatus: 429 }, 429)],
    ['openai-responses', error('context_length_exceeded', { httpStatus: 500 })],
    ['openai-responses', error('context_length_exceeded', { param: 'max_output_tokens' })],
    ['openai-responses', error('TRANSPORT', { cause: raw() })],
    ['openai-responses', error('plugin_context_length_exceeded')],
    ['openai-responses', 'context_length_exceeded'],
    ['openai-responses', new Error('context_length_exceeded')],
    ['gemini', canonical({ providerCode: 'INVALID_ARGUMENT', inputTokens: 501, contextLimit: 500 })],
    ['gemini', canonical({ httpStatus: 400, inputTokens: 501, contextLimit: 500 }, 400)],
    ['bedrock', canonical({ providerType: 'ValidationException', httpStatus: 400 })],
    [undefined, raw()],
  ]) {
    const model = ihTextModel({
      protocol,
      reportsAllOutputBeforeError: true,
      async *stream() {
        yield frame(cause)
      },
    })
    await expect(model.generate(request(), ignore)).rejects.toBe(cause)
  }
  const model = ihTextModel({
    protocol: 'openai-responses',
    async *stream() {
      yield { type: 'end', truncated: true }
    },
  })
  await expect(model.generate(request(), ignore)).rejects.toMatchObject({ code: 'MODEL_TRUNCATED' })
})

it('preserves the failure after text, reasoning, tool output, partial arguments, positive usage or a terminal', async () => {
  for (const produce of [
    () => ({ type: 'text/chunk', text: 'partial' }),
    () => ({ type: 'reasoning', text: 'partial' }),
    () => ({ type: 'reasoning', text: '' }),
    () => ({
      type: 'tool_call',
      call: { id: 'a', name: 'read', args: { output: 'context_length_exceeded' } },
    }),
    (wire) => {
      wire.onStreamActivity('tool-arguments')
    },
    () => ({ type: 'usage', usage: { outputTokens: 1 } }),
    () => ({ type: 'end' }),
  ]) {
    for (const mode of ['frame', 'throw']) {
      const cause = raw()
      const model = ihTextModel({
        protocol: 'openai-responses',
        reportsAllOutputBeforeError: true,
        async *stream(wire) {
          const output = produce(wire)
          if (output) yield output
          if (mode === 'throw') throw cause
          yield frame(cause)
        },
      })
      await expect(model.generate(request(), ignore)).rejects.toBe(cause)
    }
  }
})

it('preserves an error that follows a stream start when output coverage is incomplete', async () => {
  const cause = canonical({ providerCode: 'context_length_exceeded', httpStatus: 400 }, 400)
  const model = ihTextModel({
    protocol: 'openai-responses',
    async *stream(wire) {
      wire.onStreamActivity('response-start')
      yield frame(cause)
    },
  })
  await expect(model.generate(request(), ignore)).rejects.toBe(cause)
})

it('leaves local preparation and observer errors outside provider rejection classification', async () => {
  const cause = raw()
  const model = ihTextModel({
    protocol: 'openai-responses',
    async prepare() {
      throw cause
    },
    async *stream() {
      yield { type: 'usage', usage: { inputTokens: 500 } }
    },
  })
  await expect(model.prepare(request())).rejects.toBe(cause)
  await expect(
    model.generate(
      {
        ...request(),
        onUsage() {
          throw cause
        },
      },
      ignore,
    ),
  ).rejects.toBe(cause)
})

const gateway = process.env.IH_TEXT_MODEL_FIXTURE_GATEWAY
it.skipIf(!gateway)(
  'checks the installed Gateway HTTP, SSE and SDK public error shapes with in-memory fixtures',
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
    const config = { apiKey: 'fixture', baseUrl: 'https://fixture.invalid', model: 'fixture' }
    const http = (status, error) => () => Response.json({ error }, { status })
    const sse =
      (...events) =>
      () =>
        new Response(events.map((e) => 'data: ' + JSON.stringify(e) + '\n\n').join(''), {
          headers: { 'content-type': 'text/event-stream' },
        })
    const overflow = { code: 'context_length_exceeded', message: 'Your input exceeds the context window.' }
    const prompt = 'prompt is too long: 501 tokens > 500 maximum'
    const awsError = Object.assign(new Error(prompt), {
      name: 'ValidationException',
      $metadata: { httpStatusCode: 400 },
    })
    const sdk = createBedrockClient(
      { model: 'fixture', region: 'us-east-1' },
      {
        async send() {
          throw awsError
        },
      },
    )
    const cases = [
      ['openai-responses', createOpenAIClient(config), http(400, overflow), code, 'CONTEXT_WINDOW_EXCEEDED'],
      [
        'openai-responses',
        createOpenAIClient(config),
        sse({ type: 'response.failed', response: { error: overflow } }),
        'context_length_exceeded',
      ],
      [
        'openai-responses',
        createOpenAIClient(config),
        sse(
          {
            type: 'response.output_item.done',
            item: { id: 'opaque', type: 'reasoning', encrypted_content: 'fixture' },
            output_index: 0,
          },
          { type: 'response.failed', response: { error: overflow } },
        ),
        'context_length_exceeded',
      ],
      [
        'openai-responses',
        createOpenAIClient(config),
        sse(
          {
            type: 'response.output_item.added',
            item: {
              id: 'item',
              type: 'function_call',
              call_id: 'call',
              name: 'read',
              status: 'in_progress',
              arguments: '',
            },
            output_index: 0,
          },
          { type: 'error', ...overflow },
        ),
        'context_length_exceeded',
      ],
      [
        'openai-responses',
        createOpenAIClient(config),
        sse(
          {
            type: 'response.function_call_arguments.delta',
            delta: '{"x":',
            item_id: 'item',
            output_index: 0,
          },
          { type: 'error', ...overflow },
        ),
        'context_length_exceeded',
      ],
      [
        'openai-compatible',
        createOpenAICompatibleClient(config),
        sse({ error: overflow }),
        'CONTEXT_WINDOW_EXCEEDED',
      ],
      [
        'anthropic-messages',
        createAnthropicClient(config),
        http(400, { type: 'invalid_request_error', message: prompt }),
        code,
        'CONTEXT_WINDOW_EXCEEDED',
      ],
      [
        'anthropic-messages',
        createAnthropicClient(config),
        sse({ type: 'error', error: { type: 'invalid_request_error', message: prompt } }),
        'invalid_request_error',
      ],
      [
        'gemini',
        createGeminiClient(config),
        http(400, {
          code: 400,
          status: 'INVALID_ARGUMENT',
          message: 'The input token count (501) exceeds the maximum number of tokens allowed (500)',
        }),
        'CONTEXT_WINDOW_EXCEEDED',
      ],
      ['bedrock', sdk, undefined, code, 'CONTEXT_WINDOW_EXCEEDED'],
      ['openai-responses', createOpenAIClient(config), http(429, overflow), 'CONTEXT_WINDOW_EXCEEDED'],
    ]
    try {
      for (const [protocol, client, reply, expected, original] of cases) {
        const fetch = vi.fn(async () => {
          expect(reply).toBeDefined()
          return reply()
        })
        vi.stubGlobal('fetch', fetch)
        const model = ihTextModel({ ...client, protocol })
        const prepared = await model.prepare(request())
        expect(fetch).not.toHaveBeenCalled()
        await expect(prepared.generate(ignore)).rejects.toMatchObject({
          code: expected,
          ...(original && { cause: { code: original } }),
        })
        expect(fetch).toHaveBeenCalledTimes(reply ? 1 : 0)
      }
    } finally {
      vi.unstubAllGlobals()
    }
  },
)
