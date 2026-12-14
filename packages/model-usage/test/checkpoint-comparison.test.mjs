import { expect, it } from 'vitest'
import {
  compareInputBaselines,
  prepareInputBaseline,
  readInputBaseline,
  readInputComparison,
} from '../src/index.ts'

const key = new Uint8Array(32).fill(7)
const namespace = 'synthetic-namespace'
const route = {
  model: 'synthetic-model',
  profile: null,
  protocol: 'synthetic-protocol',
  fingerprint: 'synthetic-route',
}
const user = (content) => ({ role: 'user', content })
const assistant = (content) => ({ role: 'assistant', content })
const request = (start, messages = [], fields = {}) => ({
  inputId: 'synthetic-' + start,
  sessionId: 'synthetic-session',
  start,
  messages,
  signal: new AbortController().signal,
  ...fields,
})
const materialize = (selected, selectedRoute = route) =>
  prepareInputBaseline(selectedRoute, selected).materialize(key, namespace)
const compare = (previous, current, purpose = 'turn') => compareInputBaselines(previous, current, purpose)
const counts = (state, messages = 0, tools = 0) => ({ version: 1, messages, tools, checkpoint: { state } })

it('pins the v1 encoding and round-trips it from JSON', () => {
  const selected = request(1, [user('vector question'), assistant('vector answer')], {
    instructions: 'vector rule',
  })
  const baseline = materialize(selected)
  const serialized = JSON.parse(JSON.stringify(baseline))
  expect(serialized).toEqual({
    version: 1,
    coordinate: { inputId: 'synthetic-1', start: 1, step: 1 },
    messageCount: 2,
    toolCount: 0,
    seriesTag: 'KsZTiPR9+Op9X8AMqJYD+ksYCph8Sef8E7+pCBZBeHo=',
    digests: {
      messages: 'sTcNoNKP6hAsfqMB3CaTHANE+8AZDfjpAwlJ9ERo839I7Y8pMkgJmiJm3lugtpInrns6ihc9x0HK+h2Kyh9XYw==',
      instructions: 'I1nwdfpuTSALzKuJtbbchVlK0E7A6Tv8RX22+e/OAs4=',
      tools: 'JoRBzE/zsLTBmNkPvQ1TF8pxSk6jBpVzh+TgN4mReP0=',
      route: {
        model: 'BcLkIlmE+CiIhcxgX0S0gvs2Z5zvVVio2YNryME0WSs=',
        profile: 'ObnQbcCmKEPScH0PZ3X7ypbQ+ESqvZitlwkjhgQ8VgU=',
        protocol: 'AUIkPDV2QYVZ8hxyK5HCbEF5fHxhTizdg3C39hn1aOE=',
        fingerprint: 'BZmgjnABpIrHXFzdaOyoenCS4nrU5hGSsiIX9vFjB1w=',
      },
    },
  })
  expect(readInputBaseline(serialized)).toEqual(baseline)
  expect(compare(undefined, baseline)).toEqual({ comparison: counts('first', 2), advance: true })
  expect(compare(readInputBaseline(serialized), materialize({ ...selected, step: 2 }))).toEqual({
    comparison: {
      ...counts('continued', 2),
      previous: baseline.coordinate,
      previousMessages: 2,
      commonMessages: 2,
      instructionsChanged: false,
      toolsChanged: false,
      route: 'same',
    },
    advance: true,
  })
})

it('captures detached public data at dispatch and ignores native payloads', () => {
  const image = {
    sha256: 'a'.repeat(64),
    mediaType: 'image/png',
    bytes: 15,
    width: 2,
    height: 3,
    name: 'synthetic-filename.png',
  }
  const call = { id: 'synthetic-call', name: 'synthetic-tool', argumentsJson: '{"fixture":"argument"}' }
  const messages = [
    { ...user('synthetic prompt'), source: 'synthetic source', images: [image], imageInputId: 'asset-1' },
    { ...assistant('synthetic answer'), toolCalls: [call] },
    { role: 'tool', content: 'synthetic result', callId: call.id, isError: true, errorCode: 'fixture-error' },
  ]
  const tool = {
    name: call.name,
    description: 'synthetic description',
    inputSchema: { title: 'fixture schema' },
  }
  const selected = request(3, messages, { instructions: 'synthetic instructions', tools: [tool] })
  const fixedRoute = { ...route, profile: 'synthetic-profile' }
  const expected = materialize(selected, fixedRoute)
  const ignored = () => {
    throw new Error('unexpected native read')
  }
  Object.defineProperty(image, 'dataBase64', { get: ignored })
  Object.defineProperty(selected, 'continuation', { get: ignored })
  Object.defineProperty(selected, 'nativeBody', { get: ignored })
  const dispatch = prepareInputBaseline(fixedRoute, selected)
  expect(dispatch).toMatchObject({
    coordinate: { inputId: 'synthetic-3', start: 3, step: 3 },
    sessionId: selected.sessionId,
    purpose: 'turn',
    messages: 3,
    tools: 1,
  })

  selected.inputId = 'mutated input'
  selected.sessionId = 'mutated session'
  selected.step = 12
  selected.instructions = 'mutated instructions'
  messages[0].content = 'mutated content'
  image.name = 'mutated image'
  call.argumentsJson = '{}'
  tool.inputSchema.title = 'mutated schema'
  fixedRoute.profile = 'mutated route'
  expect(dispatch.materialize(key, namespace)).toEqual(expected)
  const json = JSON.stringify(expected)
  for (const raw of [
    'synthetic-session',
    'synthetic prompt',
    'synthetic answer',
    'synthetic result',
    'synthetic source',
    'synthetic instructions',
    'synthetic-call',
    'synthetic-tool',
    'argument',
    'synthetic description',
    'fixture schema',
    'fixture-error',
    'asset-1',
    'synthetic-filename.png',
    'a'.repeat(64),
    'image/png',
    'synthetic-model',
    'synthetic-protocol',
    'synthetic-route',
    'synthetic-profile',
    namespace,
  ])
    expect(json).not.toContain(raw)
})

it('separates every digest across keys, namespaces, sessions and purposes', () => {
  const messages = [user('shared prompt'), assistant('shared answer')]
  const prepare = (fields) => prepareInputBaseline(route, request(2, messages, fields))
  const previous = materialize(request(1, messages))
  const originalDispatch = prepare()
  const shortKey = Uint8Array.of(7)
  const trailingZeroKey = Uint8Array.of(7, 0)
  const routeDigests = Object.values(previous.digests.route)
  const messageDigests = (baseline) =>
    Buffer.from(baseline.digests.messages, 'base64').toString('hex').match(/.{64}/g)
  const previousMessages = messageDigests(previous)
  for (const unrelated of [
    originalDispatch.materialize(new Uint8Array(32).fill(8), namespace),
    originalDispatch.materialize(key, 'other namespace'),
    prepare({ sessionId: 'other session' }).materialize(key, namespace),
    ...['aside', 'review', 'summary'].map((purpose) => prepare({ purpose }).materialize(key, namespace)),
  ]) {
    expect(unrelated.seriesTag).not.toEqual(previous.seriesTag)
    expect(messageDigests(unrelated).some((digest) => previousMessages.includes(digest))).toBe(false)
    expect(unrelated.digests.instructions).not.toEqual(previous.digests.instructions)
    expect(unrelated.digests.tools).not.toEqual(previous.digests.tools)
    expect(Object.values(unrelated.digests.route).some((digest) => routeDigests.includes(digest))).toBe(false)
    expect(compare(previous, unrelated)).toEqual({ comparison: counts('unconfirmed', 2), advance: false })
  }
  expect(originalDispatch.materialize(shortKey, namespace).seriesTag).not.toEqual(
    originalDispatch.materialize(trailingZeroKey, namespace).seriesTag,
  )
  expect(() => originalDispatch.materialize(new Uint8Array(), namespace)).toThrow(TypeError)
})

it('keeps the newer turn baseline across duplicate and out-of-order coordinates', () => {
  const baseline = materialize(request(6, [], { step: 8 }))
  for (const stale of [
    request(6, [], { step: 8 }),
    request(6, [], { inputId: 'different-id', step: 8 }),
    request(7),
    request(5, [], { step: 9 }),
  ])
    expect(compare(baseline, materialize(stale))).toEqual({
      comparison: counts('out-of-order'),
      advance: false,
    })
  expect(compare(baseline, materialize(request(9)))).toMatchObject({
    comparison: { checkpoint: { state: 'continued' }, previous: baseline.coordinate },
    advance: true,
  })
  for (const purpose of ['aside', 'review', 'summary']) {
    const before = materialize(request(6, [], { purpose, step: 8 }))
    expect(compare(before, materialize(request(6, [], { purpose, step: 7 })), purpose).advance).toBe(false)
    expect(compare(before, materialize(request(5, [], { purpose })), purpose).advance).toBe(true)
  }
})

it('reports long ordered prefixes in compact baselines', () => {
  const messages = Array.from({ length: 4097 }, (_, index) => user('message ' + index))
  const before = materialize(request(1, messages))
  const packed = before.digests.messages
  expect(Buffer.from(packed, 'base64').length).toBe(32 * messages.length)
  expect(packed.length).toBe(4 * Math.ceil((32 * messages.length) / 3))
  const roundTrip = readInputBaseline(JSON.parse(JSON.stringify(before)))
  for (const [next, commonMessages] of [
    [[...messages, assistant('tail')], messages.length],
    [messages.slice(0, -1), messages.length - 1],
    [[...messages.slice(0, -1), assistant(messages.at(-1).content)], messages.length - 1],
    [[messages[1], messages[0], ...messages.slice(2)], 0],
  ])
    expect(compare(roundTrip, materialize(request(2, next))).comparison).toMatchObject({ commonMessages })
})

it('compares instructions, schema and tool order, and known route fields independently', () => {
  const first = {
    name: 'first',
    description: 'first tool',
    inputSchema: { type: 'object', title: 'fixture' },
  }
  const second = { name: 'second', description: 'second tool', inputSchema: { type: 'object' } }
  const messages = [user('same question')]
  const before = materialize(
    request(1, messages, { instructions: 'first instruction', tools: [first, second] }),
  )
  const compareWith = (fields, selectedRoute = route) =>
    compare(
      before,
      materialize(
        request(2, messages, {
          instructions: 'first instruction',
          tools: [first, second],
          ...fields,
        }),
        selectedRoute,
      ),
    ).comparison
  expect(compareWith({})).toMatchObject({
    commonMessages: 1,
    instructionsChanged: false,
    toolsChanged: false,
    route: 'same',
  })
  expect(compareWith({ instructions: '' })).toMatchObject({
    commonMessages: 1,
    instructionsChanged: true,
    toolsChanged: false,
  })
  expect(compareWith({ tools: [second, first] })).toMatchObject({ commonMessages: 1, toolsChanged: true })
  expect(
    compareWith({ tools: [{ ...first, inputSchema: { title: 'fixture', type: 'object' } }, second] }),
  ).toMatchObject({ commonMessages: 1, toolsChanged: true })
  for (const field of Object.keys(route))
    expect(compareWith({}, { ...route, [field]: 'changed' })).toMatchObject({
      commonMessages: 1,
      route: 'changed',
    })
  expect(compareWith({}, { ...route, fingerprint: undefined })).toMatchObject({ route: 'unknown' })
})

it('includes public image metadata, ordered assistant tool calls, and tool-result details', () => {
  const png = {
    sha256: 'a'.repeat(64),
    mediaType: 'image/png',
    bytes: 10,
    width: 2,
    height: 3,
    name: 'a.png',
  }
  const other = { ...png, sha256: 'b'.repeat(64) }
  const call = { id: 'call-1', name: 'fixture', argumentsJson: '{"first":1,"second":2}' }
  const secondCall = { ...call, id: 'call-2' }
  const question = { ...user('fixture'), images: [png, other], imageInputId: 'origin' }
  const answer = { ...assistant('fixture'), toolCalls: [call, secondCall] }
  const result = { role: 'tool', content: 'failed', callId: call.id, isError: true, errorCode: 'bad-value' }
  const before = materialize(request(1, [question, answer, result]))
  for (const [messages, commonMessages] of [
    [[question, answer, { ...result, callId: secondCall.id }], 2],
    [[question, answer, { ...result, errorCode: 'different' }], 2],
    [[question, answer, { ...result, isError: undefined }], 2],
    [[question, { ...answer, toolCalls: [secondCall, call] }, result], 1],
    [
      [
        question,
        { ...answer, toolCalls: [{ ...call, argumentsJson: '{"second":2,"first":1}' }, secondCall] },
        result,
      ],
      1,
    ],
    [[{ ...question, images: [other, png] }, answer, result], 0],
    [[{ ...question, images: [{ ...png, name: 'renamed.png' }, other] }, answer, result], 0],
    [[{ ...question, imageDelivery: 'reference' }, answer, result], 0],
    [[{ ...question, imageInputId: 'different origin' }, answer, result], 0],
  ])
    expect(compare(before, materialize(request(2, messages))).comparison).toMatchObject({ commonMessages })
})

it('rejects invalid projections and malformed baseline JSON', () => {
  for (const invalid of [
    null,
    request(0),
    request(2, [], { step: 1 }),
    request(2, [], { purpose: 'unknown' }),
    request(2, [], { sessionId: '' }),
    request(2, [], { version: 0, format: 'ih-neo/model' }),
    request(2, [user(123)]),
    request(2, [{ ...user('image'), images: [{ sha256: 'invalid' }] }]),
    request(2, [], { tools: [{ name: 'fixture', description: 'fixture', inputSchema: { bad: undefined } }] }),
  ])
    expect(prepareInputBaseline(route, invalid)).toBeUndefined()
  expect(prepareInputBaseline({ model: 123 }, request(2))).toBeUndefined()

  const baseline = materialize(request(1, [user('message')]))
  const wrongPaddingBits = 'A'.repeat(42) + 'B='
  for (const invalid of [
    null,
    [],
    JSON.stringify(baseline),
    { ...baseline, version: 2 },
    { ...baseline, sessionId: 'unexpected' },
    { ...baseline, coordinate: { ...baseline.coordinate, step: 0 } },
    { ...baseline, coordinate: { ...baseline.coordinate, extra: 1 } },
    { ...baseline, messageCount: 2 },
    { ...baseline, messageCount: Number.MAX_SAFE_INTEGER },
    { ...baseline, toolCount: -1 },
    { ...baseline, seriesTag: wrongPaddingBits },
    { ...baseline, seriesTag: 'a'.repeat(64) },
    { ...baseline, digests: { ...baseline.digests, messages: baseline.digests.messages.slice(0, -1) } },
    { ...baseline, digests: { ...baseline.digests, tools: baseline.digests.tools + '\n' } },
    { ...baseline, digests: { ...baseline.digests, instructions: new Uint8Array(32) } },
    { ...baseline, digests: { ...baseline.digests, route: { ...baseline.digests.route, model: '' } } },
    {
      ...baseline,
      get version() {
        throw new Error('unexpected getter')
      },
    },
  ])
    expect(readInputBaseline(invalid)).toBeUndefined()
})

it('decodes only checkpoint metadata consistent with the observation shape', () => {
  const first = counts('first')
  const continued = compare(materialize(request(1)), materialize(request(2))).comparison
  for (const valid of [
    first,
    counts('unconfirmed'),
    counts('out-of-order'),
    counts('unavailable'),
    continued,
    { ...continued, checkpoint: { state: 'restored', elapsedMs: 0 } },
    { ...continued, checkpoint: { state: 'continued', elapsedMs: Number.MAX_SAFE_INTEGER } },
  ])
    expect(readInputComparison(JSON.parse(JSON.stringify(valid)))).toEqual(valid)

  for (const invalid of [
    { ...first, checkpoint: undefined },
    { ...first, checkpoint: null },
    { ...first, checkpoint: { state: 'future' } },
    { ...first, checkpoint: { state: 'continued' } },
    { ...first, checkpoint: { state: 'restored', elapsedMs: 12 } },
    { ...first, checkpoint: { state: 'unavailable', elapsedMs: 0 } },
    { ...first, checkpoint: { state: 'out-of-order', previous: continued.previous } },
    { ...continued, checkpoint: { state: 'unconfirmed' } },
    ...[-1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1, '12', null, undefined].map((elapsedMs) => ({
      ...continued,
      checkpoint: { state: 'restored', elapsedMs },
    })),
  ])
    expect(readInputComparison(invalid)).toBeUndefined()
})
