import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { createCommitLog, openCommitLog } from '@ih-neo/session-commit-log'
import {
  commitLogJournal,
  openTextEventHistory,
  readSelectedTextRecords,
  readTextJournal,
  toolContextJournalHeader,
  trackTextRecords,
  turnOriginJournalHeader,
} from '@ih-neo/commit-log-journal'

const sessionId = 'steering-images'
const inputId = 'run'
const image = { sha256: 'a'.repeat(64), mediaType: 'image/png', bytes: 69, width: 1, height: 1, name: 'detail.png' }
const question = { type: 'input/admitted', inputId, text: 'question' }
const start = { type: 'turn/start', inputId }
const legacy = { type: 'steer/admitted', inputId, start: 2, steerId: 'item', text: 'correction' }
const photo = { ...legacy, text: '', origin: { kind: 'human' }, images: [image] }
const applied = { type: 'steer/applied', inputId, start: 2, after: 2, steerIds: ['item'] }
const answer = { type: 'turn/end', inputId, start: 2, answer: 'done' }

async function fixture(header) {
  const root = await mkdtemp(join(tmpdir(), 'neo-steering-images-'))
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
  writer = await createCommitLog(location, { header: header(sessionId) })
  const journal = commitLogJournal(writer)
  const detach = journal.subscribe(() => {})
  return {
    journal,
    tracked: trackTextRecords(writer),
    async reopen() {
      detach()
      await writer.close()
      reader = await openCommitLog(location, 'read')
      return reader
    },
  }
}

it('preserves steering references through native commits, anchored history and cold replay', async () => {
  const { journal, tracked, reopen } = await fixture(turnOriginJournalHeader)
  const mixed = { ...photo, steerId: 'mixed', text: 'compare' }
  const facts = [question, start, photo, mixed, { ...applied, steerIds: ['item', 'mixed'] }, answer]
  await expect(journal.append(0, { ...photo, images: [{ ...image, dataBase64: 'synthetic' }] })).rejects.toThrow()
  for (const [i, fact] of facts.entries()) await journal.append(i, fact)
  const { record, anchor } = tracked(3)
  expect(record).toEqual({ revision: 3, fact: photo })
  expect(Object.isFrozen(record.fact.images[0])).toBe(true)
  const reader = await reopen()
  expect(readTextJournal(reader).map(row => row.fact)).toEqual(facts)
  const history = openTextEventHistory(reader)
  expect(history.steering).toMatchObject([
    { status: 'applied', admitted: 3, images: [image], text: '' },
    { status: 'applied', admitted: 4, images: [image], text: 'compare' },
  ])
  expect(history.entryAt(3)).toMatchObject({ record, anchor })
  expect(history.page({ limit: 4 }).events[0]).toEqual(record)
  expect(history.window(anchor, 'around', 1).events).toEqual([record])
  expect(readSelectedTextRecords(reader, { inputIds: new Set([inputId]) }).records[2]).toEqual({ record, anchor })
  expect([...history.passages()].filter(row => row.role === 'steer')).toMatchObject([
    { revision: 4, text: 'compare' },
    { revision: 3, anchor, text: 'detail.png' },
  ])
})

it('keeps legacy text steering readable without allowing image steers on schema 3', async () => {
  const { journal, reopen } = await fixture(toolContextJournalHeader)
  await journal.append(0, question)
  await journal.append(1, start)
  await expect(journal.append(2, photo)).rejects.toThrow('schema 4')
  await expect(journal.append(2, { ...legacy, images: [image] })).rejects.toThrow()
  await journal.append(2, legacy)
  await journal.append(3, applied)
  await journal.append(4, answer)
  const history = openTextEventHistory(await reopen())
  expect(history.entryAt(3).record.fact).toStrictEqual(legacy)
  expect(history.steering[0]).not.toHaveProperty('images')
  expect(history.steering[0].status).toBe('applied')
})
