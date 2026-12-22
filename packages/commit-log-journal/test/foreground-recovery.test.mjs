import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { openTextSession } from '@ih-neo/core'
import { createCommitLog, openCommitLog } from '@ih-neo/session-commit-log'
import {
  commitLogJournal,
  findTextJournalInput,
  openTextEventHistory,
  readTextJournal,
  textJournalHeader,
  toolJournalHeader,
  toolContextJournalHeader,
  turnOriginJournalHeader,
} from '@ih-neo/commit-log-journal'

const sessionId = 'foreground-recovery'
const human = { kind: 'human' }
const admit = (inputId, origin) => ({ type: 'input/admitted', inputId, text: inputId, ...(origin && { origin }) })
const start = (inputId) => ({ type: 'turn/start', inputId })
const append = (writer, neoTextFact) => writer.append({ ops: [{ kind: 'meta', patch: { neoTextFact } }] })

async function seed(header, facts) {
  const root = await mkdtemp(join(tmpdir(), 'neo-foreground-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const location = { root, sessionId }
  const writer = await createCommitLog(location, { header })
  try {
    for (const fact of facts) await append(writer, fact)
  } finally {
    await writer.close()
  }
  return location
}

it('preserves dormant admissions and foreground claims through two native writer reopens', async () => {
  const queue = [
    admit('unsent-user-input', human),
    admit('unsent-host-input', { kind: 'host', purpose: 'automation' }),
    admit('unsent-goal-input', { kind: 'goal', goalId: 'g', revision: 1, round: 1 }),
  ]
  const location = await seed(turnOriginJournalHeader(sessionId), queue)
  const received = []
  const model = {
    async generate(request, emit) {
      received.push([request.inputId, request.messages.filter((m) => m.role === 'user').map((m) => m.content)])
      emit('status only')
      return { type: 'end' }
    },
  }
  const questions = ['report-status', 'clarify-status']
  let prefix
  for (const [i, id] of questions.entries()) {
    const writer = await openCommitLog(location, 'write')
    let session
    try {
      if (prefix) expect(writer.records().map((r) => r.digest)).toEqual(prefix)
      session = await openTextSession(commitLogJournal(writer), model, { deferRestoredQueue: true })
      expect(session.queueDormant).toBe(true)
      if (i) {
        const [previous] = questions
        const duplicate = await session.submit(previous, previous, { origin: human })
        expect(duplicate.status).toBe('completed')
        expect(writer.records().map((r) => r.digest)).toEqual(prefix)
      }
      await session.submit(id, id, { origin: human })
      expect(await session.settled(id)).toMatchObject({ status: 'completed', answer: 'status only' })
      expect(session.queueDormant).toBe(true)
      expect(received).toHaveLength(i + 1)
      prefix = writer.records().map((r) => r.digest)
    } finally {
      await session?.close()
      await writer.close()
    }
  }

  expect(received).toEqual([['report-status', ['report-status']], ['clarify-status', questions]])
  const reader = await openCommitLog(location, 'read')
  try {
    const history = openTextEventHistory(reader)
    expect(reader.records().map((r) => r.digest)).toEqual(prefix)
    expect(history.inputs.slice(0, queue.length)).toEqual(queue.map(({ inputId, text, origin }, i) => ({
      inputId, text, origin, admitted: i + 1, status: 'queued',
    })))
    expect(history.page().events.map((r) => r.fact).filter((f) => f.type === 'turn/start')).toEqual(
      questions.map((id) => ({ ...start(id), beforeQueued: 1 })),
    )
    for (const input of history.inputs) expect(findTextJournalInput(reader, input.inputId)).toEqual(input)
  } finally {
    await reader.close()
  }
})

it('rejects a validly encoded marker tied to the wrong queue head before any model call', async () => {
  const location = await seed(turnOriginJournalHeader(sessionId), [
    admit('old', human), admit('second', human), admit('question', human),
    { ...start('question'), beforeQueued: 2 },
  ])
  const writer = await openCommitLog(location, 'write')
  try {
    const before = writer.records().map((r) => r.digest)
    const generate = vi.fn()
    expect(() => openTextEventHistory(writer)).toThrow('Invalid text-session history')
    await expect(openTextSession(commitLogJournal(writer), { generate }, { deferRestoredQueue: true }))
      .rejects.toMatchObject({ code: 'OPEN_FAILED', component: 'journal' })
    expect(generate).not.toHaveBeenCalled()
    expect(writer.records().map((r) => r.digest)).toEqual(before)
  } finally {
    await writer.close()
  }
})

it.each([textJournalHeader, toolJournalHeader, toolContextJournalHeader].map((header) => header(sessionId)))(
  'keeps FIFO and rejects beforeQueued on append and read in schema $schema',
  async (header) => {
    const location = await seed(header, [admit('first'), admit('second')])
    const writer = await openCommitLog(location, 'write')
    let session
    try {
      const journal = commitLogJournal(writer)
      const invalid = { ...start('second'), beforeQueued: 1 }
      const detach = journal.subscribe(() => {})
      try {
        await expect(journal.append(2, invalid)).rejects.toThrow('schema 4')
        expect(readTextJournal(writer)).toHaveLength(2)
      } finally {
        detach()
      }
      const generate = vi.fn(async () => ({ type: 'end' }))
      session = await openTextSession(journal, { generate })
      expect(await session.settled('second')).toMatchObject({ status: 'completed' })
      await session.close()
      expect(generate.mock.calls.map(([request]) => request.inputId)).toEqual(['first', 'second'])
      expect(readTextJournal(writer).map((r) => r.fact).filter((f) => f.type === 'turn/start'))
        .toEqual([start('first'), start('second')])
      await append(writer, invalid)
      expect(() => readTextJournal(writer)).toThrow('schema 4')
      expect(() => openTextEventHistory(writer)).toThrow('schema 4')
    } finally {
      await session?.close()
      await writer.close()
    }
  },
)
