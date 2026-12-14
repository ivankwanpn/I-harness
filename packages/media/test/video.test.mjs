import { resolveObjectURL } from 'node:buffer'
import { getEventListeners } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { openChromiumVideo } from '@ih-neo/media'
import { mp4, webm } from './containers.mjs'
import { png } from './synthetic.mjs'

function pcm(rate = 24000) {
  const left = new Float32Array(rate * 3)
  const right = new Float32Array(rate * 3)
  left.set([1, 0.5, -1, 2], rate - 1)
  right.set([1, 0, -1, 1], rate - 1)
  return {
    sampleRate: rate,
    length: left.length,
    numberOfChannels: 2,
    getChannelData: vi.fn((index) => [left, right][index]),
  }
}

function chromium(options = {}) {
  const video = Object.assign(new EventTarget(), {
    duration: 3, videoWidth: 2, videoHeight: 1, readyState: 2, seeking: false,
    pause: vi.fn(),
    removeAttribute(name) { delete this[name] },
    load() {
      if (!this.src) return
      this.url = this.src
      queueMicrotask(() => this.dispatchEvent(new Event('loadedmetadata')))
    },
    ...options,
  })
  let position = 0
  const seeks = []
  Object.defineProperty(video, 'currentTime', {
    get: () => position,
    set(seconds) {
      seeks.push(seconds)
      if (video.stalled) return
      position = Math.min(seconds, 3.000125)
      queueMicrotask(() => video.dispatchEvent(new Event('seeked')))
    },
  })
  const draw = vi.fn()
  const canvas = {
    getContext: () => ({ drawImage: draw }),
    toBlob: vi.fn((done, type) => done(new Blob([png(position * 10, canvas.width, canvas.height)], { type }))),
  }
  const audio = { decodeAudioData: vi.fn(async () => pcm()), close: vi.fn(async () => {}) }
  const elements = {
    video: vi.fn(() => video),
    canvas: vi.fn(() => canvas),
    audioContext: vi.fn(() => audio),
  }
  return { video, canvas, seeks, draw, audio, elements }
}

const range = { startSeconds: 1, endSeconds: 3 }
const frames = { ...range, frames: { fps: 2 } }
const sound = { ...range, audio: true }

describe('local video segments', () => {
  it('uses source pixels, exact output size, and one WAV for a half-open two-second read', async () => {
    const { elements, video, seeks, draw, canvas, audio } = chromium({ videoWidth: 1920, videoHeight: 1080 })
    const source = mp4()
    const session = await openChromiumVideo(source, elements)
    expect(session.info).toEqual({
      width: 1920, height: 1080, durationSeconds: 3, hasAudio: true, sourceFps: 24000 / 1001,
    })
    expect(resolveObjectURL(video.url).type).toBe('video/mp4')
    expect(elements.audioContext).not.toHaveBeenCalled()
    expect(elements.canvas).not.toHaveBeenCalled()
    const crop = { x: 16, y: 24, width: 1280, height: 720 }
    const size = { width: 768, height: 432 }
    const pending = session.read({ ...sound, frames: { fps: 2, crop, size } })
    crop.x = 500
    size.height = 4
    const result = await pending
    expect(seeks).toEqual([1, 1.5, 2, 2.5])
    expect(result.frames.map((frame) => frame.timestampSeconds)).toEqual(seeks)
    for (const args of draw.mock.calls) expect(args).toEqual([video, 16, 24, 1280, 720, 0, 0, 768, 432])
    expect(draw).toHaveBeenCalledTimes(4)
    expect(result.frames[2].file.type).toBe('image/png')
    expect(Buffer.from(await result.frames[2].file.arrayBuffer())).toEqual(png(20, 768, 432))
    expect(canvas).toMatchObject({ width: 0, height: 0 })
    expect(elements.audioContext).toHaveBeenCalledWith(24000)
    expect(audio.decodeAudioData.mock.calls[0][0]).toEqual(await source.arrayBuffer())
    expect(audio.close).toHaveBeenCalledOnce()
    expect(result.audio.startSeconds).toBe(1)
    expect(result.audio.file.type).toBe('audio/wav')
    const wav = Buffer.from(await result.audio.file.arrayBuffer())
    expect(wav.length).toBe(44 + 2 * 24000 * 2)
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF')
    expect(wav.readUInt32LE(4)).toBe(wav.length - 8)
    expect(wav.toString('ascii', 8, 16)).toBe('WAVEfmt ')
    expect(wav.readUInt16LE(20)).toBe(1)
    expect(wav.readUInt16LE(22)).toBe(1)
    expect(wav.readUInt32LE(24)).toBe(24000)
    expect(wav.readUInt32LE(28)).toBe(48000)
    expect(wav.readUInt16LE(34)).toBe(16)
    expect(wav.toString('ascii', 36, 40)).toBe('data')
    expect(wav.readUInt32LE(40)).toBe(wav.length - 44)
    expect([44, 46, 48].map((at) => wav.readInt16LE(at))).toEqual([8192, -32768, 32767])
    session.close()
    session.close()
    expect(video.pause).toHaveBeenCalledOnce()
    expect(resolveObjectURL(video.url)).toBeUndefined()
  })

  it('does not quantize fractional positions, repeat a decimal endpoint or decode audio for frames', async () => {
    const { elements, seeks } = chromium({ duration: Infinity })
    const session = await openChromiumVideo(webm({ audio: true, durationNs: 40000000 }), elements)
    expect(session.info).toMatchObject({ durationSeconds: 3.000125, hasAudio: true, sourceFps: 25 })
    const startSeconds = 0.000123
    const result = await session.read({ startSeconds, endSeconds: 2, frames: { fps: 7.5 } })
    const expected = Array.from({ length: 15 }, (_, i) => startSeconds + i / 7.5)
    expect(result.frames.map((frame) => frame.timestampSeconds)).toEqual(expected)
    expect(seeks).toEqual([10_000_000, ...expected])
    const tail = await session.read({ startSeconds: 3.0001, endSeconds: 30, frames: {} })
    expect(tail.frames.map((frame) => frame.timestampSeconds)).toEqual([3.0001])
    const single = await session.read({ startSeconds: 0.7, endSeconds: 0.8, frames: { fps: 10 } })
    expect(single.frames).toHaveLength(1)
    expect(elements.audioContext).not.toHaveBeenCalled()
    session.close()
  })

  it('uses the actual variable sample durations and does not infer audio from the mdat payload', async () => {
    const { elements } = chromium()
    const session = await openChromiumVideo(mp4({ audio: false, timing: [[10, 1000], [5, 1600]] }), elements)
    expect(session.info).toMatchObject({ hasAudio: false, sourceFps: 20 })
    const result = await session.read({ ...sound, frames: {} })
    expect(result.frames.map((frame) => frame.timestampSeconds)).toEqual([1, 2])
    expect(result).not.toHaveProperty('audio')
    await expect(session.read(sound)).rejects.toMatchObject({ code: 'NO_AUDIO' })
    expect(elements.audioContext).not.toHaveBeenCalled()
    session.close()
  })

  it('accepts a silent WebM with no rate and never treats incomplete track metadata as silence', async () => {
    const { elements, audio } = chromium()
    const silent = await openChromiumVideo(webm(), elements)
    expect(silent.info).toMatchObject({ sourceFps: null, hasAudio: false })
    expect(await silent.read({ ...frames, audio: true })).not.toHaveProperty('audio')
    silent.close()
    const unknown = await openChromiumVideo(webm({ incomplete: true }), elements)
    expect(unknown.info).toMatchObject({ sourceFps: null, hasAudio: null })
    audio.decodeAudioData.mockRejectedValueOnce(Error('synthetic codec diagnostic'))
    await expect(unknown.read({ ...frames, audio: true })).rejects.toMatchObject({
      code: 'DECODE_FAILED', message: 'DECODE_FAILED',
    })
    expect(audio.close).toHaveBeenCalledOnce()
    expect((await unknown.read(frames)).frames).toHaveLength(4)
    unknown.close()
  })

  it('reports an unknown track without guessing and rejects a sub-millisecond seek mismatch', async () => {
    const { elements, draw } = chromium({ duration: 4 })
    delete elements.audioContext
    const session = await openChromiumVideo(mp4({ audio: false, extra: '????' }), elements)
    expect(session.info.hasAudio).toBeNull()
    await expect(session.read({ ...frames, audio: true })).rejects.toMatchObject({ code: 'DECODER_UNAVAILABLE' })
    await expect(session.read({ startSeconds: 3.000625, endSeconds: 4, frames: {} })).rejects.toMatchObject({
      code: 'DECODE_FAILED',
    })
    expect(draw).not.toHaveBeenCalled()
    session.close()
  })

  it('allows audio alone anywhere in the recording and respects the minimum clip length', async () => {
    const { elements, audio } = chromium()
    delete elements.canvas
    const session = await openChromiumVideo(webm({ audio: true }), elements)
    const short = { audio: true, startSeconds: 1.25, endSeconds: 1.26249 }
    await expect(session.read(short)).rejects.toMatchObject({ code: 'AUDIO_TOO_SHORT' })
    expect(elements.audioContext).not.toHaveBeenCalled()
    audio.decodeAudioData.mockResolvedValueOnce(pcm(16000))
    const clip = await session.read({ ...short, endSeconds: 1.2625 })
    expect(clip.frames).toEqual([])
    expect(clip.audio.startSeconds).toBe(1.25)
    const bytes = Buffer.from(await clip.audio.file.arrayBuffer())
    expect(bytes.readUInt32LE(24)).toBe(16000)
    expect(bytes.length).toBe(44 + 200 * 2)
    // A silent portion of an audio track is still a real clip.
    expect(bytes.subarray(44).every((byte) => byte === 0)).toBe(true)
    const exact = await session.read({ startSeconds: 0.2, endSeconds: 0.2125, audio: true })
    expect(exact.audio.file.size).toBe(44 + 300 * 2)
    await expect(session.read({ ...short, startSeconds: 0.25 })).resolves.toHaveProperty('audio')
    session.close()
  })

  it('rejects non-video sources before allocation, and releases a container with no video stream', async () => {
    const { elements, video } = chromium({ videoWidth: 0, videoHeight: 0 })
    for (const source of [null, 'file.mp4', new Blob(), new Blob(['RIFF0000WAVE']), new Blob(['#EXTM3U'])]) {
      await expect(openChromiumVideo(source, elements)).rejects.toMatchObject({ code: 'INVALID_SOURCE' })
    }
    await expect(openChromiumVideo(mp4(), elements, AbortSignal.abort())).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(elements.video).not.toHaveBeenCalled()
    await expect(openChromiumVideo(mp4(), elements)).rejects.toMatchObject({ code: 'NO_VIDEO' })
    expect(resolveObjectURL(video.url)).toBeUndefined()
  })

  it('refuses malformed, ambiguous and excessive reads before any audio or frame sampling', async () => {
    const { elements, seeks } = chromium()
    const session = await openChromiumVideo(mp4(), elements)
    for (const bad of [
      null, range, { ...frames, startSeconds: -0.01 }, { ...frames, startSeconds: 3, endSeconds: 4 },
      { ...frames, startSeconds: NaN }, { ...frames, endSeconds: 1 }, { ...frames, endSeconds: Infinity },
      { ...frames, endSeconds: 2n }, { ...frames, audio: 'true' }, { ...sound, frames: null },
      { ...sound, frames: { fps: 0 } }, { ...sound, frames: { fps: NaN } }, { ...sound, frames: { fps: null } },
      { ...sound, frames: { crop: { x: 1, y: 0, width: 2, height: 1 } } },
      { ...sound, frames: { crop: { x: 0.5, y: 0, width: 1, height: 1 } } },
      { ...sound, frames: { size: { width: 0, height: 1 } } },
      { ...sound, frames: { size: { width: 2 } } }, { ...sound, frames: { extra: 1 } },
    ]) await expect(session.read(bad)).rejects.toMatchObject({ code: 'INVALID_SELECTION' })
    for (const shape of [{ fps: 2000 }, { size: { width: 4096, height: 4097 } }]) {
      await expect(session.read({ ...sound, frames: shape })).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' })
    }
    expect(seeks).toEqual([])
    expect(elements.audioContext).not.toHaveBeenCalled()
    session.close()
  })

  it('reports unavailable and invalid audio, truncated clips and wrong-size PNGs without partial results', async () => {
    const { elements, audio, canvas } = chromium()
    const { audioContext, ...withoutAudio } = elements
    const video = await openChromiumVideo(mp4(), withoutAudio)
    await expect(video.read(sound)).rejects.toMatchObject({ code: 'DECODER_UNAVAILABLE' })
    video.close()
    const session = await openChromiumVideo(mp4({ timing: [] }), elements)
    expect(session.info).toMatchObject({ sourceFps: null, hasAudio: true })
    const malformed = pcm()
    malformed.getChannelData(0)[24000] = NaN
    audio.decodeAudioData.mockResolvedValueOnce(malformed)
    await expect(session.read(sound)).rejects.toMatchObject({ code: 'DECODE_FAILED' })
    audio.decodeAudioData.mockResolvedValueOnce({ ...pcm(), length: 24001 })
    await expect(session.read(sound)).rejects.toMatchObject({ code: 'AUDIO_TOO_SHORT' })
    canvas.toBlob.mockImplementationOnce((done) => done(new Blob([png(1, 3, 2)])))
    await expect(session.read({ ...frames, audio: true })).rejects.toMatchObject({ code: 'INVALID_PNG' })
    expect(audio.close).toHaveBeenCalledTimes(3)
    expect(canvas.width).toBe(0)
    session.close()
  })

  it('cancels a pending audio decode immediately and discards late samples before a new read', async () => {
    const { elements, audio, draw } = chromium()
    const session = await openChromiumVideo(mp4(), elements)
    const started = Promise.withResolvers()
    const late = Promise.withResolvers()
    audio.decodeAudioData.mockImplementationOnce(() => {
      started.resolve()
      return late.promise
    })
    const controller = new AbortController()
    const pending = session.read({ ...frames, audio: true }, controller.signal)
    await started.promise
    await expect(session.read(frames)).rejects.toMatchObject({ code: 'BUSY' })
    controller.abort('synthetic reason')
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED', message: 'CANCELLED' })
    expect(audio.close).toHaveBeenCalledOnce()
    expect(draw).not.toHaveBeenCalled()
    const ignored = pcm()
    late.resolve(ignored)
    expect((await session.read(frames)).frames).toHaveLength(4)
    expect(ignored.getChannelData).not.toHaveBeenCalled()
    expect(audio.close).toHaveBeenCalledOnce()
    session.close()
  })

  it('stops a pending local file read before it can create an audio context', async () => {
    const { elements } = chromium()
    const session = await openChromiumVideo(mp4(), elements)
    const cancel = vi.fn()
    const stream = new ReadableStream({ cancel })
    const open = vi.spyOn(Blob.prototype, 'stream').mockReturnValueOnce(stream)
    try {
      const controller = new AbortController()
      const pending = session.read(sound, controller.signal)
      expect(stream.locked).toBe(true)
      controller.abort()
      await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
      expect(stream.locked).toBe(false)
      expect(cancel).toHaveBeenCalledOnce()
      expect(elements.audioContext).not.toHaveBeenCalled()
    } finally {
      open.mockRestore()
      session.close()
    }
  })

  it('cancels a seek on lifetime abort, releases listeners and closes the object URL', async () => {
    const { elements, video } = chromium({ stalled: true })
    const lifetime = new AbortController()
    const session = await openChromiumVideo(webm(), elements, lifetime.signal)
    const pending = session.read(frames)
    expect(getEventListeners(video, 'seeked')).toHaveLength(1)
    lifetime.abort()
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
    for (const name of ['seeked', 'loadedmetadata', 'error']) expect(getEventListeners(video, name)).toHaveLength(0)
    expect(getEventListeners(lifetime.signal, 'abort')).toHaveLength(0)
    expect(resolveObjectURL(video.url)).toBeUndefined()
    await expect(session.read(frames)).rejects.toMatchObject({ code: 'CLOSED' })
  })

  it('closes a stalled audio decoder and unloads video on timeout', async () => {
    const { video, elements, audio } = chromium()
    const session = await openChromiumVideo(mp4(), elements)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const started = Promise.withResolvers()
      audio.decodeAudioData.mockImplementation(() => {
        started.resolve()
        return new Promise(() => {})
      })
      const pending = expect(session.read(sound)).rejects.toMatchObject({ code: 'TIMEOUT' })
      await started.promise
      await vi.advanceTimersByTimeAsync(15_000)
      await pending
      expect(audio.close).toHaveBeenCalledOnce()
      expect(resolveObjectURL(video.url)).toBeUndefined()
      await expect(session.read(frames)).rejects.toMatchObject({ code: 'CLOSED' })
    } finally {
      vi.useRealTimers()
      session.close()
    }
  })
})
