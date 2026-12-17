import {
  decideInputGap,
  normalizeInputGap,
  type CuaMethod,
  type InputActivity,
  type InputGapDecision,
  type InputGapPolicy,
  type InputGapSettings,
  type InputGateResult,
} from '@ih-neo/computer-use'
import type { ComputerUseInputGate } from './types.ts'

/** Injected timing and sampling for a quiet-input gate. No OS sampler is bundled. */
export interface QuietInputGateOptions {
  /**
   * Report the latest qualifying keyboard/pointer activity timestamps in the
   * `now()` clock. Return `{}` when no activity was seen, or `null` when the
   * sampler could not read activity. A thrown error or malformed value is
   * treated as unreadable (`null`).
   */
  readonly sample: () => InputActivity | null | Promise<InputActivity | null>
  /** Monotonic-ish clock in milliseconds. Defaults to `Date.now`. */
  readonly now?: () => number
  /** Wait for `ms`; must let `now()` advance. Defaults to `setTimeout`. */
  readonly sleep?: (ms: number) => void | Promise<void>
  /** Same input-gap policy shape as the core. Defaults to DSH's keyboard/500/2000 policy. */
  readonly policy?: 'off' | Partial<InputGapPolicy>
}

/** A host-compatible input gate plus an optional fail-closed abort check. */
export interface QuietInputGate extends ComputerUseInputGate {
  beforeInput(
    request: { readonly method: CuaMethod; readonly useSystemInput: boolean },
    options?: { readonly signal?: AbortSignal },
  ): Promise<InputGateResult>
}

function signalAborted(signal: AbortSignal | undefined): boolean {
  if (signal === undefined) return false
  try {
    return signal.aborted === true
  } catch {
    return true
  }
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms)
  })
}

/** Malformed samples become unreadable (`null`), never "no activity". */
function normalizeActivity(value: unknown): InputActivity | null {
  try {
    if (value === null) return null
    if (typeof value !== 'object' || Array.isArray(value)) return null
    const prototype = Object.getPrototypeOf(value)
    if (prototype !== Object.prototype && prototype !== null) return null
    const raw = value as Record<string, unknown>
    const activity: { keyboardAt?: number; pointerAt?: number } = {}
    for (const key of ['keyboardAt', 'pointerAt'] as const) {
      const timestamp = raw[key]
      if (timestamp === undefined) continue
      if (typeof timestamp !== 'number' || !Number.isFinite(timestamp)) return null
      activity[key] = timestamp
    }
    return activity
  } catch {
    return null
  }
}

/**
 * Build a bounded, host-compatible `beforeInput` gate from the core
 * `normalizeInputGap`/`decideInputGap` decisions. The injected sampler owns
 * reading real keyboard/mouse activity; this helper only polls it, sleeps for
 * the core-selected wait, and fails closed with `INPUT_GAP_TIMEOUT` when the
 * sample is unreadable, the clock does not advance, or the gate is aborted.
 *
 * - Quiet (or no qualifying activity for the whole wait) returns `proceed`.
 * - Activity still recent at the deadline returns `USER_ACTIVE`.
 * - Unreadable activity at the deadline returns `INPUT_GAP_TIMEOUT`.
 * - `policy: 'off'` returns `proceed` immediately.
 *
 * `beforeInput` accepts an optional second `{ signal }`; the host's normal
 * one-argument call is fully compatible. An aborted signal returns
 * `INPUT_GAP_TIMEOUT` without sampling or dispatching.
 */
export function createComputerUseInputGate(options: QuietInputGateOptions): QuietInputGate {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    throw new TypeError('Input gate options must be an object.')
  }
  const sample = options.sample
  if (typeof sample !== 'function') throw new TypeError('Input gate sample must be a function.')
  const nowOption = options.now
  if (nowOption !== undefined && typeof nowOption !== 'function') {
    throw new TypeError('Input gate now must be a function.')
  }
  const sleepOption = options.sleep
  if (sleepOption !== undefined && typeof sleepOption !== 'function') {
    throw new TypeError('Input gate sleep must be a function.')
  }
  const now = nowOption ?? (() => Date.now())
  const sleep = sleepOption ?? defaultSleep
  const policy: InputGapSettings = normalizeInputGap(options.policy)

  return {
    async beforeInput(_request, gateOptions) {
      const signal = gateOptions?.signal
      if (signalAborted(signal)) return 'INPUT_GAP_TIMEOUT'
      if (policy === 'off') return 'proceed'

      let startedAt: number
      try {
        startedAt = now()
      } catch {
        return 'INPUT_GAP_TIMEOUT'
      }
      if (typeof startedAt !== 'number' || !Number.isFinite(startedAt)) return 'INPUT_GAP_TIMEOUT'

      let previousNow: number | undefined
      for (;;) {
        if (signalAborted(signal)) return 'INPUT_GAP_TIMEOUT'
        let activity: InputActivity | null
        try {
          activity = normalizeActivity(await sample())
        } catch {
          activity = null
        }
        if (signalAborted(signal)) return 'INPUT_GAP_TIMEOUT'

        let current: number
        try {
          current = now()
        } catch {
          return 'INPUT_GAP_TIMEOUT'
        }
        if (typeof current !== 'number' || !Number.isFinite(current)) return 'INPUT_GAP_TIMEOUT'
        if (previousNow !== undefined && current <= previousNow) return 'INPUT_GAP_TIMEOUT'

        let decision: InputGapDecision
        try {
          decision = decideInputGap({ policy, startedAt, now: current, activity })
        } catch {
          return 'INPUT_GAP_TIMEOUT'
        }
        if (decision.decision === 'proceed') return 'proceed'
        if (decision.decision === 'refuse') return decision.code

        const delay = decision.until - current
        if (!Number.isFinite(delay) || delay <= 0) return 'INPUT_GAP_TIMEOUT'
        previousNow = current
        try {
          await sleep(delay)
        } catch {
          return 'INPUT_GAP_TIMEOUT'
        }
        if (signalAborted(signal)) return 'INPUT_GAP_TIMEOUT'
      }
    },
  }
}
