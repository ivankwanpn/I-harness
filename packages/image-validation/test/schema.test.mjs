import { describe, expect, it } from 'vitest'
import { InvalidImageError, validateImage } from '@ih-neo/image-validation'
import {
  PNG_SIGNATURE,
  animatedGif,
  gifFrame,
  gifHeader,
  imageInput,
  pngChunk,
  rgbPng,
} from './fixtures.mjs'

const MAX_BYTES = 10 * 1024 * 1024
const MAX_BASE64_LENGTH = Math.ceil(MAX_BYTES / 3) * 4
const MAX_FRAMES = 100

/** Structural refusals happen in-process before a decoder child is started. */
async function refusal(input) {
  const outcome = await validateImage(input).then(
    (info) => ({ resolved: info }),
    (error) => ({ error }),
  )
  expect(outcome).toHaveProperty('error')
  expect(outcome.error).toBeInstanceOf(InvalidImageError)
  expect(outcome.error.name).toBe('InvalidImageError')
  expect(outcome.error.message.startsWith('Invalid image: ')).toBe(true)
  return outcome.error.message.slice('Invalid image: '.length)
}

describe('input shape and base64 canonical form', () => {
  it.each([
    [undefined, 'expected an image object'],
    [null, 'expected an image object'],
    ['image/png', 'expected an image object'],
    [42, 'expected an image object'],
  ])('rejects a non-object image value %j', async (value, reason) => {
    expect(await refusal(value)).toBe(reason)
  })

  it.each([
    {},
    { mediaType: 'image/svg+xml', dataBase64: 'AAAA' },
    { mediaType: 'image/avif', dataBase64: 'AAAA' },
    { mediaType: 'video/mp4', dataBase64: 'AAAA' },
    { mediaType: null, dataBase64: 'AAAA' },
    { mediaType: { toString: () => 'image/png' }, dataBase64: 'AAAA' },
  ])('rejects unsupported or non-string media type %j', async (mediaType) => {
    expect(await refusal(mediaType)).toBe('unsupported media type')
  })

  it.each([
    ['empty string', ''],
    ['non-string number', 12],
    ['non-string null', null],
    ['non-string buffer', Buffer.from('hello')],
    ['too long for the 10 MiB limit', 'A'.repeat(MAX_BASE64_LENGTH + 1)],
  ])('rejects dataBase64 with %s', async (_label, dataBase64) => {
    expect(await refusal({ mediaType: 'image/png', dataBase64 })).toBe('empty image or image exceeds 10 MiB')
  })

  it.each([
    ['missing padding', 'AAA'],
    ['whitespace', 'AA AA'],
    ['newline', 'AAAA\n'],
    ['URL-safe alphabet', '____'],
    ['three padding characters', 'A==='],
    ['padding in the middle', 'AA==AAAA'],
    ['extra length', 'AAAAA'],
  ])('rejects noncanonical base64 with %s', async (_label, dataBase64) => {
    expect(await refusal({ mediaType: 'image/png', dataBase64 })).toBe('noncanonical base64')
  })

  it('rejects nonzero unused base64 bits even when the bytes would decode', async () => {
    expect(await refusal({ mediaType: 'image/png', dataBase64: 'AB==' })).toBe(
      'noncanonical base64 or image exceeds 10 MiB',
    )
  })

  it('rejects a canonical base64 string that decodes to more than 10 MiB', async () => {
    const oversized = Buffer.alloc(MAX_BYTES + 1, 0x41).toString('base64')
    expect(oversized.length).toBeLessThanOrEqual(MAX_BASE64_LENGTH)
    expect(await refusal({ mediaType: 'image/png', dataBase64: oversized })).toBe(
      'noncanonical base64 or image exceeds 10 MiB',
    )
  })
})

describe('declared MIME type must match the bytes', () => {
  const validPng = rgbPng(2, 2)
  const validGif = animatedGif(1)

  it.each([
    ['plain text as PNG', imageInput(Buffer.from('plain text, not an image'), 'image/png')],
    ['PNG bytes declared as JPEG', imageInput(validPng, 'image/jpeg')],
    ['PNG bytes declared as GIF', imageInput(validPng, 'image/gif')],
    ['PNG bytes declared as WebP', imageInput(validPng, 'image/webp')],
    ['GIF bytes declared as PNG', imageInput(validGif, 'image/png')],
    ['JPEG magic declared as PNG', imageInput(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10]), 'image/png')],
    ['WebP magic declared as PNG', imageInput(Buffer.from('RIFF\0\0\0\0WEBP'), 'image/png')],
  ])('rejects %s', async (_label, input) => {
    expect(await refusal(input)).toBe('bytes do not match declared media type')
  })
})

describe('PNG container integrity', () => {
  const valid = rgbPng(2, 2)

  it('rejects an empty or signature-only buffer as an incomplete PNG', async () => {
    // The PNG magic alone passes detection but has no chunks at all.
    expect(await refusal(imageInput(PNG_SIGNATURE, 'image/png'))).toBe('incomplete PNG')
  })

  it('rejects a PNG without an IEND chunk', async () => {
    expect(await refusal(imageInput(valid.subarray(0, valid.length - 12), 'image/png'))).toBe('incomplete PNG')
  })

  it('rejects a PNG without IDAT data', async () => {
    const noData = Buffer.concat([
      PNG_SIGNATURE,
      valid.subarray(8, 8 + 12 + 13),
      pngChunk('IEND', Buffer.alloc(0)),
    ])
    expect(await refusal(imageInput(noData, 'image/png'))).toBe('incomplete PNG')
  })

  it('rejects a truncated final chunk', async () => {
    expect(await refusal(imageInput(valid.subarray(0, valid.length - 5), 'image/png'))).toBe('truncated PNG chunk')
  })

  it('rejects a truncated chunk length header', async () => {
    expect(await refusal(imageInput(valid.subarray(0, 20), 'image/png'))).toBe('truncated PNG chunk')
  })

  it('rejects a checksum mismatch in a chunk', async () => {
    const corrupted = Buffer.from(valid)
    corrupted[29] ^= 0x01 // Last byte of the IHDR CRC.
    expect(await refusal(imageInput(corrupted, 'image/png'))).toBe('PNG checksum mismatch')
  })

  it('rejects a payload byte change that breaks the chunk checksum', async () => {
    const corrupted = Buffer.from(valid)
    const idat = corrupted.indexOf(Buffer.from('IDAT', 'ascii'))
    expect(idat).toBeGreaterThan(0)
    corrupted[idat + 4] ^= 0x01 // First byte of the IDAT payload.
    expect(await refusal(imageInput(corrupted, 'image/png'))).toBe('PNG checksum mismatch')
  })

  it('requires IHDR as the first chunk with a 13-byte payload', async () => {
    const wrongFirst = Buffer.concat([
      PNG_SIGNATURE,
      pngChunk('IDAT', Buffer.from('x')),
      pngChunk('IEND', Buffer.alloc(0)),
    ])
    expect(await refusal(imageInput(wrongFirst, 'image/png'))).toBe('missing PNG header')
    const wrongSize = Buffer.concat([
      PNG_SIGNATURE,
      pngChunk('IHDR', Buffer.alloc(12)),
      pngChunk('IDAT', Buffer.from('x')),
      pngChunk('IEND', Buffer.alloc(0)),
    ])
    expect(await refusal(imageInput(wrongSize, 'image/png'))).toBe('missing PNG header')
  })

  it('rejects IEND with a payload', async () => {
    const invalidEnd = Buffer.concat([valid.subarray(0, valid.length - 12), pngChunk('IEND', Buffer.from([0]))])
    expect(await refusal(imageInput(invalidEnd, 'image/png'))).toBe('invalid PNG end')
  })

  it('rejects bytes after IEND', async () => {
    expect(await refusal(imageInput(Buffer.concat([valid, Buffer.from([0])]), 'image/png'))).toBe('invalid PNG end')
  })
})

describe('GIF container integrity', () => {
  const header = gifHeader()

  it('rejects a truncated header', async () => {
    expect(await refusal(imageInput(Buffer.from('GIF89a'), 'image/gif'))).toBe('truncated GIF header')
    expect(await refusal(imageInput(header.subarray(0, 13), 'image/gif'))).toBe('truncated GIF header')
  })

  it('requires at least one frame before the trailer', async () => {
    expect(await refusal(imageInput(Buffer.concat([header, Buffer.from([0x3b])]), 'image/gif'))).toBe('invalid GIF trailer')
  })

  it('rejects missing and trailing bytes around the trailer', async () => {
    expect(await refusal(imageInput(Buffer.concat([header, gifFrame(0)]), 'image/gif'))).toBe('missing GIF trailer')
    expect(await refusal(imageInput(Buffer.concat([animatedGif(1), Buffer.from([0])]), 'image/gif'))).toBe('invalid GIF trailer')
  })

  it('rejects an unknown block introducer', async () => {
    expect(await refusal(imageInput(Buffer.concat([header, Buffer.from([0x00])]), 'image/gif'))).toBe('invalid GIF block')
  })

  it('rejects a truncated extension sub-block', async () => {
    const truncated = Buffer.concat([header, Buffer.from([0x21, 0xf9, 5, 0, 0, 0, 0])])
    expect(await refusal(imageInput(truncated, 'image/gif'))).toBe('truncated GIF data')
  })

  it('rejects an extension without a data terminator', async () => {
    const unterminated = Buffer.concat([header, Buffer.from([0x21, 0xf9, 2, 0, 0])])
    expect(await refusal(imageInput(unterminated, 'image/gif'))).toBe('missing GIF data terminator')
  })

  it('rejects a truncated frame descriptor', async () => {
    const truncated = Buffer.concat([header, Buffer.from([0x2c, 0, 0, 0])])
    expect(await refusal(imageInput(truncated, 'image/gif'))).toBe('truncated GIF frame header')
  })

  it(`allows ${MAX_FRAMES} frames by structure and rejects frame ${MAX_FRAMES + 1}`, async () => {
    // 100 frames pass the structural checker and reach the decoder; the 101st is refused before decoding.
    const allowed = await validateImage(imageInput(animatedGif(MAX_FRAMES), 'image/gif')).catch((error) => error)
    expect(allowed).toEqual({ width: 1, height: 1, frames: MAX_FRAMES })
    expect(await refusal(imageInput(animatedGif(MAX_FRAMES + 1), 'image/gif'))).toBe('animation exceeds frame limit')
  }, 30000)
})

describe('WebP container integrity', () => {
  it('requires the RIFF size to match the buffer length', async () => {
    expect(await refusal(imageInput(Buffer.from('RIFF\0\0\0\0WEBP'), 'image/webp'))).toBe('incomplete WebP container')
    const wrongSize = Buffer.alloc(20)
    wrongSize.write('RIFF', 0, 'ascii')
    wrongSize.writeUInt32LE(100, 4)
    wrongSize.write('WEBP', 8, 'ascii')
    expect(await refusal(imageInput(wrongSize, 'image/webp'))).toBe('incomplete WebP container')
  })
})

describe('abort before validation', () => {
  it('rejects with the caller reason and not InvalidImageError', async () => {
    const reason = new Error('cancelled before validation')
    const error = await validateImage(null, { signal: AbortSignal.abort(reason) }).catch((cause) => cause)
    expect(error).toBe(reason)
    expect(error).not.toBeInstanceOf(InvalidImageError)

    const defaultAbort = await validateImage(null, { signal: AbortSignal.abort() }).catch((cause) => cause)
    expect(defaultAbort).not.toBeInstanceOf(InvalidImageError)
    expect(defaultAbort.name).toBe('AbortError')
  })
})
