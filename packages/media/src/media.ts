export type MediaInfo =
  | { readonly kind: 'audio'; readonly durationMs: number }
  | { readonly kind: 'video'; readonly durationMs: number; readonly width: number; readonly height: number }

export type FrameSelection =
  | { readonly atMs: number }
  | { readonly startMs: number; readonly endMs: number; readonly count: number }

export interface MediaFrame {
  /** Requested position on the recording's timeline, in milliseconds. */
  readonly atMs: number
  readonly file: File
}

export interface MediaSession {
  readonly info: MediaInfo
  frames(selection: FrameSelection, signal?: AbortSignal): Promise<readonly MediaFrame[]>
  close(): void
}

/** One decoder instance per local source. Release resources when lifetime aborts. */
export type MediaDecoder = (
  source: Blob,
  lifetime: AbortSignal,
) => Promise<{
  readonly info: MediaInfo
  frame?(atMs: number, signal: AbortSignal): Promise<Blob | Uint8Array>
}>

type ErrorCode =
  | 'INVALID_SOURCE'
  | 'DECODER_UNAVAILABLE'
  | 'DECODE_FAILED'
  | 'INVALID_METADATA'
  | 'INVALID_SELECTION'
  | 'NO_VIDEO'
  | 'NO_AUDIO'
  | 'AUDIO_TOO_SHORT'
  | 'INVALID_PNG'
  | 'LIMIT_EXCEEDED'
  | 'BUSY'
  | 'CANCELLED'
  | 'TIMEOUT'
  | 'CLOSED'

export class MediaError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode) {
    super(code)
    this.name = 'MediaError'
    this.code = code
  }
}

export function fail(code: ErrorCode): never {
  throw new MediaError(code)
}

// An injected decoder can settle late or ignore cancellation. Never publish its late result.
export async function decode<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T> {
  if (signal.aborted) fail('CANCELLED')
  const interrupted = Promise.withResolvers<never>()
  const cancel = () => interrupted.reject(new MediaError('CANCELLED'))
  const timer = setTimeout(() => interrupted.reject(new MediaError('TIMEOUT')), 15_000)
  signal.addEventListener('abort', cancel, { once: true })
  try {
    const result = await Promise.race([interrupted.promise, work()])
    if (signal.aborted) fail('CANCELLED')
    return result
  } catch (error) {
    if (signal.aborted) fail('CANCELLED')
    if (error instanceof MediaError) throw error
    fail('DECODE_FAILED')
  } finally {
    clearTimeout(timer)
    signal.removeEventListener('abort', cancel)
  }
}

const maxFrames = 10
const validTime = (ms: number) => Number.isSafeInteger(ms) && ms >= 0

function checkDuration(ms: number) {
  if (!validTime(ms) || ms === 0 || ms > Number.MAX_SAFE_INTEGER / maxFrames) fail('INVALID_METADATA')
}

export function checkInfo(info: MediaInfo): MediaInfo {
  if (!info) fail('INVALID_METADATA')
  const { durationMs, kind } = info
  checkDuration(durationMs)
  if (kind === 'audio') return Object.freeze({ kind, durationMs })
  if (kind !== 'video') fail('INVALID_METADATA')
  const { width, height } = info
  checkDimensions(width, height)
  return Object.freeze({ kind, durationMs, width, height })
}

export function checkDimensions(width: number, height: number, error: ErrorCode = 'INVALID_METADATA') {
  if (!Number.isSafeInteger(width) || width <= 0 || !Number.isSafeInteger(height) || height <= 0) {
    fail(error)
  }
  // Bound canvas allocation before asking the decoder for any pixels.
  if (width > 8192 || height > 8192 || width * height > 16 * 1024 * 1024) fail('LIMIT_EXCEEDED')
}

/** Evenly sample [startMs, endMs), including the start and never the end. */
export function frameTimes(durationMs: number, selection: FrameSelection): readonly number[] {
  checkDuration(durationMs)
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) fail('INVALID_SELECTION')
  const keys = Object.keys(selection)
  if ('atMs' in selection) {
    const { atMs } = selection
    if (keys.length !== 1 || !keys.includes('atMs') || !validTime(atMs) || atMs >= durationMs) {
      fail('INVALID_SELECTION')
    }
    return Object.freeze([atMs])
  }

  const { startMs, endMs, count } = selection
  if (
    keys.length !== 3 ||
    !['startMs', 'endMs', 'count'].every((key) => keys.includes(key)) ||
    !validTime(startMs) ||
    !validTime(endMs) ||
    endMs > durationMs ||
    !Number.isSafeInteger(count) ||
    count < 1 ||
    count > maxFrames ||
    count > endMs - startMs
  )
    fail('INVALID_SELECTION')
  const span = endMs - startMs
  return Object.freeze(Array.from({ length: count }, (_, i) => startMs + Math.floor((i * span) / count)))
}
