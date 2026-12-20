import type { ToolContext, ToolEffect } from '@ih-neo/contracts'
import type { ToolConcurrencyClassifier } from '@ih-neo/contracts'

/** Captured trusted registration metadata. Never read call arguments or model output as authority. */
export interface ConcurrencyRegistration {
  readonly alwaysSafe?: true
  /** Exact affirmative classification; absent, malformed, non-true or throwing results are exclusive. */
  mayOverlap(args: Readonly<Record<string, unknown>>, context: ToolContext): boolean
}

const NEVER: ConcurrencyRegistration = Object.freeze({ mayOverlap: () => false })

export function captureConcurrencySafety(
  tool: { readonly concurrencySafe?: unknown } | undefined,
): ConcurrencyRegistration {
  let raw: unknown
  try {
    raw = tool?.concurrencySafe
  } catch {
    return NEVER
  }
  if (raw === true) return Object.freeze({ alwaysSafe: true, mayOverlap: () => true })
  if (typeof raw !== 'function') return NEVER
  const classify = raw as ToolConcurrencyClassifier
  return Object.freeze({
    mayOverlap(args: Readonly<Record<string, unknown>>, context: ToolContext) {
      try {
        // Host classifiers observe a detached shallow copy and cannot mutate the executed arguments.
        return classify(Object.freeze({ ...args }), context) === true
      } catch {
        return false
      }
    },
  })
}

export interface OverlapEligibility {
  readonly effect: ToolEffect
  readonly confirmEachCall: boolean
  readonly requiredApprovalPolicy: unknown
  readonly deferred: boolean
  readonly approvalRequired: boolean
  readonly approvalUnchanged: boolean
  readonly registration: ConcurrencyRegistration
  readonly args: Readonly<Record<string, unknown>>
  readonly context: ToolContext
}

/** All conditions are mandatory. A read effect or a true classifier alone never grants overlap. */
export function mayOverlapTool(input: OverlapEligibility): boolean {
  if (
    input.effect !== 'read' ||
    input.confirmEachCall !== false ||
    input.requiredApprovalPolicy !== undefined ||
    input.deferred !== false ||
    input.approvalRequired !== false ||
    input.approvalUnchanged !== true
  )
    return false
  return input.registration.mayOverlap(input.args, input.context) === true
}

/** Keeps out-of-order body settlements in memory until the model-order head can be committed. */
export class OrderedSettlements<T> {
  private readonly ready = new Map<number, T>()
  private head = 0
  get nextIndex(): number {
    return this.head
  }
  get size(): number {
    return this.ready.size
  }
  set(index: number, value: T): void {
    if (!Number.isSafeInteger(index) || index < this.head || this.ready.has(index))
      throw Error('Settlement index is already committed or pending')
    this.ready.set(index, value)
  }
  peek(): T | undefined {
    return this.ready.get(this.head)
  }
  take(): T | undefined {
    const value = this.ready.get(this.head)
    if (value !== undefined) {
      this.ready.delete(this.head++)
    }
    return value
  }
}
