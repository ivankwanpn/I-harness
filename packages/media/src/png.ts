import { fail } from './media.ts'

const signature = [137, 80, 78, 71, 13, 10, 26, 10]
interface Size {
  readonly width: number
  readonly height: number
}

// Check the container before preview. Full pixel decoding belongs to the host's image pipeline.
function checkPng(bytes: Uint8Array, info: Size) {
  if (bytes.length < 57 || !signature.every((n, i) => bytes[i] === n)) fail('INVALID_PNG')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let imageData = false
  for (let offset = 8; offset + 12 <= bytes.length; ) {
    const size = view.getUint32(offset)
    const type = view.getUint32(offset + 4)
    const end = offset + 12 + size
    if (end > bytes.length) fail('INVALID_PNG')
    if (offset === 8) {
      if (
        type !== 0x49484452 || // IHDR
        size !== 13 ||
        view.getUint32(16) !== info.width ||
        view.getUint32(20) !== info.height
      )
        fail('INVALID_PNG')
    } else if (type === 0x49484452 || type === 0x6163544c) {
      fail('INVALID_PNG') // duplicate IHDR or animated PNG (acTL)
    } else if (type === 0x49444154 && size > 0) {
      imageData = true // IDAT
    } else if (type === 0x49454e44) {
      if (!imageData || size !== 0 || end !== bytes.length) fail('INVALID_PNG')
      return // IEND
    }
    offset = end
  }
  fail('INVALID_PNG')
}

export async function pngFile(
  data: Blob | Uint8Array,
  info: Size,
  filename: string,
  remaining: number,
  maxBytes = 10 * 1024 * 1024,
): Promise<File> {
  if (!(data instanceof Blob) && !(data instanceof Uint8Array)) fail('INVALID_PNG')
  const size = data instanceof Blob ? data.size : data.byteLength
  if (size > maxBytes || size > remaining) fail('LIMIT_EXCEEDED')
  const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : new Uint8Array(data)
  checkPng(bytes, info)
  return new File([bytes], filename, { type: 'image/png', lastModified: 0 })
}
