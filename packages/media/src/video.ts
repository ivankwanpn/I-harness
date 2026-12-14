import { waveFile, type AudioDecoder } from './audio.ts'
import { loadRecording, type ChromiumElements, type Crop, type Dimensions, type Video } from './chromium.ts'
import { checkDimensions, decode, fail, MediaError } from './media.ts'
import { pngFile } from './png.ts'
import { probeTracks } from './tracks.ts'

export interface VideoInfo extends Dimensions {
  readonly durationSeconds: number
  /** Null means the container did not establish a rate or track list. */
  readonly sourceFps: number | null
  readonly hasAudio: boolean | null
}

export interface VideoRequest {
  readonly startSeconds: number
  readonly endSeconds: number
  /** Omit for audio alone. An empty object samples one frame per second. */
  readonly frames?: {
    readonly fps?: number
    readonly crop?: Crop
    readonly size?: Dimensions
  }
  readonly audio?: boolean
}

interface Frame {
  readonly timestampSeconds: number
  readonly file: File
}

export interface VideoSegment {
  readonly frames: readonly Frame[]
  readonly audio?: { readonly startSeconds: number; readonly file: File }
}

export interface VideoSession {
  readonly info: VideoInfo
  read(request: VideoRequest, signal?: AbortSignal): Promise<VideoSegment>
  close(): void
}

function fields(value: unknown, names: string[]) {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) ||
    Object.keys(value).some((key) => !names.includes(key))
  )
    fail('INVALID_SELECTION')
}

function plan(info: VideoInfo, request: VideoRequest) {
  fields(request, ['startSeconds', 'endSeconds', 'frames', 'audio'])
  const { startSeconds: start, endSeconds, frames } = request
  const audio = Object.hasOwn(request, 'audio') ? request.audio : undefined
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(endSeconds) ||
    start < 0 ||
    start >= endSeconds ||
    start >= info.durationSeconds ||
    (audio !== undefined && typeof audio !== 'boolean') ||
    (frames === undefined && !audio)
  )
    fail('INVALID_SELECTION')
  const end = Math.min(endSeconds, info.durationSeconds)

  const times: number[] = []
  let crop: Crop = { x: 0, y: 0, width: info.width, height: info.height }
  let size: Dimensions = crop
  if (frames !== undefined) {
    fields(frames, ['fps', 'crop', 'size'])
    const { fps = 1 } = frames
    if (!Number.isFinite(fps) || fps <= 0) fail('INVALID_SELECTION')
    if (frames.crop !== undefined) {
      fields(frames.crop, ['x', 'y', 'width', 'height'])
      const { x, y, width, height } = frames.crop
      checkDimensions(width, height, 'INVALID_SELECTION')
      if (
        !Number.isSafeInteger(x) ||
        !Number.isSafeInteger(y) ||
        x < 0 ||
        y < 0 ||
        x + width > info.width ||
        y + height > info.height
      )
        fail('INVALID_SELECTION')
      crop = { x, y, width, height }
    }
    size = crop
    if (frames.size !== undefined) {
      fields(frames.size, ['width', 'height'])
      const { width, height } = frames.size
      checkDimensions(width, height, 'INVALID_SELECTION')
      size = { width, height }
    }
    // Compute each instant independently. A decimal endpoint such as 0.7 + 0.1
    // can land one ULP below 0.8 and must not create a spurious last frame.
    for (let i = 0; ; i++) {
      const at = start + i / fps
      if (i && end - at <= Number.EPSILON * end) break
      if (i >= 2048) fail('LIMIT_EXCEEDED')
      if (i && at <= times[i - 1]!) fail('INVALID_SELECTION')
      times.push(at)
    }
  }

  if (audio && info.hasAudio === false && !times.length) fail('NO_AUDIO')
  const includeAudio = audio === true && info.hasAudio !== false
  if (includeAudio && end - start + Number.EPSILON * end < 0.0125) fail('AUDIO_TOO_SHORT')
  return { start, end, times, crop, size, includeAudio }
}

/** Open an authorized local MP4/WebM. Only an explicit audio request starts Web Audio. */
export async function openChromiumVideo<V extends Video>(
  source: Blob,
  elements: ChromiumElements<V> & { audioContext?(sampleRate: number): AudioDecoder },
  signal?: AbortSignal,
): Promise<VideoSession> {
  if (signal?.aborted) fail('CANCELLED')
  if (!(source instanceof Blob) || !source.size) fail('INVALID_SOURCE')
  const lifetime = new AbortController()
  let recording: Awaited<ReturnType<typeof loadRecording>> | undefined
  let busy = false
  function close() {
    signal?.removeEventListener('abort', close)
    recording = undefined
    lifetime.abort()
  }
  signal?.addEventListener('abort', close, { once: true })

  try {
    const info = await decode(lifetime.signal, async () => {
      const loaded = await loadRecording(source, elements, lifetime.signal, true)
      const { duration: durationSeconds, width, height } = loaded
      if (width === 0 && height === 0) fail('NO_VIDEO')
      checkDimensions(width, height)
      if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) fail('INVALID_METADATA')
      const tracks = await probeTracks(loaded.local, lifetime.signal)
      if (lifetime.signal.aborted) fail('CANCELLED')
      recording = loaded
      return Object.freeze({ durationSeconds, width, height, ...tracks })
    })
    if (lifetime.signal.aborted) fail('CANCELLED')

    async function read(request: VideoRequest, cancel?: AbortSignal): Promise<VideoSegment> {
      if (!recording) fail('CLOSED')
      if (busy) fail('BUSY')
      if (cancel?.aborted) fail('CANCELLED')
      const { local, frame } = recording
      const { start, end, times, crop, size, includeAudio } = plan(info, request)
      const active = cancel ? AbortSignal.any([lifetime.signal, cancel]) : lifetime.signal
      const frames: Frame[] = []
      let remaining = 64 * 1024 * 1024
      busy = true
      try {
        let audio: VideoSegment['audio']
        if (includeAudio) {
          if (typeof elements.audioContext !== 'function') fail('DECODER_UNAVAILABLE')
          const create = elements.audioContext.bind(elements)
          const file = await decode(active, () => waveFile(local, create, start, end, active))
          audio = Object.freeze({ startSeconds: start, file })
          remaining -= file.size
        }
        for (const timestampSeconds of times) {
          const file = await decode(active, async () => {
            const png = await frame(timestampSeconds, active, crop, size)
            if (active.aborted) fail('CANCELLED')
            return pngFile(png, size, `frame-${timestampSeconds}s.png`, remaining, 50 * 1024 * 1024)
          })
          remaining -= file.size
          frames.push(Object.freeze({ timestampSeconds, file }))
        }
        if (active.aborted) fail('CANCELLED')
        return Object.freeze({ frames: Object.freeze(frames), ...(audio && { audio }) })
      } catch (error) {
        if (error instanceof MediaError && error.code === 'TIMEOUT') close()
        throw error
      } finally {
        busy = false
      }
    }
    return Object.freeze({ info, read, close })
  } catch (error) {
    close()
    throw error
  }
}
