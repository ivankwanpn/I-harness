import { createHash } from 'node:crypto'
import { mkdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import {
  assertRetryPrefix,
  createUsageSummary,
  extendRetryUsage,
  readRetryUsage,
  readUsageReceipt,
  usageId,
} from '@ih-neo/model-usage'
import { localFailure, withResource } from './resource.mjs'

function readReceipt(raw) {
  const receipt = readUsageReceipt(raw)
  if (receipt.outcome === 'retry-pending')
    throw localFailure('MODEL_USAGE_INVALID', 'A retry observation cannot settle a usage receipt.')
  const comparison = receipt.inputComparison
  if (receipt.purpose !== 'turn' || !comparison?.previous) return receipt
  // The comparison decoder projects the logical coordinate. Keep the physical qualifier on its link.
  const previous = raw.inputComparison?.previous
  if (previous == null || Object.getOwnPropertyDescriptor(previous, 'contextRetry')?.value !== 1)
    return receipt
  return Object.freeze({
    ...receipt,
    inputComparison: { ...comparison, previous: { ...comparison.previous, contextRetry: 1 } },
  })
}

const routeKey = ({ profile, protocol, model }) =>
  JSON.stringify([profile ?? null, protocol ?? null, model ?? null])

/** Usage is bound to the verified birth of one session.
 * @param {() => void | Promise<void>} [assertWriter] Required to write a receipt.
 */
export function modelUsageStore(storage, root, sessionId, birth, assertWriter) {
  if (!/^[a-f0-9]{64}$/.test(birth))
    throw localFailure('MODEL_USAGE_SOURCE_INVALID', 'Cannot identify the session birth for usage.')
  const locator = createHash('sha256')
    .update(JSON.stringify([sessionId, birth]))
    .digest('hex')
  function lane(directory, kind, contextRetry) {
    const header = { kind, schema: 1, sessionId, birth }
    const check = (h) => {
      if (!isDeepStrictEqual(h, header))
        throw localFailure('MODEL_USAGE_SOURCE_INVALID', 'The usage ledger has a different session binding.')
    }
    const options = {
      root: directory,
      sessionId: locator,
      lease: { deadlineMs: 0 },
      preflightWrite: (view) => check(view.header),
    }
    return { header, check, options, contextRetry }
  }
  const original = lane(root, 'ih-neo/model-usage', undefined)
  const recovery = lane(path.join(root, '.context-recovery'), 'ih-neo/model-usage-recovery', 1)
  const retries = lane(path.join(root, '.retry-attempts'), 'ih-neo/model-usage-retries')

  function fold(log, source, includePoints = false) {
    source.check(log.header())
    const seen = new Map()
    const progress = source === retries
    const field = progress ? 'modelRetryUsage' : 'modelUsage'
    for (const record of log.records().slice(1)) {
      const op = record.ops[0]
      if (
        record.entries.length ||
        record.ops.length !== 1 ||
        op?.kind !== 'meta' ||
        !op.patch ||
        !Object.hasOwn(op.patch, field) ||
        Object.keys(op.patch).length !== 1
      )
        throw localFailure('MODEL_USAGE_INVALID', 'Invalid usage record.')
      const item = progress ? readRetryUsage(op.patch.modelRetryUsage) : readReceipt(op.patch.modelUsage)
      const key = usageId(item)
      const prior = seen.get(key)?.receipt
      if (item.sessionId !== sessionId || (!progress && (item.contextRetry !== source.contextRetry || prior)))
        throw localFailure(
          'MODEL_USAGE_INVALID',
          'The usage record does not uniquely identify a step in this session.',
        )
      const receipt = progress ? extendRetryUsage(prior, item) : item
      if (progress && prior?.attempts.length === receipt.attempts.length) continue
      seen.set(key, { receipt, point: includePoints ? { at: record.at, digest: record.digest } : undefined })
    }
    return seen
  }
  async function openLane(source, mode) {
    try {
      if (source !== original || mode === 'write') {
        // An absent optional root stays passive until the first valid append.
        const exists = await stat(source.options.root).catch((cause) => {
          if (cause.code !== 'ENOENT') throw cause
        })
        if (!exists) return
      }
      return await storage.openCommitLog(source.options, mode)
    } catch (cause) {
      if (!(cause instanceof storage.CommitLogNotFoundError)) throw cause
    }
  }
  async function readLane(source, includePoints = false) {
    const reader = await openLane(source, 'read')
    if (!reader) return new Map()
    return withResource(reader, (r) => fold(r, source, includePoints))
  }
  async function loadRows(includePoints, source, seen) {
    const rows = (lane) => (lane === source ? seen : readLane(lane, includePoints))
    // Validate every prefix before handing any rows to a caller. Only unmatched ones are visible.
    const retryRows = await rows(retries)
    const recoveryRows = await rows(recovery)
    const ordinaryRows = await rows(original)
    const pendingRows = new Map()
    for (const [key, row] of retryRows) {
      const terminal = (row.receipt.contextRetry === 1 ? recoveryRows : ordinaryRows).get(key)
      if (terminal) assertRetryPrefix(row.receipt, terminal.receipt)
      else pendingRows.set(key, row)
    }
    return { ordinaryRows, recoveryRows, pendingRows, seen }
  }
  function forEachReceipt({ ordinaryRows, recoveryRows, pendingRows }, accept) {
    for (const rows of [ordinaryRows, recoveryRows, pendingRows])
      for (const { receipt, point } of rows.values()) accept(receipt, point)
  }
  function summarize(rows, onReceipt) {
    const summary = createUsageSummary()
    forEachReceipt(rows, (receipt, point) => {
      summary.add(receipt)
      onReceipt?.(receipt, point)
    })
    return summary
  }
  let writer,
    writerSource,
    state,
    pendingClose,
    closing,
    retired = false,
    tail = Promise.resolve()
  async function retireWriter() {
    pendingClose ??= writer
    writer = undefined
    writerSource = undefined
    state = undefined
    if (pendingClose) {
      await pendingClose.close()
      pendingClose = undefined
    }
  }
  /** @param {((receipt:import('@ih-neo/model-usage').UsageReceipt, point?:{at:string,digest:string})=>void)} [onReceipt] */
  async function read(onReceipt, includePoints = false) {
    return summarize(await loadRows(includePoints), onReceipt).snapshot()
  }
  // Projections that already count attempts need the source points, not another full summary.
  async function visit(accept) {
    forEachReceipt(await loadRows(true), accept)
  }
  async function openWriter(source) {
    if (writer || pendingClose) await retireWriter()
    writer = await openLane(source, 'write')
    try {
      const seen = writer ? fold(writer, source) : new Map()
      state = await loadRows(false, source, seen)
      if (source !== retries) {
        state.summary = summarize(state)
        if (state.pendingRows.size || (source === original && state.recoveryRows.size))
          state.models = new Set(Array.from(seen.values(), ({ receipt }) => routeKey(receipt)))
      }
      if (writer) writerSource = source
    } catch (cause) {
      return withResource({ close: retireWriter }, () => {
        throw cause
      })
    }
  }
  function nextReceipt(rows, key, item, progress) {
    const prior = rows.seen.get(key)?.receipt
    if (progress) {
      const next = extendRetryUsage(prior, item)
      if (next.attempts.length === prior?.attempts.length) return
      if (rows.ordinaryRows.has(key) || rows.recoveryRows.has(key))
        throw localFailure('MODEL_USAGE_CONFLICT', 'This step already has a terminal usage receipt.')
      return next
    }
    if (prior) {
      if (!isDeepStrictEqual(prior, item))
        throw localFailure('MODEL_USAGE_CONFLICT', 'This step already has a different usage receipt.')
      return
    }
    const pending = rows.pendingRows.get(key)
    if (pending) assertRetryPrefix(pending.receipt, item)
    return item
  }
  async function enqueue(raw, progress) {
    if (!assertWriter)
      throw localFailure(
        'MODEL_USAGE_WRITER_REQUIRED',
        'The original session writer is required to record usage.',
      )
    if (retired) throw localFailure('MODEL_USAGE_CLOSED', 'The model usage recorder is closed.')
    // Capture only the allowed fields before the caller or the queue can advance.
    const item = progress ? readRetryUsage(raw) : readReceipt(raw)
    const job = tail.then(async () => {
      await assertWriter()
      if (item.sessionId !== sessionId)
        throw localFailure('MODEL_USAGE_SOURCE_INVALID', 'The observed step belongs to another session.')
      const key = usageId(item)
      const source = progress ? retries : item.contextRetry === 1 ? recovery : original
      for (let attempt = 0; ; attempt++) {
        if (writerSource !== source) await openWriter(source)
        const receipt = nextReceipt(state, key, item, progress)
        if (!receipt) return progress ? state.seen.get(key)?.receipt : state.summary?.snapshot()
        try {
          if (!writer) {
            const { options, header } = source
            await mkdir(options.root, { recursive: true })
            writer = await storage.createCommitLog(options, { header })
            source.check(writer.header())
            writerSource = source
          }
          const patch = progress ? { modelRetryUsage: item } : { modelUsage: item }
          await writer.append({ ops: [{ kind: 'meta', patch }] })
        } catch (cause) {
          // Recover by identity. After the second failure only a read is allowed.
          try {
            await retireWriter()
          } catch (cleanup) {
            throw Object.assign(
              new AggregateError([cause, cleanup], 'Usage write and close failed', { cause }),
              { code: 'MODEL_USAGE_CLEANUP_FAILED' },
            )
          }
          await assertWriter()
          if (attempt) {
            const seen = await readLane(source)
            if (!seen.has(key)) throw cause
            const rows = await loadRows(false, source, seen)
            if (nextReceipt(rows, key, item, progress)) throw cause
            return progress ? seen.get(key).receipt : summarize(rows).snapshot()
          }
          continue
        }
        state.seen.set(key, { receipt })
        if (progress) return receipt
        // Rebuild only for a replaced prefix or a new route preceding another lane's models.
        if (state.pendingRows.delete(key) || (state.models && !state.models.has(routeKey(receipt)))) {
          if (!state.pendingRows.size && (source === recovery || !state.recoveryRows.size))
            state.models = undefined
          else state.models.add(routeKey(receipt))
          state.summary = summarize(state)
        } else state.summary.add(receipt)
        return state.summary.snapshot()
      }
    })
    tail = job.then(
      () => {},
      () => {},
    )
    return job
  }
  function record(raw) {
    return enqueue(raw, false)
  }
  function recordRetry(raw) {
    return enqueue(raw, true)
  }
  function close() {
    retired = true
    if (!closing)
      closing = tail.then(retireWriter).catch((cause) => {
        closing = undefined
        throw cause
      })
    return closing
  }
  return { read, visit, record, recordRetry, close }
}
