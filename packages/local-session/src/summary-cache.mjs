import { mkdir } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { prepareHistorySummary } from '@ih-neo/history-summary'
import { featureJournal } from './feature-journal.mjs'
import { localFailure, withResource } from './resource.mjs'

/** A summary key identifies one source prefix, recipe and budget. The first durable header reserves generation. */
export function sessionSummaries(storage, root, sessionId, birth, authorize) {
  const directory = path.join(root, birth)
  const selection = featureJournal(storage, directory, 'selection', {
    kind: 'ih-neo/summary-selection',
    schema: 1,
    sessionId,
    birth,
  })
  const selected = () =>
    selection.read((rows, decode) => ({
      version: rows.length,
      summary: rows.length ? decode(rows.at(-1)) : null,
    }))
  // A later head alone cannot distinguish "never selected" from "selected, then replaced".
  function selectionSuccessor(expected, expectedKey) {
    return selection.read((rows, decode) => {
      if (!Number.isSafeInteger(expected) || expected < 0 || rows.length <= expected) return
      const base = expected ? decode(rows[expected - 1]) : null
      if ((base?.key ?? null) !== expectedKey) return
      const row = rows[expected],
        next = decode(row)
      if (next !== null && typeof next?.key !== 'string') return
      return {
        expectedVersion: expected,
        successorVersion: expected + 1,
        successorKey: next?.key ?? null,
        successorDigest: row.digest,
        observedVersion: rows.length,
      }
    })
  }
  const options = (key) => {
    const match = /^history-summary\/v1\/([0-9a-f]{64})$/.exec(key)
    if (!match) throw localFailure('SUMMARY_KEY_INVALID', '摘要身分無效。')
    return {
      root: directory,
      sessionId: match[1],
      lease: { deadlineMs: 0 },
      preflightWrite: ({ header }) => check(header, key),
    }
  }
  function check(h, key) {
    if (
      h.kind !== 'ih-neo/history-summary' ||
      h.schema !== 1 ||
      h.sessionId !== sessionId ||
      h.birth !== birth ||
      h.key !== key ||
      !h.firstJob
    )
      throw localFailure('SUMMARY_CACHE_INVALID', '無法核對摘要來源。')
  }
  function view(log, key) {
    const h = log.header()
    check(h, key)
    return { owner: h.firstJob, phase: 'reserved', ...log.metadata() }
  }
  async function read(key) {
    try {
      return await withResource(await storage.openCommitLog(options(key), 'read'), (log) => view(log, key))
    } catch (e) {
      if (e instanceof storage.CommitLogNotFoundError) return
      throw e
    }
  }
  async function persist(log, patch) {
    const r = await log.append({ ops: [{ kind: 'meta', patch }] })
    if (!isDeepStrictEqual(r.ops[0]?.patch, patch))
      throw localFailure('SUMMARY_PUBLICATION_UNKNOWN', '摘要提交狀態待確認。')
  }
  async function generate(prepared, { jobId, retryOf, signal, verifySource, summarize }) {
    const { key } = prepared
    await authorize()
    signal.throwIfAborted()
    const reuse = (state) => {
      if (!state) return
      if (state.phase === 'published') {
        const summary = prepared.restore(state.record)
        if (!summary) throw localFailure('SUMMARY_CACHE_INVALID', '快取內的摘要與來源不符。')
        return { status: 'cached', summary, originalJob: state.owner }
      }
      if (retryOf !== state.owner) return { status: 'reserved', originalJob: state.owner, key }
    }
    const existing = await read(key)
    const known = reuse(existing)
    if (known) {
      await verifySource(signal)
      return known
    }
    await mkdir(directory, { recursive: true })
    let log
    try {
      log = existing
        ? await storage.openCommitLog(options(key), 'write')
        : await storage.createCommitLog(options(key), {
            header: { kind: 'ih-neo/history-summary', schema: 1, sessionId, birth, key, firstJob: jobId },
          })
    } catch (e) {
      if (e instanceof storage.CommitLogConflictError || e.name === 'SessionLockConflictError') {
        const winner = await read(key)
        if (winner) {
          await verifySource(signal)
          return reuse(winner) ?? { status: 'reserved', originalJob: winner.owner, key }
        }
      }
      throw e
    }
    return withResource(log, async (writer) => {
      const state = view(writer, key)
      if (existing) {
        const prior = reuse(state)
        if (prior) {
          await verifySource(signal)
          return prior
        }
        await persist(writer, { phase: 'reserved', owner: jobId })
      }
      await verifySource(signal)
      let inFlight, publication
      try {
        const result = await prepared.generate({
          signal,
          summarize: (request) => (inFlight = summarize(request)),
          cache: {
            read: () => undefined,
            publishIfCurrent(record, active) {
              publication = (async () => {
                await verifySource(active)
                active.throwIfAborted()
                const own = view(writer, key)
                if (own.owner !== jobId || own.phase !== 'reserved') return false
                await persist(writer, { phase: 'published', owner: jobId, record })
                return true
              })()
              return publication
            },
          },
        })
        if (result.status === 'publication-unknown') return { status: result.status, key, originalJob: jobId }
        return result
      } finally {
        // The package can return as soon as it observes cancellation. Keep the writer until the actual calls settle.
        await Promise.allSettled([inFlight, publication].filter(Boolean))
      }
    })
  }
  async function select(version, record, turns) {
    await authorize()
    let summary = null
    if (record) {
      const original = await read(record.key)
      const prepared = prepareHistorySummary({
        sessionId,
        sessionBirth: birth,
        completed: turns,
        through: record.source.through,
        recipeId: record.recipeId,
        maxSummaryBytes: record.maxSummaryBytes,
      })
      summary = prepared.restore(original?.record)
      if (!summary) throw localFailure('SUMMARY_SOURCE_CHANGED', '這份摘要與目前的已完成歷史無法核對。')
    }
    if (!(await selection.append(version, summary, authorize)))
      throw localFailure('SUMMARY_SELECTION_CHANGED', '摘要選擇已由其他視窗變更。')
    return { version: version + 1, summary }
  }
  return { read, generate, selected, select, selectionSuccessor }
}
