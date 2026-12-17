import { expect, it } from 'vitest'
import { DEFAULT_COMPACTION_POLICY, compactionSummaryMessage } from '@ih-neo/compaction'
import { automaticPlan, worthwhileSummary } from '../src/auto-summary-plan.mjs'

const id = 'fixture'
const birth = 'a'.repeat(64)
const messageCost = (message) => Buffer.byteLength(JSON.stringify(message)) + 1

function turn(index, answerChars = 3600) {
  const admitted = index * 10 + 1
  const start = admitted + 1
  const end = start + 1
  return {
    inputId: 'turn-' + index,
    admitted,
    start,
    end,
    revisions: [admitted, end],
    messages: [
      { role: 'user', content: 'Inspect ' + index },
      { role: 'assistant', content: 'answer ' + index + ' ' + 'a'.repeat(answerChars) },
    ],
  }
}

function compactTurn(index, userChars, answerChars = 8) {
  const admitted = index * 10 + 1
  const start = admitted + 1
  const end = start + 1
  return {
    inputId: 'turn-' + index,
    admitted,
    start,
    end,
    revisions: [admitted, end],
    messages: [
      { role: 'user', content: 'u'.repeat(userChars) },
      { role: 'assistant', content: 'a'.repeat(answerChars) },
    ],
  }
}

function planFor(turns, { policy = DEFAULT_COMPACTION_POLICY, capacity, reported, historyBytes } = {}) {
  const last = turns.at(-1)
  return automaticPlan({
    id,
    birth,
    selection: { model: 'wide' },
    turns,
    policy,
    ...(historyBytes !== undefined && { historyBytes }),
    reading: {
      inputId: last.inputId,
      start: last.start,
      step: last.start,
      status: 'completed',
      inputMeter: { attempts: 1, comparison: { reported } },
      capacity,
    },
  })
}

it('charges the actual framed checkpoint overhead when judging summary savings', () => {
  const outputBytes = 1000
  const framed = Buffer.byteLength(JSON.stringify([compactionSummaryMessage('s'.repeat(outputBytes))]))
  expect(worthwhileSummary(framed - 1, outputBytes)).toBe(false)
  expect(worthwhileSummary(framed, outputBytes)).toBe(true)
  const marginal = outputBytes + 300
  expect(marginal).toBeGreaterThan(outputBytes + 256)
  expect(worthwhileSummary(marginal, outputBytes)).toBe(false)
})

it('does not generate an automatic summary when even its largest permitted frame cannot save', () => {
  const historyBytes = 6000
  const outputBytes = historyBytes / 4
  const policy = {
    ...DEFAULT_COMPACTION_POLICY,
    thresholdRatio: 0.5,
    headroomTokens: 100,
    retainRatio: 0,
  }
  const frameOverhead =
    Buffer.byteLength(JSON.stringify([compactionSummaryMessage('x'.repeat(outputBytes))])) -
    outputBytes -
    1
  expect(frameOverhead).toBeGreaterThan(256)
  const coveredOf = (turns) =>
    [...turns.slice(0, 3).flatMap((item) => item.messages), turns[3].messages[0]].reduce(
      (total, message) => total + messageCost(message),
      0,
    )
  const base = [compactTurn(0, 1), compactTurn(1, 1), compactTurn(2, 1), compactTurn(3, 1)]
  const extra = outputBytes + 300 - coveredOf(base)
  expect(extra).toBeGreaterThan(0)
  const marginal = [compactTurn(0, 1 + extra), ...base.slice(1)]
  expect(coveredOf(marginal)).toBe(outputBytes + 300)
  expect(
    planFor(marginal, { policy, capacity: 1000, reported: 500, historyBytes }),
  ).toEqual({ kind: 'skip', reason: 'insufficient-history-savings' })

  const saving = [compactTurn(0, 1 + extra + frameOverhead - 300 + 10), ...base.slice(1)]
  expect(coveredOf(saving)).toBe(outputBytes + frameOverhead + 10)
  expect(planFor(saving, { policy, capacity: 1000, reported: 500, historyBytes })).toMatchObject({
    kind: 'plan',
    outputBytes,
    worthwhile: true,
    pressure: { provider: true, localHistory: false },
  })
})

it('resolves default-policy pressure for a 70000-token route without falling into a config error', () => {
  const turns = Array.from({ length: 24 }, (_, index) => turn(index))
  expect(planFor(turns, { capacity: 70_000, reported: 49_000 })).toEqual({
    kind: 'skip',
    reason: 'no-pressure-evidence',
  })
  expect(planFor(turns, { capacity: 70_000, reported: 55_999 })).toEqual({
    kind: 'skip',
    reason: 'no-pressure-evidence',
  })
  const pressured = planFor(turns, { capacity: 70_000, reported: 56_000 })
  expect(pressured).toMatchObject({
    kind: 'plan',
    pressure: { provider: true, localHistory: false },
    worthwhile: true,
    evidence: { input: { tokens: 56_000, ceiling: 70_000 } },
  })
})

it('reports a genuine compaction configuration or budget error instead of no pressure evidence', () => {
  const turns = Array.from({ length: 24 }, (_, index) => turn(index))
  expect(
    planFor(turns, {
      policy: { ...DEFAULT_COMPACTION_POLICY, retainRatio: 0.9 },
      capacity: 70_000,
      reported: 60_000,
    }),
  ).toEqual({ kind: 'skip', reason: 'invalid-compaction-policy' })
  expect(
    planFor(turns, {
      policy: { ...DEFAULT_COMPACTION_POLICY, retainTokens: 60_000 },
      capacity: 70_000,
      reported: 60_000,
    }),
  ).toEqual({ kind: 'skip', reason: 'invalid-compaction-policy' })
})
