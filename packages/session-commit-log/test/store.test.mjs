import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { access, appendFile, mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished } from 'vitest'
import { acquireSessionLock, lockPathFor, SessionLockConflictError } from '@ih-neo/fs-lock'
import * as api from '../src/index.ts'

const oracle = JSON.parse(readFileSync(new URL('./fixtures/v15-oracle.json', import.meta.url), 'utf8'))
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex')
const generation = (root, id) => join(root, id, `session.v${api.COMMIT_LOG_GENERATION}.jsonl`)
const seconds = (iso) => () => new Date(iso)
const windowsIt = process.platform === 'win32' ? it : it.skip

async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), 'neo-commit-log-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  return dir
}

async function exists(path) {
  try { await access(path); return true } catch { return false }
}

function fixtureInput() {
  return {
    header: oracle.header,
    entries: [{
      type: 'user/message',
      text: '貨運 🧾 "quote" \\ slash\nline',
      seq: 0,
      nested: { b: 2, a: [1, undefined, -0, Infinity] },
    }],
    ops: [{ kind: 'meta', patch: { title: 'Ledger', count: 0 } }],
  }
}

function fixturePayloads() {
  return {
    second: {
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
    },
    third: {
      entries: [{ type: 'rewound', seq: 2 }, { type: 'tail', seq: 3 }],
      ops: [
        { kind: 'rewind', toSeq: 2 },
        { kind: 'intent-done', id: 'i1', outcome: 'failed' },
        { kind: 'doc-clear', key: 'k1' },
        { kind: 'doc', key: 'k2', side: { digest: oracle.sidecars[1].digest, bytes: oracle.sidecars[1].bytes } },
      ],
    },
    fourth: { entries: [{ type: 'deleted', seq: 3 }], ops: [{ kind: 'delete' }] },
  }
}

describe('commit log store', () => {
  it('creates the frozen legacy v15 bytes, layout and digests on a real filesystem', async () => {
    const root = await scratch()
    let tick = 0
    const now = () => new Date(oracle.times[tick++] ?? oracle.times.at(-1))
    const writer = await api.createCommitLog({ root, sessionId: oracle.sessionId, now }, fixtureInput())
    try {
      expect(writer.open).toBe(true)
      expect(writer.mode).toBe('write')
      expect(writer.sessionId).toBe(oracle.sessionId)
      expect(writer.header()).toEqual(oracle.header)
      expect(writer.metadata()).toEqual({ title: 'Ledger', count: 0 })
      expect(writer.entryCount()).toBe(1)
      expect(writer.entryAt(0).text).toBe('貨運 🧾 "quote" \\ slash\nline')
      expect(writer.entryAt(1)).toBeUndefined()
      const side1 = await writer.writeSidecar(Buffer.from(oracle.sidecars[0].content))
      const side2 = await writer.writeSidecar(Buffer.from(oracle.sidecars[1].content))
      expect(side1).toEqual({ digest: oracle.sidecars[0].digest, bytes: oracle.sidecars[0].bytes })
      expect(side2).toEqual({ digest: oracle.sidecars[1].digest, bytes: oracle.sidecars[1].bytes })
      const fixture = fixturePayloads()
      const record2 = await writer.append(fixture.second)
      const record3 = await writer.append(fixture.third)
      const record4 = await writer.append(fixture.fourth)
      expect([record2.digest, record3.digest, record4.digest]).toEqual(oracle.digests.slice(1))
      expect(writer.records().map((record) => record.digest)).toEqual(oracle.digests)
      expect(writer.lastBatchDigest()).toBe(sha256('batch'))
      expect(writer.metadata()).toEqual({ title: 'Ledger 2', count: 0, '10': 10, '2': 2 })
      expect([...writer.view().documents.keys()]).toEqual(['k2'])
      expect(writer.view().deleted).toBe(true)
      expect(writer.view().seed).toEqual({ parent: 'parent', cut: 1, digest: sha256('seed') })
      expect(writer.entryCount()).toBe(3)
      expect(writer.entryAt(1).type).toBe('assistant/message')
      expect(writer.entryAt(2).type).toBe('deleted')
    } finally {
      await writer.close()
    }
    const file = generation(root, oracle.sessionId)
    const bytes = await readFile(file)
    expect(bytes.toString('utf8')).toBe(oracle.lines.join('\n') + '\n')
    expect(bytes.length).toBe(oracle.byteLength)
    expect(sha256(bytes)).toBe(oracle.fileSha256)
    expect(await exists(join(root, oracle.sessionId, 'side', oracle.sidecars[0].digest))).toBe(true)
    expect(await exists(join(root, oracle.sessionId, 'side', oracle.sidecars[1].digest))).toBe(true)
  })

  it('creates, appends through callbacks, isolates lazy views and exposes immutable records', async () => {
    const root = await scratch()
    const sessionId = 'session-a'
    const writer = await api.createCommitLog({ root, sessionId, now: seconds('2026-02-01T00:00:00.000Z') }, {
      header: { kind: 'neo-test', schema: 1, sessionId },
      entries: [{ type: 'note', text: 'one', seq: 0 }],
    })
    try {
      expect(writer.records()).toHaveLength(1)
      expect(writer.records()[0].v).toBe(15)
      expect(writer.records()[0].seq).toBe(1)
      expect(writer.records()[0].prev).toBe(api.GENESIS_PREV)
      expect(writer.records()[0].at).toBe('2026-02-01T00:00:00.000Z')
      expect(Object.isFrozen(writer.records()[0])).toBe(true)
      expect(Object.isFrozen(writer.records()[0].entries)).toBe(true)
      expect(Object.isFrozen(writer.records()[0].entries[0])).toBe(true)
      expect(() => { writer.records()[0].entries[0].text = 'forged' }).toThrow(TypeError)
      expect(() => { writer.header().schema = 2 }).toThrow(TypeError)

      const metadata = writer.metadata()
      metadata.injected = true
      expect(writer.metadata().injected).toBeUndefined()
      const view = writer.view()
      view.entries.push({ forged: true })
      view.meta.injected = true
      view.documents.set('forged', { digest: 'a'.repeat(64), bytes: 0 })
      view.intents.set('forged', {})
      view.batches.set('forged', 'b'.repeat(64))
      expect(writer.entryCount()).toBe(1)
      expect(writer.records()[0].entries).toHaveLength(1)
      expect(writer.metadata()).not.toHaveProperty('injected')

      const seen = []
      const [firstAppended, secondAppended] = await Promise.all([
        writer.append((current) => {
          seen.push({ entryCount: current.entryCount, lastSeq: current.lastRecord.seq })
          return {
            entries: [{ type: 'note', text: 'two', seq: 1 }],
            ops: [
              { kind: 'meta', patch: { phase: 'open', nested: { b: 1, a: 2 } } },
              { kind: 'batch', id: 'batch-1', prefixDigest: 'c'.repeat(64) },
            ],
          }
        }),
        writer.append(() => ({ entries: [{ type: 'note', text: 'three', seq: 2 }], ops: [{ kind: 'batch', id: 'batch-2', prefixDigest: 'd'.repeat(64) }] })),
      ])
      expect(seen).toEqual([{ entryCount: 1, lastSeq: 1 }])
      expect(firstAppended.seq).toBe(2)
      expect(secondAppended.seq).toBe(3)
      expect(secondAppended.prev).toBe(firstAppended.digest)
      expect(writer.records().map((record) => record.seq)).toEqual([1, 2, 3])
      expect(writer.records()[2].prev).toBe(firstAppended.digest)
      expect(writer.entryCount()).toBe(3)
      expect(writer.entryAt(2).text).toBe('three')
      expect(writer.lastBatchDigest()).toBe('d'.repeat(64))
      expect([...writer.view().batches.entries()]).toEqual([['batch-1', 'c'.repeat(64)], ['batch-2', 'd'.repeat(64)]])
      expect(writer.metadata()).toEqual({ phase: 'open', nested: { b: 1, a: 2 } })
      expect(writer.view().entries.map((entry) => entry.text)).toEqual(['one', 'two', 'three'])
      expect(writer.view().documents.size).toBe(0)
      expect(writer.view().intents.size).toBe(0)

      const beforeInvalid = writer.records().length
      await expect(writer.append({ entries: [{ type: 'bad' }], ops: [{ kind: 'rewind', toSeq: 99 }] })).rejects.toMatchObject({
        name: 'CommitFormatError', code: 'ops', message: 'rewind exceeds committed entries',
      })
      expect(writer.records()).toHaveLength(beforeInvalid)
      expect(writer.entryCount()).toBe(3)
      const rewound = await writer.append({ entries: [{ type: 'tail', seq: 3 }], ops: [{ kind: 'rewind', toSeq: 2 }] })
      expect(rewound.seq).toBe(4)
      expect(writer.entryCount()).toBe(2)
      expect(writer.entryAt(0).text).toBe('one')
      expect(writer.entryAt(1).text).toBe('two')
      expect(writer.records()).toHaveLength(4)
    } finally {
      await writer.close()
    }
    const reopened = await api.openCommitLog({ root, sessionId }, 'write')
    try {
      expect(reopened.records().map((record) => record.digest)).toEqual(writer.records().map((record) => record.digest))
      expect(reopened.entryCount()).toBe(2)
      expect(reopened.lastBatchDigest()).toBe('d'.repeat(64))
      expect(reopened.metadata()).toEqual({ phase: 'open', nested: { b: 1, a: 2 } })
    } finally {
      await reopened.close()
    }
  })

  it('gives readers an isolated snapshot that changes only after refresh', async () => {
    const root = await scratch()
    const sessionId = 'reader-snapshot'
    const writer = await api.createCommitLog({ root, sessionId }, {
      header: { kind: 'neo-test', schema: 1 },
      entries: [{ type: 'note', text: 'one' }],
    })
    let reader
    try {
      const side = await writer.writeSidecar(Buffer.from('snapshot sidecar'))
      await writer.append({ entries: [{ type: 'note', text: 'two' }], ops: [{ kind: 'doc', key: 'doc', side }] })
      reader = await api.openCommitLog({ root, sessionId }, 'read')
      expect(reader.open).toBe(true)
      expect(reader.mode).toBe('read')
      expect(reader.sessionId).toBe(sessionId)
      expect(reader.entryCount()).toBe(2)
      expect(reader.records()).toHaveLength(2)
      expect(reader.lastBatchDigest()).toBeUndefined()
      const before = reader.records()
      const firstDigest = before[0].digest
      expect(reader.view().documents.get('doc')).toEqual(side)
      expect(Buffer.from(await reader.readSidecar(side.digest)).toString('utf8')).toBe('snapshot sidecar')

      const third = await writer.append({
        entries: [{ type: 'note', text: 'three' }],
        ops: [{ kind: 'meta', patch: { phase: 'later' } }, { kind: 'batch', id: 'b', prefixDigest: 'e'.repeat(64) }, { kind: 'doc-clear', key: 'doc' }],
      })
      expect(reader.entryCount()).toBe(2)
      expect(reader.records()).toHaveLength(2)
      expect(reader.records()[0].digest).toBe(firstDigest)
      expect(reader.metadata()).toEqual({})
      expect(reader.lastBatchDigest()).toBeUndefined()
      expect(reader.view().documents.has('doc')).toBe(true)

      await reader.refresh()
      expect(reader.entryCount()).toBe(3)
      expect(reader.records()).toHaveLength(3)
      expect(reader.records()[2].digest).toBe(third.digest)
      expect(reader.metadata()).toEqual({ phase: 'later' })
      expect(reader.lastBatchDigest()).toBe('e'.repeat(64))
      expect(reader.view().documents.size).toBe(0)
      expect(reader.view().batches.get('b')).toBe('e'.repeat(64))

      await expect(reader.append({ entries: [] })).rejects.toMatchObject({ name: 'CommitLogReadOnlyError', code: 'COMMIT_LOG_READ_ONLY' })
      await expect(reader.writeSidecar(new Uint8Array([1]))).rejects.toMatchObject({ name: 'CommitLogReadOnlyError', code: 'COMMIT_LOG_READ_ONLY' })
      // A read handle keeps its snapshot usable after the writer releases its lease.
      await writer.close()
      expect(reader.entryCount()).toBe(3)
      expect(Buffer.from(await reader.readSidecar(side.digest)).toString('utf8')).toBe('snapshot sidecar')
      await reader.close()
      await reader.close()
      expect(reader.open).toBe(false)
      await expect(reader.refresh()).rejects.toMatchObject({ name: 'CommitLogClosedError', code: 'COMMIT_LOG_CLOSED' })
      await expect(reader.append({ entries: [] })).rejects.toMatchObject({ name: 'CommitLogClosedError', code: 'COMMIT_LOG_CLOSED' })
      await expect(reader.readSidecar(side.digest)).rejects.toMatchObject({ name: 'CommitLogClosedError', code: 'COMMIT_LOG_CLOSED' })
    } finally {
      if (reader?.open) await reader.close().catch(() => {})
      if (writer.open) await writer.close().catch(() => {})
    }
  })

  it('reports missing and conflicting writers, and enforces public fs-lock leases', async () => {
    const root = await scratch()
    const sessionId = 'conflict'
    await expect(api.openCommitLog({ root, sessionId }, 'read')).rejects.toMatchObject({ name: 'CommitLogNotFoundError', code: 'COMMIT_LOG_NOT_FOUND' })
    await expect(api.openCommitLog({ root, sessionId }, 'write')).rejects.toMatchObject({ name: 'CommitLogNotFoundError', code: 'COMMIT_LOG_NOT_FOUND' })
    expect(await exists(join(root, sessionId))).toBe(false)

    const writer = await api.createCommitLog({ root, sessionId, lease: { retryMs: 5, deadlineMs: 40 } }, { header: { kind: 'neo-test', schema: 1 } })
    try {
      await expect(api.createCommitLog({ root, sessionId, lease: { retryMs: 5, deadlineMs: 40 } }, { header: { kind: 'other' } })).rejects.toBeInstanceOf(SessionLockConflictError)
      await expect(api.openCommitLog({ root, sessionId, lease: { retryMs: 5, deadlineMs: 40 } }, 'write')).rejects.toBeInstanceOf(SessionLockConflictError)
      const reader = await api.openCommitLog({ root, sessionId, lease: { retryMs: 5, deadlineMs: 40 } }, 'read')
      const secondReader = await api.openCommitLog({ root, sessionId, lease: { retryMs: 5, deadlineMs: 40 } }, 'read')
      expect(reader.entryCount()).toBe(0)
      expect(secondReader.entryCount()).toBe(0)
      await secondReader.close()
      await reader.close()
    } finally {
      await writer.close()
    }
    await expect(api.createCommitLog({ root, sessionId, lease: { retryMs: 5, deadlineMs: 40 } }, { header: { kind: 'other' } })).rejects.toMatchObject({
      name: 'CommitLogConflictError', code: 'COMMIT_LOG_EXISTS',
    })

    const reopened = await api.openCommitLog({ root, sessionId, lease: { retryMs: 5, deadlineMs: 40 } }, 'write')
    await reopened.close()

    const externalRoot = await scratch()
    const externalId = 'external'
    const hold = await acquireSessionLock({ lockPath: lockPathFor(externalRoot, `commit-log:${externalId}`) })
    try {
      await expect(api.createCommitLog({ root: externalRoot, sessionId: externalId, lease: { retryMs: 5, deadlineMs: 40 } }, { header: {} })).rejects.toBeInstanceOf(SessionLockConflictError)
    } finally {
      await hold.release()
    }
    const created = await api.createCommitLog({ root: externalRoot, sessionId: externalId, lease: { retryMs: 5, deadlineMs: 40 } }, { header: { kind: 'neo-test' } })
    await created.close()
    const snapshotHold = await acquireSessionLock({ lockPath: lockPathFor(externalRoot, `commit-log-snapshots:${externalId}`) })
    try {
      await expect(api.openCommitLog({ root: externalRoot, sessionId: externalId, lease: { retryMs: 5, deadlineMs: 40 } }, 'read')).rejects.toBeInstanceOf(SessionLockConflictError)
    } finally {
      await snapshotHold.release()
    }
    const readAfter = await api.openCommitLog({ root: externalRoot, sessionId: externalId }, 'read')
    await readAfter.close()
  })

  it('places writer and snapshot lock files under a custom lockRoot', async () => {
    const base = await scratch()
    const root = join(base, 'store')
    const lockRoot = join(base, 'locks')
    const sessionId = 'locked'
    const writer = await api.createCommitLog({ root, lockRoot, sessionId }, { header: { kind: 'neo-test' } })
    try {
      await access(lockPathFor(lockRoot, `commit-log:${sessionId}`))
      expect(await exists(join(root, '.i-harness-locks'))).toBe(false)
      const reader = await api.openCommitLog({ root, lockRoot, sessionId }, 'read')
      try {
        await access(lockPathFor(lockRoot, `commit-log-snapshots:${sessionId}`))
      } finally {
        await reader.close()
      }
    } finally {
      await writer.close()
    }
  })

  it('writes, reuses and verifies content-addressed sidecars including tamper detection', async () => {
    const root = await scratch()
    const sessionId = 'sidecars'
    const writer = await api.createCommitLog({ root, sessionId }, { header: { kind: 'neo-test' } })
    try {
      const bytes = Uint8Array.from([0, 1, 2, 255, 10, 13, 128])
      const doc = await writer.writeSidecar(bytes)
      expect(doc).toEqual({ digest: sha256(bytes), bytes: bytes.byteLength })
      const path = api.sidecarPath(root, sessionId, doc.digest)
      expect(path).toBe(join(root, sessionId, 'side', doc.digest))
      expect(Buffer.from(await readFile(path)).equals(Buffer.from(bytes))).toBe(true)
      expect(await writer.writeSidecar(bytes)).toEqual(doc)
      expect(await writer.readSidecar(doc.digest)).toEqual(bytes)

      const original = await readFile(path)
      await writeFile(path, Buffer.from('tampered'))
      await expect(writer.readSidecar(doc.digest)).rejects.toMatchObject({ name: 'CommitFormatError', code: 'corrupt' })
      await expect(writer.writeSidecar(bytes)).rejects.toMatchObject({ name: 'CommitFormatError', code: 'corrupt' })
      await writeFile(path, original)
      expect(await writer.readSidecar(doc.digest)).toEqual(bytes)

      await expect(writer.readSidecar('f'.repeat(64))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(writer.readSidecar('../escape')).rejects.toBeInstanceOf(TypeError)

      const wrongSize = await writer.append({ ops: [{ kind: 'doc', key: 'bad-size', side: { digest: doc.digest, bytes: doc.bytes + 1 } }] })
      expect(wrongSize.seq).toBe(2)
      await expect(writer.readSidecar(doc.digest)).rejects.toMatchObject({ name: 'CommitFormatError', code: 'corrupt', message: 'sidecar integrity verification failed' })
    } finally {
      await writer.close()
    }
  })

  it('recreates only a session whose committed view is deleted and collects obsolete sidecars', async () => {
    const root = await scratch()
    const sessionId = 'deleted'
    const first = await api.createCommitLog({ root, sessionId }, { header: { kind: 'first' }, entries: [{ type: 'old', seq: 0 }] })
    const oldSide = await first.writeSidecar(Buffer.from('old sidecar'))
    await first.append({ ops: [{ kind: 'doc', key: 'old', side: oldSide }, { kind: 'delete' }] })
    expect(first.view().deleted).toBe(true)
    await first.close()

    await expect(api.createCommitLog({ root, sessionId }, { header: { kind: 'second' } })).rejects.toMatchObject({ code: 'COMMIT_LOG_EXISTS' })
    const replacement = await api.createCommitLog({ root, sessionId, recreateDeleted: true }, { header: { kind: 'second' } })
    try {
      expect(replacement.header()).toEqual({ kind: 'second' })
      expect(replacement.records()).toHaveLength(1)
      expect(replacement.view().deleted).toBe(false)
      expect(replacement.entryCount()).toBe(0)
    } finally {
      await replacement.close()
    }
    const replaced = await api.openCommitLog({ root, sessionId }, 'write')
    try {
      expect(replaced.header()).toEqual({ kind: 'second' })
      expect(replaced.records()).toHaveLength(1)
      expect(replaced.view().deleted).toBe(false)
      expect(replaced.entryCount()).toBe(0)
      expect(await exists(api.sidecarPath(root, sessionId, oldSide.digest))).toBe(false)
    } finally {
      await replaced.close()
    }

    const second = await api.openCommitLog({ root, sessionId }, 'write')
    try {
      const side = await second.writeSidecar(Buffer.from('new sidecar'))
      await second.append({ ops: [{ kind: 'doc', key: 'new', side }] })
      const oldPath = api.sidecarPath(root, sessionId, side.digest)
      expect(await exists(oldPath)).toBe(true)
    } finally {
      await second.close()
    }
    await expect(api.createCommitLog({ root, sessionId, recreateDeleted: true }, { header: { kind: 'third' } })).rejects.toMatchObject({ code: 'COMMIT_LOG_EXISTS' })
  })

  it('compacts only document namespaces under the exclusive snapshot lease and collects orphan sidecars', async () => {
    const root = await scratch()
    const sessionId = 'documents'
    const lastAt = '2026-03-04T05:06:07.008Z'
    const writer = await api.createCommitLog({ root, sessionId, now: () => new Date(lastAt) }, { header: { kind: 'document-store', schema: 1 } })
    const keep = Buffer.from('kept sidecar')
    const keepDoc = await writer.writeSidecar(keep)
    const orphan = await writer.writeSidecar(Buffer.from('orphan sidecar'))
    const doc = (key, digest, bytes) => ({ kind: 'doc', key, side: { digest, bytes } })
    for (let i = 0; i < 64; i++) await writer.append({ ops: [doc('a', sha256(`old-${i}`), i)] })
    await writer.append({ ops: [doc('a', keepDoc.digest, keepDoc.bytes)] })
    await writer.append({ ops: [doc('b', sha256('b-old'), 3), { kind: 'doc-clear', key: 'b' }] })
    expect(writer.records()).toHaveLength(67)
    await writer.close()
    const sideDir = api.sidecarDirectory(root, sessionId)
    await writeFile(join(sideDir, 'not-a-digest.txt'), 'keep me')
    await writeFile(join(sideDir, 'a'.repeat(64)), 'orphan bytes')
    expect(await exists(api.sidecarPath(root, sessionId, orphan.digest))).toBe(true)

    // A live reader's shared snapshot lease defers checkpointing and collection.
    const reader = await api.openCommitLog({ root, sessionId }, 'read')
    const whileRead = await api.openCommitLog({ root, sessionId, compactDocuments: true }, 'write')
    try {
      expect(whileRead.records()).toHaveLength(67)
      expect(await exists(api.sidecarPath(root, sessionId, orphan.digest))).toBe(true)
    } finally {
      await whileRead.close()
    }
    await reader.close()

    const plain = await api.openCommitLog({ root, sessionId }, 'write')
    try {
      expect(plain.records()).toHaveLength(67)
      expect(await exists(api.sidecarPath(root, sessionId, orphan.digest))).toBe(false)
      expect(await exists(join(sideDir, 'a'.repeat(64)))).toBe(false)
      expect(await exists(join(sideDir, 'not-a-digest.txt'))).toBe(true)
    } finally {
      await plain.close()
    }

    const compacted = await api.openCommitLog({ root, sessionId, compactDocuments: true }, 'write')
    try {
      expect(compacted.records()).toHaveLength(1)
      const record = compacted.records()[0]
      expect(record.seq).toBe(1)
      expect(record.prev).toBe(api.GENESIS_PREV)
      expect(record.at).toBe(lastAt)
      expect(record.entries).toEqual([])
      expect(record.ops).toEqual([
        { kind: 'header', value: { kind: 'document-store', schema: 1 } },
        { kind: 'doc', key: 'a', side: keepDoc },
        { kind: 'doc-clear', key: 'b' },
      ])
      expect([...compacted.view().documents.entries()]).toEqual([['a', keepDoc]])
      expect(compacted.entryCount()).toBe(0)
      expect(Buffer.from(await compacted.readSidecar(keepDoc.digest)).toString('utf8')).toBe('kept sidecar')
      expect(await exists(api.sidecarPath(root, sessionId, orphan.digest))).toBe(false)
      expect(await exists(join(sideDir, 'a'.repeat(64)))).toBe(false)
      expect(await exists(join(sideDir, 'not-a-digest.txt'))).toBe(true)
      expect(await exists(api.sidecarPath(root, sessionId, keepDoc.digest))).toBe(true)
      expect(await readFile(generation(root, sessionId), 'utf8')).toBe(api.encodeCommit({
        v: 15, seq: 1, prev: api.GENESIS_PREV, at: lastAt, entries: [], ops: record.ops,
      }) + '\n')
    } finally {
      await compacted.close()
    }
  })

  it('repairs torn tails on write open while read open leaves bytes untouched', async () => {
    const root = await scratch()
    const sessionId = 'torn'
    const writer = await api.createCommitLog({ root, sessionId }, { header: { kind: 'neo-test' }, entries: [{ type: 'first' }] })
    const second = await writer.append({ entries: [{ type: 'second' }] })
    await writer.close()
    const path = generation(root, sessionId)
    const complete = await readFile(path)
    await appendFile(path, '{"v":15,"seq":3')
    const withTorn = await readFile(path)
    expect(withTorn.length).toBe(complete.length + Buffer.byteLength('{"v":15,"seq":3'))

    const reader = await api.openCommitLog({ root, sessionId }, 'read')
    try {
      expect(reader.records()).toHaveLength(2)
      expect(reader.entryCount()).toBe(2)
      expect((await readFile(path)).equals(withTorn)).toBe(true)
    } finally {
      await reader.close()
    }

    const repaired = await api.openCommitLog({ root, sessionId }, 'write')
    try {
      expect(repaired.records()).toHaveLength(2)
      expect((await readFile(path)).equals(complete)).toBe(true)
      const third = await repaired.append({ entries: [{ type: 'third' }] })
      expect(third.seq).toBe(3)
      expect(third.prev).toBe(second.digest)
    } finally {
      await repaired.close()
    }
    const lines = (await readFile(path, 'utf8')).trimEnd().split('\n')
    expect(lines).toHaveLength(3)
    expect(api.scanCommitLog(Buffer.from(lines.join('\n') + '\n')).tornBytes).toBe(0)
  })

  it('cleans temporary files and releases its lease on publication failure and poisoned writers', async () => {
    const root = await scratch()
    const sessionId = 'failure'
    const failingIo = {
      ...api.nodeIo,
      async durablePublish() { throw Object.assign(new Error('link refused'), { code: 'EIO' }) },
    }
    await expect(api.createCommitLog({ root, sessionId, io: failingIo }, { header: { kind: 'neo-test' } })).rejects.toThrow('link refused')
    const sessionDir = join(root, sessionId)
    expect((await readdir(sessionDir)).filter((name) => name.startsWith('.tmp-'))).toEqual([])
    expect(await exists(generation(root, sessionId))).toBe(false)
    const created = await api.createCommitLog({ root, sessionId, lease: { retryMs: 5, deadlineMs: 40 } }, { header: { kind: 'neo-test' } })
    await created.close()

    const invalidRoot = await scratch()
    await expect(api.createCommitLog({ root: invalidRoot, sessionId: 'invalid' }, { header: { kind: 'neo-test' }, entries: [{ bad: 1n }] }))
      .rejects.toBeInstanceOf(api.UnsupportedJsonData)
    expect(await exists(join(invalidRoot, 'invalid'))).toBe(false)
    const afterInvalid = await api.createCommitLog({ root: invalidRoot, sessionId: 'invalid', lease: { retryMs: 5, deadlineMs: 40 } }, { header: { kind: 'neo-test' } })
    await afterInvalid.close()

    // A failed sync rolls the append back to the previous length and stays usable.
    const rollbackRoot = await scratch()
    let failSync = false
    const rollbackIo = {
      ...api.nodeIo,
      async open(path, flags) {
        const handle = await api.nodeIo.open(path, flags)
        if (!path.endsWith(`session.v${api.COMMIT_LOG_GENERATION}.jsonl`)) return handle
        return new Proxy(handle, {
          get(target, property) {
            if (property === 'sync' && failSync) return async () => { failSync = false; throw new Error('injected sync failure') }
            const value = Reflect.get(target, property, target)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
      },
    }
    const rollbackWriter = await api.createCommitLog({ root: rollbackRoot, sessionId: 'rollback', io: rollbackIo }, { header: { kind: 'neo-test' } })
    try {
      failSync = true
      await expect(rollbackWriter.append({ entries: [{ type: 'lost' }] })).rejects.toThrow('injected sync failure')
      expect(rollbackWriter.records()).toHaveLength(1)
      expect(rollbackWriter.entryCount()).toBe(0)
      const kept = await rollbackWriter.append({ entries: [{ type: 'kept' }] })
      expect(kept.seq).toBe(2)
      expect(rollbackWriter.entryCount()).toBe(1)
    } finally {
      await rollbackWriter.close()
    }
    const rollbackLines = (await readFile(generation(rollbackRoot, 'rollback'), 'utf8')).trimEnd().split('\n')
    expect(rollbackLines).toHaveLength(2)
    expect(JSON.parse(rollbackLines[1]).seq).toBe(2)
  })

  it('publishes only generations through durablePublish and spans append commits with handle sync only', async () => {
    const root = await scratch()
    const sessionId = 'durable-routing'
    const calls = []
    const io = {
      ...api.nodeIo,
      async durablePublish(existing, next, options) {
        calls.push({ existing, next, options })
        return api.nodeIo.durablePublish(existing, next, options)
      },
    }
    const writer = await api.createCommitLog({ root, sessionId, io }, { header: { kind: 'original' } })
    try {
      await writer.append({ entries: [{ type: 'first' }] })
      await writer.append({ entries: [{ type: 'second' }] })
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({
        next: generation(root, sessionId),
        options: { replace: false },
      })
      await writer.append({ ops: [{ kind: 'delete' }] })
      await writer.close()
      const replacement = await api.createCommitLog({ root, sessionId, io, recreateDeleted: true }, { header: { kind: 'replacement' } })
      try {
        expect(calls).toHaveLength(2)
        expect(calls[1]).toMatchObject({
          next: generation(root, sessionId),
          options: { replace: true },
        })
        expect(replacement.header()).toEqual({ kind: 'replacement' })
        expect(replacement.records()).toHaveLength(1)
      } finally {
        await replacement.close()
      }
      const reader = await api.openCommitLog({ root, sessionId }, 'read')
      try {
        expect(reader.header()).toEqual({ kind: 'replacement' })
      } finally {
        await reader.close()
      }
    } finally {
      if (writer.open) await writer.close()
    }
  })

  it('keeps the old generation intact and removes the temp file when durable replacement fails before commit', async () => {
    const root = await scratch()
    const sessionId = 'replace-failure'
    const original = await api.createCommitLog({ root, sessionId }, { header: { kind: 'old' }, entries: [{ type: 'old' }] })
    await original.append({ ops: [{ kind: 'delete' }] })
    await original.close()
    const finalPath = generation(root, sessionId)
    const before = await readFile(finalPath)
    let injected
    const failingIo = {
      ...api.nodeIo,
      async durablePublish(existing, next, options) {
        injected = { existing, next, options }
        throw Object.assign(new Error('injected replace failure'), { code: 'EIO' })
      },
    }
    await expect(api.createCommitLog({ root, sessionId, io: failingIo, recreateDeleted: true }, { header: { kind: 'new' } }))
      .rejects.toThrow('injected replace failure')
    expect(injected.options).toEqual({ replace: true })
    expect(injected.next).toBe(finalPath)
    expect(injected.existing.startsWith(join(root, sessionId, '.tmp-'))).toBe(true)
    expect((await readFile(finalPath)).equals(before)).toBe(true)
    expect((await readdir(join(root, sessionId))).filter((name) => name.startsWith('.tmp-'))).toEqual([])

    // Failure released the writer lease; the native primitive can recreate without a stale temp.
    const recreated = await api.createCommitLog({ root, sessionId, recreateDeleted: true, lease: { retryMs: 5, deadlineMs: 100 } }, { header: { kind: 'new' } })
    try {
      expect(recreated.header()).toEqual({ kind: 'new' })
      expect(recreated.records()).toHaveLength(1)
    } finally {
      await recreated.close()
    }
    const reader = await api.openCommitLog({ root, sessionId }, 'read')
    try {
      expect(reader.header()).toEqual({ kind: 'new' })
    } finally {
      await reader.close()
    }
  })

  windowsIt('retries transient Windows EPERM/EBUSY durable replace failures, then commits once', async () => {
    const root = await scratch()
    const sessionId = 'replace-retry'
    const original = await api.createCommitLog({ root, sessionId }, { header: { kind: 'old' } })
    await original.append({ ops: [{ kind: 'delete' }] })
    await original.close()
    let attempts = 0
    const io = {
      ...api.nodeIo,
      async durablePublish(existing, next, options) {
        if (options.replace && attempts++ < 2) {
          throw Object.assign(new Error(`injected sharing failure ${attempts}`), { code: attempts === 1 ? 'EBUSY' : 'EPERM' })
        }
        return api.nodeIo.durablePublish(existing, next, options)
      },
    }
    const replacement = await api.createCommitLog({ root, sessionId, io, recreateDeleted: true }, { header: { kind: 'retried' } })
    try {
      expect(attempts).toBe(3)
      expect(replacement.header()).toEqual({ kind: 'retried' })
      expect((await readdir(join(root, sessionId))).filter((name) => name.startsWith('.tmp-'))).toEqual([])
    } finally {
      await replacement.close()
    }
    const reader = await api.openCommitLog({ root, sessionId }, 'read')
    try {
      expect(reader.header()).toEqual({ kind: 'retried' })
    } finally {
      await reader.close()
    }
  })

  windowsIt('bounds persistent Windows EPERM errors, preserves the old generation, and releases the writer lease', async () => {
    const root = await scratch()
    const sessionId = 'replace-deadline'
    const original = await api.createCommitLog({ root, sessionId }, { header: { kind: 'old' } })
    await original.append({ ops: [{ kind: 'delete' }] })
    await original.close()
    const finalPath = generation(root, sessionId)
    const before = await readFile(finalPath)
    let attempts = 0
    const io = {
      ...api.nodeIo,
      async durablePublish(existing, next, options) {
        if (options.replace) {
          attempts++
          throw Object.assign(new Error('injected persistent sharing failure'), { code: 'EPERM' })
        }
        return api.nodeIo.durablePublish(existing, next, options)
      },
    }
    await expect(api.createCommitLog({ root, sessionId, io, recreateDeleted: true }, { header: { kind: 'never' } }))
      .rejects.toMatchObject({ code: 'EPERM' })
    expect(attempts).toBeGreaterThanOrEqual(2)
    expect((await readFile(finalPath)).equals(before)).toBe(true)
    expect((await readdir(join(root, sessionId))).filter((name) => name.startsWith('.tmp-'))).toEqual([])
    const recovered = await api.createCommitLog({ root, sessionId, recreateDeleted: true, lease: { retryMs: 5, deadlineMs: 100 } }, { header: { kind: 'recovered' } })
    try {
      expect(recovered.header()).toEqual({ kind: 'recovered' })
    } finally {
      await recovered.close()
    }
  })

  windowsIt('fails closed when an injected Windows adapter omits the durable primitive', async () => {
    const root = await scratch()
    const sessionId = 'missing-durable'
    const { durablePublish: _omitted, ...legacyIo } = api.nodeIo
    await expect(api.createCommitLog({ root, sessionId, io: legacyIo }, { header: { kind: 'never' } }))
      .rejects.toMatchObject({ name: 'DurablePublishUnsupportedError' })
    expect(await exists(generation(root, sessionId))).toBe(false)
    expect((await readdir(join(root, sessionId))).filter((name) => name.startsWith('.tmp-'))).toEqual([])
    // The failed attempt did not retain the writer lease.
    const writer = await api.createCommitLog({ root, sessionId, lease: { retryMs: 5, deadlineMs: 100 } }, { header: { kind: 'native' } })
    await writer.close()
  })

  it('poisons a writer when rollback fails and requires reopening', async () => {
    const root = await scratch()
    const sessionId = 'poison'
    let failSync = false
    const poisonIo = {
      ...api.nodeIo,
      async open(path, flags) {
        const handle = await api.nodeIo.open(path, flags)
        if (!path.endsWith(`session.v${api.COMMIT_LOG_GENERATION}.jsonl`)) return handle
        return new Proxy(handle, {
          get(target, property) {
            if (property === 'sync' && failSync) return async () => { throw new Error('persistent sync failure') }
            const value = Reflect.get(target, property, target)
            return typeof value === 'function' ? value.bind(target) : value
          },
        })
      },
    }
    const writer = await api.createCommitLog({ root, sessionId, io: poisonIo }, { header: { kind: 'neo-test' } })
    try {
      failSync = true
      await expect(writer.append({ entries: [{ type: 'unusable' }] })).rejects.toThrow('persistent sync failure')
      await expect(writer.append({ entries: [{ type: 'next' }] })).rejects.toThrow('commit log writer requires reopening after failed rollback')
    } finally {
      await writer.close()
    }
    failSync = false
    const reopened = await api.openCommitLog({ root, sessionId }, 'write')
    try {
      expect(reopened.records()).toHaveLength(1)
      expect(reopened.entryCount()).toBe(0)
      const next = await reopened.append({ entries: [{ type: 'next' }] })
      expect(next.seq).toBe(2)
    } finally {
      await reopened.close()
    }
  })
})

describe('paths', () => {
  it('rejects unsafe session ids and sidecar digests before touching the filesystem', async () => {
    const root = await scratch()
    for (const id of ['', '.', '..', 'a/b', 'a\\b', '/absolute', 'C:\\drive', 'C:relative', '\\\\server\\share']) {
      expect(() => api.assertSafeSessionId(id), JSON.stringify(id)).toThrow(TypeError)
      await expect(api.createCommitLog({ root, sessionId: id }, { header: { kind: 'never' } }), JSON.stringify(id)).rejects.toBeInstanceOf(TypeError)
    }
    for (const id of ['session-123', 'report:v1?', 'with space', '會話-🦊']) {
      expect(() => api.assertSafeSessionId(id)).not.toThrow()
      expect(api.sessionDirectory(root, id)).toBe(join(root, id))
      expect(api.generationPath(root, id, 15)).toBe(join(root, id, 'session.v15.jsonl'))
      expect(api.sidecarDirectory(root, id)).toBe(join(root, id, 'side'))
      expect(api.sidecarPath(root, id, 'a'.repeat(64))).toBe(join(root, id, 'side', 'a'.repeat(64)))
      expect(api.temporaryPath(root, id, 'tag')).toMatch(new RegExp(`^${join(root, id).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\\\/]\\.tmp-tag-${process.pid}-[0-9a-z]+$`))
    }
    expect(() => api.assertSafeSessionId(1)).toThrow(TypeError)
    expect(() => api.sidecarPath(root, 'ok', '../bad')).toThrow(TypeError)
    expect(() => api.sidecarPath(root, 'ok', 'A'.repeat(64))).toThrow(TypeError)
    expect(() => api.sidecarPath(root, 'ok', 'a'.repeat(63))).toThrow(TypeError)
    // No unsafe id escaped the store root.
    const parentEntries = await readdir(join(root, '..'))
    expect(parentEntries).toContain(root.split(/[\\/]/).at(-1))
    expect(await exists(join(root, 'escape'))).toBe(false)
  })

  it('generation version helpers require a stable real file identity', () => {
    const usable = { isFile: () => true, ino: 1n, dev: 2n, size: 3n, birthtimeNs: 4n, mtimeNs: 5n, ctimeNs: 6n }
    expect(api.usableGeneration(usable)).toBe(true)
    expect(api.sameCommitGenerationVersion(usable, { ...usable })).toBe(true)
    expect(api.sameCommitGenerationVersion(usable, { ...usable, ino: 9n })).toBe(false)
    expect(api.usableGeneration({ ...usable, isFile: () => false })).toBe(false)
    expect(api.usableGeneration({ ...usable, ino: 0n })).toBe(false)
    expect(api.usableGeneration({ ...usable, mtimeNs: 0n, ctimeNs: 0n })).toBe(false)
    expect(api.usableGeneration({ ...usable, mtimeNs: 1_000_000n, ctimeNs: 2_000_000n })).toBe(false)
    expect(api.usableGeneration({ ...usable, mtimeNs: 1_000_001n, ctimeNs: 2_000_000n })).toBe(true)
  })
})
