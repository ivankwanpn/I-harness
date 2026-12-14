import { expect, it } from 'vitest'
import { ihTextModel } from '@ih-neo/ih-text-model'

const req = {
  sessionId: 's',
  inputId: 'i',
  start: 2,
  messages: [{ role: 'user', content: 'ask' }],
  signal: new AbortController().signal,
}
const from = (frames) =>
  ihTextModel({
    async *stream() {
      yield* frames
    },
  })

it('forwards only public text and requires a verified end from the concrete adapter', async () => {
  const text = []
  const result = await from([
    { type: 'activity' },
    { type: 'reasoning', text: 'private' },
    { type: 'text/chunk', text: 'a' },
    { type: 'usage' },
    { type: 'end' },
  ]).generate(req, (value) => text.push(value))
  expect(text).toEqual(['a'])
  expect(result).toEqual({ type: 'end' })
})
it.each([
  [[], 'MODEL_END_MISSING'],
  [[{ type: 'text/chunk', text: 'partial' }], 'MODEL_END_MISSING'],
  [[{ type: 'end' }, { type: 'end' }], 'MODEL_EVENT_AFTER_END'],
  [[{ type: 'end', truncated: true }], 'MODEL_TRUNCATED'],
  [[{ type: 'end', refused: true }], 'MODEL_REFUSED'],
  [[{ type: 'tool_call' }], 'TEXT_TURN_REQUIRES_TOOL'],
  [[{ type: 'text/chunk', text: 5 }], 'MODEL_INVALID_TEXT'],
  [[{ type: 'new-event' }], 'MODEL_UNKNOWN_EVENT'],
])('rejects an incomplete or unsupported stream (%s)', async (frames, code) => {
  await expect(from(frames).generate(req, () => {})).rejects.toMatchObject({ code })
})
it('preserves the actual provider error object', async () => {
  const error = Object.assign(Error('original'), { code: 'UPSTREAM_OFFLINE' })
  await expect(from([{ type: 'error', error }]).generate(req, () => {})).rejects.toBe(error)
})

it('forwards only named progress across a retry, provider headers and private reasoning', async () => {
  const phases = [],
    text = []
  const client = {
    async *stream(request) {
      yield { type: 'retry', retry: { phase: 'waiting', code: 'private-message' } }
      yield { type: 'retry', retry: { phase: 'attempting' } }
      request.onStreamActivity('response-start')
      yield { type: 'activity', activity: { phase: 'quiet', extra: 'private' } }
      yield { type: 'reasoning', text: 'private thinking' }
      request.onStreamActivity('tool-arguments')
      yield { type: 'text/chunk', text: 'public answer' }
      yield { type: 'end' }
    },
  }
  await ihTextModel(client).generate({ ...req, onActivity: (p) => phases.push(p) }, (c) => text.push(c))
  expect(phases).toEqual(['retry-wait', 'retrying', 'receiving', 'quiet', 'reasoning', 'tool-arguments'])
  expect(text).toEqual(['public answer'])
})

it.each([
  { type: 'text/chunk', text: 'abandoned' },
  { type: 'tool_call', call: { id: 'abandoned', name: 'read_file', args: { path: 'a' } } },
])('refuses to reuse provisional output when a producer asks to discard it', async (partial) => {
  const adapter = from([
    partial,
    { type: 'retry', retry: { phase: 'waiting', discardOutput: true } },
    { type: 'end' },
  ])
  await expect(adapter.generate({ ...req, tools: [{ name: 'read_file' }] }, () => {})).rejects.toMatchObject({
    code: 'MODEL_RETRY_AFTER_OUTPUT',
  })
})

it('retains the original failure if the producer reports cleanup failure after an abort', async () => {
  const abort = new AbortController()
  const cleanup = Object.assign(Error('cleanup failed'), { code: 'RESOURCE_CLOSE_FAILED' })
  const model = ihTextModel({
    async *stream() {
      yield { type: 'text/chunk', text: 'first' }
      yield { type: 'text/chunk', text: 'late' }
      yield { type: 'error', error: cleanup }
    },
  })
  const seen = []
  await expect(
    model.generate({ ...req, signal: abort.signal }, (text) => {
      seen.push(text)
      abort.abort()
    }),
  ).rejects.toBe(cleanup)
  expect(seen).toEqual(['first'])
})
