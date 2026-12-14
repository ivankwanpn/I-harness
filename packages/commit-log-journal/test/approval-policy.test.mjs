import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import { completedTextTurns } from '@ih-neo/core'
import {
  commitLogJournal,
  enumerateCommittedOutputs,
  findTextJournalInput,
  inspectForkSourceCut,
  locateCommittedToolResult,
  openTextEventHistory,
  readCommittedOutputAt,
  readSelectedTextRecords,
  readTextJournal,
  textJournalHeader,
  toolContextJournalHeader,
  toolJournalHeader,
  trackTextRecords,
} from '@ih-neo/commit-log-journal'

const sessionId = 'synthetic-approval'
const headers = [toolJournalHeader(sessionId), toolContextJournalHeader(sessionId)]
const inputId = 'task'
const turn = { inputId, start: 2 }
const admitted = { type: 'input/admitted', inputId, text: 'Question' }
const started = { type: 'turn/start', inputId }
const call = (id) => ({ id, name: 'inspect', argumentsJson: '{}' })
const request = { type: 'tool/request', ...turn, text: 'Checking', calls: [call('first')] }
const first = { request: 3, callId: 'first' }
const change = { type: 'turn/approval-policy', ...turn, previousRevision: 2, policy: 'ask-all' }
const decision = { type: 'tool/approval', ...turn, ...first, decision: 'allow' }
const result = { type: 'tool/result', ...turn, ...first, content: 'First output' }
const end = { type: 'turn/end', ...turn, answer: 'Answer' }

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

it('refuses policy changes and approval receipts on schema 1 before native append and on read', async () => {
  const header = textJournalHeader(sessionId)
  const prefix = [admitted, started]
  const writer = { ...snapshot(header, prefix), mode: 'write', append: vi.fn() }
  const journal = commitLogJournal(writer)
  const detach = journal.subscribe(vi.fn())
  try {
    for (const fact of [change, { ...decision, policy: 'ask-all', source: 'responder' }]) {
      await expect(journal.append(2, fact)).rejects.toThrow('tool-capable')
      const log = snapshot(header, [...prefix, fact])
      expect(() => readTextJournal(log)).toThrow('tool-capable')
      expect(() => readSelectedTextRecords(log, { inputIds: new Set([inputId]) })).toThrow('tool-capable')
      await expect(enumerateCommittedOutputs(log)).rejects.toMatchObject({ code: 'INVALID_OUTPUT_JOURNAL' })
    }
    expect(writer.append).not.toHaveBeenCalled()
  } finally {
    detach()
  }
})

it.each(headers)('keeps legacy decisions and implicit dispatch readable on schema $schema', (header) => {
  const legacy = snapshot(header, [
    { ...admitted, approval: 'ask-all' },
    started,
    request,
    decision,
    result,
    end,
  ])
  expect(openTextEventHistory(legacy).entryAt(4).record.fact).toStrictEqual(decision)
  expect(readCommittedOutputAt(legacy, 5)).toMatchObject({ request: 3, content: result.content })

  const dispatched = { ...change, call: { ...first, phase: 'dispatched' } }
  const log = snapshot(header, [admitted, started, request, dispatched, result, end])
  expect(openTextEventHistory(log).entryAt(4).record.fact).toStrictEqual(dispatched)
  expect(readCommittedOutputAt(log, 5)).toMatchObject({ request: 3, content: result.content })
})

it.each(headers)(
  'rejects a stale or automatic decision for a replaced pending question in output readers',
  async (header) => {
    const changeMode = { ...change, policy: 'scoped', call: { ...first, phase: 'pending' } }
    const prefix = [{ ...admitted, approval: 'ask-all' }, started, request, changeMode]
    for (const stale of [
      decision,
      { ...decision, policy: 'scoped', source: 'policy' },
      { ...decision, policy: 'ask-all', source: 'responder' },
    ]) {
      const log = snapshot(header, [...prefix, stale, result, end])
      expect(() => openTextEventHistory(log)).toThrow()
      expect(() => readCommittedOutputAt(log, 6)).toThrow()
      await expect(enumerateCommittedOutputs(log)).rejects.toMatchObject({ code: 'INVALID_OUTPUT_JOURNAL' })
    }
    const valid = snapshot(header, [
      ...prefix,
      { ...decision, policy: 'scoped', source: 'responder' },
      result,
      end,
    ])
    expect(readCommittedOutputAt(valid, 6)).toMatchObject({ content: result.content })
  },
)

it('keeps an unfinished turn readable when its latest event changes policy before any tool call', async () => {
  const log = snapshot(headers[0], [admitted, started, change])
  const history = openTextEventHistory(log)
  expect(history.inputs).toMatchObject([{ ...turn, status: 'started' }])
  expect(history.window(history.entryAt(2).anchor, 'after').events).toEqual([{ revision: 3, fact: change }])
  expect(completedTextTurns(readTextJournal(log))).toEqual([])
  expect((await enumerateCommittedOutputs(log)).rows).toEqual([])
})

it('rejects stale policy revisions, unrelated calls and malformed approval metadata', async () => {
  const prefix = [admitted, started, request, change]
  const next = { ...change, previousRevision: 4, policy: 'scoped' }
  const invalid = { code: 'INVALID_OUTPUT_JOURNAL' }
  for (const fact of [
    { ...next, previousRevision: 2 },
    { ...next, call: { ...first, phase: 'pending', callId: 'other' } },
    { ...next, call: { ...first, phase: 'unknown' } },
    { ...decision, policy: 'ask-all' },
    { ...decision, source: 'responder' },
    { ...decision, policy: 'ask-all', source: 'responder', request: 4 },
  ]) {
    const log = snapshot(headers[0], [...prefix, fact])
    expect(() => openTextEventHistory(log)).toThrow('Invalid text-session history')
    expect(() => readCommittedOutputAt(log, 5)).toThrow(expect.objectContaining(invalid))
    await expect(enumerateCommittedOutputs(log)).rejects.toMatchObject(invalid)
  }
})

const installed = join(
  process.env.ProgramFiles || 'C:/Program Files',
  'I-harness Desktop',
  'resources',
  'gateway',
)
const runtime =
  process.env.IH_AUDIT_GATEWAY ??
  process.env.IH_NEO_RUNTIME ??
  (process.platform === 'win32' && existsSync(installed) ? installed : undefined)
const entry =
  process.env.IH_NEO_COMMIT_LOG_ENTRY ??
  (runtime && createRequire(join(runtime, 'package.json')).resolve('@i-harness/session-commit-log'))

it.skipIf(!entry).each(headers)(
  'commits and reopens policy changes without splitting the turn or tool batch on schema $schema',
  async (header) => {
    const storage = await import(pathToFileURL(entry).href)
    const root = await mkdtemp(join(tmpdir(), 'neo-approval-policy-'))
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
    const facts = [
      { ...admitted, approval: 'ask-all' },
      started,
      { ...request, calls: [call('first'), call('second')] },
      { ...change, policy: 'scoped', call: { ...first, phase: 'pending' } },
      { ...decision, policy: 'scoped', source: 'responder' },
      result,
      { ...change, previousRevision: 4, policy: 'ask-changes' },
      { ...decision, callId: 'second', policy: 'ask-changes', source: 'policy' },
      { ...result, callId: 'second', content: 'Second output' },
      end,
    ]
    writer = await storage.createCommitLog(location, { header })
    const journal = commitLogJournal(writer)
    const tracked = trackTextRecords(writer)
    const observed = []
    const detach = journal.subscribe((record) => observed.push(record))
    try {
      for (const [i, fact] of facts.entries()) {
        const receipt = await journal.append(i, fact)
        expect(receipt).toEqual({ revision: i + 1, fact })
        expect(tracked(i + 1).record).toEqual(receipt)
        expect(readCommittedOutputAt(writer, i + 1)?.content).toBe(fact.content)
      }
      expect(await journal.read()).toEqual(observed)
    } finally {
      detach()
      await writer.close()
    }

    reader = await storage.openCommitLog(location, 'read')
    const history = openTextEventHistory(reader)
    expect(history.page().events).toEqual(observed)
    expect(Object.isFrozen(history.entryAt(4).record.fact.call)).toBe(true)
    expect(findTextJournalInput(reader, inputId)).toMatchObject({
      ...turn,
      approval: 'ask-all',
      status: 'completed',
      answer: end.answer,
    })
    const after = history.entryAt(3).anchor
    const selected = readSelectedTextRecords(reader, { inputIds: new Set([inputId]), after })
    expect(selected.records.map(({ record }) => record)).toEqual(observed.slice(3))
    expect([...history.passages()].map(({ revision, text }) => [revision, text])).toEqual([
      [10, 'Answer'],
      [3, 'Checking'],
      [1, 'Question'],
    ])
    const turns = completedTextTurns(readTextJournal(reader))
    expect(turns).toMatchObject([{ ...turn, end: 10, revisions: [1, 3, 6, 9, 10] }])
    expect(turns[0].messages.map((message) => message.content)).toEqual([
      'Question',
      'Checking',
      'First output',
      'Second output',
      'Answer',
    ])

    const { sourceBirth, rows } = await enumerateCommittedOutputs(reader)
    expect(rows.map((row) => [row.request, row.revision, row.callId])).toEqual([
      [3, 6, 'first'],
      [3, 9, 'second'],
    ])
    for (const { callId, revision, content } of rows) {
      const ref = { sessionId, birth: sourceBirth, ...turn, request: 3, callId, toolName: 'inspect' }
      expect(locateCommittedToolResult(reader, ref)).toEqual({
        requestAnchor: after,
        resultAnchor: history.entryAt(revision).anchor,
        content,
      })
    }
    const cut = (revision, boundary) =>
      inspectForkSourceCut(reader, {
        sourceSessionId: sessionId,
        sourceBirth,
        sourceAnchor: history.entryAt(revision).anchor,
        sourceInputId: inputId,
        boundary,
      })
    for (const revision of [4, 5, 7, 8]) {
      expect(cut(revision, 'before')).toBeUndefined()
      expect(cut(revision, 'through')).toBeUndefined()
    }
    expect(cut(1, 'before')).toBeDefined()
    expect(cut(10, 'through')).toBeDefined()
  },
)
