import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import {
  openTextEventHistory,
  readSelectedTextRecords,
  textJournalHeader,
  toolJournalHeader,
} from '@ih-neo/commit-log-journal'

const sessionId = 'synthetic-selection'

// Model the native read interface with a stable prefix for each synthetic generation.
function snapshot(facts = [], { generation = 'first', header = toolJournalHeader(sessionId) } = {}) {
  const ops = [
    { kind: 'header', value: header },
    ...facts.map((neoTextFact) => ({ kind: 'meta', patch: { neoTextFact } })),
  ]
  const records = ops.map((op, index) => ({
    seq: index + 1,
    digest: createHash('sha256').update(`${generation}:${index}`).digest('hex'),
    entries: [],
    ops: [op],
  }))
  return { open: true, sessionId, header: () => header, records: vi.fn(() => records.slice()) }
}

const admitted = (inputId) => ({ type: 'input/admitted', inputId, text: `question for ${inputId}` })
const started = (inputId) => ({ type: 'turn/start', inputId })
const ended = (inputId, start) => ({ type: 'turn/end', inputId, start, answer: `answer for ${inputId}` })

it('reads a cold selection in commit order and resumes strictly after an original anchor', () => {
  const log = snapshot([
    admitted('a'),
    started('a'),
    admitted('b'),
    ended('a', 2),
    started('b'),
    ended('b', 5),
  ])
  const inputIds = new Set(['a'])
  const selected = readSelectedTextRecords(log, { inputIds })
  expect(log.records).toHaveBeenCalledTimes(1)

  const history = openTextEventHistory(log)
  expect(selected).toEqual({
    birth: history.birth,
    head: history.entryAt(6).anchor,
    records: [history.entryAt(1), history.entryAt(2), history.entryAt(4)],
  })
  expect(readSelectedTextRecords(log, { inputIds, after: selected.birth })).toEqual(selected)
  expect(readSelectedTextRecords(log, { inputIds, after: history.entryAt(2).anchor })).toEqual({
    ...selected,
    records: [history.entryAt(4)],
  })
  expect(readSelectedTextRecords(log, { inputIds, after: history.entryAt(3).anchor }).records).toEqual([
    history.entryAt(4),
  ])
})

it('accepts an old head anchor after append and rejects anchors from a recreated history', () => {
  const inputIds = new Set(['a'])
  const prefix = [admitted('a'), started('a')]
  const before = readSelectedTextRecords(snapshot(prefix), { inputIds })
  const end = ended('a', 2)
  const extended = snapshot([...prefix, end])
  const suffix = readSelectedTextRecords(extended, { inputIds, after: before.head })
  expect(suffix).toEqual({
    birth: before.birth,
    head: openTextEventHistory(extended).entryAt(3).anchor,
    records: [{ record: { revision: 3, fact: end }, anchor: suffix.head }],
  })

  const recreated = snapshot([...prefix, end], { generation: 'replacement' })
  for (const after of [before.birth, before.head]) {
    expect(() => readSelectedTextRecords(recreated, { inputIds, after })).toThrow(
      expect.objectContaining({ code: 'STALE_HISTORY_CURSOR' }),
    )
  }
})

it('returns the snapshot anchors for empty selections and birth-only histories', () => {
  const inputIds = new Set()
  const log = snapshot([admitted('a')])
  const history = openTextEventHistory(log)
  const head = history.entryAt(1).anchor
  expect(readSelectedTextRecords(log, { inputIds, after: head })).toEqual({
    birth: history.birth,
    head,
    records: [],
  })
  expect(readSelectedTextRecords(log, { inputIds: new Set(['missing']) }).records).toEqual([])

  const newborn = snapshot()
  const { birth } = openTextEventHistory(newborn)
  expect(readSelectedTextRecords(newborn, { inputIds: new Set(['a']) })).toEqual({
    birth,
    head: birth,
    records: [],
  })
})

it('selects tool requests by input when call IDs are reused in different inputs', () => {
  const request = (inputId, start) => ({
    type: 'tool/request',
    inputId,
    start,
    text: '',
    calls: [{ id: 'shared-call', name: 'fixture_tool', argumentsJson: JSON.stringify({ inputId }) }],
  })
  const first = request('a', 2)
  const second = request('b', 6)
  const log = snapshot([
    admitted('a'),
    started('a'),
    first,
    { type: 'turn/interrupted', inputId: 'a', start: 2 },
    admitted('b'),
    started('b'),
    second,
  ])
  const history = openTextEventHistory(log)
  expect(readSelectedTextRecords(log, { inputIds: new Set(['b']) }).records).toEqual(
    [5, 6, 7].map((revision) => history.entryAt(revision)),
  )
  expect(readSelectedTextRecords(log, { inputIds: new Set(['b', 'a']) }).records).toEqual(
    [1, 2, 3, 4, 5, 6, 7].map((revision) => history.entryAt(revision)),
  )
})

it('validates the journal schema and birth before returning any selection', () => {
  const inputIds = new Set()
  const unknown = snapshot([], { header: { ...toolJournalHeader(sessionId), schema: 99 } })
  expect(() => readSelectedTextRecords(unknown, { inputIds })).toThrow('Neo text-session journal is required')
  expect(unknown.records).not.toHaveBeenCalled()

  const log = snapshot([admitted('a')])
  const [birth, entry] = log.records()
  expect(() => readSelectedTextRecords({ ...log, records: () => [entry] }, { inputIds })).toThrow(
    'Invalid Neo journal birth',
  )
  expect(() =>
    readSelectedTextRecords({ ...log, records: () => [{ ...birth, digest: '' }] }, { inputIds }),
  ).toThrow('Invalid text-session anchor at revision 0')

  const legacy = snapshot(
    [
      {
        type: 'tool/request',
        inputId: 'a',
        start: 2,
        text: '',
        calls: [{ id: 'call', name: 'fixture_tool', argumentsJson: '{}' }],
      },
    ],
    { header: textJournalHeader(sessionId) },
  )
  expect(() => readSelectedTextRecords(legacy, { inputIds: new Set(['a']) })).toThrow('tool-capable')
})

it('rejects malformed, unsafe, ahead and mismatched cursors even for an empty selection', () => {
  const log = snapshot([admitted('a')])
  const inputIds = new Set()
  const { head } = readSelectedTextRecords(log, { inputIds })
  const digest = head.split('.')[1]
  const malformed = [
    '1',
    `01.${digest}`,
    `-1.${digest}`,
    `9007199254740992.${digest}`,
    `${head}\n`,
    `1.${digest.toUpperCase()}`,
  ]
  for (const after of malformed) {
    expect(() => readSelectedTextRecords(log, { inputIds, after })).toThrow(
      expect.objectContaining({ code: 'INVALID_HISTORY_CURSOR' }),
    )
  }
  for (const after of [`2.${digest}`, `1.${'f'.repeat(64)}`, `9007199254740991.${digest}`]) {
    expect(() => readSelectedTextRecords(log, { inputIds, after })).toThrow(
      expect.objectContaining({ code: 'STALE_HISTORY_CURSOR' }),
    )
  }
})

it('checks the sequence and digest of each selection and the sequence at a cursor boundary', () => {
  const log = snapshot([admitted('a'), admitted('b')])
  const inputIds = new Set(['a'])
  const [birth, entry, head] = log.records()
  const original = readSelectedTextRecords(log, { inputIds }).records[0].anchor
  for (const invalid of [
    { ...entry, seq: 3 },
    { ...entry, digest: 'invalid' },
  ]) {
    const inconsistent = { ...log, records: () => [birth, invalid, head] }
    expect(() => readSelectedTextRecords(inconsistent, { inputIds })).toThrow(
      'Invalid text-session anchor at revision 1',
    )
    expect(() => readSelectedTextRecords(inconsistent, { inputIds, after: original })).toThrow(
      expect.objectContaining({ code: 'STALE_HISTORY_CURSOR' }),
    )
  }
})

it('skips expensive unrelated tool bodies and skips the prefix entirely on a suffix read', () => {
  const readInputId = vi.fn((index) => `unrelated-${index}`)
  const readCalls = vi.fn(() => {
    throw new Error('Unexpected decode of an unrelated tool body')
  })
  const unrelated = Array.from({ length: 1024 }, (_, index) => ({
    type: 'tool/request',
    start: 2,
    text: '',
    get inputId() {
      return readInputId(index)
    },
    get calls() {
      return readCalls()
    },
  }))
  const fact = admitted('selected')
  const inputIds = new Set(['selected'])
  const before = readSelectedTextRecords(snapshot(unrelated), { inputIds: new Set() })
  expect(readInputId).not.toHaveBeenCalled()

  const log = snapshot([...unrelated, fact, admitted('another')])
  const selected = readSelectedTextRecords(log, { inputIds })
  const nativeRecords = log.records.mock.results[0].value
  expect(selected.records).toEqual([
    { anchor: `1025.${nativeRecords[1025].digest}`, record: { revision: 1025, fact } },
  ])
  expect(readInputId).toHaveBeenCalledTimes(unrelated.length)
  expect(log.records).toHaveBeenCalledTimes(1)

  readInputId.mockClear()
  expect(readSelectedTextRecords(log, { inputIds, after: before.head })).toEqual(selected)
  expect(readInputId).not.toHaveBeenCalled()
  expect(readCalls).not.toHaveBeenCalled()
})
