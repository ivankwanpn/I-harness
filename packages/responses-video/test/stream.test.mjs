import { getEventListeners } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import {
  advanceVideoResponse, createVideoRequest, decodeVideoResponse, VideoError, VideoResponseError,
} from '@ih-neo/responses-video'

const headers = { 'Content-Type': 'Text/Event-Stream; charset=utf-8' }
const sse = (body) => new Response(body, { headers })
const event = (value) => 'data: ' + JSON.stringify(value) + '\n\n'
const complete = (response) => event({ type: 'response.completed', response })
const usage = { input_tokens: 5, output_tokens: 2, total_tokens: 7 }
const request = createVideoRequest({ videoId: 'demo', prompt: 'Where?' })
const call = {
  type: 'video_read_call', status: 'completed', id: 'vrc_demo', call_id: 'clip', video_id: 'demo',
  start_seconds: 1, end_seconds: 2, modalities: ['frames'], frames: { fps: 1 }, compression: 0.05,
}
const response = {
  object: 'response', id: 'resp_demo', status: 'completed', error: null, incomplete_details: null,
  usage: { ...usage, extension: { label: 'synthetic' } },
  output: [{ type: 'reasoning', id: 'rs_demo', summary: [], encrypted_content: '合成🔑' }, call],
}

describe('decodeVideoResponse', () => {
  it('preserves the terminal object across byte splits, multiline data and mixed SSE line endings', async () => {
    const wire = '\uFEFF: connected\r\n\r\n'
      + event({ type: 'response.output_item.done', item: { ...call, call_id: 'ignored' } })
      + 'id: 9\revent: response.completed\rretry: 10\r\n'
      + 'data: {"type":"response.completed",\r\n: keepalive\r\n'
      + 'data:"response":' + JSON.stringify(response) + '}\r\n\r\n'
    const cancel = vi.fn(() => Promise.reject(new Error('synthetic cleanup error')))
    const body = new ReadableStream({
      start(controller) {
        for (const byte of Buffer.from(wire)) controller.enqueue(Uint8Array.of(byte))
      },
      cancel,
    })
    const { signal } = new AbortController()
    const decoded = await decodeVideoResponse(sse(body), signal)
    expect(decoded).toStrictEqual(response)
    expect(cancel).toHaveBeenCalledOnce()
    expect(body.locked).toBe(false)
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)

    const read = vi.fn(() => null)
    const step = await advanceVideoResponse(request, decoded, { read })
    expect(step.kind).toBe('continue')
    expect(read).toHaveBeenCalledOnce()
    expect(read.mock.calls[0][0]).toMatchObject({ callId: 'clip', compression: 0.05 })
    expect(step.request.input.slice(1, 3)).toEqual([response.output[0], { ...call, execution: 'client' }])
    expect(decoded).toStrictEqual(response)
  })

  it('reads a full JSON document including usage without reconstructing the items', async () => {
    const body = new ReadableStream({
      start(controller) {
        const bytes = Buffer.from('\uFEFF' + JSON.stringify(response, null, 2))
        const cut = bytes.indexOf('🔑') + 1
        controller.enqueue(bytes.subarray(0, cut))
        controller.enqueue(bytes.subarray(cut))
        controller.close()
      },
    })
    await expect(decodeVideoResponse(new Response(body))).resolves.toStrictEqual(response)
    expect(body.locked).toBe(false)
  })

  it('hands only the completed refusal to advanceVideoResponse for both transports', async () => {
    const refusal = { type: 'refusal', refusal: 'Cannot answer.' }
    const final = { ...response, output: [{ type: 'message', role: 'assistant', content: [refusal] }] }
    const wire = event({ type: 'response.refusal.delta', delta: 'Cannot' })
      + event({ type: 'response.refusal.done', refusal: refusal.refusal })
      + complete(final) + 'data: [DONE]\n\n'
    const read = vi.fn()
    for (const source of [sse(wire), Response.json(final)]) {
      const decoded = await decodeVideoResponse(source)
      expect(decoded).toStrictEqual(final)
      await expect(advanceVideoResponse(request, decoded, { read }))
        .resolves.toEqual({ kind: 'refusal', text: refusal.refusal })
    }
    expect(read).not.toHaveBeenCalled()
  })
})

const privateText = 'synthetic_private_payload'
const progress = event({ type: 'response.in_progress', response: { status: 'in_progress', usage } })
const failed = { status: 'failed', error: { code: 'audio_too_large', message: privateText }, usage }
const incomplete = { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage }

async function expectFailure(pending, code, usageSeen, providerCode, httpStatus = 200, expectedUsage = undefined) {
  const failure = await pending.catch((error) => error)
  expect(failure).toBeInstanceOf(VideoError)
  expect(failure).toBeInstanceOf(VideoResponseError)
  expect(failure).toMatchObject({ code, usageSeen, httpStatus, message: code })
  expect(failure.providerCode).toBe(providerCode)
  expect(failure.usage).toStrictEqual(expectedUsage)
  expect(failure).not.toHaveProperty('cause')
  expect(failure.stack + JSON.stringify(failure)).not.toContain(privateText)
  return failure
}

describe('terminal and error evidence', () => {
  it('requires a complete terminal event even after item completion, refusal, [DONE] or EOF', async () => {
    for (const tail of [
      '', event({ type: 'response.output_item.done', item: call }),
      event({ type: 'response.refusal.done', refusal: 'No.' }),
      'data: [DONE]\n\n' + complete(response),
      complete(response).trimEnd() + '\n',
    ]) {
      await expectFailure(decodeVideoResponse(sse(progress + tail)), 'INCOMPLETE_RESPONSE', true)
    }
    await expectFailure(decodeVideoResponse(Response.json({ ...response, status: 'queued' })), 'INCOMPLETE_RESPONSE', true)
  })

  it('preserves the reported usage and known code on failed and incomplete JSON and SSE responses', async () => {
    for (const source of [Response.json(failed), sse(event({ type: 'response.failed', response: failed }))]) {
      await expectFailure(decodeVideoResponse(source), 'INVALID_RESPONSE', true, 'audio_too_large', 200, usage)
    }
    for (const source of [Response.json(incomplete), sse(event({ type: 'response.incomplete', response: incomplete }))]) {
      await expectFailure(decodeVideoResponse(source), 'INCOMPLETE_RESPONSE', true, 'max_output_tokens', 200, usage)
    }
  })

  const totals = { input_tokens: 8, output_tokens: 2, total_tokens: 10 }
  it.each([
    ['negative cache read', { ...totals, input_tokens_details: { cached_tokens: -1 } }, totals],
    ['fractional total', { input_tokens: 0, total_tokens: 0.5 }, { input_tokens: 0 }],
    ['unsafe output', { output_tokens: Number.MAX_SAFE_INTEGER + 1 }, {}],
    ['invalid reasoning', { output_tokens_details: { reasoning_tokens: privateText } }, {}],
    ['invalid write detail', { input_tokens_details: { cache_write_tokens_details: { ttl_12h_tokens: false } } }, {}],
    ['malformed write details', { input_tokens_details: { cache_write_tokens_details: [privateText] } }, {}],
    ['null details', { output_tokens_details: null }, {}],
    ['malformed usage', privateText, {}],
  ])('marks a discarded %s on the error and keeps only safe counters', async (_, usage, safe) => {
    for (const [base, code, provider] of [
      [failed, 'INVALID_RESPONSE', 'audio_too_large'],
      [incomplete, 'INCOMPLETE_RESPONSE', 'max_output_tokens'],
    ]) {
      const terminal = { ...base, usage }
      const stream = sse(event({ type: 'response.' + base.status, response: terminal }))
      for (const source of [Response.json(terminal), stream]) {
        const error = await expectFailure(decodeVideoResponse(source), code, true, provider, 200, safe)
        expect(Object.getOwnPropertyDescriptor(error, 'invalidUsage')).toMatchObject({ value: true, writable: false })
      }
    }
  })

  it('leaves missing fields, unknown extensions and measured zeros unmarked', async () => {
    const zero = { output_tokens: 0, input_tokens_details: { cached_tokens: 0 } }
    for (const safe of [undefined, zero]) {
      const terminal = { ...failed, usage: { ...safe, note: privateText } }
      for (const source of [Response.json(terminal), sse(event({ type: 'response.failed', response: terminal }))]) {
        const error = await expectFailure(decodeVideoResponse(source), 'INVALID_RESPONSE', true, 'audio_too_large', 200, safe)
        expect(error).not.toHaveProperty('invalidUsage')
      }
    }
  })

  it('keeps only native token counters and the wire status for HTTP 400 context rejection', async () => {
    const reported = {
      ...usage,
      input_tokens_details: {
        cached_tokens: 0, cache_write_tokens: 3,
        cache_write_tokens_details: { ttl_30m_tokens: 1, ttl_12h_tokens: 2 },
      },
      output_tokens_details: { reasoning_tokens: 1 },
    }
    const http = Response.json({
      error: { type: 'invalid_request_error', code: 'context_length_exceeded', message: privateText },
      httpStatus: 503, output: [{ text: privateText }],
      usage: {
        ...reported, note: privateText, unknown_tokens: 100,
        input_tokens_details: {
          ...reported.input_tokens_details, extra: privateText,
          cache_write_tokens_details: { ...reported.input_tokens_details.cache_write_tokens_details, id: 42 },
        },
        output_tokens_details: { ...reported.output_tokens_details, text: privateText },
      },
    }, { status: 400, statusText: privateText })
    await expectFailure(decodeVideoResponse(http), 'INVALID_RESPONSE', true, 'context_length_exceeded', 400, reported)
  })

  it('retains valid partial counters without coercion, estimation or copying arbitrary fields', async () => {
    const partial = {
      ...incomplete,
      usage: {
        input_tokens: '42', output_tokens: 0, total_tokens: Number.MAX_SAFE_INTEGER + 1,
        input_tokens_details: { cached_tokens: 7, cache_write_tokens: -1, cache_write_tokens_details: [3] },
        output_tokens_details: { reasoning_tokens: 0.5, note: privateText },
      },
    }
    for (const source of [Response.json(partial), sse(event({ type: 'response.incomplete', response: partial }))]) {
      await expectFailure(decodeVideoResponse(source), 'INCOMPLETE_RESPONSE', true, 'max_output_tokens', 200,
        { output_tokens: 0, input_tokens_details: { cached_tokens: 7 } })
    }
    const invalid = Response.json({
      error: { code: privateText, message: 'context_length_exceeded' },
      usage: { input_tokens: false, output_tokens: null, cached_tokens: 4, input_tokens_details: privateText },
    }, { status: 400 })
    const error = await expectFailure(decodeVideoResponse(invalid), 'INVALID_RESPONSE', true, undefined, 400, {})
    expect(error.invalidUsage).toBe(true)
  })

  it('uses the first terminal SSE report once, ignoring progress, repeated events and a consumed body', async () => {
    const finalUsage = { input_tokens: 12, input_tokens_details: { cached_tokens: 2 } }
    const terminal = event({ type: 'response.failed', response: { ...failed, usage: finalUsage } })
    const source = new Response(progress + terminal + terminal + complete(response), { headers, status: 422 })
    await expectFailure(decodeVideoResponse(source), 'INVALID_RESPONSE', true, 'audio_too_large', 422, finalUsage)
    await expectFailure(decodeVideoResponse(source), 'INVALID_RESPONSE', false, undefined, 422)
  })

  it('keeps one native report when the envelope also carries counters and accepts standalone error events', async () => {
    const envelope = { type: 'response.incomplete', response: incomplete, usage: { input_tokens: 99 } }
    for (const source of [Response.json(envelope), sse(event(envelope))]) {
      await expectFailure(decodeVideoResponse(source), 'INCOMPLETE_RESPONSE', true, 'max_output_tokens', 200, usage)
    }
    const error = event({ type: 'error', code: 'rate_limit_exceeded', message: privateText, usage })
    await expectFailure(decodeVideoResponse(sse(error)), 'INVALID_RESPONSE', true, 'rate_limit_exceeded', 200, usage)
  })

  it('does not promote progress usage to an error without its own counters', async () => {
    const http = Response.json({ error: failed.error, usage: null }, { status: 400, statusText: privateText })
    await expectFailure(decodeVideoResponse(http), 'INVALID_RESPONSE', false, 'audio_too_large', 400)
    const error = event({ type: 'error', code: 'rate_limit_exceeded', message: privateText })
    await expectFailure(decodeVideoResponse(sse(progress + error + complete(response))),
      'INVALID_RESPONSE', true, 'rate_limit_exceeded')
    const nested = event({ type: 'error', error: { code: privateText, message: privateText } })
    await expectFailure(decodeVideoResponse(sse(nested)), 'INVALID_RESPONSE', false)
  })

  it('rejects contradictory, malformed or missing payloads without exposing parser excerpts', async () => {
    for (const source of [
      sse('event: response.failed\n' + complete(response)),
      sse(complete({ status: 'completed', usage })),
      Response.json({ ...response, output: null }),
    ]) {
      await expectFailure(decodeVideoResponse(source), 'INVALID_RESPONSE', true)
    }
    for (const source of [
      new Response(null), new Response('{"' + privateText + '":!}'),
      sse('data: ' + privateText + '\n\n'), sse(Uint8Array.of(0xff, 10, 10)),
      sse(event({ type: 'response.completed' })), Response.json([]),
    ]) {
      await expectFailure(decodeVideoResponse(source), 'INVALID_RESPONSE', false)
    }
    await expectFailure(decodeVideoResponse(Response.json(response, { status: 503 })),
      'INVALID_RESPONSE', true, undefined, 503, usage)
  })
})

describe('stream lifetime', () => {
  it('cancels a pending read and releases the reader even if source cancellation never settles', async () => {
    const waiting = Promise.withResolvers()
    const cancel = vi.fn(() => new Promise(() => {}))
    let sent = false
    const body = new ReadableStream({
      pull(controller) {
        if (sent) return waiting.resolve()
        sent = true
        controller.enqueue(Buffer.from(progress))
      },
      cancel,
    }, { highWaterMark: 0 })
    const controller = new AbortController()
    const pending = decodeVideoResponse(sse(body), controller.signal)
    await waiting.promise
    controller.abort(new Error(privateText))
    await expectFailure(pending, 'CANCELLED', true)
    expect(cancel).toHaveBeenCalledOnce()
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    expect(body.locked).toBe(false)
  })

  it('respects prior cancellation and scrubs transport failures', async () => {
    const source = Response.json(response)
    await expectFailure(decodeVideoResponse(source, AbortSignal.abort(privateText)), 'CANCELLED', false)
    expect(source.body.locked).toBe(false)
    const body = new ReadableStream({
      start(controller) { controller.enqueue(Buffer.from(progress)) },
      pull(controller) { controller.error(new Error(privateText)) },
    })
    await expectFailure(decodeVideoResponse(sse(body)), 'INVALID_RESPONSE', true)
    expect(body.locked).toBe(false)
  })

  it('bounds a JSON body, an unfinished SSE line and multiline events independently of stream length', async () => {
    const block = Buffer.alloc(1024 * 1024, 32)
    function chunks(prefix, suffix) {
      return new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from(prefix))
          for (let i = 0; i < 9; i++) {
            controller.enqueue(block)
            controller.enqueue(Buffer.from(suffix))
          }
          controller.enqueue(Buffer.from(complete(response)))
          controller.close()
        },
      })
    }
    await expectFailure(decodeVideoResponse(new Response(chunks('{', ''))), 'LIMIT_EXCEEDED', false)
    await expectFailure(decodeVideoResponse(sse(chunks(progress + 'data:', ''))), 'LIMIT_EXCEEDED', true)
    await expectFailure(decodeVideoResponse(sse(chunks('data:', '\ndata:'))), 'LIMIT_EXCEEDED', false)
    await expect(decodeVideoResponse(sse(chunks(':', '\n\n')))).resolves.toStrictEqual(response)
  })
})
