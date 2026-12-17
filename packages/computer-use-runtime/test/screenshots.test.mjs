import { createHash } from 'node:crypto'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import {
  MAX_PENDING_SCREENSHOT_BYTES,
  MAX_PENDING_SCREENSHOT_CAPTURES,
  MAX_SCREENSHOT_CAPTURE_BYTES,
  SCREENSHOT_CAPTURE_TTL_MS,
  ScreenshotCapturePipeline,
} from '../src/screenshots.ts'
import { PNG_BASE64, PNG_HEIGHT, PNG_WIDTH } from './helpers.mjs'

const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64')
const capture = (png = PNG_BYTES) => ({ png, width: PNG_WIDTH, height: PNG_HEIGHT })
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')

async function save(pipeline, context, value = capture()) {
  return pipeline.run(context, async () => pipeline.saveAttachment(value))
}

function bigCapture(size = 9 * 1024 * 1024) {
  const png = new Uint8Array(size)
  png.set(PNG_BYTES.subarray(0, 33))
  return { png, width: PNG_WIDTH, height: PNG_HEIGHT }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('bounded screenshot capture store', () => {
  it('only accepts structurally valid PNG captures inside an active screenshot call and returns opaque ids', async () => {
    const pipeline = new ScreenshotCapturePipeline()
    expect(() => pipeline.saveAttachment(capture())).toThrow()
    const disabled = pipeline.createCallContext('session-a', false)
    await expect(save(pipeline, disabled)).rejects.toThrow()
    const context = pipeline.createCallContext('session-a', true)
    const id = await save(pipeline, context)
    expect(id).toMatch(/^cua-shot-[0-9a-f]{36}$/)
    expect(pipeline.claimCapture(context, id)).toMatchObject({ width: PNG_WIDTH, height: PNG_HEIGHT })
    expect(pipeline.claimCapture(disabled, id)).toBeUndefined()
    expect(pipeline.claimCapture(pipeline.createCallContext('session-b', true), id)).toBeUndefined()
    // One screenshot call can retain at most one capture.
    await expect(save(pipeline, context)).rejects.toThrow()
    pipeline.release(context)
    expect(pipeline.claimCapture(context, id)).toBeUndefined()

    const bad = pipeline.createCallContext('session-bad', true)
    const tooLarge = new Uint8Array(MAX_SCREENSHOT_CAPTURE_BYTES + 1)
    tooLarge.set(PNG_BYTES.subarray(0, 33))
    for (const value of [
      null,
      {},
      { png: 'not-bytes', width: PNG_WIDTH, height: PNG_HEIGHT },
      { png: PNG_BYTES, width: 0, height: PNG_HEIGHT },
      { png: PNG_BYTES, width: PNG_WIDTH + 1, height: PNG_HEIGHT },
      { png: Buffer.from('not a png'), width: PNG_WIDTH, height: PNG_HEIGHT },
      { png: PNG_BYTES, width: PNG_WIDTH, height: PNG_HEIGHT, extra: true },
      { png: tooLarge, width: PNG_WIDTH, height: PNG_HEIGHT },
    ]) {
      await expect(save(pipeline, bad, value)).rejects.toThrow()
    }
    // Validation failures did not consume the call's single capture slot.
    const valid = await save(pipeline, bad)
    expect(pipeline.claimCapture(bad, valid)).toBeDefined()
    pipeline.release(bad)
    pipeline.close()
  })

  it('caps pending captures per session and runtime-wide by count', async () => {
    const pipeline = new ScreenshotCapturePipeline()
    const first = pipeline.createCallContext('session-a', true)
    const second = pipeline.createCallContext('session-a', true)
    const firstId = await save(pipeline, first)
    // Another active call in the same session cannot retain a second screenshot.
    await expect(save(pipeline, second)).rejects.toThrow(/session/i)
    pipeline.release(first)
    expect(pipeline.claimCapture(first, firstId)).toBeUndefined()

    const contexts = Array.from({ length: MAX_PENDING_SCREENSHOT_CAPTURES }, (_, index) =>
      pipeline.createCallContext('parallel-' + index, true),
    )
    for (const context of contexts) await save(pipeline, context)
    const overflow = pipeline.createCallContext('parallel-overflow', true)
    await expect(save(pipeline, overflow)).rejects.toThrow(/pending screenshots/i)
    pipeline.release(contexts[0])
    const id = await save(pipeline, overflow)
    expect(pipeline.claimCapture(overflow, id)).toBeDefined()
    for (const context of [...contexts.slice(1), overflow]) pipeline.release(context)
    const reused = pipeline.createCallContext('parallel-reused', true)
    expect(await save(pipeline, reused)).toMatch(/^cua-shot-/)
    pipeline.release(reused)
  })

  it('caps pending capture bytes runtime-wide and releases bytes on release, expiry and close', async () => {
    const pipeline = new ScreenshotCapturePipeline()
    const big = bigCapture()
    const contexts = Array.from({ length: 4 }, (_, index) =>
      pipeline.createCallContext('bytes-' + index, true),
    )
    for (const context of contexts.slice(0, 3)) await save(pipeline, context, big)
    expect(3 * big.png.byteLength).toBeLessThanOrEqual(MAX_PENDING_SCREENSHOT_BYTES)
    // A fourth 9 MiB capture would exceed the 32 MiB runtime-wide cap.
    await expect(save(pipeline, contexts[3], big)).rejects.toThrow(/byte limit/i)
    // Releasing one capture restores budget; a failed validation never consumes it.
    pipeline.release(contexts[0])
    const id = await save(pipeline, contexts[3], big)
    expect(pipeline.claimCapture(contexts[3], id)).toBeDefined()
    for (const context of contexts.slice(1)) pipeline.release(context)
    const after = pipeline.createCallContext('bytes-after', true)
    expect(await save(pipeline, after)).toMatch(/^cua-shot-/)
    pipeline.release(after)
  })

  it('expires unpublished captures after the TTL and clears everything on close', async () => {
    vi.useFakeTimers()
    const pipeline = new ScreenshotCapturePipeline()
    const context = pipeline.createCallContext('session-ttl', true)
    const id = await save(pipeline, context)
    expect(pipeline.claimCapture(context, id)).toBeDefined()
    vi.advanceTimersByTime(SCREENSHOT_CAPTURE_TTL_MS + 1)
    expect(pipeline.claimCapture(context, id)).toBeUndefined()
    // The call slot is still marked, but releasing it is harmless and the store is empty.
    pipeline.release(context)
    vi.useRealTimers()

    const second = pipeline.createCallContext('session-close', true)
    const secondId = await save(pipeline, second)
    const secondEntry = pipeline.claimCapture(second, secondId)
    expect(secondEntry).toBeDefined()
    const publisher = async () => []
    pipeline.bindPublisher(publisher)
    pipeline.close()
    expect(pipeline.isClosed()).toBe(true)
    expect(pipeline.getPublisher()).toBeUndefined()
    expect(pipeline.claimCapture(second, secondId)).toBeUndefined()
    expect(() => pipeline.bindPublisher(publisher)).toThrow(/closed/i)
    await expect(save(pipeline, pipeline.createCallContext('after-close', true))).rejects.toThrow()
    await expect(pipeline.publishCapture(publisher, 'session-close', secondEntry, undefined)).rejects.toThrow()
  })
})
