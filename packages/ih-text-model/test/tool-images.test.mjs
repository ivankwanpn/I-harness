import { expect, it, vi } from 'vitest'
import { ihTextModel } from '@ih-neo/ih-text-model'

const parts = [
  'system',
  'toolSchemas',
  'visibleText',
  'toolArguments',
  'toolResults',
  'replayedReasoning',
  'opaqueContinuation',
  'images',
  'otherInput',
  'framing',
]
const evidence = {
  packet: { sizeKind: 'http-json-body', bodyBytes: 512 },
  input: {
    coverage: 'complete',
    components: Object.fromEntries(parts.map((key) => [key, { heuristicTokens: 1 }])),
  },
  output: { effectiveCap: 100 },
}
const ref = (overrides = {}) => ({
  sha256: 'a'.repeat(64),
  mediaType: 'image/png',
  bytes: 69,
  width: 2,
  height: 2,
  name: 'window.png',
  ...overrides,
})
const wireImage = (marker) => ({
  mediaType: 'image/png',
  dataBase64: Buffer.from('fake-png:' + marker).toString('base64'),
})
const toolCalls = [{ id: 'call-1', name: 'observe', argumentsJson: '{}' }]
const question = (images, imageInputId = 'i') => ({
  role: 'user',
  content: 'look at the screen',
  ...(images && { images, imageInputId }),
})
const toolResult = (content, images, extra = {}) => ({
  role: 'tool',
  callId: 'call-1',
  content,
  ...(images && { images }),
  ...extra,
})
const request = (messages, overrides = {}) => ({
  sessionId: 'session',
  inputId: 'i',
  start: 2,
  messages,
  tools: [{ name: 'observe', description: 'observe', inputSchema: { type: 'object' } }],
  signal: new AbortController().signal,
  ...overrides,
})

function model({ vision = false, load, prepare = false } = {}) {
  const wires = []
  const client = {
    imageInput: vision,
    async prepare(wire) {
      wires.push(wire)
      return {
        measurement: evidence,
        async *stream() {
          yield { type: 'text/chunk', text: 'done' }
          yield { type: 'end' }
        },
      }
    },
  }
  if (!prepare) delete client.prepare
  if (!prepare) client.stream = async function* (wire) {
    wires.push(wire)
    yield { type: 'text/chunk', text: 'done' }
    yield { type: 'end' }
  }
  return { model: ihTextModel(client, '', load), wires }
}

it('projects mixed user and tool-role images into provider parts while keeping tool text intact', async () => {
  const userRef = ref({ sha256: '1'.repeat(64), name: 'question.png' })
  const toolRef = ref({ sha256: '2'.repeat(64), name: 'screenshot.png', width: 640, height: 480 })
  const load = vi.fn(async (value) => wireImage(value.name))
  const { model: adapter, wires } = model({ vision: true, load, prepare: true })
  const req = request([
    question([userRef]),
    { role: 'assistant', content: '', toolCalls },
    toolResult('{"window":"main","ok":true}', [toolRef]),
  ])
  const prepared = await adapter.prepare(req)
  expect(prepared.measurement.imageInputs).toEqual({ sent: 2, references: 0, unavailable: 0 })
  expect(await prepared.generate(() => {})).toEqual({ type: 'end' })
  expect(load).toHaveBeenCalledTimes(2)
  expect(load.mock.calls.map(([value]) => value.name)).toEqual(['question.png', 'screenshot.png'])
  const wire = wires.at(-1)
  expect(wire.messages[0]).toEqual({
    role: 'user',
    content: [
      { type: 'text', text: 'look at the screen' },
      { type: 'image', image: { ...wireImage('question.png'), name: 'question.png' } },
    ],
  })
  expect(wire.messages[1]).toEqual({ role: 'assistant', content: '', toolCalls: [
    { id: 'call-1', name: 'observe', args: {} },
  ] })
  expect(wire.messages[2]).toEqual({
    role: 'tool',
    toolCallId: 'call-1',
    content: [
      { type: 'text', text: '{"window":"main","ok":true}' },
      { type: 'image', image: { ...wireImage('screenshot.png'), name: 'screenshot.png' } },
    ],
  })
  // The canonical message list and tool JSON content are never rewritten.
  expect(req.messages[2].content).toBe('{"window":"main","ok":true}')
  expect(req.messages[2].images).toEqual([toolRef])
})

it('gives non-vision routes bounded text references for tool images without loading bytes', async () => {
  const load = vi.fn(async () => wireImage('never'))
  const userRef = ref({ sha256: '1'.repeat(64), name: 'old.png' })
  const toolRef = ref({ sha256: '2'.repeat(64), name: 'shot.png', width: 640, height: 480 })
  const { model: adapter, wires } = model({ vision: false, load, prepare: true })
  const req = request(
    [
      question([userRef], 'old'),
      { role: 'assistant', content: '', toolCalls: [{ id: 'call-0', name: 'observe', argumentsJson: '{}' }] },
      toolResult('{"window":"main"}', [toolRef], { callId: 'call-0' }),
      { role: 'assistant', content: '', toolCalls },
      toolResult('final', [toolRef], { callId: 'call-1' }),
    ],
    { inputId: 'i' },
  )
  const prepared = await adapter.prepare(req)
  expect(prepared.measurement.imageInputs).toEqual({ sent: 0, references: 3, unavailable: 0 })
  await prepared.generate(() => {})
  expect(load).not.toHaveBeenCalled()
  const wire = wires.at(-1)
  expect(wire.messages[0].content).toBe(
    'look at the screen\n\n[Historical image references only; pixels omitted from this request: [{"name":"old.png","width":2,"height":2}]]',
  )
  expect(wire.messages[2]).toEqual({
    role: 'tool',
    toolCallId: 'call-0',
    content:
      '{"window":"main"}\n\n[Historical image references only; pixels omitted from this request: [{"name":"shot.png","width":640,"height":480}]]',
  })
  expect(wire.messages[4].content).toContain('final\n\n[Historical image references only;')
  expect(JSON.stringify(wire)).not.toContain(wireImage('never').dataBase64)
  expect(() => JSON.stringify(wire)).not.toThrow()
})

it('keeps the current-admission image requirement while archived tool images are optional', async () => {
  const load = vi.fn(async () => wireImage('archived'))
  const old = request([
    question([ref({ sha256: '1'.repeat(64) })], 'old'),
    { role: 'assistant', content: '', toolCalls },
    toolResult('old result', [ref({ sha256: '2'.repeat(64), name: 'old-shot.png' })]),
  ])
  const textOnly = model({ vision: false, load })
  const archived = await textOnly.model.generate(old, () => {})
  expect(archived).toEqual({ type: 'end' })
  expect(load).not.toHaveBeenCalled()
  expect(JSON.stringify(textOnly.wires.at(-1))).not.toContain('dataBase64')

  // A vision route without a byte loader still falls back for historical tool images.
  const noLoader = model({ vision: true })
  expect(await noLoader.model.generate(old, () => {})).toEqual({ type: 'end' })
  expect(noLoader.wires.at(-1).messages[2].content).toContain('[Historical image references only;')
  expect(load).not.toHaveBeenCalled()

  // The current admission's own image still cannot be silently omitted.
  const current = request([question([ref({ sha256: '3'.repeat(64) })])])
  await expect(textOnly.model.generate(current, () => {})).rejects.toMatchObject({
    code: 'IMAGE_INPUT_UNSUPPORTED',
  })
  await expect(noLoader.model.generate(current, () => {})).rejects.toMatchObject({
    code: 'IMAGE_INPUT_UNSUPPORTED',
  })
})

it('turns missing or changed archived and tool images into bounded unavailable references', async () => {
  const userRef = ref({ sha256: '1'.repeat(64), name: 'question.png' })
  const missingRef = ref({ sha256: '2'.repeat(64), name: 'missing.png' })
  const changedRef = ref({ sha256: '3'.repeat(64), name: 'changed.png' })
  const load = vi.fn(async (value) => {
    if (value.sha256 === '1'.repeat(64)) return wireImage('question')
    throw Object.assign(Error('fixture'), {
      code: value.sha256 === '2'.repeat(64) ? 'IMAGE_ATTACHMENT_MISSING' : 'IMAGE_ATTACHMENT_CHANGED',
    })
  })
  const { model: adapter, wires } = model({ vision: true, load, prepare: true })
  const req = request([
    question([userRef]),
    { role: 'assistant', content: '', toolCalls },
    toolResult('first result', [missingRef, changedRef]),
  ])
  const prepared = await adapter.prepare(req)
  expect(prepared.measurement.imageInputs).toEqual({ sent: 1, references: 0, unavailable: 2 })
  await prepared.generate(() => {})
  const tool = wires.at(-1).messages[2]
  expect(tool.content).toEqual([
    { type: 'text', text: 'first result' },
    {
      type: 'text',
      text: '[Historical image references only; original unavailable (IMAGE_ATTACHMENT_MISSING): [{"name":"missing.png","width":2,"height":2}]]',
    },
    {
      type: 'text',
      text: '[Historical image references only; original unavailable (IMAGE_ATTACHMENT_CHANGED): [{"name":"changed.png","width":2,"height":2}]]',
    },
  ])
  // Unexpected loader failures still fail closed for tool images too.
  const broken = model({
    vision: true,
    load: async () => {
      throw Object.assign(Error('private failure'), { code: 'IMAGE_VALIDATION_UNAVAILABLE' })
    },
  })
  const toolOnly = request([
    question(undefined, 'old'),
    { role: 'assistant', content: '', toolCalls },
    toolResult('result', [missingRef]),
  ])
  await expect(broken.model.generate(toolOnly, () => {})).rejects.toThrow('private failure')
})

it('deduplicates identical pixels per request and references later occurrences deterministically', async () => {
  const shared = ref({ sha256: 'a'.repeat(64), name: 'shared.png' })
  const second = ref({ sha256: 'b'.repeat(64), name: 'second.png' })
  const load = vi.fn(async (value) => wireImage(value.name))
  const { model: adapter, wires } = model({ vision: true, load, prepare: true })
  const req = request([
    question([shared]),
    { role: 'assistant', content: '', toolCalls: [{ id: 'c0', name: 'observe', argumentsJson: '{}' }] },
    toolResult('older duplicate of question', [shared], { callId: 'c0' }),
    { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'observe', argumentsJson: '{}' }] },
    toolResult('older duplicate of next', [second], { callId: 'c1' }),
    { role: 'assistant', content: '', toolCalls: [{ id: 'c2', name: 'observe', argumentsJson: '{}' }] },
    toolResult('latest keeps the second image, older loses duplicate', [second], { callId: 'c2' }),
  ])
  // The question keeps the first `shared`; c2 is the newest occurrence of `second`.
  const prepared = await adapter.prepare(req)
  expect(prepared.measurement.imageInputs).toEqual({ sent: 2, references: 2, unavailable: 0 })
  await prepared.generate(() => {})
  expect(load.mock.calls.map(([value]) => value.name)).toEqual(['shared.png', 'second.png'])
  expect(load).toHaveBeenCalledTimes(2)
  const wire = wires.at(-1)
  expect(wire.messages[0].content[1]).toMatchObject({ type: 'image' })
  expect(wire.messages[2].content).toBe(
    'older duplicate of question\n\n[Historical image references only; pixels omitted from this request: [{"name":"shared.png","width":2,"height":2}]]',
  )
  expect(wire.messages[4].content).toBe(
    'older duplicate of next\n\n[Historical image references only; pixels omitted from this request: [{"name":"second.png","width":2,"height":2}]]',
  )
  expect(wire.messages[6].content).toEqual([
    { type: 'text', text: 'latest keeps the second image, older loses duplicate' },
    { type: 'image', image: { ...wireImage('second.png'), name: 'second.png' } },
  ])
})

it('applies the 200-image and 200 MiB projection budgets deterministically with newest tool results first', async () => {
  const load = vi.fn(async () => wireImage('budget'))
  const many = []
  for (let message = 0; message < 21; message++) {
    many.push({ role: 'assistant', content: '', toolCalls: [{ id: 'c' + message, name: 'observe', argumentsJson: '{}' }] })
    many.push(
      toolResult(
        'result ' + message,
        Array.from({ length: 10 }, (_, i) =>
          ref({
            sha256: (message * 10 + i).toString(16).padStart(64, '0'),
            bytes: 100,
            name: `m${message}-${i}.png`,
          }),
        ),
        { callId: 'c' + message },
      ),
    )
  }
  const first = model({ vision: true, load, prepare: true })
  const prepared = await first.model.prepare(request(many))
  expect(prepared.measurement.imageInputs).toEqual({ sent: 200, references: 10, unavailable: 0 })
  await prepared.generate(() => {})
  expect(load).toHaveBeenCalledTimes(200)
  // The oldest tool result is the only one outside the count budget.
  expect(first.wires.at(-1).messages[1].content).toBe(
    'result 0\n\n[Historical image references only; pixels omitted from this request: [{"name":"m0-0.png","width":2,"height":2},{"name":"m0-1.png","width":2,"height":2},{"name":"m0-2.png","width":2,"height":2},{"name":"m0-3.png","width":2,"height":2},{"name":"m0-4.png","width":2,"height":2},{"name":"m0-5.png","width":2,"height":2},{"name":"m0-6.png","width":2,"height":2},{"name":"m0-7.png","width":2,"height":2},{"name":"m0-8.png","width":2,"height":2},{"name":"m0-9.png","width":2,"height":2}]]',
  )
  expect(first.wires.at(-1).messages.at(-1).content).toHaveLength(11)

  // 24 images of 9 MiB exceed 200 MiB even though the count budget is not reached.
  const large = []
  for (let message = 0; message < 12; message++) {
    large.push(toolResult(
      'large ' + message,
      [0, 1].map((i) =>
        ref({
          sha256: ('f' + message + i).slice(-1).repeat(64).slice(0, 63) + (message % 10),
          bytes: 9 * 1024 * 1024,
          name: `large-${message}-${i}.png`,
        }),
      ),
      { callId: 'large-' + message },
    ))
    if (message < 11) large.push({ role: 'assistant', content: 'next' })
  }
  // Ensure unique digests for every large reference.
  let digest = 0
  for (const message of large)
    if (message.role === 'tool')
      for (const image of message.images) image.sha256 = (digest++).toString(16).padStart(64, '0')
  const second = model({ vision: true, load, prepare: true })
  const limited = await second.model.prepare(request(large))
  expect(limited.measurement.imageInputs).toEqual({ sent: 22, references: 2, unavailable: 0 })
  await limited.generate(() => {})
  expect(second.wires.at(-1).messages[0].content).toContain('[Historical image references only;')
  expect(second.wires.at(-1).messages[2].content).toHaveLength(3)
})

it('respects reference-only tool results and never sends pixels for forged error results', async () => {
  const referenceRef = ref({ sha256: 'a'.repeat(64), name: 'inherited.png' })
  const errorRef = ref({ sha256: 'b'.repeat(64), name: 'error.png' })
  const okRef = ref({ sha256: 'c'.repeat(64), name: 'fresh.png' })
  const load = vi.fn(async (value) => wireImage(value.name))
  const { model: adapter, wires } = model({ vision: true, load, prepare: true })
  const req = request([
    question(undefined, 'old'),
    { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'observe', argumentsJson: '{}' }] },
    toolResult('inherited result', [referenceRef], { callId: 'a', imageDelivery: 'reference' }),
    { role: 'assistant', content: '', toolCalls: [{ id: 'b', name: 'observe', argumentsJson: '{}' }] },
    toolResult('refused result', [errorRef], {
      callId: 'b',
      isError: true,
      errorCode: 'NOT_READY',
    }),
    { role: 'assistant', content: '', toolCalls: [{ id: 'c', name: 'observe', argumentsJson: '{}' }] },
    toolResult('fresh result', [okRef], { callId: 'c' }),
  ])
  const prepared = await adapter.prepare(req)
  expect(prepared.measurement.imageInputs).toEqual({ sent: 1, references: 2, unavailable: 0 })
  await prepared.generate(() => {})
  expect(load.mock.calls.map(([value]) => value.name)).toEqual(['fresh.png'])
  const wire = wires.at(-1)
  expect(wire.messages[2].content).toBe(
    'inherited result\n\n[Historical image references only; pixels omitted from this request: [{"name":"inherited.png","width":2,"height":2}]]',
  )
  expect(wire.messages[4]).toEqual({
    role: 'tool',
    toolCallId: 'b',
    isError: true,
    content:
      'NOT_READY: refused result\n\n[Historical image references only; pixels omitted from this request: [{"name":"error.png","width":2,"height":2}]]',
  })
  expect(wire.messages[6].content[1]).toMatchObject({ type: 'image', image: { name: 'fresh.png' } })
})

it('gives the original turn and later image steering priority over history across prepare retries', async () => {
  const load = vi.fn(async value => wireImage(value.name))
  const { model: adapter, wires } = model({ vision: true, prepare: true, load })
  const a = ref(), b = ref({ sha256: 'b'.repeat(64), name: 'second.png' })
  const req = request([question([b], 'old'), question([a]), { role: 'user', content: 'plain' },
    { ...question([a, b]), content: '' }])
  for (let n = 0; n < 2; n++) {
    const prepared = await adapter.prepare(req)
    expect(prepared.measurement.imageInputs).toEqual({ sent: 2, references: 2, unavailable: 0 })
    const messages = wires.at(-1).messages
    expect(JSON.stringify(messages[0])).not.toContain('dataBase64')
    expect(JSON.stringify(messages[1])).toContain(wireImage(a.name).dataBase64)
    expect(JSON.stringify(messages[3])).toContain(wireImage(b.name).dataBase64)
  }
  expect(load).toHaveBeenCalledTimes(2)
  const noVision = model({ load })
  await expect(noVision.model.generate(req, () => {})).rejects.toMatchObject({ code: 'IMAGE_INPUT_UNSUPPORTED' })
})

it.each([[201, 100], [21, 10 * 1024 * 1024]])('refuses to silently drop a current steer when %i images exhaust the request', async (count, bytes) => {
  const load = vi.fn(async value => wireImage(value.name))
  const { model: adapter, wires } = model({ vision: true, prepare: true, load })
  const messages = Array.from({ length: count }, (_, i) => question([
    ref({ sha256: i.toString(16).padStart(64, '0'), bytes }),
  ]))
  await expect(adapter.prepare(request(messages))).rejects.toMatchObject({ code: 'IMAGE_INPUT_UNSUPPORTED' })
  expect(load).not.toHaveBeenCalled()
  expect(wires).toHaveLength(0)
})
