import { isRecord, windowsError } from './worker-client.ts'

/** Input methods advertised only when the port was created with `allowInput: true`. */
export const WINDOWS_INPUT_METHODS = Object.freeze([
  'mouseMove',
  'click',
  'toggleMouse',
  'drag',
  'scroll',
  'typeText',
  'pressKey',
  'sendKeyEvent',
] as const)

/** Guarded UI Automation element actions advertised only when `allowInput: true`. */
export const WINDOWS_ELEMENT_METHODS = Object.freeze([
  'invoke',
  'performAction',
  'setValue',
  'selectText',
] as const)

/** Guarded window lifecycle methods advertised only when `allowInput: true`. */
export const WINDOWS_LIFECYCLE_METHODS = Object.freeze(['activate', 'show'] as const)

export const MAX_CLICK_HOLD_MS = 5000
export const MAX_TYPE_TEXT_UNITS = 4096
export const MAX_SET_VALUE_UNITS = 4096
export const MAX_SELECT_TEXT_UNITS = 4096
export const MAX_WHEEL_STEPS = 100
export const WHEEL_DELTA = 120
const MAX_WINDOW_COORDINATE = 65535
const MAX_KEY_NAME_LENGTH = 64
const MAX_MODIFIERS = 16
const MAX_ELEMENT_ID_LENGTH = 256
const MAX_ACTION_LENGTH = 128

// Virtual-key codes sent to the worker. The worker keeps an independent allowlist.
const VK_SHIFT = 0xa0
const VK_CONTROL = 0xa2
const VK_MENU = 0xa4
const VK_LWIN = 0x5b

const MODIFIER_VKS: Readonly<Record<string, number>> = Object.freeze({
  ctrl: VK_CONTROL,
  alt: VK_MENU,
  shift: VK_SHIFT,
  win: VK_LWIN,
})

const POINTER_MODIFIERS: ReadonlySet<string> = new Set(['ctrl', 'alt', 'shift', 'win'])
const KEYBOARD_MODIFIERS: ReadonlySet<string> = new Set(['ctrl', 'alt', 'shift'])

export interface ValidatedInputCall {
  readonly method: (typeof WINDOWS_INPUT_METHODS)[number]
  readonly params: Readonly<Record<string, unknown>>
}

export interface ValidatedElementCall {
  readonly method: (typeof WINDOWS_ELEMENT_METHODS)[number]
  readonly elementId: string
  readonly params: Readonly<Record<string, unknown>>
}

// Bounded, case-sensitive action allowlist. The keys are the public action names accepted by
// performAction; the values are the canonical tokens sent to the input worker.
const ELEMENT_ACTIONS: ReadonlyMap<string, string> = new Map<string, string>([
  ['invoke', 'invoke'],
  ['Invoke.Invoke', 'invoke'],
  ['toggle', 'toggle'],
  ['Toggle.Toggle', 'toggle'],
  ['expand', 'expand'],
  ['ExpandCollapse.Expand', 'expand'],
  ['collapse', 'collapse'],
  ['ExpandCollapse.Collapse', 'collapse'],
  ['select', 'select'],
  ['SelectionItem.Select', 'select'],
  ['addToSelection', 'addToSelection'],
  ['SelectionItem.AddToSelection', 'addToSelection'],
  ['removeFromSelection', 'removeFromSelection'],
  ['SelectionItem.RemoveFromSelection', 'removeFromSelection'],
  ['scroll', 'scrollIntoView'],
  ['scrollIntoView', 'scrollIntoView'],
  ['ScrollItem.ScrollIntoView', 'scrollIntoView'],
])

function invalid(): never {
  throw windowsError('INVALID_ARGUMENT')
}

function unsupported(): never {
  throw windowsError('UNSUPPORTED_INPUT')
}

function requireSystemRoute(call: Record<string, unknown>): void {
  const requested = call.useSystemInput
  if (requested === true) return
  if (requested === undefined || requested === false) throw windowsError('INPUT_ROUTE_UNSUPPORTED')
  throw invalid()
}

/** Coordinates reach the native port already resolved by the core facade to window-local pixels. */
function point(value: unknown): { readonly x: number; readonly y: number } {
  if (!isRecord(value)) return invalid()
  if ('elementId' in value) return invalid()
  if (value.relative !== undefined && value.relative !== false) return invalid()
  const x = value.x
  const y = value.y
  if (typeof x !== 'number' || typeof y !== 'number') return invalid()
  if (!Number.isFinite(x) || !Number.isFinite(y)) return invalid()
  if (x < 0 || y < 0 || x > MAX_WINDOW_COORDINATE || y > MAX_WINDOW_COORDINATE) return invalid()
  return { x, y }
}

function modifierVks(value: unknown, allowed: ReadonlySet<string>): readonly number[] {
  if (!Array.isArray(value) || value.length > MAX_MODIFIERS) return invalid()
  const result: number[] = []
  for (const raw of value) {
    if (typeof raw !== 'string') return invalid()
    const name = raw === 'control' ? 'ctrl' : raw
    if (!allowed.has(name)) return unsupported()
    const vk = MODIFIER_VKS[name]
    if (vk === undefined) return unsupported()
    if (!result.includes(vk)) result.push(vk)
  }
  return result
}

function button(value: unknown): 'left' | 'right' | 'middle' {
  if (typeof value !== 'string') return invalid()
  if (value === 'left' || value === 'right' || value === 'middle') return value
  return unsupported()
}

function wheelSteps(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return invalid()
  if (value === 0) return 0
  const steps = Math.sign(value) * Math.round(Math.abs(value) / WHEEL_DELTA)
  if (steps === 0 || Math.abs(steps) > MAX_WHEEL_STEPS) return invalid()
  return steps
}

function wheelAxes(delta: unknown): { readonly verticalSteps: number; readonly horizontalSteps: number } {
  if (!isRecord(delta)) return invalid()
  const verticalSteps = wheelSteps(delta.y)
  const horizontalSteps = wheelSteps(delta.x)
  if (verticalSteps === 0 && horizontalSteps === 0) return invalid()
  return { verticalSteps, horizontalSteps }
}

const KEY_VK = new Map<string, number>()
function addKeys(names: readonly string[], vk: number): void {
  for (const name of names) KEY_VK.set(name, vk)
}

for (let code = 0; code < 26; code++) {
  const upper = String.fromCharCode(0x41 + code)
  addKeys([upper, upper.toLowerCase()], 0x41 + code)
}
for (let digit = 0; digit <= 9; digit++) {
  const name = String(digit)
  addKeys([name], 0x30 + digit)
  addKeys(['numpad' + name], 0x60 + digit)
}
for (let fn = 1; fn <= 24; fn++) addKeys(['f' + fn], 0x70 + fn - 1)

addKeys(['enter', 'return'], 0x0d)
addKeys(['escape', 'esc'], 0x1b)
addKeys(['tab'], 0x09)
addKeys(['space', 'spacebar'], 0x20)
addKeys(['backspace', 'back'], 0x08)
addKeys(['delete', 'del'], 0x2e)
addKeys(['insert', 'ins'], 0x2d)
addKeys(['home'], 0x24)
addKeys(['end'], 0x23)
addKeys(['pageup', 'pgup'], 0x21)
addKeys(['pagedown', 'pgdn'], 0x22)
addKeys(['up', 'arrowup'], 0x26)
addKeys(['down', 'arrowdown'], 0x28)
addKeys(['left', 'arrowleft'], 0x25)
addKeys(['right', 'arrowright'], 0x27)
addKeys(['capslock', 'caps'], 0x14)
addKeys(['numlock'], 0x90)
addKeys(['scrolllock'], 0x91)
addKeys(['printscreen', 'prtsc', 'prtscreen'], 0x2c)
addKeys(['pause', 'break'], 0x13)
addKeys(['contextmenu', 'apps', 'menu'], 0x5d)
addKeys(['shift'], VK_SHIFT)
addKeys(['ctrl', 'control'], VK_CONTROL)
addKeys(['alt'], VK_MENU)
addKeys(['win', 'meta', 'super', 'lwin'], VK_LWIN)

// Unshifted US-layout punctuation virtual keys. Shifted symbols are typed with typeText or
// produced with the Shift modifier; they are not silently rewritten here.
addKeys(['-', 'minus'], 0xbd)
addKeys(['=', 'equal', 'equals'], 0xbb)
addKeys([',', 'comma'], 0xbc)
addKeys(['.', 'period', 'dot'], 0xbe)
addKeys(['/', 'slash'], 0xbf)
addKeys(['`', 'backtick', 'backquote', 'grave', 'tilde'], 0xc0)
addKeys(['[', 'leftbracket', 'bracketleft'], 0xdb)
addKeys(['\\', 'backslash'], 0xdc)
addKeys([']', 'rightbracket', 'bracketright'], 0xdd)
addKeys([';', 'semicolon'], 0xba)
addKeys(["'", 'quote', 'apostrophe'], 0xde)

addKeys(['numpadmultiply'], 0x6a)
addKeys(['numpadadd'], 0x6b)
addKeys(['numpadseparator'], 0x6c)
addKeys(['numpadsubtract'], 0x6d)
addKeys(['numpaddecimal'], 0x6e)
addKeys(['numpaddivide'], 0x6f)

/** Normalize common DSH key names and return a virtual-key code, or reject before any input. */
export function keyToVirtualKey(value: unknown): number {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_KEY_NAME_LENGTH) return invalid()
  if (value === ' ') return 0x20
  if (value.length === 1) {
    const upper = value.toUpperCase()
    if (upper >= 'A' && upper <= 'Z') return upper.charCodeAt(0)
    if (value >= '0' && value <= '9') return value.charCodeAt(0)
    const symbol = KEY_VK.get(value)
    if (symbol !== undefined) return symbol
    return unsupported()
  }
  const normalized = value.toLowerCase().replace(/[\s_-]+/g, '')
  if (normalized.length === 0) return unsupported()
  const vk = KEY_VK.get(normalized)
  if (vk === undefined) return unsupported()
  return vk
}

/**
 * Validate a NativeCall that targets system input and map it to a worker request.
 * Unsupported methods, background-only routes and malformed arguments are rejected here,
 * before any worker request is written.
 */
export function mapInputCall(call: unknown): ValidatedInputCall {
  if (!isRecord(call) || typeof call.method !== 'string') return invalid()
  switch (call.method) {
    case 'mouseMove': {
      requireSystemRoute(call)
      const target = point(call.target)
      return { method: 'mouseMove', params: { x: target.x, y: target.y } }
    }
    case 'click': {
      requireSystemRoute(call)
      const target = point(call.target)
      const chosen = button(call.button)
      if (call.count !== 1 && call.count !== 2) return invalid()
      const modifiers = modifierVks(call.modifiers, POINTER_MODIFIERS)
      const holdMs = call.holdMs
      if (
        typeof holdMs !== 'number' ||
        !Number.isSafeInteger(holdMs) ||
        holdMs < 0 ||
        holdMs > MAX_CLICK_HOLD_MS
      ) {
        return invalid()
      }
      return {
        method: 'click',
        params: { x: target.x, y: target.y, button: chosen, count: call.count, modifiers, holdMs },
      }
    }
    case 'toggleMouse': {
      const chosen = button(call.button)
      const direction = call.direction
      if (direction !== 'down' && direction !== 'up') return invalid()
      // A press is system-only; its release follows the press route and carries no route flag.
      if (direction === 'down') requireSystemRoute(call)
      else if (call.useSystemInput !== undefined) return invalid()
      return { method: 'toggleMouse', params: { button: chosen, direction } }
    }
    case 'drag': {
      requireSystemRoute(call)
      const from = point(call.from)
      const to = point(call.to)
      const chosen = button(call.button)
      const modifiers = modifierVks(call.modifiers, POINTER_MODIFIERS)
      return {
        method: 'drag',
        params: { fromX: from.x, fromY: from.y, toX: to.x, toY: to.y, button: chosen, modifiers },
      }
    }
    case 'scroll': {
      // DSH Windows treats scroll as system input regardless of any explicit route field.
      const target = point(call.target)
      const axes = wheelAxes(call.delta)
      return { method: 'scroll', params: { x: target.x, y: target.y, ...axes } }
    }
    case 'typeText': {
      // DSH Windows treats typeText as system input; it is sent as Unicode key events only.
      const text = call.text
      if (typeof text !== 'string' || text.length === 0 || text.length > MAX_TYPE_TEXT_UNITS) return invalid()
      return { method: 'typeText', params: { text } }
    }
    case 'pressKey': {
      requireSystemRoute(call)
      const vk = keyToVirtualKey(call.key)
      const modifiers = modifierVks(call.modifiers, KEYBOARD_MODIFIERS)
      return { method: 'pressKey', params: { vk, modifiers } }
    }
    case 'sendKeyEvent': {
      requireSystemRoute(call)
      const direction = call.direction
      if (direction !== 'down' && direction !== 'up') return invalid()
      const vk = keyToVirtualKey(call.key)
      return { method: 'sendKeyEvent', params: { vk, direction } }
    }
    default:
      throw windowsError('UNSUPPORTED_METHOD', 'This method is not supported by the Windows provider.')
  }
}

function elementId(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ELEMENT_ID_LENGTH) return invalid()
  return value
}

/**
 * Validate a UI Automation element action and map it to a worker request. The opaque element ID
 * is returned separately: only the port can resolve it to the retained worker snapshot/index.
 * Unknown actions and malformed arguments are rejected here, before any worker request.
 */
export function mapElementCall(call: unknown): ValidatedElementCall {
  if (!isRecord(call) || typeof call.method !== 'string') return invalid()
  switch (call.method) {
    case 'invoke': {
      return { method: 'invoke', elementId: elementId(call.elementId), params: {} }
    }
    case 'performAction': {
      const id = elementId(call.elementId)
      const action = call.action
      if (typeof action !== 'string' || action.length === 0 || action.length > MAX_ACTION_LENGTH) return invalid()
      const mapped = ELEMENT_ACTIONS.get(action)
      if (mapped === undefined) {
        throw windowsError('UNSUPPORTED_ACTION', 'This UI Automation action is not supported by the Windows provider.')
      }
      const actionArguments = call.actionArguments
      if (actionArguments !== undefined) {
        if (!isRecord(actionArguments)) return invalid()
        if (Object.keys(actionArguments).length > 0) {
          throw windowsError('UNSUPPORTED_ACTION', 'This UI Automation action does not accept arguments on the Windows provider.')
        }
      }
      return { method: 'performAction', elementId: id, params: { action: mapped } }
    }
    case 'setValue': {
      const id = elementId(call.elementId)
      const value = call.value
      if (typeof value !== 'string' || value.length > MAX_SET_VALUE_UNITS) return invalid()
      return { method: 'setValue', elementId: id, params: { value } }
    }
    case 'selectText': {
      const id = elementId(call.elementId)
      const text = call.text
      if (typeof text !== 'string' || text.length === 0 || text.length > MAX_SELECT_TEXT_UNITS) return invalid()
      const mode = call.mode
      if (mode !== 'select' && mode !== 'before' && mode !== 'after') return invalid()
      return { method: 'selectText', elementId: id, params: { text, mode } }
    }
    default:
      throw windowsError('UNSUPPORTED_METHOD', 'This method is not supported by the Windows provider.')
  }
}
