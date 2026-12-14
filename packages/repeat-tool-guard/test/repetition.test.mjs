import { describe, expect, it } from 'vitest'
import { createRepeatToolGuard } from '@ih-neo/repeat-tool-guard'

const read = {
  name: 'workspace.read',
  argumentsJson: '{"path":"README.md"}',
  content: 'Repository overview',
  effect: 'read',
}

function observe(guard, request, results = [read]) {
  const preview = guard.prepare({ request, results })
  expect(preview.commit()).toBe(true)
  return preview.notice
}

function expectNewStreak(changedBatch) {
  const guard = createRepeatToolGuard({ thresholds: [2] })
  expect(observe(guard, 1)).toBeUndefined()
  expect(observe(guard, 2, changedBatch)).toBeUndefined()
  expect(observe(guard, 3)).toBeUndefined()
  expect(observe(guard, 4)).toMatchObject({ count: 2, firstRequest: 3, request: 4 })
}

describe('batch signatures', () => {
  it('normalizes nested object order and ignores call IDs and surrounding model data', () => {
    const guard = createRepeatToolGuard()
    const first = { ...read, callId: 'a', argumentsJson: '{"b":[{"a":1,"b":2},3],"a":true}' }
    const second = { ...read, callId: 'b', argumentsJson: ' { "a": true, "b": [ { "b": 2, "a": 1 }, 3 ] } ' }
    const third = { ...second, callId: 'c', time: 42, supplementalContext: 'more', modelText: 'continue' }
    expect(observe(guard, 10, [first])).toBeUndefined()
    expect(observe(guard, 14, [second])).toBeUndefined()
    expect(observe(guard, 22, [third])).toEqual({
      kind: 'repeat-tool',
      level: 'remind',
      count: 3,
      firstRequest: 10,
      request: 22,
      batchSize: 1,
      tools: ['workspace.read'],
      readOnly: true,
    })
  })

  it.each([
    ['arguments', { argumentsJson: '{"path":"other.md"}' }],
    ['raw output whitespace', { content: 'Repository overview\n' }],
    ['raw output code units', { content: 'Repository overview\uD800' }],
    ['error code', { errorCode: 'DENIED' }],
    ['effect', { effect: 'write' }],
    ['full name', { name: 'another.workspace.read' }],
  ])('breaks the streak after a change in %s even when the next result reverts', (_field, change) => {
    expectNewStreak([{ ...read, ...change }])
  })

  it('keeps array order and special object keys in the signature', () => {
    const guard = createRepeatToolGuard({ thresholds: [2] })
    const args = (argumentsJson) => [{ ...read, argumentsJson }]
    expect(observe(guard, 1, args('{"__proto__":7,"items":[1,2]}'))).toBeUndefined()
    expect(observe(guard, 2, args('{"items":[1,2],"__proto__":7}'))).toMatchObject({ count: 2 })
    expect(observe(guard, 3, args('{"items":[1,2]}'))).toBeUndefined()
    expect(observe(guard, 4, args('{"items":[2,1]}'))).toBeUndefined()
    expect(observe(guard, 5, args('{"items":[2,1]}'))).toMatchObject({ firstRequest: 4 })
  })

  it('compares decimal values without losing precision or overflowing', () => {
    const guard = createRepeatToolGuard({ thresholds: [2] })
    const args = (argumentsJson) => [{ ...read, argumentsJson }]
    expect(observe(guard, 1, args('[9007199254740992,1e400,-0]'))).toBeUndefined()
    expect(observe(guard, 2, args('[9007199254740993,1e400,-0]'))).toBeUndefined()
    expect(observe(guard, 3, args('[9007199254740993.0,10e399,-0e50]'))).toMatchObject({ firstRequest: 2 })
    expect(observe(guard, 4, args('[9007199254740993,2e400,-0]'))).toBeUndefined()
    expect(observe(guard, 5, args('[9007199254740993,2e400,0]'))).toBeUndefined()
  })
  it.each(['1', '[]'])(
    'compares valid JSON from standalone consumers without deciding whether their tool accepts it (%s)',
    (argumentsJson) => {
      const guard = createRepeatToolGuard({ thresholds: [2] }),
        results = [{ ...read, argumentsJson }]
      expect(observe(guard, 1, results)).toBeUndefined()
      expect(observe(guard, 2, results)).toMatchObject({ firstRequest: 1, count: 2 })
    },
  )

  it('compares exact string code units even when UTF-8 would replace lone surrogates', () => {
    const guard = createRepeatToolGuard({ thresholds: [2] })
    expect(observe(guard, 1, [{ ...read, content: '\uD800' }])).toBeUndefined()
    expect(observe(guard, 2, [{ ...read, content: '\uD801' }])).toBeUndefined()
    expect(observe(guard, 3, [{ ...read, content: '\uD801' }])).toMatchObject({ firstRequest: 2 })
  })

  it('compares the full ordered batch, including duplicates and length', () => {
    const guard = createRepeatToolGuard({ thresholds: [2] })
    const list = { ...read, name: 'workspace.list' }
    expect(observe(guard, 1, [read, list])).toBeUndefined()
    expect(observe(guard, 2, [list, read])).toBeUndefined()
    expect(observe(guard, 3, [list, read, read])).toBeUndefined()
    expect(observe(guard, 4, [list, read, read])).toMatchObject({
      count: 2,
      firstRequest: 3,
      batchSize: 3,
      tools: ['workspace.list', 'workspace.read'],
    })
  })

  it('hashes full sensitive values while returning only bounded notice metadata', () => {
    const guard = createRepeatToolGuard({ thresholds: [2] })
    const privateArgument = 'sensitive-argument'.repeat(24_000)
    const privateOutput = 'sensitive-output'.repeat(24_000)
    const longName = 'catalog.'.repeat(40)
    const first = {
      name: longName + 'a',
      content: privateOutput + '1',
      argumentsJson: JSON.stringify({ token: privateArgument + '1' }),
      effect: 'read',
    }
    const batch = [first, first, ...['two', 'three', 'four', 'five'].map((name) => ({ ...read, name }))]
    expect(observe(guard, 1, batch)).toBeUndefined()
    const preview = guard.prepare({ request: 2, results: batch })
    expect(preview.notice).toEqual({
      kind: 'repeat-tool',
      level: 'remind',
      count: 2,
      firstRequest: 1,
      request: 2,
      batchSize: 6,
      tools: [longName.slice(0, 127) + '…', 'two', 'three', 'four'],
      readOnly: true,
    })
    expect(Object.keys(preview).sort()).toEqual(['commit', 'notice'])
    expect(JSON.stringify(preview)).not.toMatch(/sensitive-(argument|output)/)
    expect(preview.commit()).toBe(true)

    const change = (row, fields) =>
      batch.map((item, index) => (index === row ? { ...item, ...fields } : item))
    expect(
      observe(guard, 3, change(0, { argumentsJson: JSON.stringify({ token: privateArgument + '2' }) })),
    ).toBeUndefined()
    expect(observe(guard, 4, batch)).toBeUndefined()
    expect(observe(guard, 5, change(0, { content: privateOutput + '2' }))).toBeUndefined()
    expect(observe(guard, 6, batch)).toBeUndefined()
    expect(observe(guard, 7, change(0, { name: longName + 'b' }))).toBeUndefined()
    expect(observe(guard, 8, batch)).toBeUndefined()
    expect(observe(guard, 9, change(5, { name: 'six' }))).toBeUndefined()
    expect(observe(guard, 10, batch)).toBeUndefined()
    expect(observe(guard, 11, batch)).toMatchObject({ firstRequest: 10 })
  })
})

describe('thresholds and breaks', () => {
  it.each(['remind', 'pause', 'off'])('applies the default thresholds in %s mode', (mode) => {
    const guard = createRepeatToolGuard({ mode })
    const notices = Array.from({ length: 10 }, (_, index) => observe(guard, index + 1)).filter(Boolean)
    expect(notices.map(({ count, level }) => [count, level])).toEqual(
      mode === 'off'
        ? []
        : [
            [3, 'remind'],
            [5, mode === 'pause' ? 'pause' : 'remind'],
            [8, 'remind'],
          ],
    )
  })

  it('pauses at the independent pause count for an all-read batch after a warning', () => {
    const guard = createRepeatToolGuard({ mode: 'pause', thresholds: [8, 2], pauseAt: 4 })
    const batch = [read, { ...read, name: 'workspace.find', errorCode: 'NOT_FOUND' }]
    const notices = Array.from({ length: 9 }, (_, index) => observe(guard, index + 1, batch)).filter(Boolean)
    expect(notices.map(({ count, level, readOnly }) => [count, level, readOnly])).toEqual([
      [2, 'remind', true],
      [4, 'pause', true],
      [8, 'remind', true],
    ])
  })

  it.each(['write', 'execute'])('only reminds on mixed batches with a successful %s', (effect) => {
    const guard = createRepeatToolGuard({ mode: 'pause' })
    const batch = [read, { ...read, name: 'workspace.change', effect }]
    const notices = Array.from({ length: 8 }, (_, index) => observe(guard, index + 1, batch)).filter(Boolean)
    expect(notices.map(({ count, level, readOnly }) => [count, level, readOnly])).toEqual([
      [3, 'remind', false],
      [5, 'remind', false],
      [8, 'remind', false],
    ])
  })

  it('counts identical failures and breaks on a different error or successful result', () => {
    const guard = createRepeatToolGuard({ thresholds: [2] })
    const denied = [{ ...read, errorCode: 'DENIED' }]
    const unavailable = [{ ...read, errorCode: 'UNAVAILABLE' }]
    expect(observe(guard, 1, denied)).toBeUndefined()
    expect(observe(guard, 2, denied)).toMatchObject({ firstRequest: 1 })
    expect(observe(guard, 3, unavailable)).toBeUndefined()
    expect(observe(guard, 4, unavailable)).toMatchObject({ firstRequest: 3 })
    expect(observe(guard, 5)).toBeUndefined()
  })

  it('clears the whole streak on a successful wait and counts failed waits', () => {
    const guard = createRepeatToolGuard({ thresholds: [2], restartOnSuccess: ['job.wait'] })
    const wait = { ...read, name: 'job.wait' }
    const failed = { ...wait, argumentsJson: '{"jobId":""}', errorCode: 'INVALID_ARGUMENT' }
    expect(observe(guard, 1)).toBeUndefined()
    expect(observe(guard, 2, [read, wait])).toBeUndefined()
    expect(observe(guard, 3, [read, wait])).toBeUndefined()
    expect(observe(guard, 4)).toBeUndefined()
    expect(observe(guard, 5)).toMatchObject({ firstRequest: 4 })
    expect(observe(guard, 6, [read, failed])).toBeUndefined()
    expect(observe(guard, 7, [read, failed])).toMatchObject({ firstRequest: 6 })
    expect(observe(guard, 8, [read, wait])).toBeUndefined()
    expect(observe(guard, 9, [read, failed])).toBeUndefined()
    const differentTool = { ...wait, name: 'another.job.wait' }
    expect(observe(guard, 10, [differentTool])).toBeUndefined()
    expect(observe(guard, 11, [differentTool])).toMatchObject({ firstRequest: 10 })
  })

  it.each([
    { label: 'empty batch', batch: [] },
    { label: 'non-array', batch: null },
    { label: 'sparse batch', batch: Array(2) },
    { label: 'missing result', batch: [null] },
    { label: 'invalid JSON', batch: [{ ...read, argumentsJson: '{"broken":' }] },
    { label: 'non-string arguments', batch: [{ ...read, argumentsJson: {} }] },
    { label: 'non-string output', batch: [{ ...read, content: {} }] },
    { label: 'invalid name', batch: [{ ...read, name: ' ' }] },
    { label: 'invalid error', batch: [{ ...read, errorCode: '' }] },
    { label: 'unknown effect', batch: [{ ...read, effect: 'none' }] },
    { label: 'unclassified member', batch: [read, { ...read, effect: 'unclassified' }] },
  ])('clears a streak on $label without starting another', ({ batch }) => {
    const guard = createRepeatToolGuard({ mode: 'pause', thresholds: [2], pauseAt: 3 })
    observe(guard, 1)
    expect(observe(guard, 2, batch)).toBeUndefined()
    expect(observe(guard, 3, batch)).toBeUndefined()
    expect(observe(guard, 4)).toBeUndefined()
    expect(observe(guard, 5)).toMatchObject({ firstRequest: 4, level: 'remind' })
  })

  it('allows more than 100 productive steps and can still detect a later streak', () => {
    const guard = createRepeatToolGuard({ mode: 'pause' })
    const result = (index) => [{ ...read, content: String(index) }]
    for (let request = 1; request <= 150; request++) {
      expect(observe(guard, request, result(request))).toBeUndefined()
    }
    expect(observe(guard, 151, result(150))).toBeUndefined()
    expect(observe(guard, 152, result(150))).toMatchObject({ count: 3, firstRequest: 150 })
  })
})

describe('speculative commit', () => {
  it('ignores abandoned previews and accepts an unchanged snapshot at most once', () => {
    const guard = createRepeatToolGuard({ thresholds: [2] })
    const abandoned = guard.prepare({ request: 1, results: [read] })
    expect(abandoned.notice).toBeUndefined()
    expect(observe(guard, 2)).toBeUndefined()
    expect(abandoned.commit()).toBe(false)
    const preview = guard.prepare({ request: 3, results: [read] })
    expect(preview.notice).toMatchObject({ count: 2, firstRequest: 2 })
    expect(preview.commit()).toBe(true)
    expect(preview.commit()).toBe(false)
    expect(observe(guard, 4)).toBeUndefined()
  })

  it('rejects competing previews even when the stale preview has a higher revision', () => {
    const guard = createRepeatToolGuard({ thresholds: [2, 3] })
    observe(guard, 5)
    const higher = guard.prepare({ request: 10, results: [read] })
    const sameRequest = guard.prepare({ request: 6, results: [{ ...read, content: 'other' }] })
    expect(observe(guard, 6)).toMatchObject({ count: 2 })
    expect(higher.commit()).toBe(false)
    expect(sameRequest.commit()).toBe(false)
    expect(observe(guard, 10)).toMatchObject({ count: 3, firstRequest: 5 })
    for (const request of [5, 6, 10]) {
      const replay = guard.prepare({ request, results: [{ ...read, content: 'late' }] })
      expect(replay.notice).toBeUndefined()
      expect(replay.commit()).toBe(false)
    }
  })

  it('snapshots the prepared batch and keeps abandoned breaks speculative', () => {
    const guard = createRepeatToolGuard({ thresholds: [2] })
    const item = { ...read }
    const batch = [item]
    const first = guard.prepare({ request: 1, results: batch })
    item.content = 'changed after prepare'
    batch.push(read)
    expect(first.commit()).toBe(true)
    const abandonedBreak = guard.prepare({ request: 2, results: [] })
    expect(abandonedBreak.notice).toBeUndefined()
    expect(observe(guard, 2)).toMatchObject({ count: 2, firstRequest: 1 })
    expect(abandonedBreak.commit()).toBe(false)
  })

  it('invalidates previews and rejects committed revisions across reset', () => {
    const guard = createRepeatToolGuard({ thresholds: [2] })
    observe(guard, 10)
    const stale = guard.prepare({ request: 11, results: [read] })
    expect(stale.notice).toMatchObject({ count: 2 })
    guard.reset()
    expect(stale.commit()).toBe(false)
    expect(guard.prepare({ request: 10, results: [read] }).commit()).toBe(false)
    expect(observe(guard, 11)).toBeUndefined()
    expect(observe(guard, 12)).toMatchObject({ firstRequest: 11 })
  })

  it('keeps separate instances and their resets isolated', () => {
    const left = createRepeatToolGuard({ thresholds: [2] })
    const right = createRepeatToolGuard({ thresholds: [2] })
    observe(left, 1)
    observe(right, 1)
    left.reset()
    expect(observe(left, 2)).toBeUndefined()
    expect(observe(right, 2)).toMatchObject({ firstRequest: 1 })
    expect(observe(left, 3)).toMatchObject({ firstRequest: 2 })
  })

  it('rejects invalid request revisions without changing the streak', () => {
    const guard = createRepeatToolGuard({ thresholds: [2] })
    observe(guard, 1)
    for (const request of [0, -1, 1.5, NaN, Infinity, '2', Number.MAX_SAFE_INTEGER + 1]) {
      const preview = guard.prepare({ request, results: [] })
      expect(preview.notice).toBeUndefined()
      expect(preview.commit()).toBe(false)
    }
    expect(observe(guard, Number.MAX_SAFE_INTEGER)).toMatchObject({ count: 2, firstRequest: 1 })
  })
})

describe('configuration', () => {
  it.each([
    { thresholds: [] },
    { thresholds: [3, 3] },
    { thresholds: [1] },
    { thresholds: [2.5] },
    { thresholds: [NaN] },
    { thresholds: [Infinity] },
    { thresholds: [Number.MAX_SAFE_INTEGER + 1] },
    { thresholds: Array(1) },
    { thresholds: '3' },
    { mode: 'pause', thresholds: [7, 5] },
    { mode: 'pause', pauseAt: 3 },
    { mode: 'pause', pauseAt: 0 },
    { pauseAt: 2.5 },
    { pauseAt: Number.MAX_SAFE_INTEGER + 1 },
    { mode: 'unknown' },
    { restartOnSuccess: [''] },
    { restartOnSuccess: 'job.wait' },
  ])('rejects invalid options %j', (options) => {
    expect(() => createRepeatToolGuard(options)).toThrow()
  })

  it('snapshots configuration arrays when creating the instance', () => {
    const thresholds = [2]
    const restartOnSuccess = ['job.wait']
    const guard = createRepeatToolGuard({ thresholds, restartOnSuccess })
    thresholds[0] = 3
    restartOnSuccess[0] = read.name
    observe(guard, 1)
    expect(observe(guard, 2)).toMatchObject({ count: 2 })
  })
})
