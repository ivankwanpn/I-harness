import { CuaError } from '@ih-neo/computer-use'

/** Fixed, host-owned messages. Raw provider or exception text is never included. */
export const HOST_ERROR_MESSAGES = Object.freeze({
  PROVIDER_UNAVAILABLE: 'No computer-use provider is attached to this host.',
  CUA_PROVIDER_ERROR: 'The computer-use provider could not complete the request before dispatch.',
  CUA_CANCELLED: 'The computer-use operation was cancelled before it began; no action was dispatched.',
  CUA_SESSION_CLOSED: 'This computer-use session is closed.',
  CUA_HOST_DISPOSED: 'This computer-use host is disposed or disposing.',
  CUA_SESSION_ALREADY_OPEN: 'A computer-use session with this session id is already open.',
  CUA_INVALID_HANDLE: 'The application or window handle is not valid for this session.',
  CUA_SCOPE_UNAVAILABLE: 'The tool package could not derive a valid consent scope for this session.',
  CUA_PACKAGE_DISPOSED: 'This computer-use tool package mount is no longer active.',
  CUA_UNKNOWN_TOOL: 'The requested computer-use tool is not available.',
  CUA_INVALID_CONTEXT: 'The computer-use tool call did not include a valid session context.',
  CUA_DISPOSE_FAILED: 'The computer-use host could not finish disposing its provider.',
  INPUT_RELEASE_FAILED:
    'The computer-use host could not confirm that native input was released during disposal; keys or mouse buttons may remain pressed. Check the desktop before continuing.',
  TOOL_EXECUTION_OUTCOME_UNKNOWN:
    'The computer-use action was dispatched, but its outcome could not be confirmed. Observe the desktop state before continuing.',
  SESSION_LOCKED:
    'The desktop session is locked or its lock state could not be confirmed. Ask the operator to unlock it before continuing.',
  INVALID_ARGUMENT: 'The computer-use request arguments are invalid.',
  INPUT_GAP_TIMEOUT:
    'The input gate could not confirm a safe quiet desktop before dispatch; the action was not dispatched.',
  USER_ACTIVE: 'Recent operator input was detected; the action was not dispatched.',
  DESKTOP_QUEUE_TIMEOUT: 'The desktop queue was not available in time; the action was not dispatched.',
  APP_ACCESS_DENIED: 'The operator or a saved decision denied access to the application.',
  APP_APPROVAL_UNAVAILABLE: 'Application access approval is unavailable for this request.',
  APP_APPROVAL_DISMISSED: 'The application access request was dismissed.',
  SYSTEM_INPUT_DISABLED: 'System mouse and keyboard input is disabled for this host.',
  SYSTEM_INPUT_UNAVAILABLE: 'This provider does not support system mouse and keyboard input.',
  SYSTEM_INPUT_DENIED: 'The operator did not allow system mouse and keyboard input for this session.',
  UNSUPPORTED_METHOD: 'The provider does not support this computer-use operation.',
  KEYBOARD_UNSUPPORTED: 'The provider does not support keyboard input.',
  STALE_SNAPSHOT: 'The element is not part of the latest accessibility observation; observe the window again.',
  SCREENSHOT_REQUIRED: 'Take a screenshot before using absolute coordinates.',
  WINDOW_CHANGED: 'The window size changed after the last observation; observe the window again.',
  OBSERVATION_REQUIRED: 'Observe the window before using relative coordinates.',
  MAX_HOLD_EXCEEDED: 'The click hold duration exceeds the configured maximum.',
} as const)

export type ComputerUseHostErrorCode = keyof typeof HOST_ERROR_MESSAGES

/** Sanitized error surfaced by the host boundary. It never carries a raw cause. */
export class ComputerUseHostError extends Error {
  readonly code: ComputerUseHostErrorCode
  readonly outcomeUnknown: boolean

  constructor(code: ComputerUseHostErrorCode) {
    super(HOST_ERROR_MESSAGES[code])
    this.name = 'ComputerUseHostError'
    this.code = code
    this.outcomeUnknown = code === 'TOOL_EXECUTION_OUTCOME_UNKNOWN'
  }
}

/** Alias for callers that prefer the shorter name. */
export { ComputerUseHostError as CuaHostError }

const CORE_REFUSALS = new Set<string>([
  'APP_ACCESS_DENIED',
  'APP_APPROVAL_UNAVAILABLE',
  'APP_APPROVAL_DISMISSED',
  'SYSTEM_INPUT_DISABLED',
  'SYSTEM_INPUT_UNAVAILABLE',
  'SYSTEM_INPUT_DENIED',
  'SESSION_LOCKED',
  'UNSUPPORTED_METHOD',
  'KEYBOARD_UNSUPPORTED',
  'STALE_SNAPSHOT',
  'SCREENSHOT_REQUIRED',
  'WINDOW_CHANGED',
  'OBSERVATION_REQUIRED',
  'MAX_HOLD_EXCEEDED',
  'USER_ACTIVE',
  'INPUT_GAP_TIMEOUT',
  'DESKTOP_QUEUE_TIMEOUT',
])

/**
 * Convert any thrown value into a host-owned error. Core refusals keep their
 * stable code with a host-owned message; provider text and unknown values are
 * replaced with CUA_PROVIDER_ERROR.
 */
export function sanitizeError(error: unknown): ComputerUseHostError {
  if (error instanceof ComputerUseHostError) return error
  if (error instanceof CuaError && CORE_REFUSALS.has(error.code)) {
    return new ComputerUseHostError(error.code as ComputerUseHostErrorCode)
  }
  // Core INVALID_ARGUMENT can also describe a malformed provider result.
  // Host argument validation throws ComputerUseHostError directly, so a raw
  // core INVALID_ARGUMENT is treated as a provider failure.
  return new ComputerUseHostError('CUA_PROVIDER_ERROR')
}

export function hostError(code: ComputerUseHostErrorCode): ComputerUseHostError {
  return new ComputerUseHostError(code)
}
