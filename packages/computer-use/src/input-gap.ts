/**
 * Quiet-interval scheduling that the host runs before dispatching input, so a
 * computer-use action does not collide with a person who is actively using the
 * keyboard or mouse. This module only decides; the host or native helper owns
 * polling, the desktop queue and cancellation.
 */
export interface InputGapPolicy {
  readonly quietForMs: number
  readonly maxWaitMs: number
  /** Which recent user input events count as activity. */
  readonly events: 'keyboard' | 'all'
}

export type InputGapSettings = 'off' | InputGapPolicy

const DEFAULT_POLICY: InputGapPolicy = Object.freeze({ quietForMs: 500, maxWaitMs: 2000, events: 'keyboard' })

function positiveInteger(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new TypeError(name + ' must be a positive integer.')
  }
  return value
}

/**
 * Normalize an operator's input-gap configuration. Omitted fields keep DSH's
 * defaults (500 ms quiet, 2000 ms maximum wait, keyboard events), and a partial
 * override retains the other defaults.
 */
export function normalizeInputGap(value?: 'off' | Partial<InputGapPolicy>): InputGapSettings {
  if (value === 'off') return 'off'
  if (value !== undefined && (typeof value !== 'object' || value === null || Array.isArray(value))) {
    throw new TypeError('Input-gap policy must be "off" or an object.')
  }
  const events = value?.events ?? DEFAULT_POLICY.events
  if (events !== 'keyboard' && events !== 'all') {
    throw new TypeError('Input-gap events must be "keyboard" or "all".')
  }
  return Object.freeze({
    quietForMs: positiveInteger(value?.quietForMs ?? DEFAULT_POLICY.quietForMs, 'quietForMs'),
    maxWaitMs: positiveInteger(value?.maxWaitMs ?? DEFAULT_POLICY.maxWaitMs, 'maxWaitMs'),
    events,
  })
}

/** Timestamps of qualifying user input in the host's clock, or omitted when none was observed. */
export interface InputActivity {
  readonly keyboardAt?: number | undefined
  readonly pointerAt?: number | undefined
}

export type InputGapDecision =
  | { readonly decision: 'proceed' }
  | { readonly decision: 'wait'; readonly until: number }
  | { readonly decision: 'refuse'; readonly code: 'USER_ACTIVE' | 'INPUT_GAP_TIMEOUT' }

/**
 * Decide whether an action can proceed now.
 *
 * - `off` proceeds immediately.
 * - With no recent qualifying activity, the action proceeds.
 * - While qualifying activity is recent, the decision waits until the quiet
 *   interval ends or the wait budget runs out.
 * - At the deadline, recent activity is refused as `USER_ACTIVE`. If the
 *   helper could not read activity at the deadline (`activity` is `null`), the
 *   decision refuses as `INPUT_GAP_TIMEOUT`.
 */
export function decideInputGap(input: {
  readonly policy: InputGapSettings
  readonly startedAt: number
  readonly now: number
  readonly activity: InputActivity | null
}): InputGapDecision {
  if (!Number.isFinite(input.startedAt) || !Number.isFinite(input.now)) {
    throw new TypeError('startedAt and now must be finite timestamps.')
  }
  const policy = input.policy
  if (policy === 'off') return { decision: 'proceed' }
  const deadline = input.startedAt + policy.maxWaitMs
  const now = input.now
  if (input.activity === null) {
    if (now >= deadline) return { decision: 'refuse', code: 'INPUT_GAP_TIMEOUT' }
    return { decision: 'wait', until: deadline }
  }
  const keyboardAt = typeof input.activity.keyboardAt === 'number' && Number.isFinite(input.activity.keyboardAt)
    ? input.activity.keyboardAt
    : undefined
  const pointerAt = policy.events === 'all' &&
    typeof input.activity.pointerAt === 'number' &&
    Number.isFinite(input.activity.pointerAt)
    ? input.activity.pointerAt
    : undefined
  const lastInputAt = Math.max(keyboardAt ?? Number.NEGATIVE_INFINITY, pointerAt ?? Number.NEGATIVE_INFINITY)
  if (!Number.isFinite(lastInputAt)) return { decision: 'proceed' }
  const quietUntil = lastInputAt + policy.quietForMs
  if (now >= quietUntil) return { decision: 'proceed' }
  if (now >= deadline) return { decision: 'refuse', code: 'USER_ACTIVE' }
  return { decision: 'wait', until: Math.min(quietUntil, deadline) }
}
