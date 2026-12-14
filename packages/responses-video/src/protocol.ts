import { Buffer } from 'node:buffer'
import { isDeepStrictEqual } from 'node:util'
import { isProxy } from 'node:util/types'
import { dimensions, fail, positive, record } from './contract.ts'
import type { VideoAnswer, VideoCall, VideoRequest } from './contract.ts'
import { account, prepare, tooLarge } from './media.ts'
import type { MediaState } from './media.ts'

type Item = Record<string, unknown>

function label(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.isWellFormed() &&
    !!value.trim() &&
    !/[\s/\\:\x00-\x1f\x7f]/u.test(value) &&
    value !== '.' &&
    value !== '..'
  )
}

export function createVideoRequest(options: {
  videoId: string
  prompt: string
  model?: string
}): VideoRequest {
  const { videoId, prompt, model = 'gpt-6.3-astra' } = options
  if (
    !label(videoId) ||
    Buffer.byteLength(videoId) > 64 ||
    !label(model) ||
    typeof prompt !== 'string' ||
    !prompt.isWellFormed() ||
    !prompt.trim()
  )
    fail('INVALID_REQUEST')
  return {
    model,
    store: false,
    parallel_tool_calls: false,
    include: ['reasoning.encrypted_content'],
    tools: [{ type: 'video_read', execution: 'client' }],
    input: [
      {
        role: 'user',
        content: [
          { type: 'input_text', text: prompt },
          { type: 'input_video_reference', execution: 'client', video_id: videoId },
        ],
      },
    ],
  }
}

// Snapshot JSON before yielding to the reader. Keep large data URL strings by reference.
function snapshot(value: unknown, code: 'INVALID_HISTORY' | 'INVALID_RESPONSE', depth = 0): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value))
    return value
  if (typeof value !== 'object' || isProxy(value) || depth > 64) fail(code)
  const array = Array.isArray(value)
  if (!array && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
    fail(code)
  const copy: Item = {}
  const keys = Object.keys(value)
  if (array && keys.length !== value.length) fail(code)
  for (const [index, key] of keys.entries()) {
    const field = Object.getOwnPropertyDescriptor(value, key)
    if (!field || !('value' in field) || key === '__proto__' || (array && key !== String(index))) fail(code)
    copy[key] = snapshot(field.value, code, depth + 1)
  }
  return array ? Object.values(copy) : copy
}

function cropOptions(value: unknown) {
  if (!dimensions(value)) fail('INVALID_CALL')
  const { x, y, width, height } = value
  if (
    typeof x !== 'number' ||
    !Number.isSafeInteger(x) ||
    x < 0 ||
    x > 0xffff_ffff ||
    typeof y !== 'number' ||
    !Number.isSafeInteger(y) ||
    y < 0 ||
    y > 0xffff_ffff
  )
    fail('INVALID_CALL')
  return { x, y, width, height }
}

function frameOptions(value: unknown) {
  if (!record(value) || !positive(value.fps)) fail('INVALID_CALL')
  const { fps, crop, size } = value
  if (size != null && !dimensions(size)) fail('INVALID_CALL')
  return {
    fps,
    ...(size != null && { size: { width: size.width, height: size.height } }),
    ...(crop != null && { crop: cropOptions(crop) }),
  }
}

// The only permitted inline media in this single-tool conversation is in validated read receipts.
function containsMedia(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(containsMedia)
  return (
    record(value) &&
    ('image_url' in value || 'audio_url' in value || Object.values(value).some(containsMedia))
  )
}

function decode(item: Item, videoId: string, seen: Set<string>): VideoCall | undefined {
  if (containsMedia(item)) fail('INVALID_CALL')
  if (item.type === 'message' || item.type === 'reasoning' || item.type === 'compaction') return
  const read = item.type === 'video_read_call'
  const callId = item.call_id
  if (
    (!read && item.type !== 'video_metadata_call') ||
    !label(item.id) ||
    !label(callId) ||
    callId.length > 64 ||
    seen.has(callId) ||
    item.video_id !== videoId ||
    item.file_id != null ||
    item.execution !== 'client'
  )
    fail('INVALID_CALL')
  seen.add(callId)
  if (!read) {
    if (item.status != null && item.status !== 'completed') fail('INVALID_CALL')
    return { kind: 'metadata', videoId, callId }
  }
  const { start_seconds: startSeconds, end_seconds: endSeconds, modalities, frames, compression } = item
  if (
    item.status !== 'completed' ||
    typeof startSeconds !== 'number' ||
    startSeconds < 0 ||
    !positive(endSeconds) ||
    startSeconds >= endSeconds ||
    !Array.isArray(modalities) ||
    !modalities.length ||
    !modalities.every((mode) => mode === 'frames' || mode === 'audio') ||
    modalities.length !== new Set(modalities).size ||
    modalities.includes('frames') !== (frames != null) ||
    (compression != null && (typeof compression !== 'number' || compression < 0 || compression > 1))
  )
    fail('INVALID_CALL')
  return {
    kind: 'read',
    videoId,
    callId,
    startSeconds,
    endSeconds,
    modalities: [...modalities],
    ...(frames != null && { frames: frameOptions(frames) }),
    ...(compression != null && { compression }),
  }
}

export function receipt(call: VideoCall, output: unknown): Item {
  const common = { call_id: call.callId, execution: 'client', output }
  return call.kind === 'metadata'
    ? { type: 'video_metadata_call_output', ...common }
    : { type: 'video_read_call_output', status: 'completed', ...common }
}

export function restore(request: VideoRequest, state: MediaState) {
  const prior = snapshot(request, 'INVALID_HISTORY')
  if (!record(prior) || !Array.isArray(prior.input) || typeof prior.model !== 'string')
    fail('INVALID_HISTORY')
  const [first, ...history] = prior.input
  const videoId = first?.content?.[1]?.video_id
  if (typeof videoId !== 'string') fail('INVALID_HISTORY')
  const base = createVideoRequest({ videoId, prompt: first?.content?.[0]?.text, model: prior.model })
  if (!isDeepStrictEqual({ ...prior, input: [first] }, base)) fail('INVALID_HISTORY')

  const seen = new Set<string>()
  const pending: VideoCall[] = []
  let cursor = 0
  for (const item of history) {
    if (!record(item)) fail('INVALID_HISTORY')
    if (item.type === 'video_metadata_call_output' || item.type === 'video_read_call_output') {
      const call = pending[cursor++]
      if (!call || !isDeepStrictEqual(item, receipt(call, item.output))) fail('INVALID_HISTORY')
      const ready = prepare(call, state)
      if (typeof ready === 'string' && typeof item.output !== 'string') {
        fail(ready === tooLarge ? 'LIMIT_EXCEEDED' : 'INVALID_HISTORY')
      }
      account(typeof ready === 'string' ? call : ready, item.output, state)
      if (cursor === pending.length) {
        pending.length = 0
        cursor = 0
      }
    } else {
      if (cursor !== 0) fail('INVALID_HISTORY')
      const call = decode(item, videoId, seen)
      if (call) pending.push(call)
    }
  }
  const last = history.at(-1)
  if (
    pending.length ||
    (last && last.type !== 'video_read_call_output' && last.type !== 'video_metadata_call_output')
  ) {
    fail('INVALID_HISTORY')
  }
  return { request: { ...base, input: prior.input }, videoId, seen }
}

export function decodeResponse(response: unknown, videoId: string, seen: Set<string>) {
  if (!record(response)) fail('INVALID_RESPONSE')
  if (response.status !== 'completed') fail('INCOMPLETE_RESPONSE')
  const output = snapshot(response.output, 'INVALID_RESPONSE')
  if (!Array.isArray(output)) fail('INVALID_RESPONSE')
  const calls: VideoCall[] = []
  for (const item of output) {
    if (!record(item)) fail('INVALID_RESPONSE')
    // Only read calls can omit execution. Replay inputs always require it.
    if (item.type === 'video_read_call' && item.execution == null) item.execution = 'client'
    const call = decode(item, videoId, seen)
    if (call) calls.push(call)
  }
  return { output, calls }
}

export function answer(output: readonly Item[], response: unknown): VideoAnswer {
  const text: string[] = []
  for (const item of output) {
    if (item.type !== 'message' || item.role !== 'assistant' || !Array.isArray(item.content)) continue
    for (const part of item.content) {
      if (part?.type === 'refusal' && typeof part.refusal === 'string' && part.refusal.trim()) {
        return { kind: 'refusal', text: part.refusal }
      }
      if (part?.type === 'output_text' && typeof part.text === 'string') text.push(part.text)
    }
  }
  const result = text.length ? text.join('') : record(response) && response.output_text
  if (typeof result !== 'string' || !result.trim()) fail('INVALID_RESPONSE')
  return { kind: 'final', text: result }
}
