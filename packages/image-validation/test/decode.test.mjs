import { describe, expect, it } from 'vitest'
import { InvalidImageError, validateImage } from '@ih-neo/image-validation'
import { animatedGif, blankPng, imageInput, pngWithIdat, rgbPng, sharpFixtures } from './fixtures.mjs'

const fixtures = await sharpFixtures()
const DECODE_REFUSAL = 'Invalid image: image cannot be fully decoded or exceeds dimension/frame limits'

async function decoded(input) {
  const info = await validateImage(input)
  expect(info).toEqual({ width: expect.any(Number), height: expect.any(Number), frames: expect.any(Number) })
  return info
}

async function refusal(input) {
  const outcome = await validateImage(input).then(
    (info) => ({ resolved: info }),
    (error) => ({ error }),
  )
  expect(outcome).toHaveProperty('error')
  expect(outcome.error).toBeInstanceOf(InvalidImageError)
  expect(outcome.error.name).toBe('InvalidImageError')
  return outcome.error.message
}

describe('native sharp decoding', () => {
  it.each(Object.entries(fixtures))('fully decodes a generated %s image', async (mediaType, bytes) => {
    expect(await decoded(imageInput(bytes, mediaType))).toEqual({ width: 3, height: 2, frames: 1 })
  }, 30000)

  it('reports the frame count of animated GIFs, including the 100-frame limit', async () => {
    expect(await decoded(imageInput(animatedGif(1), 'image/gif'))).toEqual({ width: 1, height: 1, frames: 1 })
    expect(await decoded(imageInput(animatedGif(2), 'image/gif'))).toEqual({ width: 1, height: 1, frames: 2 })
    expect(await decoded(imageInput(animatedGif(100), 'image/gif'))).toEqual({ width: 1, height: 1, frames: 100 })
  }, 30000)

  it('refuses bytes that pass container checks but fail the native decode', async () => {
    const corruptPng = pngWithIdat(1, 1, Buffer.from('this is not a zlib stream'))
    expect(await refusal(imageInput(corruptPng, 'image/png'))).toBe(DECODE_REFUSAL)
  })

  it('refuses a truncated JPEG with a stable message and no decoder diagnostics', async () => {
    const jpeg = fixtures['image/jpeg']
    const truncated = jpeg.subarray(0, Math.max(4, Math.floor(jpeg.length / 2)))
    const message = await refusal(imageInput(truncated, 'image/jpeg'))
    expect(message).toBe(DECODE_REFUSAL)
    expect(message).not.toMatch(/vips|sharp|premature|libjpeg|corrupt data/i)
  })

  it('refuses a truncated WebP container before decoding', async () => {
    const webp = fixtures['image/webp']
    expect(await refusal(imageInput(webp.subarray(0, webp.length - 3), 'image/webp'))).toBe(
      'Invalid image: incomplete WebP container',
    )
  })
})

describe('dimension and pixel limits enforced by the decoder', () => {
  it.each([
    ['width above 8192', 8193, 1],
    ['height above 8192', 1, 8193],
  ])('refuses %s', async (_label, width, height) => {
    expect(await refusal(imageInput(rgbPng(width, height), 'image/png'))).toBe(DECODE_REFUSAL)
  }, 30000)

  it('refuses an image above 16 million pixels although within the decoder pixel limit', async () => {
    const bomb = blankPng(5000, 5000)
    expect(bomb.length).toBeLessThan(10 * 1024 * 1024)
    expect(await refusal(imageInput(bomb, 'image/png'))).toBe(DECODE_REFUSAL)
  }, 30000)
})
