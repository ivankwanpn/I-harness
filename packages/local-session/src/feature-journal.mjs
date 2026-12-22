import { mkdir } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { localFailure, withResource } from './resource.mjs'

/** A small feature ledger, separate from the turn journal. Revision zero has no data. */
export function featureJournal(storage, root, id, header, { readHeader } = {}) {
  const invalid = () => localFailure('FEATURE_JOURNAL_INVALID', '無法核對功能紀錄與原始會話。')
  const check = (actual, expected) => {
    if (!isDeepStrictEqual(actual, expected)) throw invalid()
  }
  const options = { root, sessionId: id, lease: { deadlineMs: 1500 }, preflightWrite: (v) => check(v.header, header) }
  function payload(row) {
    if (
      row.entries.length ||
      row.ops.length !== 1 ||
      row.ops[0]?.kind !== 'meta' ||
      Object.keys(row.ops[0].patch ?? {}).length !== 1 ||
      !Object.hasOwn(row.ops[0].patch, 'value')
    )
      throw invalid()
    return row.ops[0].patch.value
  }
  async function read(project) {
    let reader
    try {
      reader = await storage.openCommitLog(options, 'read')
    } catch (cause) {
      if (cause instanceof storage.CommitLogNotFoundError) return project([], payload)
      // A damaged first record or a foreign state root takes precedence
      // over a lower-level scan error. A valid header preserves that error.
      await readHeader?.()
      throw cause
    }
    return withResource(reader, async (log) => {
      check(log.header(), readHeader ? await readHeader() : header)
      return project(log.records().slice(1), payload)
    })
  }
  async function writer() {
    await mkdir(root, { recursive: true })
    try {
      return await storage.openCommitLog(options, 'write')
    } catch (cause) {
      if (!(cause instanceof storage.CommitLogNotFoundError)) throw cause
    }
    try {
      return await storage.createCommitLog(options, { header })
    } catch (cause) {
      if (!(cause instanceof storage.CommitLogConflictError)) throw cause
      return storage.openCommitLog(options, 'write')
    }
  }
  async function change(build, authorize) {
    await authorize?.()
    return withResource(await writer(), async (log) => {
      check(log.header(), header)
      const rows = log.records().slice(1)
      const expectedRevision = rows.length
      const value = await build(rows, payload)
      if (value === undefined) return false
      await authorize?.()
      const saved = await log.append(({ lastRecord }) => {
        if (lastRecord.seq !== expectedRevision + 1) throw invalid()
        return { ops: [{ kind: 'meta', patch: { value } }] }
      })
      if (saved.seq !== expectedRevision + 2 || !isDeepStrictEqual(payload(saved), value)) throw invalid()
      return true
    })
  }
  function append(revision, value, authorize) {
    if (!Number.isSafeInteger(revision) || revision < 0 || value === undefined) throw invalid()
    return change((rows) => (rows.length === revision ? value : undefined), authorize)
  }
  return { read, append, change }
}
