import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it, onTestFinished, vi } from 'vitest'
import {
  commitLogJournal,
  enumerateCommittedOutputs,
  readCommittedOutputAt,
  toolContextJournalHeader,
  toolJournalHeader,
  trackTextRecords,
} from '@ih-neo/commit-log-journal'

const sessionId = 'synthetic-output'
const exact = '警告 👩🏽‍💻\r\n原始診斷\0保持完整\n'
const modelContext = '{"detail":"this is not part of the recorded output"}'
const admitted = (inputId) => ({ type: 'input/admitted', inputId, text: 'fixture' })
const started = (inputId) => ({ type: 'turn/start', inputId })
const call = (id, name = 'read_fixture') => ({ id, name, argumentsJson: '{}' })
const request = (inputId, start, ...calls) => ({ type: 'tool/request', inputId, start, text: '', calls })
const result = (inputId, start, request, callId, content, extra = {}) => ({
  type: 'tool/result',
  inputId,
  start,
  request,
  callId,
  content,
  ...extra,
})
const event = (fact) => ({ kind: 'meta', patch: { neoTextFact: fact } })
const hash = (text) => createHash('sha256').update(text).digest('hex')
const anchor = (record) => record.seq - 1 + '.' + record.digest

function fixture(facts, header = toolContextJournalHeader(sessionId)) {
  const ops = [{ kind: 'header', value: header }, ...facts.map(event)]
  const records = ops.map((op, i) => ({
    seq: i + 1,
    digest: hash(JSON.stringify([i, op])),
    entries: [],
    ops: [op],
  }))
  return { open: true, sessionId, header: () => header, records: () => records }
}

const facts = [
  admitted('a'),
  started('a'),
  request('a', 2, call('one'), call('pending')),
  result('a', 2, 3, 'one', exact, { errorCode: 'FILE_NOT_FOUND', modelContext }),
  { type: 'turn/failed', inputId: 'a', start: 2, code: 'STOPPED_BY_FIXTURE' },
  admitted('b'),
  started('b'),
  request('b', 7, call('one', 'second_tool')),
  result('b', 7, 8, 'one', 'another result'),
  { type: 'turn/stopped', inputId: 'b', start: 7 },
  admitted('live'),
  started('live'),
  request('live', 12, call('running')),
]

it('returns raw native output through failed and stopped turns with a later valid partial batch', async () => {
  const log = fixture(facts, { ...toolContextJournalHeader(sessionId), forkContent: 'inherited story' })
  const raw = log.records()
  const found = await enumerateCommittedOutputs(log)
  expect(found).toStrictEqual({
    sourceSessionId: sessionId,
    sourceBirth: raw[0].digest,
    headAnchor: anchor(raw[13]),
    throughAnchor: anchor(raw[13]),
    rows: [
      {
        provenance: 'native',
        sourceSessionId: sessionId,
        sourceBirth: raw[0].digest,
        inputId: 'a',
        start: 2,
        request: 3,
        revision: 4,
        requestAnchor: anchor(raw[3]),
        resultAnchor: anchor(raw[4]),
        callId: 'one',
        tool: 'read_fixture',
        content: exact,
        modelContext,
        errorCode: 'FILE_NOT_FOUND',
      },
      {
        provenance: 'native',
        sourceSessionId: sessionId,
        sourceBirth: raw[0].digest,
        inputId: 'b',
        start: 7,
        request: 8,
        revision: 9,
        requestAnchor: anchor(raw[8]),
        resultAnchor: anchor(raw[9]),
        callId: 'one',
        tool: 'second_tool',
        content: 'another result',
      },
    ],
  })
  expect(found.rows.every(Object.isFrozen)).toBe(true)
  expect(readCommittedOutputAt(log, 4, { sourceBirth: raw[0].digest, resultAnchor: anchor(raw[4]) })).toEqual(
    found.rows[0],
  )
  expect(readCommittedOutputAt(log, 13)).toBeUndefined()
  expect(readCommittedOutputAt(log, 14)).toBeUndefined()
})

it('pins an exact inclusive cut and refuses stale, future or inconsistent coordinates', async () => {
  const log = fixture(facts)
  const raw = log.records()
  const cut = await enumerateCommittedOutputs(log, { throughRevision: 4, throughAnchor: anchor(raw[4]) })
  expect(cut.rows.map(({ revision }) => revision)).toEqual([4])
  expect(cut.headAnchor).toBe(anchor(raw[13]))
  expect(cut.throughAnchor).toBe(anchor(raw[4]))
  expect((await enumerateCommittedOutputs(log, { throughAnchor: anchor(raw[0]) })).rows).toEqual([])
  expect((await enumerateCommittedOutputs(log, { throughRevision: 3 })).rows).toEqual([])
  expect(readCommittedOutputAt(log, 9, { throughAnchor: anchor(raw[4]) })).toBeUndefined()
  await expect(enumerateCommittedOutputs(log, { throughRevision: 14 })).rejects.toMatchObject({
    code: 'STALE_OUTPUT_CUT',
  })
  await expect(enumerateCommittedOutputs(log, { throughAnchor: '4.' + raw[9].digest })).rejects.toMatchObject(
    { code: 'STALE_OUTPUT_CUT' },
  )
  await expect(
    enumerateCommittedOutputs(log, { throughRevision: 9, throughAnchor: anchor(raw[4]) }),
  ).rejects.toMatchObject({ code: 'INVALID_OUTPUT_CUT' })
  await expect(enumerateCommittedOutputs(log, { sourceBirth: raw[4].digest })).rejects.toMatchObject({
    code: 'STALE_OUTPUT_CUT',
  })
  expect(() => readCommittedOutputAt(log, 4, { resultAnchor: anchor(raw[9]) })).toThrow(
    expect.objectContaining({ code: 'STALE_OUTPUT_CUT' }),
  )
})

it('requires valid native birth, schema, start and ordered request ownership', async () => {
  const invalid = { code: 'INVALID_OUTPUT_JOURNAL' }
  for (const bad of [
    fixture([started('a'), request('a', 1, call('one')), result('a', 1, 2, 'one', exact)]),
    fixture([...facts.slice(0, 3), result('other', 2, 3, 'one', exact)]),
    fixture([...facts.slice(0, 3), result('a', 1, 3, 'one', exact)]),
    fixture([...facts.slice(0, 3), result('a', 2, 4, 'one', exact)]),
    fixture([...facts.slice(0, 3), result('a', 2, 3, 'pending', exact)]),
    fixture([...facts.slice(0, 4), result('a', 2, 3, 'one', 'duplicate')]),
    fixture([...facts.slice(0, 5), result('a', 2, 3, 'pending', 'late result')]),
    fixture(facts, toolJournalHeader(sessionId)),
    { ...fixture(facts), sessionId: 'another-owner' },
    { ...fixture(facts), open: false },
  ])
    await expect(enumerateCommittedOutputs(bad)).rejects.toMatchObject(invalid)
  const log = fixture(facts)
  const [birth, ...raw] = log.records()
  const graft = {
    ...log,
    records: () => [{ ...birth, ops: [{ kind: 'header', value: toolJournalHeader(sessionId) }] }, ...raw],
  }
  await expect(enumerateCommittedOutputs(graft)).rejects.toMatchObject(invalid)
  const malformed = fixture([...facts.slice(0, 4), result('a', 2, 3, 'one', 'duplicate')])
  expect(readCommittedOutputAt(malformed, 4)?.content).toBe(exact)
  expect(() => readCommittedOutputAt(malformed, 5)).toThrow(expect.objectContaining(invalid))
})

it('enumerates once and reuses its point index across an advancing reader snapshot', async () => {
  const log = fixture(facts.slice(0, 5))
  let raw = log.records(),
    visits = 0
  const reader = {
    ...log,
    records: () =>
      new Proxy(raw, {
        get(target, key, receiver) {
          if (typeof key === 'string' && /^\d+$/.test(key)) visits++
          return Reflect.get(target, key, receiver)
        },
      }),
  }
  expect(readCommittedOutputAt(reader, 4)?.content).toBe(exact)
  const seen = visits
  for (let i = 0; i < 10; i++) expect(readCommittedOutputAt(reader, 4)?.content).toBe(exact)
  expect(visits - seen).toBeLessThanOrEqual(30)
  raw = fixture(facts).records()
  expect(readCommittedOutputAt(reader, 9)?.content).toBe('another result')
  visits = 0
  await enumerateCommittedOutputs(reader)
  expect(visits).toBeLessThanOrEqual(raw.length + 3)
})

it('cancels a long enumeration without yielding a partial answer', async () => {
  const log = fixture(Array.from({ length: 800 }, (_, i) => admitted('queued-' + i)))
  const control = new AbortController()
  const reason = new Error('abort output scan')
  const reading = enumerateCommittedOutputs(log, { signal: control.signal })
  control.abort(reason)
  await expect(reading).rejects.toBe(reason)
})

const installed = join(
  process.env.ProgramFiles || 'C:/Program Files',
  'I-harness Desktop',
  'resources',
  'gateway',
)
const runtime =
  process.env.IH_NEO_RUNTIME ??
  (process.platform === 'win32' && existsSync(installed) ? installed : undefined)
const entry =
  process.env.IH_NEO_COMMIT_LOG_ENTRY ??
  (runtime && createRequire(join(runtime, 'package.json')).resolve('@i-harness/session-commit-log'))
const storage = entry && (await import(pathToFileURL(entry).href))

it.skipIf(!storage)(
  'reads fresh native records after commit without copying the live writer snapshot again',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'neo-committed-outputs-'))
    const location = { root, sessionId }
    const writer = await storage.createCommitLog(location, { header: toolContextJournalHeader(sessionId) })
    let reader
    onTestFinished(async () => {
      try {
        await reader?.close()
        if (writer.open) await writer.close()
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    })
    const live = {
      sessionId,
      mode: 'write',
      get open() {
        return writer.open
      },
      append: writer.append,
      header: writer.header,
      records: vi.fn(writer.records),
    }
    const journal = commitLogJournal(live)
    const detach = journal.subscribe(() => {})
    trackTextRecords(live)
    for (const [i, fact] of facts.entries()) {
      const { revision } = await journal.append(i, fact)
      const output = readCommittedOutputAt(live, revision)
      expect(output?.revision).toBe(fact.type === 'tool/result' ? revision : undefined)
    }
    expect(live.records).toHaveBeenCalledTimes(1)
    detach()
    await writer.close()
    reader = await storage.openCommitLog(location, 'read')
    const snapshot = await enumerateCommittedOutputs(reader)
    expect(snapshot.rows.map(({ content }) => content)).toEqual([exact, 'another result'])
    expect(snapshot.rows[0].modelContext).toBe(modelContext)
    expect(snapshot.headAnchor).toBe(anchor(reader.records().at(-1)))
  },
)
