export interface ToolRetryIdentity {
  readonly operation: string
  readonly source: string
  readonly version: string
}

export interface ToolRetryAttempt {
  readonly identity: ToolRetryIdentity
  /** One-based number within this call. */
  readonly attempt: number
  readonly signal: AbortSignal
}

export type ToolRetryDecision =
  | {
      /** Confirmed transient failure with settled execution and no side effects. */
      readonly kind: 'transient'
      readonly retryAfterMs?: number
      readonly retryAtMs?: number
    }
  | {
      readonly kind:
        | 'terminal'
        | 'authority'
        | 'invalid-input'
        | 'stale'
        | 'dispatch-unknown'
        | 'side-effects'
        | 'provider-retry'
    }

export interface ToolRetryPolicy {
  readonly scope: 'read-only' | 'idempotent'
  readonly identity: ToolRetryIdentity
  /** Called synchronously immediately before each attempt. Undefined denies admission. */
  readonly getCurrentIdentity: () => ToolRetryIdentity | undefined
  /** Additional attempts after the initial one. Zero runs the operation at most once. */
  readonly maxRetries: number
  readonly initialDelayMs: number
  /** Maximum delay per retry. A longer supplied minimum stops retries. */
  readonly maxDelayMs: number
  readonly classify: (error: unknown, attempt: ToolRetryAttempt) => ToolRetryDecision
}

export type ToolRetrySettlement<T> = ToolRetryAttempt &
  (
    | { readonly status: 'succeeded'; readonly value: T }
    | { readonly status: 'failed'; readonly error: unknown }
  )

export interface ToolRetryOptions<T> {
  readonly operation: (attempt: ToolRetryAttempt) => T | PromiseLike<T>
  readonly signal: AbortSignal
  readonly policy: ToolRetryPolicy
  /** Epoch milliseconds. Defaults to Date.now and is used only for retryAtMs. */
  readonly now?: () => number
  /** Defaults to an abortable Node timer. Injected delays should release resources on abort. */
  readonly delay?: (ms: number, signal: AbortSignal) => void | PromiseLike<void>
  readonly onAttemptSettled?: (settlement: ToolRetrySettlement<T>) => void | PromiseLike<void>
}

interface AttemptFailure {
  readonly attempt: number
  readonly error: unknown
}

interface ToolRetryReport {
  readonly identity: ToolRetryIdentity
  readonly attempts: number
  readonly lastFailure?: AttemptFailure
  readonly observerFailure?: AttemptFailure
}

export type ToolRetryResult<T> = ToolRetryReport &
  (
    | { readonly status: 'succeeded'; readonly value: T }
    | { readonly status: 'cancelled'; readonly reason: unknown }
    | {
        readonly status: 'failed'
        readonly reason: 'operation-error' | 'observer-error' | 'identity-changed' | 'retry-delay-exceeds-limit'
      }
    | {
        readonly status: 'failed'
        readonly reason: 'control-error'
        readonly stage: 'identity' | 'classify' | 'backoff'
        readonly error: unknown
      }
  )

export function runWithToolRetry<T>(options: ToolRetryOptions<T>): Promise<ToolRetryResult<T>>
