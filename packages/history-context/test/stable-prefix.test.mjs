import { expect, it } from 'vitest'
import { boundedHistory } from '@ih-neo/history-context'

const bytes = (messages) => Buffer.byteLength(JSON.stringify(messages))
const owner = (options) => ({
  sessionId: 'local',
  inputId: 'current',
  start: 99999,
  text: 'follow-up',
  signal: new AbortController().signal,
  ...options,
})

function completed(index, cost, options = {}) {
  const start = index * 12 + 2
  const callId = 'call-' + index
  const user = { role: 'user', content: 'request ' + index }
  if (options.image) {
    user.images = [options.image]
    user.imageInputId = 'turn-' + index
  }
  const messages = [user]
  if (options.tool)
    messages.push(
      {
        role: 'assistant',
        content: '',
        toolCalls: [{ id: callId, name: options.tool, argumentsJson: '{}' }],
      },
      {
        role: 'tool',
        callId,
        content: 'tool evidence ' + index,
        ...(options.error && { isError: true, errorCode: options.error }),
      },
      { role: 'user', content: 'applied steer ' + index },
    )
  const answer = { role: 'assistant', content: 'answer ' + index + ' ' }
  messages.push(answer)
  const padded = options.tool && !options.longAnswer ? messages[2] : answer
  padded.content += 'x'.repeat(cost - (bytes(messages) - 1))
  return Object.freeze({
    inputId: 'turn-' + index,
    admitted: start - 1,
    start,
    end: start + messages.length,
    revisions: Object.freeze(messages.map((_, i) => (i === 0 ? start - 1 : start + i))),
    messages: Object.freeze(messages.map(Object.freeze)),
    ...(options.source && { sourceSessionId: options.source }),
  })
}

function assertBudget(plan, budget) {
  expect(plan.window.budgetBytes).toBe(budget)
  const attachmentBytes = plan.messages.reduce(
    (sum, message) =>
      sum +
      (message.imageDelivery === 'reference'
        ? 0
        : (message.images ?? []).reduce((n, image) => n + 4 * Math.ceil(image.bytes / 3), 0)),
    0,
  )
  expect(plan.window.selectedBytes).toBe(bytes(plan.messages) + attachmentBytes)
  expect(plan.window.selectedBytes).toBeLessThanOrEqual(budget)
  if (plan.window.retention) {
    const { leadingTurns, recentTurns, leadingBytes, recentBytes, headroomBytes } = plan.window.retention
    expect(leadingTurns + recentTurns).toBe(plan.window.includedTurns)
    expect(leadingBytes + recentBytes + (plan.messages.length ? 1 : 2)).toBe(plan.window.selectedBytes)
    expect(headroomBytes).toBe(budget - plan.window.selectedBytes)
  }
}

it('keeps a lean leading prefix at the synthetic first overflow and leaves room for four handoffs', async () => {
  const configured = 98304
  const summary = { role: 'assistant', content: 'synthetic fixed summary' }
  summary.content += 's'.repeat(4097 - bytes([summary]))
  const cap = configured - (bytes([summary]) - 1)
  const turns = Array.from({ length: 47 }, (_, i) =>
    completed(i, i >= 1 && i <= 14 ? (i === 14 ? 2090 : 2091) : 1880),
  )
  const select = boundedHistory(configured, { stablePrefix: true })
  const current = owner({ maxHistoryBytes: cap })
  expect(await select(turns, current)).toBeUndefined()
  const previous = turns.at(-1)
  const overflow = completed(47, 8469, { tool: 'read_file', longAnswer: true })
  turns.push(overflow)
  const after = await select(turns, current)
  const before = [summary, ...turns.slice(0, -1).flatMap((turn) => turn.messages)]
  const afterWithSummary = [summary, ...after.messages]
  let common = 0
  while (before[common] === afterWithSummary[common]) common++
  expect(bytes(before)).toBe(95410)
  expect(cap).toBe(94208)
  expect(bytes(afterWithSummary)).toBeLessThanOrEqual(74606)
  expect(common).toBeGreaterThanOrEqual(59)
  expect(after.messages.slice(-previous.messages.length - overflow.messages.length)).toEqual([
    ...previous.messages,
    ...overflow.messages,
  ])
  expect(after.window.retention).toMatchObject({ version: 1, strategy: 'prefix-and-recent', recentTurns: 2 })
  assertBudget(after, cap)
  let last = after
  for (let i = 48; i < 52; i++) {
    const next = completed(i, 1880)
    turns.push(next)
    const plan = await select(turns, { ...current, text: 'unrelated input ' + i })
    expect(plan.window.checkpoint).toBe(after.window.checkpoint)
    expect(plan.messages).toEqual([...last.messages, ...next.messages])
    assertBudget(plan, cap)
    last = plan
  }
  const cold = await boundedHistory(configured, { stablePrefix: true })(turns, current)
  expect({ messages: cold.messages, window: cold.window }).toEqual({
    messages: last.messages,
    window: last.window,
  })
})

it('rotates out stale blocks on a sustained tool stream and retains chronological complete exchanges', async () => {
  const cap = 12800
  const select = boundedHistory(cap, { stablePrefix: true })
  const turns = Array.from({ length: 110 }, (_, i) =>
    completed(i, 700 + ((i * 421) % 1100), {
      tool: i % 2 ? 'edit_file' : 'read_file',
      error: i % 3 === 0 ? 'FIXTURE_FAILURE' : undefined,
    }),
  )
  let previous, firstWindow, last
  let multipleAppends = 0
  let appendRun = 0
  let aggregate = 0
  for (let n = 1; n <= turns.length; n++) {
    const slice = turns.slice(0, n)
    const warm = await select(slice, owner({ text: 'edit follow-up ' + n }))
    if (!warm) continue
    assertBudget(warm, cap)
    aggregate += warm.window.selectedBytes
    firstWindow ??= warm
    const retained = new Set(warm.messages)
    const ordered = []
    for (const turn of slice) {
      const present = turn.messages.filter((message) => retained.has(message))
      if (present.some((message) => message.role === 'tool')) expect(present).toEqual(turn.messages)
      ordered.push(...present)
    }
    expect(warm.messages).toEqual(ordered)
    expect(warm.messages.slice(-turns[n - 1].messages.length)).toEqual(turns[n - 1].messages)
    expect(warm.messages).toContain(turns[n - 2].messages[2])
    if (previous?.window.checkpoint === warm.window.checkpoint) {
      appendRun++
      expect(warm.messages).toEqual([...previous.messages, ...turns[n - 1].messages])
      multipleAppends = Math.max(multipleAppends, appendRun)
    } else {
      appendRun = 0
      const cold = await boundedHistory(cap, { stablePrefix: true })(slice, owner())
      expect(cold.messages).toEqual(warm.messages)
      expect(cold.window).toEqual(warm.window)
    }
    previous = last = warm
  }
  expect(multipleAppends).toBeGreaterThanOrEqual(3)
  expect(last.messages).toContain(turns[0].messages[0])
  expect(last.messages).not.toContain(turns[0].messages[2])
  for (const turn of turns.slice(1, 35))
    for (const message of turn.messages) expect(last.messages).not.toContain(message)
  expect(firstWindow.window.retention.leadingTurns).toBeGreaterThan(1)
  expect(aggregate).toBeLessThan((turns.length - firstWindow.window.completedTurns + 1) * cap * 0.88)
})

it('keeps an affordable opening dialogue above one eighth after rotating the older block', async () => {
  const cap = 2400
  const opening = completed(0, 1250, { tool: 'edit_file', longAnswer: true })
  const dialogue = [opening.messages[0], ...opening.messages.slice(-2)]
  const turns = [opening, ...Array.from({ length: 39 }, (_, i) => completed(i + 1, 330))]
  const select = boundedHistory(cap, { stablePrefix: true })
  expect(bytes(dialogue) - 1).toBeGreaterThan(Math.floor((cap - 1) / 8))
  const check = async (size, suffix) => {
    const native = [...turns, ...suffix]
    const current = owner({ maxHistoryBytes: size, fitReason: 'request-bytes' })
    const warm = await select(native, current)
    const cold = await boundedHistory(cap, { stablePrefix: true })(native, current)
    assertBudget(warm, size)
    expect(warm.messages).toEqual(cold.messages)
    expect(warm.window).toEqual(cold.window)
    expect(warm.messages.slice(0, dialogue.length)).toEqual(dialogue)
    expect(warm.messages).not.toContain(opening.messages[2])
    expect(warm.messages).not.toContain(turns[2].messages[0])
    expect(warm.messages.slice(-native.at(-1).messages.length)).toEqual(native.at(-1).messages)
    return warm.messages
  }
  const withPair = await check(2400, [])
  expect(withPair.slice(-4)).toEqual(turns.slice(-2).flatMap((turn) => turn.messages))

  const latest = completed(40, 1200)
  expect(bytes([...dialogue, ...latest.messages])).toBeLessThanOrEqual(2400)
  expect(bytes([...dialogue, ...turns.at(-1).messages, ...latest.messages])).toBeGreaterThan(2400)
  const tight = await check(2400, [latest])
  expect(tight).not.toContain(turns.at(-1).messages[0])
})

it('restores a displaced opening at exact fit even when an ordinary append would fit without it', async () => {
  const opening = completed(80, 850, { source: 'ancestor' })
  const middle = completed(1, 700)
  const latest = completed(2, 350)
  const expected = [...opening.messages, ...latest.messages]
  const cap = bytes(expected)
  const select = boundedHistory(2400, { stablePrefix: true })
  const current = owner({ maxHistoryBytes: cap, fitReason: 'request-bytes' })
  const before = await select([opening, middle], current)
  expect(before.messages).toEqual(middle.messages)
  expect(bytes([...middle.messages, ...latest.messages]) - 1).toBe(Math.floor(((cap - 1) * 7) / 8))
  const history = [opening, middle, latest]
  const warm = await select(history, current)
  const cold = await boundedHistory(2400, { stablePrefix: true })(history, current)
  expect(warm.messages).toEqual(expected)
  expect(cold.messages).toEqual(expected)
  expect(warm.window).toEqual(cold.window)
  expect(warm.window).toMatchObject({
    selectedBytes: cap,
    throughRevision: latest.end,
    displaced: { sourceSessionId: 'local', inputId: middle.inputId, end: middle.end },
    retention: { headroomBytes: 0 },
  })
})

it('keeps oversized dialogue, applied steer and image references under changing fit caps', async () => {
  const image = { sha256: 'c'.repeat(64), mediaType: 'image/png', bytes: 15000, width: 12, height: 12 }
  const first = completed(0, 500, { tool: 'read_file' })
  const prior = completed(1, 1800, { tool: 'edit_file', error: 'EDIT_FAILED' })
  const latest = completed(2, 18000, { tool: 'read_file', image })
  const native = [first, prior, latest]
  const select = boundedHistory(7000, { stablePrefix: true })
  for (const cap of [7000, 1200, 2, 4400, 7000]) {
    const current = owner({ maxHistoryBytes: cap, fitReason: 'request-bytes' })
    const plan = await select(native, current)
    const cold = await boundedHistory(7000, { stablePrefix: true })(native, current)
    expect(plan.messages).toEqual(cold.messages)
    expect(plan.window).toEqual(cold.window)
    assertBudget(plan, cap)
    expect(plan.window.reason).toBe('request-bytes')
    expect(plan.window.previousTurn).toMatchObject({
      lastUser: latest.revisions.at(-2),
      end: latest.end,
      retained: cap === 2 ? 'archived' : 'dialogue',
    })
    if (cap > 2) {
      expect(plan.messages.slice(-3)).toEqual([
        { ...latest.messages[0], imageDelivery: 'reference' },
        ...latest.messages.slice(-2),
      ])
    }
  }
  expect(latest.messages[0].imageDelivery).toBeUndefined()
})

it('keeps recall on original fork and local revisions even when a handoff is too large', async () => {
  const inherited = completed(0, 1900, { source: 'ancestor', tool: 'read_file' })
  const local = completed(0, 9000, { longAnswer: true })
  const current = owner()
  const plan = await boundedHistory(600, { stablePrefix: true })([inherited, local], current)
  expect(plan.window.previousTurn).toMatchObject({ end: local.end, retained: 'archived' })
  expect(plan.window.displaced).toEqual({
    sourceSessionId: 'ancestor',
    inputId: inherited.inputId,
    end: inherited.end,
  })
  const reader = plan.tools.find((tool) => tool.definition.name === 'read_history')
  const execute = async (args) =>
    JSON.parse(
      (
        await reader.execute(args, {
          ...current,
          request: current.start + 1,
          callId: 'recall',
        })
      ).content,
    )
  expect((await execute({ previous: true })).source).toBe('local')
  expect(await execute({ source: 'ancestor', revision: inherited.revisions[2] })).toMatchObject({
    source: 'ancestor',
    text: inherited.messages[2].content,
  })
})

it('does not select a window below the cap and honors cancellation before planning', async () => {
  const turn = completed(0, 600, { tool: 'edit_file', error: 'EDIT_FAILED' })
  const budget = bytes(turn.messages)
  const compact = boundedHistory(budget)
  const stable = boundedHistory(budget, { stablePrefix: true })
  expect(await compact([turn], owner())).toBeUndefined()
  expect(await stable([turn], owner())).toBeUndefined()
  const controller = new AbortController()
  controller.abort(new Error('selector cancelled'))
  await expect(stable([turn], owner({ signal: controller.signal }))).rejects.toThrow('selector cancelled')
})
