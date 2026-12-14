import { checkInfo, decode, fail, frameTimes, MediaError } from './media.ts'
import type { FrameSelection, MediaDecoder, MediaFrame, MediaSession } from './media.ts'
import { pngFile } from './png.ts'

export { frameTimes, MediaError } from './media.ts'
export type { FrameSelection, MediaDecoder, MediaFrame, MediaInfo, MediaSession } from './media.ts'
export { createChromiumDecoder } from './chromium.ts'
export { openChromiumVideo } from './video.ts'
export type { VideoInfo, VideoRequest, VideoSegment, VideoSession } from './video.ts'

export async function openMedia(
  source: Blob,
  decoder: MediaDecoder,
  signal?: AbortSignal,
): Promise<MediaSession> {
  if (signal?.aborted) fail('CANCELLED')
  if (!(source instanceof Blob) || !source.size) fail('INVALID_SOURCE')
  if (typeof decoder !== 'function') fail('DECODER_UNAVAILABLE')

  const lifetime = new AbortController()
  let reader: Awaited<ReturnType<MediaDecoder>> | undefined
  let busy = false
  function close() {
    signal?.removeEventListener('abort', close)
    reader = undefined
    lifetime.abort()
  }
  signal?.addEventListener('abort', close, { once: true })

  try {
    reader = await decode(lifetime.signal, async () => decoder(source, lifetime.signal))
    if (lifetime.signal.aborted) fail('CANCELLED')
    const info = checkInfo(reader?.info)

    async function frames(selection: FrameSelection, request?: AbortSignal): Promise<readonly MediaFrame[]> {
      if (!reader) fail('CLOSED')
      if (busy) fail('BUSY')
      if (request?.aborted) fail('CANCELLED')
      if (info.kind !== 'video') fail('NO_VIDEO')
      if (typeof reader.frame !== 'function') fail('DECODER_UNAVAILABLE')
      const readFrame = reader.frame.bind(reader)
      const times = frameTimes(info.durationMs, selection)
      const active = request ? AbortSignal.any([lifetime.signal, request]) : lifetime.signal
      const output: MediaFrame[] = []
      let remaining = 20 * 1024 * 1024
      busy = true
      try {
        for (const atMs of times) {
          const file = await decode(active, async () => {
            const data = await readFrame(atMs, active)
            if (active.aborted) fail('CANCELLED')
            return pngFile(data, info, `frame-${atMs}ms.png`, remaining)
          })
          if (active.aborted) fail('CANCELLED')
          remaining -= file.size
          output.push(Object.freeze({ atMs, file }))
        }
        return Object.freeze(output)
      } catch (error) {
        if (error instanceof MediaError && error.code === 'TIMEOUT') close()
        throw error
      } finally {
        busy = false
      }
    }
    return Object.freeze({ info, frames, close })
  } catch (error) {
    close()
    throw error
  }
}
