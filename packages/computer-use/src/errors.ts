/** Errors raised by the computer-use core before any provider call is made. */
export type CuaErrorCode =
  | 'APP_ACCESS_DENIED'
  | 'APP_APPROVAL_UNAVAILABLE'
  | 'APP_APPROVAL_DISMISSED'
  | 'SYSTEM_INPUT_DISABLED'
  | 'SYSTEM_INPUT_UNAVAILABLE'
  | 'SYSTEM_INPUT_DENIED'
  | 'SESSION_LOCKED'
  | 'UNSUPPORTED_METHOD'
  | 'KEYBOARD_UNSUPPORTED'
  | 'STALE_SNAPSHOT'
  | 'SCREENSHOT_REQUIRED'
  | 'WINDOW_CHANGED'
  | 'OBSERVATION_REQUIRED'
  | 'MAX_HOLD_EXCEEDED'
  | 'INVALID_ARGUMENT'
  | 'USER_ACTIVE'
  | 'INPUT_GAP_TIMEOUT'
  | 'DESKTOP_QUEUE_TIMEOUT'

/** Refusals this package makes on its own. The host maps them to its own tool errors. */
export class CuaError extends Error {
  readonly code: CuaErrorCode

  constructor(code: CuaErrorCode, message: string) {
    super(message)
    this.name = 'CuaError'
    this.code = code
  }
}

/** An error reported by the host's native provider. The code is provider-owned. */
export class NativeError extends Error {
  readonly code: string

  constructor(code: string, message?: string) {
    super(message === undefined ? code : code + ': ' + message)
    this.name = 'NativeError'
    this.code = code
  }
}
