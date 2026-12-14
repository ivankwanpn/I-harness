import { assertRetryPrefix, extendRetryUsage, readUsageReceipt } from '@ih-neo/model-usage'
import { localFailure } from './resource.mjs'

// Version 2 has exactly one invocation. A reader must understand all invocations of
// an interactive review or reject its history, including a crash between steps.
export const modelJobVersion = (origin) => (origin?.maxModelAttempts === undefined ? 2 : 8)

export function scopedReview(origin) {
  return (
    origin?.trigger === 'operator' &&
    origin.kind === 'review' &&
    origin.purpose === undefined &&
    !origin.parentCall &&
    !origin.autoTurn &&
    ['workspace', 'proposal'].includes(origin.sourceKind) &&
    Array.isArray(origin.sources) &&
    origin.sources.length > 0 &&
    Number.isSafeInteger(origin.maxModelAttempts) &&
    origin.maxModelAttempts >= 2
  )
}

const invalid = () => localFailure('JOB_USAGE_INVALID', '模型用量與工作的原始派送、步驟或路由不符。')

export function startModelStep(job, event) {
  if (!job.modelDispatch) {
    if (event.step !== undefined) throw invalid()
    return { ...job, modelDispatch: true }
  }
  const prior = job.usageReceipt
  if (
    !scopedReview(job) ||
    prior?.outcome !== 'tools' ||
    !job.usagePoint ||
    event.step !== prior.step + 1 ||
    (job.attemptsBeforeStep ?? 0) + prior.attempts.length >= job.maxModelAttempts
  )
    throw localFailure('JOB_DISPATCH_REFUSED', '這筆工作無法取得新的模型呼叫收據。')
  const { usageReceipt, usagePoint, ...next } = job
  return {
    ...next,
    earlierSteps: [...(job.earlierSteps ?? []), { receipt: usageReceipt, point: usagePoint }],
    attemptsBeforeStep: (job.attemptsBeforeStep ?? 0) + prior.attempts.length,
  }
}

// Recheck the original dispatch on write, replay and transfer. Only a terminal
// measurement may replace the accumulated, confirmed physical attempts.
export function jobMeasurement(job, event) {
  if (!job.modelDispatch || job.usageReceipt) throw invalid()
  const retry = event.type === 'model-retry'
  const receipt = retry
    ? extendRetryUsage(job.retryUsage, event.observation)
    : readUsageReceipt(event.receipt)
  if (
    receipt.sessionId !== job.sessionId ||
    receipt.inputId !== job.id ||
    receipt.start !== 1 ||
    receipt.step !== (job.earlierSteps?.length ?? 0) + 1 ||
    receipt.purpose !== job.kind ||
    receipt.profile !== job.binding.profile ||
    receipt.model !== job.binding.model ||
    receipt.protocol !== job.protocol ||
    (!retry && receipt.outcome === 'retry-pending') ||
    (scopedReview(job) && (job.attemptsBeforeStep ?? 0) + receipt.attempts.length > job.maxModelAttempts)
  )
    throw invalid()
  if (!retry && job.retryUsage) assertRetryPrefix(job.retryUsage, receipt)
  return receipt
}

export function recordModelUsage(job, event, point) {
  const receipt = jobMeasurement(job, event)
  if (event.type === 'model-retry') return { ...job, retryUsage: receipt, usagePoint: point }
  const { retryUsage, ...rest } = job
  return { ...rest, usageReceipt: receipt, usagePoint: point }
}

export function jobMeasurements(job) {
  const receipt = job.usageReceipt ?? job.retryUsage
  const past = job.earlierSteps ?? []
  return receipt ? [...past, { receipt, point: job.usagePoint }] : past
}
