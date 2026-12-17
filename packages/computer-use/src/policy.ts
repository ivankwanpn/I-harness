import { CuaError } from './errors.ts'
import type { CuaCapabilities, CuaMethod, Modifier } from './types.ts'

/** Methods that accept an explicit `useSystemInput` request (DSH's system-input option list). */
export const SYSTEM_INPUT_METHODS: readonly CuaMethod[] = [
  'mouseMove',
  'toggleMouse',
  'click',
  'drag',
  'pressKey',
  'sendKeyEvent',
]

/**
 * Methods that always use system keyboard/mouse input on Windows even though
 * their API has no `useSystemInput` option (DSH always-system semantics).
 */
export const ALWAYS_SYSTEM_INPUT_METHODS: readonly CuaMethod[] = ['typeText', 'paste', 'scroll']

/** Methods that need at least one keyboard scope declared by the provider. */
export const KEYBOARD_METHODS: readonly CuaMethod[] = ['typeText', 'paste', 'pressKey', 'sendKeyEvent']

const MODIFIERS: readonly Modifier[] = ['ctrl', 'control', 'alt', 'shift', 'win']

/** Profile switch and provider capability that decide whether system input may be requested. */
export interface SystemInputPolicy {
  readonly profileBlocked: boolean
  readonly providerSupports: boolean
}

/** System input is offered only when the provider supports it and the profile does not block it. */
export function systemInputAvailable(policy: SystemInputPolicy): boolean {
  return policy.providerSupports && !policy.profileBlocked
}

/**
 * The four disruption levels from DSH's model instructions:
 * 1 system input, 2 foreground activation, 3 background window restore, 4 no interruption.
 */
export function disruptionLevel(method: CuaMethod, options?: { readonly useSystemInput?: boolean }): 1 | 2 | 3 | 4 {
  if (isSystemInputMethod(method, options?.useSystemInput)) return 1
  if (method === 'activate') return 2
  if (method === 'show') return 3
  return 4
}

/**
 * Whether a method is routed through system input. The always-system methods
 * (`typeText`, `paste`, `scroll`) are always true. The six explicit methods
 * are true only for an explicit `useSystemInput: true`; `false` and omitted
 * stay on the provider's background route.
 */
export function isSystemInputMethod(method: CuaMethod, requested?: boolean): boolean {
  if (ALWAYS_SYSTEM_INPUT_METHODS.includes(method)) return true
  return SYSTEM_INPUT_METHODS.includes(method) && requested === true
}

/** Reject a method the provider does not offer, and keyboard input when the provider declares no keyboard scope. */
export function assertMethod(capabilities: CuaCapabilities, method: CuaMethod): void {
  if (!capabilities.methods.includes(method)) {
    throw new CuaError('UNSUPPORTED_METHOD', method + ' is not available on this provider.')
  }
  if (KEYBOARD_METHODS.includes(method) && capabilities.keyboard.length === 0) {
    throw new CuaError('KEYBOARD_UNSUPPORTED', 'This provider does not support keyboard input.')
  }
}

/**
 * Validate and deduplicate modifiers. `win` is accepted only for pointer
 * gestures (click, drag); keyboard methods accept ctrl/control, alt and shift.
 */
export function normalizeModifiers(
  modifiers: readonly string[] | undefined,
  options: { readonly pointer: boolean },
): readonly Modifier[] {
  if (modifiers === undefined) return []
  if (!Array.isArray(modifiers)) throw new CuaError('INVALID_ARGUMENT', 'Modifiers must be an array of names.')
  const result: Modifier[] = []
  for (const value of modifiers) {
    if (typeof value !== 'string' || !MODIFIERS.includes(value as Modifier)) {
      throw new CuaError('INVALID_ARGUMENT', 'Unknown modifier: ' + String(value))
    }
    if (value === 'win' && !options.pointer) {
      throw new CuaError('INVALID_ARGUMENT', 'The win modifier is accepted only by click and drag.')
    }
    if (!result.includes(value as Modifier)) result.push(value as Modifier)
  }
  return result
}
