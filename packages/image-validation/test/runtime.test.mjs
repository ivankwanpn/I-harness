import { describe, expect, it, vi } from 'vitest'
import { InvalidImageError, validateImage } from '@ih-neo/image-validation'
import { imageInput, pngWithIdat, rgbPng } from './fixtures.mjs'

const info = { width: 1, height: 1, frames: 1 }
const png = (index) => imageInput(rgbPng(1, 1, [index, 0, 0]), 'image/png')
const DECODE_REFUSAL = 'Invalid image: image cannot be fully decoded or exceeds dimension/frame limits'
const BUSY = 'Image validator is busy; retry after pending images finish'

describe('result cache', () => {
  it('returns defensive copies of cached successful results', async () => {
    const input = png(1)
    const first = await validateImage(input)
    expect(first).toEqual(info)
    first.width = 999
    first.frames = 7
    const second = await validateImage(input)
    expect(second).toEqual(info)
    expect(second).not.toBe(first)
    const third = await validateImage(png(1))
    expect(third).toEqual(info)
  }, 30000)

  it('replays cached decoder refusals as InvalidImageError with the stable reason', async () => {
    const input = imageInput(pngWithIdat(1, 1, Buffer.from('bad zlib payload')), 'image/png')
    const first = await validateImage(input).catch((error) => error)
    const second = await validateImage(input).catch((error) => error)
    expect(first).toBeInstanceOf(InvalidImageError)
    expect(second).toBeInstanceOf(InvalidImageError)
    expect(second).not.toBe(first)
    expect(first.message).toBe(DECODE_REFUSAL)
    expect(second.message).toBe(DECODE_REFUSAL)
  }, 30000)

  it('does not cache an aborted validation and releases its slot', async () => {
    const input = png(2)
    const controller = new AbortController()
    const reason = new Error('caller cancelled the decode')
    const pending = validateImage(input, { signal: controller.signal })
    setImmediate(() => controller.abort(reason))
    const error = await pending.catch((cause) => cause)
    expect(error).toBe(reason)
    expect(error).not.toBeInstanceOf(InvalidImageError)
    // The aborted bytes are still valid and must not be remembered as a refusal.
    expect(await validateImage(input)).toEqual(info)
    expect(await validateImage(png(3))).toEqual(info)
  }, 30000)

  it('removes an aborted waiter from the pending queue without consuming a slot', async () => {
    const activeOne = validateImage(png(4))
    const activeTwo = validateImage(png(5))
    const controller = new AbortController()
    const reason = new Error('dropped from the queue')
    const queued = validateImage(png(6), { signal: controller.signal })
    controller.abort(reason)
    const dropped = await queued.catch((cause) => cause)
    expect(dropped).toBe(reason)
    expect(dropped).not.toBeInstanceOf(InvalidImageError)
    expect(await activeOne).toEqual(info)
    expect(await activeTwo).toEqual(info)
    expect(await validateImage(png(7))).toEqual(info)
  }, 30000)
})

describe('timeout, concurrency and pending queue', () => {
  it('times out after 5 seconds, kills the decoder and leaves the slot usable', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const input = png(8)
      const pending = validateImage(input)
      const settled = pending.catch((error) => error)
      await vi.advanceTimersByTimeAsync(5000)
      const error = await settled
      expect(error).toBeInstanceOf(Error)
      expect(error).not.toBeInstanceOf(InvalidImageError)
      expect(error.message).toBe('Image validation timed out after 5 seconds')
    } finally {
      vi.useRealTimers()
    }
    // Timeouts are infrastructure errors, not cached refusals; the same bytes decode afterwards.
    expect(await validateImage(png(8))).toEqual(info)
    expect(await validateImage(png(9))).toEqual(info)
  }, 30000)

  it('accepts two active decoders and 32 pending validations, then fails fast with a stable busy error', async () => {
    const controllers = Array.from({ length: 34 }, () => new AbortController())
    const reasons = controllers.map((_, index) => new Error(`cancelled queued validation ${index}`))
    const accepted = controllers.map((controller, index) =>
      validateImage(png(10 + index), { signal: controller.signal }).catch((error) => error),
    )
    const busy = await validateImage(png(60)).catch((error) => error)
    expect(busy).toBeInstanceOf(Error)
    expect(busy).not.toBeInstanceOf(InvalidImageError)
    expect(busy.message).toBe(BUSY)

    // Entries 0 and 1 hold the two active slots; entries 2..33 fill the 32 pending positions.
    expect(controllers).toHaveLength(34)
    for (let index = 2; index < controllers.length; index++) controllers[index].abort(reasons[index])
    const outcomes = await Promise.all(accepted)
    expect(outcomes[0]).toEqual(info)
    expect(outcomes[1]).toEqual(info)
    for (let index = 2; index < outcomes.length; index++) expect(outcomes[index]).toBe(reasons[index])

    // The busy outcome was not cached and the slots are free again.
    expect(await validateImage(png(60))).toEqual(info)
  }, 30000)

  it('starts queued validations once an active slot is released', async () => {
    const inputs = [70, 71, 72, 73].map((index) => png(index))
    const results = await Promise.all(inputs.map((input) => validateImage(input)))
    expect(results).toEqual([info, info, info, info])
  }, 30000)
})
