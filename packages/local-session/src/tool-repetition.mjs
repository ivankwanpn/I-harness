import { evidencePreview } from './repeated-evidence.mjs'
import { createRepeatToolGuard } from '@ih-neo/repeat-tool-guard'
import { readToolContext } from '@ih-neo/contracts'
import { programReceipts } from './ptc-receipts.mjs'

const plain = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const pos = (n) => Number.isSafeInteger(n) && n > 0
const names = (n) =>
  Array.isArray(n) &&
  n.length > 0 &&
  n.length <= 4 &&
  n.every((s) => typeof s === 'string' && /^[A-Za-z_][A-Za-z0-9_-]{0,63}$/.test(s))
/** Only bounded host fields leave the session, never arguments, outputs, or arbitrary model-facing text. */
export function readRepeatNotice(value, request) {
  const n = typeof value === 'string' ? readToolContext(value) : value
  if (
    !plain(n) ||
    n.kind !== 'repeat-tool' ||
    !['remind', 'pause'].includes(n.level) ||
    !pos(n.count) ||
    n.count < 2 ||
    !pos(n.request) ||
    n.request !== request ||
    !pos(n.firstRequest) ||
    n.firstRequest >= request ||
    !pos(n.batchSize) ||
    !names(n.tools) ||
    n.tools.length > n.batchSize ||
    typeof n.readOnly !== 'boolean' ||
    (n.level === 'pause' && !n.readOnly)
  )
    return
  return {
    kind: 'repeat-tool',
    level: n.level,
    count: n.count,
    firstRequest: n.firstRequest,
    request: n.request,
    batchSize: n.batchSize,
    tools: [...n.tools],
    readOnly: n.readOnly,
    ...(n.evidence === true && n.level === 'remind' && n.readOnly && { evidence: true }),
  }
}
export function committedRepeatNotice(f) {
  if (f?.type === 'tool/result')
    return readRepeatNotice(readToolContext(f.modelContext)?.toolNotice, f.request)
}

const restartOnSuccess = ['read_job', 'ask_user_questions']

function activeWait(call, result) {
  if (call.name !== 'wait_agent') return false
  try {
    const { timeoutMs } = JSON.parse(call.argumentsJson)
    const value = JSON.parse(result.content)
    return (timeoutMs === undefined || pos(timeoutMs)) && value.timedOut === true &&
      Array.isArray(value.messages) && !value.messages.length && Array.isArray(value.agents) &&
      value.agents.some(a => a?.status === 'running' && !a.isRoot && !a.blocked &&
        typeof a.activeTurnId === 'string' && a.activeTurnId.length > 0)
  } catch { return false }
}

function repeatSample(sample) {
  if (!sample || sample.errorCode || sample.outcomeUnknown || sample.effect !== 'read') return sample
  if (activeWait(sample, sample)) return
  if (sample.name !== 'run_code') return sample
  // Core already paired this call and result into one sample. The registry
  // entry computes locally even when its nested calls change the workspace.
  const steps = programReceipts(sample, sample)
  if (!steps?.length || steps.some(s => s.effect !== 'read' || s.result.errorCode)) return sample
  const run = JSON.parse(sample.content)
  if (run.registry !== true || run.status !== 'completed' || run.partial !== false || run.recording || run.outcomeUnknown)
    return sample
  if (steps.some(s => restartOnSuccess.includes(s.call.name) || activeWait(s.call, s.result))) return
  // Compare the full evidence, including uninspected reads. Only the new
  // host execution ID varies independently of the program and its results.
  delete run.runId
  return { ...sample, content: JSON.stringify(run) }
}

export function localToolBatchPolicy(automatic) {
  const guard = createRepeatToolGuard({
    mode: automatic ? 'pause' : 'remind',
    restartOnSuccess,
  })
  let evidence
  return {
    reset() { guard.reset(); evidence = undefined },
    prepare(batch) {
      const results = batch.results.map(repeatSample)
      // A committed empty sample clears the streak. A discarded preview
      // must leave it intact, just like a normal batch.
      const planned = guard.prepare({ ...batch, results: results.every(Boolean) ? results : [] })
      const preview = evidencePreview(evidence, batch)
      const commit = () => {
        if (!planned.commit()) return false
        evidence = preview.next
        return true
      }
      if (!planned.notice) return preview.notice ? { commit, notice: JSON.stringify(preview.notice) } : { commit }
      const advisory = results.some((r, i) => r !== batch.results[i])
      const n = advisory ? { ...planned.notice, level: 'remind' } : planned.notice
      const message =
        n.level === 'pause'
          ? 'The same read-only tool batch returned the same results five consecutive times. This goal round will stop before another model request unless operator steering intervenes.'
          : 'The last ' +
            n.count +
            ' completed batches called the same tools with the same arguments and returned the same content. Check the existing receipts before acting again. Choose a different approach, wait for an owned job event, or finish with what the evidence supports.' +
            (n.readOnly && automatic && !advisory
              ? ' Further identical read-only results can stop this goal round.'
              : '') +
            (!n.readOnly
              ? ' Matching output does not prove a write or other effect was harmless to repeat.'
              : '')
      return {
        commit,
        notice: JSON.stringify({ ...n, message }),
        ...(n.level === 'pause' && { stopCode: 'TOOL_REPEAT_NO_PROGRESS' }),
      }
    },
  }
}
