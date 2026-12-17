import { createHash } from 'node:crypto'
import { fork, type ForkOptions } from 'node:child_process'
import { crc32 } from 'node:zlib'

/** Size, dimension, animation, concurrency and cache limits enforced by the validator. */
const MAX_BYTES = 10 * 1024 * 1024
const MAX_CONCURRENT = 2
const MAX_PENDING = 32
const MAX_CACHE_ENTRIES = 256
const DECODE_TIMEOUT_MS = 5000
const TERMINATION_GRACE_MS = 1000
const FORCED_TERMINATION_GRACE_MS = 1000
const MAX_DIMENSION = 8192
const MAX_PIXELS = 16 * 1024 * 1024
const MAX_FRAMES = 100
const MAX_ANIMATION_PIXELS = 32 * 1024 * 1024
const SUPPORTED_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const

/** Decoded dimensions and frame count of a validated image. */
export interface ImageInfo { width: number; height: number; frames: number }
/** Supported media types for the declared image input. */
export type ImageMediaType = (typeof SUPPORTED_MEDIA_TYPES)[number]
/** Base64 image payload shape accepted by {@link validateImage}. */
export interface ImageInput { mediaType: ImageMediaType; dataBase64: string }
/** Per-call options for {@link validateImage}. */
export interface ValidateImageOptions { signal?: AbortSignal }

const cache = new Map<string, ImageInfo | string>()
const waiting: Array<() => void> = []
let active = 0

/** Input corruption/policy refusal; infrastructure failures and aborts are separate. */
export class InvalidImageError extends Error {
  constructor(reason: string) { super(`Invalid image: ${reason}`); this.name = 'InvalidImageError' }
}
function invalid(reason: string): never { throw new InvalidImageError(reason) }

function pngIntegrity(bytes: Buffer) {
  let offset = 8, chunks = 0, idat = false, ended = false
  while (offset < bytes.length) {
    if (offset + 12 > bytes.length) invalid('truncated PNG chunk')
    const size = bytes.readUInt32BE(offset), end = offset + 12 + size
    if (end > bytes.length) invalid('truncated PNG chunk')
    const name = bytes.toString('ascii', offset + 4, offset + 8)
    if (crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) invalid('PNG checksum mismatch')
    if (chunks++ === 0 && (name !== 'IHDR' || size !== 13)) invalid('missing PNG header')
    if (name === 'IDAT') idat = true
    if (name === 'IEND') { if (size || end !== bytes.length) invalid('invalid PNG end'); ended = true }
    offset = end
  }
  if (!idat || !ended) invalid('incomplete PNG')
}
function gifIntegrity(bytes: Buffer): number {
  if (bytes.length < 14) invalid('truncated GIF header')
  let offset = 13 + ((bytes[10]! & 128) ? 3 * 2 ** ((bytes[10]! & 7) + 1) : 0), frames = 0
  const blocks = () => {
    while (offset < bytes.length) {
      const length = bytes[offset++]!
      if (!length) return
      offset += length
      if (offset > bytes.length) invalid('truncated GIF data')
    }
    invalid('missing GIF data terminator')
  }
  while (offset < bytes.length) {
    const block = bytes[offset++]!
    if (block === 0x3b) { if (offset !== bytes.length || !frames) invalid('invalid GIF trailer'); return frames }
    if (block === 0x21) { offset++; blocks() }
    else if (block === 0x2c) {
      if (offset + 9 > bytes.length) invalid('truncated GIF frame header')
      const packed = bytes[offset + 8]!
      offset += 9 + ((packed & 128) ? 3 * 2 ** ((packed & 7) + 1) : 0)
      offset++ // LZW code size; full pixel correctness is checked by the decoder.
      blocks(); frames++
      if (frames > MAX_FRAMES) invalid('animation exceeds frame limit')
    } else invalid('invalid GIF block')
  }
  invalid('missing GIF trailer')
}
function isMediaType(value: unknown): value is ImageMediaType {
  return typeof value === 'string' && (SUPPORTED_MEDIA_TYPES as readonly string[]).includes(value)
}
function input(image: unknown): { bytes: Buffer; mime: ImageMediaType; key: string; frames?: number } {
  if (!image || typeof image !== 'object') invalid('expected an image object')
  const { mediaType, dataBase64 } = image as { mediaType?: unknown; dataBase64?: unknown }
  if (!isMediaType(mediaType)) invalid('unsupported media type')
  if (typeof dataBase64 !== 'string' || !dataBase64.length || dataBase64.length > Math.ceil(MAX_BYTES / 3) * 4) invalid('empty image or image exceeds 10 MiB')
  if (dataBase64.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(dataBase64)) invalid('noncanonical base64')
  const bytes = Buffer.from(dataBase64, 'base64')
  if (!bytes.length || bytes.length > MAX_BYTES || bytes.toString('base64') !== dataBase64) invalid('noncanonical base64 or image exceeds 10 MiB')
  const mime = mediaType
  const detected = bytes.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10])) ? 'image/png'
    : bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255 ? 'image/jpeg'
      : /^GIF8[79]a$/.test(bytes.toString('ascii', 0, 6)) ? 'image/gif'
        : bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP' ? 'image/webp' : undefined
  if (detected !== mime) invalid('bytes do not match declared media type')
  if (mime === 'image/png') pngIntegrity(bytes)
  if (mime === 'image/webp' && bytes.readUInt32LE(4) + 8 !== bytes.length) invalid('incomplete WebP container')
  const frames = mime === 'image/gif' ? gifIntegrity(bytes) : undefined
  return { bytes, mime, ...(frames !== undefined ? { frames } : {}), key: `${mime}:${createHash('sha256').update(bytes).digest('hex')}` }
}

async function acquire(signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (active < MAX_CONCURRENT) { active++; return }
  if (waiting.length >= MAX_PENDING) throw new Error('Image validator is busy; retry after pending images finish')
  await new Promise<void>((resolve, reject) => {
    const ready = () => { signal?.removeEventListener('abort', abort); active++; resolve() }
    const abort = () => { const index = waiting.indexOf(ready); if (index >= 0) waiting.splice(index, 1); reject(signal?.reason ?? new Error('Image validation aborted')) }
    waiting.push(ready)
    signal?.addEventListener('abort', abort, { once: true })
  })
}
function release() { active--; waiting.shift()?.() }

function decoderEnvironment(): NodeJS.ProcessEnv {
  return {
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.TEMP ? { TEMP: process.env.TEMP } : {}),
    // When the host runs inside Electron, the decoder child is the Electron
    // executable in Node mode. Without this flag it would launch the desktop
    // shell instead of decoding an image.
    ...(process.versions.electron || process.env.ELECTRON_RUN_AS_NODE === '1' ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
  }
}

/** Decode in a disposable process: a deadline/abort kills native work, not just its Promise. */
export async function validateImage(image: unknown, options: ValidateImageOptions = {}): Promise<ImageInfo> {
  options.signal?.throwIfAborted()
  const { bytes, mime, key, frames } = input(image)
  const hit = cache.get(key)
  if (hit !== undefined) {
    cache.delete(key); cache.set(key, hit)
    if (typeof hit === 'string') invalid(hit)
    return { ...hit }
  }
  await acquire(options.signal)
  try {
    options.signal?.throwIfAborted()
    const result = await new Promise<ImageInfo>((resolve, reject) => {
      const forkOptions: ForkOptions & { windowsHide: boolean } = {
        execArgv: [], serialization: 'advanced', windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: decoderEnvironment(),
      }
      const child = fork(new URL('./worker.mjs', import.meta.url), [], forkOptions)
      let settled = false
      let delivered = false
      let killTimer: NodeJS.Timeout | undefined
      let forceTimer: NodeJS.Timeout | undefined
      const clearTerminationTimers = () => {
        if (killTimer !== undefined) { clearTimeout(killTimer); killTimer = undefined }
        if (forceTimer !== undefined) { clearTimeout(forceTimer); forceTimer = undefined }
      }
      const deliver = (error?: unknown, info?: ImageInfo) => {
        if (delivered) return
        delivered = true
        clearTerminationTimers()
        if (error !== undefined) reject(error); else resolve(info!)
      }
      const finish = (error?: unknown, info?: ImageInfo) => {
        if (settled) return
        settled = true; clearTimeout(timer); options.signal?.removeEventListener('abort', abort)
        // Keep the concurrency slot until the native decoder process has exited, or
        // until bounded termination settles an unresponsive decoder with an infrastructure error.
        if (child.pid && child.exitCode === null && child.signalCode === null) {
          child.once('exit', () => deliver(error, info))
          try { child.kill() } catch { /* the bounded escalation below still settles */ }
          killTimer = setTimeout(() => {
            killTimer = undefined
            if (delivered) return
            if (child.exitCode === null && child.signalCode === null) {
              try { child.kill('SIGKILL') } catch { /* the final deadline still settles */ }
              forceTimer = setTimeout(() => {
                forceTimer = undefined
                if (!delivered) deliver(new Error('Image validator decoder did not exit after termination'))
              }, FORCED_TERMINATION_GRACE_MS)
            } else deliver(error, info)
          }, TERMINATION_GRACE_MS)
        } else deliver(error, info)
      }
      const abort = () => finish(options.signal?.reason ?? new Error('Image validation aborted'))
      const timer = setTimeout(() => finish(new Error(`Image validation timed out after ${DECODE_TIMEOUT_MS / 1000} seconds`)), DECODE_TIMEOUT_MS)
      options.signal?.addEventListener('abort', abort, { once: true })
      child.once('error', error => finish(new Error(`Image validator unavailable: ${error.message}`)))
      child.once('exit', () => finish(new Error('Image validator exited before decoding')))
      child.once('message', (value: unknown) => {
        const reply = value as { info?: ImageInfo; invalid?: string; unavailable?: string }
        if (reply?.invalid) finish(new InvalidImageError(reply.invalid))
        else if (reply?.info && Number.isInteger(reply.info.width) && Number.isInteger(reply.info.height) && Number.isInteger(reply.info.frames)) finish(undefined, reply.info)
        else finish(new Error(`Image validator unavailable: ${reply?.unavailable ?? 'invalid decoder response'}`))
      })
      child.send({ bytes, mime, frames }, error => { if (error) finish(new Error('Image validator communication failed')) })
    })
    cache.set(key, result)
    return { ...result }
  } catch (error) {
    if (error instanceof InvalidImageError) cache.set(key, error.message.replace(/^Invalid image: /, ''))
    throw error
  } finally {
    while (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value!)
    release()
  }
}
