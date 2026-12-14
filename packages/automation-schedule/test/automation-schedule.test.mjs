import { describe, expect, it } from 'vitest'
import { createSchedule, nextDeadline, previewOccurrence, transitionSchedule } from '../src/index.ts'

const first = '2026-12-04T00:00:00.000Z'
const before = '2026-12-03T23:59:59.999Z'
const minute = '2026-12-04T00:01:00.000Z'

function schedule(timing = { kind: 'once', dueAt: first }, id = 'morning') {
  return createSchedule({
    id,
    scope: { workspaceId: 'neo-workspace', sessionId: 'coding-session' },
    input: { kind: 'reminder', text: 'Check the local build.' },
    timing,
  })
}

function decide(state, command) {
  return transitionSchedule(state, { expectedVersion: state.version, ...command })
}

function apply(state, command) {
  const result = decide(state, command)
  expect(result.kind).toBe('applied')
  return result.state
}

function outbox(state, type, fields = {}) {
  return { type, operationKey: state.delivery.operationKey, attempt: state.delivery.attempt, ...fields }
}

function planned(state = schedule(), now = first) {
  return apply(state, { type: 'plan', now })
}

function claimed(state = planned()) {
  return apply(state, outbox(state, 'claim'))
}

function uncertain(state = claimed()) {
  return apply(state, outbox(state, 'mark-uncertain', { reason: 'submit response lost' }))
}

function reload(state) {
  return JSON.parse(JSON.stringify(state))
}

describe('validation and planning', () => {
  it('requires a canonical UTC instant and a positive integral interval', () => {
    for (const dueAt of [
      '2026-12-04T08:00:00.000+08:00',
      '2026-12-04T00:00:00Z',
      '2026-02-29T00:00:00.000Z',
      '2026-12-04T24:00:00.000Z',
      '2026-12-04',
      0,
    ]) {
      expect(() => schedule({ kind: 'once', dueAt })).toThrow(TypeError)
    }
    for (const intervalMs of [0, -1, 0.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => schedule({ kind: 'interval', firstDueAt: first, intervalMs })).toThrow(TypeError)
    }
    expect(() => schedule({ kind: 'cron', expression: '* * * * *' })).toThrow(TypeError)
    expect(() => previewOccurrence(schedule(), 'tomorrow')).toThrow(TypeError)
  })

  it('requires explicit scope and nonblank text and retains the approved input', () => {
    const draft = {
      id: 'lint',
      scope: { workspaceId: 'work', sessionId: 'session' },
      input: { kind: 'coding-request', text: '  Check lint.\n' },
      timing: { kind: 'once', dueAt: first },
    }
    for (const scope of [{ workspaceId: '', sessionId: 'session' }, { workspaceId: 'work' }]) {
      expect(() => createSchedule({ ...draft, scope })).toThrow(TypeError)
    }
    expect(() => createSchedule({ ...draft, input: { kind: 'reminder', text: '\n ' } })).toThrow(TypeError)
    expect(() => createSchedule({ ...draft, input: { ...draft.input, kind: 'shell' } })).toThrow(TypeError)
    const state = createSchedule(draft)
    draft.scope.sessionId = 'other'
    draft.input.text = 'different'
    draft.timing.dueAt = minute
    expect(previewOccurrence(state, first)).toMatchObject({
      scope: { workspaceId: 'work', sessionId: 'session' },
      input: { kind: 'coding-request', text: '  Check lint.\n' },
      slot: first,
    })
  })

  it('keeps previews and deadline inspection read-only', () => {
    const state = Object.freeze(schedule())
    const saved = reload(state)
    expect(nextDeadline([])).toBeNull()
    expect(nextDeadline([schedule({ kind: 'once', dueAt: minute }), state])).toBe(first)
    expect(previewOccurrence(state, before)).toBeNull()
    expect(decide(state, { type: 'plan', now: before })).toEqual({ kind: 'rejected', reason: 'not-due' })
    const due = previewOccurrence(state, first)
    expect(due).toEqual(previewOccurrence(reload(state), minute))
    expect(state).toEqual(saved)
    expect(planned(state).delivery).toEqual({ ...due, status: 'planned', attempt: 0 })
  })

  it('coalesces a long jump into the latest aligned slot and advances beyond it', () => {
    const state = schedule({ kind: 'interval', firstDueAt: first, intervalMs: 60_000 })
    const muchLater = '2099-01-01T00:01:54.102Z'
    const plan = planned(state, muchLater)
    expect(plan.delivery.slot).toBe('2099-01-01T00:01:00.000Z')
    expect(plan.nextSlot).toBe('2099-01-01T00:02:00.000Z')
    expect(nextDeadline([plan])).toBeNull()
    expect(decide(plan, { type: 'plan', now: muchLater })).toEqual({ kind: 'rejected', reason: 'not-due' })
    const inFlight = claimed(plan)
    const accepted = apply(inFlight, outbox(inFlight, 'acknowledge', { inputId: 'input-1' }))
    expect(nextDeadline([accepted])).toBe('2099-01-01T00:02:00.000Z')
    expect(previewOccurrence(accepted, before)).toBeNull()
    const later = planned(accepted, '2099-01-01T00:02:00.000Z')
    expect(later.delivery.operationKey).not.toBe(plan.delivery.operationKey)
  })

  it('handles the full instant range without overflow or enumerating slots', () => {
    const lower = '0000-01-01T00:00:00.000Z'
    const upper = '9999-12-31T23:59:59.999Z'
    const state = schedule({ kind: 'interval', firstDueAt: lower, intervalMs: 1 })
    const plan = planned(state, upper)
    expect(plan.delivery.slot).toBe(upper)
    expect(plan.nextSlot).toBeNull()
    const inFlight = claimed(plan)
    expect(apply(inFlight, outbox(inFlight, 'acknowledge', { inputId: 'last' })).status).toBe('finished')
    const huge = schedule({ kind: 'interval', firstDueAt: lower, intervalMs: Number.MAX_SAFE_INTEGER })
    expect(planned(huge, upper)).toMatchObject({ nextSlot: null, delivery: { slot: lower } })
  })
})

describe('operator lifecycle', () => {
  it('resumes a paused one-shot even after the original due instant', () => {
    const paused = apply(schedule(), { type: 'pause' })
    expect(previewOccurrence(paused, minute)).toBeNull()
    expect(nextDeadline([paused])).toBeNull()
    const resumed = apply(paused, { type: 'resume', now: minute })
    expect(previewOccurrence(resumed, minute)).toMatchObject({ scheduleRevision: 3, slot: first })
  })

  it('resumes intervals strictly after the resume time without rewinding', () => {
    const initial = schedule({ kind: 'interval', firstDueAt: first, intervalMs: 60_000 })
    const paused = apply(initial, { type: 'pause' })
    const resumed = apply(paused, { type: 'resume', now: minute })
    expect(nextDeadline([resumed])).toBe('2026-12-04T00:02:00.000Z')
    expect(previewOccurrence(resumed, minute)).toBeNull()
    const pausedAgain = apply(resumed, { type: 'pause' })
    const clockMovedBack = apply(pausedAgain, { type: 'resume', now: before })
    expect(clockMovedBack.nextSlot).toBe(resumed.nextSlot)
  })

  it('parks planned work on pause and keeps its original identity on resume', () => {
    const plan = planned()
    const paused = apply(plan, { type: 'pause' })
    expect(decide(paused, outbox(paused, 'claim'))).toEqual({ kind: 'rejected', reason: 'invalid-state' })
    const resumed = apply(paused, { type: 'resume', now: minute })
    expect(resumed.revision).toBe(3)
    expect(claimed(resumed).delivery).toEqual({ ...plan.delivery, attempt: 1, status: 'claimed' })
  })

  it('cancels unclaimed work when deleted and keeps a tombstone', () => {
    const plan = planned()
    const deleted = apply(plan, { type: 'delete' })
    expect(deleted).toMatchObject({
      status: 'deleted',
      nextSlot: null,
      revision: 2,
      delivery: { operationKey: plan.delivery.operationKey, status: 'cancelled', attempt: 0 },
    })
    expect(nextDeadline([deleted])).toBeNull()
    expect(decide(deleted, outbox(deleted, 'claim'))).toEqual({ kind: 'rejected', reason: 'invalid-state' })
    expect(decide(deleted, { type: 'resume', now: minute })).toEqual({
      kind: 'rejected',
      reason: 'invalid-state',
    })
  })

  it('retains in-flight work on delete and records a late durable receipt', () => {
    const inFlight = claimed()
    const deleted = apply(inFlight, { type: 'delete' })
    expect(deleted.delivery).toEqual(inFlight.delivery)
    const lost = uncertain(deleted)
    expect(decide(lost, outbox(lost, 'authorize-retry'))).toEqual({
      kind: 'rejected',
      reason: 'invalid-state',
    })
    const accepted = apply(lost, outbox(lost, 'acknowledge', { inputId: 'already-queued' }))
    expect(accepted).toMatchObject({
      status: 'deleted',
      delivery: { status: 'acknowledged', inputId: 'already-queued' },
    })
  })
})

describe('durable outbox transitions', () => {
  it('requires a plan before claim and fences stale snapshots and wrong keys', () => {
    const initial = schedule()
    const preview = previewOccurrence(initial, first)
    const claim = { type: 'claim', operationKey: preview.operationKey }
    expect(decide(initial, claim)).toEqual({ kind: 'rejected', reason: 'delivery-mismatch' })
    const plan = planned(initial)
    expect(decide(plan, { ...claim, operationKey: 'other' })).toEqual({
      kind: 'rejected',
      reason: 'delivery-mismatch',
    })
    const inFlight = apply(plan, claim)
    expect(decide(inFlight, { ...claim, expectedVersion: plan.version })).toEqual({
      kind: 'rejected',
      reason: 'stale-version',
    })
    expect(decide(inFlight, claim)).toEqual({ kind: 'rejected', reason: 'invalid-state' })
    expect(
      decide(inFlight, { type: 'acknowledge', operationKey: preview.operationKey, inputId: 'x' }),
    ).toEqual({
      kind: 'rejected',
      reason: 'delivery-mismatch',
    })
  })

  it('finishes a one-shot only after admission is durably acknowledged', () => {
    const inFlight = claimed()
    expect(inFlight.status).toBe('active')
    expect(nextDeadline([inFlight])).toBeNull()
    const result = apply(inFlight, outbox(inFlight, 'acknowledge', { inputId: 'accepted-input' }))
    expect(result).toMatchObject({
      status: 'finished',
      nextSlot: null,
      delivery: { status: 'acknowledged', inputId: 'accepted-input', attempt: 1 },
    })
    expect(previewOccurrence(reload(result), minute)).toBeNull()
    expect(decide(result, outbox(result, 'claim'))).toEqual({ kind: 'rejected', reason: 'invalid-state' })
  })

  it('blocks new slots during uncertainty and lets the operator abandon before moving on', () => {
    const recurring = schedule({ kind: 'interval', firstDueAt: first, intervalMs: 60_000 })
    const lost = uncertain(claimed(planned(recurring)))
    expect(nextDeadline([lost])).toBeNull()
    expect(previewOccurrence(lost, minute)).toBeNull()
    expect(decide(lost, outbox(lost, 'claim'))).toEqual({ kind: 'rejected', reason: 'invalid-state' })
    const dropped = apply(lost, outbox(lost, 'abandon', { reason: 'Do not replay' }))
    expect(dropped.delivery).toMatchObject({ status: 'abandoned', reason: 'Do not replay' })
    expect(nextDeadline([dropped])).toBe(minute)
    expect(planned(dropped, minute).delivery.operationKey).not.toBe(lost.delivery.operationKey)
  })

  it('retries an ambiguous submit with exactly the original identity and fences old attempts', () => {
    const inFlight = claimed()
    // Fake a durable host admission whose response was lost before the scheduler could commit its receipt.
    const admitted = new Map()
    const submit = ({ operationKey }) => {
      if (!admitted.has(operationKey)) {
        admitted.set(operationKey, { inputId: 'committed-' + (admitted.size + 1) })
      }
      return admitted.get(operationKey)
    }
    submit(inFlight.delivery)
    const lost = uncertain(reload(inFlight))
    const approved = apply(lost, outbox(lost, 'authorize-retry'))
    const retry = claimed(reload(approved))
    expect(retry.delivery).toEqual({ ...inFlight.delivery, attempt: 2 })
    expect(decide(retry, outbox(inFlight, 'acknowledge', { inputId: 'committed-1' }))).toEqual({
      kind: 'rejected',
      reason: 'delivery-mismatch',
    })
    const receipt = submit(retry.delivery)
    expect(receipt).toEqual({ inputId: 'committed-1' })
    const done = apply(retry, outbox(retry, 'acknowledge', receipt))
    expect(done.delivery).toMatchObject({ attempt: 2, inputId: 'committed-1', status: 'acknowledged' })
    expect(admitted.size).toBe(1)
  })

  it('parks retry authorization while paused and can settle a paused one-shot', () => {
    const lost = uncertain()
    const paused = apply(lost, { type: 'pause' })
    const authorized = apply(paused, outbox(paused, 'authorize-retry'))
    expect(decide(authorized, outbox(authorized, 'claim'))).toEqual({
      kind: 'rejected',
      reason: 'invalid-state',
    })
    const done = apply(authorized, outbox(authorized, 'acknowledge', { inputId: 'reconciled' }))
    expect(done).toMatchObject({ status: 'finished', delivery: { status: 'acknowledged', attempt: 1 } })
  })

  it('allows reconciliation without retry and revokes unsent retry on deletion', () => {
    const lost = uncertain()
    const approved = apply(lost, outbox(lost, 'authorize-retry'))
    const deleted = apply(approved, { type: 'delete' })
    expect(deleted.delivery).toEqual(lost.delivery)
    const accepted = apply(deleted, outbox(deleted, 'acknowledge', { inputId: 'receipt-lookup' }))
    expect(accepted.delivery.status).toBe('acknowledged')
    expect(decide(deleted, outbox(deleted, 'claim'))).toEqual({ kind: 'rejected', reason: 'invalid-state' })
  })
})
