/**
 * Stable error surface for provider configuration.
 *
 * Conflict and validation codes intentionally match the legacy settings section
 * protocol (`settings-section-conflict` / `settings-section-validation`) so a
 * future host handoff can translate them without inspecting messages.
 */

/** A revision guard or pre-write external-edit check failed. */
export class ProviderConfigConflictError extends Error {
  readonly code = "settings-section-conflict" as const
  readonly expected: number
  readonly actual: number
  constructor(expected: number, actual: number) {
    super(`settings section changed elsewhere: expected revision ${expected}, actual ${actual}`)
    this.name = "ProviderConfigConflictError"
    this.expected = expected
    this.actual = actual
  }
}

/** A mutation was rejected before any write (schema, path or type failure). */
export class ProviderConfigValidationError extends Error {
  readonly code = "settings-section-validation" as const
  constructor(message: string) {
    super(message)
    this.name = "ProviderConfigValidationError"
  }
}

/** Strict reads refuse unreadable or non-object/corrupt settings documents. */
export class ProviderConfigReadError extends Error {
  readonly code = "provider-config-read" as const
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = "ProviderConfigReadError"
  }
}
