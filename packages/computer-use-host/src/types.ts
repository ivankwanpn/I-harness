import type {
  ActionResult,
  ApplicationSelector,
  AxReadOptions,
  AxSnapshot,
  ConsentAnswer,
  ConsentScope,
  ConsentStore,
  CuaAppInfo,
  CuaCapabilities,
  CuaConsent,
  CuaMethod,
  CuaScreenshot,
  InputGateResult,
  Modifier,
  MouseButton,
  NativeCuaPort,
  Point,
  SystemInputAnswer,
  WindowTarget,
} from '@ih-neo/computer-use'

/** Injected native driver. Only the host calls `dispose`, exactly once. */
export interface ComputerUseNativePort extends NativeCuaPort {
  dispose?(): void | Promise<void>
}

export interface ApplicationAccessRequest {
  readonly selector: ApplicationSelector
  readonly scope: ConsentScope
}

export interface SystemInputRequest {
  readonly scope: ConsentScope
}

/** Host-owned approval surface. The host supplies copies of selector and scope. */
export interface ComputerUsePresenter {
  requestApplicationAccess(input: ApplicationAccessRequest): Promise<ConsentAnswer>
  requestSystemInput?(input: SystemInputRequest): Promise<SystemInputAnswer>
}

export interface ComputerUseInputGate {
  beforeInput(request: {
    readonly method: CuaMethod
    readonly useSystemInput: boolean
  }): InputGateResult | Promise<InputGateResult>
}

export interface ComputerUseHostOptions {
  readonly native?: ComputerUseNativePort
  readonly presenter?: ComputerUsePresenter
  readonly consentStore?: ConsentStore
  readonly inputGate?: ComputerUseInputGate
  /** Defaults to false. When not exactly true, every system-input route is refused. */
  readonly allowSystemInput?: boolean
  /** Defaults to 5000 ms. */
  readonly maxClickHoldMs?: number
}

/** Report returned by `host.getCapabilities()` and the session observe action. */
export type ComputerUseCapabilitiesReport =
  | { readonly available: false; readonly reason: 'PROVIDER_UNAVAILABLE' }
  | ({ readonly available: true } & CuaCapabilities)

export interface HostSessionScope extends ConsentScope {
  readonly sessionId: string
}

export interface HostApp {
  /** Host-issued opaque token, never the provider's application handle. */
  readonly appHandle: string
  readonly appId: string
  readonly name: string
}

export interface HostWindowInfo {
  /** Host-issued opaque token, never the provider's window id. */
  readonly windowId: string
  readonly title?: string
}

export interface AccessibilityTreeInput {
  readonly appHandle: string
  readonly windowId?: string
  readonly maxElements?: number
  readonly maxDepth?: number
  readonly showDiff?: boolean
}

export interface WindowReference {
  readonly appHandle: string
  readonly windowId: string
}

export interface ClickInput extends WindowReference {
  readonly target: WindowTarget
  readonly button?: MouseButton
  readonly count?: 1 | 2
  readonly modifiers?: readonly Modifier[]
  readonly holdMs?: number
  readonly useSystemInput?: boolean
}

export interface TypeTextInput extends WindowReference {
  readonly text: string
}

export interface PressKeyInput extends WindowReference {
  readonly key: string
  readonly modifiers?: readonly Modifier[]
  readonly useSystemInput?: boolean
}

export interface ScrollInput extends WindowReference {
  readonly target: WindowTarget
  readonly delta: Point
}

/**
 * Direct session API. Every method is serialized on the session's FIFO queue.
 * An optional AbortSignal only cancels work that has not started yet; once a
 * job or a native dispatch has started it is never abandoned.
 */
export interface ComputerUseSession {
  readonly sessionId: string
  readonly closed: boolean
  getCapabilities(signal?: AbortSignal): Promise<ComputerUseCapabilitiesReport>
  listApps(signal?: AbortSignal): Promise<readonly CuaAppInfo[]>
  findApps(query: string | null, signal?: AbortSignal): Promise<readonly CuaAppInfo[]>
  getApp(selector: string, signal?: AbortSignal): Promise<HostApp>
  listWindows(appHandle: string, signal?: AbortSignal): Promise<readonly HostWindowInfo[]>
  getAccessibilityTree(input: AccessibilityTreeInput, signal?: AbortSignal): Promise<AxSnapshot>
  getScreenshot(input: WindowReference, signal?: AbortSignal): Promise<CuaScreenshot>
  click(input: ClickInput, signal?: AbortSignal): Promise<ActionResult>
  typeText(input: TypeTextInput, signal?: AbortSignal): Promise<ActionResult>
  pressKey(input: PressKeyInput, signal?: AbortSignal): Promise<ActionResult>
  scroll(input: ScrollInput, signal?: AbortSignal): Promise<ActionResult>
  close(): Promise<void>
}

export interface ComputerUseHost {
  readonly providerAvailable: boolean
  /** True when a presenter with callable `requestApplicationAccess` was injected. */
  readonly presenterAvailable: boolean
  readonly consentStore: ConsentStore
  readonly consent: CuaConsent
  getCapabilities(): Promise<ComputerUseCapabilitiesReport>
  openSession(scope: HostSessionScope): Promise<ComputerUseSession>
  closeSession(sessionId: string): Promise<void>
  dispose(): Promise<void>
}

export type ComputerUseToolName =
  | 'cua_observe'
  | 'cua_click'
  | 'cua_type_text'
  | 'cua_press_key'
  | 'cua_scroll'

export interface ComputerUseToolDefinition {
  readonly name: string
  readonly description: string
  readonly inputSchema: Readonly<Record<string, unknown>>
}

/** Structural subset of @ih-neo/contracts SessionTool metadata (without execute). */
export interface ComputerUseToolMetadata {
  readonly definition: ComputerUseToolDefinition
  readonly effect: 'read' | 'execute'
  readonly confirmEachCall?: true
  readonly requiresLiveAdmission: true
}

/** Structural subset of @ih-neo/contracts ToolContext used by this package. */
export interface ComputerUseToolContext {
  readonly sessionId: string
  readonly signal?: AbortSignal
}

/** Structural subset of @ih-neo/contracts ToolOutput. */
export interface ComputerUseToolOutput {
  readonly content: string
  readonly outcomeUnknown?: true
  readonly errorCode?: string
}

export interface ComputerUseToolService {
  execute(
    name: string,
    args: Readonly<Record<string, unknown>>,
    context: ComputerUseToolContext,
  ): Promise<ComputerUseToolOutput>
}

/** Structural subset of @ih-neo/package-host PackageScope. */
export interface ComputerUseToolScope {
  readonly signal?: AbortSignal
  onDispose(release: () => void | Promise<void>): void
}

/** Structurally compatible with @ih-neo/local-session ToolPackage. */
export interface ComputerUseToolPackage {
  readonly id: 'computer-use'
  readonly tools: readonly ComputerUseToolMetadata[]
  mount(scope: ComputerUseToolScope): Promise<ComputerUseToolService>
}

export interface ComputerUseToolPackageOptions {
  readonly host: ComputerUseHost
  /** Embedder-supplied delegated/root scope. Defaults to `{ conversationId: context.sessionId }`. */
  readonly scopeFor?: (context: ComputerUseToolContext) => ConsentScope
}

export type ObserveAction =
  | 'getCapabilities'
  | 'listApps'
  | 'findApps'
  | 'getApp'
  | 'listWindows'
  | 'getAccessibilityTree'
  | 'getScreenshot'

export type ObserveCommand =
  | { readonly action: 'getCapabilities' }
  | { readonly action: 'listApps' }
  | { readonly action: 'findApps'; readonly query: string | null }
  | { readonly action: 'getApp'; readonly selector: string }
  | { readonly action: 'listWindows'; readonly appHandle: string }
  | { readonly action: 'getAccessibilityTree'; readonly input: AccessibilityTreeInput }
  | { readonly action: 'getScreenshot'; readonly input: WindowReference }

export type ToolCommand =
  | { readonly tool: 'cua_observe'; readonly command: ObserveCommand }
  | { readonly tool: 'cua_click'; readonly input: ClickInput }
  | { readonly tool: 'cua_type_text'; readonly input: TypeTextInput }
  | { readonly tool: 'cua_press_key'; readonly input: PressKeyInput }
  | { readonly tool: 'cua_scroll'; readonly input: ScrollInput }

export type { AxReadOptions }
