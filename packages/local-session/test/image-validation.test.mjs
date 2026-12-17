import { expect, it, vi } from 'vitest'
import { inspectInputImages } from '../src/images.mjs'

// A single synthetic 1x1 PNG, authored for this migration test.
const PIXEL_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgljAAAABtAEyjrQGtAAAAAElFTkSuQmCC'

it('validates image attachments with the Neo package instead of loading the legacy runtime entry', async () => {
  const load = vi.fn(() => {
    throw new Error('the legacy image-validation runtime entry must not be loaded')
  })
  const checked = await inspectInputImages(load, [
    { mediaType: 'image/png', name: 'pixel.png', dataBase64: PIXEL_PNG },
  ])
  expect(load).not.toHaveBeenCalled()
  expect(checked).toHaveLength(1)
  expect(checked[0].ref).toEqual({
    sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
    mediaType: 'image/png',
    bytes: Buffer.from(PIXEL_PNG, 'base64').length,
    width: 1,
    height: 1,
    name: 'pixel.png',
  })
  expect(checked[0].bytes.equals(Buffer.from(PIXEL_PNG, 'base64'))).toBe(true)
}, 30000)

it('maps Neo InvalidImageError from structural and decoder refusals to INVALID_IMAGE_ATTACHMENT', async () => {
  const load = vi.fn()
  const structural = await inspectInputImages(load, [
    { mediaType: 'image/jpeg', name: 'actually-a-png.jpg', dataBase64: PIXEL_PNG },
  ]).catch((error) => error)
  expect(structural).toMatchObject({ code: 'INVALID_IMAGE_ATTACHMENT' })
  expect(structural.publicMessage).toBe('請選擇有效的 PNG、JPEG、WebP 或 GIF 圖片。')

  const brokenJpeg = Buffer.from('/9j/4AAQSkZJRgABAQ', 'base64').toString('base64')
  const decoder = await inspectInputImages(load, [
    { mediaType: 'image/jpeg', name: 'truncated.jpg', dataBase64: brokenJpeg },
  ]).catch((error) => error)
  expect(decoder).toMatchObject({ code: 'INVALID_IMAGE_ATTACHMENT' })
  expect(decoder.publicMessage).toBe('請選擇有效的 PNG、JPEG、WebP 或 GIF 圖片。')
  expect(load).not.toHaveBeenCalled()
}, 30000)

it('propagates caller cancellation before validation', async () => {
  const load = vi.fn()
  const reason = new Error('cancelled attachment inspection')
  const error = await inspectInputImages(
    load,
    [{ mediaType: 'image/png', name: 'pixel.png', dataBase64: PIXEL_PNG }],
    AbortSignal.abort(reason),
  ).catch((cause) => cause)
  expect(error).toBe(reason)
  expect(load).not.toHaveBeenCalled()
})
