// A filter never splits a day + session + route. Its five largest known misses
// must therefore come from the five largest in each matching group.
function byMisses(a, b) {
  if (a.cacheMissTokens !== null && b.cacheMissTokens !== null) return b.cacheMissTokens - a.cacheMissTokens
  return Number(BigInt(b.cacheMissExact ?? b.cacheMissTokens) - BigInt(a.cacheMissExact ?? a.cacheMissTokens))
}
const compare = (a, b) =>
  byMisses(a, b) || (a.at === b.at ? a.digest.localeCompare(b.digest) : a.at < b.at ? 1 : -1)
function offer(best, row) {
  if (best.length === 5 && compare(row, best[4]) >= 0) return
  const at = best.findIndex((other) => compare(row, other) < 0)
  best.splice(at < 0 ? best.length : at, 0, row)
  if (best.length > 5) best.pop()
}
export function dailyMisses() {
  const dates = new Map()
  return {
    add({ receipt, day, digest, at }, misses) {
      if (!misses.cacheMissReports || misses.cacheMissTokens === 0) return
      const { sessionId, profile = null, protocol = null, model = null, purpose, step } = receipt
      let groups = dates.get(day)
      if (!groups) {
        groups = new Map()
        dates.set(day, groups)
      }
      const key = JSON.stringify([sessionId, profile, protocol, model])
      let best = groups.get(key)
      if (!best) {
        best = []
        groups.set(key, best)
      }
      offer(best, {
        sessionId,
        profile,
        protocol,
        model,
        day,
        digest,
        at: new Date(at).toISOString(),
        ...misses,
        attempts: receipt.attempts.length,
        ...(receipt.outcome === 'retry-pending' && { pendingRetry: true }),
        purpose,
        step,
      })
    },
    read(day, include, stamps) {
      const best = []
      for (const group of dates.get(day)?.values() ?? []) {
        if (!include(group[0])) continue
        for (const row of group) offer(best, row)
      }
      return best.map((row) => ({ ...row, expectedVersion: stamps.get(row.sessionId) }))
    },
  }
}
