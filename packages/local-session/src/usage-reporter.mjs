import { createUsageSummary, usageId } from '@ih-neo/model-usage'

// Publication is ordered after native writes, even for a concurrent side question.
// Only the view is cached. A failed read invalidates it, never the paid step.
export function usageReporter({ ledger, readJobs, account, notify, permitRetry }) {
  let previous
  let revision = 0
  let tail = Promise.resolve()
  async function project(receipt, main) {
    const jobs = await readJobs()
    if (!jobs.size) {
      previous = undefined
      return main
    }
    // A peer may roll back an append or finish a previously pending measurement.
    // Rebuild on replacement, but append new receipts without replaying the ledger.
    if (previous && (previous.revision !== revision || previous.seen.has(usageId(receipt))))
      previous = undefined
    if (previous)
      for (const [id, digest] of previous.jobs) {
        if (jobs.get(id)?.digest !== digest) {
          previous = undefined
          break
        }
      }
    if (!previous) {
      const meter = createUsageSummary(),
        seen = new Set()
      const next = {
        meter,
        jobs: new Map(),
        revision,
        seen,
        add(r) {
          const id = usageId(r)
          if (seen.has(id)) return
          meter.add(r)
          seen.add(id)
        },
      }
      await ledger.read(next.add)
      previous = next
    }
    const view = previous
    view.add(receipt)
    for (const [id, entry] of jobs) {
      if (view.jobs.has(id)) continue
      view.add(entry.receipt)
      view.jobs.set(id, entry.digest)
    }
    return view.meter.snapshot()
  }
  function inOrder(fn) {
    const publish = tail.then(fn)
    tail = publish.catch(() => {
      previous = undefined
    })
    return publish
  }
  const coordinate = (receipt) => ({
    inputId: receipt.inputId,
    start: receipt.start,
    step: receipt.step,
    ...(receipt.contextRetry === 1 && { contextRetry: 1 }),
  })
  return {
    beforeRetry: permitRetry,
    async recordRetry(observation) {
      const pending = await ledger.recordRetry(observation)
      revision++
      if (permitRetry && !(await permitRetry(pending))) return false
    },
    async record(receipt) {
      const main = await ledger.record(receipt)
      await inOrder(async () => {
        await account(receipt)
        if (!notify) return
        const summary = await project(receipt, main)
        notify({ type: 'model/usage', ...coordinate(receipt), summary })
      })
    },
    recordError(error, receipt) {
      return inOrder(() => {
        previous = undefined
        notify?.({
          type: 'model/usage-unconfirmed',
          ...coordinate(receipt),
          code: error?.code ?? 'MODEL_USAGE_UNCONFIRMED',
        })
      })
    },
  }
}
