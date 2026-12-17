import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import * as api from '../src/index.ts'

const oracle = JSON.parse(readFileSync(new URL('./fixtures/v15-oracle.json', import.meta.url), 'utf8'))
const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const { COMMIT_FORMAT_VERSION, GENESIS_PREV, CommitFormatError } = api

function firstPayload() {
  return {
    v: COMMIT_FORMAT_VERSION,
    seq: 1,
    prev: GENESIS_PREV,
    at: oracle.times[0],
    entries: [{
      type: 'user/message',
      text: '貨運 🧾 "quote" \\ slash\nline',
      seq: 0,
      nested: { b: 2, a: [1, undefined, -0, Infinity] },
    }],
    ops: [
      { kind: 'header', value: oracle.header },
      { kind: 'meta', patch: { title: 'Ledger', count: 0 } },
    ],
  }
}

function secondPayload() {
  return {
    v: COMMIT_FORMAT_VERSION,
    seq: 2,
    prev: oracle.digests[0],
    at: oracle.times[1],
    entries: [
      { type: 'assistant/message', text: '回覆 🦊', seq: 1 },
      { type: 'tool/call', callId: 'c', name: 't', args: { n: -0, z: undefined } },
    ],
    ops: [
      { kind: 'meta', patch: { title: 'Ledger 2', '10': 10, '2': 2 } },
      { kind: 'doc', key: 'k1', side: { digest: oracle.sidecars[0].digest, bytes: oracle.sidecars[0].bytes } },
      { kind: 'intent', id: 'i1', intent: { cell: 'c1', writes: ['a'] } },
      { kind: 'seed', parent: 'parent', cut: 1, digest: sha256('seed') },
      { kind: 'batch', id: 'b1', prefixDigest: sha256('batch') },
    ],
  }
}

function thirdPayload() {
  return {
    v: COMMIT_FORMAT_VERSION,
    seq: 3,
    prev: oracle.digests[1],
    at: oracle.times[2],
    entries: [{ type: 'rewound', seq: 2 }, { type: 'tail', seq: 3 }],
    ops: [
      { kind: 'rewind', toSeq: 2 },
      { kind: 'intent-done', id: 'i1', outcome: 'failed' },
      { kind: 'doc-clear', key: 'k1' },
      { kind: 'doc', key: 'k2', side: { digest: oracle.sidecars[1].digest, bytes: oracle.sidecars[1].bytes } },
    ],
  }
}

function fourthPayload() {
  return {
    v: COMMIT_FORMAT_VERSION,
    seq: 4,
    prev: oracle.digests[2],
    at: oracle.times[3],
    entries: [{ type: 'deleted', seq: 3 }],
    ops: [{ kind: 'delete' }],
  }
}

function codeOf(action) {
  try { action(); return undefined } catch (error) {
    expect(error).toBeInstanceOf(CommitFormatError)
    expect(error.name).toBe('CommitFormatError')
    return error.code
  }
}

describe('v15 format vectors', () => {
  it('declares format 15 and the genesis previous digest', () => {
    expect(COMMIT_FORMAT_VERSION).toBe(15)
    expect(GENESIS_PREV).toBe('0'.repeat(64))
    expect(api.COMMIT_LOG_GENERATION).toBe(15)
    expect(api.generationFileName(15)).toBe('session.v15.jsonl')
  })

  it('matches frozen legacy canonical lines and digests for every op and entry shape', () => {
    const payloads = [firstPayload(), secondPayload(), thirdPayload(), fourthPayload()]
    for (const [index, payload] of payloads.entries()) {
      expect(api.commitDigest(payload), 'digest ' + index).toBe(oracle.digests[index])
      expect(api.encodeCommit(payload), 'line ' + index).toBe(oracle.lines[index])
      const decoded = api.decodeCommit(oracle.lines[index])
      expect(decoded.digest).toBe(oracle.digests[index])
      expect(JSON.parse(JSON.stringify(decoded))).toEqual(JSON.parse(oracle.lines[index]))
    }
    const file = payloads.map((payload) => api.encodeCommit(payload) + '\n').join('')
    const bytes = Buffer.from(file, 'utf8')
    expect(bytes.length).toBe(oracle.byteLength)
    expect(sha256(bytes)).toBe(oracle.fileSha256)
    expect(file).toBe(oracle.lines.join('\n') + '\n')
  })

  it('returns deeply frozen decoded records and folds every op kind', () => {
    const record = api.decodeCommit(oracle.lines[1])
    expect(Object.isFrozen(record)).toBe(true)
    expect(Object.isFrozen(record.entries)).toBe(true)
    expect(Object.isFrozen(record.entries[0])).toBe(true)
    expect(Object.isFrozen(record.entries[1].args)).toBe(true)
    expect(Object.isFrozen(record.ops)).toBe(true)
    expect(Object.isFrozen(record.ops[1])).toBe(true)
    expect(() => { record.entries[0].text = 'changed' }).toThrow(TypeError)
    expect(() => { record.ops[1].side.bytes = 0 }).toThrow(TypeError)

    const records = oracle.lines.map(api.decodeCommit)
    const view = api.foldCommits(records)
    expect(view.header).toEqual(oracle.header)
    expect(view.entries).toEqual([
      { nested: { a: [1, null, 0, null], b: 2 }, seq: 0, text: '貨運 🧾 "quote" \\ slash\nline', type: 'user/message' },
      { seq: 1, text: '回覆 🦊', type: 'assistant/message' },
      { seq: 3, type: 'deleted' },
    ])
    expect(view.meta).toEqual({ title: 'Ledger 2', count: 0, '10': 10, '2': 2 })
    expect([...view.documents.entries()]).toEqual([['k2', { digest: oracle.sidecars[1].digest, bytes: oracle.sidecars[1].bytes }]])
    expect(view.intents.size).toBe(0)
    expect([...view.batches.entries()]).toEqual([['b1', sha256('batch')]])
    expect(view.seed).toEqual({ parent: 'parent', cut: 1, digest: sha256('seed') })
    expect(Object.isFrozen(view.seed)).toBe(true)
    expect(view.deleted).toBe(true)
  })

  it('rejects malformed decode input with stable codes', () => {
    const valid = oracle.lines[0]
    const parsed = JSON.parse(valid)
    const cases = [
      ['not JSON', '{', 'shape'],
      ['non-object root', '[]', 'shape'],
      ['null root', 'null', 'shape'],
      ['wrong version', JSON.stringify({ ...parsed, v: 14 }), 'version'],
      ['zero seq', JSON.stringify({ ...parsed, seq: 0 }), 'shape'],
      ['fractional seq', JSON.stringify({ ...parsed, seq: 1.5 }), 'shape'],
      ['short prev', JSON.stringify({ ...parsed, prev: 'abc' }), 'shape'],
      ['uppercase prev', JSON.stringify({ ...parsed, prev: 'A'.repeat(64) }), 'shape'],
      ['empty at', JSON.stringify({ ...parsed, at: '' }), 'shape'],
      ['non-string at', JSON.stringify({ ...parsed, at: 1 }), 'shape'],
      ['entries not array', JSON.stringify({ ...parsed, entries: {} }), 'shape'],
      ['ops not array', JSON.stringify({ ...parsed, ops: {} }), 'shape'],
      ['invalid digest', JSON.stringify({ ...parsed, digest: '0'.repeat(63) }), 'shape'],
      ['altered content', JSON.stringify({ ...parsed, at: '2030-01-01T00:00:00.000Z' }), 'digest'],
    ]
    for (const [label, line, code] of cases) expect(codeOf(() => api.decodeCommit(line)), label).toBe(code)

    const payload = (overrides) => api.encodeCommit({ ...firstPayload(), ...overrides })
    expect(codeOf(() => api.decodeCommit(payload({ seq: 1, ops: [] }))), 'missing header').toBe('ops')
    expect(codeOf(() => api.decodeCommit(payload({ seq: 1, ops: [parsed.ops[0], parsed.ops[0]] }))), 'two headers').toBe('ops')
    expect(codeOf(() => api.decodeCommit(api.encodeCommit({ ...secondPayload(), ops: [{ kind: 'header', value: {} }] }))), 'late header').toBe('ops')

    const badOps = [
      null,
      [],
      { kind: 'unknown' },
      { kind: 'header', value: [] },
      { kind: 'header' },
      { kind: 'meta', patch: 'x' },
      { kind: 'meta', patch: [] },
      { kind: 'doc', key: '', side: { digest: 'x', bytes: 1 } },
      { kind: 'doc', key: 'k', side: { digest: '', bytes: 1 } },
      { kind: 'doc', key: 'k', side: { digest: 'x', bytes: -1 } },
      { kind: 'doc', key: 'k', side: { digest: 'x', bytes: 1.5 } },
      { kind: 'doc', key: 'k', side: null },
      { kind: 'doc-clear', key: '' },
      { kind: 'intent', id: '', intent: {} },
      { kind: 'intent', id: 'i', intent: [] },
      { kind: 'intent-done', id: 'i', outcome: 'other' },
      { kind: 'intent-done', id: '', outcome: 'committed' },
      { kind: 'batch', id: 'b', prefixDigest: 'A'.repeat(64) },
      { kind: 'batch', id: '', prefixDigest: 'a'.repeat(64) },
      { kind: 'seed', parent: 'p', cut: -1, digest: 'd' },
      { kind: 'seed', parent: 'p', cut: 1.5, digest: 'd' },
      { kind: 'seed', parent: '', cut: 0, digest: 'd' },
      { kind: 'seed', parent: 'p', cut: 0, digest: '' },
      { kind: 'rewind', toSeq: -1 },
      { kind: 'rewind', toSeq: 1.5 },
      { kind: 'rewind' },
    ]
    for (const op of badOps) {
      const line = JSON.stringify({ ...parsed, ops: [op], digest: '0'.repeat(64) })
      expect(codeOf(() => api.decodeCommit(line)), JSON.stringify(op)).toBe('ops')
    }
    expect(codeOf(() => api.parseOps('nope'))).toBe('ops')
    expect(codeOf(() => api.parseOp(null))).toBe('ops')
  })

  it('scans chains, reports a torn tail and refuses complete corrupt lines', () => {
    const complete = Buffer.from(oracle.lines.join('\n') + '\n', 'utf8')
    const scan = api.scanCommitLog(complete)
    expect(scan.records).toHaveLength(4)
    expect(scan.tornBytes).toBe(0)
    expect(Object.isFrozen(scan.records)).toBe(true)
    expect(scan.records.map((record) => record.digest)).toEqual(oracle.digests)

    const torn = Buffer.concat([complete, Buffer.from('{"v":15,"seq":5')])
    const tornScan = api.scanCommitLog(torn)
    expect(tornScan.records).toHaveLength(4)
    expect(tornScan.tornBytes).toBe(Buffer.byteLength('{"v":15,"seq":5'))

    expect(codeOf(() => api.scanCommitLog(Buffer.concat([complete, Buffer.from('{"v":15}\n')])))).toBe('shape')
    const wrongPrev = api.encodeCommit({ v: 15, seq: 2, prev: GENESIS_PREV, at: oracle.times[1], entries: [], ops: [] })
    const firstLine = oracle.lines[0] + '\n'
    expect(codeOf(() => api.scanCommitLog(Buffer.from(firstLine + wrongPrev + '\n')))).toBe('chain')
    const wrongSeq = api.encodeCommit({ v: 15, seq: 3, prev: oracle.digests[0], at: oracle.times[2], entries: [], ops: [] })
    expect(codeOf(() => api.scanCommitLog(Buffer.from(firstLine + wrongSeq + '\n')))).toBe('chain')
    expect(() => api.scanCommitLog(Buffer.from([0xff, 0x0a]))).toThrow(TypeError)
  })
})

describe('documentCheckpoint', () => {
  const sideFor = (key, index) => ({ digest: sha256(`doc:${key}:${index}`), bytes: index })
  function build(header, steps) {
    const records = []
    let prev = GENESIS_PREV
    for (const [index, ops] of steps.entries()) {
      const record = api.decodeCommit(api.encodeCommit({
        v: 15,
        seq: index + 1,
        prev,
        at: `2026-01-03T00:00:${String(index).padStart(2, '0')}.000Z`,
        entries: [],
        ops: [...(index === 0 ? [{ kind: 'header', value: header }] : []), ...ops],
      }))
      records.push(record)
      prev = record.digest
    }
    return records
  }

  it('waits for the obsolete-update threshold and keeps only the latest value per key', () => {
    const header = { kind: 'document-store', schema: 1 }
    const steps = []
    for (let i = 0; i < 60; i++) steps.push([{ kind: 'doc', key: 'a', side: sideFor('a', i) }])
    const before = build(header, steps)
    expect(api.documentCheckpoint(before, api.foldCommits(before))).toBeUndefined()
    for (let i = 60; i < 65; i++) steps.push([{ kind: 'doc', key: 'a', side: sideFor('a', i) }])
    const records = build(header, steps)
    const checkpoint = api.documentCheckpoint(records, api.foldCommits(records))
    expect(checkpoint).toBeDefined()
    expect(checkpoint.line.endsWith('\n')).toBe(true)
    expect(checkpoint.record.seq).toBe(1)
    expect(checkpoint.record.prev).toBe(GENESIS_PREV)
    expect(checkpoint.record.at).toBe(records.at(-1).at)
    expect(checkpoint.record.entries).toEqual([])
    expect(checkpoint.record.ops).toEqual([
      { kind: 'header', value: header },
      { kind: 'doc', key: 'a', side: sideFor('a', 64) },
    ])
    expect(checkpoint.line).toBe(api.encodeCommit({
      v: 15, seq: 1, prev: GENESIS_PREV, at: records.at(-1).at, entries: [], ops: checkpoint.record.ops,
    }) + '\n')
    const view = api.foldCommits(api.scanCommitLog(Buffer.from(checkpoint.line)).records)
    expect([...view.documents.entries()]).toEqual([['a', sideFor('a', 64)]])
    expect(checkpoint.view.header).toEqual(header)
    expect([...checkpoint.view.documents.entries()]).toEqual([...view.documents.entries()])
  })

  it('preserves clear tombstones exactly once and refuses non-document logs', () => {
    const header = { kind: 'document-store', schema: 1 }
    const steps = []
    for (let i = 0; i < 65; i++) steps.push([{ kind: 'doc', key: 'a', side: sideFor('a', i) }])
    steps.push([{ kind: 'doc', key: 'b', side: sideFor('b', 0) }])
    steps.push([{ kind: 'doc-clear', key: 'b' }])
    const records = build(header, steps)
    const checkpoint = api.documentCheckpoint(records, api.foldCommits(records))
    expect(checkpoint.record.ops).toEqual([
      { kind: 'header', value: header },
      { kind: 'doc', key: 'a', side: sideFor('a', 64) },
      { kind: 'doc-clear', key: 'b' },
    ])
    expect([...checkpoint.view.documents.keys()]).toEqual(['a'])

    const text = build({ kind: 'other' }, Array.from({ length: 65 }, (_, i) => [{ kind: 'doc', key: 'a', side: sideFor('a', i) }]))
    expect(api.documentCheckpoint(text, api.foldCommits(text))).toBeUndefined()
    const withEntries = build(header, Array.from({ length: 65 }, (_, i) => [{ kind: 'doc', key: 'a', side: sideFor('a', i) }]))
    withEntries[2] = api.decodeCommit(api.encodeCommit({
      v: 15, seq: withEntries[2].seq, prev: withEntries[2].prev, at: withEntries[2].at,
      entries: [{ type: 'unexpected' }], ops: withEntries[2].ops,
    }))
    expect(api.documentCheckpoint(withEntries, api.foldCommits(withEntries))).toBeUndefined()
    const withMeta = build(header, Array.from({ length: 65 }, (_, i) => [{ kind: 'doc', key: 'a', side: sideFor('a', i) }]))
    withMeta[2] = api.decodeCommit(api.encodeCommit({
      v: 15, seq: withMeta[2].seq, prev: withMeta[2].prev, at: withMeta[2].at,
      entries: [], ops: [...withMeta[2].ops, { kind: 'meta', patch: { a: 1 } }],
    }))
    expect(api.documentCheckpoint(withMeta, api.foldCommits(withMeta))).toBeUndefined()
  })
})
