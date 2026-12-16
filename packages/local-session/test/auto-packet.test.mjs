import { expect, it } from 'vitest'
import { DEFAULT_COMPACTION_POLICY } from '@ih-neo/compaction-dsh'
import { DEFAULT_HISTORY_BYTES } from '@ih-neo/history-context'
import { prepareHistorySummary } from '@ih-neo/compaction-dsh'
import { automaticPlan, fitAutomaticPacket } from '../src/auto-summary-plan.mjs'

const policy = {
  ...DEFAULT_COMPACTION_POLICY,
  thresholdRatio: 0.5,
  headroomTokens: 500,
  retainRatio: 0.1,
}
const historySize = (messages) => Buffer.byteLength(JSON.stringify(messages))
const birth = 'a'.repeat(64)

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

function automatic(turns, reading = {}, extra = {}) {
  const last = turns.at(-1)
  return automaticPlan({
    id: 'fixture',
    birth,
    selection: { model: 'wide' },
    turns,
    policy,
    reading: {
      inputId: last.inputId,
      start: last.start,
      step: last.start,
      status: 'completed',
      inputMeter: { attempts: 1, comparison: { reported: 10_000 } },
      capacity: 20_000,
      ...reading,
    },
    ...extra,
  })
}

it('triggers provider compaction at the capacity-scaled threshold and keeps a DSH tail', () => {
  const turns = Array.from({ length: 16 }, (_, i) => turn(i))
  expect(automatic(turns, { inputMeter: { attempts: 1, comparison: { reported: 9_999 } } })).toEqual({
    kind: 'skip',
    reason: 'no-pressure-evidence',
  })
  const result = automatic(turns)
  expect(result).toMatchObject({
    kind: 'plan',
    outputBytes: DEFAULT_HISTORY_BYTES / 4,
    pressure: { provider: true, localHistory: false },
    retainedFrom: { sourceSessionId: 'fixture', inputId: turns[13].inputId, end: turns[13].end },
    through: {
      sourceSessionId: 'fixture',
      inputId: turns[13].inputId,
      end: turns[13].end,
      messageIndex: 0,
    },
    worthwhile: true,
  })
  expect(result.length).toBe(27)
  expect(result.prepared.source.turnCount).toBe(14)
  expect(result.prepared.source.messageCount).toBe(27)
  expect(result.evidence.source.turnCount).toBe(14)
})

it('treats a locally displaced history as pressure and falls back to the byte-scaled tail', () => {
  const turns = Array.from({ length: 16 }, (_, i) => turn(i))
  const displaced = { sourceSessionId: 'fixture', inputId: turns[0].inputId, end: turns[0].end }
  const result = automatic(
    turns,
    {
      inputMeter: { attempts: 1, comparison: { reported: 0 } },
      historyBudget: { displaced },
    },
  )
  expect(result).toMatchObject({
    kind: 'plan',
    pressure: { provider: false, localHistory: true },
  })
  const surface = turns.flatMap((item) => item.messages)
  expect(historySize(surface.slice(result.evidence.source.messageCount))).toBeLessThan(historySize(surface))
})

it('folds only the messages kept after a previous checkpoint and advances its cut', async () => {
  const turns = Array.from({ length: 18 }, (_, i) => turn(i))
  const through = {
    sourceSessionId: 'fixture',
    inputId: turns[3].inputId,
    end: turns[3].end,
  }
  const prepared = prepareHistorySummary({
    sessionId: 'fixture',
    sessionBirth: birth,
    completed: turns,
    through,
    recipeId: 'fixture',
  })
  const prior = (await prepared.generate({ summarize: () => ({ complete: true, text: 'Prior summary.' }) }))
    .summary
  const result = automatic(
    turns,
    { historyBudget: { summaryKey: prior.key } },
    { prior },
  )
  expect(result).toMatchObject({
    kind: 'plan',
    through: { sourceSessionId: 'fixture', inputId: turns[15].inputId, end: turns[15].end, messageIndex: 0 },
  })
  expect(result.prepared.source.turnCount).toBe(16)
  expect(result.prepared.source.messageCount).toBe(31)
  expect(result.prepared.key).not.toBe(prior.key)
  expect(automatic(turns.slice(0, 4), { historyBudget: { summaryKey: prior.key } }, { prior })).toEqual({
    kind: 'skip',
    reason: 'no-eligible-prefix',
  })
})

it('keeps the capacity check for a large first message under the configured byte budget', () => {
  const turns = Array.from({ length: 6 }, (_, i) => turn(i))
  turns[0].messages[0].content = 'x'.repeat(DEFAULT_HISTORY_BYTES + 1024)
  const result = automatic(turns)
  expect(result).toMatchObject({ kind: 'plan', requireKnownCapacity: true })
  expect(result.outputBytes).toBe(DEFAULT_HISTORY_BYTES / 4)
  const limited = automatic(turns, {}, { maxRequestBytes: 256 * 1024 })
  expect(limited).toMatchObject({ kind: 'plan', requireKnownCapacity: false })
})

function batch(n) {
  const at = (i) => ({
    kind: 'plan',
    length: i,
    worthwhile: i > 1,
    through: { sourceSessionId: 'a', inputId: 'source-' + i, end: 10 * i },
    sourceBytes: 2500 * i,
  })
  return { ...at(n), at }
}
it('prices complete exchanges locally and keeps the largest admissible checked prefix', async () => {
  const visited = []
  const plan = await fitAutomaticPacket(
    batch(9),
    async (c) => {
      visited.push(c.length)
      return c.sourceBytes + 241 <= 15500 ? 'fits' : 'oversized'
    },
    new AbortController().signal,
  )
  expect(plan).toMatchObject({
    kind: 'plan',
    length: 6,
    through: { inputId: 'source-6' },
    preparations: visited.length,
  })
  expect(visited).toContain(7)
  expect(visited).toContain(6)
})
it('will not pay for a one-exchange prefix with no room for a useful summary or for an unmeasurable constrained packet', async () => {
  const signal = new AbortController().signal
  expect(
    await fitAutomaticPacket(batch(10), (c) => (c.length === 1 ? 'fits' : 'oversized'), signal),
  ).toMatchObject({ kind: 'skip', reason: 'insufficient-history-savings' })
  expect(await fitAutomaticPacket(batch(10), () => 'unknown', signal)).toMatchObject({
    kind: 'skip',
    reason: 'summary-size-unavailable',
    preparations: 1,
  })
})
it('cancellation while preparing a candidate issues nothing else', async () => {
  const stop = new AbortController(),
    calls = []
  await expect(
    fitAutomaticPacket(
      batch(9),
      (c) => {
        calls.push(c.length)
        stop.abort()
        return 'oversized'
      },
      stop.signal,
    ),
  ).rejects.toThrow()
  expect(calls).toEqual([9])
})
