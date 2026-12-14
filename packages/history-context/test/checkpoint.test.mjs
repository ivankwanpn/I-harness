import { expect, it } from 'vitest'
import { planHistoryCheckpoint } from '@ih-neo/history-context'

const bytes = (value) => ({ unit: 'bytes', value })
const tokens = (value) => ({ unit: 'tokens', value })
const provider = { input: tokens(80), threshold: tokens(80) }

function exchange(i, { recent = 10, summary = 10, source, tools = [] } = {}) {
  const admitted = i * 12 + 1
  const start = admitted + 1
  const messages = [{ role: 'user', content: 'question' }, ...tools, { role: 'assistant', content: 'answer' }]
  const revisions = [admitted, ...messages.slice(1).map((_, j) => start + j + 1)]
  return {
    turn: {
      ...(source === undefined ? {} : { sourceSessionId: source }),
      inputId: 'input-' + i,
      admitted,
      start,
      end: revisions.at(-1),
      messages,
      revisions,
    },
    recentCost: bytes(recent),
    summaryInputCost: tokens(summary),
  }
}

function anchor({ turn }) {
  return { sourceSessionId: turn.sourceSessionId ?? 'current', inputId: turn.inputId, end: turn.end }
}

function input(completed, options = {}) {
  return {
    sessionId: 'current',
    completed,
    keepRecent: bytes(0),
    availableSummaryInput: tokens(100),
    pressure: { provider },
    ...options,
  }
}

const toolMessages = [
  {
    role: 'assistant',
    content: '',
    toolCalls: [
      { id: 'a', name: 'tool', argumentsJson: '{}' },
      { id: 'b', name: 'tool', argumentsJson: '{}' },
    ],
  },
  { role: 'tool', callId: 'a', content: 'result A' },
  { role: 'tool', callId: 'b', content: 'result B' },
]

it('retains whole exchanges including the latest, and rounds the recent minimum outward', () => {
  const completed = [
    exchange(0, { tools: toolMessages }),
    exchange(1),
    exchange(2, { recent: 60, tools: toolMessages }),
    exchange(3, { recent: 30, tools: toolMessages }),
  ]
  const snapshot = structuredClone(completed)
  for (const entry of completed) {
    Object.freeze(entry.turn.messages)
    Object.freeze(entry.turn)
    Object.freeze(entry)
  }
  Object.freeze(completed)

  expect(planHistoryCheckpoint(input(completed, { keepRecent: bytes(35) }))).toEqual({
    kind: 'plan',
    session: { sessionId: 'current' },
    pressure: { provider: true, localHistory: false },
    summarize: {
      fromIndex: 0,
      toIndexExclusive: 2,
      first: anchor(completed[0]),
      through: anchor(completed[1]),
      inputCost: tokens(20),
    },
    retained: {
      fromIndex: 2,
      toIndexExclusive: 4,
      first: anchor(completed[2]),
      through: anchor(completed[3]),
    },
    protectedRecent: {
      fromIndex: 2,
      toIndexExclusive: 4,
      first: anchor(completed[2]),
      through: anchor(completed[3]),
    },
  })
  for (const target of [0, 1, 30]) {
    const plan = planHistoryCheckpoint(input(completed, { keepRecent: bytes(target) }))
    expect(plan.protectedRecent.first).toEqual(anchor(completed[3]))
    expect(plan.summarize.through).toEqual(anchor(completed[2]))
  }
  expect(completed).toEqual(snapshot)
})

it('uses exact owner and source anchors across inherited and local revision collisions', () => {
  const completed = [exchange(0, { source: 'parent' }), exchange(0), exchange(1), exchange(2)]
  const previous = { sessionId: 'current', sessionBirth: 'generation-a', through: anchor(completed[0]) }
  const config = input(completed, { sessionBirth: 'generation-a', previous })
  const plan = planHistoryCheckpoint(config)
  expect(plan.previousThrough).toEqual(anchor(completed[0]))
  expect(plan.summarize.first).toEqual(anchor(completed[1]))
  expect(plan.summarize.through).toEqual(anchor(completed[2]))

  for (const invalid of [
    { ...previous, sessionId: 'parent' },
    { ...previous, sessionBirth: 'generation-b' },
    { ...previous, through: { ...previous.through, sourceSessionId: 'other' } },
    { ...previous, through: { ...previous.through, inputId: 'different-input' } },
    { ...previous, through: { ...previous.through, end: previous.through.end - 1 } },
    { ...previous, through: { ...previous.through, sourceSessionId: undefined } },
  ]) {
    expect(planHistoryCheckpoint({ ...config, previous: invalid })).toEqual({
      kind: 'skip',
      reason: 'invalid-previous-through',
    })
  }
})

it('does not start work with no uncovered prefix, only one previous exchange or a fully protected suffix', () => {
  const completed = [exchange(0), exchange(1), exchange(2)]
  const noWork = { kind: 'skip', reason: 'no-eligible-prefix' }
  expect(planHistoryCheckpoint(input([]))).toEqual(noWork)
  expect(planHistoryCheckpoint(input(completed.slice(0, 1)))).toEqual(noWork)
  for (const turn of completed.slice(1)) {
    const previous = { sessionId: 'current', through: anchor(turn) }
    expect(planHistoryCheckpoint(input(completed, { previous }))).toEqual(noWork)
  }
  expect(planHistoryCheckpoint(input(completed, { keepRecent: bytes(30) }))).toEqual(noWork)
  expect(planHistoryCheckpoint(input(completed.slice(0, 2))).summarize.through).toEqual(anchor(completed[0]))
})

it('reports provider pressure and local displacement independently, with no assumed window', () => {
  const completed = [exchange(0, { source: 'parent' }), exchange(0), exchange(1), exchange(2)]
  const displaced = anchor(completed[1])
  const localHistory = { sessionId: 'current', displaced }
  const below = { ...provider, input: tokens(79) }
  const noEvidence = { kind: 'skip', reason: 'no-pressure-evidence' }
  for (const pressure of [
    undefined,
    { provider: below },
    { localHistory: { ...localHistory, sessionId: 'parent', displaced: anchor(completed[0]) } },
    { localHistory: { ...localHistory, sessionBirth: 'old-generation' } },
    { localHistory: { ...localHistory, displaced: { ...displaced, sourceSessionId: 'unknown' } } },
    { localHistory: { ...localHistory, displaced: anchor(completed.at(-1)) } },
  ]) {
    expect(planHistoryCheckpoint(input(completed, { pressure }))).toEqual(noEvidence)
  }

  const previous = { sessionId: 'current', through: displaced }
  expect(planHistoryCheckpoint(input(completed, { previous, pressure: { localHistory } }))).toEqual(
    noEvidence,
  )
  expect(
    planHistoryCheckpoint(input(completed, { pressure: { provider: below, localHistory } })).pressure,
  ).toEqual({
    provider: false,
    localHistory: true,
  })
  expect(planHistoryCheckpoint(input(completed, { pressure: { provider, localHistory } })).pressure).toEqual({
    provider: true,
    localHistory: true,
  })
})

it('advances a contiguous batch rather than skipping a big entry or including the prior summary again', () => {
  const completed = [
    exchange(0),
    exchange(1, { summary: 6 }),
    exchange(2, { summary: 6 }),
    exchange(3, { summary: 1 }),
    exchange(4),
  ]
  const previous = { sessionId: 'current', through: anchor(completed[0]) }
  const config = input(completed, { previous, availableSummaryInput: tokens(7) })
  const first = planHistoryCheckpoint(config)
  expect(first.summarize).toMatchObject({ fromIndex: 1, toIndexExclusive: 2, inputCost: tokens(6) })
  expect(first.retained.first).toEqual(anchor(completed[2]))
  expect(first.protectedRecent.first).toEqual(anchor(completed[4]))
  expect(first.nextOversized).toBeUndefined()

  const second = planHistoryCheckpoint({
    ...config,
    previous: { ...previous, through: first.summarize.through },
  })
  expect(second.summarize).toMatchObject({ fromIndex: 2, toIndexExclusive: 4, inputCost: tokens(7) })
  expect(second.retained).toEqual(second.protectedRecent)
  expect(
    planHistoryCheckpoint({ ...config, previous: { ...previous, through: second.summarize.through } }),
  ).toEqual({
    kind: 'skip',
    reason: 'no-eligible-prefix',
  })
  const appended = planHistoryCheckpoint({ ...config, completed: [...completed, exchange(5)] })
  expect(appended.summarize).toEqual(first.summarize)
})

it('identifies the first blocked exchange when it exceeds the entire available summary input', () => {
  const completed = [
    exchange(0, { summary: 1 }),
    exchange(1, { summary: 9 }),
    exchange(2, { summary: 1 }),
    exchange(3),
  ]
  const config = input(completed, { availableSummaryInput: tokens(8) })
  const first = planHistoryCheckpoint(config)
  const oversized = { exchange: anchor(completed[1]), cost: tokens(9), available: tokens(8) }
  expect(first.summarize.through).toEqual(anchor(completed[0]))
  expect(first.nextOversized).toEqual(oversized)
  expect(
    planHistoryCheckpoint({
      ...config,
      previous: { sessionId: 'current', through: first.summarize.through },
    }),
  ).toEqual({
    kind: 'skip',
    reason: 'exchange-exceeds-summary-input',
    pressure: { provider: true, localHistory: false },
    oversized,
  })
})

it('rejects incomplete and out-of-order exchanges with no cut through tool calls or results', () => {
  const ordinary = exchange(1)
  const invalid = [
    exchange(0, { tools: toolMessages.slice(0, 2) }),
    exchange(0, { tools: toolMessages.slice(1) }),
    { ...exchange(0), turn: { ...exchange(0).turn, messages: [{ role: 'user', content: 'unfinished' }] } },
  ]
  for (const completed of [
    ...invalid.map((entry) => [entry, ordinary]),
    [ordinary, exchange(0)],
    [ordinary, ordinary],
  ]) {
    expect(planHistoryCheckpoint(input(completed))).toEqual({
      kind: 'skip',
      reason: 'invalid-completed-history',
    })
  }
})

it('allows different units per lane and rejects unit mismatches and invalid numbers', () => {
  const completed = [exchange(0), exchange(1)]
  expect(planHistoryCheckpoint(input(completed)).summarize.inputCost).toEqual(tokens(10))
  expect(() => planHistoryCheckpoint(input(completed, { keepRecent: tokens(1) }))).toThrow(RangeError)
  expect(() => planHistoryCheckpoint(input(completed, { availableSummaryInput: bytes(10) }))).toThrow(
    RangeError,
  )
  expect(() =>
    planHistoryCheckpoint(
      input(completed, {
        pressure: { provider: { ...provider, input: bytes(80) } },
      }),
    ),
  ).toThrow(RangeError)
  for (const value of [-1, NaN, Infinity, 1.25, Number.MAX_SAFE_INTEGER + 1])
    expect(() => planHistoryCheckpoint(input(completed, { keepRecent: bytes(value) }))).toThrow(RangeError)
  const max = Number.MAX_SAFE_INTEGER
  const huge = [exchange(0, { summary: max }), exchange(1, { summary: max }), exchange(2, { recent: max })]
  expect(
    planHistoryCheckpoint(input(huge, { keepRecent: bytes(max), availableSummaryInput: tokens(max) })),
  ).toMatchObject({
    summarize: { inputCost: tokens(max), toIndexExclusive: 1 },
    protectedRecent: { fromIndex: 2 },
  })
})

it('prices a long synthetic history in a bounded number of reads per exchange', () => {
  const length = 60_000
  let priceReads = 0
  const completed = Array.from({ length }, (_, i) => {
    const entry = exchange(i, { tools: toolMessages })
    return {
      turn: entry.turn,
      get recentCost() {
        priceReads++
        return entry.recentCost
      },
      get summaryInputCost() {
        priceReads++
        return entry.summaryInputCost
      },
    }
  })
  const result = planHistoryCheckpoint(
    input(completed, {
      previous: { sessionId: 'current', through: anchor(completed[9999]) },
      keepRecent: bytes(1000),
      availableSummaryInput: tokens(200_000),
    }),
  )
  expect(result.summarize).toMatchObject({ fromIndex: 10_000, toIndexExclusive: 30_000 })
  expect(result.retained).toMatchObject({ fromIndex: 30_000, toIndexExclusive: length })
  expect(result.protectedRecent).toMatchObject({ fromIndex: 59_900, toIndexExclusive: length })
  expect(priceReads).toBeLessThanOrEqual(3 * length)
})
