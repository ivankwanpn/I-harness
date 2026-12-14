import { expect, it, vi } from 'vitest'
import { acknowledgeInterruptedTurn, openTextSession } from '@ih-neo/core'
import {
  commitLogJournal,
  findTextJournalInput,
  openTextEventHistory,
  readTextJournal,
  textJournalHeader,
  toolJournalHeader,
} from '@ih-neo/commit-log-journal'

function log(header, facts = []) {
  const records = [{ seq: 1, entries: [], ops: [{ kind: 'header', value: header }] }]
  const add = (fact) =>
    records.push({
      seq: records.length + 1,
      entries: [],
      ops: [{ kind: 'meta', patch: { neoTextFact: fact } }],
    })
  facts.forEach(add)
  return {
    open: true,
    mode: 'write',
    sessionId: 'one',
    header: () => header,
    records: () => records.slice(),
    append: vi.fn(async (prepare) => {
      const next = prepare({ lastRecord: records.at(-1) })
      add(next.ops[0].patch.neoTextFact)
      return records.at(-1)
    }),
  }
}
const admit = { type: 'input/admitted', inputId: 'a', text: 'saved text' }
const start = { type: 'turn/start', inputId: 'a' }
it('locates public questions, asides and steering without projecting tool arguments or approval records', () => {
  const native = log(toolJournalHeader('one'), [
    admit,
    start,
    { type: 'aside/admitted', inputId: 'a', start: 2, asideId: 'q', through: 2, text: 'public aside' },
    { type: 'aside/end', inputId: 'a', start: 2, asideId: 'q', answer: 'separate reply' },
    { type: 'steer/admitted', inputId: 'a', start: 2, steerId: 's', text: 'a correction' },
    {
      type: 'steer/applied',
      inputId: 'a',
      start: 2,
      after: 2,
      steerIds: ['s'],
      priorAnswer: 'earlier response',
    },
    { type: 'turn/end', inputId: 'a', start: 2, answer: 'last answer' },
  ])
  native.records().forEach((r) => {
    r.digest = r.seq.toString(16).padStart(64, '0')
  })
  const h = openTextEventHistory(native),
    entries = [...h.passages()]
  expect(entries.map((e) => [e.revision, e.role])).toEqual([
    [7, 'assistant'],
    [6, 'assistant'],
    [5, 'steer'],
    [4, 'aside-answer'],
    [3, 'aside'],
    [1, 'user'],
  ])
  const target = h.window(entries[3].anchor, 'around', 3)
  expect(target.events.map((r) => r.revision)).toEqual([3, 4, 5])
  expect(h.window(target.previous, 'before', 3).events.map((r) => r.revision)).toEqual([1, 2])
  expect(h.window(target.next, 'after', 3).events.map((r) => r.revision)).toEqual([6, 7])
  expect(() => h.window('4.' + 'f'.repeat(64), 'around')).toThrow('no longer matches')
})
const req = {
  type: 'tool/request',
  inputId: 'a',
  start: 2,
  text: '',
  calls: [{ id: 'call', name: 'read_file', argumentsJson: '{"path":"a"}' }],
}
it('keeps writing old text sessions and rejects new tool facts before the native append', async () => {
  const native = log(textJournalHeader('one'), [admit, start]),
    store = commitLogJournal(native),
    detach = store.subscribe(() => {})
  try {
    const original = JSON.stringify(native.records())
    await expect(store.append(2, req)).rejects.toThrow('tool-capable')
    expect(JSON.stringify(native.records())).toBe(original)
    expect(native.append).not.toHaveBeenCalled()
    await store.append(2, { type: 'turn/end', inputId: 'a', start: 2, answer: 'text only' })
    expect(readTextJournal(native)).toHaveLength(3)
    expect(() => readTextJournal(log(textJournalHeader('one'), [admit, start, req]))).toThrow('tool-capable')
  } finally {
    detach()
  }
})
it('records a pre-transport budget refusal on a historical text-only journal without upgrading it', async () => {
  const native = log(textJournalHeader('one')),
    model = { generate: vi.fn() }
  const session = await openTextSession(commitLogJournal(native), model, { maxRequestBytes: 20 })
  try {
    await session.submit('a', 'unmeasured')
    expect(await session.settled('a')).toMatchObject({ status: 'failed', code: 'REQUEST_SIZE_UNAVAILABLE' })
    expect(readTextJournal(native).at(-1).fact).toEqual({
      type: 'turn/failed',
      inputId: 'a',
      start: 2,
      code: 'REQUEST_SIZE_UNAVAILABLE',
    })
    expect(model.generate).not.toHaveBeenCalled()
  } finally {
    await session.close()
  }
})
it('validates the complete prefix before reporting a persisted receipt', () => {
  const end = { type: 'turn/end', inputId: 'a', start: 2, answer: 'saved' }
  const valid = log(toolJournalHeader('one'), [admit, start, end])
  expect(findTextJournalInput(valid, 'a')).toMatchObject({ status: 'completed', answer: 'saved' })
  expect(findTextJournalInput(valid, 'missing')).toBeUndefined()
  const corrupt = log(toolJournalHeader('one'), [
    admit,
    start,
    end,
    { type: 'turn/start', inputId: 'unadmitted' },
  ])
  expect(() => findTextJournalInput(corrupt, 'a')).toThrow('Invalid text-session history')
  expect(() => openTextEventHistory(corrupt)).toThrow('Invalid text-session history')
  expect(corrupt.append).not.toHaveBeenCalled()
})

it('a viewport captures each native prefix once and survives release of its own reader', () => {
  const original = log(toolJournalHeader('one'), [
    admit,
    start,
    { type: 'turn/end', inputId: 'a', start: 2, answer: 'ok' },
  ])
  const native = {
    ...original,
    records: vi.fn(() => original.records().map((r) => ({ ...r, digest: String(r.seq).padStart(64, '0') }))),
  }
  const history = openTextEventHistory(native)
  expect(native.records).toHaveBeenCalledTimes(1)
  native.open = false
  native.records.mockImplementation(() => {
    throw Error('Reader was already closed')
  })
  const latest = history.page({ limit: 1 })
  expect(latest.events.map((e) => e.revision)).toEqual([3])
  expect(history.page({ before: latest.nextBefore }).events.map((e) => e.revision)).toEqual([1, 2])
  expect(native.records).toHaveBeenCalledTimes(1)
})

it('a recovery-only acknowledgement leaves other queued inputs available for the next executing host', async () => {
  const native = log(toolJournalHeader('one'), [admit, start, req, { ...admit, inputId: 'b', text: 'next' }])
  const store = commitLogJournal(native),
    model = {
      generate: vi.fn(async (r, send) => {
        send('ok')
        return { type: 'end' }
      }),
    }
  await acknowledgeInterruptedTurn(store, 'a', 2)
  await acknowledgeInterruptedTurn(store, 'a', 2)
  expect(readTextJournal(native).map((r) => r.fact.type)).toEqual([
    'input/admitted',
    'turn/start',
    'tool/request',
    'input/admitted',
    'turn/interrupted',
  ])
  const s = await openTextSession(store, model)
  try {
    expect((await s.settled('b')).answer).toBe('ok')
    expect(model.generate).toHaveBeenCalledTimes(1)
  } finally {
    await s.close()
  }
})
