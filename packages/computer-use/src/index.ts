export { CuaError, NativeError } from './errors.ts'
export { AX_STATES, isAxState, normalizeAxStates, type AxState } from './ax-state.ts'
export type { CuaErrorCode } from './errors.ts'

export { createComputerUseRegistry } from './registry.ts'
export type { ComputerUseRegistry } from './registry.ts'

export { ConsentStore, createConsentPort } from './consent.ts'
export type {
  Authorization,
  ConsentAnswer,
  ConsentDecision,
  ConsentScope,
  ConsentSnapshot,
  ConsentStoreOptions,
  CuaConsent,
  SavedDecision,
  SessionDecision,
} from './consent.ts'

export {
  ALWAYS_SYSTEM_INPUT_METHODS,
  KEYBOARD_METHODS,
  SYSTEM_INPUT_METHODS,
  assertMethod,
  disruptionLevel,
  isSystemInputMethod,
  normalizeModifiers,
  systemInputAvailable,
} from './policy.ts'
export type { SystemInputPolicy } from './policy.ts'

export { decideInputGap, normalizeInputGap } from './input-gap.ts'
export type { InputActivity, InputGapDecision, InputGapPolicy, InputGapSettings } from './input-gap.ts'

export { resolveWindowPoint } from './coordinates.ts'
export type { PointRequest, ScreenshotFrame, WindowGeometryState, WindowPoint } from './coordinates.ts'

export { createCua } from './facade.ts'
export type {
  ClickOptions,
  Cua,
  CuaApp,
  CuaHost,
  CuaPolicy,
  CuaState,
  CuaWindow,
  DragOptions,
  InputGateResult,
  InputOptions,
  SystemInputAnswer,
} from './facade.ts'

export type {
  ActionResult,
  ApplicationSelector,
  AxNode,
  AxReadOptions,
  AxSnapshot,
  CuaAppInfo,
  CuaCapabilities,
  CuaMethod,
  CuaScreenshot,
  CuaWindowInfo,
  JsonValue,
  KeyboardScope,
  Modifier,
  MouseButton,
  NativeCall,
  NativeCuaPort,
  PermissionAttributes,
  Point,
  ResolvedTarget,
  WindowSize,
  WindowTarget,
} from './types.ts'
