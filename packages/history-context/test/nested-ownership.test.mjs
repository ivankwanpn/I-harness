import { expect, it } from 'vitest'
import { openActiveTurnWindow, openToolResultPages, recallTools } from '@ih-neo/history-context'

function fixture() {
  const turn = new AbortController(), operation = new AbortController()
  const owner = { sessionId: 'one', inputId: 'active', start: 5, signal: turn.signal, isActive: () => true }
  const nested = { ...owner, nestedCall: true, outerCallId: 'program', callId: 'read', request: 11,
    turnSignal: turn.signal, signal: AbortSignal.any([turn.signal, operation.signal]) }
  const history = recallTools([{ start: 2, admitted: 1, end: 3, revisions: [1, 3],
    messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'answer' }] }], owner)
  const window = openActiveTurnWindow(owner), pages = openToolResultPages(owner)
  const content = 'payload'.repeat(5000)
  window.prepare({ step: 9, entries: [
    { revision: 4, message: { role: 'user', content: 'work' } },
    { revision: 6, message: { role: 'assistant', content: '', toolCalls: [{ id: 'x', name: 'lookup', argumentsJson: '{}' }] } },
    { revision: 7, message: { role: 'tool', callId: 'x', content } },
  ] })
  pages.present(7, 'lookup', { content })
  const readers = Object.fromEntries([...history, window.reader, pages.reader].map(t => [t.definition.name, t]))
  return { turn, operation, owner, nested, readers }
}

for (const [name, args, needle] of [
  ['search_history', { role: 'user' }, 'hello'],
  ['read_history', { previous: true }, 'answer'],
  ['read_turn_evidence', { kind: 'read', request: 6, callId: 'x', field: 'result' }, 'payload'],
  ['read_tool_result', { revision: 7 }, 'payload'],
]) {
  it(`${name} binds the host turn, not the nested cancellation signal`, async () => {
    const { owner, nested, readers, turn, operation } = fixture()
    const run = (ctx, input = args) => readers[name].execute(input, ctx)
    expect((await run(owner)).content).toContain(needle)
    expect((await run(nested)).content).toContain(needle)
    const foreign = new AbortController().signal
    for (const override of [{ sessionId: 'other' }, { start: 4 }, { inputId: 'other' }, { turnSignal: foreign },
      { turnSignal: undefined }, { turnSignal: undefined, signal: owner.signal }, { nestedCall: undefined }]) {
      expect((await run({ ...nested, ...override })).errorCode).toBeTruthy()
    }
    expect((await run({ ...owner, signal: foreign }, { ...args, nestedCall: true, turnSignal: owner.signal })).errorCode).toBeTruthy()
    operation.abort()
    await expect(run(nested)).rejects.toMatchObject({ name: 'AbortError' })
    expect((await run(owner)).content).toContain(needle)
    turn.abort()
    expect((await run({ ...nested, signal: foreign })).errorCode).toBeTruthy()
  })
}
