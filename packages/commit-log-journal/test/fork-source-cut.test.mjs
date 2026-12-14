import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, rename, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { inspectForkSourceCut, toolContextJournalHeader } from '@ih-neo/commit-log-journal'

const sessionId = 'synthetic-parent'
const admitted = (inputId) => ({ type: 'input/admitted', inputId, text: 'fixture question' })
const started = (inputId) => ({ type: 'turn/start', inputId })
const ended = (inputId, start) => ({ type: 'turn/end', inputId, start, answer: 'fixture answer' })
const event = (neoTextFact) => ({ kind: 'meta', patch: { neoTextFact } })

function snapshot(facts, header = toolContextJournalHeader(sessionId)) {
  const ops = [{ kind: 'header', value: header }, ...facts.map(event)]
  const records = ops.map((op, i) => ({
    seq: i + 1,
    digest: createHash('sha256').update(`synthetic:${i}`).digest('hex'),
    entries: [],
    ops: [op],
  }))
  return { sessionId, open: true, header: () => header, records: () => records }
}

function reference(log, revision, boundary = 'through', sourceInputId) {
  const records = log.records()
  return {
    sourceSessionId: log.sessionId,
    sourceBirth: records[0].digest,
    sourceAnchor: revision + '.' + records[revision].digest,
    boundary,
    ...(sourceInputId !== undefined && { sourceInputId }),
  }
}

it('matches the exact admission or completed turn and returns only the observed cut coordinates', () => {
  const log = snapshot([
    admitted('first'),
    started('first'),
    ended('first', 2),
    admitted('second'),
    started('second'),
    ended('second', 5),
  ])
  const before = reference(log, 4, 'before', 'second')
  const through = reference(log, 3)
  expect(inspectForkSourceCut(log, before)).toStrictEqual({
    sourceAnchor: before.sourceAnchor,
    boundary: 'before',
    sourceInputId: 'second',
  })
  const observed = { sourceAnchor: through.sourceAnchor, boundary: 'through', sourceInputId: 'first' }
  expect(inspectForkSourceCut(log, through)).toStrictEqual(observed)
  expect(inspectForkSourceCut(log, { ...through, sourceInputId: 'first' })).toStrictEqual(observed)
  for (const invalid of [
    reference(log, 4, 'before'),
    reference(log, 4, 'before', 'first'),
    reference(log, 3, 'through', 'second'),
    reference(log, 3, 'before', 'first'),
    reference(log, 2),
    reference(log, 4),
    { ...through, boundary: 'after' },
    { ...through, sourceInputId: 'first ' },
    { ...through, sourceInputId: null },
  ])
    expect(inspectForkSourceCut(log, invalid)).toBeUndefined()
})

it('rejects stale or equivocal parent, digest, revision and fact identities', () => {
  const log = snapshot([admitted('same'), started('same'), ended('same', 2)])
  const ref = reference(log, 3)
  const [birth, admission, start, end] = log.records()
  for (const invalid of [
    { ...ref, sourceSessionId: 'different-parent' },
    { ...ref, sourceBirth: end.digest },
    { ...ref, sourceBirth: '0.' + birth.digest },
    { ...ref, sourceAnchor: '3.' + admission.digest },
    { ...ref, sourceAnchor: '03.' + end.digest },
    { ...ref, sourceAnchor: '4.' + end.digest },
    { ...ref, sourceAnchor: '9007199254740992.' + end.digest },
    { ...ref, sourceAnchor: '3.' + end.digest.toUpperCase() },
    { ...ref, sourceAnchor: ref.sourceAnchor + '\n' },
  ])
    expect(inspectForkSourceCut(log, invalid)).toBeUndefined()

  const withRecords = (records) => ({ ...log, records: () => records })
  for (const invalid of [
    { ...log, open: false },
    { ...log, header: () => toolContextJournalHeader('different-parent') },
    withRecords([
      { ...birth, ops: [{ kind: 'header', value: toolContextJournalHeader('different-parent') }] },
      admission,
      start,
      end,
    ]),
    withRecords([birth, admission, start, { ...end, seq: end.seq + 1 }]),
    withRecords([birth, admission, start, { ...end, ops: [...end.ops, event(ended('other', 2))] }]),
    withRecords([birth, admission, start, { ...end, ops: [event({ ...ended('same', 2), answer: null })] }]),
  ])
    expect(inspectForkSourceCut(invalid, ref)).toBeUndefined()
})

it('reads only the native birth and target slots across thousands of repeated queries', () => {
  const unrelated = {
    type: 'tool/result',
    get inputId() {
      throw new Error('Unrelated fact was read')
    },
    get content() {
      throw new Error('Unrelated tool content was read')
    },
  }
  const revision = 4097
  const log = snapshot([...Array(4096).fill(unrelated), ended('target', 2)])
  const ref = reference(log, revision)
  const [birth] = log.records()
  const wrongBoundary = reference(log, 1)
  const wrongTarget = log.records()[1]
  const target = log.records()[revision]
  const visits = { birth: 0, target: 0, wrongTarget: 0 }
  const indexed = new Proxy([], {
    get(_array, key) {
      if (key === '0') {
        visits.birth++
        return birth
      }
      if (key === String(revision)) {
        visits.target++
        return target
      }
      if (key === '1') {
        visits.wrongTarget++
        return wrongTarget
      }
      throw new Error('Unexpected index ' + String(key))
    },
  })
  const reader = { ...log, records: () => indexed }
  for (let i = 0; i < 2000; i++) {
    expect(inspectForkSourceCut(reader, ref)?.sourceInputId).toBe('target')
  }
  expect(inspectForkSourceCut(reader, wrongBoundary)).toBeUndefined()
  expect(visits).toStrictEqual({ birth: 2001, target: 2000, wrongTarget: 1 })
})

it('uses native facts even when the source carries an inherited history snapshot', () => {
  const inherited = createHash('sha256').update('inherited-birth').digest('hex')
  const header = {
    ...toolContextJournalHeader(sessionId),
    fork: { sourceBirth: inherited },
    get forkContent() {
      throw new Error('Inherited history must not be decoded')
    },
  }
  const log = snapshot([admitted('local'), started('local'), ended('local', 2)], header)
  const ref = reference(log, 3)
  expect(inspectForkSourceCut(log, ref)?.sourceInputId).toBe('local')
  expect(inspectForkSourceCut(log, { ...ref, sourceBirth: inherited })).toBeUndefined()
  expect(inspectForkSourceCut(log, { ...ref, sourceInputId: 'inherited-input' })).toBeUndefined()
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

describe.skipIf(!storage)('fork cuts on native read snapshots', () => {
  async function location(onTestFinished) {
    const root = await mkdtemp(join(tmpdir(), 'neo-fork-cut-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    return { root, sessionId }
  }

  const create = (options, day = 1) =>
    storage.createCommitLog(
      {
        ...options,
        now: () => new Date(Date.UTC(2026, 0, day)),
      },
      { header: toolContextJournalHeader(sessionId) },
    )
  const append = (writer, fact) => writer.append({ ops: [event(fact)] })
  const complete = async (writer, id) => {
    await append(writer, admitted(id))
    const start = await append(writer, started(id))
    await append(writer, ended(id, start.seq - 1))
  }

  it('keeps a birth-only cut valid across concurrent appends and a passive refresh', async ({
    onTestFinished,
  }) => {
    const options = await location(onTestFinished)
    const writer = await create(options)
    let reader
    try {
      reader = await storage.openCommitLog(options, 'read')
      const zero = reference(reader, 0)
      const expected = { sourceAnchor: zero.sourceAnchor, boundary: 'through' }
      const [, cutDuringAppend] = await Promise.all([
        complete(writer, 'first'),
        Promise.resolve().then(() => inspectForkSourceCut(reader, zero)),
      ])
      expect(cutDuringAppend).toStrictEqual(expected)
      expect(inspectForkSourceCut(reader, reference(writer, 3))).toBeUndefined()
      await reader.refresh()
      expect(inspectForkSourceCut(reader, zero)).toStrictEqual(expected)
      expect(inspectForkSourceCut(reader, { ...zero, sourceInputId: 'first' })).toBeUndefined()
      expect(
        inspectForkSourceCut(reader, { ...zero, boundary: 'before', sourceInputId: 'first' }),
      ).toBeUndefined()
      const before = reference(reader, 1, 'before', 'first')
      const through = reference(reader, 3)
      expect(inspectForkSourceCut(reader, before)?.sourceInputId).toBe('first')
      expect(inspectForkSourceCut(reader, through)?.sourceInputId).toBe('first')
      await complete(writer, 'second')
      await reader.refresh()
      expect(inspectForkSourceCut(reader, through)?.sourceInputId).toBe('first')
      expect(inspectForkSourceCut(reader, reference(reader, 6))?.sourceInputId).toBe('second')
    } finally {
      await reader?.close()
      await writer.close()
    }
  })

  it('rejects an old cut after the same session ID is replaced at the same location', async ({
    onTestFinished,
  }) => {
    const options = await location(onTestFinished)
    const original = await create(options)
    let birth, through
    try {
      await complete(original, 'reused-input')
      birth = reference(original, 0)
      through = reference(original, 3)
    } finally {
      await original.close()
    }
    await rename(join(options.root, sessionId), join(options.root, 'retired-source'))
    const replacement = await create(options, 2)
    try {
      await complete(replacement, 'reused-input')
    } finally {
      await replacement.close()
    }
    const reader = await storage.openCommitLog(options, 'read')
    try {
      expect(inspectForkSourceCut(reader, birth)).toBeUndefined()
      expect(inspectForkSourceCut(reader, through)).toBeUndefined()
      const current = reference(reader, 3)
      expect(current.sourceBirth).not.toBe(through.sourceBirth)
      expect(inspectForkSourceCut(reader, { ...current, sourceAnchor: through.sourceAnchor })).toBeUndefined()
      expect(inspectForkSourceCut(reader, current)?.sourceInputId).toBe('reused-input')
    } finally {
      await reader.close()
    }
  })

  it('does not mistake a compacted native document checkpoint for an empty text-session birth', async ({
    onTestFinished,
  }) => {
    const options = { ...(await location(onTestFinished)), compactDocuments: true }
    const writer = await storage.createCommitLog(options, { header: { kind: 'document-store', sessionId } })
    try {
      for (let i = 0; i < 65; i++) {
        await writer.append({ ops: [{ kind: 'doc-clear', key: 'fixture' }] })
      }
      expect(writer.records()).toHaveLength(66)
    } finally {
      await writer.close()
    }
    const maintenance = await storage.openCommitLog(options, 'write')
    await maintenance.close()
    const reader = await storage.openCommitLog(options, 'read')
    try {
      expect(reader.records()).toHaveLength(1)
      expect(reader.records()[0].ops.map(({ kind }) => kind)).toEqual(['header', 'doc-clear'])
      expect(inspectForkSourceCut(reader, reference(reader, 0))).toBeUndefined()
    } finally {
      await reader.close()
    }
  })
})
