import { expect, it, vi } from 'vitest'
import { createTelemetryReport } from '@ih-neo/telemetry'

it('exports only fixed fields even for plausible IDs, valid-looking producer codes and extra payloads', () => {
  const report = createTelemetryReport()
  const secret = 'SYNTHETIC_PRIVATE_TOKEN'
  const payload = {
    sessionId: secret, inputId: secret, text: secret, answer: secret, content: secret,
    images: [{ name: secret }], modelContext: secret, binding: { model: secret },
    message: secret, stack: secret, cause: secret, apiKey: secret, path: secret, filename: secret,
  }
  const records = [
    { type: 'input/admitted', ...payload },
    { type: 'turn/start', ...payload },
    {
      type: 'tool/request', ...payload, start: 2,
      calls: [{ id: secret, name: secret, argumentsJson: secret }],
    },
    {
      type: 'tool/result', ...payload, start: 2, request: 3, callId: secret,
      errorCode: secret,
    },
    { type: 'turn/failed', ...payload, start: 2, code: secret },
  ]
  const lines = records.map((fact, i) => report.event({ revision: i + 1, fact, anchor: secret }))
  lines.push(
    report.event({ type: 'fault', error: { ...payload, component: secret, code: secret } }),
    report.event({ type: 'model/activity', phase: secret, ...payload }),
    report.job({
      ...payload, id: secret, status: 'failed', kind: secret, result: payload, liveOutput: secret,
      code: secret, title: secret, runId: secret, stopRequested: secret,
    }),
    report.diagnostics({
      ...payload, observer: 'live', active: 'started', hold: secret, modelStage: secret, fault: secret,
      queuedCount: secret, queueDormant: secret, composer: secret, draftReceipt: secret,
    }),
    JSON.stringify(report.summary()) + '\n',
  )
  expect(lines.join('')).not.toContain(secret)
  expect(lines.slice(0, -1).map((line) => JSON.parse(line))).toEqual([
    { type: 'input/admitted' },
    { type: 'turn/start', turn: 1 },
    { type: 'tool/request', turn: 1, calls: 1 },
    { type: 'tool/result', turn: 1, outcome: 'error' },
    { type: 'turn/failed', turn: 1, fault: 'unknown' },
    { type: 'fault', fault: 'unknown' },
    { type: 'model/activity', turn: null, phase: 'unknown' },
    { type: 'job', status: 'failed', stopRequested: null },
    {
      type: 'diagnostics', observer: 'live', active: 'started', queuedCount: null, queueDormant: null,
      hold: 'unknown', modelStage: 'unknown', fault: 'unknown',
    },
  ])
  for (const type of ['assistant/chunk', 'aside/preview', 'tool/notice', 'model/usage', secret]) {
    expect(report.event({ type, ...payload })).toBeUndefined()
  }
})

it('never invokes getters, iterators, input serializers or proxy traps, including on allowed fields', () => {
  const report = createTelemetryReport()
  const trap = vi.fn(() => { throw Error('synthetic private failure') })
  const proxy = new Proxy([], { get: trap, getOwnPropertyDescriptor: trap, ownKeys: trap })
  const calls = [proxy]
  calls[Symbol.iterator] = trap
  Object.defineProperty(calls, '0', { get: trap })
  const bad = Object.defineProperties({ toJSON: trap, toString: trap, valueOf: trap }, {
    active: { get: trap }, queuedCount: { get: trap }, hold: { get: trap }, status: { get: trap },
    content: { get: trap }, errorCode: { get: trap }, answer: { get: trap }, code: { get: trap },
  })
  expect(report.event(proxy)).toBeUndefined()
  expect(report.event({ type: 'assistant/chunk', get text() { return trap() } })).toBeUndefined()
  expect(report.event({ type: 'fault', error: proxy })).toBe('{"type":"fault","fault":"unknown"}\n')
  expect(JSON.parse(report.job(bad)).status).toBe('unknown')
  expect(JSON.parse(report.diagnostics(Object.assign(bad, { observer: 'live' })))).toMatchObject({
    active: 'unknown', hold: 'unknown', queuedCount: null,
  })
  report.event({ revision: 1, fact: { type: 'turn/start' } })
  expect(JSON.parse(report.event({
    revision: 2, fact: { type: 'tool/request', start: 1, calls, toJSON: trap },
  })).calls).toBe(1)
  expect(JSON.parse(report.event({
    revision: 3, fact: Object.assign(bad, { type: 'tool/result', start: 1, request: 2 }),
  })).outcome).toBe('unknown')
  expect(JSON.parse(report.event({
    revision: 4, fact: { type: 'tool/request', start: 1, calls: proxy },
  })).calls).toBeNull()
  expect(report.summary().tools).toMatchObject({ calls: null, withoutResult: null })
  expect(trap).not.toHaveBeenCalled()
})

it('rejects inherited evidence, coercions, and near matches without creating arbitrary counter keys', () => {
  const report = createTelemetryReport()
  const inherited = Object.create({ observer: 'live', active: 'started', modelStage: 'quiet', queuedCount: 1 })
  expect(JSON.parse(report.diagnostics(inherited))).toMatchObject({
    observer: 'unknown', active: 'unknown', modelStage: 'unknown', queuedCount: null,
  })
  const invalid = ['__proto__', 'constructor', 'toJSON', 'failed\n', ['failed'], new String('failed')]
  for (const status of invalid) report.job({ status })
  expect(report.summary().jobs.statuses).toEqual({ unknown: invalid.length })
  expect(JSON.parse(report.job({ status: 'unconfirmed', lastObservedStatus: 'output.log' })))
    .toMatchObject({ status: 'unconfirmed', lastObservedStatus: 'unknown' })
  const offline = { observer: 'unavailable', active: 'started', hold: 'approval', fault: 'journal' }
  expect(JSON.parse(report.diagnostics(offline))).toMatchObject({
    active: 'unknown', hold: 'unknown', fault: 'journal',
  })
  expect(() => { report.summary().jobs.statuses.unknown = 0 }).toThrow()
  expect(report.summary().jobs.statuses.unknown).toBe(invalid.length)
})
