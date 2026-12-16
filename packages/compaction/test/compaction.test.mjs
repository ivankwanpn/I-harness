import { expect, test, vi } from 'vitest'
import {
  COMPACTION_SUMMARY_PREFIX,
  COMPACTION_SUMMARY_SUFFIX,
  DEFAULT_COMPACTION_SETTINGS,
  IMAGE_TOKEN_ESTIMATE,
  SUMMARIZATION_PROMPT,
  SUMMARIZATION_SYSTEM_PROMPT,
  UPDATE_SUMMARIZATION_PROMPT,
  applyCompaction,
  automaticSummaryPrompt,
  summaryInstructions,
  summaryPrompt,
  summaryTranscriptPrompt,
  buildCompactionSummaryRequest,
  compact,
  compactionSummaryMessage,
  compactionThreshold,
  estimateConversationTokens,
  estimateTokens,
  estimateTurnTokens,
  findCutPoint,
  prepareCompaction,
  serializeConversation,
  shouldCompact,
  turnBoundary,
} from '@ih-neo/compaction'

const pad = (chars, fill = 'x') => fill.repeat(chars)

function completed(index, messages, options = {}) {
  const start = index * 100 + 2
  const revisions = messages.map((_, i) => (i === 0 ? start - 1 : start + i))
  return {
    inputId: 'turn-' + index,
    admitted: start - 1,
    start,
    end: start + messages.length,
    revisions,
    messages,
    ...(options.sourceSessionId && { sourceSessionId: options.sourceSessionId }),
  }
}

function exchange(index, answerChars = 400, options = {}) {
  return completed(
    index,
    [
      { role: 'user', content: 'request ' + index + ' ' + pad(400) },
      { role: 'assistant', content: 'answer ' + index + ' ' + pad(answerChars) },
    ],
    options,
  )
}

function toolExchange(index, resultChars = 400, options = {}) {
  const callId = 'call-' + index
  return completed(
    index,
    [
      { role: 'user', content: 'inspect ' + index + ' ' + pad(400) },
      {
        role: 'assistant',
        content: '',
        toolCalls: [
          { id: callId, name: 'read_file', argumentsJson: JSON.stringify({ path: 'file-' + index + '.txt' }) },
        ],
      },
      { role: 'tool', callId, content: 'result ' + index + ' ' + pad(resultChars) },
      { role: 'assistant', content: 'finished ' + index + ' ' + pad(400) },
    ],
    options,
  )
}

test('estimateTokens keeps the chars/4 heuristic for public messages', () => {
  expect(estimateTokens({ role: 'user', content: 'abcd' })).toBe(1)
  expect(estimateTokens({ role: 'user', content: 'abcde' })).toBe(2)
  expect(estimateTokens({ role: 'user', content: 'abcd', images: [{}] })).toBe(
    Math.ceil((4 + IMAGE_TOKEN_ESTIMATE * 4) / 4),
  )
  expect(
    estimateTokens({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c1', name: 'read_file', argumentsJson: '{"path":"a"}' }],
    }),
  ).toBe(Math.ceil(('read_file'.length + '{"path":"a"}'.length) / 4))
  expect(estimateTokens({ role: 'tool', callId: 'c1', content: '1234567890' })).toBe(3)
  expect(
    estimateConversationTokens([
      { role: 'user', content: 'abcd' },
      { role: 'assistant', content: '12345678' },
    ]),
  ).toBe(3)
})

test('estimateTurnTokens sums the turn and ignores revision bookkeeping', () => {
  const turn = exchange(0, 400)
  expect(estimateTurnTokens(turn)).toBe(estimateConversationTokens(turn.messages))
  expect(estimateTurnTokens(turn)).toBeGreaterThan(100)
})

test('compactionThreshold subtracts the reserve and shouldCompact compares against it', () => {
  const settings = { enabled: true, reserveTokens: 10_000, keepRecentTokens: 20_000 }
  expect(compactionThreshold(100_000, settings)).toBe(90_000)
  expect(shouldCompact(90_000, 100_000, settings)).toBe(false)
  expect(shouldCompact(90_001, 100_000, settings)).toBe(true)
  expect(() => compactionThreshold(0, settings)).toThrow(RangeError)
})

test('shouldCompact fires only above the reserved threshold and respects disabled', () => {
  const settings = { enabled: true, reserveTokens: 10_000, keepRecentTokens: 20_000 }
  expect(shouldCompact(95_000, 100_000, settings)).toBe(true)
  expect(shouldCompact(90_000, 100_000, settings)).toBe(false)
  expect(shouldCompact(95_000, 100_000, { ...settings, enabled: false })).toBe(false)
  expect(() => shouldCompact(-1, 100_000)).toThrow(RangeError)
  expect(() => shouldCompact(1, 0)).toThrow(RangeError)
  expect(DEFAULT_COMPACTION_SETTINGS).toEqual({
    enabled: true,
    reserveTokens: 16_384,
    keepRecentTokens: 20_000,
  })
})

test('findCutPoint keeps whole completed turns and never splits tool exchanges', () => {
  const turns = [exchange(0), exchange(1), toolExchange(2), exchange(3)]
  const perTurn = turns.map(estimateTurnTokens)
  const total = perTurn.reduce((sum, n) => sum + n, 0)

  const all = findCutPoint(turns, total + 1)
  expect(all).toEqual({ firstKeptIndex: 0, keptTokens: total, keepAll: true })

  const cut = findCutPoint(turns, perTurn.at(-1))
  expect(cut.firstKeptIndex).toBe(3)
  expect(cut.keepAll).toBe(false)
  expect(cut.keptTokens).toBe(perTurn.at(-1))

  const two = findCutPoint(turns, perTurn.at(-1) + perTurn.at(-2))
  expect(two.firstKeptIndex).toBe(2)
  expect(two.keptTokens).toBe(perTurn.at(-1) + perTurn.at(-2))
})

test('findCutPoint keeps the newest turn when it alone exceeds the recent budget', () => {
  const turns = [exchange(0), exchange(1), exchange(2, 8_000)]
  const cut = findCutPoint(turns, 10)
  expect(cut.firstKeptIndex).toBe(2)
  expect(cut.keepAll).toBe(false)
  expect(cut.keptTokens).toBe(estimateTurnTokens(turns[2]))
})

test('findCutPoint starts at startIndex for an already compacted prefix', () => {
  const turns = Array.from({ length: 5 }, (_, i) => exchange(i))
  const perTurn = estimateTurnTokens(turns[0])
  const cut = findCutPoint(turns, perTurn, 2)
  expect(cut.firstKeptIndex).toBe(4)
  expect(cut.keptTokens).toBe(perTurn)
  expect(() => findCutPoint(turns, 10, -1)).toThrow(RangeError)
  expect(() => findCutPoint(turns, 10, 6)).toThrow(RangeError)
  expect(() => findCutPoint(turns, -1)).toThrow(RangeError)
})

test('prepareCompaction folds the older prefix and keeps the recent suffix verbatim', () => {
  const turns = [exchange(0), exchange(1), exchange(2), exchange(3)]
  const perTurn = estimateTurnTokens(turns[0])
  const preparation = prepareCompaction({
    completed: turns,
    settings: { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: perTurn },
  })
  expect(preparation).toBeDefined()
  expect(preparation.firstKeptIndex).toBe(3)
  expect(preparation.firstKept).toEqual(turnBoundary(turns[3]))
  expect(preparation.turnsToSummarize).toEqual(turns.slice(0, 3))
  expect(preparation.messagesToSummarize).toEqual(turns.slice(0, 3).flatMap((turn) => turn.messages))
  expect(preparation.previousSummary).toBeUndefined()
  expect(preparation.tokensBefore).toBe(turns.reduce((sum, turn) => sum + estimateTurnTokens(turn), 0))
  expect(preparation.coveredTurns).toBe(3)

  expect(
    prepareCompaction({
      completed: turns,
      settings: { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: perTurn * 10 },
    }),
  ).toBeUndefined()
})

test('prepareCompaction does not treat system prompt text as an exchange', () => {
  const turns = [exchange(0), toolExchange(1)]
  const preparation = prepareCompaction({
    completed: turns,
    settings: { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
  })
  expect(preparation?.firstKept).toEqual(turnBoundary(turns[1]))
  expect(preparation?.turnsToSummarize).toEqual([turns[0]])
})

test('prepareCompaction with a previous checkpoint only re-summarizes turns kept after its cut', () => {
  const turns = Array.from({ length: 7 }, (_, i) => exchange(i))
  const perTurn = estimateTurnTokens(turns[0])
  const previous = {
    summary: 'Earlier checkpoint.',
    firstKept: turnBoundary(turns[2]),
  }

  expect(
    prepareCompaction({
      completed: turns,
      previous,
      settings: { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: perTurn * 10 },
    }),
  ).toBeUndefined()

  const preparation = prepareCompaction({
    completed: turns,
    previous,
    settings: { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: perTurn },
  })
  expect(preparation).toBeDefined()
  expect(preparation.firstKeptIndex).toBe(6)
  expect(preparation.turnsToSummarize).toEqual(turns.slice(2, 6))
  expect(preparation.previousSummary).toBe('Earlier checkpoint.')
  expect(preparation.coveredTurns).toBe(4)
  expect(preparation.messagesToSummarize).not.toContainEqual(
    expect.objectContaining({ content: turns[0].messages[0].content }),
  )
  expect(preparation.tokensBefore).toBe(
    Math.ceil('Earlier checkpoint.'.length / 4) +
      turns.slice(2).reduce((sum, turn) => sum + estimateTurnTokens(turn), 0),
  )
})

test('prepareCompaction rejects an absent previous boundary and malformed turns', () => {
  const turns = [exchange(0), exchange(1)]
  expect(() =>
    prepareCompaction({
      completed: turns,
      previous: { summary: 'x', firstKept: { inputId: 'missing', end: 1 } },
    }),
  ).toThrow(RangeError)

  const unmatched = completed(0, [
    { role: 'user', content: 'read it' },
    { role: 'assistant', content: '', toolCalls: [{ id: 'call-x', name: 'read_file', argumentsJson: '{}' }] },
    { role: 'assistant', content: 'done early' },
  ])
  expect(() => prepareCompaction({ completed: [unmatched] })).toThrow(TypeError)

  const badEnd = completed(0, [
    { role: 'user', content: 'read it' },
    { role: 'assistant', content: 'done' },
  ])
  badEnd.end = 0
  expect(() => prepareCompaction({ completed: [badEnd] })).toThrow(TypeError)
})

test('prepareCompaction accepts applied user steering inside a completed turn', () => {
  const turn = completed(0, [
    { role: 'user', content: 'start ' + pad(400) },
    { role: 'assistant', content: 'partial' },
    { role: 'user', content: 'steer ' + pad(400) },
    { role: 'assistant', content: 'final' },
  ])
  const later = exchange(1)
  const preparation = prepareCompaction({
    completed: [turn, later],
    settings: { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
  })
  expect(preparation?.turnsToSummarize).toEqual([turn])
  expect(preparation?.firstKept).toEqual(turnBoundary(later))
})

test('turnBoundary preserves inherited source session identity and validates coordinates', () => {
  const local = exchange(0)
  expect(turnBoundary(local)).toEqual({ inputId: local.inputId, end: local.end })
  const inherited = exchange(1, 400, { sourceSessionId: 'source-a' })
  expect(turnBoundary(inherited)).toEqual({
    sourceSessionId: 'source-a',
    inputId: inherited.inputId,
    end: inherited.end,
  })
  expect(() => turnBoundary({ inputId: '', end: 1 })).toThrow(TypeError)
  expect(() => turnBoundary({ inputId: 'x', end: 1.5 })).toThrow(TypeError)
})

test('serializeConversation renders roles, tool calls, and tool results as text', () => {
  const text = serializeConversation([
    { role: 'user', content: 'hello' },
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'c1', name: 'read_file', argumentsJson: '{"path":"a.txt","limit":2}' }],
    },
    { role: 'tool', callId: 'c1', content: 'result' },
    { role: 'assistant', content: 'done' },
  ])
  expect(text).toBe(
    '[User]: hello\n\n[Assistant tool calls]: read_file(path="a.txt", limit=2)\n\n[Tool result]: result\n\n[Assistant]: done',
  )
})

test('serializeConversation truncates long tool results and preserves surrogate pairs', () => {
  const long = serializeConversation([
    { role: 'tool', callId: 'c1', content: 'x'.repeat(2_500) },
  ])
  expect(long).toBe(
    '[Tool result]: ' + 'x'.repeat(2_000) + '\n\n[... 500 more characters truncated]',
  )
  const emoji = serializeConversation([
    { role: 'tool', callId: 'c2', content: 'a'.repeat(1_999) + '😀' + 'tail' },
  ])
  expect(emoji).toContain('[... 6 more characters truncated]')
  expect(emoji).not.toMatch(/[\ud800-\udbff]\n\n\[\.\.\./)
})

test('buildCompactionSummaryRequest uses the initial or update prompt and custom focus', () => {
  const messages = [
    { role: 'user', content: 'remember the ledger' },
    { role: 'assistant', content: 'noted' },
  ]
  const signal = new AbortController().signal
  const initial = buildCompactionSummaryRequest(
    { messagesToSummarize: messages },
    { signal },
  )
  expect(initial.system).toBe(SUMMARIZATION_SYSTEM_PROMPT)
  expect(initial.transcript).toBe(serializeConversation(messages))
  expect(initial.prompt).toContain('<conversation>\n' + initial.transcript + '\n</conversation>')
  expect(initial.prompt).not.toContain('<previous-summary>')
  expect(initial.prompt.endsWith(SUMMARIZATION_PROMPT)).toBe(true)
  expect(initial).not.toHaveProperty('previousSummary')

  const updated = buildCompactionSummaryRequest(
    { messagesToSummarize: messages, previousSummary: 'Old summary.' },
    { signal, customInstructions: '  keep exact file names  ' },
  )
  expect(updated.previousSummary).toBe('Old summary.')
  expect(updated.customInstructions).toBe('keep exact file names')
  expect(updated.prompt).toContain('<previous-summary>\nOld summary.\n</previous-summary>')
  expect(updated.prompt).toContain(UPDATE_SUMMARIZATION_PROMPT)
  expect(updated.prompt).toContain('\n\nAdditional focus: keep exact file names')
  expect(() => buildCompactionSummaryRequest({ messagesToSummarize: messages }, {})).toThrow(TypeError)
})

test('compact passes the prepared request to the summarizer and returns the checkpoint', async () => {
  const turns = [exchange(0), exchange(1), exchange(2)]
  const perTurn = estimateTurnTokens(turns[0])
  const preparation = prepareCompaction({
    completed: turns,
    settings: { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: perTurn },
  })
  expect(preparation).toBeDefined()
  const summarize = vi.fn(async () => '## Goal\nContinue the work.')
  const controller = new AbortController()
  const result = await compact(preparation, {
    summarize,
    signal: controller.signal,
    customInstructions: 'focus',
  })
  expect(summarize).toHaveBeenCalledTimes(1)
  const request = summarize.mock.calls[0][0]
  expect(request.signal).toBe(controller.signal)
  expect(request.transcript).toContain('[User]:')
  expect(result).toEqual({
    summary: '## Goal\nContinue the work.',
    firstKept: preparation.firstKept,
    tokensBefore: preparation.tokensBefore,
    coveredTurns: preparation.coveredTurns,
  })
})

test('compact rejects unfinished or blank summaries and honors prior cancellation', async () => {
  const turns = [exchange(0), exchange(1)]
  const preparation = prepareCompaction({
    completed: turns,
    settings: { ...DEFAULT_COMPACTION_SETTINGS, keepRecentTokens: 1 },
  })
  expect(preparation).toBeDefined()
  const signal = new AbortController().signal

  await expect(compact(preparation, { signal, summarize: () => undefined })).rejects.toMatchObject({
    code: 'COMPACTION_SUMMARY_INCOMPLETE',
  })
  await expect(compact(preparation, { signal, summarize: () => '   ' })).rejects.toMatchObject({
    code: 'COMPACTION_SUMMARY_EMPTY',
  })

  const controller = new AbortController()
  controller.abort(new Error('stopped'))
  const summarize = vi.fn(() => 'never called')
  await expect(
    compact(preparation, { signal: controller.signal, summarize }),
  ).rejects.toBe(controller.signal.reason)
  expect(summarize).not.toHaveBeenCalled()
})

test('compactionSummaryMessage wraps the checkpoint in a user summary message', () => {
  const message = compactionSummaryMessage('The north bed was measured.')
  expect(message.role).toBe('user')
  expect(message.content).toBe(
    COMPACTION_SUMMARY_PREFIX + 'The north bed was measured.' + COMPACTION_SUMMARY_SUFFIX,
  )
  expect(() => compactionSummaryMessage('   ')).toThrow(TypeError)
})

test('applyCompaction projects the summary followed by every kept turn verbatim', () => {
  const turns = [exchange(0), toolExchange(1), exchange(2)]
  const applied = applyCompaction(turns, {
    summary: 'Earlier work is complete.',
    firstKept: turnBoundary(turns[1]),
  })
  expect(applied).toBeDefined()
  expect(applied.firstKeptIndex).toBe(1)
  expect(applied.coveredTurns).toBe(1)
  expect(applied.keptTurns).toBe(2)
  expect(applied.messages[0]).toEqual(compactionSummaryMessage('Earlier work is complete.'))
  expect(applied.messages.slice(1)).toEqual(turns.slice(1).flatMap((turn) => turn.messages))
})

test('applyCompaction supports a summary covering every completed turn and rejects a stale boundary', () => {
  const turns = [exchange(0), exchange(1)]
  const all = applyCompaction(turns, { summary: 'Everything so far.', firstKept: null })
  expect(all).toMatchObject({ firstKeptIndex: 2, coveredTurns: 2, keptTurns: 0 })
  expect(all.messages).toHaveLength(1)
  expect(
    applyCompaction(turns, { summary: 'Missing boundary.', firstKept: { inputId: 'gone', end: 9 } }),
  ).toBeUndefined()
  expect(() => applyCompaction(turns, { summary: '', firstKept: null })).toThrow(TypeError)
})

test('summaryInstructions include the structured prompt and optional byte cap', () => {
  expect(summaryPrompt).toContain(SUMMARIZATION_PROMPT)
  expect(automaticSummaryPrompt).toContain(SUMMARIZATION_PROMPT)
  expect(summaryInstructions()).toBe(summaryPrompt)
  expect(summaryInstructions(4096)).toContain('4096 UTF-8 bytes')
  expect(summaryInstructions(4096, true)).toBe(automaticSummaryPrompt + ' Keep the summary within 4096 UTF-8 bytes.')
  expect(summaryInstructions(4096, false, ' focus on the ledger ')).toContain(
    '\n\nAdditional focus: focus on the ledger',
  )
  expect(summaryInstructions(undefined, true, 'keep SHAs')).toBe(
    automaticSummaryPrompt + '\n\nAdditional focus: keep SHAs',
  )
})

test('summaryTranscriptPrompt renders full and incremental transcripts as conversation text', () => {
  const full = JSON.stringify({
    kind: 'historical-transcript',
    version: 1,
    turns: [
      {
        messages: [
          { role: 'user', content: 'remember the ledger' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'c1', name: 'read_file', argumentsJson: '{"path":"ledger.txt"}' }],
          },
          { role: 'tool', callId: 'c1', content: 'x'.repeat(2_500) },
          { role: 'assistant', content: 'done' },
        ],
      },
    ],
  })
  const rendered = summaryTranscriptPrompt(full)
  expect(rendered).toContain('[User]: remember the ledger')
  expect(rendered).toContain('[Assistant tool calls]: read_file(path="ledger.txt")')
  expect(rendered).toContain('[... 500 more characters truncated]')
  expect(rendered).toContain('[Assistant]: done')
  expect(rendered.startsWith('<conversation>\n')).toBe(true)
  expect(rendered).not.toContain('<previous-summary>')

  const delta = JSON.stringify({
    kind: 'historical-transcript-delta',
    version: 1,
    previous: { kind: 'historical-model-summary', text: 'Old summary.' },
    turns: [{ messages: [{ role: 'user', content: 'next' }, { role: 'assistant', content: 'ok' }] }],
  })
  const updated = summaryTranscriptPrompt(delta)
  expect(updated).toContain('[User]: next')
  expect(updated).toContain('<previous-summary>\nOld summary.\n</previous-summary>')
  expect(() => summaryTranscriptPrompt('not json')).toThrow(TypeError)
  expect(() => summaryTranscriptPrompt(JSON.stringify({ kind: 'other', turns: [] }))).toThrow(TypeError)
  expect(() => summaryTranscriptPrompt(JSON.stringify({ kind: 'historical-transcript-delta', turns: [] }))).toThrow(
    TypeError,
  )
})
