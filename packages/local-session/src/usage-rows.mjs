import { createHash } from 'node:crypto'
import { usageId } from '@ih-neo/model-usage'
import { localFailure } from './resource.mjs'

const digest = /^[a-f\d]{64}$/

// Concurrent job visits may complete in any order. Only the journal lanes are ordered.
export function usageVersion(birth) {
  const hash = createHash('sha256').update(birth)
  const jobs = []
  return {
    observe(point, job) {
      if (job) jobs.push(point.digest)
      else hash.update(point.digest)
    },
    finish(unconfirmed) {
      hash.update('jobs')
      for (const id of jobs.sort()) hash.update(id)
      return hash.update(String(unconfirmed)).digest('hex')
    },
  }
}

export function detailVersion(version, price) {
  return createHash('sha256')
    .update(JSON.stringify([version, price?.revision ?? null, price?.stamp ?? null]))
    .digest('hex')
}

// One session birth, two foreground ledgers, and the original background measurement.
// Check identities before filtering so totals, prices and request pages reject the same conflicts.
export async function visitUsage({ ledger, jobs, id, birth, signal }, accept) {
  const seen = new Set()
  function add(receipt, point, job) {
    signal?.throwIfAborted()
    if (receipt.sessionId !== id || !point || !digest.test(point.digest))
      throw localFailure('MODEL_USAGE_SOURCE_INVALID', '用量收據和原會話不符。')
    const key = usageId(receipt)
    if (seen.has(key)) throw localFailure('MODEL_USAGE_CONFLICT', '同一個模型步驟有多份用量收據。')
    seen.add(key)
    accept(receipt, point, job, key)
  }
  signal?.throwIfAborted()
  const collect = (receipt, point) => add(receipt, point, false)
  if (ledger.visit) await ledger.visit(collect)
  else await ledger.read(collect, true)
  signal?.throwIfAborted()
  const modelWork = await jobs.usage(id, birth, (receipt, point) => add(receipt, point, true))
  signal?.throwIfAborted()
  return modelWork
}
