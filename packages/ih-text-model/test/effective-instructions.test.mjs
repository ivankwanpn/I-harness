import { expect, it } from 'vitest'
import { effectiveInstructions, ihTextModel } from '@ih-neo/ih-text-model'

const request = () => ({
  sessionId: 's',
  inputId: 'i',
  start: 1,
  signal: new AbortController().signal,
  messages: [{ role: 'user', content: 'inspect' }],
})
const historyWindow = {
  completedTurns: 2,
  includedTurns: 1,
  dialogueOnlyTurns: 0,
  fullBytes: 800,
  selectedBytes: 400,
  budgetBytes: 500,
  firstTurnEnd: 2,
  throughRevision: 4,
}
const limit =
  'No further tool calls are available in this turn. Answer from the evidence already received and identify anything still unverified.'

function capture(base) {
  const sent = []
  async function* stream(wire) {
    sent.push(wire)
    if (wire.tools.length) yield { type: 'tool_call', call: { id: 'c', name: 'read', args: {} } }
    yield { type: 'end' }
  }
  const client = {
    stream,
    async prepare(wire) {
      return { stream: () => stream(wire) }
    },
  }
  return { model: ihTextModel(client, base), sent }
}

it('keeps the review prefix and appends the tool limit only to the final prepared system prompt', async () => {
  const base = 'Review '
  const { model, sent } = capture(base)
  const first = {
    ...request(),
    purpose: 'review',
    instructions: ' Check changes\r\n',
    tools: [{ name: 'read', description: 'Read', inputSchema: { type: 'object' } }],
  }
  const prepared = await model.prepare(first)
  const reply = await prepared.generate(() => {})
  const last = {
    ...first,
    tools: [],
    toolBudgetExhausted: true,
    messages: [
      ...first.messages,
      { role: 'assistant', content: '', toolCalls: reply.calls },
      { role: 'tool', callId: 'c', content: 'evidence' },
    ],
  }
  const final = await model.prepare(last)
  await final.generate(() => {})
  const prefix = 'Review \n\n Check changes\r\n'
  expect(sent[0]).toMatchObject({ baseInstructions: prefix, systemPrompt: prefix })
  expect(sent[1]).toMatchObject({ baseInstructions: prefix, systemPrompt: prefix + '\n\n' + limit })
  expect(effectiveInstructions(base, first)).toBe(sent[0].systemPrompt)
  expect(effectiveInstructions(base, last)).toBe(sent[1].systemPrompt)
})

const byteWindow = { ...historyWindow, reason: 'request-bytes' }

it('shortens only the archived history hint for a hard request byte limit', () => {
  const prompt = (historyWindow, purpose) => effectiveInstructions('base', { historyWindow, purpose })
  const normal = prompt(historyWindow)
  expect(prompt({ ...historyWindow, reason: 'history-budget' })).toBe(normal)
  expect(prompt({ ...historyWindow, reason: 'estimated-input' })).toBe(normal)
  expect(Buffer.byteLength(normal) - Buffer.byteLength(prompt(byteWindow))).toBeGreaterThanOrEqual(200)
  expect(prompt({ ...byteWindow, fullyRetained: true })).toBe('base')
  expect(prompt({ ...byteWindow, outputReferencesOnly: true })).toBe('base')
  expect(prompt(byteWindow, 'aside')).toBe(prompt(undefined, 'aside'))
})

it.each([
  [
    'byte-limited archived history',
    'base',
    { instructions: 'task', historyWindow: byteWindow },
    'base\n\ntask\n\nArchived history: use search_history and read_history. Respect original roles.',
  ],
  ['no history window', 'base', { instructions: 'task' }, 'base\n\ntask'],
  ['fully retained measured history', 'base', { instructions:'task',historyWindow:{...historyWindow,fullyRetained:true} }, 'base\n\ntask'],
  ['no instructions', '', {}, ''],
  ['request instructions alone', '', { instructions: 'task' }, 'task'],
  ['empty prefix at the limit', '', { toolBudgetExhausted: true }, '', limit],
  ['output references', 'base', { historyWindow: { ...historyWindow, outputReferencesOnly: true } }, 'base'],
  [
    'archived history',
    '',
    { historyWindow },
    expect.stringMatching(/^\n\nSome earlier conversation is archived\..*original roles\.$/),
  ],
  [
    'aside',
    'ignored',
    { purpose: 'aside', instructions: 'ignored', historyWindow, toolBudgetExhausted: true },
    expect.stringMatching(/^Answer the separate question .* You have no tools\.$/),
  ],
])(
  'preserves the direct and prepared wire for %s',
  async (_, base, options, baseInstructions, systemPrompt = baseInstructions) => {
    const { model, sent } = capture(base)
    const input = { ...request(), ...options }
    const instructions = effectiveInstructions(base, options)
    await model.generate(input, () => {})
    const prepared = await model.prepare(input)
    await prepared.generate(() => {})
    expect(sent).toHaveLength(2)
    for (const wire of sent) {
      expect(instructions).toBe(wire.systemPrompt)
      expect(wire).toStrictEqual({
        messages: input.messages,
        tools: [],
        baseInstructions,
        systemPrompt,
        signal: input.signal,
        onStreamActivity: expect.any(Function),
      })
    }
  },
)
