import { expect, it } from 'vitest'
import {
  DEFAULT_COMPACTION_POLICY,
  DEFAULT_TOOL_RESULT_PRUNING,
  IMAGE_TOKEN_ESTIMATE,
  TOOL_RESULT_PRUNE_MARKER,
  applyCompaction,
  boundaryToFlatIndex,
  completedSurface,
  compactionSummaryMessage,
  estimateTokens,
  messageBoundary,
  prepareCompaction,
  prepareHistorySummary,
  prepareIncrementalHistorySummary,
  pruneToolResultText,
  pruneToolResults,
  rebindHistoricalSummary,
  resolveCompactionBudget,
  resolveCompactionBudgetForCapacity,
  shouldCompact,
  summaryInstructions,
  summaryTranscriptPrompt,
  toolPairingBalancedBefore,
  turnBoundary,
} from '../src/index.ts'

const pad = (chars, fill = 'x') => fill.repeat(chars)

function completed(index, messages, options = {}) {
  const start = index * 100 + 2
  const revisions = messages.map((_, i) => (i === 0 ? start - 1 : start + i))
  return {
    inputId: 'turn-' + index,
    admitted: start - 1,
    start,
    end: start + messages.length - 1,
    revisions,
    messages,
    ...(options.sourceSessionId && { sourceSessionId: options.sourceSessionId }),
  }
}

const exchange = (index, chars = 400) =>
  completed(index, [
    { role: 'user', content: `request ${index} ${pad(chars)}` },
    { role: 'assistant', content: `answer ${index} ${pad(chars)}` },
  ])

const toolExchange = (index, resultChars = 2000) => {
  const callId = `call-${index}`
  return completed(index, [
    { role: 'user', content: `inspect ${index}` },
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: callId, name: 'read_file', argumentsJson: '{"path":"a.txt"}' }],
    },
    { role: 'tool', callId, content: `result ${index} ${pad(resultChars)}` },
    { role: 'assistant', content: `finished ${index}` },
  ])
}

it('scales pressure threshold and retained tail with context capacity like DSH', () => {
  const large = resolveCompactionBudget(DEFAULT_COMPACTION_POLICY, { contextWindow: 1_048_576 })
  expect(large.thresholdTokens).toBe(Math.floor(Math.min(1_048_576 * 0.8, 1_048_576 - 65_536)))
  expect(large.retainTokens).toBe(Math.floor(1_048_576 * 0.16))
  expect(shouldCompact(large.thresholdTokens - 1, large)).toBe(false)
  expect(shouldCompact(large.thresholdTokens, large)).toBe(true)

  const reserved = resolveCompactionBudget(DEFAULT_COMPACTION_POLICY, {
    contextWindow: 200_000,
    reservedCompletionTokens: 16_000,
  })
  expect(reserved.thresholdTokens).toBe(Math.min(160_000, 200_000 - 16_000 - 65_536))
  expect(reserved.retainTokens).toBe(Math.floor(184_000 * 0.16))

  expect(
    shouldCompact(999_999, { ...large, policy: { ...DEFAULT_COMPACTION_POLICY, enabled: false } }),
  ).toBe(false)
  expect(() =>
    resolveCompactionBudget({ ...DEFAULT_COMPACTION_POLICY, retainTokens: 900_000 }, { contextWindow: 1_000_000 }),
  ).toThrow(/retainTokens/)
  expect(() =>
    resolveCompactionBudget({ ...DEFAULT_COMPACTION_POLICY, headroomTokens: 100_000 }, { contextWindow: 90_000 }),
  ).toThrow(/pressure budget/)
})

it('scales the fixed headroom whenever it would push pressure below the target ratio', () => {
  const small = resolveCompactionBudgetForCapacity(DEFAULT_COMPACTION_POLICY, { contextWindow: 64_000 })
  expect(small.thresholdTokens).toBe(Math.floor(64_000 * 0.8))
  expect(small.retainTokens).toBe(Math.floor(64_000 * 0.16))
  const reserved = resolveCompactionBudgetForCapacity(DEFAULT_COMPACTION_POLICY, {
    contextWindow: 16_000,
    reservedCompletionTokens: 2_000,
  })
  expect(reserved.thresholdTokens).toBe(Math.floor(14_000 * 0.8))
  expect(reserved.retainTokens).toBe(Math.floor(14_000 * 0.16))
  const reservedScale = resolveCompactionBudgetForCapacity(DEFAULT_COMPACTION_POLICY, {
    contextWindow: 200_000,
    reservedCompletionTokens: 16_000,
  })
  expect(reservedScale.thresholdTokens).toBe(Math.floor(184_000 * 0.8))
  expect(reservedScale.retainTokens).toBe(Math.floor(184_000 * 0.16))
  const large = resolveCompactionBudgetForCapacity(DEFAULT_COMPACTION_POLICY, {
    contextWindow: 1_000_000,
    reservedCompletionTokens: 16_000,
  })
  expect(large.thresholdTokens).toBe(Math.min(800_000, 984_000 - 65_536))
  expect(large.retainTokens).toBe(Math.floor(984_000 * 0.16))
})

it('keeps capacity budgets at the target ratio without a RangeError band or threshold cliff', () => {
  const capacities = [65_536, 65_537, 70_000, 78_019, 78_020, 80_000, 100_000, 128_000, 200_000]
  const budgets = capacities.map((contextWindow) =>
    resolveCompactionBudgetForCapacity(DEFAULT_COMPACTION_POLICY, { contextWindow }),
  )
  for (const [index, contextWindow] of capacities.entries()) {
    const budget = budgets[index]
    expect(budget.thresholdTokens).toBe(Math.floor(contextWindow * 0.8))
    expect(budget.retainTokens).toBe(Math.floor(contextWindow * 0.16))
    expect(budget.retainTokens).toBeLessThan(budget.thresholdTokens)
    expect(shouldCompact(budget.thresholdTokens - 1, budget)).toBe(false)
    expect(shouldCompact(budget.thresholdTokens, budget)).toBe(true)
  }
  expect(budgets[1].thresholdTokens - budgets[0].thresholdTokens).toBe(1)
  expect(budgets[4].thresholdTokens - budgets[3].thresholdTokens).toBe(1)
  for (let index = 1; index < budgets.length; index++) {
    expect(budgets[index].thresholdTokens).toBeGreaterThanOrEqual(budgets[index - 1].thresholdTokens)
    expect(budgets[index].retainTokens).toBeGreaterThanOrEqual(budgets[index - 1].retainTokens)
  }
})

it('joins the scaled and fixed-headroom regimes continuously', () => {
  const before = resolveCompactionBudgetForCapacity(DEFAULT_COMPACTION_POLICY, { contextWindow: 327_679 })
  const at = resolveCompactionBudgetForCapacity(DEFAULT_COMPACTION_POLICY, { contextWindow: 327_680 })
  const after = resolveCompactionBudgetForCapacity(DEFAULT_COMPACTION_POLICY, { contextWindow: 327_681 })
  expect(before.thresholdTokens).toBe(Math.floor(327_679 * 0.8))
  expect(at.thresholdTokens).toBe(327_680 - 65_536)
  expect(at.thresholdTokens - before.thresholdTokens).toBe(1)
  expect(after.thresholdTokens).toBe(at.thresholdTokens)
  let previous
  for (let contextWindow = 343_670; contextWindow <= 343_690; contextWindow++) {
    const budget = resolveCompactionBudgetForCapacity(DEFAULT_COMPACTION_POLICY, {
      contextWindow,
      reservedCompletionTokens: 16_000,
    })
    expect(budget.retainTokens).toBeLessThan(budget.thresholdTokens)
    if (previous) {
      expect(budget.thresholdTokens - previous.thresholdTokens).toBeGreaterThanOrEqual(0)
      expect(budget.thresholdTokens - previous.thresholdTokens).toBeLessThanOrEqual(1)
    }
    previous = budget
  }
})

it('scales reserved completion capacity against the message budget', () => {
  for (const [contextWindow, reservedCompletionTokens] of [
    [70_000, 8_000],
    [100_000, 10_000],
    [128_000, 32_000],
    [200_000, 16_000],
    [200_000, 40_000],
  ]) {
    const messageBudget = contextWindow - reservedCompletionTokens
    const budget = resolveCompactionBudgetForCapacity(DEFAULT_COMPACTION_POLICY, {
      contextWindow,
      reservedCompletionTokens,
    })
    expect(budget.thresholdTokens).toBe(Math.floor(messageBudget * 0.8))
    expect(budget.retainTokens).toBe(Math.floor(messageBudget * 0.16))
    expect(budget.retainTokens).toBeLessThan(budget.thresholdTokens)
  }
  const odd = resolveCompactionBudgetForCapacity(DEFAULT_COMPACTION_POLICY, {
    contextWindow: 70_000,
    reservedCompletionTokens: 7_777,
  })
  expect(odd.thresholdTokens).toBe(Math.ceil(62_223 * 0.8))
  expect(odd.retainTokens).toBe(Math.floor(62_223 * 0.16))
})

it('validates retention ratios against pressure and keeps reasonable ratios usable', () => {
  expect(() =>
    resolveCompactionBudget({ ...DEFAULT_COMPACTION_POLICY, retainRatio: 0.8 }, { contextWindow: 100_000 }),
  ).toThrow(/retainRatio/)
  expect(() =>
    resolveCompactionBudgetForCapacity(
      { ...DEFAULT_COMPACTION_POLICY, thresholdRatio: 0.2, retainRatio: 0.25 },
      { contextWindow: 70_000 },
    ),
  ).toThrow(/retainRatio/)
  const explicit = resolveCompactionBudgetForCapacity(
    {
      ...DEFAULT_COMPACTION_POLICY,
      thresholdRatio: 0.2,
      retainRatio: 0.25,
      retainTokens: 1000,
    },
    { contextWindow: 20_000 },
  )
  expect(explicit.thresholdTokens).toBe(4000)
  expect(explicit.retainTokens).toBe(1000)
  expect(explicit.retainTokens).toBeLessThan(explicit.thresholdTokens)
  for (const retainTokens of [4000, 5000]) {
    expect(() =>
      resolveCompactionBudgetForCapacity(
        {
          ...DEFAULT_COMPACTION_POLICY,
          thresholdRatio: 0.2,
          retainRatio: 0.25,
          retainTokens,
        },
        { contextWindow: 20_000 },
      ),
    ).toThrow(/retainTokens/)
  }
  expect(() =>
    resolveCompactionBudgetForCapacity(
      { ...DEFAULT_COMPACTION_POLICY, retainTokens: 50_000 },
      { contextWindow: 60_000 },
    ),
  ).toThrow(/retainTokens/)
  for (const thresholdRatio of [0.5, 0.7, 0.8, 0.9, 1]) {
    const policy = {
      ...DEFAULT_COMPACTION_POLICY,
      thresholdRatio,
      retainRatio: Math.min(0.16, thresholdRatio / 2),
    }
    for (const contextWindow of [65_537, 70_000, 78_019, 100_000]) {
      const budget = resolveCompactionBudgetForCapacity(policy, { contextWindow })
      expect(budget.thresholdTokens).toBeGreaterThan(0)
      expect(budget.retainTokens).toBeLessThan(budget.thresholdTokens)
    }
  }
})

it('keeps the chars/4 token heuristic for public messages', () => {
  expect(estimateTokens({ role: 'user', content: 'abcd' })).toBe(1)
  expect(estimateTokens({ role: 'user', content: 'abcde' })).toBe(2)
  expect(estimateTokens({ role: 'user', content: 'abcd', images: [{}] })).toBe(
    Math.ceil((4 + IMAGE_TOKEN_ESTIMATE * 4) / 4),
  )
})

it('balances cuts around tool-call pairs and locates mid-turn message boundaries', () => {
  const turns = [toolExchange(0), exchange(1)]
  const surface = completedSurface(turns)
  expect(surface.map((item) => item.message.role)).toEqual([
    'user',
    'assistant',
    'tool',
    'assistant',
    'user',
    'assistant',
  ])
  expect(toolPairingBalancedBefore(surface, 1)).toBe(true)
  expect(toolPairingBalancedBefore(surface, 2)).toBe(false)
  expect(toolPairingBalancedBefore(surface, 3)).toBe(true)
  expect(toolPairingBalancedBefore(surface, 4)).toBe(true)
  expect(toolPairingBalancedBefore(surface, 6)).toBe(true)

  expect(messageBoundary(turns[0], 3)).toEqual({
    sourceSessionId: undefined,
    inputId: 'turn-0',
    end: turns[0].end,
  })
  expect(turnBoundary(turns[0])).toEqual({ inputId: 'turn-0', end: turns[0].end })
  expect(
    boundaryToFlatIndex(
      turns,
      { sourceSessionId: 'session', inputId: 'turn-0', end: turns[0].end, messageIndex: 2 },
      'session',
    ),
  ).toBe(2)
  expect(
    boundaryToFlatIndex(turns, { sourceSessionId: 'session', inputId: 'turn-0', end: turns[0].end }, 'session'),
  ).toBe(3)
})

it('prunes oversized tool results deterministically by Unicode code point', () => {
  const text = '🚀'.repeat(9_000)
  const pruned = pruneToolResultText(text)
  expect(pruned).toContain(TOOL_RESULT_PRUNE_MARKER)
  expect(Array.from(pruned).length).toBeLessThanOrEqual(DEFAULT_TOOL_RESULT_PRUNING.thresholdChars)
  expect(Array.from(pruned).length).toBe(
    DEFAULT_TOOL_RESULT_PRUNING.headChars +
      Array.from(TOOL_RESULT_PRUNE_MARKER).length +
      DEFAULT_TOOL_RESULT_PRUNING.tailChars,
  )
  expect(pruneToolResultText('short')).toBeUndefined()

  const result = pruneToolResults([
    { role: 'tool', callId: 'c', content: text },
    { role: 'assistant', content: 'done' },
  ])
  expect(result.pruned).toHaveLength(1)
  expect(result.pruned[0]).toMatchObject({ callId: 'c', charsBefore: 9_000 })
  expect(result.messages[1]).toEqual({ role: 'assistant', content: 'done' })
})

it('selects a tool-balanced recent tail and keeps the last message for a zero retain budget', () => {
  const turns = [exchange(0), exchange(1), exchange(2)]
  const surface = completedSurface(turns)
  const manual = prepareCompaction({ sessionId: 'session', completed: turns, retainTokens: 0 })
  expect(manual.firstKeptIndex).toBe(surface.length - 1)
  expect(manual.firstKept).toEqual({ turnIndex: 2, messageIndex: 1 })
  expect(manual.through).toEqual({
    sourceSessionId: 'session',
    inputId: 'turn-2',
    end: turns[2].end,
    messageIndex: 0,
  })
  expect(manual.coveredMessages).toBe(surface.length - 1)
  expect(manual.coveredTurns).toBe(3)
  expect(manual.messagesToSummarize.map((item) => item.message.role)).toEqual([
    'user',
    'assistant',
    'user',
    'assistant',
    'user',
  ])

  const kept = prepareCompaction({ sessionId: 'session', completed: turns, retainTokens: 100 })
  expect(kept).toBeDefined()
  expect(toolPairingBalancedBefore(surface, kept.firstKeptIndex)).toBe(true)
  expect(kept.keptTokens).toBeGreaterThanOrEqual(100)

  const all = prepareCompaction({ sessionId: 'session', completed: turns, retainTokens: 1_000_000 })
  expect(all).toBeUndefined()
})

it('snaps the cut left when the retention walk would split an assistant tool request from its result', () => {
  const turn = completed(0, [
    { role: 'user', content: pad(400) },
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id: 'call-1', name: 'read_file', argumentsJson: '{}' }],
    },
    { role: 'tool', callId: 'call-1', content: pad(4000) },
    { role: 'assistant', content: pad(80) },
  ])
  const selection = prepareCompaction({ sessionId: 'session', completed: [turn], retainTokens: 30 })
  expect(selection).toBeDefined()
  // The last answer is kept; adding the tool result would cross the assistant call,
  // so the whole tool exchange stays verbatim and the first user message is summarized.
  expect(selection.firstKept).toEqual({ turnIndex: 0, messageIndex: 1 })
  expect(selection.messagesToSummarize).toHaveLength(1)
  expect(selection.through).toEqual({
    sourceSessionId: 'session',
    inputId: 'turn-0',
    end: turn.end,
    messageIndex: 0,
  })
})

it('folds only messages after a previous cut and keeps the previous summary for incremental updates', () => {
  const turns = [exchange(0), exchange(1)]
  const first = prepareCompaction({ sessionId: 'session', completed: turns, retainTokens: 0 })
  const previous = { summary: 'earlier handoff', through: first.through }
  const nextTurns = [exchange(0), exchange(1), exchange(2)]
  const next = prepareCompaction({
    sessionId: 'session',
    completed: nextTurns,
    retainTokens: 0,
    previous,
  })
  expect(next).toBeDefined()
  expect(next.previousSummary).toBe('earlier handoff')
  expect(next.messagesToSummarize[0].turnIndex).toBe(1)
  expect(next.messagesToSummarize.some((item) => item.turnIndex === 0)).toBe(false)
  expect(next.tokensBefore).toBeGreaterThan(
    next.messagesToSummarize.reduce((total, item) => total + estimateTokens(item.message), 0),
  )

  const unchanged = prepareCompaction({
    sessionId: 'session',
    completed: turns,
    retainTokens: 0,
    previous,
  })
  expect(unchanged).toBeUndefined()
})

it('projects a mid-turn checkpoint as one framed user message plus the verbatim suffix', () => {
  const turns = [exchange(0), toolExchange(1)]
  const selection = prepareCompaction({ sessionId: 'session', completed: turns, retainTokens: 0 })
  const applied = applyCompaction(
    turns,
    { summary: 'checkpoint text', through: selection.through },
    'session',
  )
  expect(applied).toBeDefined()
  expect(applied.messages[0]).toEqual(compactionSummaryMessage('checkpoint text'))
  expect(applied.messages[0].role).toBe('user')
  expect(applied.messages[0].content).toContain('<compacted-summary>')
  expect(applied.messages[0].content).toContain('checkpoint text')
  expect(applied.messages.slice(1)).toEqual(
    completedSurface(turns)
      .slice(selection.firstKeptIndex)
      .map((item) => item.message),
  )
  expect(applied.coveredMessages).toBe(selection.coveredMessages)
})

it('captures, restores, extends and rebinds message-level summary records', async () => {
  const turns = [exchange(0), toolExchange(1), exchange(2)]
  const selection = prepareCompaction({ sessionId: 'session', completed: turns, retainTokens: 0 })
  const prepared = prepareHistorySummary({
    sessionId: 'session',
    sessionBirth: 'a'.repeat(64),
    completed: turns,
    through: selection.through,
    recipeId: 'test-recipe-v1',
  })
  expect(prepared.source.through).toEqual(selection.through)
  expect(prepared.source.turnCount).toBe(selection.coveredTurns)
  expect(prepared.source.messageCount).toBe(selection.coveredMessages)
  const transcript = prepared.inspectInput()
  expect(summaryTranscriptPrompt(transcript)).toContain('<conversation>')
  expect(summaryTranscriptPrompt(transcript)).toContain('finished 1')

  const generated = await prepared.generate({
    signal: new AbortController().signal,
    summarize: async (request) => {
      expect(request.source).toEqual(prepared.source)
      return { complete: true, text: 'summary one' }
    },
  })
  expect(generated.status).toBe('generated')
  expect(prepared.restore(generated.summary)).toEqual(generated.summary)
  expect(prepared.restore({ ...generated.summary, text: 'tampered' })).toBeUndefined()

  const nextTurns = [...turns, exchange(3)]
  const nextSelection = prepareCompaction({
    sessionId: 'session',
    completed: nextTurns,
    retainTokens: 0,
    previous: { summary: generated.summary.text, through: generated.summary.source.through },
  })
  const incremental = prepareIncrementalHistorySummary({
    sessionId: 'session',
    sessionBirth: 'a'.repeat(64),
    completed: nextTurns,
    through: nextSelection.through,
    recipeId: 'test-recipe-v1',
    previous: {
      sessionId: 'session',
      sessionBirth: 'a'.repeat(64),
      completed: turns,
      through: generated.summary.source.through,
      record: generated.summary,
    },
  })
  const delta = incremental.inspectInput()
  expect(delta).toContain('historical-transcript-delta')
  expect(delta).toContain('summary one')
  expect(delta).not.toContain('request 0')
  expect(summaryTranscriptPrompt(delta)).toContain('<previous-summary>')

  const rebind = rebindHistoricalSummary({
    record: generated.summary,
    sessionId: 'session',
    oldBirth: 'a'.repeat(64),
    newBirth: 'b'.repeat(64),
    originalTurns: turns,
    relocatedTurns: turns,
  })
  expect(rebind).toBeDefined()
  expect(rebind.summary.text).toBe('summary one')
  expect(rebind.summary.source.sessionBirth).toBe('b'.repeat(64))
  expect(rebind.summary.source.through).toEqual(generated.summary.source.through)
  expect(rebind.summary.key).not.toBe(generated.summary.key)
})

it('describes DSH checkpoint instructions and optional focus', () => {
  const text = summaryInstructions(4096, false, 'keep the ledger totals')
  expect(text).toContain('CONTEXT CHECKPOINT COMPACTION')
  expect(text).toContain('What remains to be done')
  expect(text).toContain('Keep the summary within 4096 UTF-8 bytes.')
  expect(text).toContain('Additional focus: keep the ledger totals')
})
