import { getEventListeners } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { frameTimes, MediaError, openMedia } from '@ih-neo/media'
import { png } from './synthetic.mjs'

const info = { kind: 'video', durationMs: 1000, width: 2, height: 1 }
const source = new File([Uint8Array.of(8, 17, 21, 42)], 'synthetic.capture')
const point = { atMs: 0 }
const range = { startMs: 0, endMs: 1000, count: 4 }

describe('frameTimes', () => {
  it('preserves the specified instant and samples a half-open range at distinct positions', () => {
    expect(frameTimes(1000, { atMs: 999 })).toEqual([999])
    expect(frameTimes(1000, { startMs: 500, endMs: 1000, count: 3 })).toEqual([500, 666, 833])
    expect(frameTimes(8, { startMs: 7, endMs: 8, count: 1 })).toEqual([7])
  })

  it('refuses invalid times, mixed requests and excessive or duplicate samples', () => {
    for (const bad of [
      null, {}, [], { atMs: 0.5 }, { atMs: -1 }, { atMs: NaN }, { atMs: 1000 }, { atMs: '0' },
      { ...point, ...range }, { ...range, count: 11 }, { ...range, count: 0 }, { ...range, count: Infinity },
      { ...range, startMs: 997 }, { ...range, startMs: 1000 }, { ...range, endMs: 1001 },
      { ...range, startMs: 1n }, { ...range, endMs: -1 },
    ]) {
      expect(() => frameTimes(1000, bad)).toThrowError(expect.objectContaining({ code: 'INVALID_SELECTION' }))
    }
    expect(() => frameTimes(Infinity, point)).toThrowError(MediaError)
  })
})

describe('a recording opened from Node', () => {
  it('samples in order, snapshots metadata and returns independent PNG Files for the host to review', async () => {
    const metadata = { ...info }
    const calls = []
    let buffer
    const session = await openMedia(source, async (blob) => {
      const pixels = new Uint8Array(await blob.arrayBuffer())
      return {
        info: metadata,
        async frame(ms) {
          calls.push(ms)
          buffer?.fill(0)
          buffer = png(pixels[Math.floor(ms / 250)])
          return buffer
        },
      }
    })
    metadata.width = 99
    expect(session.info).toEqual(info)
    expect(Object.isFrozen(session.info)).toBe(true)
    const request = { ...range }
    const pending = session.frames(request)
    request.count = 1
    const frames = await pending
    expect(calls).toEqual([0, 250, 500, 750])
    expect(frames.map((frame) => frame.atMs)).toEqual(calls)
    const { file } = frames[1]
    expect(file).toBeInstanceOf(File)
    expect(file.name).toBe('frame-250ms.png')
    expect(file.type).toBe('image/png')
    expect(Buffer.from(await file.arrayBuffer())).toEqual(png(17))
    expect((await session.frames({ atMs: 900 }))[0].atMs).toBe(900)
    session.close()
  })

  it('does not accept paths, URLs, empty blobs or an unavailable decoder', async () => {
    const decoder = vi.fn()
    for (const bad of [null, '/tmp/test.webm', 'https://invalid.example/test.mp4', new Blob()]) {
      await expect(openMedia(bad, decoder)).rejects.toMatchObject({ code: 'INVALID_SOURCE' })
    }
    expect(decoder).not.toHaveBeenCalled()
    await expect(openMedia(source)).rejects.toMatchObject({ code: 'DECODER_UNAVAILABLE' })
    const video = await openMedia(source, async () => ({ info }))
    await expect(video.frames(point)).rejects.toMatchObject({ code: 'DECODER_UNAVAILABLE' })
    video.close()
  })

  it('probes audio without reading any frames and refuses a video request', async () => {
    const frame = vi.fn()
    const audio = await openMedia(source, async () => ({ info: { kind: 'audio', durationMs: 250 }, frame }))
    expect(audio.info).toEqual({ kind: 'audio', durationMs: 250 })
    await expect(audio.frames(point)).rejects.toMatchObject({ code: 'NO_VIDEO' })
    expect(frame).not.toHaveBeenCalled()
    audio.close()
  })

  it('rejects invalid metadata before decoding pixels and releases each reader', async () => {
    for (const [override, code] of [
      [{ durationMs: NaN }, 'INVALID_METADATA'], [{ durationMs: 0 }, 'INVALID_METADATA'],
      [{ kind: 'unknown' }, 'INVALID_METADATA'], [{ height: 0 }, 'INVALID_METADATA'],
      [{ width: 8193 }, 'LIMIT_EXCEEDED'], [{ width: 4096, height: 4097 }, 'LIMIT_EXCEEDED'],
    ]) {
      const release = vi.fn()
      await expect(openMedia(source, async (_, lifetime) => {
        lifetime.addEventListener('abort', release)
        return { info: { ...info, ...override } }
      })).rejects.toMatchObject({ code })
      expect(release).toHaveBeenCalledOnce()
    }
  })

  it('checks the selection before seeking and rejects damaged or oversized output without partial results', async () => {
    const wrong = png()
    wrong.writeUInt32BE(1, 16)
    for (const [bad, code] of [
      [null, 'INVALID_PNG'], [new Blob(['text']), 'INVALID_PNG'], [png().subarray(0, -1), 'INVALID_PNG'],
      [wrong, 'INVALID_PNG'], [new Uint8Array(10 * 1024 * 1024 + 1), 'LIMIT_EXCEEDED'],
    ]) {
      const frame = vi.fn(async (ms) => ms === 0 ? png() : bad)
      const video = await openMedia(source, async () => ({ info, frame }))
      await expect(video.frames({ atMs: 1000 })).rejects.toMatchObject({ code: 'INVALID_SELECTION' })
      expect(frame).not.toHaveBeenCalled()
      await expect(video.frames(range)).rejects.toMatchObject({ code })
      expect(frame).toHaveBeenCalledTimes(2)
      video.close()
    }
  })

  it('does not expose decoder diagnostics or abort reasons', async () => {
    const decoder = vi.fn(async () => { throw Error('private synthetic label') })
    await expect(openMedia(source, decoder, AbortSignal.abort('reason'))).rejects.toMatchObject({
      code: 'CANCELLED', message: 'CANCELLED',
    })
    expect(decoder).not.toHaveBeenCalled()
    await expect(openMedia(source, decoder)).rejects.toMatchObject({
      name: 'MediaError', code: 'DECODE_FAILED', message: 'DECODE_FAILED',
    })
  })

  it('cancels a pending probe, detaches the host signal and ignores a late response', async () => {
    const controller = new AbortController()
    const late = Promise.withResolvers()
    const pending = openMedia(source, () => late.promise, controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
    late.resolve({ info })
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  })

  it('serializes seeks, cancels a request and permits a fresh selection after cancellation', async () => {
    const late = Promise.withResolvers()
    const frame = vi.fn().mockReturnValueOnce(late.promise).mockResolvedValue(png(5))
    const session = await openMedia(source, async () => ({ info, frame }))
    const controller = new AbortController()
    const first = session.frames(range, controller.signal)
    await expect(session.frames(point)).rejects.toMatchObject({ code: 'BUSY' })
    controller.abort()
    await expect(first).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(frame.mock.calls[0][1].aborted).toBe(true)
    late.resolve(png(7))
    const next = await session.frames({ atMs: 123 })
    expect(Buffer.from(await next[0].file.arrayBuffer())).toEqual(png(5))
    expect(frame).toHaveBeenCalledTimes(2)
    session.close()
  })

  it('invalidates pending work on close and never reuses a refused selection on reopen', async () => {
    const release = vi.fn()
    const late = Promise.withResolvers()
    const decoder = vi.fn(async (_, lifetime) => {
      lifetime.addEventListener('abort', release)
      return { info, frame: (ms) => ms === 0 ? late.promise : Promise.resolve(png(ms)) }
    })
    const old = await openMedia(source, decoder)
    const pending = old.frames(point)
    old.close()
    old.close()
    await expect(pending).rejects.toMatchObject({ code: 'CANCELLED' })
    await expect(old.frames(point)).rejects.toMatchObject({ code: 'CLOSED' })
    expect(release).toHaveBeenCalledOnce()
    const controller = new AbortController()
    const fresh = await openMedia(source, decoder, controller.signal)
    late.resolve(png())
    expect((await fresh.frames({ atMs: 75 }))[0].atMs).toBe(75)
    controller.abort()
    await expect(fresh.frames(point)).rejects.toMatchObject({ code: 'CLOSED' })
    expect(release).toHaveBeenCalledTimes(2)
    expect(decoder).toHaveBeenCalledTimes(2)
  })

  it('bounds a stalled decoder and releases the source on timeout', async () => {
    vi.useFakeTimers()
    try {
      const stalled = new Promise(() => {})
      const probe = expect(openMedia(source, () => stalled)).rejects.toMatchObject({ code: 'TIMEOUT' })
      await vi.advanceTimersByTimeAsync(15_000)
      await probe
      const session = await openMedia(source, async () => ({ info, frame: () => stalled }))
      const frame = expect(session.frames(point)).rejects.toMatchObject({ code: 'TIMEOUT' })
      await vi.advanceTimersByTimeAsync(15_000)
      await frame
      await expect(session.frames(point)).rejects.toMatchObject({ code: 'CLOSED' })
    } finally {
      vi.useRealTimers()
    }
  })
})
