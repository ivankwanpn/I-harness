import { workspaceFileReader } from '@ih-neo/workspace-tools'
import { programReceipts } from './ptc-receipts.mjs'

// Raw check receipts only. A successful read pins a version, not a test
// dependency. A framework that discovers its own tests has no proven file list.
export function workspaceCheckResult(receipt, observedFileVersions) {
  const { argv, status } = receipt
  const unrun = receipt.closeObserved === null || status === 'spawn-error'
  let testEntryPoints = unrun ? [] : null
  if (receipt.closeObserved === true && (status === 'passed' || status === 'failed') &&
      Array.isArray(argv) && argv.length === 3 && typeof argv[0] === 'string' && /(?:^|[\\/])node(?:\.exe)?$/i.test(argv[0]) &&
      argv[1] === '--test' && typeof argv[2] === 'string' &&
      /^(?:\.\/)?(?:[\p{L}\p{N}_][\p{L}\p{N}_.-]*\/)*[\p{L}\p{N}_][\p{L}\p{N}_.-]*\.[cm]?js$/u.test(argv[2]))
    testEntryPoints = [argv[2].replace(/^\.\//, '')]
  return { content: JSON.stringify({
    ...receipt,
    testEntryPoints, coverage: null,
    observedFileVersions: observedFileVersions ?? [],
    // Compatibility with older check evidence readers. Do not interpret as coverage.
    ...(observedFileVersions && { checkedFiles: observedFileVersions }),
  }) }
}

// The tool already had permission to read these files in this turn. Pin
// only those versions, without enumerating the project or following paths
// from a model answer. A missing pin must never turn into a newer version.
export async function checkedWorkspaceFiles(history, ctx, workspace, readProgram) {
  const files = new Map()
  function retain(name, content) {
    if (name !== 'read_file' && name !== 'read_files') return
    const value = JSON.parse(content)
    for (const file of name === 'read_files' ? value.files : [value]) {
      if (!file.errorCode && file.duplicateOf === undefined && typeof file.path === 'string' && /^[a-f0-9]{64}$/.test(file.version))
        files.set(file.path, file.version)
    }
  }
  for (let i = ctx.start + 1; i <= history.headRevision; i++) {
    const fact = history.entryAt(i)?.record.fact
    if (fact?.type !== 'tool/result' || fact.start !== ctx.start || fact.inputId !== ctx.inputId) continue
    const request = history.entryAt(fact.request)?.record.fact
    const call = request?.calls?.find(c => c.id === fact.callId)
    const entries = call?.name === 'run_code' ? programReceipts(call, fact) : [{ call, result: fact }]
    for (const entry of entries ?? []) {
      if (!entry.result.errorCode) retain(entry.call?.name, entry.result.content)
    }
  }
  if (ctx.nestedCall && readProgram) {
    const { inputId, start, request, outerCallId: callId } = ctx
    const program = await readProgram({ inputId, start, request, callId })
    for (const call of program.calls)
      if (call.outcome === 'success' && call.content) retain(call.tool, call.content)
  }
  if (!files.size) return
  const read = await workspaceFileReader(workspace)
  const pins = [...files].map(([path, version]) => ({ path, version }))
  const confirm = async () => {
    for (const pin of pins) await read({ ...pin, maxBytes: 4 }, ctx.signal)
    return pins
  }
  await confirm()
  return confirm
}

// Delivery (including acknowledged mail) alone cannot establish integration.
// Only a native reference selected when completing this goal can do so.
export function goalTurnIntegration(goal, memberId, turnId, history) {
  if (goal?.status !== 'complete' || goal.completion?.actor !== 'model' || !turnId) return
  for (const item of goal.completion.evidence) {
    let proof
    try { proof = JSON.parse(item) } catch { continue }
    if (!['check', 'file'].includes(proof?.kind) || proof.memberId !== memberId || proof.turnId !== turnId ||
        !/^[1-9]\d*\.[a-f0-9]{64}$/.test(proof.anchor)) continue
    const entry = history.entryAt(Number(proof.anchor.split('.')[0]))
    if (entry?.anchor === proof.anchor && entry.record.fact.type === 'tool/result' &&
        entry.record.fact.inputId === turnId && !entry.record.fact.errorCode)
      return { turnId, goalId: goal.ref.id, revision: goal.ref.revision }
  }
}

// A returned tool result only proves that the call settled. Derive check
// outcomes from native receipts, never from a model answer or a task status.
// Do not put commands, environment, local paths, stdout or stderr in mail.
const kinds = new Map([
  ['run_workspace_check', 'workspace-check-receipt'],
  ['run_confined_snapshot_check', 'confined-snapshot-check-receipt'],
  ['run_confined_snapshot_command', 'confined-snapshot-command-receipt'],
])

// Only bounded host diagnostics may reach either the lead or the renderer.
const reasons = new Set([
  'approval-denied', 'approval-timeout', 'approval-busy', 'approval-cancelled', 'approval-stale',
  'approval-error', 'approval-unavailable', 'aborted-before-approval', 'aborted-during-approval',
  'workspace-changed', 'unknown-check', 'spawn-error',
])

export function checkEvidence(tool, fact, call) {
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
  if (call?.argumentsJson !== undefined) {
    try {
      const args = JSON.parse(call.argumentsJson)
      if (ordinary && typeof args.path === 'string' && Object.keys(args).length === 1) {
        if (!Array.isArray(receipt.argv) || receipt.argv.length !== 3 || receipt.argv[1] !== '--test' ||
            receipt.argv[2] !== './' + args.path) return unknown
      } else if ((tool === 'run_confined_snapshot_command' ? args.commandId : args.checkId) !== name) return unknown
    } catch { return unknown }
  }
  const id = typeof name === 'string' && /^[a-zA-Z0-9._-]{1,128}$/.test(name) ? name : null
  const exitCode = Number.isSafeInteger(receipt.exitCode) ? receipt.exitCode : null
  const result = ordinary ? receipt.status : receipt.verdict
  // Never down-convert unknown versions or malformed v2 successes to legacy passes.
  const hasSource = receipt.approvalSource === 'lead' || receipt.approvalSource === 'human'
  const hasDuration = Number.isSafeInteger(receipt.durationMs) && receipt.durationMs >= 0
  if (ordinary && receipt.schemaVersion !== undefined && receipt.schemaVersion !== 2) return unknown
  if (ordinary && result === 'passed' && (receipt.reason != null || (receipt.schemaVersion === 2
    ? !hasSource || !hasDuration : receipt.approvalSource !== undefined))) return unknown
  const observed = ordinary ? receipt.closeObserved === true :
    receipt.launched === true && receipt.treeDrained === true
  const streams = ordinary ? [receipt] : [receipt.streams?.stdout, receipt.streams?.stderr]
  const truncated = streams.some(s => s?.truncated === true) ||
    receipt.stdoutTruncated === true || receipt.stderrTruncated === true
  const complete = !truncated && !receipt.stopRequested && !receipt.signal && !receipt.error &&
    (!receipt.terminalReason || receipt.terminalReason === 'natural-exit') &&
    streams.every(s => s?.truncated === false && (ordinary || s.eof === true))
  const notStarted = ordinary
    ? ['denied', 'unavailable', 'spawn-error'].includes(result) ||
      (result === 'cancelled' && ['aborted-before-approval', 'aborted-during-approval'].includes(receipt.reason))
    : receipt.launched === false && ['not-launched', 'stopped-before-start'].includes(receipt.terminalReason)
  let status = 'unknown'
  if (notStarted && exitCode === null) status = 'unrun'
  else if (result === 'failed' && observed) status = 'failed'
  else if (result === 'passed' && id && exitCode === 0 && observed && complete) status = 'passed'
  const check = { tool, id, status, exitCode, ...(truncated && { outputTruncated: true }) }
  if (ordinary && (receipt.schemaVersion === 2 || (notStarted && reasons.has(receipt.reason)))) {
    check.schemaVersion = 2
    if (hasSource) check.approvalSource = receipt.approvalSource
    if (notStarted && reasons.has(receipt.reason)) check.reason = receipt.reason
    if (!notStarted && hasDuration) check.durationMs = receipt.durationMs
  }
  return check
}

// Only trust the host call ledger, bound to this exact program. The guest
// can print an arbitrary "receipt" or fail after a completed check.
export function programChecks(call, fact) {
  const checks = new Map()
  if (call.name !== 'run_code') return checks
  const entries = programReceipts(call, fact)
  if (!entries) return
  for (const entry of entries) {
    const check = checkEvidence(entry.call.name, entry.result, entry.call)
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
      } else entry.checks = [checkEvidence(entry.call.name, fact, entry.call)]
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
