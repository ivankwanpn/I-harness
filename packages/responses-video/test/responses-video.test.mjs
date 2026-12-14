import { getEventListeners } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { advanceVideoResponse, createVideoRequest, VideoError } from '@ih-neo/responses-video'

const first = () => createVideoRequest({ prompt: 'When does the light turn on?', videoId: 'lamp' })
const complete = (...output) => ({ status: 'completed', output })
const reopen = (data) => JSON.parse(JSON.stringify(data))
const meta = {
  type: 'video_metadata_call', execution: 'client', id: 'vmc_a', video_id: 'lamp', call_id: 'probe',
}
const info = { width: 160, height: 90, durationSeconds: 4, sourceFps: 25, hasAudio: true }
const segment = {
  type: 'video_read_call', status: 'completed', id: 'vrc_b', video_id: 'lamp', call_id: 'measure',
  start_seconds: 3, end_seconds: 5, modalities: ['frames', 'audio'], compression: 0.05,
  frames: { fps: 2, crop: { x: 4, y: 3, width: 20, height: 10 }, size: { width: 1, height: 1 } },
}
const imageUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const frames = [3, 3.5].map((timestampSeconds) => ({ timestampSeconds, imageUrl }))
const reasoning = { type: 'reasoning', id: 'rs_a', encrypted_content: 'synthetic', summary: [] }
const message = (...content) => ({ type: 'message', role: 'assistant', content })
const answered = complete(message({ type: 'output_text', text: 'At ' }, { type: 'output_text', text: '3.5s.' }))

function sound(seconds = 1) {
  const bytes = Math.round(seconds * 24_000) * 2
  const wav = Buffer.alloc(44 + bytes)
  wav.write('RIFF')
  wav.writeUInt32LE(36 + bytes, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(24_000, 24)
  wav.writeUInt32LE(48_000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(bytes, 40)
  return { startSeconds: 3, durationSeconds: seconds, audioUrl: 'data:audio/wav;base64,' + wav.toString('base64') }
}

describe('one stateless Response per host step', () => {
  it('starts with only an opaque, client-executed reference and the question', () => {
    expect(first()).toEqual({
      model: 'gpt-6.3-astra',
      store: false,
      include: ['reasoning.encrypted_content'],
      parallel_tool_calls: false,
      tools: [{ type: 'video_read', execution: 'client' }],
      input: [{ role: 'user', content: [
        { type: 'input_text', text: 'When does the light turn on?' },
        { type: 'input_video_reference', execution: 'client', video_id: 'lamp' },
      ] }],
    })
    expect(createVideoRequest({ model: 'selected-by-host', prompt: '?', videoId: '片'.repeat(21) }).model)
      .toBe('selected-by-host')
    for (const videoId of ['', '/tmp/local.mp4', 'C:\\demo.mp4', 'file:demo', '片'.repeat(22)]) {
      expect(() => createVideoRequest({ videoId, prompt: '?' })).toThrow(VideoError)
    }
    expect(() => createVideoRequest({ videoId: 'lamp', prompt: '  ' })).toThrow(VideoError)
  })

  it('replays the whole batch, then ordered receipts, and finishes after a JSON restart', async () => {
    const request = first()
    const response = complete(reasoning, meta, segment)
    const before = reopen(response)
    const audio = sound()
    const signal = new AbortController().signal
    const seen = []
    const read = async (call, abort, remaining) => {
      expect(abort).toBe(signal)
      seen.push(call)
      expect(remaining.maxInlineBytes).toBe(512 * 1024 ** 2 - 1)
      if (call.kind === 'metadata') return { ...info, path: 'never-send' }
      return { frames, audio, file: 'never-send' }
    }
    const result = await advanceVideoResponse(request, response, { read, signal })
    expect(response).toEqual(before)
    expect(request).toEqual(first())
    expect(seen).toEqual([
      { kind: 'metadata', videoId: 'lamp', callId: 'probe' },
      {
        kind: 'read', videoId: 'lamp', callId: 'measure', startSeconds: 3, endSeconds: 4,
        modalities: ['frames', 'audio'], frames: segment.frames, compression: 0.05,
      },
    ])
    const input = [
      ...request.input, reasoning, meta, { ...segment, execution: 'client' },
      {
        type: 'video_metadata_call_output', execution: 'client', call_id: 'probe',
        output: { width: 160, height: 90, duration_seconds: 4, source_fps: 25, has_audio: true },
      },
      {
        type: 'video_read_call_output', execution: 'client', status: 'completed', call_id: 'measure',
        output: {
          frames: frames.map((f) => ({ timestamp_seconds: f.timestampSeconds, image_url: f.imageUrl })),
          audio: { start_seconds: 3, audio_url: audio.audioUrl },
        },
      },
    ]
    expect(result).toEqual({ kind: 'continue', request: { ...request, input } })
    const noRead = vi.fn()
    expect(await advanceVideoResponse(reopen(result.request), answered, { read: noRead }))
      .toEqual({ kind: 'final', text: 'At 3.5s.' })
    expect(noRead).not.toHaveBeenCalled()
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
  })

  it('handles refusal, SDK text, and incomplete or empty responses without reading', async () => {
    const read = vi.fn()
    const step = (response) => advanceVideoResponse(first(), response, { read })
    const refusal = message({ type: 'refusal', refusal: 'Cannot answer.' })
    expect(await step(complete(refusal))).toEqual({ kind: 'refusal', text: 'Cannot answer.' })
    expect(await step({ ...complete(), output_text: 'Done' })).toEqual({ kind: 'final', text: 'Done' })
    await expect(step({ status: 'incomplete', output: [meta] })).rejects.toMatchObject({ code: 'INCOMPLETE_RESPONSE' })
    await expect(step(complete(reasoning))).rejects.toMatchObject({ code: 'INVALID_RESPONSE' })
    expect(read).not.toHaveBeenCalled()
  })

  it('preserves the previous request and call when reader and sender mutate their own arguments', async () => {
    const request = first()
    const response = complete(reopen(segment))
    const step = await advanceVideoResponse(request, response, { read(call) {
      response.output[0].frames.fps = 500
      request.input.length = 0
      call.frames.crop.x = -1
      call.startSeconds = 0
      return null
    } })
    expect(step.request.input.slice(0, 2)).toEqual([...first().input, { ...segment, execution: 'client' }])
  })
})

describe('authorization and receipt integrity', () => {
  it.each([
    { call_id: '' }, { call_id: ' ' }, { call_id: 'probe' }, { call_id: 1 }, { id: '' },
    { file_id: 'file-unrelated' }, { video_id: 'other' }, { execution: 'server' }, { status: 'in_progress' },
    { type: 'function_call' }, { type: 'video_read_call_output' }, { start_seconds: -1 }, { end_seconds: 3 },
    { modalities: ['frames', 'frames'] }, { modalities: ['audio'] }, { frames: null }, { frames: { fps: 0 } },
    { frames: { fps: 1, crop: { x: -1, y: 0, width: 1, height: 1 } } },
    { frames: { fps: 1, size: { width: 1.5, height: 2 } } },
  ])('preflights every call before dispatch for %j', async (change) => {
    const read = vi.fn()
    await expect(advanceVideoResponse(first(), complete(meta, { ...segment, ...change }), { read }))
      .rejects.toMatchObject({ code: 'INVALID_CALL' })
    expect(read).not.toHaveBeenCalled()
  })

  it('rejects missing metadata execution, reused IDs, mixed modes and damaged saved receipts', async () => {
    const read = vi.fn()
    const { execution, ...unmarked } = meta
    await expect(advanceVideoResponse(first(), complete(unmarked), { read })).rejects.toMatchObject({ code: 'INVALID_CALL' })
    const { request } = await advanceVideoResponse(first(), complete(meta, segment), { read: () => null })
    await expect(advanceVideoResponse(request, complete(meta), { read })).rejects.toMatchObject({ code: 'INVALID_CALL' })
    for (const alter of [
      (r) => { r.previous_response_id = 'stored' },
      (r) => { r.input.pop() },
      (r) => { r.input.push(r.input.at(-1)) },
      (r) => { r.input[3].call_id = 'unrelated' },
      (r) => { r.input[4].status = 'incomplete' },
      (r) => { r.input[4].output = 'untrusted diagnostic' },
      (r) => { [r.input[3], r.input[4]] = [r.input[4], r.input[3]] },
    ]) {
      const saved = reopen(request)
      alter(saved)
      await expect(advanceVideoResponse(saved, answered, { read })).rejects.toMatchObject({ code: 'INVALID_HISTORY' })
    }
    expect(read).not.toHaveBeenCalled()
  })

  it('turns denial and decoder errors into correlated, path-free diagnostics', async () => {
    const read = vi.fn().mockReturnValueOnce(null).mockRejectedValueOnce(new Error('/synthetic/private.mp4'))
    const result = await advanceVideoResponse(first(), complete(meta, segment), { read })
    expect(result.request.input.slice(-2)).toEqual([
      { type: 'video_metadata_call_output', execution: 'client', call_id: 'probe', output: expect.any(String) },
      {
        type: 'video_read_call_output', execution: 'client', call_id: 'measure',
        status: 'completed', output: expect.any(String),
      },
    ])
    expect(JSON.stringify(result)).not.toContain('private')
    expect(await advanceVideoResponse(reopen(result.request), answered, { read })).toMatchObject({ kind: 'final' })
  })

  it('does not replay media smuggled outside of a read receipt', async () => {
    const read = vi.fn()
    const unexpected = message({ type: 'input_image', image_url: imageUrl })
    await expect(advanceVideoResponse(first(), complete(meta, unexpected), { read }))
      .rejects.toMatchObject({ code: 'INVALID_CALL' })
    expect(read).not.toHaveBeenCalled()
  })

  it('cancels before dispatch and while a reader ignores abort, without a second call or late receipt', async () => {
    const started = Promise.withResolvers()
    const work = Promise.withResolvers()
    const read = vi.fn((call, signal) => {
      started.resolve(signal)
      return work.promise
    })
    const controller = new AbortController()
    const { signal } = controller
    const step = advanceVideoResponse(first(), complete(meta, segment), { read, signal })
    expect(await started.promise).toBe(signal)
    controller.abort(new Error('never forward this reason'))
    await expect(step).rejects.toMatchObject({ code: 'CANCELLED', message: 'CANCELLED' })
    work.resolve(info)
    await expect(advanceVideoResponse(first(), complete(meta), { read, signal }))
      .rejects.toMatchObject({ code: 'CANCELLED' })
    expect(getEventListeners(signal, 'abort')).toHaveLength(0)
    expect(read).toHaveBeenCalledTimes(1)
  })
})

const framesOnly = { ...segment, modalities: ['frames'], execution: 'client' }
const audioOnly = { ...segment, modalities: ['audio'], frames: null, end_seconds: 4 }
const jpeg = 'data:image/jpeg;base64,/9j/2Q=='
const single = { frames: [{ imageUrl: jpeg, timestampSeconds: 3 }] }
const m4a = { audioUrl: 'data:audio/mp4;base64,AAAAAGZ0eXBNNEEg', startSeconds: 3, durationSeconds: 1 }

async function outputFor(call, value, limits) {
  const step = await advanceVideoResponse(first(), complete(call), { read: () => value, limits })
  expect(step.kind).toBe('continue')
  return step.request.input.at(-1).output
}

describe('inline media', () => {
  it('limits requested time and crop using source metadata after reopening a silent clip', async () => {
    const { request } = await advanceVideoResponse(first(), complete(meta), {
      read: () => ({ ...info, hasAudio: false }),
    })
    const read = vi.fn(() => ({ frames }))
    const advance = (item) => advanceVideoResponse(reopen(request), complete(item), { read })
    const result = await advance(segment)
    expect(result.request.input.at(-1).output).toEqual({ frames: [
      { timestamp_seconds: 3, image_url: imageUrl },
      { timestamp_seconds: 3.5, image_url: imageUrl },
    ] })
    expect((await advance(audioOnly)).request.input.at(-1).output).toMatch(/no audio/)
    expect((await advance({ ...segment, start_seconds: 4 })).request.input.at(-1).output).toEqual(expect.any(String))
    const outside = { fps: 1, crop: { x: 150, y: 0, width: 11, height: 2 } }
    expect((await advance({ ...segment, frames: outside })).request.input.at(-1).output).toEqual(expect.any(String))
    expect(read).toHaveBeenCalledTimes(1)
    expect(await outputFor(segment, { frames, audio: null })).toHaveProperty('frames')
    expect(await outputFor(segment, { frames })).toEqual(expect.any(String))
  })

  it('does not send partial or malformed metadata', async () => {
    for (const change of [{ sourceFps: 0 }, { hasAudio: 0 }, { width: -1 }, { durationSeconds: Infinity }]) {
      expect(await outputFor(meta, { ...info, ...change })).toEqual(expect.any(String))
    }
  })

  it('validates ranges, strict timestamp order, audio timing and requested modalities', async () => {
    for (const times of [[], [2.9], [3, 5], [3, 3], [3.5, 3], [NaN]]) {
      const sample = { frames: times.map((timestampSeconds) => ({ timestampSeconds, imageUrl })) }
      expect(await outputFor(framesOnly, sample)).toEqual(expect.any(String))
    }
    for (const change of [{ durationSeconds: 0.0124 }, { startSeconds: 3.2 }, { durationSeconds: 2 }]) {
      expect(await outputFor(audioOnly, { audio: { ...m4a, ...change } })).toEqual(expect.any(String))
    }
    expect(await outputFor({ ...audioOnly, end_seconds: 3.0125 }, { audio: sound(0.0125) })).toHaveProperty('audio')
    expect(await outputFor(framesOnly, { frames, audio: sound() })).toEqual(expect.any(String))
    expect(await outputFor(audioOnly, { frames, audio: sound() })).toEqual(expect.any(String))
    expect(await outputFor(segment, { audio: sound() })).toEqual(expect.any(String))
  })

  it('caps a read at the requested sample count and supports explicit silence without metadata', async () => {
    const one = { ...framesOnly, frames: { fps: 0.5 } }
    expect(await outputFor(one, { frames })).toEqual(expect.any(String))
    expect(await outputFor(one, single)).toHaveProperty('frames')
    expect(await outputFor(audioOnly, { audio: null })).toMatch(/no audio/)
  })

  it('refuses remote, local, wrong MIME and malformed base64 without reflecting URLs', async () => {
    for (const bad of [
      'https://example.invalid/sample', 'file:///private', 'data:text/plain;base64,AAAA',
      'data:image/webp;base64,AAAA', 'data:image/png;base64,', 'data:image/jpeg;base64,AA==\n',
      'data:image/jpeg;base64,AB==', 'data:audio/wav;base64,AA?=', 'data:audio/pcm;base64,AAAA',
    ]) {
      const image = await outputFor(framesOnly, { frames: [{ timestampSeconds: 3, imageUrl: bad }] })
      const audio = await outputFor(audioOnly, { audio: { ...m4a, audioUrl: bad } })
      expect(image).toEqual(expect.any(String))
      expect(audio).toEqual(expect.any(String))
      expect(image + audio).not.toContain(bad)
    }
  })

  it('meters the raw image payload separately from full audio URLs and combined prefixes', async () => {
    expect(await outputFor(framesOnly, single, { maxImageBytes: 4 })).toHaveProperty('frames')
    expect(await outputFor(framesOnly, single, { maxImageBytes: 3 })).toMatch(/budget/)
    const size = m4a.audioUrl.length
    expect(await outputFor(audioOnly, { audio: m4a }, { maxAudioUrlBytes: size })).toHaveProperty('audio')
    expect(await outputFor(audioOnly, { audio: m4a }, { maxAudioUrlBytes: size - 1 })).toMatch(/budget/)
    const both = { ...single, audio: m4a }
    const total = size + jpeg.length
    expect(await outputFor(segment, both, { maxInlineBytes: total })).toHaveProperty('audio')
    expect(await outputFor(segment, both, { maxInlineBytes: total - 1 })).toMatch(/budget/)
  })

  it('includes previous data URLs and charges no bytes for a read that fails midway', async () => {
    const limits = { maxInlineBytes: jpeg.length * 2 }
    const read = vi.fn().mockReturnValueOnce(single).mockReturnValueOnce({ ...single, audio: m4a })
      .mockReturnValueOnce(single).mockReturnValueOnce(single)
    const ask = async (request, item, call_id) => {
      const response = complete({ ...item, id: 'item_' + call_id, call_id })
      return (await advanceVideoResponse(reopen(request), response, { read, limits })).request
    }
    const one = await ask(first(), framesOnly, 'a')
    const two = await ask(one, segment, 'b')
    expect(two.input.at(-1).output).toMatch(/budget/)
    const three = await ask(two, framesOnly, 'c')
    expect(three.input.at(-1).output).toHaveProperty('frames')
    const four = await ask(three, framesOnly, 'd')
    expect(four.input.at(-1).output).toMatch(/budget/)
    expect(read.mock.calls.map(([, , budget]) => budget.maxInlineBytes)).toEqual([jpeg.length * 2, jpeg.length, jpeg.length])
    await expect(advanceVideoResponse(four, answered, { read, limits: { maxInlineBytes: 1 } }))
      .rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' })
    const corrupt = reopen(one)
    corrupt.input.at(-1).output.frames[0].image_url = 'file:///synthetic'
    await expect(advanceVideoResponse(corrupt, answered, { read })).rejects.toMatchObject({ code: 'INVALID_HISTORY' })
  })

  it('accounts for compressed audio after restart and rejects frame requests above budget before reading', async () => {
    const read = vi.fn(() => ({ audio: m4a }))
    const options = { read, limits: { maxDecodedAudioBytes: 48_000, maxFrames: 2 } }
    const { request } = await advanceVideoResponse(first(), complete(audioOnly), options)
    expect(request.input.at(-1).output.audio).toEqual({ start_seconds: 3, audio_url: m4a.audioUrl })
    const next = complete({ ...audioOnly, call_id: 'again', id: 'vrc_c' }, { ...framesOnly, call_id: 'images', id: 'vrc_d' })
    const result = await advanceVideoResponse(reopen(request), next, options)
    for (const receipt of result.request.input.slice(-2)) expect(receipt.output).toMatch(/budget/)
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0][2]).toEqual({
      maxFrames: 2, maxDecodedAudioBytes: 48_000, maxImageBytes: 50 * 1024 ** 2,
      maxAudioUrlBytes: 50 * 1024 ** 2, maxInlineBytes: 512 * 1024 ** 2 - 1,
    })
  })

  it('cannot raise protocol ceilings or supply a negative budget', async () => {
    for (const limits of [
      { maxInlineBytes: 512 * 1024 ** 2 }, { maxImageBytes: -1 }, { maxDecodedAudioBytes: 64 * 1024 ** 2 + 1 },
      { maxFrames: 16_385 }, { maxAudioUrlBytes: Infinity },
    ]) {
      await expect(outputFor(framesOnly, single, limits)).rejects.toMatchObject({ code: 'INVALID_REQUEST' })
    }
  })
})
