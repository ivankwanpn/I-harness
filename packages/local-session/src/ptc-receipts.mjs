import { createHash } from 'node:crypto'

// This code is attached to the durable host record, never to guest output.
export const PTC_WAIT_INTERRUPTED = 'tool-wait-interrupted'

function waitFailure(record, step, outer) {
  if (step.tool !== 'wait_agent' || step.effect !== 'read' || record.registry !== true ||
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
    if (success && (step.status !== 'settled' || step.dispatched !== true ||
        step.handlerInvoked !== true || step.started !== true || step.ignoredSettlement !== false)) return
    const callId = 'ptc:' + record.runId + ':' + step.callId
    const value = step.outcome.value
    const content = success ? typeof value === 'string' ? value : JSON.stringify(value) : step.outcome.kind
    if (typeof content !== 'string') return
    items.push({
      index: i + 1,
      effect: step.effect,
      call: { id: callId, name: step.tool, argumentsJson: JSON.stringify(step.args) },
      result: {
        type: 'tool/result', inputId: result.inputId, start: result.start,
        request: result.request, callId, content,
        ...(!success && { errorCode: waitFailure(record, step, result) ?? 'PTC_CALL_UNSUCCESSFUL' }),
      },
    })
  }
  return items
}
