import { fail, MediaError, type MediaDecoder } from './media.ts'

// Keep DOM declarations out of the Node entry. The host supplies fresh, detached elements.
export interface Video extends EventTarget {
  src: string
  preload: string
  muted: boolean
  currentTime: number
  readonly duration: number
  readonly videoWidth: number
  readonly videoHeight: number
  readonly readyState: number
  readonly seeking: boolean
  readonly error: unknown
  load(): void
  pause(): void
  removeAttribute(name: string): void
}

interface Canvas<V> {
  width: number
  height: number
  getContext(type: '2d'): {
    drawImage(video: V, x: number, y: number): void
    drawImage(
      video: V,
      x: number,
      y: number,
      w: number,
      h: number,
      dx: number,
      dy: number,
      dw: number,
      dh: number,
    ): void
  } | null
  toBlob(callback: (blob: Blob | null) => void, type: string): void
}

// Supply only local container bytes to the media element. A Blob can also hold a
// streaming playlist with external URLs, and its caller-provided MIME type is untrusted.
async function recording(source: Blob) {
  const head = new Uint8Array(await source.slice(0, 12).arrayBuffer())
  const tag = String.fromCharCode(...head)
  let type: string
  if (tag.startsWith('\x1a\x45\xdf\xa3')) type = 'video/webm'
  else if (tag.startsWith('ftyp', 4)) type = 'video/mp4'
  else if (tag.startsWith('OggS')) type = 'audio/ogg'
  else if (tag.startsWith('RIFF') && tag.startsWith('WAVE', 8)) type = 'audio/wav'
  else if (tag.startsWith('fLaC')) type = 'audio/flac'
  else if (tag.startsWith('ID3') || (head[0] === 255 && (head[1] ?? 0) >= 224)) type = 'audio/mpeg'
  else fail('INVALID_SOURCE')
  return source.slice(0, source.size, type)
}

async function waitFor(video: Video, event: string, signal: AbortSignal, start?: () => void) {
  if (signal.aborted) fail('CANCELLED')
  const ready = Promise.withResolvers<void>()
  const done = () => ready.resolve()
  const error = () => ready.reject(new MediaError('DECODE_FAILED'))
  video.addEventListener(event, done)
  video.addEventListener('error', error)
  signal.addEventListener('abort', error)
  try {
    start?.()
    await ready.promise
  } finally {
    signal.removeEventListener('abort', error)
    video.removeEventListener('error', error)
    video.removeEventListener(event, done)
  }
}

async function seek(video: Video, seconds: number, signal: AbortSignal) {
  if (signal.aborted) fail('CANCELLED')
  if (video.error) fail('DECODE_FAILED')
  if (video.preload === 'metadata') video.preload = 'auto'
  if (video.seeking || video.currentTime !== seconds) {
    await waitFor(video, 'seeked', signal, () => {
      video.currentTime = seconds
    })
  }
  if (video.error) fail('DECODE_FAILED')
  if (video.readyState < 2) await waitFor(video, 'loadeddata', signal)
  if (signal.aborted) fail('CANCELLED')
}

export interface Dimensions {
  readonly width: number
  readonly height: number
}
export interface Crop extends Dimensions {
  readonly x: number
  readonly y: number
}

export interface ChromiumElements<V extends Video> {
  video(): V
  canvas?(): Canvas<NoInfer<V>>
}

export async function loadRecording<V extends Video>(
  source: Blob,
  elements: ChromiumElements<V>,
  lifetime: AbortSignal,
  videoOnly: boolean,
) {
  if (lifetime.aborted) fail('CANCELLED')
  if (typeof elements?.video !== 'function' || typeof URL.createObjectURL !== 'function') {
    fail('DECODER_UNAVAILABLE')
  }
  const local = await recording(source)
  if (lifetime.aborted) fail('CANCELLED')
  if (videoOnly && !local.type.startsWith('video/')) fail('INVALID_SOURCE')
  const video = elements.video()
  if (!video || typeof video.load !== 'function') fail('DECODER_UNAVAILABLE')
  if (lifetime.aborted) fail('CANCELLED')
  const url = URL.createObjectURL(local)
  lifetime.addEventListener(
    'abort',
    () => {
      try {
        video.pause()
        video.removeAttribute('src')
        video.load()
      } finally {
        URL.revokeObjectURL(url)
      }
    },
    { once: true },
  )

  video.preload = videoOnly ? 'metadata' : 'auto'
  video.muted = true
  await waitFor(video, 'loadedmetadata', lifetime, () => {
    video.src = url
    video.load()
  })

  // MediaRecorder WebM files can omit Duration. Chromium clamps an end seek to the real timeline.
  let duration = video.duration
  if (duration === Infinity) {
    const beyondEnd = 10_000_000
    await seek(video, beyondEnd, lifetime)
    duration = video.currentTime
    if (duration >= beyondEnd) fail('INVALID_METADATA')
  }
  const { videoWidth: width, videoHeight: height } = video

  async function frame(
    seconds: number,
    signal: AbortSignal,
    crop?: Crop,
    size: Dimensions = { width, height },
  ) {
    if (typeof elements.canvas !== 'function') fail('DECODER_UNAVAILABLE')
    await seek(video, seconds, signal)
    if (signal.aborted) fail('CANCELLED')
    const tolerance = videoOnly ? 1e-6 + seconds * Number.EPSILON : 0.001
    if (
      video.seeking ||
      video.error ||
      !Number.isFinite(video.currentTime) ||
      Math.abs(video.currentTime - seconds) > tolerance ||
      video.videoWidth !== width ||
      video.videoHeight !== height
    )
      fail('DECODE_FAILED')
    const canvas = elements.canvas()
    if (!canvas || typeof canvas.toBlob !== 'function') fail('DECODER_UNAVAILABLE')
    const encoded = Promise.withResolvers<Blob | null>()
    const cancel = () => encoded.resolve(null)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      canvas.width = size.width
      canvas.height = size.height
      const context = canvas.getContext('2d')
      if (!context) fail('DECODER_UNAVAILABLE')
      if (crop)
        context.drawImage(video, crop.x, crop.y, crop.width, crop.height, 0, 0, size.width, size.height)
      else context.drawImage(video, 0, 0)
      canvas.toBlob(encoded.resolve, 'image/png')
      const png = await encoded.promise
      if (!png) fail('DECODE_FAILED')
      return png
    } finally {
      signal.removeEventListener('abort', cancel)
      canvas.width = canvas.height = 0
    }
  }

  return { local, duration, width, height, frame }
}

export function createChromiumDecoder<V extends Video>(elements: {
  video(): V
  canvas(): Canvas<NoInfer<V>>
}): MediaDecoder {
  return async (source, lifetime) => {
    const { duration, width, height, frame } = await loadRecording(source, elements, lifetime, false)
    const durationMs = Math.ceil(duration * 1000)
    if (width === 0 && height === 0) return { info: { kind: 'audio', durationMs } }
    return {
      info: { kind: 'video', durationMs, width, height },
      frame: (atMs, signal) => frame(atMs / 1000, signal),
    }
  }
}
