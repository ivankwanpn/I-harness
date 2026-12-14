export type VideoRequest = {
  readonly model: string
  readonly store: false
  readonly parallel_tool_calls: false
  readonly include: readonly ['reasoning.encrypted_content']
  readonly tools: readonly [{ readonly type: 'video_read'; readonly execution: 'client' }]
  readonly input: readonly Readonly<Record<string, unknown>>[]
}

type Identity = { readonly callId: string; readonly videoId: string }
type Size = { readonly width: number; readonly height: number }

export type VideoCall = Identity &
  (
    | { readonly kind: 'metadata' }
    | {
        readonly kind: 'read'
        readonly startSeconds: number
        readonly endSeconds: number
        readonly modalities: readonly ('frames' | 'audio')[]
        readonly frames?: {
          readonly fps: number
          readonly size?: Size
          readonly crop?: Size & { readonly x: number; readonly y: number }
        }
        readonly compression?: number
      }
  )

export type VideoMetadata = Size & {
  readonly durationSeconds: number
  /** Null means the decoder could not establish this property. */
  readonly sourceFps: number | null
  readonly hasAudio: boolean | null
}

export interface VideoMedia {
  readonly frames?: readonly { readonly timestampSeconds: number; readonly imageUrl: string }[]
  /** null indicates a source known to have no soundtrack. */
  readonly audio?: {
    readonly startSeconds: number
    readonly audioUrl: string
    readonly durationSeconds: number
  } | null
}

export interface VideoLimits {
  readonly maxFrames?: number
  readonly maxImageBytes?: number
  readonly maxAudioUrlBytes?: number
  readonly maxInlineBytes?: number
  readonly maxDecodedAudioBytes?: number
}

export type VideoReadResult = VideoMetadata | VideoMedia | null

export type VideoReader = (
  call: VideoCall,
  signal: AbortSignal,
  remaining: Required<VideoLimits>,
) => VideoReadResult | Promise<VideoReadResult>

export type VideoAnswer =
  | { readonly kind: 'final'; readonly text: string }
  | { readonly kind: 'refusal'; readonly text: string }

export type VideoInspection = VideoAnswer | { readonly kind: 'calls'; readonly calls: VideoCall[] }

export type VideoStep = VideoAnswer | { readonly kind: 'continue'; readonly request: VideoRequest }

type ErrorCode =
  | 'INVALID_REQUEST'
  | 'INVALID_HISTORY'
  | 'INVALID_RESPONSE'
  | 'INCOMPLETE_RESPONSE'
  | 'INVALID_CALL'
  | 'LIMIT_EXCEEDED'
  | 'CANCELLED'

export class VideoError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode) {
    super(code)
    this.name = 'VideoError'
    this.code = code
  }
}

export function fail(code: ErrorCode): never {
  throw new VideoError(code)
}

export function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

export function dimensions(value: unknown): value is Size & Record<string, unknown> {
  return (
    record(value) &&
    positive(value.width) &&
    positive(value.height) &&
    Number.isSafeInteger(value.width) &&
    Number.isSafeInteger(value.height) &&
    value.width <= 0xffff_ffff &&
    value.height <= 0xffff_ffff
  )
}
