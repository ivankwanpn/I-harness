import type { InputImage } from '@ih-neo/contracts'
export type { InputImage } from '@ih-neo/contracts'

export const imageLimits = Object.freeze({
  count: 10,
  bytes: 10 * 1024 * 1024,
  total: 20 * 1024 * 1024,
  dimension: 8192,
  pixels: 16 * 1024 * 1024,
})
const media = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
function invalid(): never {
  throw Object.assign(new Error('Invalid image attachment metadata.'), {
    code: 'INVALID_IMAGE_REFERENCE',
    publicMessage: '無法核對圖片附件資料。',
  })
}
const size = (n: unknown, max: number): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= max
export function inputImages(value: unknown): readonly InputImage[] {
  if (!Array.isArray(value) || !value.length || value.length > imageLimits.count) return invalid()
  let total = 0
  const result = Array.from(value, (item) => {
    if (
      !item ||
      typeof item !== 'object' ||
      Array.isArray(item) ||
      Object.keys(item).some((k) => !['sha256', 'mediaType', 'bytes', 'width', 'height', 'name'].includes(k))
    )
      return invalid()
    const { sha256, mediaType, bytes, width, height, name } = item
    if (
      typeof sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/.test(sha256) ||
      !media.has(mediaType) ||
      !size(bytes, imageLimits.bytes) ||
      !size(width, imageLimits.dimension) ||
      !size(height, imageLimits.dimension) ||
      width * height > imageLimits.pixels ||
      (name !== undefined &&
        (typeof name !== 'string' || !name.length || name.length > 256 || /[\x00-\x1f\x7f/\\]/u.test(name)))
    )
      return invalid()
    total += bytes
    return Object.freeze({ sha256, mediaType, bytes, width, height, ...(name !== undefined && { name }) })
  })
  if (total > imageLimits.total) return invalid()
  return Object.freeze(result)
}
/** Optional image references attached to a validated tool result. An empty list carries no images. */
export function toolOutputImages(value: unknown): readonly InputImage[] | undefined {
  if (value === undefined) return
  if (!Array.isArray(value)) return invalid()
  if (!value.length) return
  return inputImages(value)
}
export function sameImages(a?: readonly InputImage[], b?: readonly InputImage[]) {
  return (
    (a?.length ?? 0) === (b?.length ?? 0) &&
    (!a ||
      a.every((x, i) => {
        const y = b?.[i]
        return (
          y &&
          x.sha256 === y.sha256 &&
          x.mediaType === y.mediaType &&
          x.bytes === y.bytes &&
          x.width === y.width &&
          x.height === y.height &&
          x.name === y.name
        )
      }))
  )
}
