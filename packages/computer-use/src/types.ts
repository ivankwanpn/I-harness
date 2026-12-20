/** Method names the facade can require from a provider. They mirror DSH's CUA capability list. */
export type CuaMethod =
  | 'listApps'
  | 'findApps'
  | 'getApp'
  | 'launchApp'
  | 'activate'
  | 'show'
  | 'listWindows'
  | 'getState'
  | 'screenshot'
  | 'invoke'
  | 'performAction'
  | 'setValue'
  | 'selectText'
  | 'mouseMove'
  | 'click'
  | 'toggleMouse'
  | 'drag'
  | 'scroll'
  | 'typeText'
  | 'paste'
  | 'pressKey'
  | 'sendKeyEvent'

export type KeyboardScope = 'app' | 'window'
export type MouseButton = 'left' | 'right' | 'middle'
export type Modifier = 'ctrl' | 'control' | 'alt' | 'shift' | 'win'
export type JsonValue =
  | string
  | number
  | boolean
  | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue }

/** What a provider reports before any operation is requested. Capabilities are static. */
export interface CuaCapabilities {
  readonly platform: string
  readonly methods: readonly CuaMethod[]
  /** Whether accessibility operations exist at application scope. Windows is window-only. */
  readonly appLevelAccessibility: boolean
  /** Whether explicit system keyboard or mouse input can be requested at all. */
  readonly systemInput: boolean
  /** Keyboard input scopes the provider supports. Empty means no keyboard input. */
  readonly keyboard: readonly KeyboardScope[]
  readonly browser: boolean
  readonly coordinateSpace: 'screenshot-pixels'
  /** `null` or unknown means the desktop session lock state could not be read. */
  readonly sessionLocked: boolean | null
}

/** One application entry from discovery. `id` and non-null `identity` are opaque and passed back unchanged. */
export interface CuaAppInfo {
  readonly id: string
  readonly name: string
  readonly identity: string | null
  readonly isRunning: boolean
  readonly pid?: number
}

/** One window of a selected application. `windowId` is opaque and provider-issued. */
export interface CuaWindowInfo {
  readonly windowId: string
  readonly title?: string
}

/** One accessibility node. `id` is opaque and belongs to the observation that produced it. */
export interface AxNode {
  readonly id: string
  readonly role: string
  readonly name: string
  /** Reported UI states only. Missing states are unknown or unsupported. */
  readonly states?: readonly import('./ax-state.ts').AxState[]
  readonly children?: readonly AxNode[]
}

export interface AxSnapshot {
  readonly nodes: readonly AxNode[]
  readonly hasUnreadableElements?: boolean
  readonly truncated?: boolean
}

export interface AxReadOptions {
  readonly maxElements?: number
  readonly maxDepth?: number
  readonly showDiff?: boolean
}

/** A screenshot stored by the host as a durable attachment. Width and height describe the encoded pixels. */
export interface CuaScreenshot {
  readonly attachment: string
  readonly width: number
  readonly height: number
}

/** Dispatch evidence, not proof of the intended effect. Observe the result before continuing. */
export interface ActionResult {
  readonly dispatched: boolean
  readonly foregroundChanged?: boolean | null
  readonly windowId?: string
  readonly hoverRoute?: string
  readonly systemPointerMoved?: boolean
}

/** A permission attribute set reported by the provider for one application selection. */
export interface PermissionAttributes {
  /** Window, package and Shell-resolved AUMIDs. Compared case-sensitively. */
  readonly aumid?: readonly string[]
  /** Executable paths. Compared case-insensitively. */
  readonly executable?: readonly string[]
}

/** The resolved identity of one application that the operator can allow or deny. */
export interface ApplicationSelector {
  readonly id: string
  readonly name: string
  readonly attributes?: PermissionAttributes
}

/** A position in the provider's window-local pixels. */
export interface Point {
  readonly x: number
  readonly y: number
}

/**
 * A pointer target: either an element from the latest accessibility snapshot,
 * or a position in the latest screenshot's pixels, or `relative` integers 0..999.
 */
export type WindowTarget =
  | { readonly elementId: string }
  | { readonly x: number; readonly y: number; readonly relative?: boolean }

export type ResolvedTarget = { readonly elementId: string } | Point

export interface WindowSize {
  readonly width: number
  readonly height: number
}

/** The host-supplied native driver. Every method runs after the facade's consent and policy checks. */
export interface NativeCuaPort {
  getCapabilities(): Promise<CuaCapabilities>
  listApps(): Promise<readonly CuaAppInfo[]>
  findApps(query: string | null): Promise<readonly CuaAppInfo[]>
  /** Resolve a model-supplied selector (id, identity, name or path) into an application identity for consent. */
  resolveApp(selector: string): Promise<ApplicationSelector>
  /** Open an application handle after consent. */
  selectApp(appId: string): Promise<string>
  launchApp(appId: string): Promise<ActionResult>
  listWindows(appHandle: string): Promise<readonly CuaWindowInfo[]>
  windowSize(appHandle: string, windowId: string): Promise<WindowSize>
  activate(appHandle: string, windowId?: string): Promise<ActionResult>
  show(appHandle: string, windowId?: string): Promise<ActionResult>
  readAccessibility(
    appHandle: string,
    windowId: string | undefined,
    options: AxReadOptions,
  ): Promise<AxSnapshot>
  screenshot(appHandle: string, windowId: string): Promise<CuaScreenshot>
  dispatch(appHandle: string, windowId: string, call: NativeCall): Promise<ActionResult>
}

/** What the facade hands to the native driver. Coordinates are already resolved to window pixels. */
export type NativeCall =
  | { readonly method: 'invoke'; readonly elementId: string }
  | {
      readonly method: 'performAction'
      readonly elementId: string
      readonly action: string
      readonly actionArguments?: Readonly<Record<string, JsonValue>>
    }
  | { readonly method: 'setValue'; readonly elementId: string; readonly value: string }
  | {
      readonly method: 'selectText'
      readonly elementId: string
      readonly text: string
      readonly mode: 'select' | 'before' | 'after'
    }
  | { readonly method: 'mouseMove'; readonly target: ResolvedTarget; readonly useSystemInput: boolean }
  | {
      readonly method: 'click'
      readonly target: ResolvedTarget
      readonly button: MouseButton
      readonly count: 1 | 2
      readonly modifiers: readonly Modifier[]
      readonly holdMs: number
      readonly useSystemInput: boolean
    }
  | {
      readonly method: 'drag'
      readonly from: ResolvedTarget
      readonly to: ResolvedTarget
      readonly button: MouseButton
      readonly modifiers: readonly Modifier[]
      readonly useSystemInput: boolean
    }
  | { readonly method: 'scroll'; readonly target: ResolvedTarget; readonly delta: Point }
  | {
      readonly method: 'toggleMouse'
      readonly button: MouseButton
      readonly direction: 'down'
      readonly useSystemInput: boolean
    }
  | { readonly method: 'toggleMouse'; readonly button: MouseButton; readonly direction: 'up' }
  | { readonly method: 'typeText'; readonly text: string }
  | { readonly method: 'paste'; readonly text: string }
  | {
      readonly method: 'pressKey'
      readonly key: string
      readonly modifiers: readonly Modifier[]
      readonly useSystemInput: boolean
    }
  | {
      readonly method: 'sendKeyEvent'
      readonly key: string
      readonly direction: 'down' | 'up'
      readonly useSystemInput: boolean
    }
