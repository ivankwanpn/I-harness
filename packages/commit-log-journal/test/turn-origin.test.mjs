import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { openTextSession } from '@ih-neo/core'
import * as storage from '@ih-neo/session-commit-log'
import {
  assertTextJournalHeader,
  commitLogJournal,
  conversationTitle,
  findTextJournalInput,
  openTextEventHistory,
  readTextJournal,
  textJournalHeader,
  toolContextJournalHeader,
  toolJournalHeader,
  trackTextRecords,
  turnOriginJournalHeader,
} from '@ih-neo/commit-log-journal'

const sessionId = 'origin-session'
const goal = { kind: 'goal', goalId: 'goal-1', revision: 2, round: 3 }
const human = { kind: 'human' }
const host = { kind: 'host', purpose: 'automation' }
const admitted = (origin) => ({
  type: 'input/admitted',
  inputId: 'a',
  text: 'Question',
  ...(origin && { origin }),
})
const started = { type: 'turn/start', inputId: 'a' }
const steer = (origin) => ({
  type: 'steer/admitted',
  inputId: 'a',
  start: 2,
  steerId: 's',
  text: 'Correction',
  ...(origin && { origin }),
})
const applied = { type: 'steer/applied', inputId: 'a', start: 2, after: 2, steerIds: ['s'] }
const end = { type: 'turn/end', inputId: 'a', start: 2, answer: 'Answer' }

function snapshot(header, facts) {
  const ops = [
    { kind: 'header', value: header },
    ...facts.map((neoTextFact) => ({ kind: 'meta', patch: { neoTextFact } })),
  ]
  const records = ops.map((op, i) => ({
    seq: i + 1,
    digest: i.toString(16).padStart(64, '0'),
    entries: [],
    ops: [op],
  }))
  return { sessionId, open: true, header: () => header, records: () => records }
}

it('declares schema 4 as the origin-capable text session header', () => {
  expect(turnOriginJournalHeader(sessionId)).toEqual({
    kind: 'ih-neo/text-session',
    schema: 4,
    sessionId,
  })
  for (const header of [
    turnOriginJournalHeader(sessionId),
    toolContextJournalHeader(sessionId),
    toolJournalHeader(sessionId),
    textJournalHeader(sessionId),
  ])
    expect(() => assertTextJournalHeader(sessionId, header)).not.toThrow()
  expect(() => assertTextJournalHeader(sessionId, { ...turnOriginJournalHeader(sessionId), schema: 5 })).toThrow()
  expect(() => assertTextJournalHeader('other', turnOriginJournalHeader(sessionId))).toThrow()
})

it('rejects origin on schemas 1-3 before native append and on read, without changing old decoding', async () => {
  for (const header of [
    textJournalHeader(sessionId),
    toolJournalHeader(sessionId),
    toolContextJournalHeader(sessionId),
  ]) {
    const prefix = [admitted()]
    const writer = { ...snapshot(header, prefix), mode: 'write', append: vi.fn() }
    const journal = commitLogJournal(writer)
    expect(journal.supportsTurnOrigin).toBe(false)
    const detach = journal.subscribe(vi.fn())
    try {
      await expect(journal.append(1, admitted(host))).rejects.toThrow('schema 4')
      expect(writer.append).not.toHaveBeenCalled()
      if (header.schema >= 2) {
        await expect(journal.append(1, steer(goal))).rejects.toThrow('schema 4')
        expect(writer.append).not.toHaveBeenCalled()
      }
    } finally {
      detach()
    }
    for (const fact of [admitted(human), ...(header.schema >= 2 ? [steer(goal)] : [])]) {
      const corrupt = snapshot(header, [fact])
      expect(() => readTextJournal(corrupt)).toThrow('schema 4')
      expect(() => openTextEventHistory(corrupt)).toThrow('schema 4')
    }
    // Facts without origin keep their original old-schema decoding.
    const legacyFacts = header.schema === 1 ? [admitted(), started, end] : [admitted(), started, steer(), applied, end]
    const legacy = snapshot(header, legacyFacts)
    const decoded = readTextJournal(legacy)
    expect(decoded).toHaveLength(legacyFacts.length)
    expect(decoded.every((record) => record.fact.origin === undefined)).toBe(true)
    expect(replayWith(legacy)).toBeTruthy()
  }
})

function replayWith(log) {
  return openTextEventHistory(log)
}

it('omits automatic goal instructions from search and titles without changing source anchors or human text', () => {
  const header = turnOriginJournalHeader(sessionId)
  const automatic = admitted(goal)
  const first = snapshot(header, [automatic, started, end])
  expect(conversationTitle(first)).toBeUndefined()
  const history = openTextEventHistory(first)
  expect([...history.passages()]).toMatchObject([{ role: 'assistant', text: 'Answer', revision: 3 }])
  const answer = history.entryAt(3)
  const prompt = history.entryAt(1)
  expect(history.window(answer.anchor, 'around').events[0]).toEqual(prompt.record)
  expect(prompt.record.fact).toEqual(automatic)
  const mixed = snapshot(header, [automatic, started, end, { ...admitted(human), inputId: 'b' }])
  expect(conversationTitle(mixed)).toBe(automatic.text)
  expect([...openTextEventHistory(mixed).passages()]).toMatchObject([
    { role: 'user', text: automatic.text, revision: 4 },
    { role: 'assistant', text: 'Answer', revision: 3, anchor: answer.anchor },
  ])
})

it('round-trips durable human, goal and host origins through native persistence and replay', async () => {
  const root = await mkdtemp(join(tmpdir(), 'neo-turn-origin-'))
  const location = { root, sessionId }
  let writer, reader
  onTestFinished(async () => {
    try {
      await reader?.close()
      if (writer?.open) await writer.close()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  writer = await storage.createCommitLog(location, {
    header: { ...turnOriginJournalHeader(sessionId), workspace: 'synthetic', directoryId: 'd' },
  })
  const journal = commitLogJournal(writer)
  expect(journal.supportsTurnOrigin).toBe(true)
  expect(journal.supportsResultContext).toBe(true)
  expect(journal.supportsToolFacts).toBe(true)
  expect(journal.supportsSteering).toBe(true)
  const tracked = trackTextRecords(writer)
  const observed = []
  const detach = journal.subscribe((record) => observed.push(record))
  const facts = [admitted(human), started, steer(goal), applied, end]
  try {
    for (const [i, fact] of facts.entries()) {
      const receipt = await journal.append(i, fact)
      expect(receipt).toEqual({ revision: i + 1, fact })
      expect(tracked(i + 1).record).toEqual(receipt)
    }
    expect(await journal.read()).toEqual(observed)
    expect(observed[0].fact.origin).toStrictEqual(human)
    expect(observed[2].fact.origin).toStrictEqual(goal)
    expect(Object.isFrozen(observed[0].fact.origin)).toBe(true)
  } finally {
    detach()
    await writer.close()
  }
  reader = await storage.openCommitLog(location, 'read')
  const digests = reader.records().map((record) => record.digest)
  expect(digests).toHaveLength(facts.length + 1)
  expect(digests.every((digest) => /^[0-9a-f]{64}$/.test(digest))).toBe(true)
  expect(readTextJournal(reader)).toEqual(observed)
  const history = openTextEventHistory(reader)
  expect(history.birth).toBe('0.' + digests[0])
  expect(history.inputs).toMatchObject([{ inputId: 'a', status: 'completed', origin: human }])
  expect(history.steering).toMatchObject([{ steerId: 's', status: 'applied', origin: goal }])
  expect(findTextJournalInput(reader, 'a')).toMatchObject({ origin: human, status: 'completed' })
  const selected = history.window(history.birth, 'after', 5).events
  expect(selected[0].fact.origin).toStrictEqual(human)
  expect(selected[2].fact.origin).toStrictEqual(goal)
  expect(reader.records().map((record) => record.digest)).toEqual(digests)
})

it('persists origins from a live schema-4 core session across reopen, and rejects malformed or altered origins', async () => {
  const root = await mkdtemp(join(tmpdir(), 'neo-turn-origin-session-'))
  const location = { root, sessionId }
  let writer, reader, first, second
  onTestFinished(async () => {
    try {
      await second?.close()
      await first?.close()
      await reader?.close()
      if (writer?.open) await writer.close()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  writer = await storage.createCommitLog(location, { header: turnOriginJournalHeader(sessionId) })
  const gate = Promise.withResolvers()
  let calls = 0
  first = await openTextSession(commitLogJournal(writer), {
    async generate(_request, emit) {
      if (calls++ === 0) {
        await gate.promise
        emit('interrupted')
        return { type: 'end' }
      }
      emit('final')
      return { type: 'end' }
    },
  })
  await first.submit('turn', 'hello', { origin: host })
  await vi.waitFor(() => expect(first.approvalState()).toBeDefined())
  await first.steer('guide', 'more', { origin: human })
  await expect(first.steer('bad', 'x', { origin: { kind: 'host', purpose: '' } })).rejects.toMatchObject({
    code: 'INVALID_TURN_ORIGIN',
  })
  gate.resolve()
  expect(await first.settled('turn')).toMatchObject({ status: 'completed', origin: host })
  await first.close()
  first = undefined
  await writer.close()
  writer = undefined

  reader = await storage.openCommitLog(location, 'read')
  const history = openTextEventHistory(reader)
  expect(history.inputs).toMatchObject([{ inputId: 'turn', origin: host }])
  expect(history.steering).toMatchObject([{ steerId: 'guide', origin: human }])

  // A raw fact with a malformed origin is rejected at read time.
  const rawRecords = reader.records()
  const badFact = structuredClone(rawRecords[1].ops[0].patch.neoTextFact)
  badFact.origin = { kind: 'human', extra: true }
  const corruptRecords = rawRecords.map((record, i) =>
    i === 1 ? { ...record, ops: [{ kind: 'meta', patch: { neoTextFact: badFact } }] } : record,
  )
  const corrupt = {
    open: true,
    sessionId,
    header: reader.header,
    records: () => corruptRecords,
  }
  expect(() => readTextJournal(corrupt)).toThrow()
  expect(() => openTextEventHistory(corrupt)).toThrow()

  // The original hash chain and record digests remain intact after reopening.
  expect(reader.records().map((record) => record.digest)).toEqual(rawRecords.map((record) => record.digest))
  await reader.close()
  reader = undefined

  writer = await storage.openCommitLog(location, 'write')
  second = await openTextSession(commitLogJournal(writer), {
    async generate(_request, emit) {
      emit('later')
      return { type: 'end' }
    },
  })
  expect(second.input('turn').origin).toEqual(host)
  expect(second.steerState('guide').origin).toEqual(human)
  // A fresh turn must bring its own origin; it never inherits the prior human label.
  await second.submit('next', 'follow up')
  expect(await second.settled('next')).toMatchObject({ status: 'completed' })
  expect(second.input('next').origin).toBeUndefined()
  await second.submit('human-next', 'explicit', { origin: human })
  expect(second.input('human-next').origin).toEqual(human)
  await second.close()
  second = undefined
})
