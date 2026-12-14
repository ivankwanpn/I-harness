import { expect, it } from 'vitest'
import { workspaceInputMeter, messageSections, turnInputDetails } from '../src/input-meter.mjs'
import { modelInputParts } from '@ih-neo/contracts'
const birth = 'b'.repeat(64),
  route = { profile: 'local', model: 'fixture', protocol: 'chat', fingerprint: 'a'.repeat(64) }
const sizes = (v = 20) => ({
  coverage: 'complete',
  bodyBytes: 680,
  estimatedInputTokens: v + 10,
  components: Object.fromEntries(
    modelInputParts.map((k) => [k, k === 'visibleText' ? v : k === 'system' ? 10 : 0]),
  ),
})
const req = (step, extra = {}) => ({
  sessionId: 's',
  inputId: 'a',
  start: 2,
  step,
  signal: new AbortController().signal,
  historyMessageCount: 1,
  messages: [
    { role: 'assistant', content: '歷史🙂' },
    { role: 'user', content: 'new' },
  ],
  ...extra,
})
const received = (step, inputs = 120) => ({
  version: 1,
  model: 'fixture',
  profile: 'local',
  protocol: 'chat',
  inputId: 'a',
  sessionId: 's',
  start: 2,
  step,
  purpose: 'turn',
  outcome: 'end',
  attempts: [
    { inputTokenSemantics: 'includes-cache', inputTokens: inputs, cacheReadTokens: 80, outputTokens: 12 },
  ],
})
const extended = {
  version: 1,
  previous: { inputId: 'a', start: 2, step: 2 },
  previousMessages: 2,
  commonMessages: 2,
  messages: 3,
  tools: 0,
  instructionsChanged: false,
  toolsChanged: false,
  route: 'same',
}
function host() {
  const meter = workspaceInputMeter(),
    seen = []
  const tap = (step, measurement, comparison, extra = {}, selected = route) =>
    meter.tap(
      { comparison },
      {
        birth,
        route: selected,
        request: req(step, extra),
        measurement,
        deliver: (phase, coord, d) => seen.push({ phase, coord, d: structuredClone(d) }),
      },
    )
  return { meter, seen, tap }
}
it('records the selected section evidence before issue and reports a signed estimate error only after confirmed usage', () => {
  const { tap, seen } = host(),
    t = tap(2, sizes(), undefined)
  expect(seen[0].phase).toBe('selected')
  expect(seen[0].d.messageSections.history.jsonBytes).toBe(
    Buffer.byteLength(JSON.stringify([req(2).messages[0]])),
  )
  expect(seen[0].d.reportedTotals).toBeUndefined()
  t.confirm(received(2))
  expect(seen.at(-1).d).toMatchObject({
    attempts: 1,
    comparison: { estimated: 30, reported: 120, errorTokens: -90 },
    reportedTotals: { input: 120, cacheRead: 80, cacheMiss: 40, output: 12 },
  })
  const t2 = tap(3, sizes(24), extended)
  expect(seen.at(-1).d.projection).toMatchObject({
    estimatedInputTokens: 124,
    deltaTokens: 4,
    available: 'before-dispatch',
    prefix: 'append-only',
  })
  t2.confirm({ ...received(3, 124), inputComparison: extended })
  expect(JSON.stringify(seen)).not.toContain('歷史')
  expect(JSON.stringify(seen)).not.toContain('a'.repeat(64))
})
it.each([
  'retry',
  'failed',
  'changed-tools',
  'changed-route',
  'partial',
  'image',
  'opaque',
  'mismatched-coordinate',
])('withholds a calibrated forecast for %s', (tag) => {
  const { tap, seen } = host(),
    old = tap(2, sizes(), undefined)
  let prior = received(2)
  if (tag === 'retry') prior = { ...prior, attempts: [...prior.attempts, ...prior.attempts] }
  if (tag === 'failed') prior = { ...prior, outcome: 'failed' }
  old.confirm(prior)
  const t = tap(
    3,
    tag === 'partial' ? { ...sizes(), coverage: 'incomplete' } : sizes(24),
    {
      ...extended,
      ...(tag === 'changed-tools' && { toolsChanged: true }),
      ...(tag === 'mismatched-coordinate' && { previous: { ...extended.previous, step: 5 } }),
    },
    tag === 'image'
      ? { messages: [{ role: 'user', content: 'q', images: [{ bytes: 6 }] }] }
      : tag === 'opaque'
        ? { continuation: {} }
        : {},
    tag === 'changed-route' ? { ...route, fingerprint: 'e'.repeat(64) } : route,
  )
  expect(seen.at(-1).d.projection).toBeUndefined()
  t.abandon()
  expect(seen.at(-1).d.unconfirmed).toBe(true)
})
it('does not present a delayed comparison as a prediction observed before dispatch', () => {
  const { tap, seen } = host()
  tap(2, sizes(), undefined).confirm(received(2))
  const next = tap(3, sizes(24), Promise.resolve(extended))
  expect(seen.at(-1).d.projection).toBeUndefined()
  next.confirm({ ...received(3, 124), inputComparison: extended })
  expect(seen.at(-1).d.projection.available).toBe('with-receipt')
})
it('does not invent the history boundary or expose request strings in an unconfirmed record', () => {
  expect(messageSections({ messages: req(2).messages, historyMessageCount: 6 })).toBeUndefined()
  const store = turnInputDetails(() => {})
  store.deliver('selected', ['a', 2, 2], { x: 1 })
  expect(store.take(req(3))).toBeUndefined()
  expect(store.take(req(2))).toEqual({ x: 1 })
  expect(store.take(req(2))).toBeUndefined()
})
