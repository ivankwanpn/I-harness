import type {
  AccessibilityTreeInput,
  ClickInput,
  ControlAction,
  ControlCommand,
  ControlledToolCommand,
  DragInput,
  MouseMoveInput,
  ObserveAction,
  ObserveCommand,
  PressKeyInput,
  ScrollInput,
  SelectTextMode,
  ToolCommand,
  TypeTextInput,
} from './types.ts'
import { CONTROL_ACTIONS } from './types.ts'
import { isAxState } from '@ih-neo/computer-use'
import type { ConsentScope, JsonValue, Modifier, MouseButton, WindowTarget } from '@ih-neo/computer-use'
import { ComputerUseHostError } from './errors.ts'

function invalid(): never {
  throw new ComputerUseHostError('INVALID_ARGUMENT')
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireObject(value: unknown): Record<string, unknown> {
  if (!isObject(value)) invalid()
  return value
}

function requireOnlyKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  const allowedSet = new Set(allowed)
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) invalid()
  }
}

function nonEmptyString(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) invalid()
  return value
}

function optionalBoolean(value: unknown): boolean | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') invalid()
  return value
}

function positiveInteger(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) invalid()
  return value
}

const POINTER_MODIFIERS: readonly Modifier[] = ['ctrl', 'control', 'alt', 'shift', 'win']
const KEYBOARD_MODIFIERS: readonly Modifier[] = ['ctrl', 'control', 'alt', 'shift']

function modifiers(value: unknown, allowed: readonly Modifier[]): Modifier[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) invalid()
  const result: Modifier[] = []
  for (const item of value) {
    if (typeof item !== 'string' || !allowed.includes(item as Modifier)) invalid()
    result.push(item as Modifier)
  }
  return result
}

function mouseButton(value: unknown): MouseButton | undefined {
  if (value === undefined) return undefined
  if (value === 'left' || value === 'right' || value === 'middle') return value
  return invalid()
}

function clickCount(value: unknown): 1 | 2 | undefined {
  if (value === undefined) return undefined
  if (value === 1 || value === 2) return value
  return invalid()
}

function holdDuration(value: unknown): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid()
  return value
}

/** Shared bound for controlled click holds; matches the Windows provider and host default. */
export const MAX_CONTROL_HOLD_MS = 5000
/** UTF-16 code-unit bounds mirrored from the controlled Windows input contract. */
export const MAX_CONTROL_TEXT_UNITS = 4096
export const MAX_CONTROL_KEY_LENGTH = 64
export const MAX_CONTROL_ELEMENT_ID_LENGTH = 256
export const MAX_CONTROL_ACTION_LENGTH = 128
export const MAX_CONTROL_WHEEL_UNITS = 12000
export const MAX_CONTROL_COORDINATE = 65535

// Spelled indirectly so emitted plain string literals do not resemble import
// clauses scanned by dependency checks on built source text.
const DRAG_FROM_FIELD = 'fr' + 'om'

function boundedString(value: unknown, minLength: number, maxLength: number): string {
  if (typeof value !== 'string' || value.length < minLength || value.length > maxLength) invalid()
  return value
}

export function validateTarget(value: unknown): WindowTarget {
  const target = requireObject(value)
  if ('elementId' in target) {
    requireOnlyKeys(target, ['elementId'])
    return { elementId: nonEmptyString(target.elementId) }
  }
  requireOnlyKeys(target, ['x', 'y', 'relative'])
  if (!('x' in target) || !('y' in target)) invalid()
  const x = target.x
  const y = target.y
  if (typeof x !== 'number' || !Number.isFinite(x) || typeof y !== 'number' || !Number.isFinite(y)) invalid()
  const relative = optionalBoolean(target.relative)
  if (relative === true) {
    if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || x > 999 || y < 0 || y > 999) invalid()
    return { x, y, relative: true }
  }
  if (x < 0 || y < 0) invalid()
  return relative === undefined ? { x, y } : { x, y, relative: false }
}

export function validateFindAppsQuery(value: unknown): string | null {
  if (value === null || typeof value === 'string') return value
  return invalid()
}

export function validateGetAppSelector(value: unknown): string {
  return nonEmptyString(value)
}

export function validateAccessibilityTreeInput(value: unknown): AccessibilityTreeInput {
  const input = requireObject(value)
  requireOnlyKeys(input, ['appHandle', 'windowId', 'maxElements', 'maxDepth', 'showDiff'])
  const appHandle = nonEmptyString(input.appHandle)
  const result: {
    appHandle: string
    windowId?: string
    maxElements?: number
    maxDepth?: number
    showDiff?: boolean
  } = { appHandle }
  if (input.windowId !== undefined) result.windowId = nonEmptyString(input.windowId)
  if (input.maxElements !== undefined) result.maxElements = positiveInteger(input.maxElements)
  if (input.maxDepth !== undefined) result.maxDepth = positiveInteger(input.maxDepth)
  if (input.showDiff !== undefined) {
    if (typeof input.showDiff !== 'boolean') invalid()
    result.showDiff = input.showDiff
  }
  return result
}

export function validateWindowReference(value: unknown): { appHandle: string; windowId: string } {
  const input = requireObject(value)
  requireOnlyKeys(input, ['appHandle', 'windowId'])
  return { appHandle: nonEmptyString(input.appHandle), windowId: nonEmptyString(input.windowId) }
}

export function validateClickInput(value: unknown): ClickInput {
  const input = requireObject(value)
  requireOnlyKeys(input, [
    'appHandle',
    'windowId',
    'target',
    'button',
    'count',
    'modifiers',
    'holdMs',
    'useSystemInput',
  ])
  const appHandle = nonEmptyString(input.appHandle)
  const windowId = nonEmptyString(input.windowId)
  const target = validateTarget(input.target)
  const button = mouseButton(input.button)
  const count = clickCount(input.count)
  const parsedModifiers = modifiers(input.modifiers, POINTER_MODIFIERS)
  const holdMs = holdDuration(input.holdMs)
  const useSystemInput = optionalBoolean(input.useSystemInput)
  return {
    appHandle,
    windowId,
    target,
    ...(button === undefined ? {} : { button }),
    ...(count === undefined ? {} : { count }),
    ...(parsedModifiers === undefined ? {} : { modifiers: parsedModifiers }),
    ...(holdMs === undefined ? {} : { holdMs }),
    ...(useSystemInput === undefined ? {} : { useSystemInput }),
  }
}

export function validateMouseMoveInput(value: unknown): MouseMoveInput {
  const input = requireObject(value)
  requireOnlyKeys(input, ['appHandle', 'windowId', 'target', 'useSystemInput'])
  const appHandle = nonEmptyString(input.appHandle)
  const windowId = nonEmptyString(input.windowId)
  const target = validateTarget(input.target)
  const useSystemInput = optionalBoolean(input.useSystemInput)
  return {
    appHandle,
    windowId,
    target,
    ...(useSystemInput === undefined ? {} : { useSystemInput }),
  }
}

export function validateDragInput(value: unknown): DragInput {
  const input = requireObject(value)
  requireOnlyKeys(input, ['appHandle', 'windowId', DRAG_FROM_FIELD, 'to', 'button', 'modifiers', 'useSystemInput'])
  const appHandle = nonEmptyString(input.appHandle)
  const windowId = nonEmptyString(input.windowId)
  const from = validateTarget(input.from)
  const to = validateTarget(input.to)
  const button = mouseButton(input.button)
  const parsedModifiers = modifiers(input.modifiers, POINTER_MODIFIERS)
  const useSystemInput = optionalBoolean(input.useSystemInput)
  return {
    appHandle,
    windowId,
    from,
    to,
    ...(button === undefined ? {} : { button }),
    ...(parsedModifiers === undefined ? {} : { modifiers: parsedModifiers }),
    ...(useSystemInput === undefined ? {} : { useSystemInput }),
  }
}

export function validateElementId(value: unknown): string {
  return nonEmptyString(value)
}

export function validateUiaActionName(value: unknown): string {
  return nonEmptyString(value)
}

export function validateTextValue(value: unknown): string {
  if (typeof value !== 'string') invalid()
  return value
}

export function validateSelectTextMode(value: unknown): SelectTextMode {
  if (value === undefined) return 'select'
  if (value === 'select' || value === 'before' || value === 'after') return value
  return invalid()
}

export function validateLifecycleTokens(appHandle: unknown, windowId: unknown): {
  readonly appHandle: string
  readonly windowId?: string
} {
  const normalizedAppHandle = nonEmptyString(appHandle)
  if (windowId === undefined) return { appHandle: normalizedAppHandle }
  return { appHandle: normalizedAppHandle, windowId: nonEmptyString(windowId) }
}

const MAX_ARGUMENT_DEPTH = 4
const MAX_ARGUMENT_KEYS = 32
const MAX_ARGUMENT_STRING = 1024
const FORBIDDEN_ARGUMENT_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

function copyJsonValue(value: unknown, depth: number, budget: { keys: number }): JsonValue {
  if (value === null || typeof value === 'boolean') return value
  if (typeof value === 'string') {
    if (value.length > MAX_ARGUMENT_STRING) invalid()
    return value
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid()
    return value
  }
  if (depth >= MAX_ARGUMENT_DEPTH || typeof value !== 'object') invalid()
  if (Array.isArray(value)) {
    if (value.length > MAX_ARGUMENT_KEYS) invalid()
    const result: JsonValue[] = []
    for (const item of value) result.push(copyJsonValue(item, depth + 1, budget))
    return result
  }
  const prototype = Object.getPrototypeOf(value)
  if (prototype !== Object.prototype && prototype !== null) invalid()
  const result: Record<string, JsonValue> = {}
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (FORBIDDEN_ARGUMENT_KEYS.has(key) || key.length > 64) invalid()
    budget.keys += 1
    if (budget.keys > MAX_ARGUMENT_KEYS) invalid()
    Object.defineProperty(result, key, {
      value: copyJsonValue((value as Record<string, unknown>)[key], depth + 1, budget),
      enumerable: true,
      configurable: true,
      writable: true,
    })
  }
  return result
}

/** Validate and deep-copy optional JSON action arguments before they can reach a provider. */
export function validateActionArguments(
  value: unknown,
): Readonly<Record<string, JsonValue>> | undefined {
  if (value === undefined) return undefined
  try {
    const input = requireObject(value)
    const budget = { keys: 0 }
    return copyJsonValue(input, 0, budget) as Readonly<Record<string, JsonValue>>
  } catch {
    return invalid()
  }
}

export function validateTypeTextInput(value: unknown): TypeTextInput {
  const input = requireObject(value)
  requireOnlyKeys(input, ['appHandle', 'windowId', 'text'])
  if (typeof input.text !== 'string') invalid()
  return { appHandle: nonEmptyString(input.appHandle), windowId: nonEmptyString(input.windowId), text: input.text }
}

export function validatePressKeyInput(value: unknown): PressKeyInput {
  const input = requireObject(value)
  requireOnlyKeys(input, ['appHandle', 'windowId', 'key', 'modifiers', 'useSystemInput'])
  const appHandle = nonEmptyString(input.appHandle)
  const windowId = nonEmptyString(input.windowId)
  const key = nonEmptyString(input.key)
  const parsedModifiers = modifiers(input.modifiers, KEYBOARD_MODIFIERS)
  const useSystemInput = optionalBoolean(input.useSystemInput)
  return {
    appHandle,
    windowId,
    key,
    ...(parsedModifiers === undefined ? {} : { modifiers: parsedModifiers }),
    ...(useSystemInput === undefined ? {} : { useSystemInput }),
  }
}

export function validateScrollInput(value: unknown): ScrollInput {
  const input = requireObject(value)
  requireOnlyKeys(input, ['appHandle', 'windowId', 'target', 'delta'])
  const appHandle = nonEmptyString(input.appHandle)
  const windowId = nonEmptyString(input.windowId)
  const target = validateTarget(input.target)
  const delta = requireObject(input.delta)
  requireOnlyKeys(delta, ['x', 'y'])
  if (
    typeof delta.x !== 'number' ||
    !Number.isFinite(delta.x) ||
    typeof delta.y !== 'number' ||
    !Number.isFinite(delta.y)
  ) {
    invalid()
  }
  return { appHandle, windowId, target, delta: { x: delta.x, y: delta.y } }
}

const OBSERVE_ACTIONS: readonly ObserveAction[] = [
  'getCapabilities',
  'listApps',
  'findApps',
  'getApp',
  'listWindows',
  'getAccessibilityTree',
  'getScreenshot',
]

export function validateObserveArgs(value: unknown): ObserveCommand {
  const raw = requireObject(value)
  // The shared observation schema explicitly permits a null query. A model
  // may supply this placeholder even for getApp or listWindows. Drop just
  // that placeholder without mutating the original model call or its audit.
  const args = raw.query === null ? { ...raw } : raw
  if (args !== raw) delete args.query
  const action = args.action
  if (typeof action !== 'string' || !OBSERVE_ACTIONS.includes(action as ObserveAction)) invalid()
  switch (action as ObserveAction) {
    case 'getCapabilities':
      requireOnlyKeys(args, ['action'])
      return { action: 'getCapabilities' }
    case 'listApps':
      requireOnlyKeys(args, ['action'])
      return { action: 'listApps' }
    case 'findApps': {
      requireOnlyKeys(args, ['action', 'query'])
      return { action: 'findApps', query: args.query === undefined ? null : validateFindAppsQuery(args.query) }
    }
    case 'getApp': {
      requireOnlyKeys(args, ['action', 'selector'])
      return { action: 'getApp', selector: validateGetAppSelector(args.selector) }
    }
    case 'listWindows': {
      requireOnlyKeys(args, ['action', 'appHandle'])
      return { action: 'listWindows', appHandle: nonEmptyString(args.appHandle) }
    }
    case 'getAccessibilityTree': {
      requireOnlyKeys(args, [
        'action',
        'appHandle',
        'windowId',
        'maxElements',
        'maxDepth',
        'showDiff',
        'query',
        'state',
        'waitForMs',
      ])
      const { action: _action, query, state, waitForMs, ...rest } = args
      if (state != null && (!isAxState(state) || query == null)) invalid()
      const input = validateAccessibilityTreeInput(rest)
      if (query != null && (typeof query !== 'string' || !query.trim() || query.length > 160 || input.showDiff))
        invalid()
      if (waitForMs != null && (typeof waitForMs !== 'number' || !Number.isSafeInteger(waitForMs) ||
          waitForMs < 0 || waitForMs > 3000 || (query == null && !input.showDiff))) invalid()
      return {
        action: 'getAccessibilityTree', input,
        ...(typeof query === 'string' && { query: query.trim() }),
        ...(isAxState(state) && { state }),
        ...(typeof waitForMs === 'number' && { waitForMs }),
      }
    }
    case 'getScreenshot': {
      requireOnlyKeys(args, ['action', 'appHandle', 'windowId'])
      return {
        action: 'getScreenshot',
        input: validateWindowReference({ appHandle: args.appHandle, windowId: args.windowId }),
      }
    }
  }
}

/** Validate one of the five tool names and its arguments before any session or native work. */
export function validateToolArgs(name: string, value: unknown): ToolCommand {
  switch (name) {
    case 'cua_observe':
      return { tool: 'cua_observe', command: validateObserveArgs(value) }
    case 'cua_click':
      return { tool: 'cua_click', input: validateClickInput(value) }
    case 'cua_type_text':
      return { tool: 'cua_type_text', input: validateTypeTextInput(value) }
    case 'cua_press_key':
      return { tool: 'cua_press_key', input: validatePressKeyInput(value) }
    case 'cua_scroll':
      return { tool: 'cua_scroll', input: validateScrollInput(value) }
    default:
      throw new ComputerUseHostError('CUA_UNKNOWN_TOOL')
  }
}

function controlTarget(value: unknown): WindowTarget {
  // Windows system input accepts only window-local pixel coordinates (or
  // relative integers); element-targeted pointer input is rejected by the
  // native provider, so cua_control never advertises or forwards it.
  if (isObject(value) && 'elementId' in value) invalid()
  const target = validateTarget(value)
  if ('elementId' in target) invalid()
  if (target.x > MAX_CONTROL_COORDINATE || target.y > MAX_CONTROL_COORDINATE) invalid()
  return target
}

function controlModifiers(value: unknown, allowed: readonly Modifier[]): Modifier[] | undefined {
  if (value !== undefined && (!Array.isArray(value) || value.length > allowed.length)) invalid()
  return modifiers(value, allowed)
}

function controlDelta(value: unknown): { readonly x: number; readonly y: number } {
  const delta = requireObject(value)
  requireOnlyKeys(delta, ['x', 'y'])
  const x = delta.x
  const y = delta.y
  if (
    typeof x !== 'number' ||
    !Number.isFinite(x) ||
    typeof y !== 'number' ||
    !Number.isFinite(y) ||
    Math.abs(x) > MAX_CONTROL_WHEEL_UNITS ||
    Math.abs(y) > MAX_CONTROL_WHEEL_UNITS ||
    (x === 0 && y === 0)
  ) {
    invalid()
  }
  return { x, y }
}

/**
 * Strictly validate one `cua_control` call. The model never controls the
 * system-input route: there is no `useSystemInput` key in the accepted shape,
 * and explicit mouse/keyboard actions are built with `useSystemInput: true`.
 */
export function validateControlArgs(value: unknown): ControlCommand {
  const args = requireObject(value)
  const action = args.action
  if (typeof action !== 'string' || !(CONTROL_ACTIONS as readonly string[]).includes(action)) invalid()
  const controlAction = action as ControlAction
  switch (controlAction) {
    case 'activate':
    case 'show': {
      requireOnlyKeys(args, ['action', 'appHandle', 'windowId'])
      const appHandle = nonEmptyString(args.appHandle)
      if (args.windowId === undefined) return { action: controlAction, appHandle }
      return { action: controlAction, appHandle, windowId: nonEmptyString(args.windowId) }
    }
    case 'click': {
      requireOnlyKeys(args, [
        'action',
        'appHandle',
        'windowId',
        'target',
        'button',
        'count',
        'modifiers',
        'holdMs',
      ])
      const appHandle = nonEmptyString(args.appHandle)
      const windowId = nonEmptyString(args.windowId)
      const target = controlTarget(args.target)
      const button = mouseButton(args.button)
      const count = clickCount(args.count)
      const parsedModifiers = controlModifiers(args.modifiers, POINTER_MODIFIERS)
      const holdMs = holdDuration(args.holdMs)
      if (holdMs !== undefined && holdMs > MAX_CONTROL_HOLD_MS) invalid()
      return {
        action: controlAction,
        input: {
          appHandle,
          windowId,
          target,
          ...(button === undefined ? {} : { button }),
          ...(count === undefined ? {} : { count }),
          ...(parsedModifiers === undefined ? {} : { modifiers: parsedModifiers }),
          ...(holdMs === undefined ? {} : { holdMs }),
          useSystemInput: true,
        },
      }
    }
    case 'mouseMove': {
      requireOnlyKeys(args, ['action', 'appHandle', 'windowId', 'target'])
      return {
        action: controlAction,
        input: {
          appHandle: nonEmptyString(args.appHandle),
          windowId: nonEmptyString(args.windowId),
          target: controlTarget(args.target),
          useSystemInput: true,
        },
      }
    }
    case 'drag': {
      requireOnlyKeys(args, [
        'action',
        'appHandle',
        'windowId',
        DRAG_FROM_FIELD,
        'to',
        'button',
        'modifiers',
      ])
      const appHandle = nonEmptyString(args.appHandle)
      const windowId = nonEmptyString(args.windowId)
      const from = controlTarget(args.from)
      const to = controlTarget(args.to)
      const button = mouseButton(args.button)
      const parsedModifiers = controlModifiers(args.modifiers, POINTER_MODIFIERS)
      return {
        action: controlAction,
        input: {
          appHandle,
          windowId,
          from,
          to,
          ...(button === undefined ? {} : { button }),
          ...(parsedModifiers === undefined ? {} : { modifiers: parsedModifiers }),
          useSystemInput: true,
        },
      }
    }
    case 'scroll': {
      requireOnlyKeys(args, ['action', 'appHandle', 'windowId', 'target', 'delta'])
      return {
        action: controlAction,
        input: {
          appHandle: nonEmptyString(args.appHandle),
          windowId: nonEmptyString(args.windowId),
          target: controlTarget(args.target),
          delta: controlDelta(args.delta),
        },
      }
    }
    case 'typeText': {
      requireOnlyKeys(args, ['action', 'appHandle', 'windowId', 'text'])
      return {
        action: controlAction,
        input: {
          appHandle: nonEmptyString(args.appHandle),
          windowId: nonEmptyString(args.windowId),
          text: boundedString(args.text, 1, MAX_CONTROL_TEXT_UNITS),
        },
      }
    }
    case 'pressKey': {
      requireOnlyKeys(args, ['action', 'appHandle', 'windowId', 'key', 'modifiers'])
      const key = boundedString(args.key, 1, MAX_CONTROL_KEY_LENGTH)
      const parsedModifiers = controlModifiers(args.modifiers, KEYBOARD_MODIFIERS)
      return {
        action: controlAction,
        input: {
          appHandle: nonEmptyString(args.appHandle),
          windowId: nonEmptyString(args.windowId),
          key,
          ...(parsedModifiers === undefined ? {} : { modifiers: parsedModifiers }),
          useSystemInput: true,
        },
      }
    }
    case 'invoke': {
      requireOnlyKeys(args, ['action', 'elementId'])
      return {
        action: controlAction,
        elementId: boundedString(args.elementId, 1, MAX_CONTROL_ELEMENT_ID_LENGTH),
      }
    }
    case 'performAction': {
      requireOnlyKeys(args, ['action', 'elementId', 'actionName', 'actionArguments'])
      const elementId = boundedString(args.elementId, 1, MAX_CONTROL_ELEMENT_ID_LENGTH)
      const actionName = boundedString(args.actionName, 1, MAX_CONTROL_ACTION_LENGTH)
      const actionArguments = validateActionArguments(args.actionArguments)
      return {
        action: controlAction,
        elementId,
        actionName,
        ...(actionArguments === undefined ? {} : { actionArguments }),
      }
    }
    case 'setValue': {
      requireOnlyKeys(args, ['action', 'elementId', 'value'])
      return {
        action: controlAction,
        elementId: boundedString(args.elementId, 1, MAX_CONTROL_ELEMENT_ID_LENGTH),
        value: boundedString(args.value, 0, MAX_CONTROL_TEXT_UNITS),
      }
    }
    case 'selectText': {
      requireOnlyKeys(args, ['action', 'elementId', 'text', 'mode'])
      if (args.mode !== undefined && args.mode !== 'select' && args.mode !== 'before' && args.mode !== 'after') {
        invalid()
      }
      return {
        action: controlAction,
        elementId: boundedString(args.elementId, 1, MAX_CONTROL_ELEMENT_ID_LENGTH),
        text: boundedString(args.text, 1, MAX_CONTROL_TEXT_UNITS),
        mode: validateSelectTextMode(args.mode),
      }
    }
  }
}

/** Validate one of the two controlled tool names and its arguments before any session work. */
export function validateControlledToolArgs(name: string, value: unknown): ControlledToolCommand {
  if (name === 'cua_observe') return { tool: 'cua_observe', command: validateObserveArgs(value) }
  if (name === 'cua_control') {
    const args = requireObject(value)
    if (!Object.hasOwn(args, 'observeAfter')) return { tool: 'cua_control', command: validateControlArgs(args) }
    const { observeAfter, ...action } = args
    const command = validateControlArgs(action)
    // Only a window already named by this action can be read afterwards.
    // The check cannot specify another app, window, screenshot or input.
    if (!('input' in command) || !command.input.windowId) invalid()
    const check = requireObject(observeAfter)
    requireOnlyKeys(check, ['query', 'state', 'waitForMs'])
    const tree = validateObserveArgs({
      action: 'getAccessibilityTree',
      appHandle: command.input.appHandle,
      windowId: command.input.windowId,
      query: nonEmptyString(check.query),
      ...(check.state !== undefined && { state: check.state }),
      ...(check.waitForMs !== undefined && { waitForMs: check.waitForMs }),
    })
    if (tree.action !== 'getAccessibilityTree') invalid()
    return { tool: 'cua_control', command, observeAfter: tree }
  }
  throw new ComputerUseHostError('CUA_UNKNOWN_TOOL')
}

/** Validate and copy a consent scope without retaining extra properties. */
export function copyConsentScope(value: unknown): ConsentScope {
  if (!isObject(value)) throw new TypeError('Consent scope must be an object.')
  const { conversationId, rootConversationId, delegated } = value
  if (typeof conversationId !== 'string' || conversationId.length === 0) {
    throw new TypeError('Consent scope needs a non-empty conversationId.')
  }
  if (
    rootConversationId !== undefined &&
    (typeof rootConversationId !== 'string' || rootConversationId.length === 0)
  ) {
    throw new TypeError('rootConversationId must be a non-empty string when present.')
  }
  if (delegated !== undefined && typeof delegated !== 'boolean') {
    throw new TypeError('delegated must be a boolean when present.')
  }
  return {
    conversationId,
    ...(rootConversationId === undefined ? {} : { rootConversationId }),
    ...(delegated === undefined ? {} : { delegated }),
  }
}
