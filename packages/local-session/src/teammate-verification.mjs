import { programReceipts } from './ptc-receipts.mjs'

// A returned tool result only proves that the call settled. Derive check
// outcomes from native receipts, never from a model answer or a task status.
// Do not put commands, environment, local paths, stdout or stderr in mail.
const kinds = new Map([
  ['run_workspace_check', 'workspace-check-receipt'],
  ['run_confined_snapshot_check', 'confined-snapshot-check-receipt'],
  ['run_confined_snapshot_command', 'confined-snapshot-command-receipt'],
])

export function checkEvidence(tool, fact) {
  const kind = kinds.get(tool)
  if (!kind) return
  const unknown = { tool, id: null, status: 'unknown', exitCode: null }
  if (!fact || fact.outcomeUnknown) return unknown
  if (fact.errorCode) {
    const refused = /^(?:TOOL_APPROVAL_DENIED|TOOL_UNAVAILABLE|INVALID_(?:WORKSPACE_CHECK|CONFINED_SNAPSHOT_(?:CHECK|COMMAND))_ARGUMENT)$/
    return refused.test(fact.errorCode) ? { ...unknown, status: 'unrun' } : unknown
  }
  let receipt
  try { receipt = JSON.parse(fact.content) } catch { return unknown }
  if (receipt?.kind !== kind) return unknown
  const ordinary = tool === 'run_workspace_check'
  const name = tool === 'run_confined_snapshot_command' ? receipt.commandId : receipt.checkId
  const id = typeof name === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(name) ? name : null
  const exitCode = Number.isSafeInteger(receipt.exitCode) ? receipt.exitCode : null
  const result = ordinary ? receipt.status : receipt.verdict
  const observed = ordinary ? receipt.closeObserved === true :
    receipt.launched === true && receipt.treeDrained === true
  const streams = ordinary ? [receipt] : [receipt.streams?.stdout, receipt.streams?.stderr]
  const truncated = streams.some(s => s?.truncated === true)
  const complete = streams.every(s => s?.truncated === false && (ordinary || s.eof === true))
  const notStarted = ordinary
    ? ['denied', 'unavailable', 'spawn-error'].includes(result) ||
      (result === 'cancelled' && ['aborted-before-approval', 'aborted-during-approval'].includes(receipt.reason))
    : receipt.launched === false && ['not-launched', 'stopped-before-start'].includes(receipt.terminalReason)
  let status = 'unknown'
  if (notStarted && exitCode === null) status = 'unrun'
  else if (result === 'failed' && observed) status = 'failed'
  else if (result === 'passed' && id && exitCode === 0 && observed && complete) status = 'passed'
  return { tool, id, status, exitCode, ...(truncated && { outputTruncated: true }) }
}

// Only trust the host call ledger, bound to this exact program. The guest
// can print an arbitrary "receipt" or fail after a completed check.
export function programChecks(call, fact) {
  const checks = new Map()
  if (call.name !== 'run_code' || typeof fact.content !== 'string' ||
      ![...kinds.keys()].some(tool => fact.content.includes(tool))) return checks
  const entries = programReceipts(call, fact)
  if (!entries) return
  for (const entry of entries) {
    const check = checkEvidence(entry.call.name, entry.result)
    if (check) checks.set(entry.index - 1, check)
  }
  return checks
}

export function turnVerification(history, inputId, start) {
  if (!Number.isSafeInteger(start) || start < 1 || start > history.headRevision) return
  const requests = new Map()
  for (let revision = start; revision <= history.headRevision; revision++) {
    const fact = history.entryAt(revision).record.fact
    if (fact.type === 'turn/start' && revision !== start) break
    if (fact.type === 'tool/request' && fact.inputId === inputId && fact.start === start) {
      for (const call of fact.calls) {
        const check = checkEvidence(call.name)
        if (check || call.name === 'run_code')
          requests.set(revision + ':' + call.id, { call, checks: check ? [check] : undefined })
      }
    } else if (fact.type === 'tool/result') {
      const entry = requests.get(fact.request + ':' + fact.callId)
      if (!entry) continue
      if (entry.call.name === 'run_code') {
        const nested = programChecks(entry.call, fact)
        if (nested) entry.checks = [...nested.values()]
      } else entry.checks = [checkEvidence(entry.call.name, fact)]
    }
  }
  const max = 8
  const checks = []
  for (const entry of requests.values()) {
    // Missing program evidence is not proof that nothing ran.
    if (!entry.checks) return
    checks.push(...entry.checks)
  }
  return { scope: 'turn', checks: checks.slice(-max), omitted: Math.max(0, checks.length - max) }
}
