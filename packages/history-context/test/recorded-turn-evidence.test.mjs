import { Buffer } from 'node:buffer'
import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { readRecordedTurnEvidence } from '@ih-neo/history-context'

const inputId = 'selected-input'
const start = 3
const shape = {
  inputId,
  start,
  throughRevision: 13,
  step: 15,
  coveredBatches: 2,
  coveredCalls: 3,
  coveredErrors: 1,
}
const call = (id, argumentsJson = '{}') => ({ id, name: 'inspect', argumentsJson })
const startFact = (inputId) => ({ type: 'turn/start', inputId })
const owned = (type, data) => ({ type, inputId, start, ...data })
const request = (text, calls) => owned('tool/request', { text, calls })
const result = (request, callId, content, extra) =>
  owned('tool/result', { request, callId, content, ...extra })
const digest = (revision) => revision.toString(16).padStart(64, '0')
const anchor = (revision) => revision + '.' + digest(revision)
const entry = (revision, fact) => ({ record: { revision, fact }, anchor: anchor(revision) })
const list = (fromBatch, throughBatch, options) => ({ kind: 'list', fromBatch, throughBatch, ...options })
const read = (request, field, options) => ({ kind: 'read', request, field, ...options })

function journal(overrides = [], withAnchors = true) {
  const facts = new Map([
    [3, startFact(inputId)],
    [4, request('first assistant 😀', [call('same', '{ "first": true }'), call('companion')])],
    [5, owned('tool/approval', { request: 4, callId: 'same', decision: 'allow' })],
    [6, result(4, 'same', 'a😀needle😀tail', { modelContext: '{"internal":"display only"}' })],
    [7, { type: 'input/admitted', inputId: 'other-queued', text: 'private queued prompt' }],
    [8, owned('steer/admitted', { steerId: 'steer', text: 'steer text' })],
    [9, result(4, 'companion', 'rejected', { errorCode: 'TOOL_FAILED' })],
    [10, owned('steer/applied', { steerIds: ['steer'], after: 9 })],
    [11, { type: 'aside/end', inputId: 'other-ended', start: 1, answer: 'previous aside text' }],
    [12, request('second assistant', [call('same', '{"second":true}')])],
    [13, result(12, 'same', 'recorded second result')],
    [14, request('outside the evidence', [call('not-selected')])],
    [15, result(14, 'not-selected', 'kept natively')],
    [16, owned('turn/end', { answer: 'final answer' })],
    [17, startFact('other-queued')],
    ...overrides,
  ])
  const seen = []
  return {
    seen,
    entryAt(revision) {
      seen.push(revision)
      const fact = facts.get(revision)
      if (fact) return withAnchors ? entry(revision, fact) : { record: { revision, fact } }
    },
  }
}

it('lists covered tool pairs by range and cursor with native anchors and no reads outside the coverage', () => {
  const { entryAt, seen } = journal()
  const first = readRecordedTurnEvidence(shape, entryAt, list(1, 2, { limit: 2 }))
  expect(first).toMatchObject({
    kind: 'list',
    inputId,
    start,
    throughRevision: 13,
    step: 15,
    cursor: 0,
    nextCursor: 2,
    records: [
      {
        batch: 1,
        request: 4,
        resultRevision: 6,
        callId: 'same',
        isError: false,
        tool: 'inspect',
        requestAnchor: anchor(4),
        requestDigest: digest(4),
        resultAnchor: anchor(6),
        resultDigest: digest(6),
      },
      {
        batch: 1,
        request: 4,
        resultRevision: 9,
        callId: 'companion',
        isError: true,
        errorCode: 'TOOL_FAILED',
      },
    ],
  })
  expect([...seen].sort((a, b) => a - b)).toEqual([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13])
  expect(readRecordedTurnEvidence(shape, entryAt, list(1, 2, { cursor: first.nextCursor }))).toMatchObject({
    kind: 'list',
    nextCursor: null,
    records: [{ batch: 2, request: 12, resultRevision: 13, callId: 'same' }],
  })
  expect(readRecordedTurnEvidence(shape, entryAt, list(2, 2, { cursor: 0 }))).toMatchObject({
    kind: 'list',
    cursor: 0,
    nextCursor: null,
    records: [{ batch: 2, callId: 'same' }],
  })
  expect(readRecordedTurnEvidence(shape, entryAt, list(2, 2, { cursor: 1 }))).toEqual({
    kind: 'unavailable',
    reason: 'out-of-range',
  })
  expect(JSON.stringify(first)).not.toMatch(
    /modelContext|private queued prompt|previous aside text|fieldBytes|fieldSha256/,
  )
})

it('reads immutable original assistant text, args and results with the live tool’s UTF-16 syntax', () => {
  const { entryAt } = journal()
  const fetch = (query) => readRecordedTurnEvidence(shape, entryAt, query)
  expect(fetch(read(4, 'assistant', { whole: true }))).toMatchObject({
    kind: 'read',
    field: 'assistant',
    batch: 1,
    request: 4,
    requestAnchor: anchor(4),
    requestDigest: digest(4),
    text: 'first assistant 😀',
    offsetUnit: 'utf16',
    nextOffset: null,
  })
  expect(fetch(read(4, 'arguments', { callId: 'same', whole: true }))).toMatchObject({
    request: 4,
    resultRevision: 6,
    text: '{ "first": true }',
  })
  expect(fetch(read(12, 'arguments', { callId: 'same', whole: true }))).toMatchObject({
    request: 12,
    resultRevision: 13,
    text: '{"second":true}',
  })
  expect(fetch(read(4, 'result', { callId: 'same', limit: 2 }))).toMatchObject({
    text: 'a',
    nextOffset: 1,
    totalUnits: 15,
  })
  expect(fetch(read(4, 'result', { callId: 'same', offset: 1, limit: 2 }))).toMatchObject({
    text: '😀',
    nextOffset: 3,
  })
  expect(fetch(read(4, 'result', { callId: 'same', offset: 2 }))).toMatchObject({ reason: 'invalid-query' })
  expect(fetch(read(4, 'result', { callId: 'same', find: 'needle😀' }))).toMatchObject({
    found: true,
    matchOffset: 3,
    text: 'needle😀tail',
    nextOffset: null,
  })
  expect(fetch(read(4, 'result', { callId: 'same', find: '\uDE00' }))).toMatchObject({ found: false })
  expect(fetch(read(4, 'result', { callId: 'same', whole: true, offset: 0 }))).toMatchObject({
    reason: 'invalid-query',
  })
  expect(fetch(read(4, 'result', { callId: 'companion', whole: true }))).toMatchObject({
    resultRevision: 9,
    errorCode: 'TOOL_FAILED',
    text: 'rejected',
  })
  const original = fetch(read(4, 'result', { callId: 'same', whole: true }))
  expect(original.text).toBe('a😀needle😀tail')
  expect(JSON.stringify(original)).not.toContain('display only')
  expect(fetch(read(12, 'result', { callId: 'companion' }))).toMatchObject({ reason: 'out-of-range' })
})

it('fingerprints the complete original UTF-8 field across pages and literal searches', () => {
  const assistant = '編輯 😀'
  const args = '{ "path": "檔案" }'
  // The emoji crosses the hash chunk boundary. The original CRLF is hashed as recorded.
  const original = 'a' + '界'.repeat(65534) + '😀\r\né'
  const { entryAt } = journal([
    [4, request(assistant, [call('same', args), call('companion')])],
    [6, result(4, 'same', original, { modelContext: '{"internal":"display only"}' })],
  ])
  const fetch = (query) => readRecordedTurnEvidence(shape, entryAt, query)
  const fingerprint = (text) => ({
    fieldBytes: Buffer.byteLength(text, 'utf8'),
    fieldSha256: createHash('sha256').update(text, 'utf8').digest('hex'),
  })
  const first = fetch(read(4, 'result', { callId: 'same', limit: 2 }))
  const second = fetch(read(4, 'result', { callId: 'same', offset: first.nextOffset, limit: 2 }))
  expect(first).toMatchObject({ ...fingerprint(original), text: 'a界', totalUnits: original.length })
  expect(second).toMatchObject({ ...fingerprint(original), text: '界界', offset: 2 })
  expect(first.fieldBytes).toBeGreaterThan(first.totalUnits)
  for (const page of [first, second]) {
    expect(page).toMatchObject({ requestDigest: digest(4), resultDigest: digest(6) })
    expect(page.fieldSha256).not.toEqual(page.resultDigest)
  }
  expect(fetch(read(4, 'result', { callId: 'same', find: '😀\r\n' }))).toMatchObject({
    ...fingerprint(original),
    found: true,
    text: '😀\r\né',
  })
  expect(fetch(read(4, 'result', { callId: 'same', find: 'absent' }))).toMatchObject({
    ...fingerprint(original),
    found: false,
  })
  expect(fetch(read(4, 'result', { callId: 'same', whole: true }))).toMatchObject({
    ...fingerprint(original),
    text: original,
    nextOffset: null,
  })
  const argumentsPage = fetch(read(4, 'arguments', { callId: 'same' }))
  expect(argumentsPage).toMatchObject({
    ...fingerprint(args),
    requestDigest: first.requestDigest,
    resultDigest: first.resultDigest,
  })
  expect(argumentsPage.fieldSha256).not.toEqual(first.fieldSha256)
  expect(fetch(read(4, 'assistant'))).toMatchObject({ ...fingerprint(assistant), text: assistant })
})

it('rejects invalid scopes, mismatched commits and broken pairing before releasing even an earlier page', () => {
  const plain = journal()
  const query = list(1, 1, { limit: 1 })
  for (const fields of [{ throughRevision: 16 }, { coveredCalls: 1 }, { coveredErrors: 4 }, { start: 0 }]) {
    expect(readRecordedTurnEvidence({ ...shape, ...fields }, plain.entryAt, query)).toEqual({
      kind: 'unavailable',
      reason: 'invalid-scope',
    })
  }
  expect(readRecordedTurnEvidence(shape, plain.entryAt, read(14, 'assistant'))).toEqual({
    kind: 'unavailable',
    reason: 'out-of-range',
  })
  expect(plain.seen).toEqual([])

  for (const [fields, overrides] of [
    [{ inputId: 'foreign' }, []],
    [{ start: 4 }, []],
    [{ throughRevision: 12 }, []],
    [{ coveredBatches: 1 }, []],
    [{ coveredCalls: 4 }, []],
    [{ coveredErrors: 0 }, []],
    [{}, [[6, result(4, 'same', 'wrong owner', { inputId: 'another' })]]],
    [{}, [[13, result(12, 'same', 'wrong start', { start: 2 })]]],
    [{}, [[13, result(4, 'same', 'wrong request')]]],
    [{}, [[9, result(4, 'same', 'out of order')]]],
    [{}, [[12, request('duplicate', [call('same'), call('same')])]]],
    [{}, [[12, undefined]]],
    [{}, [[10, owned('turn/end', { answer: 'ended early' })]]],
    [{}, [[10, startFact('different input')]]],
    [{}, [[10, owned('tool/request', { text: 'unanswered', calls: [call('before')] })]]],
  ]) {
    const { entryAt, seen } = journal(overrides)
    expect(readRecordedTurnEvidence({ ...shape, ...fields }, entryAt, query)).toEqual({
      kind: 'unavailable',
      reason: 'record-mismatch',
    })
    expect(
      seen.every(
        (revision) => revision >= (fields.start ?? start) && revision <= (fields.throughRevision ?? 13),
      ),
    ).toBe(true)
  }
  for (const change of [
    (value) => ({ ...value, anchor: anchor(8) }),
    (value) => ({ ...value, anchor: 'not-an-anchor' }),
    (value) => ({ ...value, record: { ...value.record, revision: 8 } }),
  ]) {
    expect(
      readRecordedTurnEvidence(
        shape,
        (revision) => {
          const value = plain.entryAt(revision)
          return revision === 6 ? change(value) : value
        },
        query,
      ),
    ).toEqual({ kind: 'unavailable', reason: 'record-mismatch' })
  }
})

it('pages without anchors and bounds each list and text page even for large evidence', () => {
  const start = 1
  const count = 100
  const text = '😀'.repeat(16000)
  const calls = Array.from({ length: count }, (_, i) => call(String(i)))
  const seen = []
  const entryAt = (revision) => {
    seen.push(revision)
    const fact =
      revision === 1
        ? startFact(inputId)
        : revision === 2
          ? request('', calls)
          : result(2, String(revision - 3), text)
    return { record: { revision, fact: { ...fact, start } } }
  }
  const coverage = {
    ...shape,
    start,
    step: 102,
    throughRevision: 102,
    coveredBatches: 1,
    coveredCalls: count,
    coveredErrors: 0,
  }
  const page = readRecordedTurnEvidence(coverage, entryAt, list(1, 1, { cursor: 40, limit: 100 }))
  expect(page.nextCursor).toBe(72)
  expect(page.records).toHaveLength(32)
  expect(page.records[0]).toEqual({
    batch: 1,
    request: 2,
    resultRevision: 43,
    callId: '40',
    tool: 'inspect',
    isError: false,
  })
  expect(seen).toHaveLength(102)
  expect(
    readRecordedTurnEvidence(coverage, entryAt, read(2, 'result', { callId: '40', limit: 32000 })),
  ).toMatchObject({ totalUnits: text.length, text: text.slice(0, 4096), nextOffset: 4096 })
})

it('propagates cancellation without polling or reading another revision after abort', () => {
  const { entryAt, seen } = journal()
  const controller = new AbortController()
  const stop = new Error('stop reading')
  const query = list(1, 1)
  expect(() =>
    readRecordedTurnEvidence(
      shape,
      (revision) => {
        if (revision === 5) controller.abort(stop)
        return entryAt(revision)
      },
      query,
      controller.signal,
    ),
  ).toThrow(stop)
  expect(seen).toEqual([3, 13, 4, 5])
  expect(() => readRecordedTurnEvidence(shape, entryAt, query, controller.signal)).toThrow(stop)
  expect(seen).toEqual([3, 13, 4, 5])
})