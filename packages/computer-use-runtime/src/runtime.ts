import { createHash, randomUUID } from 'node:crypto'
import { ConsentStore } from '@ih-neo/computer-use'
import type {
  ConsentAnswer,
  ConsentScope,
  InputActivity,
  SavedDecision,
  SystemInputAnswer,
} from '@ih-neo/computer-use'
import {
  HOST_ERROR_MESSAGES,
  createComputerUseHost,
  createComputerUseInputGate,
  createControlledComputerUseToolPackage,
  createComputerUseToolPackage,
  type ApplicationAccessRequest,
  type ComputerUseCapabilitiesReport,
  type ComputerUseHost,
  type ComputerUseInputGate,
  type ComputerUseNativePort,
  type ComputerUsePresenter,
  type ComputerUseToolContext,
  type ComputerUseToolMetadata,
  type ComputerUseToolOutput,
  type ComputerUseToolPackage,
  type ComputerUseToolScope,
  type ComputerUseToolService,
  type SystemInputRequest,
} from '@ih-neo/computer-use-host'
import {
  createFileComputerUseGrantStore,
  type ComputerUseGrantStore,
  type GrantLoadStatus,
} from './grants.ts'
import { createLazyWindowsNativePort } from './lazy-windows-native.ts'
import {
  CUA_SCREENSHOT_PUBLISH_FAILED,
  CUA_SCREENSHOT_PUBLISH_FAILED_MESSAGE,
  CUA_SCREENSHOT_PUBLISH_UNAVAILABLE,
  CUA_SCREENSHOT_PUBLISH_UNAVAILABLE_MESSAGE,
  ScreenshotCapturePipeline,
  type ComputerUseImagePublisher,
  type ComputerUseImageReference,
  type ComputerUseNativeFactory,
} from './screenshots.ts'
import { createWindowsNativeCuaPort } from '@ih-neo/computer-use-windows'

/** The only cua_observe actions this runtime advertises and supports. */
export const READ_ONLY_OBSERVE_ACTIONS = Object.freeze([
  'getCapabilities',
  'listApps',
  'findApps',
  'getApp',
  'listWindows',
  'getAccessibilityTree',
  'getScreenshot',
] as const)

const TREE_HINT =
  'For getAccessibilityTree, set query to find visible controls by name or role, or showDiff=true for changes since the previous tree. ' +
  'With query, set state to require an observed state such as checked, selected or expanded. Missing state is unknown. ' +
  'With either, waitForMs (0..3000) briefly waits for a match or change. Only ids from the latest result are valid. ' +
  'After an empty diff, query the desired control to obtain its fresh id. ' +
  'getScreenshot with showDiff=true omits a duplicate PNG for up to 30 seconds in the same window. ' +
  'Omit showDiff to request a full image. '

export const READ_ONLY_OBSERVE_DESCRIPTION =
  'Experimental read-only computer-use observation, offered only when the host explicitly enables the read-only runtime. ' +
  TREE_HINT +
  'Requires live admission. Supports getCapabilities, listApps, findApps, getApp, listWindows, getAccessibilityTree and getScreenshot. ' +
  'getApp requests access to a new application and may prompt the operator for this session only. ' +
  'Use the returned opaque appHandle and windowId tokens in later calls. ' +
  'getScreenshot requires an appHandle and windowId and sends the authorized window PNG to the model; screen contents may be sensitive. ' +
  'Input actions and application launch or activation are not offered.'

/** Stable workspace-extension id for the Desktop opt-in computer-use tool package. */
export const COMPUTER_USE_EXTENSION_ID = 'computer-use' as const
export const COMPUTER_USE_EXTENSION_LABEL = '電腦使用 · 唯讀觀察與截圖'
export const COMPUTER_USE_EXTENSION_DESCRIPTION =
  '允許模型在授權後讀取指定應用的視窗清單與無障礙文字，並可擷取視窗畫面截圖傳送給模型（畫面可能包含敏感內容）。模型不能點擊、輸入、啟動或切換應用；每次存取新的應用都會先顯示核准提示，可只允許本次會話或一律允許。'

/** Catalog metadata shared by the Desktop opt-in extension and metadata-only descriptors. */
export const COMPUTER_USE_EXTENSION_METADATA = Object.freeze({
  id: COMPUTER_USE_EXTENSION_ID,
  label: COMPUTER_USE_EXTENSION_LABEL,
  description: COMPUTER_USE_EXTENSION_DESCRIPTION,
  defaultEnabled: false,
} as const)

/** Stable workspace-extension id for the Desktop opt-in controlled computer-use tool package. */
export const COMPUTER_USE_CONTROL_EXTENSION_ID = 'computer-use-control' as const
export const COMPUTER_USE_CONTROL_EXTENSION_LABEL = '電腦使用 · 受控操作'
export const COMPUTER_USE_CONTROL_EXTENSION_DESCRIPTION =
  '使用滑鼠和鍵盤操作已授權的應用，可能修改應用內容或傳送資料。請先開啟唯讀觀察，選擇「寫入或執行前詢問」或「要求核准」等逐次核准模式。系統輸入和每個新應用都要先授權，每次操作仍會個別顯示核准提示。'

/** Catalog metadata shared by the Desktop controlled extension and metadata-only descriptors. */
export const COMPUTER_USE_CONTROL_EXTENSION_METADATA = Object.freeze({
  id: COMPUTER_USE_CONTROL_EXTENSION_ID,
  label: COMPUTER_USE_CONTROL_EXTENSION_LABEL,
  description: COMPUTER_USE_CONTROL_EXTENSION_DESCRIPTION,
  defaultEnabled: false,
  requires: Object.freeze(['computer-use']),
  supersedes: Object.freeze(['computer-use']),
  internal: Object.freeze({ supersedes: 'computer-use' }),
} as const)

/** Description of the controlled runtime's read-only observation tool. */
export const CONTROLLED_OBSERVE_DESCRIPTION =
  'Experimental host-gated computer-use observation for the controlled runtime. Requires live admission. ' +
  TREE_HINT +
  'Supports getCapabilities, listApps, findApps, getApp, listWindows, getAccessibilityTree and getScreenshot. ' +
  'getApp requests access to a new application and may prompt the operator for this session only. ' +
  'Use the returned opaque appHandle and windowId tokens in later calls. ' +
  'getScreenshot requires an appHandle and windowId and sends the authorized window PNG to the model; screen contents may be sensitive. ' +
  'Observation never clicks, types, activates or restores windows. Use cua_control under the active approval policy. Application and system-input consent are checked separately.'

/** Sanitized, display-ready application identity shown before access is asked. */
export interface ApplicationAccessInfo {
  readonly name: string
  readonly executablePaths: readonly string[]
}

/**
 * Operator decision callback. Only an exact `true` allows the application for
 * the current session; every other value, thrown error or rejection denies it.
 * There is deliberately no "remember" answer and nothing is persisted.
 */
export type PresentApplicationAccess = (info: ApplicationAccessInfo) => boolean | Promise<boolean>

/**
 * Sanitized application identity plus the opaque prompt correlation fields
 * generated by the runtime. Desktop never receives selector ids, AUMIDs,
 * opaque app handles or arbitrary selector attributes.
 */
export interface ApplicationAccessDecisionRequest extends ApplicationAccessInfo {
  readonly requestId: string
  readonly sessionId: string
}

/**
 * Operator decision for the Desktop read-only runtime.
 * - allow: allow for this conversation/session (not persisted)
 * - allow-always: allow and persist across sessions
 * - deny: deny only this request
 * - deny-always: deny and persist across sessions
 * - dismissed: cancel the request without granting anything
 */
export type ApplicationAccessDecision = 'allow' | 'allow-always' | 'deny' | 'deny-always' | 'dismissed'

/** Presenter injected by the Desktop host (or a fake in tests). */
export type PresentApplicationDecision = (
  request: ApplicationAccessDecisionRequest,
) => ApplicationAccessDecision | Promise<ApplicationAccessDecision>

export interface ReadOnlyComputerUseRuntimeOptions {
  /**
   * Injected read-only native port (may include dispose). When omitted, the
   * Windows read-only provider is created lazily on the first native operation.
   */
  readonly native?: ComputerUseNativePort
  /**
   * Lazy factory for an injected native port wired to the runtime's bounded
   * screenshot sink. Mutually exclusive with `native`. The factory is not
   * called until the first native operation.
   */
  readonly nativeFactory?: ComputerUseNativeFactory
  /** Required human/operator decision surface. It must be provided by the host. */
  readonly presentApplicationAccess: PresentApplicationAccess
}

type ReadOnlyToolPackage = ComputerUseToolPackage & { readonly id: typeof COMPUTER_USE_EXTENSION_ID }

export interface ReadOnlyComputerUseRuntime {
  readonly enabled: true
  readonly mode: 'read'
  /** Filtered SessionTool package: static metadata offers only cua_observe. */
  readonly toolPackage: ReadOnlyToolPackage
  /**
   * Bind the host-owned trusted image publisher used by cua_observe
   * getScreenshot. Before binding, screenshots fail closed without opening a
   * session or contacting the native provider. close() clears the binding.
   */
  bindImagePublisher(publisher: ComputerUseImagePublisher): void
  /** Queries the provider (and may start its worker); never called at construction. */
  getCapabilities(): Promise<ComputerUseCapabilitiesReport>
  /** Drops this runtime's in-memory session application grants. Does not interrupt active work. */
  revoke(): void
  /** Idempotent: drains sessions, refuses new work and disposes the native port once. */
  close(): Promise<void>
}

export interface DesktopComputerUseRuntimeOptions {
  /**
   * Injected read-only native port (may include dispose). When omitted, the
   * Windows read-only provider is created lazily on the first native operation.
   */
  readonly native?: ComputerUseNativePort
  /**
   * Lazy factory for an injected native port wired to the runtime's bounded
   * screenshot sink. Mutually exclusive with `native`.
   */
  readonly nativeFactory?: ComputerUseNativeFactory
  /** File path or injected grant store used for "always allow"/"always deny". */
  readonly grants: string | ComputerUseGrantStore
  /** Required Desktop approval presenter. Only exact decision literals are accepted. */
  readonly presentApplicationDecision: PresentApplicationDecision
}

/** Production Desktop runtime: read-only observation plus persisted saved decisions. */
export interface DesktopComputerUseRuntime extends ReadOnlyComputerUseRuntime {
  /** Result of loading the grant file at construction; corrupt/unavailable files ignore all saved entries. */
  getGrantStatus(): GrantLoadStatus
}

/** Sanitized request passed to the session system-input presenter. No handles or selectors. */
export interface SystemInputAccessInfo {
  readonly requestId: string
  readonly sessionId: string
}

/** Only these exact literals grant, deny or dismiss the session system-input request. */
export type SystemInputAccessDecision = 'granted' | 'denied' | 'dismissed'

/** CLI-style system-input presenter. Only exact decision literals are accepted; anything else denies. */
export type PresentSystemInputAccess = (
  info: SystemInputAccessInfo,
) => SystemInputAccessDecision | Promise<SystemInputAccessDecision>

/** Desktop-style system-input presenter. Same exact literals; no durable "always" system grant. */
export type PresentSystemInputDecision = (
  info: SystemInputAccessInfo,
) => SystemInputAccessDecision | Promise<SystemInputAccessDecision>

/** Deterministic fakes may inject these seams; production defaults to Date.now/timer and the quiet gate. */
export interface ControlledRuntimeInputGateOptions {
  readonly now?: () => number
  readonly sleep?: (ms: number) => void | Promise<void>
  readonly inputGate?: ComputerUseInputGate
}

export interface ControlledComputerUseRuntimeOptions extends ControlledRuntimeInputGateOptions {
  /** Injected controlled native port (may include dispose). */
  readonly native?: ComputerUseNativePort
  /** Lazy factory for an injected native port wired to the bounded screenshot sink. */
  readonly nativeFactory?: ComputerUseNativeFactory
  /** Required application access presenter; same session-only semantics as the read runtime. */
  readonly presentApplicationAccess: PresentApplicationAccess
  /** Required session system-input presenter; exact 'granted' | 'denied' | 'dismissed'. */
  readonly presentSystemInputAccess: PresentSystemInputAccess
}

export interface DesktopControlledComputerUseRuntimeOptions extends ControlledRuntimeInputGateOptions {
  readonly native?: ComputerUseNativePort
  readonly nativeFactory?: ComputerUseNativeFactory
  /** Separate controlled-application grant file/store used for allow-always/deny-always. */
  readonly grants: string | ComputerUseGrantStore
  /** Required Desktop application decision presenter; five exact literals as in read-only Desktop. */
  readonly presentApplicationDecision: PresentApplicationDecision
  /** Required Desktop system-input presenter; exact 'granted' | 'denied' | 'dismissed'. */
  readonly presentSystemInputDecision: PresentSystemInputDecision
}

/** Controlled runtime: cua_observe plus the single-action cua_control tool. */
export interface ControlledComputerUseRuntime {
  readonly enabled: true
  readonly mode: 'control'
  readonly toolPackage: ComputerUseToolPackage
  bindImagePublisher(publisher: ComputerUseImagePublisher): void
  getCapabilities(): Promise<ComputerUseCapabilitiesReport>
  /** Drops in-memory app session grants and system-input approvals; the next system action asks again. */
  revoke(): void
  /** Idempotent: drains sessions, refuses new work and disposes the native port once. */
  close(): Promise<void>
}

/** Production Desktop controlled runtime with a separate durable application grant store. */
export interface DesktopControlledComputerUseRuntime extends ControlledComputerUseRuntime {
  getGrantStatus(): GrantLoadStatus
}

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

const MAX_APPLICATION_NAME = 200
const MAX_EXECUTABLE_PATH = 512
const MAX_EXECUTABLE_PATHS = 16
const ANSI_ESCAPE =
  /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\)?|[()][0-2A-Za-z]|[@-_])/g
const CONTROL_OR_BIDI = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g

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

function sanitizeDisplayText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') return ''
  const cleaned = value
    .replace(ANSI_ESCAPE, ' ')
    .replace(CONTROL_OR_BIDI, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const characters = Array.from(cleaned)
  if (characters.length <= maxLength) return cleaned
  return characters.slice(0, maxLength - 1).join('').trimEnd() + '\u2026'
}

/**
 * Build the presenter payload from the selector only: a sanitized display name
 * and sanitized executable paths. Opaque ids, AUMIDs and unrelated selector
 * fields are never shown or forwarded.
 */
function applicationAccessInfo(selector: unknown): ApplicationAccessInfo {
  const name = sanitizeDisplayText(safeGet(selector, 'name'), MAX_APPLICATION_NAME) || '(unnamed application)'
  const attributes = safeGet(selector, 'attributes')
  const rawPaths = safeGet(attributes, 'executable')
  const paths: string[] = []
  const seen = new Set<string>()
  if (Array.isArray(rawPaths)) {
    for (const raw of rawPaths) {
      if (paths.length >= MAX_EXECUTABLE_PATHS) break
      if (typeof raw !== 'string') continue
      const cleaned = sanitizeDisplayText(raw, MAX_EXECUTABLE_PATH)
      if (cleaned.length === 0) continue
      const key = cleaned.toLowerCase()
      if (seen.has(key)) continue
      seen.add(key)
      paths.push(cleaned)
    }
  }
  return Object.freeze({ name, executablePaths: Object.freeze(paths) })
}

function errorOutput(code: string, message: string): ComputerUseToolOutput {
  return { errorCode: code, content: JSON.stringify({ status: 'error', errorCode: code, message }) }
}

function unknownToolOutput(): ComputerUseToolOutput {
  return errorOutput('CUA_UNKNOWN_TOOL', HOST_ERROR_MESSAGES.CUA_UNKNOWN_TOOL)
}

function screenshotPublishUnavailableOutput(): ComputerUseToolOutput {
  return errorOutput(CUA_SCREENSHOT_PUBLISH_UNAVAILABLE, CUA_SCREENSHOT_PUBLISH_UNAVAILABLE_MESSAGE)
}

function screenshotPublishFailedOutput(): ComputerUseToolOutput {
  return errorOutput(CUA_SCREENSHOT_PUBLISH_FAILED, CUA_SCREENSHOT_PUBLISH_FAILED_MESSAGE)
}

function providerErrorOutput(): ComputerUseToolOutput {
  return errorOutput('CUA_PROVIDER_ERROR', HOST_ERROR_MESSAGES.CUA_PROVIDER_ERROR)
}

type ReadOnlyToolOutput = ComputerUseToolOutput & {
  readonly images?: readonly ComputerUseImageReference[]
}

function toolContextInfo(
  context: ComputerUseToolContext,
): { readonly sessionId: string; readonly signal: AbortSignal | undefined } | undefined {
  try {
    const sessionId: unknown = context?.sessionId
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined
    const rawSignal: unknown = context?.signal
    let signal: AbortSignal | undefined
    if (
      typeof rawSignal === 'object' &&
      rawSignal !== null &&
      typeof (rawSignal as { aborted?: unknown }).aborted === 'boolean'
    ) {
      signal = rawSignal as AbortSignal
    }
    return { sessionId, signal }
  } catch {
    return undefined
  }
}

// Only one successful image fingerprint is retained per mounted service.
// Never use it to skip a native read, consent, lock state or geometry check.
const lastImage = new WeakMap<ComputerUseToolService, { scope: string; digest: string; time: number }>()

async function executeScreenshot(
  inner: ComputerUseToolService,
  name: string,
  args: Readonly<Record<string, unknown>>,
  context: ComputerUseToolContext,
  screenshots: ScreenshotCapturePipeline,
): Promise<ReadOnlyToolOutput> {
  // Fail closed before opening a host session or reaching the native provider.
  const publisher = screenshots.getPublisher()
  if (publisher === undefined) return screenshotPublishUnavailableOutput()
  const info = toolContextInfo(context)
  if (info === undefined) return errorOutput('CUA_INVALID_CONTEXT', HOST_ERROR_MESSAGES.CUA_INVALID_CONTEXT)
  const callContext = screenshots.createCallContext(info.sessionId, true)
  const previous = lastImage.get(inner)
  lastImage.delete(inner)
  try {
    const { showDiff, ...request } = args
    if (showDiff !== undefined && typeof showDiff !== 'boolean')
      return errorOutput('INVALID_ARGUMENT', HOST_ERROR_MESSAGES.INVALID_ARGUMENT)
    if (request.action !== 'getScreenshot')
      return errorOutput('INVALID_ARGUMENT', HOST_ERROR_MESSAGES.INVALID_ARGUMENT)
    let result: ComputerUseToolOutput
    try {
      result = await screenshots.run(callContext, () => inner.execute(name, request, context))
    } catch {
      return providerErrorOutput()
    }
    // Only a confirmed successful getScreenshot result may publish images.
    if (result.errorCode !== undefined) return result
    let parsed: unknown
    try {
      parsed = JSON.parse(result.content)
    } catch {
      return screenshotPublishFailedOutput()
    }
    const capture = screenshots.claimCapture(callContext, safeGet(parsed, 'attachment'))
    if (
      capture === undefined ||
      safeGet(parsed, 'width') !== capture.width ||
      safeGet(parsed, 'height') !== capture.height
    ) {
      return screenshotPublishFailedOutput()
    }
    if (info.signal?.aborted) return screenshotPublishFailedOutput()
    const key = JSON.stringify([info.sessionId, request.appHandle, request.windowId, capture.width, capture.height])
    const now = performance.now()
    if (showDiff && previous?.scope === key && now - previous.time < 30000 &&
        createHash('sha256').update(capture.png).digest('hex') === previous.digest) {
      // Keep the original timestamp so a steady screen still gets refreshed.
      lastImage.set(inner, previous)
      return { content: JSON.stringify({ unchanged: true, width: capture.width, height: capture.height }) }
    }
    let images: readonly ComputerUseImageReference[]
    try {
      images = await screenshots.publishCapture(publisher, info.sessionId, capture, info.signal)
    } catch {
      return screenshotPublishFailedOutput()
    }
    lastImage.set(inner, { scope: key, digest: images[0]!.sha256, time: now })
    return { ...result, images }
  } catch {
    return screenshotPublishFailedOutput()
  } finally {
    screenshots.release(callContext)
  }
}

/**
 * Derive the single read-only observe tool from the host package metadata.
 * The advertised JSON schema and runtime filtering come from the same list.
 */
function observeMetadata(
  tools: readonly ComputerUseToolMetadata[],
  description: string,
): ComputerUseToolMetadata {
  const observe = tools.find((tool) => tool.definition.name === 'cua_observe')
  if (observe === undefined || observe.effect !== 'read' || observe.requiresLiveAdmission !== true) {
    throw new Error('The computer-use host did not provide the required read-only observe tool.')
  }
  const sourceSchema = observe.definition.inputSchema
  const sourceProperties = safeGet(sourceSchema, 'properties')
  const sourceAction = safeGet(sourceProperties, 'action')
  if (!isObject(sourceProperties) || !isObject(sourceAction) || !Array.isArray(sourceAction.enum)) {
    throw new Error('The computer-use observe tool schema is not compatible with the read-only runtime.')
  }
  const inputSchema: Readonly<Record<string, unknown>> = Object.freeze({
    ...sourceSchema,
    properties: Object.freeze({
      ...sourceProperties,
      action: Object.freeze({ ...sourceAction, enum: Object.freeze([...READ_ONLY_OBSERVE_ACTIONS]) }),
    }),
  })
  return Object.freeze({
    definition: Object.freeze({
      name: 'cua_observe',
      description,
      inputSchema,
    }),
    effect: 'read',
    requiresLiveAdmission: true,
  })
}

function readOnlyObserveMetadata(tools: readonly ComputerUseToolMetadata[]): ComputerUseToolMetadata {
  return observeMetadata(tools, READ_ONLY_OBSERVE_DESCRIPTION)
}

function wrapReadOnlyToolPackage(
  innerPackage: ComputerUseToolPackage,
  screenshots: ScreenshotCapturePipeline,
): ReadOnlyToolPackage {
  const tools = Object.freeze([readOnlyObserveMetadata(innerPackage.tools)])
  return Object.freeze({
    id: 'computer-use' as const,
    tools,
    async mount(scope: ComputerUseToolScope): Promise<ComputerUseToolService> {
      const inner = await innerPackage.mount(scope)
      return Object.freeze({
        async execute(
          name: string,
          args: Readonly<Record<string, unknown>>,
          context: ComputerUseToolContext,
        ): Promise<ComputerUseToolOutput> {
          // Enforce against the same tool set that is advertised above.
          if (name !== tools[0]!.definition.name) return unknownToolOutput()
          let action: unknown
          try {
            action = safeGet(args, 'action')
          } catch {
            action = undefined
          }
          if (action === 'getScreenshot') {
            return executeScreenshot(inner, name, args, context, screenshots)
          }
          try {
            return await inner.execute(name, args, context)
          } catch {
            // The host service never throws; keep the wrapper fail-closed if an
            // injected or future implementation violates that contract.
            return providerErrorOutput()
          }
        },
      })
    },
  })
}

function wrapControlledToolPackage(
  innerPackage: ComputerUseToolPackage,
  screenshots: ScreenshotCapturePipeline,
): ComputerUseToolPackage {
  const observe = observeMetadata(innerPackage.tools, CONTROLLED_OBSERVE_DESCRIPTION)
  const control = innerPackage.tools.find((tool) => tool.definition.name === 'cua_control')
  if (
    control === undefined ||
    control.effect !== 'execute' ||
    control.confirmEachCall !== true ||
    control.requiresLiveAdmission !== true
  ) {
    throw new Error('The computer-use host did not provide the required controlled action tool.')
  }
  const tools = Object.freeze([observe, Object.freeze({
    definition: Object.freeze({
      name: control.definition.name,
      description: control.definition.description,
      inputSchema: control.definition.inputSchema,
    }),
    effect: control.effect,
    confirmEachCall: control.confirmEachCall,
    requiresLiveAdmission: control.requiresLiveAdmission,
  } satisfies ComputerUseToolMetadata)])
  return Object.freeze({
    id: 'computer-use-control' as const,
    tools,
    async mount(scope: ComputerUseToolScope): Promise<ComputerUseToolService> {
      const inner = await innerPackage.mount(scope)
      return Object.freeze({
        async execute(
          name: string,
          args: Readonly<Record<string, unknown>>,
          context: ComputerUseToolContext,
        ): Promise<ComputerUseToolOutput> {
          if (name === 'cua_control') {
            try {
              return await inner.execute(name, args, context)
            } catch {
              return providerErrorOutput()
            }
          }
          if (name !== observe.definition.name) return unknownToolOutput()
          let action: unknown
          try {
            action = safeGet(args, 'action')
          } catch {
            action = undefined
          }
          if (action === 'getScreenshot') {
            return executeScreenshot(inner, name, args, context, screenshots)
          }
          try {
            return await inner.execute(name, args, context)
          } catch {
            return providerErrorOutput()
          }
        },
      })
    },
  })
}

function decorateToolPackage(packageValue: ReadOnlyToolPackage, desktop: boolean): ReadOnlyToolPackage {
  const decorated = {
    ...packageValue,
    label: COMPUTER_USE_EXTENSION_LABEL,
    description: COMPUTER_USE_EXTENSION_DESCRIPTION,
    // The explicit CLI runtime stays always-on for its one ask invocation and
    // is never filtered by workspace extension preferences. Only the Desktop
    // package is a workspace extension, defaulting to off.
    ...(desktop ? { defaultEnabled: false } : { workspaceExtension: false }),
  }
  return Object.freeze(decorated)
}

function decorateControlledToolPackage(
  packageValue: ComputerUseToolPackage,
  desktop: boolean,
): ComputerUseToolPackage {
  const decorated = {
    ...packageValue,
    label: COMPUTER_USE_CONTROL_EXTENSION_LABEL,
    description: COMPUTER_USE_CONTROL_EXTENSION_DESCRIPTION,
    ...(desktop
      ? {
          defaultEnabled: false,
          requires: COMPUTER_USE_CONTROL_EXTENSION_METADATA.requires,
          supersedes: COMPUTER_USE_CONTROL_EXTENSION_METADATA.supersedes,
          internal: COMPUTER_USE_CONTROL_EXTENSION_METADATA.internal,
        }
      : { workspaceExtension: false }),
  }
  return Object.freeze(decorated) as ComputerUseToolPackage
}

interface RuntimeAssembly<T extends ComputerUseToolPackage = ComputerUseToolPackage> {
  readonly host: ComputerUseHost
  readonly toolPackage: T
  readonly sessionConversations: Set<string>
  readonly trackScope: (scope: ConsentScope) => void
}

function assembleReadOnlyRuntime(
  native: ComputerUseNativePort,
  presenter: ComputerUsePresenter,
  screenshots: ScreenshotCapturePipeline,
  consentStore?: ConsentStore,
): RuntimeAssembly<ReadOnlyToolPackage> {
  const host: ComputerUseHost = createComputerUseHost({
    native,
    presenter,
    allowSystemInput: false,
    ...(consentStore === undefined ? {} : { consentStore }),
  })
  const innerPackage = createComputerUseToolPackage({ host })
  if (innerPackage === undefined) {
    throw new Error('The computer-use host did not offer the read-only tool package.')
  }
  const toolPackage = wrapReadOnlyToolPackage(innerPackage, screenshots)

  // Conversation ids whose session-only grants this runtime may have caused.
  const sessionConversations = new Set<string>()
  const trackScope = (scope: ConsentScope): void => {
    if (typeof scope !== 'object' || scope === null) return
    try {
      if (scope.delegated === true) {
        if (typeof scope.rootConversationId === 'string' && scope.rootConversationId.length > 0) {
          sessionConversations.add(scope.rootConversationId)
        }
      } else if (typeof scope.conversationId === 'string' && scope.conversationId.length > 0) {
        sessionConversations.add(scope.conversationId)
      }
    } catch {
      // Scope bookkeeping is best effort; consent still fails closed below.
    }
  }
  return { host, toolPackage, sessionConversations, trackScope }
}

function assembleControlledRuntime(
  native: ComputerUseNativePort,
  presenter: ComputerUsePresenter,
  screenshots: ScreenshotCapturePipeline,
  inputGate: ComputerUseInputGate,
  consentStore?: ConsentStore,
): RuntimeAssembly {
  const host: ComputerUseHost = createComputerUseHost({
    native,
    presenter,
    inputGate,
    allowSystemInput: true,
    ...(consentStore === undefined ? {} : { consentStore }),
  })
  const innerPackage = createControlledComputerUseToolPackage({ host })
  if (innerPackage === undefined) {
    throw new Error('The computer-use host did not offer the controlled tool package.')
  }
  const toolPackage = wrapControlledToolPackage(innerPackage, screenshots)
  const sessionConversations = new Set<string>()
  const trackScope = (scope: ConsentScope): void => {
    if (typeof scope !== 'object' || scope === null) return
    try {
      if (scope.delegated === true) {
        if (typeof scope.rootConversationId === 'string' && scope.rootConversationId.length > 0) {
          sessionConversations.add(scope.rootConversationId)
        }
      } else if (typeof scope.conversationId === 'string' && scope.conversationId.length > 0) {
        sessionConversations.add(scope.conversationId)
      }
    } catch {
      // Scope bookkeeping is best effort; consent still fails closed below.
    }
  }
  return { host, toolPackage, sessionConversations, trackScope }
}

function scopeSessionId(scope: ConsentScope): string {
  if (scope.delegated === true && typeof scope.rootConversationId === 'string' && scope.rootConversationId) {
    return scope.rootConversationId
  }
  return typeof scope.conversationId === 'string' ? scope.conversationId : ''
}

function consentAnswerFor(decision: unknown): ConsentAnswer {
  switch (decision) {
    case 'allow':
      return { decision: 'allow', remember: false }
    case 'allow-always':
      return { decision: 'allow', remember: true }
    case 'deny':
      return { decision: 'deny', remember: false }
    case 'deny-always':
      return { decision: 'deny', remember: true }
    case 'dismissed':
      return { decision: 'dismissed' }
    default:
      // Anything other than an exact known decision literal fails closed.
      return { decision: 'deny', remember: false }
  }
}

/**
 * Resolve the injected native port or build the lazy read-only Windows
 * provider wired to the runtime's bounded screenshot sink. Factory construction
 * is deferred until the first native operation.
 */
function resolveRuntimeNative(
  options: unknown,
  screenshots: ScreenshotCapturePipeline,
  allowInput: boolean,
): ComputerUseNativePort {
  const nativeValue = safeGet(options, 'native')
  const factoryValue = safeGet(options, 'nativeFactory')
  if (nativeValue !== undefined && factoryValue !== undefined) {
    throw new TypeError('Provide either native or nativeFactory, not both.')
  }
  if (nativeValue !== undefined) {
    if (!isNativePort(nativeValue)) throw new TypeError('native must implement the NativeCuaPort methods.')
    return nativeValue
  }
  if (factoryValue !== undefined) {
    if (typeof factoryValue !== 'function') throw new TypeError('nativeFactory must be a function.')
    const factory = factoryValue as ComputerUseNativeFactory
    return createLazyWindowsNativePort(() => {
      const port: unknown = factory(screenshots.saveAttachment)
      if (!isNativePort(port)) throw new TypeError('nativeFactory must return a NativeCuaPort.')
      return port
    })
  }
  return createLazyWindowsNativePort(() =>
    createWindowsNativeCuaPort({ allowInput, saveAttachment: screenshots.saveAttachment }),
  )
}

/**
 * The controlled runtime's quiet-input gate samples the native provider's
 * read-only input-activity feed. A missing or failing sampler is unreadable
 * activity and therefore fails closed (`INPUT_GAP_TIMEOUT`) after the bounded
 * wait. Deterministic fakes may override `now`/`sleep` or inject `inputGate`.
 */
function resolveControlledInputGate(
  native: ComputerUseNativePort,
  options: unknown,
): ComputerUseInputGate {
  const inputGateValue = safeGet(options, 'inputGate')
  if (inputGateValue !== undefined) {
    if (!isObject(inputGateValue) || typeof safeGet(inputGateValue, 'beforeInput') !== 'function') {
      throw new TypeError('inputGate must implement beforeInput.')
    }
    return inputGateValue as unknown as ComputerUseInputGate
  }
  const nowValue = safeGet(options, 'now')
  if (nowValue !== undefined && typeof nowValue !== 'function') {
    throw new TypeError('now must be a function.')
  }
  const sleepValue = safeGet(options, 'sleep')
  if (sleepValue !== undefined && typeof sleepValue !== 'function') {
    throw new TypeError('sleep must be a function.')
  }
  const now = nowValue as (() => number) | undefined
  const sleep = sleepValue as ((ms: number) => void | Promise<void>) | undefined
  return createComputerUseInputGate({
    sample: async (): Promise<InputActivity | null> => {
      const sampler = safeGet(native, 'getInputActivity')
      if (typeof sampler !== 'function') return null
      try {
        return (await (sampler as () => unknown).call(native)) as InputActivity | null
      } catch {
        return null
      }
    },
    ...(now === undefined ? {} : { now }),
    ...(sleep === undefined ? {} : { sleep }),
    policy: { quietForMs: 500, maxWaitMs: 2000, events: 'all' },
  })
}

function systemInputAnswerFor(value: unknown): SystemInputAnswer {
  if (value === 'granted' || value === 'denied' || value === 'dismissed') return value
  return 'denied'
}

/**
 * Assemble the production read-only computer-use runtime for an explicit
 * opt-in host. Construction validates options and builds the gated host,
 * presenter adapter and filtered tool package without calling any native
 * method, spawning PowerShell or showing a prompt. Native work starts only
 * when a tool is executed (or getCapabilities() is called explicitly).
 *
 * The host always receives allowSystemInput: false, no system-input presenter
 * and no input gate approval override. Input tools are never advertised and
 * their execution is rejected before the host tool service is reached.
 */
export function createReadOnlyComputerUseRuntime(
  options: ReadOnlyComputerUseRuntimeOptions,
): ReadOnlyComputerUseRuntime {
  if (!isObject(options)) throw new TypeError('Computer-use runtime options must be an object.')
  const presentValue = safeGet(options, 'presentApplicationAccess')
  if (typeof presentValue !== 'function') {
    throw new TypeError('presentApplicationAccess must be a function.')
  }
  const present = presentValue as PresentApplicationAccess
  const screenshots = new ScreenshotCapturePipeline()
  const native = resolveRuntimeNative(options, screenshots, false)

  let trackScope: (scope: ConsentScope) => void = () => {}
  const presenter: ComputerUsePresenter = {
    async requestApplicationAccess(request: ApplicationAccessRequest): Promise<ConsentAnswer> {
      let allowed = false
      try {
        trackScope(request.scope)
        allowed = (await present(applicationAccessInfo(request.selector))) === true
      } catch {
        allowed = false
      }
      // Session-only: remember is always false, so the host ConsentStore keeps
      // this decision in memory for this conversation and never persists it.
      return allowed ? { decision: 'allow', remember: false } : { decision: 'deny', remember: false }
    },
  }

  const assembled = assembleReadOnlyRuntime(native, presenter, screenshots)
  const { host, sessionConversations } = assembled
  trackScope = assembled.trackScope
  const toolPackage = decorateToolPackage(assembled.toolPackage, false)

  let closePromise: Promise<void> | undefined
  return Object.freeze({
    enabled: true as const,
    mode: 'read' as const,
    toolPackage,
    bindImagePublisher: (publisher: ComputerUseImagePublisher): void => {
      screenshots.bindPublisher(publisher)
    },
    getCapabilities: () => host.getCapabilities(),
    revoke(): void {
      for (const conversationId of [...sessionConversations]) {
        try {
          host.consentStore.closeConversation(conversationId)
        } catch {
          // Revocation of one conversation must not block the others.
        }
      }
      sessionConversations.clear()
    },
    close(): Promise<void> {
      if (closePromise === undefined) {
        screenshots.close()
        closePromise = host.dispose().finally(() => {
          sessionConversations.clear()
        })
      }
      return closePromise
    },
  })
}

/**
 * Production Desktop factory. Adds durable "always allow"/"always deny"
 * grants on top of the filtered cua_observe-only read-only runtime.
 *
 * - The versioned grant file is loaded once before the runtime is returned.
 *   Missing files start empty; corrupt, unreadable or unknown-version files
 *   fail closed by ignoring every saved decision (the operator is asked again).
 * - Saved decisions are written atomically before a remember answer is
 *   acknowledged. If the durable write fails, an allow-always degrades to a
 *   session-only allow and a deny-always degrades to a one-request deny; the
 *   runtime never claims a decision was saved when it was not.
 * - Construction calls no native method and shows no prompt. Native work starts
 *   only when the tool executes (or getCapabilities() is called explicitly).
 * - The returned tool package carries defaultEnabled: false plus label and
 *   description metadata for the generic workspace extension catalog.
 */
export async function createDesktopComputerUseRuntime(
  options: DesktopComputerUseRuntimeOptions,
): Promise<DesktopComputerUseRuntime> {
  if (!isObject(options)) throw new TypeError('Computer-use runtime options must be an object.')
  const presentValue = safeGet(options, 'presentApplicationDecision')
  if (typeof presentValue !== 'function') {
    throw new TypeError('presentApplicationDecision must be a function.')
  }
  const screenshots = new ScreenshotCapturePipeline()
  const native = resolveRuntimeNative(options, screenshots, false)
  const grantsValue = safeGet(options, 'grants')
  let grantStore: ComputerUseGrantStore
  if (typeof grantsValue === 'string') {
    try {
      grantStore = createFileComputerUseGrantStore(grantsValue)
    } catch {
      throw new TypeError('grants must be a non-empty file path.')
    }
  } else if (
    isObject(grantsValue) &&
    typeof safeGet(grantsValue, 'load') === 'function' &&
    typeof safeGet(grantsValue, 'save') === 'function'
  ) {
    grantStore = grantsValue as unknown as ComputerUseGrantStore
  } else {
    throw new TypeError('grants must be a file path or a grant store with load and save.')
  }
  const present = presentValue as PresentApplicationDecision

  let initialSaved: readonly SavedDecision[] = []
  let grantStatus: GrantLoadStatus = 'unavailable'
  try {
    const loaded = await grantStore.load()
    const status = safeGet(loaded, 'status')
    const decisions = safeGet(loaded, 'decisions')
    if (status === 'ok' && Array.isArray(decisions)) {
      // Validate through ConsentStore so malformed injected stores also fail closed.
      initialSaved = new ConsentStore({ saved: decisions as SavedDecision[] }).saved()
      grantStatus = 'ok'
    } else if (status === 'missing' || status === 'corrupt' || status === 'unavailable') {
      grantStatus = status
    }
  } catch {
    initialSaved = []
    grantStatus = 'unavailable'
  }
  const store = new ConsentStore({ saved: initialSaved })

  // Authoritative copy of what has been durably saved. Compute + save is
  // serialized so concurrent remember decisions never lose an earlier update.
  let durableSaved: readonly SavedDecision[] = initialSaved
  let persistTail: Promise<void> = Promise.resolve()
  async function rememberDecision(
    selector: unknown,
    scope: ConsentScope,
    decision: 'allow' | 'deny',
  ): Promise<boolean> {
    const run = persistTail.then(async () => {
      const trial = new ConsentStore({ saved: durableSaved })
      trial.decide(selector as Parameters<ConsentStore['decide']>[0], scope, decision, true)
      const next = trial.saved().map((record) => ({
        ...record,
        name: sanitizeDisplayText(record.name, MAX_APPLICATION_NAME) || '(unnamed application)',
      }))
      await grantStore.save(next)
      durableSaved = next
    })
    persistTail = run.then(
      () => {},
      () => {},
    )
    try {
      await run
      grantStatus = 'ok'
      return true
    } catch {
      return false
    }
  }

  let trackScope: (scope: ConsentScope) => void = () => {}
  const presenter: ComputerUsePresenter = {
    async requestApplicationAccess(request: ApplicationAccessRequest): Promise<ConsentAnswer> {
      try {
        trackScope(request.scope)
      } catch {
        // Scope bookkeeping is best effort; consent still fails closed below.
      }
      let raw: unknown
      try {
        raw = await present(
          Object.freeze({
            ...applicationAccessInfo(request.selector),
            requestId: randomUUID(),
            sessionId: scopeSessionId(request.scope),
          }),
        )
      } catch {
        raw = 'deny'
      }
      const answer = consentAnswerFor(raw)
      if (answer.decision === 'dismissed' || !answer.remember) return answer
      const saved = await rememberDecision(request.selector, request.scope, answer.decision)
      // Only acknowledge "remember" after the atomic write succeeded.
      return saved ? answer : { decision: answer.decision, remember: false }
    },
  }

  const assembled = assembleReadOnlyRuntime(native, presenter, screenshots, store)
  const { host, sessionConversations } = assembled
  trackScope = assembled.trackScope
  const toolPackage = decorateToolPackage(assembled.toolPackage, true)

  let closePromise: Promise<void> | undefined
  return Object.freeze({
    enabled: true as const,
    mode: 'read' as const,
    toolPackage,
    bindImagePublisher: (publisher: ComputerUseImagePublisher): void => {
      screenshots.bindPublisher(publisher)
    },
    getCapabilities: () => host.getCapabilities(),
    getGrantStatus: () => grantStatus,
    revoke(): void {
      for (const conversationId of [...sessionConversations]) {
        try {
          host.consentStore.closeConversation(conversationId)
        } catch {
          // Revocation of one conversation must not block the others.
        }
      }
      sessionConversations.clear()
    },
    close(): Promise<void> {
      if (closePromise === undefined) {
        screenshots.close()
        closePromise = (async () => {
          try {
            await host.dispose()
          } finally {
            await persistTail.catch(() => {})
            sessionConversations.clear()
          }
        })()
      }
      return closePromise
    },
  })
}

async function askSystemInput(
  present: PresentSystemInputAccess,
  request: SystemInputRequest,
  trackScope: (scope: ConsentScope) => void,
): Promise<SystemInputAnswer> {
  try {
    trackScope(request.scope)
  } catch {
    // Scope bookkeeping is best effort; consent still fails closed below.
  }
  let raw: unknown
  try {
    const info: SystemInputAccessInfo = Object.freeze({
      requestId: randomUUID(),
      sessionId: scopeSessionId(request.scope),
    })
    raw = await present(info)
  } catch {
    raw = undefined
  }
  return systemInputAnswerFor(raw)
}

/**
 * Assemble the controlled computer-use runtime for an explicit opt-in host.
 *
 * - Only this factory builds a host with `allowSystemInput: true` plus the
 *   quiet-input gate and system-input presenter. Construction validates options
 *   and creates the lazy native adapter, host, presenters and two-tool package
 *   without calling any native method or showing any prompt.
 * - `cua_observe` is read-only and publishes screenshots through the same
 *   bounded pipeline as the read runtime. `cua_control` executes exactly one
 *   closed-set action per call with per-call confirmation; the model cannot
 *   choose a background/non-system route or launch/toggle/key-event/paste.
 * - Session system-input approval is asked once per session and cached by the
 *   host; denials (including dismissed, thrown or malformed answers) are sticky
 *   until `revoke()` or a new session.
 */
export function createControlledComputerUseRuntime(
  options: ControlledComputerUseRuntimeOptions,
): ControlledComputerUseRuntime {
  if (!isObject(options)) throw new TypeError('Computer-use runtime options must be an object.')
  const presentAppValue = safeGet(options, 'presentApplicationAccess')
  if (typeof presentAppValue !== 'function') {
    throw new TypeError('presentApplicationAccess must be a function.')
  }
  const presentSystemValue = safeGet(options, 'presentSystemInputAccess')
  if (typeof presentSystemValue !== 'function') {
    throw new TypeError('presentSystemInputAccess must be a function.')
  }
  const presentApp = presentAppValue as PresentApplicationAccess
  const presentSystem = presentSystemValue as PresentSystemInputAccess
  const screenshots = new ScreenshotCapturePipeline()
  const native = resolveRuntimeNative(options, screenshots, true)
  const inputGate = resolveControlledInputGate(native, options)

  let trackScope: (scope: ConsentScope) => void = () => {}
  const presenter: ComputerUsePresenter = {
    async requestApplicationAccess(request: ApplicationAccessRequest): Promise<ConsentAnswer> {
      let allowed = false
      try {
        trackScope(request.scope)
        allowed = (await presentApp(applicationAccessInfo(request.selector))) === true
      } catch {
        allowed = false
      }
      return allowed ? { decision: 'allow', remember: false } : { decision: 'deny', remember: false }
    },
    async requestSystemInput(request: SystemInputRequest): Promise<SystemInputAnswer> {
      return askSystemInput(presentSystem, request, (scope) => trackScope(scope))
    },
  }

  const assembled = assembleControlledRuntime(native, presenter, screenshots, inputGate)
  const { host, sessionConversations } = assembled
  trackScope = assembled.trackScope
  const toolPackage = decorateControlledToolPackage(assembled.toolPackage, false)

  let closePromise: Promise<void> | undefined
  return Object.freeze({
    enabled: true as const,
    mode: 'control' as const,
    toolPackage,
    bindImagePublisher: (publisher: ComputerUseImagePublisher): void => {
      screenshots.bindPublisher(publisher)
    },
    getCapabilities: () => host.getCapabilities(),
    revoke(): void {
      for (const conversationId of [...sessionConversations]) {
        try {
          host.consentStore.closeConversation(conversationId)
        } catch {
          // Revocation of one conversation must not block the others.
        }
      }
      sessionConversations.clear()
      host.revokeSystemInput()
    },
    close(): Promise<void> {
      if (closePromise === undefined) {
        screenshots.close()
        closePromise = host.dispose().finally(() => {
          sessionConversations.clear()
        })
      }
      return closePromise
    },
  })
}

/**
 * Production Desktop controlled factory. Application access decisions use the
 * caller-supplied controlled grant store (five exact literals, same durable
 * allow-always/deny-always behavior as read-only Desktop). System-input
 * approval is session-only with exact `granted` | `denied` | `dismissed`
 * answers and is never persisted. Construction loads grants but calls no
 * native method and shows no prompt.
 */
export async function createDesktopControlledComputerUseRuntime(
  options: DesktopControlledComputerUseRuntimeOptions,
): Promise<DesktopControlledComputerUseRuntime> {
  if (!isObject(options)) throw new TypeError('Computer-use runtime options must be an object.')
  const presentValue = safeGet(options, 'presentApplicationDecision')
  if (typeof presentValue !== 'function') {
    throw new TypeError('presentApplicationDecision must be a function.')
  }
  const presentSystemValue = safeGet(options, 'presentSystemInputDecision')
  if (typeof presentSystemValue !== 'function') {
    throw new TypeError('presentSystemInputDecision must be a function.')
  }
  const present = presentValue as PresentApplicationDecision
  const presentSystem = presentSystemValue as PresentSystemInputDecision
  const screenshots = new ScreenshotCapturePipeline()
  const native = resolveRuntimeNative(options, screenshots, true)
  const inputGate = resolveControlledInputGate(native, options)

  const grantsValue = safeGet(options, 'grants')
  let grantStore: ComputerUseGrantStore
  if (typeof grantsValue === 'string') {
    try {
      grantStore = createFileComputerUseGrantStore(grantsValue)
    } catch {
      throw new TypeError('grants must be a non-empty file path.')
    }
  } else if (
    isObject(grantsValue) &&
    typeof safeGet(grantsValue, 'load') === 'function' &&
    typeof safeGet(grantsValue, 'save') === 'function'
  ) {
    grantStore = grantsValue as unknown as ComputerUseGrantStore
  } else {
    throw new TypeError('grants must be a file path or a grant store with load and save.')
  }

  let initialSaved: readonly SavedDecision[] = []
  let grantStatus: GrantLoadStatus = 'unavailable'
  try {
    const loaded = await grantStore.load()
    const status = safeGet(loaded, 'status')
    const decisions = safeGet(loaded, 'decisions')
    if (status === 'ok' && Array.isArray(decisions)) {
      initialSaved = new ConsentStore({ saved: decisions as SavedDecision[] }).saved()
      grantStatus = 'ok'
    } else if (status === 'missing' || status === 'corrupt' || status === 'unavailable') {
      grantStatus = status
    }
  } catch {
    initialSaved = []
    grantStatus = 'unavailable'
  }
  const store = new ConsentStore({ saved: initialSaved })

  let durableSaved: readonly SavedDecision[] = initialSaved
  let persistTail: Promise<void> = Promise.resolve()
  async function rememberDecision(
    selector: unknown,
    scope: ConsentScope,
    decision: 'allow' | 'deny',
  ): Promise<boolean> {
    const run = persistTail.then(async () => {
      const trial = new ConsentStore({ saved: durableSaved })
      trial.decide(selector as Parameters<ConsentStore['decide']>[0], scope, decision, true)
      const next = trial.saved().map((record) => ({
        ...record,
        name: sanitizeDisplayText(record.name, MAX_APPLICATION_NAME) || '(unnamed application)',
      }))
      await grantStore.save(next)
      durableSaved = next
    })
    persistTail = run.then(
      () => {},
      () => {},
    )
    try {
      await run
      grantStatus = 'ok'
      return true
    } catch {
      return false
    }
  }

  let trackScope: (scope: ConsentScope) => void = () => {}
  const presenter: ComputerUsePresenter = {
    async requestApplicationAccess(request: ApplicationAccessRequest): Promise<ConsentAnswer> {
      try {
        trackScope(request.scope)
      } catch {
        // Scope bookkeeping is best effort; consent still fails closed below.
      }
      let raw: unknown
      try {
        raw = await present(
          Object.freeze({
            ...applicationAccessInfo(request.selector),
            requestId: randomUUID(),
            sessionId: scopeSessionId(request.scope),
          }),
        )
      } catch {
        raw = 'deny'
      }
      const answer = consentAnswerFor(raw)
      if (answer.decision === 'dismissed' || !answer.remember) return answer
      const saved = await rememberDecision(request.selector, request.scope, answer.decision)
      return saved ? answer : { decision: answer.decision, remember: false }
    },
    async requestSystemInput(request: SystemInputRequest): Promise<SystemInputAnswer> {
      return askSystemInput(presentSystem, request, (scope) => trackScope(scope))
    },
  }

  const assembled = assembleControlledRuntime(native, presenter, screenshots, inputGate, store)
  const { host, sessionConversations } = assembled
  trackScope = assembled.trackScope
  const toolPackage = decorateControlledToolPackage(assembled.toolPackage, true)

  let closePromise: Promise<void> | undefined
  return Object.freeze({
    enabled: true as const,
    mode: 'control' as const,
    toolPackage,
    bindImagePublisher: (publisher: ComputerUseImagePublisher): void => {
      screenshots.bindPublisher(publisher)
    },
    getCapabilities: () => host.getCapabilities(),
    getGrantStatus: () => grantStatus,
    revoke(): void {
      for (const conversationId of [...sessionConversations]) {
        try {
          host.consentStore.closeConversation(conversationId)
        } catch {
          // Revocation of one conversation must not block the others.
        }
      }
      sessionConversations.clear()
      host.revokeSystemInput()
    },
    close(): Promise<void> {
      if (closePromise === undefined) {
        screenshots.close()
        closePromise = (async () => {
          try {
            await host.dispose()
          } finally {
            await persistTail.catch(() => {})
            sessionConversations.clear()
          }
        })()
      }
      return closePromise
    },
  })
}
