export type InputComponent =
  | 'system'
  | 'toolSchemas'
  | 'visibleText'
  | 'toolArguments'
  | 'toolResults'
  | 'replayedReasoning'
  | 'opaqueContinuation'
  | 'images'
  | 'otherInput'
  | 'framing'

export type InputCoverage = 'complete' | 'incomplete' | 'neutral-only' | 'unknown'

export interface InputBreakdown {
  /** The adapter's declared coverage. Check total for a verified complete sum. */
  readonly coverage: InputCoverage
  readonly components: Readonly<Partial<Record<InputComponent, number>>>
  /** Sum of known components. Absent on overflow. */
  readonly knownSubtotal?: number
  readonly missing: readonly InputComponent[]
  /** Present when coverage is complete, every component is valid, and the sum fits. */
  readonly total?: number
}

export function sanitizeInputBreakdown(raw: unknown): InputBreakdown

export interface EstimateComparison {
  readonly estimated?: number
  readonly reported?: number
  /** Estimated minus reported, present when both counts are valid. */
  readonly errorTokens?: number
  /** Signed fractional error with reported as the denominator. Absent for a zero report. */
  readonly relativeError?: number
}

export function compareEstimate(estimated?: number | null, reported?: number | null): EstimateComparison

export interface InputSnapshot {
  /** Opaque identity of the effective route, including the provider/configuration, protocol and model. */
  readonly routeKey: string
  readonly estimatorVersion: string
  /** Opaque identity of the session incarnation within the host namespace. */
  readonly sessionBirth: string
  /** Consecutive physical dispatch positions within the session birth, including retries and failures. */
  readonly sequence: number
  /** Unique physical attempt identity in the host namespace, assigned before dispatch. */
  readonly attemptId: string
  readonly breakdown: InputBreakdown
  /** Verified against the actual prepared input, independent of token counts. */
  readonly hasImages: boolean
  readonly hasOpaqueContinuation: boolean
}

export interface InputAnchor {
  readonly request: InputSnapshot
  readonly report: {
    readonly attemptId: string
    readonly outcome: 'end' | 'tools' | 'failed' | 'stopped'
    /** Exact full input count (including cached input) for this physical attempt. */
    readonly inputTokens?: number
  }
}

export interface InputContinuity {
  readonly anchorAttemptId: string
  readonly currentAttemptId: string
  /** Host-verified equality of the full input, or preservation of the full old prefix with a suffix added. */
  readonly prefix: 'identical' | 'append-only'
}

export type InputProjection =
  | {
      readonly kind: 'estimate'
      readonly estimatedInputTokens: number
      readonly deltaTokens: number
    }
  | {
      readonly kind: 'unavailable'
      readonly reason:
        | 'request-mismatch'
        | 'unusable-anchor'
        | 'unproven-prefix'
        | 'unsupported-input'
        | 'incomplete-estimate'
        | 'inconsistent-estimates'
        | 'overflow'
    }

/** An advisory estimate for the next prepared request. */
export function projectNextInput(
  current: InputSnapshot,
  anchor: InputAnchor | null | undefined,
  continuity: InputContinuity | null | undefined,
): InputProjection
