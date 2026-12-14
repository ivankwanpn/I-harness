export interface ToolCallOptions {
  readonly signal?: AbortSignal
  /** An optional duration in milliseconds, from 1 to 2,147,483,647 inclusive. */
  readonly timeoutMs?: number
}

/** Validate a duration against Node's timer range without starting a timer. */
export function isToolDeadlineMs(value: unknown): value is number

export class ToolDeadlineError extends Error {
  readonly name: 'ToolDeadlineError'
  readonly code: 'TOOL_TIMEOUT'
  readonly timeoutMs: number
  constructor(timeoutMs: number)
}

export type ToolCallOutcome<T> =
  | Readonly<{ kind: 'completed'; value: T }>
  | Readonly<{ kind: 'failed'; error: unknown }>
  | Readonly<{ kind: 'cancelled'; reason: unknown }>
  | Readonly<{ kind: 'timed-out'; error: ToolDeadlineError }>

/** Settlement of the local producer callback. External cleanup requires producer-specific evidence. */
export type ToolCallSettlement = 'fulfilled' | 'rejected' | 'not-started'

export interface ToolCall<T> {
  /** The first observed producer outcome, parent cancellation, or configured deadline. */
  readonly outcome: Promise<ToolCallOutcome<T>>
  /** Resolves when the producer settles, or when a pre-aborted call is skipped. Carries no payload. */
  readonly settlement: Promise<ToolCallSettlement>
}

export function startToolCall<T>(
  run: (signal: AbortSignal) => T | PromiseLike<T>,
  options?: ToolCallOptions,
): ToolCall<T>
