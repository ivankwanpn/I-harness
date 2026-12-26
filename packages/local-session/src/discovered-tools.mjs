import { trackTextRecords } from '@ih-neo/commit-log-journal'
import { programReceipts } from './ptc-receipts.mjs'

// The writer owns this cursor. A reopened writer reconstructs the same names
// from its journal, never from a previous handler, approval or model response.
export function discoveredTools(log, optional, controls) {
  const at = trackTextRecords(log)
  const candidates = new Set(optional.map(tool => tool.definition.name))
  const retained = new Set()
  let next = 1
  return () => {
    const selected = new Map()
    const used = new Set()
    let batch
    function observe(call, result) {
      if (result.errorCode || result.outcomeUnknown) return
      if (call.name !== controls.search) {
        const request = selected.get(call.name)
        if (request !== undefined && request < result.request) used.add(call.name)
        return
      }
      let page
      try { page = JSON.parse(result.content) } catch { return }
      if (!Array.isArray(page?.items) || !Number.isSafeInteger(page.total) || page.total < page.items.length) return
      for (const item of page.items) {
        if (typeof item?.description !== 'string' || !candidates.has(item.name) || selected.has(item.name)) continue
        selected.set(item.name, result.request)
      }
    }
    // Called once at the next turn boundary. A browse page alone does not
    // pin every match. Retain used definitions in their original offer order.
    for (let entry; (entry = at(next)); next++) {
      const { fact, revision } = entry.record
      if (fact.type === 'turn/start') {
        selected.clear()
        used.clear()
        batch = undefined
      } else if (fact.type === 'turn/end') {
        for (const name of selected.keys()) if (used.has(name)) retained.add(name)
      } else if (fact.type === 'tool/request') {
        batch = { revision, calls: new Map(fact.calls.map(call => [call.id, call])) }
      } else if (fact.type === 'tool/result' && batch?.revision === fact.request) {
        const call = batch.calls.get(fact.callId)
        if (!call) continue
        if (call.name === 'run_code') {
          for (const item of programReceipts(call, fact) ?? []) {
            if (item.call.name === controls.search && item.effect !== 'read') continue
            observe(item.call, item.result)
          }
        } else observe(call, fact)
      }
    }
    return retained
  }
}
