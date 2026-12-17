/**
 * Invalid ref name or raw set value → code "credential-invalid-ref".
 * Messages never include a secret value.
 */
export class CredentialRefError extends Error {
  readonly code = "credential-invalid-ref" as const
  constructor(message: string) {
    super(message)
    this.name = "CredentialRefError"
  }
}

/**
 * A write (set/unset) on a ref already provided by the environment → code
 * "credential-rejected". Silent shadowed writes would make the user believe
 * the file value took effect; reject instead.
 */
export class CredentialShadowedError extends Error {
  readonly code = "credential-rejected" as const
  constructor(message: string) {
    super(message)
    this.name = "CredentialShadowedError"
  }
}
