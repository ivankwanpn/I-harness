import { describe, expect, it, vi } from 'vitest'
import { advanceVideoResponse, createVideoRequest, inspectVideoResponse } from '@ih-neo/responses-video'

const videoId = 'session-clip'
const initial = () => createVideoRequest({ videoId, prompt: 'What is visible and audible?' })
const response = (...output) => ({ status: 'completed', output })
const saved = (value) => JSON.parse(JSON.stringify(value))
const metadata = {
  type: 'video_metadata_call', video_id: videoId, id: 'vmc_1', call_id: 'meta_1', execution: 'client',
}
const sample = {
  type: 'video_read_call', video_id: videoId, id: 'vrc_2', call_id: 'sample_2', status: 'completed',
  start_seconds: 0, end_seconds: 0.5, modalities: ['frames', 'audio'], compression: 0.05,
  frames: { fps: 4, crop: { x: 0, y: 0, width: 32, height: 24 }, size: { width: 1, height: 1 } },
}
const audioOnly = { ...sample, id: 'vrc_3', call_id: 'audio_3', modalities: ['audio'], frames: null }
const done = response({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'A tone.' }] })
const info = { durationSeconds: 0.5, width: 32, height: 24, sourceFps: null, hasAudio: true }
const imageUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const frames = [0, 0.25].map((timestampSeconds) => ({ imageUrl, timestampSeconds }))

// Half a second of nonzero mono 24 kHz PCM16 with a real WAV header.
function tone() {
  const wav = Buffer.alloc(44 + 24_000)
  wav.write('RIFF')
  wav.writeUInt32LE(wav.length - 8, 4)
  wav.write('WAVEfmt ', 8)
  wav.writeUInt32LE(16, 16)
  wav.writeUInt16LE(1, 20)
  wav.writeUInt16LE(1, 22)
  wav.writeUInt32LE(24_000, 24)
  wav.writeUInt32LE(48_000, 28)
  wav.writeUInt16LE(2, 32)
  wav.writeUInt16LE(16, 34)
  wav.write('data', 36)
  wav.writeUInt32LE(wav.length - 44, 40)
  for (let i = 0; i < 12_000; i++) wav.writeInt16LE(Math.round(5000 * Math.sin(i * Math.PI / 12)), 44 + 2 * i)
  return { startSeconds: 0, durationSeconds: 0.5, audioUrl: 'data:audio/wav;base64,' + wav.toString('base64') }
}

async function withMetadata(data) {
  const step = await advanceVideoResponse(initial(), response(metadata), { read: () => data })
  return saved(step.request)
}

describe('synchronous inspection before approval', () => {
  it('exposes only ordered, detached calls and lets the host defer reading until a later step', async () => {
    const request = initial()
    const received = response({ type: 'reasoning', encrypted_content: 'opaque' }, metadata, sample)
    const original = saved(received)
    const audio = tone()
    const read = vi.fn((call) => call.kind === 'metadata' ? info : { frames, audio })
    const inspection = inspectVideoResponse(request, received)
    expect(inspection).toEqual({
      kind: 'calls',
      calls: [
        { kind: 'metadata', videoId, callId: 'meta_1' },
        {
          kind: 'read', videoId, callId: 'sample_2', startSeconds: 0, endSeconds: 0.5,
          modalities: ['frames', 'audio'], frames: sample.frames, compression: 0.05,
        },
      ],
    })
    const approved = saved(inspection.calls)
    inspection.calls[1].frames.size.height = 99
    inspection.calls[1].modalities.length = 0
    expect(inspectVideoResponse(request, received).calls).toEqual(approved)
    expect(read).not.toHaveBeenCalled()
    expect(received).toEqual(original)

    const results = new Map(approved.map((call) => [call.callId, read(call)]))
    const step = await advanceVideoResponse(saved(request), saved(received), {
      read: (call) => results.get(call.callId) ?? null,
    })
    expect(read.mock.calls.map(([call]) => call)).toEqual(approved)
    expect(step.request.input.at(-1)).toEqual({
      type: 'video_read_call_output', execution: 'client', call_id: 'sample_2', status: 'completed',
      output: {
        frames: [{ timestamp_seconds: 0, image_url: imageUrl }, { timestamp_seconds: 0.25, image_url: imageUrl }],
        audio: { start_seconds: 0, audio_url: audio.audioUrl },
      },
    })
    expect(inspectVideoResponse(saved(step.request), done)).toEqual({ kind: 'final', text: 'A tone.' })
    expect(() => inspectVideoResponse(step.request, done, { maxDecodedAudioBytes: 23_999 }))
      .toThrow(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }))
  })

  it('returns terminal text or refusal without exposing replay or requiring a reader', () => {
    const refusal = response({ type: 'message', role: 'assistant', content: [{ type: 'refusal', refusal: 'Declined' }] })
    expect(inspectVideoResponse(initial(), refusal)).toEqual({ kind: 'refusal', text: 'Declined' })
    expect(inspectVideoResponse(initial(), { ...response(), output_text: 'Done' })).toEqual({ kind: 'final', text: 'Done' })
    expect(() => inspectVideoResponse(initial(), response())).toThrow(expect.objectContaining({ code: 'INVALID_RESPONSE' }))
    expect(() => inspectVideoResponse(initial(), { ...done, status: 'incomplete' }))
      .toThrow(expect.objectContaining({ code: 'INCOMPLETE_RESPONSE' }))
    expect(() => inspectVideoResponse(initial(), done, { maxInlineBytes: -1 }))
      .toThrow(expect.objectContaining({ code: 'INVALID_REQUEST' }))
  })

  it('allows denial or cancellation between inspection and the receipt step', async () => {
    const request = initial()
    const received = response(metadata, sample)
    const { calls } = inspectVideoResponse(request, received)
    const accepted = new Map([[calls[0].callId, info]])
    const read = vi.fn((call) => accepted.get(call.callId) ?? null)
    const signal = AbortSignal.abort()
    await expect(advanceVideoResponse(request, received, { read, signal })).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(read).not.toHaveBeenCalled()
    const step = await advanceVideoResponse(request, received, { read })
    expect(step.request.input.at(-1)).toMatchObject({
      call_id: calls[1].callId, type: 'video_read_call_output', status: 'completed',
      output: 'The requested video data is unavailable.',
    })
    expect(inspectVideoResponse(saved(step.request), done).kind).toBe('final')
  })

  it('rejects an entire invalid batch before approval and rechecks changed calls during advance', async () => {
    const read = vi.fn()
    for (const change of [
      { video_id: 'different-session' }, { call_id: '' }, { call_id: 'a'.repeat(65) },
      { call_id: metadata.call_id }, { file_id: 'file-123' }, { execution: 'server' }, { status: 'incomplete' },
      { compression: 1.1 }, { frames: { fps: 2, crop: { ...sample.frames.crop, x: 0x1_0000_0000 } } },
    ]) {
      const received = response(metadata, { ...sample, ...change })
      expect(() => inspectVideoResponse(initial(), received)).toThrow(expect.objectContaining({ code: 'INVALID_CALL' }))
    }
    const valid = response(saved(sample))
    expect(inspectVideoResponse(initial(), valid).kind).toBe('calls')
    valid.output[0].video_id = 'other'
    await expect(advanceVideoResponse(initial(), valid, { read })).rejects.toMatchObject({ code: 'INVALID_CALL' })
    expect(read).not.toHaveBeenCalled()
  })

  it('uses the same history and call IDs on restart', async () => {
    const request = await withMetadata(info)
    expect(() => inspectVideoResponse(request, response(metadata))).toThrow(expect.objectContaining({ code: 'INVALID_CALL' }))
    request.input.at(-1).call_id = 'wrong'
    expect(() => inspectVideoResponse(request, response(sample))).toThrow(expect.objectContaining({ code: 'INVALID_HISTORY' }))
  })
})

describe('incomplete source metadata and native reads', () => {
  it.each([
    [null, true], [null, false], [null, null], [23.976, null],
  ])('reports only measured facts when sourceFps is %s and hasAudio is %s', async (sourceFps, hasAudio) => {
    const request = await withMetadata({ ...info, sourceFps, hasAudio, path: 'never include', note: 'never include' })
    const expected = { duration_seconds: 0.5, width: 32, height: 24, source_fps: sourceFps, has_audio: hasAudio }
    expect(request.input.at(-1)).toEqual({
      type: 'video_metadata_call_output', call_id: 'meta_1', execution: 'client',
      output: 'Incomplete video metadata (null means unknown). ' + JSON.stringify(expected),
    })
    expect(inspectVideoResponse(request, response(sample))).toMatchObject({ kind: 'calls' })
    expect(JSON.stringify(request)).not.toContain('never include')
  })

  it('restores the exact duration and silence, permits frames and avoids reading a missing soundtrack', async () => {
    const request = await withMetadata({ ...info, hasAudio: false })
    const read = vi.fn(() => ({ frames }))
    const step = await advanceVideoResponse(request, response({ ...sample, end_seconds: 6 }, audioOnly), { read })
    expect(read).toHaveBeenCalledTimes(1)
    expect(read.mock.calls[0][0]).toMatchObject({ callId: sample.call_id, endSeconds: 0.5 })
    const [mixed, sound] = step.request.input.slice(-2)
    expect(mixed.output.frames).toHaveLength(2)
    expect(mixed.output).not.toHaveProperty('audio')
    expect(sound).toMatchObject({
      type: 'video_read_call_output', call_id: audioOnly.call_id, status: 'completed', output: 'This video has no audio track.',
    })
    expect(inspectVideoResponse(saved(step.request), done).kind).toBe('final')
    const added = saved(step.request)
    added.input.at(-2).output.audio = { start_seconds: 0, audio_url: tone().audioUrl }
    expect(() => inspectVideoResponse(added, done)).toThrow(expect.objectContaining({ code: 'INVALID_HISTORY' }))
  })

  it('preserves known audio without knowing source fps, including audio-only Chromium results', async () => {
    const request = await withMetadata(info)
    const audio = tone()
    const step = await advanceVideoResponse(request, response(audioOnly), { read: () => ({ frames: [], audio }) })
    expect(step.request.input.at(-1).output).toEqual({ audio: { start_seconds: 0, audio_url: audio.audioUrl } })
    expect(inspectVideoResponse(saved(step.request), done).kind).toBe('final')
    for (const result of [{ frames }, { frames, audio: null }]) {
      const missing = await advanceVideoResponse(request, response(sample), { read: () => result })
      expect(missing.request.input.at(-1).output).toBe('The requested video data is unavailable.')
    }
  })

  it('does not infer silence from unknown audio and checks crop bounds with a partial receipt', async () => {
    const request = await withMetadata({ ...info, hasAudio: null })
    const read = vi.fn().mockReturnValueOnce({ frames }).mockReturnValueOnce({ frames, audio: null })
      .mockReturnValueOnce({ frames, audio: tone() })
    const advance = async (call) => (await advanceVideoResponse(request, response(call), { read })).request.input.at(-1)
    expect((await advance(sample)).output).toBe('The requested video data is unavailable.')
    expect((await advance(sample)).output).toHaveProperty('frames')
    expect((await advance(sample)).output).toHaveProperty('audio')
    const outside = { ...sample.frames, crop: { ...sample.frames.crop, x: 1 } }
    expect((await advance({ ...sample, frames: outside })).output).toBe('The requested video data is unavailable.')
    expect(read).toHaveBeenCalledTimes(3)
  })

  it('requires explicit null and refuses invalid numbers or arbitrary metadata text', async () => {
    for (const value of [
      '/not/metadata', { ...info, sourceFps: 'unknown' }, { ...info, hasAudio: 'yes' },
      { ...info, sourceFps: -1, hasAudio: null }, { ...info, sourceFps: undefined },
      { ...info, hasAudio: undefined }, { ...info, durationSeconds: NaN },
      { ...info, width: 0x1_0000_0000 }, { ...info, height: 1.5 },
    ]) {
      expect((await withMetadata(value)).input.at(-1).output).toBe('The requested video data is unavailable.')
    }
  })

  it('never accepts a modified diagnostic, arbitrary text, or nullable metadata objects on replay', async () => {
    const request = await withMetadata(info)
    const partial = request.input.at(-1).output
    const wire = { duration_seconds: 0.5, width: 32, height: 24, source_fps: null, has_audio: true }
    for (const output of [
      wire, { ...wire, source_fps: 30, has_audio: null }, partial + ' extra text',
      partial.replace('null,', '24,'), partial.replace('null,', '"unknown",'),
      partial.replace('32', '0'), partial.replace('true', '1'), partial.replace('0.5', '0.50'),
      partial.replace('{', '{"path":"/private",'), partial.replace('{', '{"width":32,'),
      partial.replace('{', '{ '), partial.slice(0, -2), 'any other message',
    ]) {
      const modified = saved(request)
      modified.input.at(-1).output = output
      expect(() => inspectVideoResponse(modified, done)).toThrow(expect.objectContaining({ code: 'INVALID_HISTORY' }))
    }
    const { request: sampled } = await advanceVideoResponse(initial(), response(audioOnly), { read: () => null })
    sampled.input.at(-1).output = partial
    expect(() => inspectVideoResponse(sampled, done)).toThrow(expect.objectContaining({ code: 'INVALID_HISTORY' }))
  })
})
