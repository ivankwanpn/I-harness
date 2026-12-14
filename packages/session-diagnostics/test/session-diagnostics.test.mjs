import assert from 'node:assert/strict'
import {
  projectSessionDiagnostics,
  serializeSessionDiagnostics,
  SESSION_DIAGNOSTICS_QUEUE_CAP,
} from '@ih-neo/session-diagnostics'
import { liveEvidence, syntheticCanaries } from '../fixtures/synthetic-canaries.mjs'

const { test } =
  process.env.VITEST === 'true' && process.env.VITEST_WORKER_ID !== undefined
    ? await import('vitest')
    : await import('node:test')

const sample = {
  schema: 1,
  observer: 'live',
  queuedCount: 1,
  active: 'started',
  queueDormant: null,
  hold: 'unknown',
  composer: 'unknown',
  draftReceipt: 'matched',
  modelStage: 'receiving',
  fault: 'unknown',
  completedWork: 'not-checked',
}

test('publishes the fixed schema in stable key order from either public entry point', () => {
  const report = projectSessionDiagnostics(liveEvidence)
  assert.deepEqual({ ...report }, sample)
  assert.equal(Object.getPrototypeOf(report), null)
  assert.equal(Object.isFrozen(report), true)
  const json = serializeSessionDiagnostics(liveEvidence)
  assert.equal(json, JSON.stringify(sample, null, 2) + '\n')
  assert.equal(serializeSessionDiagnostics({
    modelStage: 'receiving', draftReceipt: 'matched', active: 'started', queuedCount: 1, observer: 'live',
  }), json)
  assert.equal(sample.modelStage, 'receiving')
  assert.equal(serializeSessionDiagnostics({ ...liveEvidence, queuedCount: 99 }).includes('"queuedCount": 99'), true)
})

test('keeps missing observations distinct from confirmed idle, empty, and not dormant', () => {
  const unavailable = projectSessionDiagnostics({
    ...liveEvidence, observer: 'unavailable', queueDormant: true, hold: 'approval', fault: 'tool-timeout',
  })
  const noSource = projectSessionDiagnostics({ ...liveEvidence, observer: 'unknown-source', fault: 'journal' })
  assert.deepEqual({ ...unavailable }, {
    ...sample,
    observer: 'unavailable',
    queuedCount: null,
    active: 'unknown',
    draftReceipt: 'unknown',
    modelStage: 'unknown',
  })
  assert.deepEqual(unavailable, noSource)
  assert.deepEqual({ ...projectSessionDiagnostics({ observer: 'unavailable', fault: 'journal' }) }, {
    ...unavailable, fault: 'journal',
  })
  assert.deepEqual({ ...projectSessionDiagnostics({
    observer: 'journal-only',
    queuedCount: 0,
    active: 'idle',
    queueDormant: false,
    hold: 'none',
    draftReceipt: 'no-admission-observed',
  }) }, {
    ...sample,
    observer: 'journal-only',
    queuedCount: 0,
    active: 'idle',
    queueDormant: false,
    hold: 'none',
    draftReceipt: 'no-admission-observed',
    modelStage: 'unknown',
  })
})

test('keeps each local composer observation when the host is unavailable', () => {
  for (const composer of ['empty', 'editing', 'attempted']) {
    const evidence = { observer: 'unavailable', composer, draftReceipt: 'matched' }
    const report = JSON.parse(serializeSessionDiagnostics(evidence))
    assert.equal(report.observer, 'unavailable')
    assert.equal(report.composer, composer)
    assert.equal(report.draftReceipt, 'unknown')
    assert.equal(report.queuedCount, null)
  }
})

test('distinguishes local composer evidence from host receipt evidence', () => {
  const receipt = projectSessionDiagnostics({ observer: 'journal-only', draftReceipt: 'matched' })
  assert.equal(receipt.composer, 'unknown')
  assert.equal(receipt.draftReceipt, 'matched')
  const draft = projectSessionDiagnostics({
    observer: 'journal-only', composer: 'attempted', draftReceipt: 'no-admission-observed',
  })
  assert.equal(draft.composer, 'attempted')
  assert.equal(draft.draftReceipt, 'no-admission-observed')
  const empty = projectSessionDiagnostics({ ...liveEvidence, composer: 'empty' })
  assert.equal(empty.composer, 'empty')
  assert.equal(empty.draftReceipt, 'matched')
})

test('keeps live activity, passive queue evidence, and pending tool results distinct', () => {
  const passive = projectSessionDiagnostics({ ...liveEvidence, observer: 'journal-only', queueDormant: true })
  assert.equal(passive.queuedCount, 1)
  assert.equal(passive.queueDormant, true)
  assert.equal(passive.active, 'started')
  assert.equal(passive.modelStage, 'unknown')
  assert.equal(passive.fault, 'unknown')

  const pending = projectSessionDiagnostics({ ...liveEvidence, active: 'tool-result-pending', hold: 'approval' })
  assert.equal(pending.active, 'tool-result-pending')
  assert.equal(pending.hold, 'approval')
  assert.equal(pending.modelStage, 'unknown')
  assert.equal(pending.fault, 'unknown')

  const uncertain = projectSessionDiagnostics({
    observer: 'journal-only', active: 'outcome-unconfirmed', hold: 'held', fault: 'tool-outcome-unconfirmed',
  })
  assert.equal(uncertain.active, 'outcome-unconfirmed')
  assert.equal(uncertain.hold, 'held')
  assert.equal(uncertain.fault, 'tool-outcome-unconfirmed')
  assert.equal(projectSessionDiagnostics({
    ...liveEvidence, hold: 'question', draftReceipt: 'mismatch', fault: 'tool-timeout',
  }).fault, 'tool-timeout')
})

test('preserves recognized model phases only with a known active live turn', () => {
  for (const modelStage of [
    'requesting', 'receiving', 'reasoning', 'tool-arguments', 'quiet', 'retry-wait', 'retrying', 'answering',
  ]) {
    assert.equal(projectSessionDiagnostics({ ...liveEvidence, modelStage }).modelStage, modelStage)
    assert.equal(projectSessionDiagnostics({ observer: 'live', modelStage }).modelStage, 'unknown')
  }
})

test('bounds the one numeric input and treats malformed or missing values as unknown', () => {
  for (const queuedCount of [undefined, null, -1, 1.5, Infinity, -Infinity, NaN, '23', 23n, {}]) {
    assert.equal(projectSessionDiagnostics({ observer: 'journal-only', queuedCount }).queuedCount, null)
  }
  for (const queuedCount of [100, Number.MAX_SAFE_INTEGER, Number.MAX_VALUE]) {
    assert.equal(
      projectSessionDiagnostics({ observer: 'live', queuedCount }).queuedCount,
      SESSION_DIAGNOSTICS_QUEUE_CAP,
    )
  }
  assert.equal(projectSessionDiagnostics({ observer: 'live', queuedCount: -0 }).queuedCount, 0)
})

test('excludes synthetic private fields and codes even when handed an over-broad object', () => {
  const { evidence, canaries } = syntheticCanaries()
  const baseline = serializeSessionDiagnostics({ ...liveEvidence, fault: 'unclassified' })
  const json = serializeSessionDiagnostics(evidence)
  assert.equal(json, baseline)
  for (const canary of canaries) assert.equal(json.includes(canary), false)
  assert.equal(JSON.stringify(projectSessionDiagnostics(evidence)).includes(evidence.fault), false)
})

test('does not read accessors or traverse nested data or coerce values', () => {
  const poison = () => assert.fail('private input was evaluated')
  const nested = { toJSON: poison, valueOf: poison, toString: poison }
  nested.circular = nested
  const record = {
    observer: 'live',
    queuedCount: nested,
    active: 'started',
    queueDormant: 'true',
    get composer() { return poison() },
    draftReceipt: 'unknown-response',
    hold: nested,
    fault: nested,
    [Symbol('private')]: nested,
    toJSON: poison,
    get privateLog() { return poison() },
    get modelStage() { return poison() },
  }
  assert.deepEqual(JSON.parse(serializeSessionDiagnostics(record)), {
    ...sample, queuedCount: null, hold: 'unknown', draftReceipt: 'unknown', modelStage: 'unknown',
  })
  assert.equal(projectSessionDiagnostics(Object.create(liveEvidence)).observer, 'unavailable')
  assert.equal(projectSessionDiagnostics(Object.assign(new Error('synthetic'), liveEvidence)).observer, 'unavailable')
  assert.equal(projectSessionDiagnostics(Object.assign(Object.create(null), liveEvidence)).observer, 'live')
})

test('marks completed work as unchecked even when the queue is empty and the session is idle', () => {
  const evidence = { observer: 'journal-only', queuedCount: 0, active: 'idle' }
  const report = projectSessionDiagnostics(evidence)
  const json = serializeSessionDiagnostics(evidence)
  assert.equal(report.queuedCount, 0)
  assert.equal(report.active, 'idle')
  assert.equal(report.completedWork, 'not-checked')
  assert.equal(serializeSessionDiagnostics({ ...report, completedWork: 'verified' }), json)
  assert.equal(JSON.parse(json).completedWork, 'not-checked')
  assert.equal(projectSessionDiagnostics({ observer: 'unavailable' }).completedWork, 'not-checked')
})

test('reprojects genuine reports and JSON transport copies without changing values or bytes', () => {
  const faults = [
    undefined,
    'admission',
    'session',
    'journal',
    'observer',
    'host',
    'model',
    'tool',
    'tool-timeout',
    'tool-outcome-unconfirmed',
    'unclassified',
    'SYNTHETIC_RAW_FAULT',
  ]
  for (const observer of ['live', 'journal-only', 'unavailable']) {
    const samples = [
      { observer },
      { ...liveEvidence, observer },
      {
        observer,
        queuedCount: 500,
        active: 'tool-result-pending',
        queueDormant: false,
        hold: 'approval',
        composer: 'attempted',
        draftReceipt: 'mismatch',
        modelStage: 'retry-wait',
      },
    ]
    for (const evidence of samples) {
      for (const fault of faults) {
        const input = { ...evidence, fault }
        const report = projectSessionDiagnostics(input)
        const json = serializeSessionDiagnostics(input)
        const transferred = JSON.parse(json)
        for (const boundary of [report, transferred]) {
          assert.deepEqual(projectSessionDiagnostics(boundary), report, json)
          assert.equal(serializeSessionDiagnostics(boundary), json)
        }
        if (fault === undefined) assert.equal(report.fault, 'unknown')
      }
    }
  }
})

test('filters private fields and accessors at both sides of a report transfer', () => {
  const poison = () => assert.fail('a diagnostic input getter was invoked')
  const { evidence, canaries } = syntheticCanaries()
  const expected = serializeSessionDiagnostics({ ...liveEvidence, fault: 'unclassified' })
  Object.defineProperties(evidence, {
    composer: { enumerable: true, get: poison },
    privateContext: { enumerable: true, get: poison },
    toJSON: { enumerable: true, get: poison },
  })
  const first = serializeSessionDiagnostics(evidence)
  assert.equal(first, expected)

  const transferred = JSON.parse(first)
  transferred.untrusted = { canaries }
  Object.defineProperties(transferred, {
    schema: { enumerable: true, get: poison },
    completedWork: { enumerable: true, get: poison },
    composer: { enumerable: true, get: poison },
    privateContext: { enumerable: true, get: poison },
    toJSON: { enumerable: true, get: poison },
  })
  const reprojected = projectSessionDiagnostics(transferred)
  const saved = serializeSessionDiagnostics(transferred)
  assert.equal(saved, first)
  assert.equal(JSON.stringify(reprojected, null, 2) + '\n', first)
  for (const canary of canaries) assert.equal(saved.includes(canary), false)

  Object.defineProperty(transferred, 'fault', { enumerable: true, get: poison })
  assert.equal(projectSessionDiagnostics(transferred).fault, 'unknown')
  assert.equal(JSON.parse(serializeSessionDiagnostics(transferred)).fault, 'unknown')
})

test('keeps report JSON small even at the longest field values', () => {
  const json = serializeSessionDiagnostics({
    observer: 'journal-only',
    queuedCount: Number.MAX_VALUE,
    active: 'tool-result-pending',
    queueDormant: false,
    hold: 'approval',
    composer: 'attempted',
    draftReceipt: 'no-admission-observed',
    fault: 'tool-outcome-unconfirmed',
  })
  assert.ok(Buffer.byteLength(json) <= 512)
  assert.equal(JSON.parse(json).queuedCount, SESSION_DIAGNOSTICS_QUEUE_CAP)
})
