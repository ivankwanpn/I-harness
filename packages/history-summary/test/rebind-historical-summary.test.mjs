import { expect, test } from 'vitest'
import { prepareHistorySummary, rebindHistoricalSummary } from '@ih-neo/history-summary'

const sessionId = 'survey'
const oldBirth = 'journal-origin'
const newBirth = 'journal-relocated'
const recipeId = 'field-notes/v2'
const text = '  保留原文\r\ne\u0301 🙂  '

function exchange(index) {
  const admitted = index * 10 + 1
  return {
    inputId: `entry-${index}`,
    admitted,
    start: admitted + 1,
    end: admitted + 6,
    revisions: [admitted, admitted + 6],
    messages: [
      { role: 'user', content: `Inspect plot ${index}.` },
      { role: 'assistant', content: 'Recorded.' },
    ],
  }
}

function inheritedExchange() {
  const turn = { ...exchange(0), sourceSessionId: 'earlier-survey' }
  turn.revisions.splice(1, 0, 3, 4)
  turn.messages.splice(
    1,
    0,
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'read', name: 'readPlot', argumentsJson: '{"plot":0}' }],
    },
    { role: 'tool', content: 'Sensor offline.', callId: 'read', isError: true, errorCode: 'OFFLINE' },
  )
  turn.messages[0].timestamp = '2026-01-01T00:00:00.000Z'
  return turn
}

async function fixture({ size = 3, cut = 1, budgeted = true } = {}) {
  const originalTurns = [inheritedExchange(), ...Array.from({ length: size - 1 }, (_, i) => exchange(i + 1))]
  const through = originalTurns[cut]
  const maxSummaryBytes = budgeted ? Buffer.byteLength(text) : undefined
  const options = { sessionId, completed: originalTurns, through, recipeId, maxSummaryBytes }
  const original = prepareHistorySummary({ ...options, sessionBirth: oldBirth })
  const { summary } = await original.generate({ summarize: () => ({ complete: true, text }) })
  const input = {
    record: JSON.parse(JSON.stringify(summary)),
    sessionId,
    oldBirth,
    newBirth,
    originalTurns,
    relocatedTurns: structuredClone(originalTurns),
  }
  return { input, options, original }
}

test('rebinds a 358-message projection and restores the exact summary under only the new birth', async () => {
  const { input, options, original } = await fixture({ size: 178, cut: 159 })
  const { record, relocatedTurns } = input
  const message = relocatedTurns[0].messages[0]
  relocatedTurns[0].messages[0] = Object.fromEntries(Object.entries(message).reverse())
  expect(relocatedTurns.flatMap((turn) => turn.messages)).toHaveLength(358)
  const before = structuredClone(input)

  const receipt = rebindHistoricalSummary(input)
  const relocated = prepareHistorySummary({ ...options, completed: relocatedTurns, sessionBirth: newBirth })
  expect(receipt.original).toEqual({
    key: record.key,
    source: record.source,
    recordSha256: record.recordSha256,
  })
  expect(receipt.summary).toMatchObject({
    key: relocated.key,
    source: { ...record.source, sessionBirth: newBirth, sha256: relocated.source.sha256 },
    recipeId,
    maxSummaryBytes: Buffer.byteLength(text),
    text,
  })
  expect(receipt.summary.key).not.toBe(record.key)
  expect(receipt.summary.source.sha256).not.toBe(record.source.sha256)
  expect(receipt.summary.recordSha256).not.toBe(record.recordSha256)
  expect(relocated.restore(JSON.parse(JSON.stringify(receipt.summary)))).toEqual(receipt.summary)
  expect(original.restore(receipt.summary)).toBeUndefined()
  expect(relocated.restore(record)).toBeUndefined()
  expect(original.restore(record)).toEqual(record)
  for (const value of [
    receipt,
    receipt.original,
    receipt.original.source,
    receipt.summary,
    receipt.summary.source,
  ]) {
    expect(Object.isFrozen(value)).toBe(true)
  }
  expect(input).toEqual(before)
})

test('preserves an inherited cut and an omitted budget', async () => {
  const { input, options } = await fixture({ cut: 0, budgeted: false })
  const { summary } = rebindHistoricalSummary(input)
  expect(summary.source.through.sourceSessionId).toBe('earlier-survey')
  expect(summary).not.toHaveProperty('maxSummaryBytes')
  expect(prepareHistorySummary({ ...options, sessionBirth: newBirth }).restore(summary)).toEqual(summary)
})

test.each([
  [
    'message text',
    (turns) => {
      turns[0].messages[0].content += ' '
    },
  ],
  [
    'timestamp metadata',
    (turns) => {
      turns[0].messages[0].timestamp = '2026-01-02T00:00:00.000Z'
    },
  ],
  [
    'tool arguments',
    (turns) => {
      turns[0].messages[1].toolCalls[0].argumentsJson = '{"plot":1}'
    },
  ],
  [
    'tool result metadata',
    (turns) => {
      turns[0].messages[2].errorCode = 'TIMEOUT'
    },
  ],
  [
    'message revision',
    (turns) => {
      turns[0].revisions[2] += 1
    },
  ],
  [
    'turn order',
    (turns) => {
      ;[turns[0], turns[1]] = [turns[1], turns[0]]
    },
  ],
  [
    'source session',
    (turns) => {
      turns[0].sourceSessionId = 'different-survey'
    },
  ],
  [
    'suffix text',
    (turns) => {
      turns[2].messages[1].content += ' '
    },
  ],
  [
    'missing suffix',
    (turns) => {
      turns.pop()
    },
  ],
])('rejects changed %s in the relocated projection', async (_label, edit) => {
  const { input } = await fixture()
  edit(input.relocatedTurns)
  expect(rebindHistoricalSummary(input)).toBeUndefined()
})

test('rejects matching projections from the wrong source and matching projections without the cut', async () => {
  const { input } = await fixture()
  const wrongTurns = structuredClone(input.originalTurns)
  wrongTurns[0].messages[0].content = 'Unrelated input with the same coordinates and counts.'
  const noCut = [input.originalTurns[0], input.originalTurns[2]]
  for (const turns of [wrongTurns, noCut]) {
    expect(rebindHistoricalSummary({ ...input, originalTurns: turns, relocatedTurns: turns })).toBeUndefined()
  }
})

test('rejects the wrong owner, invalid births, and invalid original records', async () => {
  const { input, options } = await fixture()
  const { record } = input
  const birthless = await prepareHistorySummary(options).generate({
    summarize: () => ({ complete: true, text }),
  })
  for (const overrides of [
    { sessionId: 'wrong-session' },
    { oldBirth: 'wrong-journal' },
    { newBirth: oldBirth },
    { oldBirth: undefined },
    { newBirth: '  ' },
    { record: birthless.summary },
    { record: null },
    { record: { ...record, text: text.trim() } },
    { record: { ...record, recipeId: 'different-recipe' } },
    { record: { ...record, maxSummaryBytes: record.maxSummaryBytes - 1 } },
    { record: { ...record, source: { ...record.source, sha256: '0'.repeat(64) } } },
  ]) {
    expect(rebindHistoricalSummary({ ...input, ...overrides })).toBeUndefined()
  }
})
