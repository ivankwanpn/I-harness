import { fail } from './media.ts'

interface Samples {
  readonly sampleRate: number
  readonly numberOfChannels: number
  readonly length: number
  getChannelData(index: number): Float32Array
}

export interface AudioDecoder {
  decodeAudioData(input: ArrayBuffer): Promise<Samples>
  close?(): Promise<void>
}

const preferredRate = 24_000
const maxWave = 32 * 1024 * 1024

// Web Audio needs one contiguous buffer. Stop local I/O on abort even if the
// source is a large file and the next block hasn't arrived.
async function inputBuffer(source: Blob, signal: AbortSignal) {
  if (source.size > 256 * 1024 * 1024) fail('LIMIT_EXCEEDED')
  const bytes = new Uint8Array(source.size)
  const reader = source.stream().getReader()
  const cancel = () => {
    void reader.cancel().catch(() => {})
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    let offset = 0
    while (offset < bytes.length) {
      const { value, done } = await reader.read()
      if (signal.aborted) fail('CANCELLED')
      if (done || !value.length) fail('DECODE_FAILED')
      bytes.set(value, offset)
      offset += value.length
    }
    return bytes.buffer
  } finally {
    signal.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}

// Never retain decoded PCM between requests.
async function samples(source: Blob, create: (rate: number) => AudioDecoder, signal: AbortSignal) {
  const input = await inputBuffer(source, signal)
  if (signal.aborted) fail('CANCELLED')
  const context = create(preferredRate)
  if (!context) fail('DECODER_UNAVAILABLE')
  let released = false
  const release = () => {
    if (released) return
    released = true
    // OfflineAudioContext has no close(). A live AudioContext may already be closed.
    try {
      void context.close?.().catch(() => {})
    } catch {}
  }
  signal.addEventListener('abort', release, { once: true })
  try {
    if (signal.aborted) fail('CANCELLED')
    if (typeof context.decodeAudioData !== 'function') fail('DECODER_UNAVAILABLE')
    return await context.decodeAudioData(input)
  } finally {
    signal.removeEventListener('abort', release)
    release()
  }
}

function firstSample(seconds: number, rate: number) {
  const index = seconds * rate
  return Math.ceil(index - index * Number.EPSILON)
}

export async function waveFile(
  source: Blob,
  create: (rate: number) => AudioDecoder,
  start: number,
  end: number,
  signal: AbortSignal,
) {
  const audio = await samples(source, create, signal)
  if (signal.aborted) fail('CANCELLED')
  const { sampleRate: rate, numberOfChannels, length } = audio
  if (
    !Number.isSafeInteger(rate) ||
    rate < 8000 ||
    rate > 192000 ||
    !Number.isSafeInteger(length) ||
    length < 1 ||
    !Number.isSafeInteger(numberOfChannels) ||
    numberOfChannels < 1 ||
    numberOfChannels > 32
  )
    fail('DECODE_FAILED')
  const offset = firstSample(start, rate)
  const count = Math.min(firstSample(end, rate), length) - offset
  if (count < rate / 80) fail('AUDIO_TOO_SHORT')
  if (44 + count * 2 > maxWave) fail('LIMIT_EXCEEDED')
  const channels = Array.from({ length: numberOfChannels }, (_, index) => {
    const pcm = audio.getChannelData(index)
    if (!(pcm instanceof Float32Array) || pcm.length !== length) fail('DECODE_FAILED')
    return pcm.subarray(offset, offset + count)
  })

  // RIFF/WAVE, one PCM16 channel at the decoder's actual sample rate.
  const bytes = new Uint8Array(44 + count * 2)
  const view = new DataView(bytes.buffer)
  const tag = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) bytes[offset + i] = text.charCodeAt(i)
  }
  tag(0, 'RIFF')
  view.setUint32(4, bytes.length - 8, true)
  tag(8, 'WAVEfmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, rate, true)
  view.setUint32(28, rate * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  tag(36, 'data')
  view.setUint32(40, bytes.length - 44, true)
  for (let i = 0; i < count; i++) {
    if (i > 0 && i % 262144 === 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0))
      if (signal.aborted) fail('CANCELLED')
    }
    let sum = 0
    for (const channel of channels) sum += channel[i]!
    if (!Number.isFinite(sum)) fail('DECODE_FAILED')
    const value = Math.max(-1, Math.min(1, sum / numberOfChannels))
    view.setInt16(44 + i * 2, Math.round(value * (value < 0 ? 32768 : 32767)), true)
  }
  return new File([bytes], `audio-${start}s.wav`, { type: 'audio/wav', lastModified: 0 })
}
