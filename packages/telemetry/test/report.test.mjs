import { describe, expect, it } from 'vitest'
import { createTelemetryReport } from '@ih-neo/telemetry'

function commit(revision, type, fields = {}) {
  return { revision, fact: { type, inputId: 'one', ...fields } }
}

const admission = commit(1, 'input/admitted', { text: 'synthetic prompt', approval: 'ask-all' })
const start = commit(2, 'turn/start')
const request = commit(3, 'tool/request', {
  start: 2,
  text: 'synthetic model text',
  calls: [{ id: 'first', name: 'test_tool', argumentsJson: '{}' }],
})
const call = { start: 2, request: 3, callId: 'first' }
const result = commit(5, 'tool/result', { ...call, content: 'synthetic output' })
const end = commit(6, 'turn/end', { start: 2, answer: 'synthetic answer' })

function parse(line) {
  expect(line.endsWith('\n')).toBe(true)
  const row = JSON.parse(line)
  expect(line).toBe(JSON.stringify(row) + '\n')
  return row
}

describe('one local report', () => {
  it('projects an ordered history and overlapping commit notices with stable local turn numbers', () => {
    const records = [
      admission, start, request,
      commit(4, 'tool/approval', { ...call, decision: 'allow' }),
      result, end,
      commit(7, 'input/admitted', { inputId: 'two', text: 'another prompt' }),
      commit(8, 'turn/start', { inputId: 'two' }),
      commit(9, 'turn/failed', { inputId: 'two', start: 8, code: 'MODEL_FAILED' }),
    ]
    const report = createTelemetryReport()
    const lines = []
    for (const record of records) {
      lines.push(report.event({ type: 'committed', record }))
      expect(report.event(record)).toBeUndefined()
    }
    expect(lines.map(parse)).toEqual([
      { type: 'input/admitted' },
      { type: 'turn/start', turn: 1 },
      { type: 'tool/request', turn: 1, calls: 1 },
      { type: 'tool/approval', turn: 1, decision: 'allow' },
      { type: 'tool/result', turn: 1, outcome: 'returned' },
      { type: 'turn/end', turn: 1 },
      { type: 'input/admitted' },
      { type: 'turn/start', turn: 2 },
      { type: 'turn/failed', turn: 2, fault: 'model' },
    ])
    expect(report.summary()).toMatchObject({
      schema: 1, type: 'summary', history: 'prefix',
      inputs: { admitted: 2, cancelled: 0 },
      turns: { started: 2, completed: 1, failed: 1, withoutEnd: 0, failures: { model: 1 } },
      tools: { requests: 1, calls: 1, results: 1, withoutResult: 0, outcomes: { returned: 1 } },
    })
    const reopened = createTelemetryReport()
    expect(records.map(reopened.event)).toEqual(lines)
    expect(reopened.summary()).toEqual(report.summary())
  })

  it('keeps denial receipts separate from turn failures and counts every call in a batch', () => {
    const report = createTelemetryReport()
    const calls = [...request.fact.calls, { id: 'second', name: 'other', argumentsJson: '{}' }]
    const second = { ...call, callId: 'second' }
    const records = [
      admission, start, commit(3, 'tool/request', { start: 2, text: '', calls }),
      commit(4, 'tool/approval', { ...call, decision: 'deny' }),
      commit(5, 'tool/result', { ...call, errorCode: 'TOOL_APPROVAL_DENIED', content: 'declined' }),
      commit(6, 'tool/approval', { ...second, decision: 'allow' }),
      commit(7, 'tool/result', { ...second, errorCode: 'TOOL_TIMEOUT', content: 'expired' }),
      commit(8, 'turn/end', { start: 2, answer: 'response' }),
    ]
    for (const record of records) report.event(record)
    expect(report.summary().turns).toMatchObject({ completed: 1, failed: 0 })
    expect(report.summary().tools).toEqual({
      requests: 1, calls: 2, results: 2, withoutResult: 0,
      decisions: { deny: 1, allow: 1 }, outcomes: { denied: 1, timeout: 1 },
    })
  })

  it('distinguishes queue cancellation, a stop, and interruption after a cold reopen', () => {
    const report = createTelemetryReport()
    for (const record of [
      admission, start, request,
      commit(4, 'input/admitted', { inputId: 'queued', text: 'later' }),
      commit(5, 'input/cancelled', { inputId: 'queued' }),
    ]) report.event(record)
    const pending = report.summary()
    expect(pending.turns.withoutEnd).toBe(1)
    expect(pending.tools.withoutResult).toBe(1)
    expect(pending.diagnostics).toMatchObject({ active: 'unknown', hold: 'unknown', queuedCount: null })
    expect(parse(report.diagnostics({
      schema: 1, observer: 'journal-only', active: 'tool-result-pending', queuedCount: 0,
      modelStage: 'receiving',
    }))).toMatchObject({ active: 'tool-result-pending', hold: 'unknown', modelStage: 'unknown' })
    report.event(commit(6, 'turn/interrupted', { start: 2 }))
    report.event(commit(7, 'input/admitted', { inputId: 'next', text: 'next' }))
    report.event(commit(8, 'turn/start', { inputId: 'next' }))
    report.event(commit(9, 'turn/stopped', { inputId: 'next', start: 8 }))
    expect(report.summary()).toMatchObject({
      inputs: { admitted: 3, cancelled: 1 },
      turns: { started: 2, failed: 0, stopped: 1, interrupted: 1, withoutEnd: 0 },
      tools: { calls: 1, results: 0, withoutResult: 1 },
    })
    expect(pending.turns.interrupted).toBe(0)
    expect(pending.diagnostics.observer).toBe('unknown')
  })

  it('retains uncertainty after a dispatched effect and does not invent a terminal fact', () => {
    const report = createTelemetryReport()
    for (const record of [
      admission, start, request,
      commit(4, 'tool/approval', { ...call, decision: 'allow' }),
      commit(5, 'tool/result', { ...call, content: '', errorCode: 'TOOL_CANCELLED_OUTCOME_UNKNOWN' }),
    ]) report.event(record)
    report.diagnostics({
      observer: 'journal-only', active: 'outcome-unconfirmed', hold: 'held', fault: 'tool-outcome-unconfirmed',
    })
    expect(report.summary()).toMatchObject({
      turns: { failed: 0, stopped: 0, withoutEnd: 1 },
      tools: { withoutResult: 0, outcomes: { unconfirmed: 1 } },
      holds: { held: 1 },
      diagnostics: { active: 'outcome-unconfirmed', fault: 'tool-outcome-unconfirmed' },
    })
  })

  it('marks missing evidence in a partial stream, without attaching a result across a gap', () => {
    const report = createTelemetryReport()
    expect(report.summary()).toMatchObject({
      history: 'unknown', turns: { withoutEnd: null }, tools: { withoutResult: null },
    })
    for (const record of [admission, start, request]) report.event(record)
    expect(parse(report.event(result))).toMatchObject({ turn: null, outcome: 'returned' })
    expect(parse(report.event(end))).toEqual({ type: 'turn/end', turn: null })
    expect(report.summary()).toMatchObject({
      history: 'partial', turns: { withoutEnd: null }, tools: { withoutResult: null },
    })
  })

  it('records observed live phases and faults independently of durable failures', () => {
    const report = createTelemetryReport()
    report.event(admission)
    report.event(start)
    expect(parse(report.event({ type: 'model/activity', start: 2, step: 2, phase: 'retry-wait' })))
      .toEqual({ type: 'model/activity', turn: 1, phase: 'retry-wait' })
    report.event({ type: 'fault', error: Object.assign(Error('synthetic'), { component: 'tool' }) })
    report.event(commit(3, 'turn/failed', { start: 2, code: 'PRODUCER_REFUSED', component: 'tool' }))
    expect(report.summary()).toMatchObject({
      modelActivity: { 'retry-wait': 1 }, faults: { tool: 1 }, turns: { failed: 1, failures: { tool: 1 } },
    })
  })

  it('keeps the live model fault category on replay when the journal omits the component', () => {
    const live = createTelemetryReport()
    const reopened = createTelemetryReport()
    const code = 'MODEL_TRUNCATED'
    const error = Object.assign(Error('synthetic private detail'), { component: 'model', code })
    const failure = commit(3, 'turn/failed', { start: 2, code })
    for (const record of [admission, start]) live.event({ type: 'committed', record })
    const notice = live.event({ type: 'fault', error })
    const committed = live.event({ type: 'committed', record: failure })
    const replayed = [admission, start, failure].map(reopened.event).at(-1)

    expect(parse(notice)).toEqual({ type: 'fault', fault: 'model' })
    expect(parse(replayed)).toEqual({ type: 'turn/failed', turn: 1, fault: 'model' })
    expect(committed).toBe(replayed)
    expect(live.summary().faults).toEqual({ model: 1 })
    expect(reopened.summary().faults).toEqual({})
    expect(reopened.summary().turns.failures).toEqual({ model: 1 })
    expect(JSON.stringify([live.summary(), reopened.summary()])).not.toMatch(/MODEL_TRUNCATED|private detail/)
  })

  it.each([
    ['MODEL_REFUSED', {}, 'model'],
    ['MODEL_END_MISSING', {}, 'model'],
    ['MODEL_INVALID_TOOL_CALL', {}, 'model'],
    ['MODEL_TRUNCATED', { component: 'tool' }, 'tool'],
    ['MODEL_TRUNCATED', { component: 'session' }, 'session'],
    ['MODEL_TRUNCATED_PRIVATE', {}, 'unknown'],
    ['MODEL_TRUNCATED\nprivate detail', {}, 'unknown'],
    ['MODEL_PRIVATE', {}, 'unknown'],
  ])('uses only exact replay codes and respects recorded provenance (%s, %j)', (code, fields, fault) => {
    const report = createTelemetryReport()
    report.event(admission)
    report.event(start)
    const row = report.event(commit(3, 'turn/failed', { start: 2, code, ...fields }))
    expect(parse(row)).toEqual({ type: 'turn/failed', turn: 1, fault })
    expect(report.summary().turns.failures).toEqual({ [fault]: 1 })
    expect(JSON.stringify(report.summary())).not.toMatch(/MODEL_|private detail/)
  })

  it('skips side traffic but cannot bridge an unreadable or future committed fact', () => {
    const report = createTelemetryReport()
    report.event(admission)
    report.event(start)
    expect(report.event(commit(3, 'aside/admitted', { start: 2, text: 'aside' }))).toBeUndefined()
    expect(report.event(commit(4, 'aside/stopped', { start: 2 }))).toBeUndefined()
    expect(report.summary().history).toBe('prefix')
    expect(report.event(commit(5, 'unexpected', { text: 'synthetic' }))).toBeUndefined()
    expect(parse(report.event(end)).turn).toBeNull()
    expect(report.summary().history).toBe('partial')
  })

  it('summarizes job phases, requested stops, and passive observations without assuming settlement', () => {
    const report = createTelemetryReport()
    const row = { id: 'example', status: 'unconfirmed', lastObservedStatus: 'draining', owned: false }
    expect(parse(report.job(row))).toEqual({
      type: 'job', status: 'unconfirmed', lastObservedStatus: 'draining', stopRequested: null,
    })
    for (const status of ['accepted', 'preparing', 'running', 'output', 'stopped', 'failed', 'passed']) {
      report.event({ type: 'job', job: { status, stopRequested: status === 'output' } })
    }
    expect(report.summary().jobs).toEqual({
      observations: 8, stopsRequested: 1,
      unconfirmedAfter: { draining: 1 },
      statuses: { unconfirmed: 1, accepted: 1, preparing: 1, running: 1, output: 1, stopped: 1, failed: 1, passed: 1 },
    })
    expect(report.summary().turns.failed).toBe(0)
  })

  it('counts observed holds and applies observer constraints on every diagnostic snapshot', () => {
    const report = createTelemetryReport()
    const sample = {
      observer: 'live', active: 'started', queueDormant: false, queuedCount: 121,
      hold: 'none', modelStage: 'quiet', fault: 'tool-timeout',
    }
    expect(parse(report.diagnostics(sample))).toEqual({ type: 'diagnostics', ...sample, queuedCount: 99 })
    for (const hold of ['approval', 'question']) {
      const row = parse(report.diagnostics({ ...sample, active: 'tool-result-pending', hold }))
      expect(row).toMatchObject({ hold, modelStage: 'unknown' })
    }
    report.diagnostics({ ...sample, observer: 'unavailable' })
    expect(report.summary().diagnostics).toEqual({
      observer: 'unavailable', active: 'unknown', hold: 'unknown', modelStage: 'unknown',
      fault: 'unknown', queuedCount: null, queueDormant: null,
    })
    expect(report.summary().holds).toEqual({ none: 1, approval: 1, question: 1, unknown: 1 })
  })

  it('consumes a long generator one record at a time and emits the final turn', () => {
    const report = createTelemetryReport()
    function* history() {
      for (let i = 0; i < 40_000; i++) {
        const inputId = String(i)
        yield commit(i * 3 + 1, 'input/admitted', { inputId, text: 'x' })
        yield commit(i * 3 + 2, 'turn/start', { inputId })
        yield commit(i * 3 + 3, 'turn/end', { inputId, start: i * 3 + 2, answer: 'y' })
      }
    }
    let last
    for (const record of history()) last = report.event(record)
    expect(parse(last)).toEqual({ type: 'turn/end', turn: 40_000 })
    expect(report.summary().turns).toMatchObject({ started: 40_000, completed: 40_000, withoutEnd: 0 })
  })
})
