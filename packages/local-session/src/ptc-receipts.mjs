import { createHash } from 'node:crypto'
import { isUnconfirmedToolCode } from '@ih-neo/core'
import { isHostToolCode } from '@ih-neo/ptc-protocol'
import { toolNotStarted } from './tool-recovery.mjs'

// This code is attached to the durable host record, never to guest output.
export const PTC_WAIT_INTERRUPTED = 'tool-wait-interrupted'

// A background admission gives the program a handle, not a final exit.
export function runningJobId(tool, value) {
  if (tool !== 'run_local_command' || value?.status !== 'running' || value.errorCode ||
      value.outcomeUnknown || value.signal || value.timedOut || value.cancelled) return
  const id = value.jobId ?? value.id
  if (typeof id === 'string' && /^[a-f0-9]{32}$/.test(id)) return id
}

// Only host-owned call metadata has standing. Never interpret a guest value
// or an exception message as evidence that the target did or didn't run.
export function programFailure(step, outer) {
  const kind = step.outcome.kind
  const code = isHostToolCode(step.errorCode) ? step.errorCode : undefined
  // An explicit unknown dispatch must survive the fallback for older
  // error codes that would otherwise suggest a pre-dispatch refusal.
  if (step.started === null || step.outcomeUnknown || isUnconfirmedToolCode(code))
    return { errorCode: code ?? 'TOOL_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true }
  if (kind === 'denied')
    return { errorCode: 'TOOL_APPROVAL_DENIED', notStarted: true }
  if (kind === 'abandoned' && step.handlerInvoked === false && step.started === false)
    return { errorCode: 'TOOL_CANCELLED_BEFORE_DISPATCH', notStarted: true }
  // Wait controls require the additional host checks in waitFailure().
  if (code === 'TOOL_WAIT_INTERRUPTED' || code === 'TEAMMATE_ABORTED') return { errorCode: 'PTC_CALL_UNSUCCESSFUL' }
  if (code && (step.notStarted || toolNotStarted(step.tool, code))) return { errorCode: code, notStarted: true }
  // Older records have no per-call code. Do not turn timeouts, cancellation,
  // or an ambiguous error in an unconfirmed run into a negative receipt.
  if (step.effect !== 'read' && (kind === 'abandoned' || kind === 'cancelled' ||
      (!code && (outer?.outcomeUnknown || isUnconfirmedToolCode(outer?.errorCode)))))
    return { errorCode: code ?? 'TOOL_EXECUTION_OUTCOME_UNKNOWN', outcomeUnknown: true }
  return { errorCode: code ?? 'PTC_CALL_UNSUCCESSFUL' }
}

function waitFailure(record, step, outer) {
  if (step.tool !== 'wait_agent' || step.effect !== 'read' || step.notStarted || step.outcomeUnknown || record.registry !== true ||
      record.recording || step.dispatched !== true || step.handlerInvoked !== true || step.started !== true) return
  const { outcome, status } = step
  if (status === 'settled' && step.ignoredSettlement === false && outcome.kind === 'error' &&
      outcome.error?.code === PTC_WAIT_INTERRUPTED) return 'TOOL_WAIT_INTERRUPTED'
  if (record.status === 'cancelled' && outer.errorCode === 'PTC_RUN_CANCELLED' &&
      ((status === 'abandoned' && outcome.kind === 'abandoned' && outcome.dispatched === true) ||
       (status === 'settled' && outcome.kind === 'cancelled'))) return 'TEAMMATE_ABORTED'
}

// Program output and inspected values are model-controlled. Only the host's
// ordered call receipts, matched to the original program, establish effects.
// These views are for inspection. They are never appended as native facts.
export function programReceipts(call, result) {
  if (call?.name !== 'run_code' || call.id !== result?.callId) return
  let record, code
  try {
    record = JSON.parse(result.content)
    code = JSON.parse(call.argumentsJson).code
  } catch { return }
  if (record?.type !== 'ptc/run' || record.version !== 1 || typeof record.runId !== 'string' ||
      !Array.isArray(record.calls) || typeof code !== 'string' || Buffer.byteLength(code) !== record.scriptBytes ||
      'sha256:' + createHash('sha256').update(code).digest('hex') !== record.scriptDigest) return
  const ids = new Set()
  const items = []
  for (const [i, step] of record.calls.entries()) {
    if (typeof step?.callId !== 'string' || !step.callId || ids.has(step.callId) ||
        typeof step.tool !== 'string' || step.tool === 'run_code' || !step.outcome?.kind) return
    ids.add(step.callId)
    const success = step.outcome.kind === 'success'
    if (success && (step.errorCode || step.outcomeUnknown || step.notStarted ||
        step.status !== 'settled' || step.dispatched !== true ||
        step.handlerInvoked !== true || step.started !== true || step.ignoredSettlement !== false)) return
    const callId = 'ptc:' + record.runId + ':' + step.callId
    const value = step.outcome.value
    const content = success ? typeof value === 'string' ? value : JSON.stringify(value) : step.outcome.kind
    if (typeof content !== 'string') return
    const waitCode = !success && waitFailure(record, step, result)
    const failure = !success && (waitCode ? { errorCode: waitCode } : programFailure(step, result))
    items.push({
      index: i + 1,
      effect: step.effect,
      call: { id: callId, name: step.tool, argumentsJson: JSON.stringify(step.args) },
      result: {
        type: 'tool/result', inputId: result.inputId, start: result.start,
        request: result.request, callId, content,
        ...failure,
      },
    })
  }
  return items
}
