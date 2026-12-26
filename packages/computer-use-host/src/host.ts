import { randomUUID } from 'node:crypto'
import {
  ConsentStore,
  KEYBOARD_METHODS,
  createCua,
  isSystemInputMethod,
  normalizeAxStates,
  type ActionResult,
  type ApplicationSelector,
  type Authorization,
  type AxNode,
  type AxReadOptions,
  type AxSnapshot,
  type ClickOptions,
  type ConsentAnswer,
  type ConsentScope,
  type Cua,
  type CuaApp,
  type CuaAppInfo,
  type CuaCapabilities,
  type CuaConsent,
  type CuaMethod,
  type CuaScreenshot,
  type CuaWindow,
  type CuaWindowInfo,
  type DragOptions,
  type InputGateResult,
  type InputOptions,
  type JsonValue,
  type KeyboardScope,
  type NativeCall,
  type NativeCuaPort,
  type PermissionAttributes,
  type SystemInputAnswer,
  type WindowSize,
} from '@ih-neo/computer-use'
import { ComputerUseHostError, sanitizeError as mapError } from './errors.ts'
import type {
  AccessibilityTreeInput,
  ClickInput,
  ComputerUseCapabilitiesReport,
  ComputerUseHost,
  ComputerUseHostOptions,
  ComputerUseInputGate,
  ComputerUseNativePort,
  ComputerUsePresenter,
  ComputerUseSession,
  DragInput,
  HostApp,
  HostSessionScope,
  HostWindowInfo,
  MouseMoveInput,
  PressKeyInput,
  ScrollInput,
  SelectTextMode,
  TypeTextInput,
} from './types.ts'
import {
  copyConsentScope,
  validateActionArguments,
  validateAccessibilityTreeInput,
  validateClickInput,
  validateDragInput,
  validateElementId,
  validateFindAppsQuery,
  validateGetAppSelector,
  validateLifecycleTokens,
  validateMouseMoveInput,
  validatePressKeyInput,
  validateScrollInput,
  validateSelectTextMode,
  validateTextValue,
  validateTypeTextInput,
  validateUiaActionName,
  validateWindowReference,
} from './validation.ts'

const REQUIRED_NATIVE_METHODS = [
  'getCapabilities',
  'listApps',
  'findApps',
  'resolveApp',
  'selectApp',
  'listWindows',
  'windowSize',
  'readAccessibility',
  'screenshot',
  'dispatch',
] as const

const ALL_CUA_METHODS: readonly CuaMethod[] = [
  'listApps',
  'findApps',
  'getApp',
  'launchApp',
  'activate',
  'show',
  'listWindows',
  'getState',
  'screenshot',
  'invoke',
  'performAction',
  'setValue',
  'selectText',
  'mouseMove',
  'click',
  'toggleMouse',
  'drag',
  'scroll',
  'typeText',
  'paste',
  'pressKey',
  'sendKeyEvent',
]
const METHOD_SET = new Set<string>(ALL_CUA_METHODS)

/** UI Automation mutations routed through the core window dispatch path. */
const UIA_MUTATION_METHODS: readonly CuaMethod[] = ['invoke', 'performAction', 'setValue', 'selectText']

/** Bound for host-issued app/window tokens held by one session. */
export const MAX_SESSION_TOKENS = 256

interface HostBrand {
  readonly providerAvailable: boolean
  readonly presenterAvailable: boolean
}

const hostBrands = new WeakMap<object, HostBrand>()

/** Internal: only hosts created by createComputerUseHost are accepted by the tool package factory. */
export function brandedHost(host: unknown): ComputerUseHost | undefined {
  if (typeof host !== 'object' || host === null) return undefined
  const brand = hostBrands.get(host)
  if (!brand || brand.providerAvailable !== true || brand.presenterAvailable !== true) return undefined
  return host as ComputerUseHost
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function safeGet(source: unknown, key: string): unknown {
  if (typeof source !== 'object' || source === null) return undefined
  try {
    return (source as Record<string, unknown>)[key]
  } catch {
    return undefined
  }
}

function isNativePort(value: unknown): value is ComputerUseNativePort {
  if (!isObject(value)) return false
  for (const method of REQUIRED_NATIVE_METHODS) {
    if (typeof safeGet(value, method) !== 'function') return false
  }
  return true
}

function isConsentStore(value: unknown): value is ConsentStore {
  if (!isObject(value)) return false
  return (
    typeof safeGet(value, 'authorize') === 'function' &&
    typeof safeGet(value, 'decide') === 'function' &&
    typeof safeGet(value, 'closeConversation') === 'function'
  )
}

function providerFailure(): never {
  throw new ComputerUseHostError('CUA_PROVIDER_ERROR')
}

/**
 * Preserve only the provider's exact, sanitized "held input could not be
 * released" code across disposal; every other dispose failure stays generic.
 * The raw error message and cause are never copied.
 */
function disposeErrorFor(error: unknown): ComputerUseHostError {
  if (typeof error === 'object' && error !== null) {
    try {
      if ((error as { code?: unknown }).code === 'INPUT_RELEASE_FAILED') {
        return new ComputerUseHostError('INPUT_RELEASE_FAILED')
      }
    } catch {
      // Fall through to the generic sanitized dispose failure.
    }
  }
  return new ComputerUseHostError('CUA_DISPOSE_FAILED')
}

function normalizeCapabilities(value: unknown): CuaCapabilities {
  try {
    if (!isObject(value)) providerFailure()
    const raw = value as Record<string, unknown>
    if (typeof raw.platform !== 'string' || raw.platform.length === 0) providerFailure()
    if (!Array.isArray(raw.methods)) providerFailure()
    const methods: CuaMethod[] = []
    for (const method of raw.methods) {
      if (typeof method !== 'string') providerFailure()
      if (METHOD_SET.has(method) && !methods.includes(method as CuaMethod)) methods.push(method as CuaMethod)
    }
    if (typeof raw.appLevelAccessibility !== 'boolean') providerFailure()
    if (typeof raw.systemInput !== 'boolean') providerFailure()
    if (!Array.isArray(raw.keyboard)) providerFailure()
    const keyboard: KeyboardScope[] = []
    for (const scope of raw.keyboard) {
      if (scope !== 'app' && scope !== 'window') providerFailure()
      if (!keyboard.includes(scope)) keyboard.push(scope)
    }
    if (typeof raw.browser !== 'boolean') providerFailure()
    if (raw.coordinateSpace !== 'screenshot-pixels') providerFailure()
    // Fail closed: only an explicit false means unlocked.
    const sessionLocked = raw.sessionLocked !== false
    return {
      platform: raw.platform,
      methods,
      appLevelAccessibility: raw.appLevelAccessibility,
      systemInput: raw.systemInput,
      keyboard,
      browser: raw.browser,
      coordinateSpace: 'screenshot-pixels',
      sessionLocked,
    }
  } catch {
    providerFailure()
  }
}

function normalizeAppInfo(value: unknown): CuaAppInfo {
  try {
    if (!isObject(value)) providerFailure()
    const raw = value as Record<string, unknown>
    if (typeof raw.id !== 'string' || raw.id.length === 0) providerFailure()
    if (typeof raw.name !== 'string' || raw.name.length === 0) providerFailure()
    if (raw.identity !== null && typeof raw.identity !== 'string') providerFailure()
    if (typeof raw.isRunning !== 'boolean') providerFailure()
    if (raw.pid !== undefined && (typeof raw.pid !== 'number' || !Number.isFinite(raw.pid))) providerFailure()
    return {
      id: raw.id,
      name: raw.name,
      identity: raw.identity,
      isRunning: raw.isRunning,
      ...(raw.pid === undefined ? {} : { pid: raw.pid }),
    }
  } catch {
    providerFailure()
  }
}

function normalizeAppList(value: unknown): CuaAppInfo[] {
  if (!Array.isArray(value)) providerFailure()
  return value.map(normalizeAppInfo)
}

function normalizeAttributes(value: unknown): PermissionAttributes | undefined {
  if (value === undefined) return undefined
  if (!isObject(value)) providerFailure()
  const raw = value as Record<string, unknown>
  const result: { aumid?: readonly string[]; executable?: readonly string[] } = {}
  if (raw.aumid !== undefined) {
    if (!Array.isArray(raw.aumid) || raw.aumid.some((item) => typeof item !== 'string')) providerFailure()
    result.aumid = [...(raw.aumid as string[])]
  }
  if (raw.executable !== undefined) {
    if (!Array.isArray(raw.executable) || raw.executable.some((item) => typeof item !== 'string')) providerFailure()
    result.executable = [...(raw.executable as string[])]
  }
  return result
}

function normalizeApplicationSelector(value: unknown): ApplicationSelector {
  if (!isObject(value)) providerFailure()
  const raw = value as Record<string, unknown>
  if (typeof raw.id !== 'string' || raw.id.length === 0) providerFailure()
  if (typeof raw.name !== 'string' || raw.name.length === 0) providerFailure()
  const attributes = normalizeAttributes(raw.attributes)
  return {
    id: raw.id,
    name: raw.name,
    ...(attributes === undefined ? {} : { attributes }),
  }
}

function normalizeWindowList(value: unknown): CuaWindowInfo[] {
  if (!Array.isArray(value)) providerFailure()
  return value.map((item) => {
    if (!isObject(item)) providerFailure()
    const raw = item as Record<string, unknown>
    if (typeof raw.windowId !== 'string' || raw.windowId.length === 0) providerFailure()
    if (raw.title !== undefined && typeof raw.title !== 'string') providerFailure()
    return {
      windowId: raw.windowId,
      ...(raw.title === undefined ? {} : { title: raw.title }),
    }
  })
}

function normalizeWindowSize(value: unknown): WindowSize {
  if (!isObject(value)) providerFailure()
  const raw = value as Record<string, unknown>
  if (
    typeof raw.width !== 'number' ||
    !Number.isFinite(raw.width) ||
    raw.width <= 0 ||
    typeof raw.height !== 'number' ||
    !Number.isFinite(raw.height) ||
    raw.height <= 0
  ) {
    providerFailure()
  }
  return { width: raw.width, height: raw.height }
}

function normalizeAxNode(value: unknown, depth: number): AxNode {
  if (depth > 256 || !isObject(value)) providerFailure()
  const raw = value as Record<string, unknown>
  if (typeof raw.id !== 'string' || typeof raw.role !== 'string' || typeof raw.name !== 'string') {
    providerFailure()
  }
  if (raw.children !== undefined && !Array.isArray(raw.children)) providerFailure()
  const states = normalizeAxStates(raw.states)
  if (raw.states != null && !states) providerFailure()
  const children =
    raw.children === undefined ? undefined : raw.children.map((child) => normalizeAxNode(child, depth + 1))
  return {
    id: raw.id,
    role: raw.role,
    name: raw.name,
    ...(states && { states }),
    ...(children === undefined ? {} : { children }),
  }
}

function normalizeSnapshot(value: unknown): AxSnapshot {
  if (!isObject(value)) providerFailure()
  const raw = value as Record<string, unknown>
  if (!Array.isArray(raw.nodes)) providerFailure()
  if (raw.hasUnreadableElements !== undefined && typeof raw.hasUnreadableElements !== 'boolean') providerFailure()
  if (raw.truncated !== undefined && typeof raw.truncated !== 'boolean') providerFailure()
  return {
    nodes: raw.nodes.map((node) => normalizeAxNode(node, 0)),
    ...(raw.hasUnreadableElements === undefined ? {} : { hasUnreadableElements: raw.hasUnreadableElements }),
    ...(raw.truncated === undefined ? {} : { truncated: raw.truncated }),
  }
}

function normalizeScreenshot(value: unknown): CuaScreenshot {
  if (!isObject(value)) providerFailure()
  const raw = value as Record<string, unknown>
  if (typeof raw.attachment !== 'string' || raw.attachment.length === 0) providerFailure()
  if (
    typeof raw.width !== 'number' ||
    !Number.isFinite(raw.width) ||
    raw.width <= 0 ||
    typeof raw.height !== 'number' ||
    !Number.isFinite(raw.height) ||
    raw.height <= 0
  ) {
    providerFailure()
  }
  return { attachment: raw.attachment, width: raw.width, height: raw.height }
}

function normalizeActionResult(value: unknown): ActionResult {
  if (!isObject(value)) providerFailure()
  const raw = value as Record<string, unknown>
  if (typeof raw.dispatched !== 'boolean') providerFailure()
  const result: {
    dispatched: boolean
    foregroundChanged?: boolean | null
    windowId?: string
    hoverRoute?: string
    systemPointerMoved?: boolean
  } = { dispatched: raw.dispatched }
  if (raw.foregroundChanged !== undefined) {
    if (raw.foregroundChanged !== null && typeof raw.foregroundChanged !== 'boolean') providerFailure()
    result.foregroundChanged = raw.foregroundChanged
  }
  if (raw.windowId !== undefined) {
    if (typeof raw.windowId !== 'string') providerFailure()
    result.windowId = raw.windowId
  }
  if (raw.hoverRoute !== undefined) {
    if (typeof raw.hoverRoute !== 'string') providerFailure()
    result.hoverRoute = raw.hoverRoute
  }
  if (raw.systemPointerMoved !== undefined) {
    if (typeof raw.systemPointerMoved !== 'boolean') providerFailure()
    result.systemPointerMoved = raw.systemPointerMoved
  }
  return result
}

function validConsentAnswer(value: unknown): ConsentAnswer | undefined {
  if (!isObject(value)) return undefined
  const raw = value as Record<string, unknown>
  const keys = Object.keys(raw)
  if (raw.decision === 'dismissed') {
    return keys.length === 1 ? { decision: 'dismissed' } : undefined
  }
  if (raw.decision === 'allow' || raw.decision === 'deny') {
    if (keys.length !== 2 || typeof raw.remember !== 'boolean') return undefined
    return { decision: raw.decision, remember: raw.remember }
  }
  return undefined
}

function copySelector(selector: ApplicationSelector): ApplicationSelector {
  const attributes = selector.attributes
  if (attributes === undefined) return { id: selector.id, name: selector.name }
  return {
    id: selector.id,
    name: selector.name,
    attributes: {
      ...(attributes.aumid === undefined ? {} : { aumid: [...attributes.aumid] }),
      ...(attributes.executable === undefined ? {} : { executable: [...attributes.executable] }),
    },
  }
}

function copyScope(scope: ConsentScope): ConsentScope {
  return {
    conversationId: scope.conversationId,
    ...(scope.rootConversationId === undefined ? {} : { rootConversationId: scope.rootConversationId }),
    ...(scope.delegated === undefined ? {} : { delegated: scope.delegated }),
  }
}

function parseHostScope(value: unknown): { sessionId: string; scope: ConsentScope } {
  try {
    if (!isObject(value)) throw new TypeError('scope')
    const raw = value as Record<string, unknown>
    if (typeof raw.sessionId !== 'string' || raw.sessionId.length === 0) throw new TypeError('sessionId')
    const scope = copyConsentScope({
      conversationId: raw.conversationId,
      ...(raw.rootConversationId === undefined ? {} : { rootConversationId: raw.rootConversationId }),
      ...(raw.delegated === undefined ? {} : { delegated: raw.delegated }),
    })
    return { sessionId: raw.sessionId, scope }
  } catch {
    throw new ComputerUseHostError('INVALID_ARGUMENT')
  }
}

function axOptions(input: AccessibilityTreeInput): AxReadOptions {
  const options: { maxElements?: number; maxDepth?: number; showDiff?: boolean } = {}
  if (input.maxElements !== undefined) options.maxElements = input.maxElements
  if (input.maxDepth !== undefined) options.maxDepth = input.maxDepth
  if (input.showDiff !== undefined) options.showDiff = input.showDiff
  return options
}

function signalAborted(signal: AbortSignal | undefined): boolean {
  if (signal === undefined) return false
  try {
    return signal.aborted === true
  } catch {
    return true
  }
}

interface SessionRecord {
  readonly session: ComputerUseSession
  readonly close: () => Promise<void>
  readonly revokeSystemInput: () => void
}

type TokenEntry =
  | { readonly kind: 'app'; readonly app: CuaApp }
  | {
      readonly kind: 'window'
      readonly appToken: string
      readonly rawWindowId: string
      readonly rawKey: string
      readonly window: CuaWindow
    }

interface QueueJob {
  state: 'queued' | 'active' | 'done'
  readonly operation: (signal: AbortSignal | undefined) => Promise<unknown>
  readonly signal: AbortSignal | undefined
  readonly resolve: (value: unknown) => void
  readonly reject: (error: unknown) => void
  cleanup?: (() => void) | undefined
  settled?: Promise<void>
}

interface DesktopWaiter {
  state: 'waiting' | 'granted' | 'cancelled'
  cleanup?: (() => void) | undefined
  readonly resolve: (release: () => void) => void
}

export function createComputerUseHost(options?: ComputerUseHostOptions): ComputerUseHost {
  if (options !== undefined && !isObject(options)) {
    throw new TypeError('Computer-use host options must be an object.')
  }
  const source = options ?? {}
  const maxClickHoldRaw = safeGet(source, 'maxClickHoldMs')
  if (
    maxClickHoldRaw !== undefined &&
    (typeof maxClickHoldRaw !== 'number' || !Number.isSafeInteger(maxClickHoldRaw) || maxClickHoldRaw < 0)
  ) {
    throw new TypeError('maxClickHoldMs must be a non-negative safe integer.')
  }
  const maxClickHoldMs = maxClickHoldRaw === undefined ? 5000 : maxClickHoldRaw
  const allowSystemRaw = safeGet(source, 'allowSystemInput')
  if (allowSystemRaw !== undefined && typeof allowSystemRaw !== 'boolean') {
    throw new TypeError('allowSystemInput must be a boolean.')
  }
  const allowSystemInput = allowSystemRaw === true

  const nativeValue = safeGet(source, 'native')
  const native: ComputerUseNativePort | undefined = isNativePort(nativeValue) ? nativeValue : undefined
  const providerAvailable = native !== undefined
  const disposeValue = native === undefined ? undefined : safeGet(native, 'dispose')
  const nativeDispose =
    typeof disposeValue === 'function' ? (disposeValue as (this: unknown) => unknown) : undefined

  const presenterValue = safeGet(source, 'presenter')
  const presenterObject = isObject(presenterValue) ? presenterValue : undefined
  const appPresenterValue = presenterObject === undefined ? undefined : safeGet(presenterObject, 'requestApplicationAccess')
  const appPresenter =
    typeof appPresenterValue === 'function'
      ? (appPresenterValue as (this: unknown, input: unknown) => Promise<unknown>)
      : undefined
  const systemPresenterValue =
    presenterObject === undefined ? undefined : safeGet(presenterObject, 'requestSystemInput')
  const systemPresenter =
    typeof systemPresenterValue === 'function'
      ? (systemPresenterValue as (this: unknown, input: unknown) => Promise<unknown>)
      : undefined
  const presenterAvailable = appPresenter !== undefined

  const storeValue = safeGet(source, 'consentStore')
  let store: ConsentStore
  if (storeValue === undefined) store = new ConsentStore()
  else if (isConsentStore(storeValue)) store = storeValue
  else throw new TypeError('consentStore must be a ConsentStore.')

  const gateValue = safeGet(source, 'inputGate')
  const gateObject = isObject(gateValue) ? gateValue : undefined
  const gateFunctionValue = gateObject === undefined ? undefined : safeGet(gateObject, 'beforeInput')
  const gateFunction =
    typeof gateFunctionValue === 'function'
      ? (gateFunctionValue as (this: unknown, request: unknown) => unknown)
      : undefined

  const consent: CuaConsent = {
    authorize(selector, scope): Authorization {
      let result: Authorization
      try {
        result = store.authorize(selector, scope)
      } catch {
        return { decision: 'unavailable' }
      }
      if (!result || typeof result !== 'object') return { decision: 'unavailable' }
      if (result.decision === 'ask') {
        return appPresenter === undefined ? { decision: 'unavailable' } : result
      }
      if (result.decision === 'allow' || result.decision === 'deny' || result.decision === 'unavailable') {
        return result
      }
      return { decision: 'unavailable' }
    },
    async ask(selector, scope): Promise<ConsentAnswer> {
      if (appPresenter === undefined || presenterObject === undefined) {
        return { decision: 'deny', remember: false }
      }
      let raw: unknown
      try {
        raw = await appPresenter.call(presenterObject, {
          selector: copySelector(selector),
          scope: copyScope(scope),
        })
      } catch {
        raw = undefined
      }
      return validConsentAnswer(raw) ?? { decision: 'deny', remember: false }
    },
    record(selector, scope, answer): void {
      const valid = validConsentAnswer(answer)
      if (valid === undefined || valid.decision === 'dismissed') return
      try {
        store.decide(selector, scope, valid.decision, valid.remember)
      } catch {
        // Fail closed: an unrecorded answer can only cause another prompt later.
      }
    },
  }

  const beforeInput = async (request: {
    readonly method: CuaMethod
    readonly useSystemInput: boolean
  }): Promise<InputGateResult> => {
    const effectiveUseSystemInput = isSystemInputMethod(request.method, request.useSystemInput)
    if (gateFunction === undefined || gateObject === undefined) return 'INPUT_GAP_TIMEOUT'
    let raw: unknown
    try {
      raw = await gateFunction.call(gateObject, {
        method: request.method,
        useSystemInput: effectiveUseSystemInput,
      })
    } catch {
      return 'INPUT_GAP_TIMEOUT'
    }
    if (
      raw === 'proceed' ||
      raw === 'USER_ACTIVE' ||
      raw === 'INPUT_GAP_TIMEOUT' ||
      raw === 'DESKTOP_QUEUE_TIMEOUT'
    ) {
      return raw
    }
    return 'INPUT_GAP_TIMEOUT'
  }

  // Host-wide FIFO turn for input actions across all sessions. Each session
  // still serializes all facade work on its own queue first; only the final
  // action (preflight, approval, gate and native dispatch) takes this turn.
  // Reads never wait here.
  const desktopWaiters: DesktopWaiter[] = []
  let desktopBusy = false

  function grantNextDesktopTurn(): void {
    if (desktopBusy) return
    while (desktopWaiters.length > 0) {
      const waiter = desktopWaiters.shift()!
      if (waiter.state !== 'waiting') continue
      waiter.state = 'granted'
      waiter.cleanup?.()
      waiter.cleanup = undefined
      desktopBusy = true
      let released = false
      waiter.resolve(() => {
        if (released) return
        released = true
        desktopBusy = false
        grantNextDesktopTurn()
      })
      return
    }
  }

  function acquireDesktopTurn(signal: AbortSignal | undefined): Promise<() => void> {
    if (signalAborted(signal)) return Promise.reject(new ComputerUseHostError('CUA_CANCELLED'))
    return new Promise<() => void>((resolve, reject) => {
      const waiter: DesktopWaiter = { state: 'waiting', resolve }
      const cancel = (): void => {
        if (waiter.state !== 'waiting') return
        waiter.state = 'cancelled'
        const index = desktopWaiters.indexOf(waiter)
        if (index >= 0) desktopWaiters.splice(index, 1)
        waiter.cleanup?.()
        waiter.cleanup = undefined
        reject(new ComputerUseHostError('CUA_CANCELLED'))
      }
      desktopWaiters.push(waiter)
      if (signal !== undefined) {
        try {
          signal.addEventListener('abort', cancel, { once: true })
          waiter.cleanup = () => {
            try {
              signal.removeEventListener('abort', cancel)
            } catch {
              // Ignore cleanup failures from embedder-provided signal objects.
            }
          }
        } catch {
          cancel()
          return
        }
      }
      if (waiter.state === 'waiting') grantNextDesktopTurn()
    })
  }

  async function withDesktopTurn<T>(
    signal: AbortSignal | undefined,
    operation: () => Promise<T>,
  ): Promise<T> {
    const release = await acquireDesktopTurn(signal)
    try {
      return await operation()
    } finally {
      release()
    }
  }

  let hostState: 'open' | 'disposing' | 'disposed' = 'open'
  let disposePromise: Promise<void> | undefined
  const records = new Map<string, SessionRecord>()
  const openingIds = new Set<string>()
  const pendingOpens = new Set<Promise<unknown>>()
  // This host owns one native provider and one permission mode. Only the
  // foreground owner's exact lifetime can carry explicit approvals across
  // mounts. Never keep a session, native handle, tree or screenshot here.
  const approvals = new WeakMap<AbortSignal, {
    sessionId: string
    applications: Set<string>
    systemEpoch?: number
  }>()
  let systemEpoch = 0

  async function readNormalizedCapabilities(): Promise<CuaCapabilities> {
    if (native === undefined) throw new ComputerUseHostError('PROVIDER_UNAVAILABLE')
    let raw: unknown
    try {
      raw = await native.getCapabilities()
    } catch {
      throw new ComputerUseHostError('CUA_PROVIDER_ERROR')
    }
    try {
      return normalizeCapabilities(raw)
    } catch {
      throw new ComputerUseHostError('CUA_PROVIDER_ERROR')
    }
  }

  async function getCapabilities(): Promise<ComputerUseCapabilitiesReport> {
    if (hostState !== 'open') throw new ComputerUseHostError('CUA_HOST_DISPOSED')
    if (!providerAvailable) return { available: false, reason: 'PROVIDER_UNAVAILABLE' }
    const capabilities = await readNormalizedCapabilities()
    return { available: true, ...capabilities }
  }

  function createSessionRecord(sessionId: string, scope: ConsentScope, lifetime?: AbortSignal): SessionRecord {
    if (native === undefined) throw new ComputerUseHostError('PROVIDER_UNAVAILABLE')
    const rawNative = native
    const scopedConsent: ConsentScope = copyScope(scope)
    const tokens = new Map<string, TokenEntry>()
    const rawWindowTokens = new Map<string, string>()
    // elementId -> (appToken -> windowToken). An element id is only routable
    // when exactly one observed application currently owns it.
    const elementOwners = new Map<string, Map<string, string>>()
    let sessionClosed = false
    let closePromise: Promise<void> | undefined
    if (lifetime !== undefined) {
      if (scope.delegated || scope.rootConversationId !== undefined || scope.conversationId !== sessionId ||
          !(lifetime instanceof AbortSignal) || lifetime.aborted) throw new ComputerUseHostError('CUA_SCOPE_UNAVAILABLE')
      if (!approvals.has(lifetime)) approvals.set(lifetime, { sessionId, applications: new Set() })
      if (approvals.get(lifetime)?.sessionId !== sessionId) throw new ComputerUseHostError('CUA_SCOPE_UNAVAILABLE')
    }
    const retained = lifetime === undefined ? undefined : approvals.get(lifetime)
    let systemInputAnswer: SystemInputAnswer | undefined = retained?.systemEpoch === systemEpoch ? 'granted' : undefined
    const queue: QueueJob[] = []
    let active: QueueJob | undefined
    let scheduled = false

    function expired(): boolean {
      return lifetime !== undefined &&
        (sessionClosed || hostState !== 'open' || lifetime.aborted || signalAborted(active?.signal))
    }

    function forgetApprovals(): void {
      if (!retained) return
      retained.applications.clear()
      delete retained.systemEpoch
    }

    const sessionConsent: CuaConsent = !retained ? consent : {
      authorize(selector, scope) {
        if (expired()) return { decision: 'unavailable' }
        const result = consent.authorize(selector, scope)
        if (result.decision === 'deny') forgetApprovals()
        // Saved denials always win. Match the complete validated selector,
        // including its native identity, never the display label in a prompt.
        if (result.decision === 'ask' && retained.applications.has(JSON.stringify(copySelector(selector))))
          return { decision: 'allow', source: 'session' }
        return result
      },
      ask: consent.ask,
      record(selector, scope, answer) {
        if (expired()) return
        consent.record(selector, scope, answer)
        if (answer.decision !== 'allow') forgetApprovals()
        else if (!answer.remember) {
          const recorded = consent.authorize(selector, scope)
          if (recorded.decision === 'allow' && recorded.source === 'session')
            retained.applications.add(JSON.stringify(copySelector(selector)))
        }
      },
    }

    async function readProvider<T>(call: () => Promise<unknown>, normalize: (value: unknown) => T): Promise<T> {
      if (expired()) throw new ComputerUseHostError('CUA_CANCELLED')
      let raw: unknown
      try {
        raw = await call()
      } catch {
        throw new ComputerUseHostError('CUA_PROVIDER_ERROR')
      }
      if (expired()) throw new ComputerUseHostError('CUA_CANCELLED')
      try {
        return normalize(raw)
      } catch {
        throw new ComputerUseHostError('CUA_PROVIDER_ERROR')
      }
    }

    /**
     * Native lifecycle calls (`activate`/`show`) are mutations that do not go
     * through `dispatch`. Once the raw native method is entered, any thrown or
     * malformed result is conservatively reported as an unknown outcome.
     */
    async function mutationProvider<T>(call: () => Promise<unknown>, normalize: (value: unknown) => T): Promise<T> {
      // Lifecycle mutations require session system-input approval and must not
      // start if the host/session closed or consent was revoked while waiting
      // for approval or the quiet-input gate above this call.
      assertCanDispatch(true)
      let raw: unknown
      try {
        raw = await call()
      } catch {
        throw new ComputerUseHostError('TOOL_EXECUTION_OUTCOME_UNKNOWN')
      }
      try {
        return normalize(raw)
      } catch {
        throw new ComputerUseHostError('TOOL_EXECUTION_OUTCOME_UNKNOWN')
      }
    }

    async function requestSystemApproval(): Promise<SystemInputAnswer> {
      if (expired()) throw new ComputerUseHostError('CUA_CANCELLED')
      if (systemInputAnswer !== undefined) return systemInputAnswer
      const epoch = systemEpoch
      let normalized: SystemInputAnswer = 'denied'
      if (systemPresenter !== undefined && presenterObject !== undefined) {
        let raw: unknown
        try {
          raw = await systemPresenter.call(presenterObject, { scope: copyScope(scopedConsent) })
        } catch {
          raw = undefined
        }
        if (raw === 'granted' || raw === 'denied' || raw === 'dismissed') normalized = raw
      }
      // The operator may answer after close/dispose/revoke began. Never cache or
      // act on an approval that outlived the session or its revocation.
      if (hostState !== 'open') throw new ComputerUseHostError('CUA_HOST_DISPOSED')
      if (sessionClosed) throw new ComputerUseHostError('CUA_SESSION_CLOSED')
      if (epoch !== systemEpoch || expired()) throw new ComputerUseHostError('SYSTEM_INPUT_DENIED')
      systemInputAnswer = normalized
      if (retained && normalized === 'granted') retained.systemEpoch = epoch
      else forgetApprovals()
      return normalized
    }

    /**
     * Recheck the live host/session state immediately before entering any raw
     * native mutation, after every awaited approval, gate or sampler. Revoked
     * system-input consent fails closed without dispatch.
     */
    function assertCanDispatch(requiresSystemApproval: boolean): void {
      if (hostState !== 'open') throw new ComputerUseHostError('CUA_HOST_DISPOSED')
      if (sessionClosed) throw new ComputerUseHostError('CUA_SESSION_CLOSED')
      if (expired()) throw new ComputerUseHostError('CUA_CANCELLED')
      if (requiresSystemApproval && systemInputAnswer !== 'granted') {
        throw new ComputerUseHostError('SYSTEM_INPUT_DENIED')
      }
    }

    const wrappedNative: NativeCuaPort = {
      getCapabilities: () => readProvider(() => rawNative.getCapabilities(), normalizeCapabilities),
      listApps: () => readProvider(() => rawNative.listApps(), normalizeAppList),
      findApps: (query) => readProvider(() => rawNative.findApps(query), normalizeAppList),
      resolveApp: (selector) =>
        readProvider(() => rawNative.resolveApp(selector), normalizeApplicationSelector),
      selectApp: (appId) =>
        readProvider(
          () => rawNative.selectApp(appId),
          (value) => {
            if (typeof value !== 'string' || value.length === 0) providerFailure()
            return value
          },
        ),
      launchApp: (appId) => readProvider(() => rawNative.launchApp(appId), normalizeActionResult),
      activate: (appHandle, windowId) =>
        mutationProvider(
          () => rawNative.activate(appHandle, windowId),
          normalizeActionResult,
        ),
      show: (appHandle, windowId) =>
        mutationProvider(
          () => rawNative.show(appHandle, windowId),
          normalizeActionResult,
        ),
      listWindows: (appHandle) =>
        readProvider(() => rawNative.listWindows(appHandle), normalizeWindowList),
      windowSize: (appHandle, windowId) =>
        readProvider(() => rawNative.windowSize(appHandle, windowId), normalizeWindowSize),
      readAccessibility: (appHandle, windowId, readOptions) =>
        readProvider(
          () => rawNative.readAccessibility(appHandle, windowId, readOptions),
          normalizeSnapshot,
        ),
      screenshot: (appHandle, windowId) =>
        readProvider(() => rawNative.screenshot(appHandle, windowId), normalizeScreenshot),
      async dispatch(appHandle: string, windowId: string, call: NativeCall): Promise<ActionResult> {
        const requiresSystemApproval =
          isSystemInputMethod(
            call.method,
            'useSystemInput' in call ? call.useSystemInput : undefined,
          ) || UIA_MUTATION_METHODS.includes(call.method)
        if (requiresSystemApproval) {
          if (allowSystemInput !== true) throw new ComputerUseHostError('SYSTEM_INPUT_DISABLED')
          if (scopedConsent.delegated === true) throw new ComputerUseHostError('SYSTEM_INPUT_DENIED')
        }
        assertCanDispatch(requiresSystemApproval)
        let rawResult: unknown
        try {
          rawResult = await rawNative.dispatch(appHandle, windowId, call)
        } catch {
          throw new ComputerUseHostError('TOOL_EXECUTION_OUTCOME_UNKNOWN')
        }
        try {
          return normalizeActionResult(rawResult)
        } catch {
          // The raw dispatch was entered: malformed evidence cannot be treated as a pre-dispatch refusal.
          throw new ComputerUseHostError('TOOL_EXECUTION_OUTCOME_UNKNOWN')
        }
      },
    }

    const cua: Cua = createCua({
      native: wrappedNative,
      consent: sessionConsent,
      session: scopedConsent,
      policy: {
        blockSystemInput: allowSystemInput !== true,
        maxClickHoldMs,
      },
      beforeInput,
      requestSystemInput: requestSystemApproval,
    })

    function dropToken(token: string): void {
      const entry = tokens.get(token)
      if (entry === undefined) return
      tokens.delete(token)
      for (const [elementId, owners] of [...elementOwners]) {
        for (const [appToken, windowToken] of [...owners]) {
          if (appToken === token || windowToken === token) owners.delete(appToken)
        }
        if (owners.size === 0) elementOwners.delete(elementId)
      }
      if (entry.kind === 'window') {
        if (rawWindowTokens.get(entry.rawKey) === token) rawWindowTokens.delete(entry.rawKey)
        return
      }
      for (const [key, other] of [...tokens]) {
        if (other.kind === 'window' && other.appToken === token) {
          tokens.delete(key)
          if (rawWindowTokens.get(other.rawKey) === key) rawWindowTokens.delete(other.rawKey)
        }
      }
    }

    function issueToken(prefix: 'app' | 'win', entry: TokenEntry): string {
      if (tokens.size >= MAX_SESSION_TOKENS) {
        let victim: string | undefined
        for (const [key, candidate] of tokens) {
          if (candidate.kind === 'window') {
            victim = key
            break
          }
        }
        if (victim === undefined) victim = tokens.keys().next().value
        if (victim !== undefined) dropToken(victim)
      }
      let token = prefix + '_' + randomUUID()
      while (tokens.has(token)) token = prefix + '_' + randomUUID()
      tokens.set(token, entry)
      return token
    }

    function requireApp(appHandle: string): Extract<TokenEntry, { kind: 'app' }> {
      const entry = tokens.get(appHandle)
      if (entry === undefined || entry.kind !== 'app') {
        throw new ComputerUseHostError('CUA_INVALID_HANDLE')
      }
      return entry
    }

    function requireWindow(appHandle: string, windowId: string): Extract<TokenEntry, { kind: 'window' }> {
      const entry = tokens.get(windowId)
      if (entry === undefined || entry.kind !== 'window' || entry.appToken !== appHandle) {
        throw new ComputerUseHostError('CUA_INVALID_HANDLE')
      }
      return entry
    }

    function rememberSnapshotElements(
      appHandle: string,
      windowId: string | undefined,
      snapshot: AxSnapshot,
    ): void {
      // The core facade keeps only the latest accessibility snapshot per app
      // handle, so element ownership is replaced for the whole app on each read.
      for (const [elementId, owners] of [...elementOwners]) {
        owners.delete(appHandle)
        if (owners.size === 0) elementOwners.delete(elementId)
      }
      if (windowId === undefined) return
      const stack = [...snapshot.nodes]
      while (stack.length > 0) {
        const node = stack.pop()!
        if (typeof node.id === 'string' && node.id.length > 0) {
          let owners = elementOwners.get(node.id)
          if (owners === undefined) {
            owners = new Map()
            elementOwners.set(node.id, owners)
          }
          owners.set(appHandle, windowId)
        }
        if (Array.isArray(node.children)) stack.push(...node.children)
      }
    }

    function requireElementOwner(elementId: string): {
      readonly appEntry: Extract<TokenEntry, { kind: 'app' }>
      readonly windowEntry: Extract<TokenEntry, { kind: 'window' }>
    } {
      const owners = elementOwners.get(elementId)
      if (owners === undefined || owners.size !== 1) throw new ComputerUseHostError('STALE_SNAPSHOT')
      const [appToken, windowToken] = owners.entries().next().value as [string, string]
      const appEntry = tokens.get(appToken)
      const windowEntry = tokens.get(windowToken)
      if (appEntry === undefined || appEntry.kind !== 'app') {
        throw new ComputerUseHostError('CUA_INVALID_HANDLE')
      }
      if (
        windowEntry === undefined ||
        windowEntry.kind !== 'window' ||
        windowEntry.appToken !== appToken
      ) {
        throw new ComputerUseHostError('CUA_INVALID_HANDLE')
      }
      return { appEntry, windowEntry }
    }

    async function requireUnlocked(): Promise<CuaCapabilities> {
      if (hostState !== 'open') throw new ComputerUseHostError('CUA_HOST_DISPOSED')
      if (sessionClosed) throw new ComputerUseHostError('CUA_SESSION_CLOSED')
      const capabilities = await readNormalizedCapabilities()
      if (capabilities.sessionLocked !== false) throw new ComputerUseHostError('SESSION_LOCKED')
      return capabilities
    }

    async function ensureImplicitSystemInput(
      method: 'typeText' | 'scroll',
      capabilities: CuaCapabilities,
    ): Promise<void> {
      if (!capabilities.methods.includes(method)) throw new ComputerUseHostError('UNSUPPORTED_METHOD')
      if (KEYBOARD_METHODS.includes(method) && capabilities.keyboard.length === 0) {
        throw new ComputerUseHostError('KEYBOARD_UNSUPPORTED')
      }
      if (allowSystemInput !== true) throw new ComputerUseHostError('SYSTEM_INPUT_DISABLED')
      if (!capabilities.systemInput) throw new ComputerUseHostError('SYSTEM_INPUT_UNAVAILABLE')
      if (scopedConsent.delegated === true) throw new ComputerUseHostError('SYSTEM_INPUT_DENIED')
      const answer = await requestSystemApproval()
      if (answer !== 'granted') throw new ComputerUseHostError('SYSTEM_INPUT_DENIED')
    }

    /**
     * UIA element actions and window lifecycle mutations require the same
     * session system-input approval as explicit system mouse/keyboard input.
     * They are never available on a default (allowSystemInput !== true) host.
     */
    async function ensureSystemMutationAllowed(
      method: CuaMethod,
      capabilities: CuaCapabilities,
    ): Promise<void> {
      if (!capabilities.methods.includes(method)) throw new ComputerUseHostError('UNSUPPORTED_METHOD')
      if (allowSystemInput !== true) throw new ComputerUseHostError('SYSTEM_INPUT_DISABLED')
      if (!capabilities.systemInput) throw new ComputerUseHostError('SYSTEM_INPUT_UNAVAILABLE')
      if (scopedConsent.delegated === true) throw new ComputerUseHostError('SYSTEM_INPUT_DENIED')
      const answer = await requestSystemApproval()
      if (answer !== 'granted') throw new ComputerUseHostError('SYSTEM_INPUT_DENIED')
    }

    function pump(): void {
      if (sessionClosed || active !== undefined || scheduled || queue.length === 0) return
      scheduled = true
      queueMicrotask(() => {
        scheduled = false
        if (sessionClosed || active !== undefined) return
        while (queue.length > 0 && queue[0]!.state !== 'queued') queue.shift()
        const job = queue.shift()
        if (job === undefined) return
        job.state = 'active'
        job.cleanup?.()
        job.cleanup = undefined
        active = job
        let settle!: () => void
        job.settled = new Promise<void>((resolve) => {
          settle = resolve
        })
        void (async () => {
          try {
            const value = await job.operation(job.signal)
            job.resolve(value)
          } catch (error) {
            job.reject(error instanceof ComputerUseHostError ? error : sanitizeUnknown(error))
          } finally {
            job.state = 'done'
            active = undefined
            settle()
            pump()
          }
        })()
      })
    }

    function sanitizeUnknown(error: unknown): ComputerUseHostError {
      // Deferred import cycle avoidance: errors.ts owns the mapping.
      return mapError(error)
    }

    function enqueue<T>(
      operation: (signal: AbortSignal | undefined) => Promise<T>,
      signal: AbortSignal | undefined,
    ): Promise<T> {
      return new Promise<T>((resolvePromise, rejectPromise) => {
        if (hostState !== 'open') {
          rejectPromise(new ComputerUseHostError('CUA_HOST_DISPOSED'))
          return
        }
        if (sessionClosed) {
          rejectPromise(new ComputerUseHostError('CUA_SESSION_CLOSED'))
          return
        }
        if (signalAborted(signal)) {
          rejectPromise(new ComputerUseHostError('CUA_CANCELLED'))
          return
        }
        const job: QueueJob = {
          state: 'queued',
          operation: operation as (signal: AbortSignal | undefined) => Promise<unknown>,
          signal,
          resolve: resolvePromise as (value: unknown) => void,
          reject: rejectPromise,
        }
        if (signal !== undefined) {
          try {
            const onAbort = (): void => {
              if (job.state !== 'queued') return
              job.state = 'done'
              const index = queue.indexOf(job)
              if (index >= 0) queue.splice(index, 1)
              job.cleanup?.()
              job.cleanup = undefined
              rejectPromise(new ComputerUseHostError('CUA_CANCELLED'))
            }
            signal.addEventListener('abort', onAbort, { once: true })
            job.cleanup = () => {
              try {
                signal.removeEventListener('abort', onAbort)
              } catch {
                // Ignore cleanup failures from embedder-provided signal objects.
              }
            }
          } catch {
            rejectPromise(new ComputerUseHostError('CUA_CANCELLED'))
            return
          }
        }
        queue.push(job)
        pump()
      })
    }

    function close(): Promise<void> {
      if (closePromise !== undefined) return closePromise
      sessionClosed = true
      const dropped = queue.splice(0)
      for (const job of dropped) {
        if (job.state !== 'queued') continue
        job.state = 'done'
        job.cleanup?.()
        job.cleanup = undefined
        job.reject(new ComputerUseHostError('CUA_CANCELLED'))
      }
      closePromise = (async () => {
        if (active !== undefined) await active.settled
        tokens.clear()
        rawWindowTokens.clear()
        elementOwners.clear()
        if (scopedConsent.delegated !== true) {
          try {
            store.closeConversation(scopedConsent.conversationId)
          } catch {
            // Closing still succeeds if the injected store throws.
          }
        }
        if (records.get(sessionId)?.close === close) records.delete(sessionId)
      })()
      return closePromise
    }

    const session: ComputerUseSession = {
      sessionId,
      get closed() {
        return sessionClosed || hostState !== 'open'
      },

      getCapabilities(signal?: AbortSignal) {
        return enqueue(async () => {
          if (hostState !== 'open') throw new ComputerUseHostError('CUA_HOST_DISPOSED')
          if (sessionClosed) throw new ComputerUseHostError('CUA_SESSION_CLOSED')
          return getCapabilities()
        }, signal)
      },

      listApps(signal?: AbortSignal) {
        return enqueue(async () => {
          await requireUnlocked()
          return cua.listApps()
        }, signal)
      },

      async findApps(query: string | null, signal?: AbortSignal) {
        const normalized = validateFindAppsQuery(query)
        return enqueue(async () => {
          await requireUnlocked()
          return cua.findApps(normalized)
        }, signal)
      },

      async getApp(selector: string, signal?: AbortSignal) {
        const normalized = validateGetAppSelector(selector)
        return enqueue(async (): Promise<HostApp> => {
          await requireUnlocked()
          const app = await cua.getApp(normalized)
          const appHandle = issueToken('app', { kind: 'app', app })
          return { appHandle, appId: app.appId, name: app.name }
        }, signal)
      },

      async listWindows(appHandle: string, signal?: AbortSignal) {
        if (typeof appHandle !== 'string' || appHandle.length === 0) {
          throw new ComputerUseHostError('INVALID_ARGUMENT')
        }
        return enqueue(async (): Promise<HostWindowInfo[]> => {
          const appEntry = requireApp(appHandle)
          await requireUnlocked()
          const windows = await appEntry.app.getWindows()
          const result: HostWindowInfo[] = []
          for (const info of windows) {
            const rawKey = appHandle + '\u0000' + info.windowId
            let windowToken = rawWindowTokens.get(rawKey)
            let existing = windowToken === undefined ? undefined : tokens.get(windowToken)
            if (existing === undefined || existing.kind !== 'window') {
              const window = appEntry.app.getWindow(info.windowId)
              const entry: TokenEntry = {
                kind: 'window',
                appToken: appHandle,
                rawWindowId: info.windowId,
                rawKey,
                window,
              }
              windowToken = issueToken('win', entry)
              rawWindowTokens.set(rawKey, windowToken)
              existing = entry
            }
            if (windowToken === undefined) throw new ComputerUseHostError('CUA_PROVIDER_ERROR')
            result.push({
              windowId: windowToken,
              ...(info.title === undefined ? {} : { title: info.title }),
            })
          }
          return result
        }, signal)
      },

      async getAccessibilityTree(input: AccessibilityTreeInput, signal?: AbortSignal) {
        const normalized = validateAccessibilityTreeInput(input)
        return enqueue(async () => {
          const appEntry = requireApp(normalized.appHandle)
          let windowEntry: Extract<TokenEntry, { kind: 'window' }> | undefined
          if (normalized.windowId !== undefined) {
            windowEntry = requireWindow(normalized.appHandle, normalized.windowId)
          }
          await requireUnlocked()
          const options = axOptions(normalized)
          if (windowEntry !== undefined) {
            const snapshot = await windowEntry.window.getAccessibilityTree(options)
            rememberSnapshotElements(normalized.appHandle, normalized.windowId, snapshot)
            return snapshot
          }
          const snapshot = await appEntry.app.getAccessibilityTree(options)
          rememberSnapshotElements(normalized.appHandle, undefined, snapshot)
          return snapshot
        }, signal)
      },

      async getScreenshot(input: { appHandle: string; windowId: string }, signal?: AbortSignal) {
        const normalized = validateWindowReference(input)
        return enqueue(async () => {
          const windowEntry = requireWindow(normalized.appHandle, normalized.windowId)
          await requireUnlocked()
          const shot = await windowEntry.window.getScreenshot()
          return { attachment: shot.attachment, width: shot.width, height: shot.height }
        }, signal)
      },

      async click(input: ClickInput, signal?: AbortSignal) {
        const normalized = validateClickInput(input)
        return enqueue((jobSignal) => withDesktopTurn(jobSignal, async () => {
          const windowEntry = requireWindow(normalized.appHandle, normalized.windowId)
          const capabilities = await requireUnlocked()
          if (normalized.useSystemInput === true) {
            await ensureSystemMutationAllowed('click', capabilities)
          }
          const options: ClickOptions = {
            ...(normalized.button === undefined ? {} : { button: normalized.button }),
            ...(normalized.count === undefined ? {} : { count: normalized.count }),
            ...(normalized.modifiers === undefined ? {} : { modifiers: normalized.modifiers }),
            ...(normalized.holdMs === undefined ? {} : { holdMs: normalized.holdMs }),
            ...(normalized.useSystemInput === undefined ? {} : { useSystemInput: normalized.useSystemInput }),
          }
          return windowEntry.window.click(normalized.target, options)
        }), signal)
      },

      async mouseMove(input: MouseMoveInput, signal?: AbortSignal) {
        const normalized = validateMouseMoveInput(input)
        return enqueue((jobSignal) => withDesktopTurn(jobSignal, async () => {
          const windowEntry = requireWindow(normalized.appHandle, normalized.windowId)
          const capabilities = await requireUnlocked()
          if (normalized.useSystemInput === true) {
            await ensureSystemMutationAllowed('mouseMove', capabilities)
          }
          const options: InputOptions | undefined =
            normalized.useSystemInput === undefined ? undefined : { useSystemInput: normalized.useSystemInput }
          return windowEntry.window.mouseMove(normalized.target, options)
        }), signal)
      },

      async drag(input: DragInput, signal?: AbortSignal) {
        const normalized = validateDragInput(input)
        return enqueue((jobSignal) => withDesktopTurn(jobSignal, async () => {
          const windowEntry = requireWindow(normalized.appHandle, normalized.windowId)
          const capabilities = await requireUnlocked()
          if (normalized.useSystemInput === true) {
            await ensureSystemMutationAllowed('drag', capabilities)
          }
          const options: DragOptions = {
            ...(normalized.button === undefined ? {} : { button: normalized.button }),
            ...(normalized.modifiers === undefined ? {} : { modifiers: normalized.modifiers }),
            ...(normalized.useSystemInput === undefined ? {} : { useSystemInput: normalized.useSystemInput }),
          }
          return windowEntry.window.drag(normalized.from, normalized.to, options)
        }), signal)
      },

      async typeText(input: TypeTextInput, signal?: AbortSignal) {
        const normalized = validateTypeTextInput(input)
        return enqueue((jobSignal) => withDesktopTurn(jobSignal, async () => {
          const windowEntry = requireWindow(normalized.appHandle, normalized.windowId)
          const capabilities = await requireUnlocked()
          await ensureImplicitSystemInput('typeText', capabilities)
          return windowEntry.window.typeText(normalized.text)
        }), signal)
      },

      async pressKey(input: PressKeyInput, signal?: AbortSignal) {
        const normalized = validatePressKeyInput(input)
        return enqueue((jobSignal) => withDesktopTurn(jobSignal, async () => {
          const windowEntry = requireWindow(normalized.appHandle, normalized.windowId)
          const capabilities = await requireUnlocked()
          if (normalized.useSystemInput === true) {
            await ensureSystemMutationAllowed('pressKey', capabilities)
          }
          const options: InputOptions | undefined =
            normalized.useSystemInput === undefined ? undefined : { useSystemInput: normalized.useSystemInput }
          return windowEntry.window.pressKey(
            normalized.key,
            normalized.modifiers === undefined ? undefined : [...normalized.modifiers],
            options,
          )
        }), signal)
      },

      async scroll(input: ScrollInput, signal?: AbortSignal) {
        const normalized = validateScrollInput(input)
        return enqueue((jobSignal) => withDesktopTurn(jobSignal, async () => {
          const windowEntry = requireWindow(normalized.appHandle, normalized.windowId)
          const capabilities = await requireUnlocked()
          await ensureImplicitSystemInput('scroll', capabilities)
          return windowEntry.window.scroll(normalized.target, normalized.delta)
        }), signal)
      },

      async invoke(elementId: string, signal?: AbortSignal) {
        const normalized = validateElementId(elementId)
        return enqueue((jobSignal) => withDesktopTurn(jobSignal, async () => {
          const { windowEntry } = requireElementOwner(normalized)
          const capabilities = await requireUnlocked()
          await ensureSystemMutationAllowed('invoke', capabilities)
          return windowEntry.window.invoke(normalized)
        }), signal)
      },

      async performAction(
        elementId: string,
        action: string,
        actionArguments?: Readonly<Record<string, JsonValue>>,
        signal?: AbortSignal,
      ) {
        const normalizedElementId = validateElementId(elementId)
        const normalizedAction = validateUiaActionName(action)
        const normalizedArguments = validateActionArguments(actionArguments)
        return enqueue((jobSignal) => withDesktopTurn(jobSignal, async () => {
          const { windowEntry } = requireElementOwner(normalizedElementId)
          const capabilities = await requireUnlocked()
          await ensureSystemMutationAllowed('performAction', capabilities)
          return windowEntry.window.performAction(
            normalizedElementId,
            normalizedAction,
            normalizedArguments,
          )
        }), signal)
      },

      async setValue(elementId: string, value: string, signal?: AbortSignal) {
        const normalizedElementId = validateElementId(elementId)
        const normalizedValue = validateTextValue(value)
        return enqueue((jobSignal) => withDesktopTurn(jobSignal, async () => {
          const { windowEntry } = requireElementOwner(normalizedElementId)
          const capabilities = await requireUnlocked()
          await ensureSystemMutationAllowed('setValue', capabilities)
          return windowEntry.window.setValue(normalizedElementId, normalizedValue)
        }), signal)
      },

      async selectText(
        elementId: string,
        text: string,
        mode?: SelectTextMode,
        signal?: AbortSignal,
      ) {
        const normalizedElementId = validateElementId(elementId)
        const normalizedText = validateTextValue(text)
        const normalizedMode = validateSelectTextMode(mode)
        return enqueue((jobSignal) => withDesktopTurn(jobSignal, async () => {
          const { windowEntry } = requireElementOwner(normalizedElementId)
          const capabilities = await requireUnlocked()
          await ensureSystemMutationAllowed('selectText', capabilities)
          return windowEntry.window.selectText(normalizedElementId, normalizedText, normalizedMode)
        }), signal)
      },

      async activate(appHandle: string, windowId?: string, signal?: AbortSignal) {
        const normalized = validateLifecycleTokens(appHandle, windowId)
        return enqueue((jobSignal) => withDesktopTurn(jobSignal, async () => {
          const appEntry = requireApp(normalized.appHandle)
          let windowEntry: Extract<TokenEntry, { kind: 'window' }> | undefined
          if (normalized.windowId !== undefined) {
            windowEntry = requireWindow(normalized.appHandle, normalized.windowId)
          }
          const capabilities = await requireUnlocked()
          await ensureSystemMutationAllowed('activate', capabilities)
          const gateResult = await beforeInput({ method: 'activate', useSystemInput: false })
          if (gateResult !== 'proceed') throw new ComputerUseHostError(gateResult)
          return wrappedNative.activate(
            appEntry.app.appHandle,
            windowEntry === undefined ? undefined : windowEntry.rawWindowId,
          )
        }), signal)
      },

      async show(appHandle: string, windowId?: string, signal?: AbortSignal) {
        const normalized = validateLifecycleTokens(appHandle, windowId)
        return enqueue((jobSignal) => withDesktopTurn(jobSignal, async () => {
          const appEntry = requireApp(normalized.appHandle)
          let windowEntry: Extract<TokenEntry, { kind: 'window' }> | undefined
          if (normalized.windowId !== undefined) {
            windowEntry = requireWindow(normalized.appHandle, normalized.windowId)
          }
          const capabilities = await requireUnlocked()
          await ensureSystemMutationAllowed('show', capabilities)
          const gateResult = await beforeInput({ method: 'show', useSystemInput: false })
          if (gateResult !== 'proceed') throw new ComputerUseHostError(gateResult)
          return wrappedNative.show(
            appEntry.app.appHandle,
            windowEntry === undefined ? undefined : windowEntry.rawWindowId,
          )
        }), signal)
      },

      close(): Promise<void> {
        return close()
      },
    }

    return {
      session,
      close,
      revokeSystemInput: () => {
        systemInputAnswer = undefined
      },
    }
  }

  async function openSession(scopeInput: HostSessionScope, consentLifetime?: AbortSignal): Promise<ComputerUseSession> {
    if (hostState !== 'open') throw new ComputerUseHostError('CUA_HOST_DISPOSED')
    if (!providerAvailable) throw new ComputerUseHostError('PROVIDER_UNAVAILABLE')
    const parsed = parseHostScope(scopeInput)
    if (records.has(parsed.sessionId) || openingIds.has(parsed.sessionId)) {
      throw new ComputerUseHostError('CUA_SESSION_ALREADY_OPEN')
    }
    openingIds.add(parsed.sessionId)
    const pending = (async (): Promise<ComputerUseSession> => {
      try {
        const capabilities = await readNormalizedCapabilities()
        if (capabilities.sessionLocked !== false) throw new ComputerUseHostError('SESSION_LOCKED')
        if (hostState !== 'open') throw new ComputerUseHostError('CUA_HOST_DISPOSED')
        const record = createSessionRecord(parsed.sessionId, parsed.scope, consentLifetime)
        records.set(parsed.sessionId, record)
        return record.session
      } finally {
        openingIds.delete(parsed.sessionId)
      }
    })()
    pendingOpens.add(pending)
    try {
      return await pending
    } finally {
      pendingOpens.delete(pending)
    }
  }

  async function closeSession(sessionId: string): Promise<void> {
    if (typeof sessionId !== 'string') return
    const record = records.get(sessionId)
    if (record === undefined) return
    await record.close()
  }

  function dispose(): Promise<void> {
    if (disposePromise !== undefined) return disposePromise
    hostState = 'disposing'
    disposePromise = (async () => {
      await Promise.allSettled([...records.values()].map((record) => record.close()))
      const opens = [...pendingOpens]
      if (opens.length > 0) await Promise.allSettled(opens)
      if (records.size > 0) {
        await Promise.allSettled([...records.values()].map((record) => record.close()))
      }
      hostState = 'disposed'
      if (nativeDispose !== undefined) {
        try {
          await nativeDispose.call(native)
        } catch (error) {
          throw disposeErrorFor(error)
        }
      }
    })().catch((error: unknown) => {
      throw error instanceof ComputerUseHostError ? error : new ComputerUseHostError('CUA_DISPOSE_FAILED')
    })
    return disposePromise
  }

  const host: ComputerUseHost = {
    get providerAvailable() {
      return providerAvailable
    },
    get presenterAvailable() {
      return presenterAvailable
    },
    consentStore: store,
    consent,
    getCapabilities,
    openSession,
    closeSession,
    revokeSystemInput(): void {
      systemEpoch += 1
      for (const record of records.values()) record.revokeSystemInput()
    },
    dispose,
  }
  hostBrands.set(host, { providerAvailable, presenterAvailable })
  return host
}
