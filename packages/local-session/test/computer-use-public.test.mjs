import { expect, test } from 'vitest'
import * as core from '@ih-neo/computer-use'
import * as host from '@ih-neo/local-session'
import * as computerUseHost from '@ih-neo/computer-use-host'

const publicNames = [
  'ALWAYS_SYSTEM_INPUT_METHODS',
  'isSystemInputMethod',
  'CuaError',
  'NativeError',
  'ConsentStore',
  'KEYBOARD_METHODS',
  'SYSTEM_INPUT_METHODS',
  'assertMethod',
  'createComputerUseRegistry',
  'createConsentPort',
  'createCua',
  'decideInputGap',
  'disruptionLevel',
  'normalizeInputGap',
  'normalizeModifiers',
  'resolveWindowPoint',
  'systemInputAvailable',
]

test('re-exports the computer-use public core boundary through local-session', () => {
  for (const name of publicNames) {
    expect(host[name], name).toBe(core[name])
  }
  expect(host.createComputerUseInputGate).toBe(computerUseHost.createComputerUseInputGate)
})

test('importing the host boundary registers no provider and requires injected native and consent ports', async () => {
  const registry = host.createComputerUseRegistry()
  expect(registry.provider).toBeUndefined()

  const store = new host.ConsentStore()
  expect(store.authorize({ id: 'app-1', name: 'Example' }, { conversationId: 'c1' })).toEqual({
    decision: 'ask',
  })
  expect(
    host.resolveWindowPoint(
      { window: { width: 200, height: 100 }, observed: true },
      { x: 500, y: 500, relative: true },
    ),
  ).toEqual({ x: 100, y: 50 })
  expect(host.normalizeInputGap()).toEqual({ quietForMs: 500, maxWaitMs: 2000, events: 'keyboard' })
  expect(host.decideInputGap({ policy: 'off', startedAt: 0, now: 1, activity: null })).toEqual({
    decision: 'proceed',
  })

  // No default native driver, consent UI or tool exists: the host must inject them.
  expect(() => host.createCua()).toThrow(TypeError)
  expect(() => host.createCua({})).toThrow(TypeError)
  expect(() => host.createCua({ native: {}, consent: {}, session: { conversationId: 'c1' } })).not.toThrow()
  expect(registry.provider).toBeUndefined()
})
