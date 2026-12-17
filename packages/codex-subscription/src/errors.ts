/** Fixed, value-free error messages. Upstream bodies and token values are never interpolated. */
export const TEMPORARY = "OpenAI management is temporarily unavailable. Try again."
export const STORE_READ_FAILED = "OpenAI management credential store could not be read"
export const STORE_WRITE_FAILED = "OpenAI management credential store could not be saved"
export const LOCK_FAILED = "OpenAI management credential store is busy. Try again."
export const SIGN_IN_AGAIN = "Sign in to OpenAI management again"
export const SIGN_IN_REQUIRED = "Connect an OpenAI management account first"
export const ACCOUNT_MISMATCH = "OpenAI management account did not match"
export const SERVICE_CLOSED = "OpenAI management service is closed"
export const SIGN_IN_PENDING = "OpenAI management sign-in is already pending"
export const SIGN_IN_CANCELLED = "OpenAI device sign-in was cancelled"
export const SIGN_IN_FAILED = "OpenAI device sign-in failed"
export const SIGN_IN_EXPIRED = "OpenAI device sign-in expired. Please try again."
export const SIGN_IN_GENERIC_FAILED = "OpenAI management sign-in failed. Please try again."
export const SIGN_IN_SAVE_FAILED = "OpenAI management sign-in could not be saved."
export const CLIENT_REJECTED =
  "OpenAI management client configuration was rejected. Check the registered client configuration."
export const SIGN_OUT_UNCONFIRMED = "Signed out locally. Remote revocation was not confirmed."

/** Public safe error type. Messages are fixed strings and never include credentials or upstream bodies. */
export class CodexSubscriptionError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "CodexSubscriptionError"
  }
}

/** @internal */
export const fail = (message: string): CodexSubscriptionError => new CodexSubscriptionError(message)
