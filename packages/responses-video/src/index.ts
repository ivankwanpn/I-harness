import { addAbortListener } from 'node:events'
import { VideoError, fail } from './contract.ts'
import type {
  VideoCall,
  VideoInspection,
  VideoLimits,
  VideoReader,
  VideoRequest,
  VideoStep,
} from './contract.ts'
import { account, encode, mediaState, prepare, tooLarge, unavailable } from './media.ts'
import type { MediaState } from './media.ts'
import { answer, decodeResponse, receipt, restore } from './protocol.ts'

export { VideoError } from './contract.ts'
export type {
  VideoCall,
  VideoInspection,
  VideoLimits,
  VideoMedia,
  VideoMetadata,
  VideoReader,
  VideoReadResult,
  VideoRequest,
  VideoStep,
} from './contract.ts'
export { createVideoRequest } from './protocol.ts'
export { decodeVideoResponse, VideoResponseError } from './stream.ts'

function parseTurn(request: VideoRequest, response: unknown, limits?: VideoLimits) {
  const state = mediaState(limits)
  const { request: prior, videoId: sessionVideoId, seen } = restore(request, state)
  const { output, calls } = decodeResponse(response, sessionVideoId, seen)
  if (!calls.length) return answer(output, response)
  return { kind: 'calls' as const, calls, state, prior, output }
}

/** Validate and expose the requested calls for host approval without invoking a reader. */
export function inspectVideoResponse(
  request: VideoRequest,
  response: unknown,
  limits?: VideoLimits,
): VideoInspection {
  const turn = parseTurn(request, response, limits)
  return turn.kind === 'calls' ? { kind: 'calls', calls: turn.calls } : turn
}

async function fulfill(call: VideoCall, state: MediaState, read: VideoReader, signal: AbortSignal) {
  const ready = prepare(call, state)
  if (typeof ready === 'string') return receipt(call, ready)

  // Stop waiting even for readers that ignore cancellation. The host owns decoder cleanup.
  const interrupted = Promise.withResolvers<never>()
  const listener = addAbortListener(signal, () => interrupted.reject(new VideoError('CANCELLED')))
  try {
    const result = await Promise.race([
      interrupted.promise,
      Promise.resolve().then(() => {
        if (signal.aborted) fail('CANCELLED')
        return read(structuredClone(ready), signal, { ...state.remaining })
      }),
    ])
    if (signal.aborted) fail('CANCELLED')
    const output = encode(ready, result, state)
    account(ready, output, state)
    return receipt(call, output)
  } catch (error) {
    if (signal.aborted) fail('CANCELLED')
    return receipt(
      call,
      error instanceof VideoError && error.code === 'LIMIT_EXCEEDED' ? tooLarge : unavailable,
    )
  } finally {
    listener[Symbol.dispose]()
  }
}

/** Consume exactly one completed Response. Only the host can submit the next request. */
export async function advanceVideoResponse(
  request: VideoRequest,
  response: unknown,
  options: { read: VideoReader; signal?: AbortSignal; limits?: VideoLimits },
): Promise<VideoStep> {
  const { read, signal = new AbortController().signal, limits } = options
  if (signal.aborted) fail('CANCELLED')
  if (typeof read !== 'function') fail('INVALID_REQUEST')
  const turn = parseTurn(request, response, limits)
  if (turn.kind !== 'calls') return turn
  const { state, prior, output, calls } = turn

  const input = [...prior.input, ...output]
  for (const call of calls) {
    if (signal.aborted) fail('CANCELLED')
    input.push(await fulfill(call, state, read, signal))
  }
  if (signal.aborted) fail('CANCELLED')
  return { kind: 'continue', request: { ...prior, input } }
}
