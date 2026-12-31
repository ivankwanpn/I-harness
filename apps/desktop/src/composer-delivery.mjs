import { sameImages, sameReferences } from '@ih-neo/core'
import { sameSelection } from './model-choice.mjs'

// Only explicit intent to queue, steer or ask aside stays with the in-memory
// composer text. The busy-Enter preference is a live default.
const deliveries = ['queue', 'aside', 'steer']

// Only explicit refusals raised before admission give up the attempt identity.
// Transport errors and unknown codes keep it so a retry cannot send twice.
// DRAFT_SESSION_CHANGED is raised before admission when the log generation no
// longer matches; the renderer releases that attempt and keeps the text for edit.
const refused = {
  submit: new Set([
    'INVALID_INPUT_REFERENCE',
    'DRAFT_SESSION_CHANGED',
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
    'DRAFT_SESSION_CHANGED',
    'ASIDE_NO_ACTIVE_TURN',
    'JOURNAL_ASIDE_UNAVAILABLE',
    'ASIDE_MODEL_NOT_READY',
    'INVALID_ASIDE',
    'ASIDE_THREAD_UNKNOWN',
    'ASIDE_THREAD_BUSY',
    'MODEL_NOT_CONFIGURED',
    'MODEL_CHOICE_UNAVAILABLE',
    'REASONING_EFFORT_UNAVAILABLE',
  ]),
  steer: new Set([
    'DRAFT_SESSION_CHANGED',
    'STEER_TARGET_CLOSED',
    'JOURNAL_STEERING_UNAVAILABLE',
    'INVALID_STEER',
    'INVALID_IMAGE_REFERENCE',
    'IMAGE_ATTACHMENT_CHANGED',
    'IMAGE_INPUT_UNSUPPORTED',
    'IMAGE_BATCH_TOO_LARGE',
    'IMAGE_DATA_REQUIRED',
    'IMAGE_VALIDATION_UNAVAILABLE',
    'JOURNAL_IMAGE_SUPPORT_REQUIRED',
  ]),
}

export function draftDelivery(draft) {
  return deliveries.includes(draft?.delivery) ? draft.delivery : undefined
}

export function editDraft(draft, text) {
  if (text === draft.text) return draft
  const delivery = draftDelivery(draft)
  return { text, ...(delivery && { delivery }), ...(draft.references?.length && { references: draft.references }) }
}

export const slashDelivery = (name) => (name === 'btw' ? 'aside' : name)

// A message copied from a previous turn or the body of /btw is already
// interpreted. Its initial slash belongs to the text, even after editing.
export function messageDraft(text, references) {
  return { text, ...(references && { references }), ...(/^\s*\//u.test(text) && { delivery: 'queue' }) }
}

// Even an image-only steer replaces the text. Whitespace counts as an edit,
// and typing then clearing while images load still invalidates the request.
export function canRestoreSteer(target, started = target) {
  const { birth, draft, ready, hasMedia, missingAttachments } = target
  return Boolean(ready && birth && birth === started.birth && draft === started.draft &&
    draft.text === '' && !draft.delivery && !draft.references?.length && !hasMedia && !missingAttachments)
}

export function resolveDelivery(draft, active, preference, hasVideo = false, imageCount = 0) {
  const known = draftDelivery(draft)
  const command = !known && /^\/(btw|steer|queue)(?:\s+([\s\S]*))?$/u.exec(draft.text)
  const explicit = command ? slashDelivery(command[1]) : known
  // An image is part of the same user message, not a request to queue.
  const steerable = active && !hasVideo && !draft.references?.length
  const kind = explicit ?? (steerable ? preference : 'queue')
  const alternate = steerable && !explicit && (draft.text.trim() || imageCount > 0) && !/^\s*\//u.test(draft.text)
    ? kind === 'queue' ? 'steer' : 'queue'
    : undefined
  const control = kind !== 'queue'
  const needsTurn = !active && (control || Boolean(command))
  const label =
    kind === 'aside'
      ? '送出旁問'
      : kind === 'steer'
        ? '引導目前回合'
        : active
          ? '加入下一回合佇列'
          : '送出訊息'
  return {
    kind,
    control,
    needsTurn,
    label,
    text: command ? (command[2] ?? '') : draft.text,
    typed: Boolean(command),
    hint: explicit,
    alternate,
  }
}

/** Whether the host refused the delivery before it could be admitted. */
export function refusedBeforeAdmission(kind, result) {
  return result?.ok === false && Boolean(refused[kind]?.has(result.error?.code))
}

/** Whether a pending attempt belongs to a different session generation than the one now shown. */
export function attemptGenerationChanged(attempt, birth) {
  const expected = attempt?.payload?.attemptBirth
  return expected !== undefined && expected !== birth
}

/** Check a delivery receipt against the exact in-memory attempt it answers. */
export function admissionMatches(attempt, receipt) {
  if (!receipt) return false
  const field = attempt.kind === 'submit' ? 'inputId' : attempt.kind === 'steer' ? 'steerId' : 'asideId'
  if (receipt[field] !== attempt.id) return false
  const { payload } = attempt
  if (receipt.text !== payload.text) return false
  if (attempt.kind === 'submit') {
    if ((receipt.approval ?? 'scoped') !== (payload.approval ?? 'scoped')) return false
    if (!sameImages(receipt.images, payload.images)) return false
    if (!sameReferences(receipt.references, payload.references)) return false
    return !payload.selection || sameSelection(payload.selection, receipt.selection ?? receipt.binding)
  }
  if (attempt.kind === 'steer' && !sameImages(receipt.images, payload.images)) return false
  if (!receipt.inputId || !Number.isSafeInteger(receipt.start)) return false
  return payload.ifStartedAt === undefined || receipt.start === payload.ifStartedAt
}
