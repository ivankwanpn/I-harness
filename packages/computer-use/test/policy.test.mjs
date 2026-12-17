import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  ALWAYS_SYSTEM_INPUT_METHODS,
  CuaError,
  KEYBOARD_METHODS,
  SYSTEM_INPUT_METHODS,
  assertMethod,
  disruptionLevel,
  isSystemInputMethod,
  normalizeModifiers,
  systemInputAvailable,
} from '../src/index.ts'

function capabilities(overrides = {}) {
  return {
    platform: 'windows',
    methods: ['mouseMove', 'click', 'pressKey', 'typeText', 'activate', 'show'],
    appLevelAccessibility: false,
    systemInput: true,
    keyboard: ['window'],
    browser: false,
    coordinateSpace: 'screenshot-pixels',
    sessionLocked: false,
    ...overrides,
  }
}

function code(expected, fn) {
  assert.throws(fn, (error) => error instanceof CuaError && error.code === expected)
}

test('exposes the system-input methods and keyboard methods of the DSH contract', () => {
  assert.deepEqual(SYSTEM_INPUT_METHODS, ['mouseMove', 'toggleMouse', 'click', 'drag', 'pressKey', 'sendKeyEvent'])
  assert.deepEqual(ALWAYS_SYSTEM_INPUT_METHODS, ['typeText', 'paste', 'scroll'])
  assert.deepEqual(KEYBOARD_METHODS, ['typeText', 'paste', 'pressKey', 'sendKeyEvent'])
})

test('classifies always-system and explicit system-input methods', () => {
  for (const method of ['typeText', 'paste', 'scroll']) {
    assert.equal(isSystemInputMethod(method), true, method)
    assert.equal(isSystemInputMethod(method, false), true, method)
    assert.equal(isSystemInputMethod(method, true), true, method)
  }
  for (const method of SYSTEM_INPUT_METHODS) {
    assert.equal(isSystemInputMethod(method), false, method)
    assert.equal(isSystemInputMethod(method, false), false, method)
    assert.equal(isSystemInputMethod(method, true), true, method)
  }
  for (const method of ['invoke', 'performAction', 'setValue', 'selectText', 'activate', 'listApps']) {
    assert.equal(isSystemInputMethod(method), false, method)
    assert.equal(isSystemInputMethod(method, false), false, method)
    assert.equal(isSystemInputMethod(method, true), false, method)
  }
})

test('maps actions to the four disruption levels', () => {
  assert.equal(disruptionLevel('click'), 4)
  assert.equal(disruptionLevel('click', { useSystemInput: true }), 1)
  assert.equal(disruptionLevel('click', { useSystemInput: false }), 4)
  assert.equal(disruptionLevel('typeText'), 1)
  assert.equal(disruptionLevel('paste'), 1)
  assert.equal(disruptionLevel('scroll'), 1)
  assert.equal(disruptionLevel('activate'), 2)
  assert.equal(disruptionLevel('show'), 3)
  assert.equal(disruptionLevel('show', { useSystemInput: false }), 3)
})

test('system input is offered only when the provider supports it and the profile allows it', () => {
  assert.equal(systemInputAvailable({ profileBlocked: false, providerSupports: true }), true)
  assert.equal(systemInputAvailable({ profileBlocked: true, providerSupports: true }), false)
  assert.equal(systemInputAvailable({ profileBlocked: false, providerSupports: false }), false)
})

test('assertMethod refuses an unsupported method and a provider without keyboard input', () => {
  assert.doesNotThrow(() => assertMethod(capabilities(), 'click'))
  code('UNSUPPORTED_METHOD', () => assertMethod(capabilities(), 'drag'))
  code('KEYBOARD_UNSUPPORTED', () => assertMethod(capabilities({ keyboard: [] }), 'pressKey'))
  code('KEYBOARD_UNSUPPORTED', () => assertMethod(capabilities({ keyboard: [] }), 'typeText'))
  assert.doesNotThrow(() => assertMethod(capabilities({ methods: ['pressKey'], keyboard: ['window'] }), 'pressKey'))
})

test('normalizes modifiers and rejects the win modifier on keyboard methods', () => {
  assert.deepEqual(normalizeModifiers(undefined, { pointer: true }), [])
  assert.deepEqual(normalizeModifiers(['ctrl', 'ctrl', 'shift'], { pointer: false }), ['ctrl', 'shift'])
  assert.deepEqual(normalizeModifiers(['win', 'alt'], { pointer: true }), ['win', 'alt'])
  code('INVALID_ARGUMENT', () => normalizeModifiers(['win'], { pointer: false }))
  code('INVALID_ARGUMENT', () => normalizeModifiers(['meta'], { pointer: true }))
  code('INVALID_ARGUMENT', () => normalizeModifiers('ctrl', { pointer: true }))
})
