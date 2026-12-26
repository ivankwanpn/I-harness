import type {
  ActionResult,
  ApplicationSelector,
  AxReadOptions,
  AxState,
  AxSnapshot,
  ConsentAnswer,
  ConsentScope,
  ConsentStore,
  CuaAppInfo,
  CuaCapabilities,
  CuaConsent,
  CuaMethod,
  CuaScreenshot,
  InputActivity,
  InputGateResult,
  JsonValue,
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
  /**
   * Optional read-only input-activity sampler used by controlled runtimes to
   * build the quiet-input gate. Never called by the host itself.
   */
  getInputActivity?(): InputActivity | null | Promise<InputActivity | null>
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

export interface MouseMoveInput extends WindowReference {
  readonly target: WindowTarget
  readonly useSystemInput?: boolean
}

export interface DragInput extends WindowReference {
  readonly from: WindowTarget
  readonly to: WindowTarget
  readonly button?: MouseButton
  readonly modifiers?: readonly Modifier[]
  readonly useSystemInput?: boolean
}

export type SelectTextMode = 'select' | 'before' | 'after'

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
  mouseMove(input: MouseMoveInput, signal?: AbortSignal): Promise<ActionResult>
  drag(input: DragInput, signal?: AbortSignal): Promise<ActionResult>
  typeText(input: TypeTextInput, signal?: AbortSignal): Promise<ActionResult>
  pressKey(input: PressKeyInput, signal?: AbortSignal): Promise<ActionResult>
  scroll(input: ScrollInput, signal?: AbortSignal): Promise<ActionResult>
  /** UI Automation mutation of an element from the latest accessibility snapshot (system-approved). */
  invoke(elementId: string, signal?: AbortSignal): Promise<ActionResult>
  performAction(
    elementId: string,
    action: string,
    actionArguments?: Readonly<Record<string, JsonValue>>,
    signal?: AbortSignal,
  ): Promise<ActionResult>
  setValue(elementId: string, value: string, signal?: AbortSignal): Promise<ActionResult>
  selectText(
    elementId: string,
    text: string,
    mode?: SelectTextMode,
    signal?: AbortSignal,
  ): Promise<ActionResult>
  /** Foreground activation; requires host system-input opt-in and session approval. */
  activate(appHandle: string, windowId?: string, signal?: AbortSignal): Promise<ActionResult>
  /** Background window restore; requires host system-input opt-in and session approval. */
  show(appHandle: string, windowId?: string, signal?: AbortSignal): Promise<ActionResult>
  close(): Promise<void>
}

export interface ComputerUseHost {
  readonly providerAvailable: boolean
  /** True when a presenter with callable `requestApplicationAccess` was injected. */
  readonly presenterAvailable: boolean
  readonly consentStore: ConsentStore
  readonly consent: CuaConsent
  getCapabilities(): Promise<ComputerUseCapabilitiesReport>
  /** Only a trusted foreground owner can extend session consent across remounts. */
  openSession(scope: HostSessionScope, consentLifetime?: AbortSignal): Promise<ComputerUseSession>
  closeSession(sessionId: string): Promise<void>
  /** Forget cached in-memory system-input approvals for all open sessions; later actions ask again. */
  revokeSystemInput(): void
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
  /** Host-owned identity for the visible conversation. Never read from tool arguments. */
  readonly consentLifetime?: (context: ComputerUseToolContext) => AbortSignal | undefined
  onDispose(release: () => void | Promise<void>): void
}

/** Widenable tool-package id. Controlled runtimes expose `computer-use-control`. */
export type ComputerUseToolPackageId = 'computer-use' | 'computer-use-control'

/** Structurally compatible with @ih-neo/local-session ToolPackage. */
export interface ComputerUseToolPackage {
  readonly id: ComputerUseToolPackageId
  readonly tools: readonly ComputerUseToolMetadata[]
  readonly label?: string
  readonly description?: string
  readonly defaultEnabled?: boolean
  readonly workspaceExtension?: boolean
  readonly requires?: readonly string[]
  readonly supersedes?: readonly string[]
  readonly internal?: Readonly<Record<string, unknown>>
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
  | {
      readonly action: 'getAccessibilityTree'
      readonly input: AccessibilityTreeInput
      readonly query?: string
      readonly state?: AxState
      readonly waitForMs?: number
    }
  | { readonly action: 'getScreenshot'; readonly input: WindowReference }

export type ToolCommand =
  | { readonly tool: 'cua_observe'; readonly command: ObserveCommand }
  | { readonly tool: 'cua_click'; readonly input: ClickInput }
  | { readonly tool: 'cua_type_text'; readonly input: TypeTextInput }
  | { readonly tool: 'cua_press_key'; readonly input: PressKeyInput }
  | { readonly tool: 'cua_scroll'; readonly input: ScrollInput }

/** Closed action set of the controlled `cua_control` tool. One action per call. */
export const CONTROL_ACTIONS = Object.freeze([
  'activate',
  'show',
  'click',
  'drag',
  'mouseMove',
  'scroll',
  'typeText',
  'pressKey',
  'invoke',
  'performAction',
  'setValue',
  'selectText',
] as const)

export type ControlAction = (typeof CONTROL_ACTIONS)[number]

export type ControlCommand =
  | { readonly action: 'activate'; readonly appHandle: string; readonly windowId?: string }
  | { readonly action: 'show'; readonly appHandle: string; readonly windowId?: string }
  | { readonly action: 'click'; readonly input: ClickInput & { readonly useSystemInput: true } }
  | { readonly action: 'drag'; readonly input: DragInput & { readonly useSystemInput: true } }
  | { readonly action: 'mouseMove'; readonly input: MouseMoveInput & { readonly useSystemInput: true } }
  | { readonly action: 'scroll'; readonly input: ScrollInput }
  | { readonly action: 'typeText'; readonly input: TypeTextInput }
  | { readonly action: 'pressKey'; readonly input: PressKeyInput & { readonly useSystemInput: true } }
  | { readonly action: 'invoke'; readonly elementId: string }
  | {
      readonly action: 'performAction'
      readonly elementId: string
      readonly actionName: string
      readonly actionArguments?: Readonly<Record<string, JsonValue>>
    }
  | { readonly action: 'setValue'; readonly elementId: string; readonly value: string }
  | {
      readonly action: 'selectText'
      readonly elementId: string
      readonly text: string
      readonly mode: SelectTextMode
    }

export type ControlledToolCommand =
  | { readonly tool: 'cua_observe'; readonly command: ObserveCommand }
  | {
      readonly tool: 'cua_control'
      readonly command: ControlCommand
      readonly observeAfter?: Extract<ObserveCommand, { action: 'getAccessibilityTree' }>
    }

export type { AxReadOptions }
