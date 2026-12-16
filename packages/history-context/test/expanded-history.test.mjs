import { expect, it } from 'vitest'
import { boundedHistory, DEFAULT_HISTORY_BYTES } from '@ih-neo/history-context'

const size = (messages) => Buffer.byteLength(JSON.stringify(messages))
const current = {
  sessionId: 'synthetic',
  inputId: 'follow-up',
  start: 200,
  text: 'Continue',
  signal: new AbortController().signal,
}
const turns = Array.from({ length: 24 }, (_, i) => ({
  inputId: 'input-' + i,
  admitted: i * 3 + 1,
  start: i * 3 + 2,
  end: i * 3 + 3,
  revisions: [i * 3 + 1, i * 3 + 3],
  messages: [
    { role: 'user', content: 'task ' + i },
    { role: 'assistant', content: '回答 ' + i + '🧾'.repeat(2560) },
  ],
}))
const full = size(turns.flatMap((turn) => turn.messages))
const expanded = 176 * 1024

it.each([false, true])('prices each core candidate independently with stablePrefix=%s', async (stablePrefix) => {
  const select = boundedHistory(undefined, { stablePrefix })
  const first = await select(turns, current)
  expect(first.window).toMatchObject({
    configuredBytes: 96 * 1024,
    budgetBytes: 96 * 1024,
    budgetSource: 'default',
    fullBytes: full,
  })
  const wider = { ...current, expandHistory: true, maxHistoryBytes: expanded }
  const plan = await select(turns, wider)
  expect(plan.window).toMatchObject({
    configuredBytes: DEFAULT_HISTORY_BYTES,
    budgetBytes: expanded,
    budgetSource: 'default',
    selectedBytes: size(plan.messages),
    previousTurn: { end: turns.at(-1).end, retained: 'full' },
  })
  expect(plan.window.selectedBytes).toBeLessThanOrEqual(expanded)
  expect(plan.window.includedTurns).toBeGreaterThan(first.window.includedTurns)
  expect(plan.messages[0]).toBe(turns[0].messages[0])
  expect(plan.messages.at(-1)).toBe(turns.at(-1).messages.at(-1))
  if (stablePrefix) {
    const cold = await boundedHistory(expanded, { stablePrefix })(turns, current)
    expect(plan.messages).toEqual(cold.messages)
    expect(plan.window.checkpoint).toBe(cold.window.checkpoint)
    expect(plan.window.retention).toEqual(cold.window.retention)
  }

  expect(await select(turns, { ...wider, maxHistoryBytes: full })).toBeUndefined()
  const below = await select(turns, { ...wider, maxHistoryBytes: full - 1 })
  expect(below.window.budgetBytes).toBe(full - 1)
  expect(below.window.selectedBytes).toBeLessThan(full)

  const smaller = await select(turns, { ...wider, maxHistoryBytes: 2, fitReason: 'request-bytes' })
  expect(smaller.messages).toEqual([])
  expect(smaller.window).toMatchObject({ budgetBytes: 2, selectedBytes: 2, reason: 'request-bytes' })
  const retry = await select(turns, { ...wider, maxHistoryBytes: 120 * 1024, fitReason: 'estimated-input' })
  expect(retry.window).toMatchObject({
    budgetBytes: 120 * 1024,
    selectedBytes: size(retry.messages),
    reason: 'estimated-input',
  })
  expect(retry.window.selectedBytes).toBeLessThanOrEqual(120 * 1024)
  expect((await select(turns, wider)).window).toEqual(plan.window)
  expect((await select(turns, { ...current, inputId: 'next', start: 203 })).window).toEqual(first.window)
})

it('lets a fit reduction raise the implicit default when the candidate was already expanded', async () => {
  const select = boundedHistory(undefined, { stablePrefix: true })
  const plan = await select(turns, {
    ...current,
    maxHistoryBytes: expanded,
    fitReason: 'estimated-input',
  })
  expect(plan.window).toMatchObject({
    configuredBytes: DEFAULT_HISTORY_BYTES,
    budgetBytes: expanded,
    budgetSource: 'default',
    reason: 'estimated-input',
  })
  expect(plan.window.selectedBytes).toBeLessThanOrEqual(expanded)
  const explicit = await boundedHistory(48 * 1024, { stablePrefix: true })(turns, {
    ...current,
    maxHistoryBytes: expanded,
    fitReason: 'estimated-input',
  })
  expect(explicit.window).toMatchObject({
    configuredBytes: 48 * 1024,
    budgetBytes: 48 * 1024,
    budgetSource: 'explicit',
  })
})

it('requires a valid byte limit and a literal opt-in to expand the default', async () => {
  const select = boundedHistory()
  for (const options of [
    { maxHistoryBytes: expanded },
    { maxHistoryBytes: expanded, expandHistory: false },
    { maxHistoryBytes: expanded, expandHistory: 1 },
    { expandHistory: true },
    ...[1, NaN, Infinity, expanded + 0.5, Number.MAX_SAFE_INTEGER + 1].map((maxHistoryBytes) => ({
      expandHistory: true,
      maxHistoryBytes,
    })),
  ]) {
    const plan = await select(turns, { ...current, ...options })
    expect(plan.window).toMatchObject({ budgetBytes: DEFAULT_HISTORY_BYTES, budgetSource: 'default' })
  }
})

it('honours explicit caps including the exact default, and still accepts smaller request limits', async () => {
  expect(() => boundedHistory(1)).toThrow(expect.objectContaining({ code: 'INVALID_HISTORY_BUDGET' }))
  for (const bytes of [DEFAULT_HISTORY_BYTES, 132 * 1024]) {
    const select = boundedHistory(bytes, { stablePrefix: true })
    for (const maxHistoryBytes of [full, 48 * 1024]) {
      const plan = await select(turns, { ...current, expandHistory: true, maxHistoryBytes })
      expect(plan.window).toMatchObject({
        configuredBytes: bytes,
        budgetBytes: Math.min(bytes, maxHistoryBytes),
        budgetSource: 'explicit',
        selectedBytes: size(plan.messages),
      })
      expect(plan.window.selectedBytes).toBeLessThanOrEqual(Math.min(bytes, maxHistoryBytes))
    }
  }
})
