import type { Authorization, ConsentScope, CuaConsent } from './consent.ts'
import { resolveWindowPoint, type ScreenshotFrame, type WindowGeometryState } from './coordinates.ts'
import { CuaError } from './errors.ts'
import {
  ALWAYS_SYSTEM_INPUT_METHODS,
  assertMethod,
  normalizeModifiers,
  SYSTEM_INPUT_METHODS,
} from './policy.ts'
import type {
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
  MouseButton,
  NativeCall,
  NativeCuaPort,
  ResolvedTarget,
  WindowSize,
  WindowTarget,
} from './types.ts'

/** Profile settings that change what the facade allows. */
export interface CuaPolicy {
  /** Profile switch `ui-cua.blockSystemInput`. True means explicit system input is withdrawn. */
  readonly blockSystemInput?: boolean
  /** Upper bound for `click({ holdMs })`, in milliseconds. Defaults to 5000. */
  readonly maxClickHoldMs?: number
}

export type SystemInputAnswer = 'granted' | 'denied' | 'dismissed'

/** What the host's `beforeInput` check returns. Anything but `proceed` refuses the dispatch. */
export type InputGateResult = 'proceed' | 'USER_ACTIVE' | 'INPUT_GAP_TIMEOUT' | 'DESKTOP_QUEUE_TIMEOUT'

export interface CuaHost {
  readonly native: NativeCuaPort
  readonly consent: CuaConsent
  readonly session: ConsentScope
  readonly policy?: CuaPolicy
  /**
   * Host-owned input-gap and desktop-queue check. Called before every dispatch.
   * On macOS and Windows the native helper normally performs this check.
   */
  readonly beforeInput?: (request: {
    readonly method: CuaMethod
    readonly useSystemInput: boolean
  }) => Promise<InputGateResult>
  /**
   * Host-owned operator prompt for the first explicit system input of this
   * session. The answer is remembered for the lifetime of this Cua instance.
   */
  readonly requestSystemInput?: () => Promise<SystemInputAnswer>
}

export interface InputOptions {
  readonly useSystemInput?: boolean
}

export interface ClickOptions extends InputOptions {
  readonly button?: MouseButton
  readonly modifiers?: readonly string[]
  readonly holdMs?: number
  readonly count?: 1 | 2
}

export interface DragOptions extends InputOptions {
  readonly button?: MouseButton
  readonly modifiers?: readonly string[]
}

export interface CuaState {
  readonly apps: readonly CuaAppInfo[]
  /** DSH keeps the browser object list separate; no browser provider exists in this package. */
  readonly browsers: readonly []
}

/** The object-API entry point that a program receives. */
export interface Cua {
  getCapabilities(): Promise<CuaCapabilities>
  listApps(): Promise<readonly CuaAppInfo[]>
  findApps(query: string | null): Promise<readonly CuaAppInfo[]>
  getApp(selector: string): Promise<CuaApp>
  getState(): Promise<CuaState>
}

export interface CuaApp {
  readonly appId: string
  readonly appHandle: string
  readonly name: string
  launch(): Promise<ActionResult>
  activate(): Promise<ActionResult>
  show(): Promise<ActionResult>
  getWindows(): Promise<readonly CuaWindowInfo[]>
  getWindow(windowId: string): CuaWindow
  getAccessibilityTree(options?: AxReadOptions): Promise<AxSnapshot>
}

export interface CuaWindow {
  readonly windowId: string
  getAccessibilityTree(options?: AxReadOptions): Promise<AxSnapshot>
  getScreenshot(): Promise<CuaScreenshot>
  invoke(elementId: string): Promise<ActionResult>
  performAction(elementId: string, action: string, actionArguments?: Readonly<Record<string, JsonValue>>): Promise<ActionResult>
  setValue(elementId: string, value: string): Promise<ActionResult>
  selectText(elementId: string, text: string, mode?: 'select' | 'before' | 'after'): Promise<ActionResult>
  mouseMove(target: WindowTarget, options?: InputOptions): Promise<ActionResult>
  click(target: WindowTarget, options?: ClickOptions): Promise<ActionResult>
  toggleMouse(button: MouseButton, direction: 'down' | 'up', options?: InputOptions): Promise<ActionResult>
  drag(from: WindowTarget, to: WindowTarget, options?: DragOptions): Promise<ActionResult>
  scroll(target: WindowTarget, delta: { readonly x: number; readonly y: number }): Promise<ActionResult>
  typeText(text: string): Promise<ActionResult>
  paste(text: string): Promise<ActionResult>
  pressKey(key: string, modifiers?: readonly string[], options?: InputOptions): Promise<ActionResult>
  sendKeyEvent(key: string, direction: 'down' | 'up', options?: InputOptions): Promise<ActionResult>
}

interface WindowState {
  size?: WindowSize
  screenshot?: ScreenshotFrame
  observed: boolean
  heldMouse: Set<MouseButton>
}

function invalid(message: string): never {
  throw new CuaError('INVALID_ARGUMENT', message)
}

function nonEmptyString(value: unknown, name: string): string {
  if (typeof value !== 'string' || value.length === 0) invalid(name + ' must be a non-empty string.')
  return value
}

function mouseButton(value: unknown, fallback: MouseButton): MouseButton {
  if (value === undefined) return fallback
  if (value === 'left' || value === 'right' || value === 'middle') return value
  return invalid('Unknown mouse button: ' + String(value))
}

function direction(value: unknown, name: string): 'down' | 'up' {
  if (value === 'down' || value === 'up') return value
  return invalid(name + ' must be "down" or "up".')
}

function clickCount(value: unknown): 1 | 2 {
  if (value === undefined) return 1
  if (value === 1) return 1
  if (value === 2) return 2
  return invalid('count must be 1 or 2.')
}

function objectOptions<T extends object>(value: T | undefined, name: string): T {
  if (value === undefined) return {} as T
  if (typeof value !== 'object' || value === null || Array.isArray(value)) invalid(name + ' must be an object.')
  return value
}

function positiveSize(size: WindowSize, name: string): WindowSize {
  if (
    typeof size !== 'object' ||
    size === null ||
    typeof size.width !== 'number' ||
    typeof size.height !== 'number' ||
    !Number.isFinite(size.width) ||
    !Number.isFinite(size.height) ||
    size.width <= 0 ||
    size.height <= 0
  ) {
    invalid(name + ' must report a positive width and height.')
  }
  return { width: size.width, height: size.height }
}

function readAccessibilityOptions(options: AxReadOptions | undefined): AxReadOptions {
  if (options === undefined) return {}
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    invalid('Accessibility options must be an object.')
  }
  const result: { maxElements?: number; maxDepth?: number; showDiff?: boolean } = {}
  if (options.maxElements !== undefined) {
    if (!Number.isSafeInteger(options.maxElements) || options.maxElements <= 0) invalid('maxElements must be a positive integer.')
    result.maxElements = options.maxElements
  }
  if (options.maxDepth !== undefined) {
    if (!Number.isSafeInteger(options.maxDepth) || options.maxDepth <= 0) invalid('maxDepth must be a positive integer.')
    result.maxDepth = options.maxDepth
  }
  if (options.showDiff !== undefined) {
    if (typeof options.showDiff !== 'boolean') invalid('showDiff must be a boolean.')
    result.showDiff = options.showDiff
  }
  return result
}

function elementIds(nodes: readonly AxNode[]): Set<string> {
  const ids = new Set<string>()
  const stack = [...nodes]
  while (stack.length > 0) {
    const node = stack.pop()!
    if (node !== null && typeof node === 'object') {
      if (typeof node.id === 'string') ids.add(node.id)
      if (Array.isArray(node.children)) stack.push(...node.children)
    }
  }
  return ids
}

const GATE_MESSAGES = {
  USER_ACTIVE: 'Recent keyboard or mouse input by the operator was detected; the action was not dispatched.',
  INPUT_GAP_TIMEOUT: 'The input-gap check could not confirm a quiet desktop by its deadline; the action was not dispatched.',
  DESKTOP_QUEUE_TIMEOUT: 'The action did not acquire the desktop queue by its deadline; it was not dispatched.',
} as const

/**
 * Create the object-API facade over a host-supplied native port.
 *
 * The facade enforces, before delegating to the port: consent for the
 * application, provider capability, the profile's system-input switch, session
 * system-input approval, the input gate, accessibility-snapshot validity,
 * coordinate validity, explicit click-hold bounds and mouse-button pairing.
 */
export function createCua(host: CuaHost): Cua {
  const { native, consent, session, policy = {}, beforeInput, requestSystemInput } = host
  if (typeof native !== 'object' || native === null) throw new TypeError('A native port is required.')
  if (typeof consent !== 'object' || consent === null) throw new TypeError('A consent port is required.')
  if (typeof session !== 'object' || session === null || typeof session.conversationId !== 'string') {
    throw new TypeError('A session scope with a conversationId is required.')
  }
  const maxClickHoldMs = policy.maxClickHoldMs ?? 5000
  if (!Number.isSafeInteger(maxClickHoldMs) || maxClickHoldMs < 0) {
    throw new TypeError('maxClickHoldMs must be a non-negative integer.')
  }

  /** The element IDs of the latest accessibility observation, per application handle. */
  const snapshots = new Map<string, ReadonlySet<string>>()
  const windowStates = new Map<string, WindowState>()
  let capabilitiesPromise: Promise<CuaCapabilities> | undefined
  let systemInput: 'unknown' | SystemInputAnswer = 'unknown'

  const capabilities = (): Promise<CuaCapabilities> => {
    capabilitiesPromise ??= native.getCapabilities().catch((error: unknown) => {
      // A transient lookup failure must not poison the cache for this instance.
      capabilitiesPromise = undefined
      throw error
    })
    return capabilitiesPromise
  }

  async function requireUnlocked(caps: CuaCapabilities): Promise<void> {
    // Fail closed: only an explicit false confirms an unlocked desktop.
    if (caps.sessionLocked !== false) {
      throw new CuaError(
        'SESSION_LOCKED',
        'The desktop session is locked or its lock state could not be confirmed. Ask the operator to unlock it before continuing.',
      )
    }
  }

  async function resolveSystemInput(
    caps: CuaCapabilities,
    method: CuaMethod,
    requested: boolean | undefined,
  ): Promise<boolean> {
    if (requested !== undefined && typeof requested !== 'boolean') invalid('useSystemInput must be a boolean.')
    const alwaysSystemInput = ALWAYS_SYSTEM_INPUT_METHODS.includes(method)
    if (!alwaysSystemInput) {
      if (requested !== true) return false
      if (!SYSTEM_INPUT_METHODS.includes(method)) invalid(method + ' does not accept useSystemInput.')
    }
    if (policy.blockSystemInput === true) {
      throw new CuaError('SYSTEM_INPUT_DISABLED', 'System mouse and keyboard input is disabled in Computer Use settings.')
    }
    if (!caps.systemInput) {
      throw new CuaError('SYSTEM_INPUT_UNAVAILABLE', 'This provider does not support system mouse and keyboard input.')
    }
    if (session.delegated) {
      throw new CuaError('SYSTEM_INPUT_DENIED', 'A delegated subagent cannot request system mouse or keyboard input.')
    }
    if (systemInput === 'granted') return true
    if (requestSystemInput === undefined) {
      throw new CuaError('SYSTEM_INPUT_DENIED', 'The operator did not allow system mouse or keyboard input for this session.')
    }
    if (systemInput === 'unknown') {
      let answer: unknown
      try {
        answer = await requestSystemInput()
      } catch {
        answer = 'denied'
      }
      systemInput = answer === 'granted' || answer === 'denied' || answer === 'dismissed' ? answer : 'denied'
    }
    if (systemInput !== 'granted') {
      throw new CuaError('SYSTEM_INPUT_DENIED', 'The operator did not allow system mouse or keyboard input for this session.')
    }
    return true
  }

  async function gateInput(method: CuaMethod, useSystemInput: boolean): Promise<void> {
    if (beforeInput === undefined) throw new CuaError('INPUT_GAP_TIMEOUT', GATE_MESSAGES.INPUT_GAP_TIMEOUT)
    let result: unknown
    try {
      result = await beforeInput({ method, useSystemInput })
    } catch {
      result = undefined
    }
    if (result === 'proceed') return
    if (result === 'USER_ACTIVE' || result === 'INPUT_GAP_TIMEOUT' || result === 'DESKTOP_QUEUE_TIMEOUT') {
      throw new CuaError(result, GATE_MESSAGES[result])
    }
    throw new CuaError('INPUT_GAP_TIMEOUT', GATE_MESSAGES.INPUT_GAP_TIMEOUT)
  }

  function windowState(appHandle: string, windowId: string): WindowState {
    const key = appHandle + '\u0000' + windowId
    let state = windowStates.get(key)
    if (state === undefined) {
      state = { observed: false, heldMouse: new Set() }
      windowStates.set(key, state)
    }
    return state
  }

  function requireElement(appHandle: string, elementId: unknown): string {
    const id = nonEmptyString(elementId, 'elementId')
    const ids = snapshots.get(appHandle)
    if (ids === undefined) {
      throw new CuaError('STALE_SNAPSHOT', 'Read the accessibility tree before using an element ID.')
    }
    if (!ids.has(id)) {
      throw new CuaError('STALE_SNAPSHOT', 'The element is not part of the latest accessibility snapshot; read the tree again.')
    }
    return id
  }

  /**
   * Query the window size and notice resizes. A resize clears the observation
   * flag; a screenshot captured at another size stays on record so absolute
   * coordinates can report WINDOW_CHANGED instead of a misleading success.
   */
  async function refreshSize(appHandle: string, windowId: string, state: WindowState): Promise<WindowSize> {
    const size = positiveSize(await native.windowSize(appHandle, windowId), 'The window')
    if (state.size === undefined || state.size.width !== size.width || state.size.height !== size.height) {
      state.size = size
      state.observed = false
    }
    return size
  }

  async function resolveTarget(appHandle: string, windowId: string, target: WindowTarget): Promise<ResolvedTarget> {
    if (typeof target !== 'object' || target === null) invalid('A pointer target must be an element ID or coordinates.')
    if ('elementId' in target) return { elementId: requireElement(appHandle, target.elementId) }
    if (!('x' in target) || !('y' in target)) invalid('A pointer target must carry an elementId or x and y.')
    const state = windowState(appHandle, windowId)
    const size = await refreshSize(appHandle, windowId, state)
    const geometry: WindowGeometryState = { window: size, screenshot: state.screenshot, observed: state.observed }
    return resolveWindowPoint(geometry, { x: target.x, y: target.y, relative: target.relative })
  }

  async function readSnapshot(
    appHandle: string,
    windowId: string | undefined,
    options: AxReadOptions | undefined,
  ): Promise<AxSnapshot> {
    const readOptions = readAccessibilityOptions(options)
    // A new read invalidates the previous snapshot, even when it fails.
    snapshots.delete(appHandle)
    const snapshot = await native.readAccessibility(appHandle, windowId, readOptions)
    if (
      typeof snapshot !== 'object' ||
      snapshot === null ||
      !Array.isArray(snapshot.nodes)
    ) {
      invalid('The provider returned an accessibility snapshot without nodes.')
    }
    snapshots.set(appHandle, elementIds(snapshot.nodes))
    return snapshot
  }

  function makeWindow(appHandle: string, windowId: string): CuaWindow {
    const state = () => windowState(appHandle, windowId)

    async function dispatch(
      method: CuaMethod,
      requestedSystemInput: boolean | undefined,
      build: (useSystemInput: boolean) => NativeCall | Promise<NativeCall>,
    ): Promise<ActionResult> {
      const caps = await capabilities()
      assertMethod(caps, method)
      await requireUnlocked(caps)
      const useSystemInput = await resolveSystemInput(caps, method, requestedSystemInput)
      const call = await build(useSystemInput)
      await gateInput(method, useSystemInput)
      return native.dispatch(appHandle, windowId, call)
    }

    return {
      windowId,

      async getAccessibilityTree(options) {
        const caps = await capabilities()
        await requireUnlocked(caps)
        const s = state()
        await refreshSize(appHandle, windowId, s)
        const snapshot = await readSnapshot(appHandle, windowId, options)
        s.observed = true
        return snapshot
      },

      async getScreenshot() {
        const caps = await capabilities()
        assertMethod(caps, 'screenshot')
        await requireUnlocked(caps)
        const s = state()
        const size = await refreshSize(appHandle, windowId, s)
        const shot = await native.screenshot(appHandle, windowId)
        if (
          typeof shot !== 'object' ||
          shot === null ||
          typeof shot.attachment !== 'string' ||
          shot.attachment.length === 0 ||
          typeof shot.width !== 'number' ||
          typeof shot.height !== 'number' ||
          !Number.isFinite(shot.width) ||
          !Number.isFinite(shot.height) ||
          shot.width <= 0 ||
          shot.height <= 0
        ) {
          invalid('The provider returned an invalid screenshot.')
        }
        s.screenshot = { width: shot.width, height: shot.height, window: size }
        s.observed = true
        return shot
      },

      async invoke(elementId) {
        return dispatch('invoke', undefined, () => ({
          method: 'invoke',
          elementId: requireElement(appHandle, elementId),
        }))
      },

      async performAction(elementId, action, actionArguments) {
        const name = nonEmptyString(action, 'action')
        if (
          actionArguments !== undefined &&
          (typeof actionArguments !== 'object' || actionArguments === null || Array.isArray(actionArguments))
        ) {
          invalid('Action arguments must be an object.')
        }
        return dispatch('performAction', undefined, () => ({
          method: 'performAction',
          elementId: requireElement(appHandle, elementId),
          action: name,
          ...(actionArguments === undefined ? {} : { actionArguments }),
        }))
      },

      async setValue(elementId, value) {
        if (typeof value !== 'string') invalid('value must be a string.')
        return dispatch('setValue', undefined, () => ({
          method: 'setValue',
          elementId: requireElement(appHandle, elementId),
          value,
        }))
      },

      async selectText(elementId, text, mode = 'select') {
        if (typeof text !== 'string') invalid('text must be a string.')
        if (mode !== 'select' && mode !== 'before' && mode !== 'after') {
          invalid('mode must be select, before or after.')
        }
        return dispatch('selectText', undefined, () => ({
          method: 'selectText',
          elementId: requireElement(appHandle, elementId),
          text,
          mode,
        }))
      },

      async mouseMove(target, options) {
        const settings = objectOptions<InputOptions>(options, 'mouseMove options')
        return dispatch('mouseMove', settings.useSystemInput, async (useSystemInput) => ({
          method: 'mouseMove',
          target: await resolveTarget(appHandle, windowId, target),
          useSystemInput,
        }))
      },

      async click(target, options) {
        const settings = objectOptions<ClickOptions>(options, 'click options')
        const button = mouseButton(settings.button, 'left')
        const count = clickCount(settings.count)
        const modifiers = normalizeModifiers(settings.modifiers, { pointer: true })
        const holdMs = settings.holdMs ?? 0
        if (!Number.isSafeInteger(holdMs) || holdMs < 0) invalid('holdMs must be a non-negative integer.')
        if (holdMs > maxClickHoldMs) {
          throw new CuaError('MAX_HOLD_EXCEEDED', 'holdMs exceeds the configured maximum of ' + maxClickHoldMs + ' ms.')
        }
        return dispatch('click', settings.useSystemInput, async (useSystemInput) => ({
          method: 'click',
          target: await resolveTarget(appHandle, windowId, target),
          button,
          count,
          modifiers,
          holdMs,
          useSystemInput,
        }))
      },

      async toggleMouse(button, to, options) {
        if (button !== 'left' && button !== 'right' && button !== 'middle') invalid('Unknown mouse button: ' + String(button))
        const dir = direction(to, 'direction')
        const settings = objectOptions<InputOptions>(options, 'toggleMouse options')
        const s = state()
        if (dir === 'up') {
          if (settings.useSystemInput === true) {
            invalid('A mouse-button release follows the route of its press; omit useSystemInput on "up".')
          }
          if (!s.heldMouse.has(button)) {
            invalid('toggleMouse("up") needs an earlier toggleMouse("down") for the same button on this window.')
          }
          const result = await dispatch('toggleMouse', undefined, () => ({
            method: 'toggleMouse',
            button,
            direction: 'up',
          }))
          s.heldMouse.delete(button)
          return result
        }
        if (s.heldMouse.has(button)) {
          invalid('The ' + button + ' button is already held on this window; release it before pressing it again.')
        }
        const result = await dispatch('toggleMouse', settings.useSystemInput, (useSystemInput) => ({
          method: 'toggleMouse',
          button,
          direction: 'down',
          useSystemInput,
        }))
        s.heldMouse.add(button)
        return result
      },

      async drag(from, to, options) {
        const settings = objectOptions<DragOptions>(options, 'drag options')
        const button = mouseButton(settings.button, 'left')
        const modifiers = normalizeModifiers(settings.modifiers, { pointer: true })
        return dispatch('drag', settings.useSystemInput, async (useSystemInput) => ({
          method: 'drag',
          from: await resolveTarget(appHandle, windowId, from),
          to: await resolveTarget(appHandle, windowId, to),
          button,
          modifiers,
          useSystemInput,
        }))
      },

      async scroll(target, delta) {
        if (
          typeof delta !== 'object' ||
          delta === null ||
          typeof delta.x !== 'number' ||
          typeof delta.y !== 'number' ||
          !Number.isFinite(delta.x) ||
          !Number.isFinite(delta.y)
        ) {
          invalid('delta must carry finite x and y values.')
        }
        return dispatch('scroll', undefined, async () => ({
          method: 'scroll',
          target: await resolveTarget(appHandle, windowId, target),
          delta: { x: delta.x, y: delta.y },
        }))
      },

      async typeText(text) {
        if (typeof text !== 'string') invalid('text must be a string.')
        return dispatch('typeText', undefined, () => ({ method: 'typeText', text }))
      },

      async paste(text) {
        if (typeof text !== 'string') invalid('text must be a string.')
        return dispatch('paste', undefined, () => ({ method: 'paste', text }))
      },

      async pressKey(key, modifiers, options) {
        const name = nonEmptyString(key, 'key')
        const normalized = normalizeModifiers(modifiers, { pointer: false })
        const settings = objectOptions<InputOptions>(options, 'pressKey options')
        return dispatch('pressKey', settings.useSystemInput, (useSystemInput) => ({
          method: 'pressKey',
          key: name,
          modifiers: normalized,
          useSystemInput,
        }))
      },

      async sendKeyEvent(key, to, options) {
        const name = nonEmptyString(key, 'key')
        const dir = direction(to, 'direction')
        const settings = objectOptions<InputOptions>(options, 'sendKeyEvent options')
        return dispatch('sendKeyEvent', settings.useSystemInput, (useSystemInput) => ({
          method: 'sendKeyEvent',
          key: name,
          direction: dir,
          useSystemInput,
        }))
      },
    }
  }

  function makeApp(selector: ApplicationSelector, appHandle: string): CuaApp {
    return {
      appId: selector.id,
      appHandle,
      name: selector.name,

      async launch() {
        const caps = await capabilities()
        assertMethod(caps, 'launchApp')
        await requireUnlocked(caps)
        return native.launchApp(selector.id)
      },

      async activate() {
        const caps = await capabilities()
        assertMethod(caps, 'activate')
        await requireUnlocked(caps)
        return native.activate(appHandle)
      },

      async show() {
        const caps = await capabilities()
        assertMethod(caps, 'show')
        await requireUnlocked(caps)
        return native.show(appHandle)
      },

      async getWindows() {
        const caps = await capabilities()
        assertMethod(caps, 'listWindows')
        await requireUnlocked(caps)
        return native.listWindows(appHandle)
      },

      getWindow(windowId) {
        return makeWindow(appHandle, nonEmptyString(windowId, 'windowId'))
      },

      async getAccessibilityTree(options) {
        const caps = await capabilities()
        await requireUnlocked(caps)
        if (!caps.appLevelAccessibility) {
          throw new CuaError(
            'UNSUPPORTED_METHOD',
            'Application-level accessibility is not available on this provider; read a window with window.getAccessibilityTree().',
          )
        }
        return readSnapshot(appHandle, undefined, options)
      },
    }
  }

  return {
    getCapabilities: () => capabilities(),

    async listApps() {
      const caps = await capabilities()
      assertMethod(caps, 'listApps')
      await requireUnlocked(caps)
      return native.listApps()
    },

    async findApps(query) {
      if (query !== null && typeof query !== 'string') invalid('The query must be a string or null.')
      const caps = await capabilities()
      assertMethod(caps, 'findApps')
      await requireUnlocked(caps)
      return native.findApps(query)
    },

    async getApp(selector) {
      const value = nonEmptyString(selector, 'selector')
      const caps = await capabilities()
      assertMethod(caps, 'getApp')
      await requireUnlocked(caps)
      const resolved = await native.resolveApp(value)
      if (
        typeof resolved !== 'object' ||
        resolved === null ||
        typeof resolved.id !== 'string' ||
        resolved.id.length === 0 ||
        typeof resolved.name !== 'string' ||
        resolved.name.length === 0
      ) {
        invalid('The provider returned an invalid application identity.')
      }
      const authorization: Authorization = consent.authorize(resolved, session)
      if (typeof authorization !== 'object' || authorization === null) {
        invalid('The consent port returned an invalid authorization.')
      }
      const decision = authorization.decision
      if (decision === 'deny') {
        throw new CuaError('APP_ACCESS_DENIED', 'Access to ' + resolved.name + ' was denied by the operator.')
      }
      if (decision === 'unavailable') {
        throw new CuaError(
          'APP_APPROVAL_UNAVAILABLE',
          'A delegated subagent cannot request access to ' + resolved.name + '; ask the root conversation to approve it.',
        )
      }
      if (decision !== 'ask' && decision !== 'allow') {
        invalid('The consent port returned an unknown authorization decision.')
      }
      if (decision === 'ask') {
        const answer = await consent.ask(resolved, session)
        if (
          answer.decision !== 'dismissed' &&
          answer.decision !== 'allow' &&
          answer.decision !== 'deny'
        ) {
          invalid('The consent answer must be allow, deny or dismissed.')
        }
        if (answer.decision !== 'dismissed' && typeof answer.remember !== 'boolean') {
          invalid('A consent answer that allows or denies must say whether to remember the decision.')
        }
        consent.record(resolved, session, answer)
        if (answer.decision === 'dismissed') {
          throw new CuaError('APP_APPROVAL_DISMISSED', 'The access request for ' + resolved.name + ' was dismissed.')
        }
        if (answer.decision === 'deny') {
          throw new CuaError('APP_ACCESS_DENIED', 'Access to ' + resolved.name + ' was denied by the operator.')
        }
      }
      const appHandle = await native.selectApp(resolved.id)
      if (typeof appHandle !== 'string' || appHandle.length === 0) {
        invalid('The provider returned an invalid application handle.')
      }
      return makeApp(resolved, appHandle)
    },

    async getState() {
      const caps = await capabilities()
      assertMethod(caps, 'listApps')
      await requireUnlocked(caps)
      const apps = await native.listApps()
      return { apps, browsers: [] }
    },
  }
}
