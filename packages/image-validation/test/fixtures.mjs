// Fresh fixtures authored for the Neo validator tests. Small images are built from
// bytes here so the tests do not depend on the legacy package or its test data.
import { crc32, deflateSync } from 'node:zlib'
import sharp from 'sharp'

export const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

export function pngChunk(type, data) {
  const length = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const checksum = Buffer.alloc(4)
  checksum.writeUInt32BE(crc32(body) >>> 0)
  return Buffer.concat([length, body, checksum])
}

function ihdr(width, height, colorType) {
  const data = Buffer.alloc(13)
  data.writeUInt32BE(width, 0)
  data.writeUInt32BE(height, 4)
  data[8] = 8 // bit depth
  data[9] = colorType
  return data
}

/** A structurally valid flat-colour RGB PNG. */
export function rgbPng(width = 1, height = 1, rgb = [255, 0, 0]) {
  const stride = width * 3 + 1
  const raw = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = y * stride + 1 + x * 3
      raw[offset] = rgb[0]
      raw[offset + 1] = rgb[1]
      raw[offset + 2] = rgb[2]
    }
  }
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr(width, height, 2)),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** A structurally valid grayscale PNG whose pixels are all zero; small on disk even at large dimensions. */
export function blankPng(width, height) {
  const raw = Buffer.alloc((width + 1) * height)
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr(width, height, 0)),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

/** A structurally valid PNG container with caller-supplied IDAT bytes. */
export function pngWithIdat(width, height, idat, colorType = 2) {
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', ihdr(width, height, colorType)),
    pngChunk('IDAT', idat),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

export function gifHeader(width = 1, height = 1) {
  const screen = Buffer.alloc(7)
  screen.writeUInt16LE(width, 0)
  screen.writeUInt16LE(height, 2)
  screen[4] = 0xf0 // global colour table of two entries, 8-bit colour resolution
  return Buffer.concat([
    Buffer.from('GIF89a', 'ascii'),
    screen,
    Buffer.from([255, 0, 0, 0, 0, 255]),
  ])
}

/** One 1x1 frame: clear code, literal colour index, end code, each a 3-bit LZW code. */
export function gifFrame(index = 0) {
  const value = 4 | ((index % 2) << 3) | (5 << 6)
  return Buffer.concat([
    Buffer.from([0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0]),
    Buffer.from([2, 2, value & 0xff, (value >> 8) & 0xff, 0]),
  ])
}

/** A valid GIF89a: one header plus the requested number of 1x1 image frames and a trailer. */
export function animatedGif(frames = 1) {
  const parts = [gifHeader()]
  for (let index = 0; index < frames; index++) parts.push(gifFrame(index))
  parts.push(Buffer.from([0x3b]))
  return Buffer.concat(parts)
}

export function imageInput(bytes, mediaType) {
  return { mediaType, dataBase64: Buffer.from(bytes).toString('base64') }
}

/** Real 3x2 encoders provided by the declared sharp dependency. */
export async function sharpFixtures() {
  const base = () =>
    sharp({ create: { width: 3, height: 2, channels: 4, background: { r: 12, g: 34, b: 56, alpha: 1 } } })
  return {
    'image/png': await base().png().toBuffer(),
    'image/jpeg': await base().jpeg({ quality: 85 }).toBuffer(),
    'image/gif': await base().gif().toBuffer(),
    'image/webp': await base().webp({ lossless: true }).toBuffer(),
  }
}
