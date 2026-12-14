import { imageLimits } from '@ih-neo/core'

let database
const listeners = new Set()
const channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel('ih-neo-image-drafts') : null
if (channel)
  channel.onmessage = (e) => {
    for (const notify of listeners) notify(e.data)
  }
function openDatabase() {
  if (!database) {
    database = new Promise((resolve, reject) => {
      const req = indexedDB.open('ih-neo-attachments', 1)
      req.onupgradeneeded = () => req.result.createObjectStore('drafts')
      req.onsuccess = () => {
        const db = req.result
        db.onversionchange = () => {
          db.close()
          database = undefined
        }
        resolve(db)
      }
      req.onerror = () => reject(req.error)
      req.onblocked = () => reject(Error('其他視窗正佔用圖片草稿資料庫。'))
    })
    void database.catch(() => {
      database = undefined
    })
  }
  return database
}
export function watchImageDrafts(fn) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}
export async function readImageDraft(key) {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const req = db.transaction('drafts', 'readonly').objectStore('drafts').get(key)
    req.onsuccess = () => resolve(req.result ?? [])
    req.onerror = () => reject(req.error)
  })
}
async function update(key, apply) {
  const db = await openDatabase()
  return new Promise((resolve, reject) => {
    const tx = db.transaction('drafts', 'readwrite'),
      store = tx.objectStore('drafts'),
      req = store.get(key)
    let error
    req.onsuccess = () => {
      try {
        const items = apply(req.result ?? [])
        if (
          items.length > imageLimits.count ||
          items.reduce((s, i) => s + i.ref.bytes, 0) > imageLimits.total
        )
          throw Error('每筆最多 10 張圖片，合計 20 MiB。')
        if (items.length) store.put(items, key)
        else store.delete(key)
      } catch (e) {
        error = e
        tx.abort()
      }
    }
    tx.oncomplete = () => {
      for (const fn of listeners) fn(key)
      channel?.postMessage(key)
      resolve()
    }
    tx.onabort = () => reject(error ?? tx.error ?? Error('無法保存圖片草稿。'))
    tx.onerror = () => {}
  })
}
export function addToImageDraft(key, items) {
  return update(key, (old) => [...old, ...items])
}
export function restoreForkImages(key, intent, refs, payloads) {
  if (!Array.isArray(payloads) || refs.length !== payloads.length) throw Error('分支圖片草稿不完整。')
  const items = refs.map((ref, i) => {
    const p = payloads[i]
    const bytes = Uint8Array.from(atob(p.dataBase64), (c) => c.charCodeAt(0))
    if (bytes.byteLength !== ref.bytes || p.mediaType !== ref.mediaType) throw Error('無法核對分支圖片草稿。')
    return {
      id: intent + '.' + i,
      ref,
      blob: new File([bytes], ref.name ?? 'image', { type: ref.mediaType }),
    }
  })
  return update(key, (existing) => [
    ...existing,
    ...items.filter((item) => !existing.some((old) => old.id === item.id)),
  ])
}
export function removeFromImageDraft(key, ids) {
  if (!ids?.length) return Promise.resolve()
  const removed = new Set(ids)
  return update(key, (old) => old.filter((item) => !removed.has(item.id)))
}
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
