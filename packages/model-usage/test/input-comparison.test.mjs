import { expect, it } from 'vitest'
import { createInputComparisonTracker, readInputComparison } from '../src/input-comparison.ts'

const scope = 'physical-scope'
const route = {
  model: 'fixture-model',
  profile: 'fixture-profile',
  protocol: 'fixture-protocol',
  fingerprint: 'fixture-route',
}
const user = (content) => ({ role: 'user', content })
const assistant = (content) => ({ role: 'assistant', content })
const request = (start, messages = [], fields = {}) => ({
  sessionId: 'fixture-session',
  inputId: 'input-' + start,
  start,
  messages,
  signal: new AbortController().signal,
  ...fields,
})
const fresh = (messages, tools = 0) => ({ version: 1, messages, tools })

it('compares an append across steps and input IDs using the latest observed coordinate', () => {
  const tracker = createInputComparisonTracker()
  const question = user('first')
  const answer = assistant('answer')
  expect(tracker.observe(scope, route, request(2, [question]))).toEqual(fresh(1))
  expect(tracker.observe(scope, route, request(2, [{ ...question }, answer], { step: 4 }))).toEqual({
    ...fresh(2),
    previous: { inputId: 'input-2', start: 2, step: 2 },
    previousMessages: 1,
    commonMessages: 1,
    instructionsChanged: false,
    toolsChanged: false,
    route: 'same',
  })
  expect(tracker.observe(scope, route, request(6, [question, answer, user('second')]))).toMatchObject({
    previous: { inputId: 'input-2', start: 2, step: 4 },
    previousMessages: 2,
    commonMessages: 2,
  })
})

it('stops at the first changed message when a branch diverges or the window slides', () => {
  const tracker = createInputComparisonTracker()
  const head = user('head')
  const tail = user('tail')
  tracker.observe(scope, route, request(1, [head, assistant('original'), tail]))
  expect(tracker.observe(scope, route, request(2, [head, assistant('fork'), tail]))).toMatchObject({
    previousMessages: 3,
    commonMessages: 1,
  })
  expect(tracker.observe(scope, route, request(3, [assistant('fork'), tail]))).toMatchObject({
    previousMessages: 3,
    commonMessages: 0,
  })
  expect(tracker.observe(scope, route, request(4, [assistant('fork')]))).toMatchObject({
    previousMessages: 2,
    commonMessages: 1,
  })
  expect(tracker.observe(scope, route, request(5, [user('fork')]))).toMatchObject({ commonMessages: 0 })
})

it('compares public instructions and ordered tool definitions independently of the message prefix', () => {
  const tracker = createInputComparisonTracker()
  const lookup = { name: 'lookup', description: 'Look up a fixture', inputSchema: { type: 'object' } }
  const check = { name: 'check', description: 'Check a fixture', inputSchema: { type: 'object' } }
  const observe = (step, instructions, tools) =>
    tracker.observe(scope, route, request(step, [user('question')], { instructions, tools }))
  observe(1, 'original', [lookup, check])
  expect(observe(2, 'different', structuredClone([lookup, check]))).toMatchObject({
    commonMessages: 1,
    instructionsChanged: true,
    toolsChanged: false,
  })
  expect(observe(3, 'different', [check, lookup])).toMatchObject({
    commonMessages: 1,
    instructionsChanged: false,
    toolsChanged: true,
  })
  expect(
    observe(4, 'different', [check, { ...lookup, inputSchema: { type: 'object', required: ['id'] } }]),
  ).toMatchObject({ commonMessages: 1, instructionsChanged: false, toolsChanged: true })
  expect(observe(5, undefined, [])).toMatchObject({ tools: 0, instructionsChanged: true, toolsChanged: true })
  expect(observe(6, '', undefined)).toMatchObject({
    tools: 0,
    instructionsChanged: false,
    toolsChanged: false,
  })
})

it('isolates physical scopes, sessions and all purposes', () => {
  const tracker = createInputComparisonTracker()
  tracker.observe(scope, route, request(1, [user('turn')]))
  expect(tracker.observe('other-scope', route, request(5))).toEqual(fresh(0))
  expect(tracker.observe(scope, route, request(5, [], { sessionId: 'other-session' }))).toEqual(fresh(0))
  for (const purpose of ['aside', 'review', 'summary']) {
    expect(tracker.observe(scope, route, request(2, [user(purpose)], { purpose }))).toEqual(fresh(1))
    expect(tracker.observe(scope, route, request(3, [user(purpose)], { purpose }))).toMatchObject({
      previous: { inputId: 'input-2', start: 2, step: 2 },
      commonMessages: 1,
    })
  }
  expect(tracker.observe(scope, route, request(2, [user('turn')]))).toMatchObject({
    previous: { inputId: 'input-1', start: 1, step: 1 },
    commonMessages: 1,
  })
})

it.each(['model', 'profile', 'protocol'])(
  'detects a different %s even when the route is unproven',
  (field) => {
    const tracker = createInputComparisonTracker()
    const opaque = { ...route, fingerprint: null }
    tracker.observe(scope, opaque, request(1))
    expect(tracker.observe(scope, opaque, request(2))).toMatchObject({ route: 'unknown' })
    expect(tracker.observe(scope, { ...opaque, [field]: 'different' }, request(3))).toMatchObject({
      route: 'changed',
    })
  },
)

it('uses fingerprints as proof and gives known route differences precedence', () => {
  const tracker = createInputComparisonTracker()
  tracker.observe(scope, {}, request(1))
  expect(tracker.observe(scope, route, request(2))).toMatchObject({ route: 'unknown' })
  expect(tracker.observe(scope, { ...route, fingerprint: 'different-route' }, request(3))).toMatchObject({
    route: 'changed',
  })
  expect(
    tracker.observe(
      scope,
      { ...route, model: 'different-model', fingerprint: 'different-route' },
      request(4),
    ),
  ).toMatchObject({ route: 'changed' })
  expect(tracker.observe(scope, { profile: null }, request(5))).toMatchObject({ route: 'changed' })
  expect(tracker.observe(scope, { fingerprint: '' }, request(6))).toMatchObject({ route: 'unknown' })
  expect(tracker.observe(scope, { fingerprint: '' }, request(7))).toMatchObject({ route: 'unknown' })
})

it('compares images by ordered public references without reading raw or native fields', () => {
  const tracker = createInputComparisonTracker()
  const ref = {
    sha256: 'a'.repeat(64),
    mediaType: 'image/png',
    bytes: 8,
    width: 1,
    height: 1,
    name: 'fixture.png',
  }
  const other = { ...ref, sha256: 'b'.repeat(64) }
  const imageMessage = { ...user('with image'), images: [ref, other], imageInputId: 'image-origin' }
  const enrichedRef = {
    ...ref,
    get dataBase64() {
      throw new Error('Unexpected raw image read')
    },
    get toJSON() {
      throw new Error('Unexpected serialization of image object')
    },
  }
  tracker.observe(scope, route, request(1, [imageMessage]))
  expect(
    tracker.observe(scope, route, request(2, [{ ...imageMessage, images: [enrichedRef, { ...other }] }])),
  ).toMatchObject({ commonMessages: 1 })
  expect(
    tracker.observe(scope, route, request(3, [{ ...imageMessage, imageDelivery: 'reference' }])),
  ).toMatchObject({ commonMessages: 0 })
  expect(
    tracker.observe(
      scope,
      route,
      request(4, [{ ...imageMessage, imageDelivery: 'reference', images: [other, ref] }]),
    ),
  ).toMatchObject({ commonMessages: 0 })
  expect(
    tracker.observe(
      scope,
      route,
      request(5, [{ ...imageMessage, imageDelivery: 'reference', images: [other, other] }]),
    ),
  ).toMatchObject({ commonMessages: 0 })
})

it('uses public tool exchanges and serializes only the observation fields', () => {
  const tracker = createInputComparisonTracker()
  const call = {
    id: 'fixture-call-id',
    name: 'fixture-tool-name',
    argumentsJson: '{"value":"fixture-argument"}',
  }
  const result = { role: 'tool', content: 'fixture-tool-output', callId: call.id }
  const messages = [user('fixture-prompt'), { ...assistant('fixture-reply'), toolCalls: [call] }, result]
  const fields = {
    instructions: 'fixture-system-instructions',
    tools: [
      { name: call.name, description: 'fixture-description', inputSchema: { title: 'fixture-schema' } },
    ],
    get continuation() {
      throw new Error('Unexpected provider continuation read')
    },
    get nativeBody() {
      throw new Error('Unexpected provider body read')
    },
  }
  const selected = request(1, messages)
  Object.defineProperties(selected, Object.getOwnPropertyDescriptors(fields))
  expect(tracker.observe(scope, route, selected)).toEqual(fresh(3, 1))
  const changed = [messages[0], messages[1], { ...result, isError: true, errorCode: 'fixture-error-code' }]
  const next = request(2, changed)
  Object.defineProperties(next, Object.getOwnPropertyDescriptors(fields))
  const observation = tracker.observe(scope, route, next)
  expect(JSON.parse(JSON.stringify(observation))).toEqual({
    ...fresh(3, 1),
    previous: { inputId: 'input-1', start: 1, step: 1 },
    previousMessages: 3,
    commonMessages: 2,
    instructionsChanged: false,
    toolsChanged: false,
    route: 'same',
  })
  const differentCall = { ...call, argumentsJson: '{"value":"different"}' }
  const third = request(3, [messages[0], { ...messages[1], toolCalls: [differentCall] }, changed[2]])
  Object.defineProperties(third, Object.getOwnPropertyDescriptors(fields))
  expect(tracker.observe(scope, route, third)).toMatchObject({ commonMessages: 1 })
})

it('keeps the latest baseline when a request is stale, repeated, or mutated after dispatch', () => {
  const tracker = createInputComparisonTracker()
  const message = user('selected')
  tracker.observe(scope, route, request(2, [message], { step: 5 }))
  message.content = 'mutated'
  expect(tracker.observe(scope, route, request(1, [message]))).toEqual(fresh(1))
  expect(tracker.observe(scope, route, request(2, [message], { step: 5 }))).toEqual(fresh(1))
  expect(tracker.observe(scope, route, request(6, [user('selected')]))).toMatchObject({
    previous: { inputId: 'input-2', start: 2, step: 5 },
    commonMessages: 1,
  })
})

it('evicts the least recently compared series under a small memory limit', () => {
  const tracker = createInputComparisonTracker({ maxSeries: 2 })
  tracker.observe('a', route, request(1))
  tracker.observe('b', route, request(1))
  expect(tracker.observe('a', route, request(2))).toHaveProperty('previous')
  tracker.observe('c', route, request(1))
  expect(tracker.observe('a', route, request(3))).toHaveProperty('previous')
  expect(tracker.observe('b', route, request(2))).toEqual(fresh(0))

  const countsOnly = createInputComparisonTracker({ maxSeries: 0 })
  expect(countsOnly.observe(scope, route, request(1))).toEqual(fresh(0))
  expect(countsOnly.observe(scope, route, request(2))).toEqual(fresh(0))
})

it('ignores malformed inputs without losing the last valid snapshot', () => {
  const tracker = createInputComparisonTracker()
  tracker.observe(scope, route, request(2, [user('valid')]))
  for (const invalid of [
    undefined,
    request(3, undefined, { messages: null }),
    request(3, [{ role: 'provider-native', content: 'fixture' }]),
    request(3, [user(3)]),
    request(3, [], { purpose: null }),
    request(3, [], { step: null }),
    request(3, [], { step: 2 }),
    request(3, [], { format: 'ih-neo/model', version: 0 }),
  ])
    expect(tracker.observe(scope, route, invalid)).toBeUndefined()
  expect(tracker.observe(scope, route, request(4, [user('valid')]))).toMatchObject({
    previous: { inputId: 'input-2', start: 2, step: 2 },
    commonMessages: 1,
  })
})

const comparison = {
  ...fresh(1),
  previous: { inputId: 'previous-input', start: 3, step: 4 },
  previousMessages: 2,
  commonMessages: 1,
  instructionsChanged: false,
  toolsChanged: true,
  route: 'unknown',
}

it('decodes version 1 observations and discards extras from both levels', () => {
  expect(readInputComparison(JSON.parse(JSON.stringify(fresh(0))))).toEqual(fresh(0))
  expect(
    readInputComparison({
      ...comparison,
      native: 'fixture-native',
      previous: { ...comparison.previous, privateField: 'fixture-private-field' },
    }),
  ).toEqual(comparison)
  expect(readInputComparison({ ...fresh(2), extra: 'fixture-extra' })).toEqual(fresh(2))
})

it('rejects absent, old, malformed and inconsistent observations without throwing', () => {
  const revoked = Proxy.revocable({}, {})
  revoked.revoke()
  for (const invalid of [
    undefined,
    null,
    [fresh(1)],
    { messages: 1, tools: 0 },
    { ...comparison, version: 0 },
    { ...comparison, version: 2 },
    { ...comparison, messages: -1 },
    { ...comparison, tools: Number.MAX_SAFE_INTEGER + 1 },
    { ...comparison, previousMessages: 0 },
    { ...comparison, commonMessages: 2 },
    { ...comparison, commonMessages: 0.5 },
    { ...comparison, instructionsChanged: 0 },
    { ...comparison, toolsChanged: undefined },
    { ...comparison, route: 'hit' },
    { ...comparison, previous: undefined },
    { ...comparison, previous: { inputId: '', start: 3, step: 4 } },
    { ...comparison, previous: { inputId: 'old', start: 0, step: 0 } },
    { ...comparison, previous: { inputId: 'old', start: 3, step: 2 } },
    { ...fresh(1), previous: comparison.previous },
    { ...fresh(1), route: 'same' },
    {
      get version() {
        throw new Error('fixture getter')
      },
    },
    revoked.proxy,
  ])
    expect(readInputComparison(invalid)).toBeUndefined()
})
