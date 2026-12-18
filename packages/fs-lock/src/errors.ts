/**
 * Error types for the session ownership lease. Kept in their own module so
 * `win32.ts` and `linux.ts` can import them without loading `index.ts` at
 * runtime: index dynamically imports the platform modules, so a runtime
 * index → platform → index cycle would be circular. `index.ts` re-exports
 * these errors as part of the public surface.
 * @module @ih-neo/fs-lock/errors
 */

/** A conflicting holder owns the lease and did not release within the deadline — fail-closed. */
export class SessionLockConflictError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SessionLockConflictError"
  }
}

/** Session ownership locks are unavailable on this platform or could not bind their native lock API. */
export class SessionLockUnsupportedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "SessionLockUnsupportedError"
  }
}

/** Durable publication is unavailable on this platform or needs its native binding. */
export class DurablePublishUnsupportedError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "DurablePublishUnsupportedError"
  }
}
