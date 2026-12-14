import { it, expect } from 'vitest'
import { DEFAULT_HISTORY_BYTES } from '@ih-neo/history-context'
import { automaticPlan, fitAutomaticPacket } from '../src/auto-summary-plan.mjs'

const historySize = (turns) => Buffer.byteLength(JSON.stringify(turns.flatMap((t) => t.messages)))

function checkpoint(count = 12) {
  const turns = Array.from({ length: count + 1 }, (_, i) => ({
    inputId: 'turn-' + i,
    admitted: 3 * i + 1,
    start: 3 * i + 2,
    end: 3 * i + 3,
    revisions: [3 * i + 1, 3 * i + 3],
    messages: [
      { role: 'user', content: 'Inspect ' + i },
      { role: 'assistant', content: i === count ? 'Done' : '答'.repeat(4500) },
    ],
  }))
  const last = turns.at(-1)
  const plan = (historyBudget, reported = 850) =>
    automaticPlan({
      id: 'fixture',
      birth: 'a'.repeat(64),
      selection: { model: 'wide' },
      turns,
      reading: {
        inputId: last.inputId,
        start: last.start,
        step: last.start,
        status: 'completed',
        inputMeter: { attempts: 1, comparison: { reported } },
        capacity: 1000,
        historyBudget,
      },
    })
  return { turns, plan }
}

it('protects half of the full history dispatched at 85% without increasing summary output', () => {
  const { turns, plan } = checkpoint()
  const budgetBytes = 164386
  turns[0].messages[1].content += 'x'.repeat(budgetBytes - historySize(turns.slice(0, -1)))
  const full = {
    budgetSource: 'default',
    configuredBytes: DEFAULT_HISTORY_BYTES,
    budgetBytes,
    selectedBytes: budgetBytes,
    fullBytes: budgetBytes,
    source: 'full',
  }
  expect(plan(full, 849)).toEqual({ kind: 'skip', reason: 'no-pressure-evidence' })
  const result = plan(full)
  expect(result).toMatchObject({
    kind: 'plan',
    pressure: { provider: true, localHistory: false },
    outputBytes: DEFAULT_HISTORY_BYTES / 4,
  })
  expect(historySize(turns.slice(result.length))).toBeGreaterThanOrEqual(82193)
  expect(historySize(turns.slice(result.length + 1))).toBeLessThan(82193)
  expect(result.length).toBeLessThan(plan(undefined).length)
})

it('prices the retained suffix as one JSON array and rounds an odd window up to a whole turn', () => {
  const { turns, plan } = checkpoint()
  const suffixBytes = historySize(turns.slice(-6))
  const window = {
    budgetSource: 'default',
    configuredBytes: DEFAULT_HISTORY_BYTES,
    budgetBytes: suffixBytes * 2,
    selectedBytes: suffixBytes + 1000,
    fullBytes: historySize(turns.slice(0, -1)),
    displaced: { sourceSessionId: 'fixture', inputId: turns[0].inputId, end: turns[0].end },
  }
  expect(plan(window, 0)).toMatchObject({ kind: 'plan', length: turns.length - 6 })
  expect(plan({ ...window, budgetBytes: window.budgetBytes + 1 }, 0)).toMatchObject({
    kind: 'plan',
    length: turns.length - 7,
    pressure: { provider: false, localHistory: true },
  })
})

it('keeps the original chargeable batch and capacity checks when the history window expands', () => {
  const { turns, plan } = checkpoint(24)
  const expanded = { configuredBytes: DEFAULT_HISTORY_BYTES, budgetBytes: 164386 }
  const normal = plan(undefined)
  expect(normal.kind).toBe('plan')
  expect(plan(expanded)).toMatchObject({
    kind: 'plan',
    length: normal.length,
    requireKnownCapacity: false,
    outputBytes: DEFAULT_HISTORY_BYTES / 4,
  })
  turns[0].messages[1].content = 'x'.repeat(DEFAULT_HISTORY_BYTES + 1)
  expect(plan(expanded)).toMatchObject({ kind: 'plan', length: 1, requireKnownCapacity: true })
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
