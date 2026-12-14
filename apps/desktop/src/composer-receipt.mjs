import { sameImages } from '@ih-neo/core'
import { sameSelection } from './model-choice.mjs'
import { freshDraft } from './composer-delivery.mjs'

// Only explicit refusals raised before admission may return to the editor automatically.
// Transport errors, conflicting IDs and missing observations leave the attempt intact.
const refused = {
  submit: new Set([
    'MODEL_NOT_CONFIGURED',
    'MODEL_CHOICE_UNAVAILABLE',
    'REASONING_EFFORT_UNAVAILABLE',
    'IMAGE_INPUT_UNSUPPORTED',
    'IMAGE_DATA_REQUIRED',
    'IMAGE_ATTACHMENT_CHANGED',
    'VIDEO_ROUTE_UNAVAILABLE',
    'VIDEO_SOURCE_MISSING',
    'VIDEO_TURN_BUSY',
    'PROPOSAL_PERMISSION_REQUIRED',
    'INVALID_SESSION_MODE',
    'FULL_ACCESS_UNAVAILABLE',
    'INVALID_APPROVAL_POLICY',
    'INVALID_INPUT',
  ]),
  aside: new Set([
    'ASIDE_NO_ACTIVE_TURN',
    'JOURNAL_ASIDE_UNAVAILABLE',
    'ASIDE_MODEL_NOT_READY',
    'INVALID_ASIDE',
  ]),
  steer: new Set(['STEER_TARGET_CLOSED', 'JOURNAL_STEERING_UNAVAILABLE', 'INVALID_STEER']),
}
export function returnedDraft(kind, pending, result) {
  if (result?.ok !== false || !refused[kind]?.has(result.error?.code)) return
  const ready = freshDraft(pending)
  // A definitively refused live video belongs only to the file in this
  // window. Reattaching uses the file's UUID. Plain text gets a new id.
  if (kind === 'submit' && pending.inputId?.startsWith('video:')) return ready
  return kind === 'submit' ? { ...ready, retryInputId: pending.inputId } : ready
}

export function restoreForEditing(attempt, birth, observation) {
  const next = freshDraft(attempt)
  // A first-ever submission predates the session's birth. Its original ID
  // still protects a delayed admission, even if the user reopened meanwhile.
  if ((attempt.attemptBirth && attempt.attemptBirth !== birth) || observation === 'mismatch') return next
  if (attempt.inputId) next.retryInputId = attempt.inputId
  if (attempt.steerId) next.retrySteerId = attempt.steerId
  if (attempt.asideId) next.retryAsideId = attempt.asideId
  if (attempt.ifStartedAt) next.ifStartedAt = attempt.ifStartedAt
  if (birth) next.attemptBirth = birth
  return next
}

export function admissionMatches(draft, receipt) {
  if (!receipt || receipt.text !== draft.text) return false
  if (draft.inputId)
    return (
      receipt.inputId === draft.inputId &&
      (receipt.approval ?? 'scoped') === (draft.approval ?? 'scoped') &&
      sameImages(receipt.images, draft.images) &&
      (!draft.selection || sameSelection(draft.selection, receipt.selection ?? receipt.binding))
    )
  const key = draft.steerId ? 'steerId' : 'asideId'
  return Boolean(
    draft[key] &&
      draft[key] === receipt[key] &&
      receipt.inputId &&
      Number.isSafeInteger(receipt.start) &&
      (draft.ifStartedAt === undefined || draft.ifStartedAt === receipt.start),
  )
}

export const recoveryMessage = {
  'no-admission-observed': '暫時未找到受理紀錄。可以稍後再核對，請勿重複送出。',
  mismatch: '收據與這筆嘗試的內容不符。原文已保留。',
  unknown: '未取得足夠的受理紀錄。原文已保留，沒有重新送出。',
  unbound: '還沒有原會話識別，請重新讀取會話核對收據。',
}
