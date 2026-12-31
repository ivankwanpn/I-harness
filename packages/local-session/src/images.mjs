import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { open, mkdir, readdir, realpath, rename, unlink } from 'node:fs/promises'
import path from 'node:path'
import { imageLimits, inputImages } from '@ih-neo/core'
import { readTextJournal } from '@ih-neo/commit-log-journal'
import { InvalidImageError, validateImage } from '@ih-neo/image-validation'

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const failure = (code, message, cause) =>
  Object.assign(new Error(message, { cause }), { code, publicMessage: message })
const invalid = () => failure('INVALID_IMAGE_ATTACHMENT', '請選擇有效的 PNG、JPEG、WebP 或 GIF 圖片。')
const missing = () => failure('IMAGE_ATTACHMENT_MISSING', '這張圖片的原始檔案已無法讀取。')
const changed = () => failure('IMAGE_ATTACHMENT_CHANGED', '圖片位元組與送出時的收據不符。')

// `load` stays in the signature for existing workspace callers; image bytes are
// validated by the Neo-owned package and no longer use the legacy runtime.
export async function inspectInputImages(load, payloads, signal) {
  if (!Array.isArray(payloads) || !payloads.length || payloads.length > imageLimits.count) throw invalid()
  let total = 0
  const checked = []
  for (const item of payloads) {
    signal?.throwIfAborted()
    if (
      !item ||
      typeof item !== 'object' ||
      Object.keys(item).some((k) => !['mediaType', 'name', 'dataBase64'].includes(k))
    )
      throw invalid()
    const { name, mediaType, dataBase64 } = item
    if (
      typeof dataBase64 !== 'string' ||
      !dataBase64.length ||
      dataBase64.length > 4 * Math.ceil(imageLimits.bytes / 3) ||
      (name !== undefined &&
        (typeof name !== 'string' || !name.length || name.length > 256 || /[\x00-\x1f\x7f/\\]/u.test(name)))
    )
      throw invalid()
    const bytes = Buffer.from(dataBase64, 'base64')
    total += bytes.length
    if (total > imageLimits.total) throw failure('IMAGE_BATCH_TOO_LARGE', '圖片合計超過 20 MiB。')
    let info
    try {
      info = await validateImage({ mediaType, dataBase64 }, { signal })
    } catch (cause) {
      signal?.throwIfAborted()
      if (cause instanceof InvalidImageError) throw invalid()
      throw failure('IMAGE_VALIDATION_UNAVAILABLE', '圖片解碼器未完成驗證。', cause)
    }
    checked.push({
      bytes,
      ref: {
        sha256: hash(bytes),
        mediaType,
        bytes: bytes.length,
        width: info.width,
        height: info.height,
        ...(name !== undefined && { name }),
      },
    })
  }
  inputImages(checked.map((x) => x.ref))
  return checked
}

/** Validate host-generated tool images through the same decoder and limits as user attachments.
 * Accepts either the canonical payload shape or a Buffer/Uint8Array with `{mediaType, bytes, name?}`. */
export async function inspectToolImages(payloads, signal) {
  if (!Array.isArray(payloads)) throw invalid()
  const normalized = payloads.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    const keys = Object.keys(item)
    if (keys.every((key) => ['mediaType', 'dataBase64', 'name'].includes(key))) return item
    if (
      keys.every((key) => ['mediaType', 'bytes', 'name'].includes(key)) &&
      (Buffer.isBuffer(item.bytes) || item.bytes instanceof Uint8Array)
    )
      return {
        mediaType: item.mediaType,
        dataBase64: Buffer.from(item.bytes).toString('base64'),
        ...(item.name !== undefined && { name: item.name }),
      }
    return item
  })
  return inspectInputImages(null, normalized, signal)
}

export function checkImagePayloads(refs, payloads) {
  if (payloads === undefined) return
  if (!refs || !Array.isArray(payloads) || refs.length !== payloads.length) throw changed()
  for (const [i, ref] of refs.entries()) {
    const item = payloads[i]
    if (
      item?.mediaType !== ref.mediaType ||
      item.name !== ref.name ||
      typeof item.dataBase64 !== 'string' ||
      item.dataBase64.length !== 4 * Math.ceil(ref.bytes / 3)
    )
      throw changed()
    const bytes = Buffer.from(item.dataBase64, 'base64')
    if (bytes.length !== ref.bytes || hash(bytes) !== ref.sha256) throw changed()
  }
}

/** Immutable objects belong to one physical workspace/session. Only its journal writer publishes or collects. */
export function sessionImageStore(directory, ownsWriter) {
  function requireWriter(log) {
    if (!log?.open || log.mode !== 'write' || !ownsWriter(log))
      throw failure('IMAGE_WRITER_REQUIRED', '原圖存放區只能由這個會話持有的寫入者修改。')
  }
  const fileFor = (ref) => path.join(directory, ref.sha256 + '.bin')
  async function checkDirectory() {
    if (path.relative(directory, await realpath(directory)) !== '') throw changed()
  }
  async function read(ref, signal) {
    inputImages([ref])
    signal?.throwIfAborted()
    let handle
    try {
      await checkDirectory()
      const file = fileFor(ref)
      if (path.relative(file, await realpath(file)) !== '') throw changed()
      handle = await open(
        file,
        constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
      )
      const info = await handle.stat()
      if (!info.isFile() || info.size !== ref.bytes) throw changed()
      const bytes = Buffer.alloc(ref.bytes)
      for (let used = 0; used < bytes.length; ) {
        signal?.throwIfAborted()
        const { bytesRead } = await handle.read(bytes, used, bytes.length - used, used)
        if (!bytesRead) throw changed()
        used += bytesRead
      }
      if ((await handle.stat()).size !== ref.bytes || hash(bytes) !== ref.sha256) throw changed()
      signal?.throwIfAborted()
      return bytes
    } catch (cause) {
      if (cause.code === 'ENOENT') throw missing()
      throw cause
    } finally {
      await handle?.close()
    }
  }
  async function publish(log, checked) {
    requireWriter(log)
    if (!checked?.length) return
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await checkDirectory()
    for (const { ref, bytes } of checked) {
      if (bytes.length !== ref.bytes || hash(bytes) !== ref.sha256) throw changed()
      try {
        await read(ref)
        continue
      } catch (cause) {
        if (cause.code !== 'IMAGE_ATTACHMENT_MISSING') throw cause
      }
      const temporary = path.join(directory, randomUUID() + '.part')
      const handle = await open(temporary, 'wx', 0o600)
      try {
        try {
          await handle.writeFile(bytes)
          await handle.sync()
        } finally {
          await handle.close()
        }
        requireWriter(log)
        await rename(temporary, fileFor(ref))
      } finally {
        await unlink(temporary).catch((e) => {
          if (e.code !== 'ENOENT') throw e
        })
      }
    }
    if (process.platform !== 'win32') {
      const dir = await open(directory, 'r')
      try {
        await dir.sync()
      } finally {
        await dir.close()
      }
    }
  }
  async function reconcile(log) {
    requireWriter(log)
    let files
    try {
      await checkDirectory()
      files = await readdir(directory, { withFileTypes: true })
    } catch (cause) {
      if (cause.code === 'ENOENT') return
      throw cause
    }
    if (!files.length) return
    const retained = new Set()
    for (const record of readTextJournal(log)) {
      const fact = record.fact
      if (fact.type !== 'input/admitted' && fact.type !== 'steer/admitted' && fact.type !== 'tool/result') continue
      for (const ref of fact.images ?? []) retained.add(ref.sha256 + '.bin')
    }
    for (const item of files)
      if (
        item.isFile() &&
        !retained.has(item.name) &&
        (/^[a-f0-9]{64}\.bin$/.test(item.name) || /^[a-f0-9-]{36}\.part$/.test(item.name))
      ) {
        requireWriter(log)
        await unlink(path.join(directory, item.name))
      }
  }
  return {
    publish,
    reconcile,
    async load(ref, signal) {
      const bytes = await read(ref, signal)
      return {
        mediaType: ref.mediaType,
        dataBase64: bytes.toString('base64'),
        ...(ref.name && { name: ref.name }),
      }
    },
  }
}

export async function readImageFiles(files) {
  if (!files?.length) return undefined
  if (files.length > imageLimits.count) throw invalid()
  const mime = {
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
  }
  const payloads = []
  let total = 0
  for (const filename of files) {
    const mediaType = mime[path.extname(filename).toLowerCase()]
    if (!mediaType) throw invalid()
    const handle = await open(filename, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0))
    try {
      const info = await handle.stat()
      if (
        !info.isFile() ||
        !info.size ||
        info.size > imageLimits.bytes ||
        (total += info.size) > imageLimits.total
      )
        throw invalid()
      const bytes = Buffer.alloc(info.size)
      let used = 0
      while (used < bytes.length) {
        const part = await handle.read(bytes, used, bytes.length - used, used)
        if (!part.bytesRead) throw changed()
        used += part.bytesRead
      }
      if ((await handle.stat()).size !== info.size) throw changed()
      payloads.push({ name: path.basename(filename), mediaType, dataBase64: bytes.toString('base64') })
    } finally {
      await handle.close()
    }
  }
  return payloads
}
