import type { ConsentAnswer, ConsentScope } from '@ih-neo/computer-use'
import {
  HOST_ERROR_MESSAGES,
  createComputerUseHost,
  createComputerUseToolPackage,
  type ApplicationAccessRequest,
  type ComputerUseCapabilitiesReport,
  type ComputerUseHost,
  type ComputerUseNativePort,
  type ComputerUsePresenter,
  type ComputerUseToolContext,
  type ComputerUseToolMetadata,
  type ComputerUseToolOutput,
  type ComputerUseToolPackage,
  type ComputerUseToolScope,
  type ComputerUseToolService,
} from '@ih-neo/computer-use-host'
import { createLazyWindowsNativePort } from './lazy-windows-native.ts'

/** Stable error code when a caller asks the read-only runtime for a screenshot. */
export const CUA_SCREENSHOT_UNAVAILABLE = 'CUA_SCREENSHOT_UNAVAILABLE'
/** Fixed message paired with CUA_SCREENSHOT_UNAVAILABLE. */
export const CUA_SCREENSHOT_UNAVAILABLE_MESSAGE =
  'Screenshots are not available in this read-only computer-use runtime. Use accessibility observations instead.'

/** The only cua_observe actions this runtime advertises and supports. */
export const READ_ONLY_OBSERVE_ACTIONS = Object.freeze([
  'getCapabilities',
  'listApps',
  'findApps',
  'getApp',
  'listWindows',
  'getAccessibilityTree',
] as const)

export const READ_ONLY_OBSERVE_DESCRIPTION =
  'Experimental read-only computer-use observation, offered only when the host explicitly enables the read-only runtime. ' +
  'Requires live admission. Supports getCapabilities, listApps, findApps, getApp, listWindows and getAccessibilityTree. ' +
  'getApp requests access to a new application and may prompt the operator for this session only. ' +
  'Use the returned opaque appHandle and windowId tokens in later calls. ' +
  'Screenshots, input actions and application launch or activation are not offered.'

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

export interface ReadOnlyComputerUseRuntimeOptions {
  /**
   * Injected read-only native port (may include dispose). When omitted, the
   * Windows read-only provider is created lazily on the first native operation.
   */
  readonly native?: ComputerUseNativePort
  /** Required human/operator decision surface. It must be provided by the host. */
  readonly presentApplicationAccess: PresentApplicationAccess
}

export interface ReadOnlyComputerUseRuntime {
  readonly enabled: true
  readonly mode: 'read'
  /** Filtered SessionTool package: static metadata offers only cua_observe. */
  readonly toolPackage: ComputerUseToolPackage
  /** Queries the provider (and may start its worker); never called at construction. */
  getCapabilities(): Promise<ComputerUseCapabilitiesReport>
  /** Drops this runtime's in-memory session application grants. Does not interrupt active work. */
  revoke(): void
  /** Idempotent: drains sessions, refuses new work and disposes the native port once. */
  close(): Promise<void>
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

function screenshotUnavailableOutput(): ComputerUseToolOutput {
  return errorOutput(CUA_SCREENSHOT_UNAVAILABLE, CUA_SCREENSHOT_UNAVAILABLE_MESSAGE)
}

function providerErrorOutput(): ComputerUseToolOutput {
  return errorOutput('CUA_PROVIDER_ERROR', HOST_ERROR_MESSAGES.CUA_PROVIDER_ERROR)
}

/**
 * Derive the single read-only observe tool from the host package metadata.
 * The advertised JSON schema and runtime filtering come from the same list.
 */
function readOnlyObserveMetadata(tools: readonly ComputerUseToolMetadata[]): ComputerUseToolMetadata {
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
      description: READ_ONLY_OBSERVE_DESCRIPTION,
      inputSchema,
    }),
    effect: 'read',
    requiresLiveAdmission: true,
  })
}

function wrapReadOnlyToolPackage(innerPackage: ComputerUseToolPackage): ComputerUseToolPackage {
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
          if (action === 'getScreenshot') return screenshotUnavailableOutput()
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
  const nativeValue = safeGet(options, 'native')
  const presentValue = safeGet(options, 'presentApplicationAccess')
  if (typeof presentValue !== 'function') {
    throw new TypeError('presentApplicationAccess must be a function.')
  }
  if (nativeValue !== undefined && !isNativePort(nativeValue)) {
    throw new TypeError('native must implement the NativeCuaPort methods.')
  }
  const present = presentValue as PresentApplicationAccess
  const native: ComputerUseNativePort =
    nativeValue === undefined ? createLazyWindowsNativePort() : nativeValue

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

  const host: ComputerUseHost = createComputerUseHost({
    native,
    presenter,
    allowSystemInput: false,
  })
  const innerPackage = createComputerUseToolPackage({ host })
  if (innerPackage === undefined) {
    throw new Error('The computer-use host did not offer the read-only tool package.')
  }
  const toolPackage = wrapReadOnlyToolPackage(innerPackage)

  let closePromise: Promise<void> | undefined
  return Object.freeze({
    enabled: true as const,
    mode: 'read' as const,
    toolPackage,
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
        closePromise = host.dispose().finally(() => {
          sessionConversations.clear()
        })
      }
      return closePromise
    },
  })
}
