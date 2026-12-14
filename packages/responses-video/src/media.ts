import { dimensions, fail, positive, record } from './contract.ts'
import type { VideoCall, VideoLimits, VideoMetadata, VideoReadResult } from './contract.ts'

const mib = 1024 * 1024
const ceilings: Required<VideoLimits> = {
  maxFrames: 16_384,
  maxImageBytes: 50 * mib,
  maxAudioUrlBytes: 50 * mib,
  maxInlineBytes: 512 * mib - 1,
  maxDecodedAudioBytes: 64 * mib,
}

export const unavailable = 'The requested video data is unavailable.'
export const tooLarge = 'This read exceeds the media budget. Try a shorter interval or smaller frames.'
export const silent = 'This video has no audio track.'

export interface MediaState {
  remaining: Required<VideoLimits>
  source?: VideoMetadata
}

export function mediaState(limits: VideoLimits = {}): MediaState {
  if (!record(limits)) fail('INVALID_REQUEST')
  const remaining = { ...ceilings }
  for (const [key, value] of Object.entries(limits)) {
    if (
      !Object.hasOwn(ceilings, key) ||
      typeof value !== 'number' ||
      !Number.isSafeInteger(value) ||
      value < 0 ||
      value > ceilings[key as keyof VideoLimits]
    )
      fail('INVALID_REQUEST')
    remaining[key as keyof VideoLimits] = value
  }
  return { remaining }
}

type Segment = Extract<VideoCall, { kind: 'read' }>

// Reserve the whole interval at the SDK reader's mono 24 kHz PCM16 rate.
// The reservation is recoverable from the wire history, even for compressed M4A.
function pcmBytes(call: Segment): number {
  return 2 * Math.round((call.endSeconds - call.startSeconds) * 24_000)
}

function sampleCount(call: Segment): number {
  if (!call.frames) return 0
  const count = (call.endSeconds - call.startSeconds) * call.frames.fps
  if (!Number.isFinite(count)) return Infinity
  // Avoid planning an extra sample for a roundoff error at an exclusive endpoint.
  return Math.max(1, Math.ceil(count - count * Number.EPSILON * 4))
}

export function prepare(call: VideoCall, { source, remaining }: MediaState): VideoCall | string {
  if (call.kind === 'metadata') return call
  const endSeconds = Math.min(call.endSeconds, source?.durationSeconds ?? Infinity)
  if (call.startSeconds >= endSeconds) return unavailable
  const segment = { ...call, endSeconds }
  if (call.frames) {
    const { crop } = call.frames
    if (crop && source && (crop.x > source.width - crop.width || crop.y > source.height - crop.height)) {
      return unavailable
    }
    if (!remaining.maxImageBytes || sampleCount(segment) > remaining.maxFrames) return tooLarge
  }
  if (call.modalities.includes('audio')) {
    if (source?.hasAudio === false && !call.frames) return silent
    if (source?.hasAudio || !call.frames) {
      if (pcmBytes(segment) < 600) return unavailable
      if (!remaining.maxAudioUrlBytes || pcmBytes(segment) > remaining.maxDecodedAudioBytes) return tooLarge
    }
  }
  return remaining.maxInlineBytes ? segment : tooLarge
}

const images = ['data:image/jpeg;base64,', 'data:image/png;base64,']
const audio = ['data:audio/wav;base64,', 'data:audio/mp4;base64,']

// Validate canonical standard base64 without allocating the decoded file.
function payloadBytes(url: string, prefixes: string[]): number {
  const prefix = prefixes.find((candidate) => url.startsWith(candidate))
  if (!prefix) fail('INVALID_HISTORY')
  const payload = url.slice(prefix.length)
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
  const data = payload.slice(0, payload.length - padding)
  if (
    !payload.length ||
    payload.length % 4 ||
    /[^A-Za-z0-9+/]/u.test(data) ||
    (padding === 2 && !/[AQgw]$/u.test(data)) ||
    (padding === 1 && !/[AEIMQUYcgkosw048]$/u.test(data))
  )
    fail('INVALID_HISTORY')
  return (payload.length / 4) * 3 - padding
}

// Client metadata requires a measured frame rate and a definite track flag.
// A diagnostic can carry known facts without claiming a rate or silent audio.
const partialPrefix = 'Incomplete video metadata (null means unknown). '

function metadata(value: unknown) {
  if (
    !record(value) ||
    !hasOnly(value, ['width', 'height', 'duration_seconds', 'source_fps', 'has_audio']) ||
    !dimensions(value)
  )
    fail('INVALID_HISTORY')
  const { duration_seconds, width, height, source_fps, has_audio } = value
  if (
    !positive(duration_seconds) ||
    (source_fps !== null && !positive(source_fps)) ||
    (has_audio !== null && typeof has_audio !== 'boolean')
  )
    fail('INVALID_HISTORY')
  const source: VideoMetadata = {
    durationSeconds: duration_seconds,
    width,
    height,
    sourceFps: source_fps,
    hasAudio: has_audio,
  }
  const wire = { duration_seconds, width, height, source_fps, has_audio }
  const output = source_fps === null || has_audio === null ? partialPrefix + JSON.stringify(wire) : wire
  return { source, output }
}

function restoreMetadata(output: unknown): VideoMetadata {
  if (typeof output !== 'string') {
    const checked = metadata(output)
    if (typeof checked.output === 'string') fail('INVALID_HISTORY')
    return checked.source
  }
  if (output.length > 2000 || !output.startsWith(partialPrefix)) fail('INVALID_HISTORY')
  let parsed: unknown
  try {
    parsed = JSON.parse(output.slice(partialPrefix.length))
  } catch {
    fail('INVALID_HISTORY')
  }
  // Reject arbitrary text, extra fields, duplicate keys and noncanonical encodings.
  const checked = metadata(parsed)
  if (checked.output !== output) fail('INVALID_HISTORY')
  return checked.source
}

// Whitelist fields from the reader. In particular, never echo exceptions, paths or reader diagnostics.
export function encode(call: VideoCall, value: VideoReadResult, { remaining, source }: MediaState) {
  if (!value) return unavailable
  if (call.kind === 'metadata') {
    if (!('sourceFps' in value)) return unavailable
    return metadata({
      duration_seconds: value.durationSeconds,
      width: value.width,
      height: value.height,
      source_fps: value.sourceFps,
      has_audio: value.hasAudio,
    }).output
  }
  if ('sourceFps' in value) return unavailable
  const { frames, audio } = value
  if (frames && !Array.isArray(frames)) return unavailable
  if (frames && frames.length > remaining.maxFrames) return tooLarge
  if (!call.frames && audio === null && !source?.hasAudio) return silent
  if (audio) {
    const duration = audio.durationSeconds
    if (
      !positive(duration) ||
      duration < 0.0125 ||
      duration > call.endSeconds - call.startSeconds + 1 / 24_000
    ) {
      return unavailable
    }
  } else if (call.modalities.includes('audio') && source?.hasAudio == null && audio !== null) {
    return unavailable
  }
  return {
    ...(frames?.length && {
      frames: frames.map((f) => ({ timestamp_seconds: f.timestampSeconds, image_url: f.imageUrl })),
    }),
    ...(audio && { audio: { start_seconds: audio.startSeconds, audio_url: audio.audioUrl } }),
  }
}

function hasOnly(item: object, keys: string[]): boolean {
  return Object.keys(item).every((key) => keys.includes(key))
}

// Use the same checks for new outputs and restored receipts. Commit both counters together.
export function account(call: VideoCall, output: unknown, state: MediaState): void {
  if (output === unavailable || output === tooLarge || output === silent) return
  if (call.kind === 'metadata') {
    state.source = restoreMetadata(output)
    return
  }
  if (!record(output)) fail('INVALID_HISTORY')
  const { frames, audio: clip } = output
  const { remaining, source } = state
  if (!hasOnly(output, ['frames', 'audio']) || Boolean(call.frames) !== (frames !== undefined))
    fail('INVALID_HISTORY')
  let inline = remaining.maxInlineBytes
  let decoded = remaining.maxDecodedAudioBytes
  if (frames !== undefined) {
    if (!Array.isArray(frames) || !frames.length || frames.length > sampleCount(call)) fail('INVALID_HISTORY')
    if (frames.length > remaining.maxFrames) fail('LIMIT_EXCEEDED')
    let last = -Infinity
    for (const frame of frames) {
      if (!record(frame) || !hasOnly(frame, ['timestamp_seconds', 'image_url'])) fail('INVALID_HISTORY')
      const { timestamp_seconds: stamp, image_url: url } = frame
      if (
        typeof stamp !== 'number' ||
        !Number.isFinite(stamp) ||
        stamp <= last ||
        stamp < call.startSeconds ||
        stamp >= call.endSeconds ||
        typeof url !== 'string'
      )
        fail('INVALID_HISTORY')
      inline -= url.length
      if (inline < 0 || payloadBytes(url, images) > remaining.maxImageBytes) fail('LIMIT_EXCEEDED')
      last = stamp
    }
  }
  if (clip !== undefined) {
    if (
      !call.modalities.includes('audio') ||
      source?.hasAudio === false ||
      !record(clip) ||
      !hasOnly(clip, ['start_seconds', 'audio_url']) ||
      clip.start_seconds !== call.startSeconds ||
      typeof clip.audio_url !== 'string' ||
      pcmBytes(call) < 600
    )
      fail('INVALID_HISTORY')
    const url = clip.audio_url
    inline -= url.length
    if (inline < 0 || url.length > remaining.maxAudioUrlBytes) fail('LIMIT_EXCEEDED')
    decoded -= Math.max(pcmBytes(call), payloadBytes(url, audio))
    if (decoded < 0) fail('LIMIT_EXCEEDED')
  } else if (!call.frames || (call.modalities.includes('audio') && source?.hasAudio)) {
    fail('INVALID_HISTORY')
  }
  state.remaining = { ...remaining, maxInlineBytes: inline, maxDecodedAudioBytes: decoded }
}
