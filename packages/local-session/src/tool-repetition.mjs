import { createRepeatToolGuard } from '@ih-neo/repeat-tool-guard'
import { readToolContext } from '@ih-neo/contracts'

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
  }
}
export function committedRepeatNotice(f) {
  if (f?.type === 'tool/result')
    return readRepeatNotice(readToolContext(f.modelContext)?.toolNotice, f.request)
}
export function localToolBatchPolicy(automatic) {
  const guard = createRepeatToolGuard({
    mode: automatic ? 'pause' : 'remind',
    restartOnSuccess: ['read_job', 'ask_user_questions'],
  })
  return {
    reset: () => guard.reset(),
    prepare(batch) {
      const planned = guard.prepare(batch),
        n = planned.notice
      if (!n) return { commit: planned.commit }
      const message =
        n.level === 'pause'
          ? 'The same read-only tool batch returned the same results five consecutive times. This goal round will stop before another model request unless operator steering intervenes.'
          : 'The last ' +
            n.count +
            ' completed batches called the same tools with the same arguments and returned the same content. Check the existing receipts before acting again. Choose a different approach, wait for an owned job event, or finish with what the evidence supports.' +
            (n.readOnly && automatic
              ? ' Further identical read-only results can stop this goal round.'
              : '') +
            (!n.readOnly
              ? ' Matching output does not prove a write or other effect was harmless to repeat.'
              : '')
      return {
        commit: planned.commit,
        notice: JSON.stringify({ ...n, message }),
        ...(n.level === 'pause' && { stopCode: 'TOOL_REPEAT_NO_PROGRESS' }),
      }
    },
  }
}
