import { resolveObjectURL } from 'node:buffer'
import { getEventListeners } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { createChromiumDecoder, openMedia } from '@ih-neo/media'
import { png } from './synthetic.mjs'

const recording = new Blob([Uint8Array.of(0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0)], {
  type: 'video/webm',
})

class Video extends EventTarget {
  duration = 3
  videoWidth = 2
  videoHeight = 1
  readyState = 2
  seeking = false
  position = 0
  seeks = []
  pause = vi.fn()
  load() {
    if (!this.src) return
    this.url = this.src
    queueMicrotask(() => this.dispatchEvent(new Event(this.error ? 'error' : 'loadedmetadata')))
  }
  removeAttribute(name) {
    delete this[name]
  }
  get currentTime() {
    return this.position
  }
  set currentTime(value) {
    this.seeking = true
    this.seeks.push(value)
    if (this.stalled) return
    queueMicrotask(() => {
      this.seeking = false
      this.position = Math.min(value, 3)
      this.dispatchEvent(new Event('seeked'))
    })
  }
}

function elements(video, encode = png) {
  const drawn = []
  const canvases = []
  const decoder = createChromiumDecoder({
    video: () => video,
    canvas() {
      const canvas = {
        getContext: () => ({
          drawImage: (v) => drawn.push([v.currentTime, canvas.width, canvas.height]),
        }),
        toBlob: (done, type) => {
          const bytes = encode(video.currentTime * 10)
          queueMicrotask(() => done(bytes && new Blob([bytes], { type })))
        },
      }
      canvases.push(canvas)
      return canvas
    },
  })
  return { decoder, drawn, canvases }
}

function released(video) {
  expect(video.pause).toHaveBeenCalledOnce()
  expect(video.src).toBeUndefined()
  expect(resolveObjectURL(video.url)).toBeUndefined()
  for (const type of ['loadedmetadata', 'error', 'seeked', 'loadeddata']) {
    expect(getEventListeners(video, type)).toHaveLength(0)
  }
}

describe('injected Chromium elements with synthetic events and PNGs', () => {
  it('refuses playlists before creating an element, even when labeled as a video', async () => {
    const video = vi.fn()
    const playlist = new File(['#EXTM3U\nhttps://invalid.example/part.ts'], 'test.mp4', { type: 'video/mp4' })
    await expect(openMedia(playlist, createChromiumDecoder({ video }))).rejects.toMatchObject({
      code: 'INVALID_SOURCE',
    })
    expect(video).not.toHaveBeenCalled()
  })

  it('binds a new object URL for each open and derives the type from the recording', async () => {
    const file = new Blob(['\x00\x00\x00\x14ftypisom'], { type: 'application/x-mpegURL' })
    const first = new Video()
    const old = await openMedia(file, elements(first).decoder)
    expect(resolveObjectURL(first.src).type).toBe('video/mp4')
    old.close()
    const second = new Video()
    const next = await openMedia(file, elements(second).decoder)
    expect(second.url).not.toBe(first.url)
    released(first)
    next.close()
    released(second)
  })

  it('seeks a duration-less WebM, reads only requested positions and releases the local URL', async () => {
    const video = new Video()
    video.duration = Infinity
    const { decoder, drawn, canvases } = elements(video)
    const media = await openMedia(recording, decoder)
    expect(media.info).toEqual({ kind: 'video', width: 2, height: 1, durationMs: 3000 })
    expect(video.muted).toBe(true)
    expect(resolveObjectURL(video.src).size).toBe(recording.size)
    expect(drawn).toEqual([])
    const frames = await media.frames({ startMs: 0, endMs: 3000, count: 3 })
    expect(video.seeks).toEqual([10_000_000, 0, 1, 2])
    expect(drawn).toEqual([[0, 2, 1], [1, 2, 1], [2, 2, 1]])
    expect(Buffer.from(await frames[2].file.arrayBuffer())).toEqual(png(20))
    for (const canvas of canvases) expect(canvas).toMatchObject({ width: 0, height: 0 })
    media.close()
    released(video)
  })

  it('waits for the first frame at zero and avoids a second seek to the same time', async () => {
    const video = new Video()
    video.readyState = 1
    const { decoder, drawn } = elements(video)
    const media = await openMedia(recording, decoder)
    const first = media.frames({ atMs: 0 })
    expect(drawn).toEqual([])
    video.readyState = 2
    video.dispatchEvent(new Event('loadeddata'))
    await first
    await media.frames({ atMs: 750 })
    await media.frames({ atMs: 750 })
    expect(video.seeks).toEqual([0.75])
    expect(drawn).toHaveLength(3)
    media.close()
    released(video)
  })

  it('can probe audio with no canvas', async () => {
    const video = new Video()
    video.videoHeight = video.videoWidth = 0
    const { decoder, canvases } = elements(video)
    const media = await openMedia(new Blob(['RIFF0000WAVE']), decoder)
    expect(resolveObjectURL(video.src).type).toBe('audio/wav')
    expect(media.info).toEqual({ kind: 'audio', durationMs: 3000 })
    await expect(media.frames({ atMs: 0 })).rejects.toMatchObject({ code: 'NO_VIDEO' })
    expect(canvases).toEqual([])
    media.close()
    released(video)
  })

  it('reclaims the URL after a decode refusal and reports no raw media error', async () => {
    const video = new Video()
    video.error = new Error('synthetic local details')
    await expect(openMedia(recording, elements(video).decoder)).rejects.toMatchObject({
      code: 'DECODE_FAILED', message: 'DECODE_FAILED',
    })
    released(video)
  })

  it('removes pending seek listeners on cancellation and discards the late event', async () => {
    const video = new Video()
    video.stalled = true
    const controller = new AbortController()
    const { decoder, drawn } = elements(video)
    const media = await openMedia(recording, decoder, controller.signal)
    const pending = media.frames({ atMs: 250 })
    expect(getEventListeners(video, 'seeked')).toHaveLength(1)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
    video.dispatchEvent(new Event('seeked'))
    expect(drawn).toEqual([])
    released(video)
  })

  it('releases a canvas on cancellation even when the encoder has not called back', async () => {
    const video = new Video()
    const encoding = Promise.withResolvers()
    const canvas = {
      getContext: () => ({ drawImage() {} }),
      toBlob: (done) => encoding.resolve(done),
    }
    const decoder = createChromiumDecoder({ video: () => video, canvas: () => canvas })
    const media = await openMedia(recording, decoder)
    const controller = new AbortController()
    const pending = media.frames({ atMs: 100 }, controller.signal)
    const complete = await encoding.promise
    expect(canvas.width).toBe(2)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(canvas).toMatchObject({ width: 0, height: 0 })
    complete(new Blob([png()]))
    media.close()
    released(video)
  })

  it('refuses a clamped seek or failed PNG encode instead of returning an earlier frame', async () => {
    const video = new Video()
    video.duration = 4
    const { decoder, drawn } = elements(video, () => null)
    const media = await openMedia(recording, decoder)
    await expect(media.frames({ atMs: 3600 })).rejects.toMatchObject({ code: 'DECODE_FAILED' })
    expect(drawn).toEqual([])
    await expect(media.frames({ atMs: 20 })).rejects.toMatchObject({ code: 'DECODE_FAILED' })
    expect(drawn).toEqual([[0.02, 2, 1]])
    media.close()
    released(video)
  })
})
