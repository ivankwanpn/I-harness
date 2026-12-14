import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { readRetryUsage, readUsageReceipt } from '@ih-neo/model-usage'
import { operatorJobId, verifyModelJobRecords } from '../jobs.mjs'
import { modelJobVersion, scopedReview } from '../model-job-usage.mjs'

const hashJson = (value) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const sha = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const string = (value) => typeof value === 'string' && value.length > 0
const invalid = (message) => Object.assign(new Error(message), { code: 'RELOCATION_RECEIPT_MISMATCH' })

function rejectGoalRun(kind) {
  if (kind === 'ih-neo/goal-run') {
    throw Object.assign(new Error('Archive the original goal-run file unchanged.'), {
      code: 'RELOCATION_GOAL_BINDING_UNSUPPORTED',
    })
  }
}

function checkBirths(oldBirth, newBirth) {
  if (!sha(oldBirth) || !sha(newBirth) || oldBirth === newBirth)
    throw invalid('Expected distinct native root birth digests.')
}

function checkedSummary(key, { summaries, oldBirth, newBirth }) {
  const mapping = summaries?.get(key)
  const { before, after } = mapping ?? {}
  if (
    before?.kind !== 'historical-model-summary' ||
    before.version !== 1 ||
    before.key !== key ||
    before.source?.sessionBirth !== oldBirth ||
    after?.source?.sessionBirth !== newBirth ||
    !isDeepStrictEqual(before, {
      ...after,
      key: before.key,
      recordSha256: before.recordSha256,
      source: { ...after.source, sessionBirth: oldBirth, sha256: before.source.sha256 },
    })
  )
    throw invalid('Expected a verified historical summary mapping that preserves the original payload.')
  for (const record of [before, after]) {
    const { source, recipeId, maxSummaryBytes, text } = record
    if (
      !sha(source.sha256) ||
      !string(text) ||
      record.key !== 'history-summary/v1/' + hashJson([source.sha256, recipeId, maxSummaryBytes ?? null]) ||
      record.recordSha256 !== hashJson([record.key, text])
    )
      throw invalid('Historical summary identities do not match their records.')
  }
  return mapping
}

/**
 * Prepare the target header for a verified completed paid model job. The caller
 * verifies the whole job and uses the returned header ID in its old-to-new map.
 * The historical operation ID is distinct from the original invocation and from
 * the generated tool, goal and approval operation IDs.
 */
export function relocatedModelJobHeader({ header, status, oldBirth, newBirth, summaries }) {
  rejectGoalRun(header?.kind)
  checkBirths(oldBirth, newBirth)
  const origin = header?.origin
  if (
    header?.kind !== 'ih-neo/background-job' ||
    header.version !== modelJobVersion(origin) ||
    (header.version === 8 && !scopedReview(origin)) ||
    (status !== 'completed' && !(origin?.kind === 'review' && ['failed', 'stopped'].includes(status))) ||
    !['operator', 'approved-tool', 'approval-review', 'goal-review', 'automatic-summary'].includes(
      origin?.trigger,
    ) ||
    !['review', 'summary'].includes(origin.kind) ||
    !string(origin.sessionId) ||
    origin.birth !== oldBirth ||
    typeof origin.operationId !== 'string' ||
    !/^[\w-]{1,128}$/.test(origin.operationId) ||
    !sha(origin.requestDigest) ||
    header.id !== operatorJobId(origin.sessionId, oldBirth, origin.operationId)
  )
    throw invalid('Expected a verified completed model job at the source birth.')

  const operationId = 'relocated-history-' + hashJson([header.id, newBirth])
  if (operationId === origin.operationId) throw invalid('Historical operation ID collides with the original.')
  const target = { ...origin, birth: newBirth, operationId }
  if (origin.kind === 'summary') {
    const { before, after } = checkedSummary(origin.summaryKey, { summaries, oldBirth, newBirth })
    if (
      before.source.sessionId !== origin.sessionId ||
      !isDeepStrictEqual(before.source.through, origin.through) ||
      before.source.sha256 !== origin.revision
    )
      throw invalid('The summary job does not match the verified original source.')
    target.summaryKey = after.key
  }
  // The original request digest and revision describe the request actually made.
  return { ...header, id: operatorJobId(origin.sessionId, newBirth, operationId), origin: target }
}

function mappedJob(id, jobIds) {
  const value = jobIds?.get(id)
  if (!sha(id) || !sha(value) || value === id)
    throw invalid('Expected a distinct target ID for the historical model job.')
  return value
}

function summaryEdits(edit, path, record, bindings) {
  const { before, after } = checkedSummary(record?.key, bindings)
  if (!isDeepStrictEqual(record, before)) throw invalid('Summary payload differs from the verified original.')
  edit([...path, 'key'], before.key, after.key)
  edit([...path, 'source', 'sessionBirth'], before.source.sessionBirth, after.source.sessionBirth)
  edit([...path, 'source', 'sha256'], before.source.sha256, after.source.sha256)
  edit([...path, 'recordSha256'], before.recordSha256, after.recordSha256)
}

function jobUsage(event) {
  const retry = event.type === 'model-retry'
  const item = retry ? readRetryUsage(event.observation) : readUsageReceipt(event.receipt)
  if (
    (!retry &&
      event.receipt?.inputComparison?.previous !== undefined &&
      !isDeepStrictEqual(event.receipt.inputComparison.previous, item.inputComparison?.previous)) ||
    item.start !== 1 ||
    (item.purpose !== 'review' && item.step !== 1) ||
    !['review', 'summary'].includes(item.purpose) ||
    (retry
      ? !isDeepStrictEqual(event, { type: 'model-retry', observation: item })
      : item.outcome === 'retry-pending')
  )
    throw invalid('Expected a background model observation or terminal receipt.')
  return item
}

// Snapshot-wide check. Interleaved jobs may compare against a different
// job in this same session. A pending observation has no terminal coordinate.
export function linkedJobUsage(rows) {
  const points = new Map()
  for (const { header, records } of rows) {
    if (header.kind !== 'ih-neo/background-job') continue
    for (const r of records.slice(1)) {
      const event = r.ops[0]?.patch?.neoJob
      if (event?.type !== 'model-usage') continue
      const { inputId, step, purpose, inputComparison } = event.receipt
      const key = inputId + '/' + step
      if (points.has(key)) return false
      const prev = inputComparison?.previous
      if (
        prev &&
        (prev.start !== 1 ||
          prev.contextRetry !== undefined ||
          !sha(prev.inputId) ||
          !Number.isSafeInteger(prev.step) ||
          prev.step < 1 ||
          (prev.inputId === inputId && prev.step >= step))
      )
        return false
      points.set(key, { purpose, previous: prev && prev.inputId + '/' + prev.step })
    }
  }
  // Reject dangling links and cycles before publishing anything. Do not infer
  // causal order by comparing clocks across concurrently running jobs.
  const done = new Set()
  for (const [id, point] of points) {
    if (done.has(id)) continue
    const path = new Set()
    let at = id
    while (at) {
      const row = points.get(at)
      if (row?.purpose !== point.purpose || path.has(at)) return false
      if (done.has(at)) break
      path.add(at)
      at = row.previous
    }
    for (const used of path) done.add(used)
  }
  return true
}

// Validate the original job as a whole before deriving edits for individual commits.
export function matchesJobUsage({ header, records }) {
  try {
    if (records[0].entries.length || records[0].ops.length !== 1) return false
    const job = verifyModelJobRecords(header, records)
    if (scopedReview(job) && job.status === 'completed' && job.usageReceipt?.outcome !== 'end') return false
    for (const record of records.slice(1)) {
      const op = record.ops[0]
      const event = op.patch.neoJob
      if (event.type === 'model-retry' || event.type === 'model-usage') {
        jobUsage(event)
        if (!isDeepStrictEqual(op, { kind: 'meta', patch: { neoJob: event } })) return false
      }
    }
    return true
  } catch {
    return false
  }
}

function jobEdits(edit, event, bindings) {
  if (event.type === 'model-retry' || event.type === 'model-usage') {
    const field = event.type === 'model-retry' ? 'observation' : 'receipt'
    const { inputId, inputComparison } = jobUsage(event)
    edit(['neoJob', field, 'inputId'], inputId, mappedJob(inputId, bindings.jobIds))
    const prev = inputComparison?.previous
    if (prev)
      edit(
        ['neoJob', field, 'inputComparison', 'previous', 'inputId'],
        prev.inputId,
        mappedJob(prev.inputId, bindings.jobIds),
      )
  } else if (event.type === 'settled') {
    if (event.status !== 'completed') {
      if (bindings.jobKind === 'review' && ['failed', 'stopped'].includes(event.status)) return
      throw invalid('Expected a completed model job.')
    }
    const result = event.result
    if (result && (Object.hasOwn(result, 'summary') || ['published', 'cached'].includes(result.status))) {
      summaryEdits(edit, ['neoJob', 'result', 'summary'], result.summary, bindings)
      if (result.status === 'cached' || Object.hasOwn(result, 'originalJob')) {
        edit(
          ['neoJob', 'result', 'originalJob'],
          result.originalJob,
          mappedJob(result.originalJob, bindings.jobIds),
        )
      }
    }
  }
}

/**
 * Return string edits relative to each meta patch in one transformOps call.
 * Pass native, verified JSON ops and full verified { before, after } summaries.
 * The caller verifies the whole generation, handles headers and archive, and
 * supplies old-job-ID maps. Goal-run files go directly into the original archive.
 *
 * Non-default copyCommitGeneration fields used here: owner, originalJob, inputId,
 * key, sessionBirth, sha256, recordSha256.
 */
export function receiptBindingEdits({ kind, ops, ...bindings }) {
  rejectGoalRun(kind)
  if (!['ih-neo/background-job', 'ih-neo/history-summary', 'ih-neo/summary-selection'].includes(kind))
    return []
  checkBirths(bindings.oldBirth, bindings.newBirth)
  const edits = []
  ops.forEach((op, opIndex) => {
    if (op.kind !== 'meta') return
    const edit = (path, expected, value) => {
      if (!string(expected) || !string(value)) throw invalid('Expected string receipt bindings.')
      if (expected !== value) edits.push({ opIndex, path, expected, value })
    }
    const p = op.patch
    if (kind === 'ih-neo/background-job' && p.neoJob) jobEdits(edit, p.neoJob, bindings)
    if (kind === 'ih-neo/history-summary' && ['reserved', 'published'].includes(p.phase)) {
      edit(['owner'], p.owner, mappedJob(p.owner, bindings.jobIds))
      if (p.phase === 'published') summaryEdits(edit, ['record'], p.record, bindings)
    }
    if (kind === 'ih-neo/summary-selection' && Object.hasOwn(p, 'value') && p.value !== null)
      summaryEdits(edit, ['value'], p.value, bindings)
  })
  return edits
}
