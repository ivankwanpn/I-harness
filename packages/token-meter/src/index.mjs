/** @import { InputComponent, InputProjection } from './index.d.mts' */

/** @type {readonly InputComponent[]} */
const names = [
  'system',
  'toolSchemas',
  'visibleText',
  'toolArguments',
  'toolResults',
  'replayedReasoning',
  'opaqueContinuation',
  'images',
  'otherInput',
  'framing',
]

/**
 * Read explicit data without invoking a getter or looking up an inherited field.
 * @param {unknown} source
 * @param {string} key
 * @returns {unknown}
 */
function own(source, key) {
  if (source === null || typeof source !== 'object') return undefined
  try {
    if (Array.isArray(source)) return undefined
    const field = Object.getOwnPropertyDescriptor(source, key)
    return field && Object.hasOwn(field, 'value') ? field.value : undefined
  } catch {
    return undefined
  }
}

/** @param {unknown} value */
function count(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value + 0 : undefined
}

/**
 * @param {number} left
 * @param {number} right
 */
function add(left, right) {
  return right <= Number.MAX_SAFE_INTEGER - left ? left + right : undefined
}

/** @param {(name: InputComponent) => unknown} read */
function summarize(read) {
  /** @type {Partial<Record<InputComponent, number>>} */
  const components = {}
  /** @type {InputComponent[]} */
  const missing = []
  /** @type {number | undefined} */
  let knownSubtotal = 0
  for (const name of names) {
    const tokens = count(read(name))
    if (tokens === undefined) {
      missing.push(name)
      continue
    }
    components[name] = tokens
    if (knownSubtotal !== undefined) knownSubtotal = add(knownSubtotal, tokens)
  }
  return { components, missing, knownSubtotal }
}

/** @type {typeof import('./index.d.mts').sanitizeInputBreakdown} */
export function sanitizeInputBreakdown(raw) {
  const declared = own(raw, 'coverage')
  const coverage =
    declared === 'complete' || declared === 'incomplete' || declared === 'neutral-only' ? declared : 'unknown'
  const native = own(raw, 'components')
  const { components, missing, knownSubtotal } = summarize((name) =>
    own(own(native, name), 'heuristicTokens'),
  )

  return {
    coverage,
    components,
    missing,
    ...(knownSubtotal !== undefined && { knownSubtotal }),
    ...(coverage === 'complete' &&
      missing.length === 0 &&
      knownSubtotal !== undefined && { total: knownSubtotal }),
  }
}

/** @type {typeof import('./index.d.mts').compareEstimate} */
export function compareEstimate(estimated, reported) {
  const estimate = count(estimated)
  const report = count(reported)
  const errorTokens = estimate !== undefined && report !== undefined ? estimate - report : undefined
  return {
    ...(estimate !== undefined && { estimated: estimate }),
    ...(report !== undefined && { reported: report }),
    ...(errorTokens !== undefined && { errorTokens }),
    ...(errorTokens !== undefined &&
      report !== undefined &&
      report > 0 && { relativeError: errorTokens / report }),
  }
}

/**
 * @param {unknown} value
 * @param {unknown} expected
 */
function sameIdentity(value, expected) {
  return typeof value === 'string' && value.trim().length > 0 && value === expected
}

/** @param {unknown} breakdown */
function completeEstimate(breakdown) {
  if (own(breakdown, 'coverage') !== 'complete') return undefined
  const input = own(breakdown, 'components')
  const { components, missing, knownSubtotal } = summarize((name) => own(input, name))
  if (missing.length || knownSubtotal === undefined || knownSubtotal !== own(breakdown, 'total'))
    return undefined
  return { components, total: knownSubtotal }
}

/** @param {Extract<InputProjection, { kind: 'unavailable' }>['reason']} reason */
function unavailable(reason) {
  return /** @type {const} */ ({ kind: 'unavailable', reason })
}

/** @type {typeof import('./index.d.mts').projectNextInput} */
export function projectNextInput(current, anchor, continuity) {
  const previous = own(anchor, 'request')
  const currentId = own(current, 'attemptId')
  const previousId = own(previous, 'attemptId')
  const currentSeq = count(own(current, 'sequence'))
  const previousSeq = count(own(previous, 'sequence'))
  if (
    !sameIdentity(own(current, 'sessionBirth'), own(previous, 'sessionBirth')) ||
    !sameIdentity(own(current, 'routeKey'), own(previous, 'routeKey')) ||
    !sameIdentity(own(current, 'estimatorVersion'), own(previous, 'estimatorVersion')) ||
    currentSeq === undefined ||
    previousSeq === undefined ||
    currentSeq - previousSeq !== 1 ||
    currentId === previousId
  )
    return unavailable('request-mismatch')

  const report = own(anchor, 'report')
  const reported = count(own(report, 'inputTokens'))
  const outcome = own(report, 'outcome')
  if (
    reported === undefined ||
    (outcome !== 'end' && outcome !== 'tools') ||
    !sameIdentity(previousId, own(report, 'attemptId'))
  )
    return unavailable('unusable-anchor')

  const prefix = own(continuity, 'prefix')
  if (
    (prefix !== 'identical' && prefix !== 'append-only') ||
    !sameIdentity(currentId, own(continuity, 'currentAttemptId')) ||
    !sameIdentity(previousId, own(continuity, 'anchorAttemptId'))
  )
    return unavailable('unproven-prefix')

  const before = completeEstimate(own(previous, 'breakdown'))
  const after = completeEstimate(own(current, 'breakdown'))
  if (!before || !after) return unavailable('incomplete-estimate')

  for (const request of [previous, current]) {
    if (own(request, 'hasImages') !== false || own(request, 'hasOpaqueContinuation') !== false) {
      return unavailable('unsupported-input')
    }
  }
  if (
    before.components.images !== 0 ||
    before.components.opaqueContinuation !== 0 ||
    after.components.images !== 0 ||
    after.components.opaqueContinuation !== 0
  )
    return unavailable('unsupported-input')

  for (const name of names) {
    const oldCount = before.components[name]
    const newCount = after.components[name]
    if (
      oldCount === undefined ||
      newCount === undefined ||
      newCount < oldCount ||
      (prefix === 'identical' && newCount !== oldCount)
    )
      return unavailable('inconsistent-estimates')
  }

  const deltaTokens = after.total - before.total
  const estimatedInputTokens = add(reported, deltaTokens)
  return estimatedInputTokens === undefined
    ? unavailable('overflow')
    : { kind: 'estimate', estimatedInputTokens, deltaTokens }
}
