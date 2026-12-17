import type {
  AccessibilityTreeInput,
  ClickInput,
  ObserveAction,
  ObserveCommand,
  PressKeyInput,
  ScrollInput,
  ToolCommand,
  TypeTextInput,
} from './types.ts'
import type { ConsentScope, Modifier, MouseButton, WindowTarget } from '@ih-neo/computer-use'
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
  const args = requireObject(value)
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
      ])
      const { action: _action, ...rest } = args
      return { action: 'getAccessibilityTree', input: validateAccessibilityTreeInput(rest) }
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
