import { imageLimits } from '@ih-neo/core'

// Images stay in the current window only. A selected attachment is validated
// once, kept in memory with the composer, and never written to local storage.
export function imagePayload(file, ref) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onabort = reader.onerror = () => reject(Error('無法讀取圖片原檔。'))
    reader.onload = () => {
      const data = reader.result
      const comma = typeof data === 'string' ? data.indexOf(',') : -1
      if (comma < 0) reject(Error('圖片資料不完整。'))
      else
        resolve({
          mediaType: ref.mediaType,
          ...(ref.name && { name: ref.name }),
          dataBase64: data.slice(comma + 1),
        })
    }
    reader.readAsDataURL(file)
  })
}

export function forkImageItems(refs, payloads) {
  if (!Array.isArray(payloads) || refs.length !== payloads.length) throw Error('分支圖片不完整。')
  return refs.map((ref, i) => {
    const p = payloads[i]
    const bytes = Uint8Array.from(atob(p.dataBase64), (c) => c.charCodeAt(0))
    if (bytes.byteLength !== ref.bytes || p.mediaType !== ref.mediaType) throw Error('無法核對分支圖片。')
    return {
      id: crypto.randomUUID(),
      ref,
      blob: new File([bytes], ref.name ?? 'image', { type: ref.mediaType }),
    }
  })
}

export async function inspectFiles(bridge, sessionId, files) {
  if (
    !files.length ||
    files.length > imageLimits.count ||
    files.some((f) => !f.size || f.size > imageLimits.bytes) ||
    files.reduce((n, f) => n + f.size, 0) > imageLimits.total
  )
    throw Error('每張圖片最多 10 MiB，每筆最多 10 張、合計 20 MiB。')
  const data = []
  for (const file of files) {
    const mediaType =
      file.type ||
      { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' }[
        file.name?.split('.').at(-1)?.toLowerCase()
      ]
    if (!['image/png', 'image/jpeg', 'image/gif', 'image/webp'].includes(mediaType))
      throw Error('請選擇 PNG、JPEG、GIF 或 WebP。')
    data.push(await imagePayload(file, { mediaType, name: file.name || undefined }))
  }
  const refs = await bridge.request('inspectImages', { sessionId, imageData: data })
  if (
    refs.length !== files.length ||
    refs.some((r, i) => r.bytes !== files[i].size || r.mediaType !== data[i].mediaType)
  )
    throw Error('圖片解碼收據不符。')
  return refs.map((ref, i) => ({ id: crypto.randomUUID(), ref, blob: files[i] }))
}
