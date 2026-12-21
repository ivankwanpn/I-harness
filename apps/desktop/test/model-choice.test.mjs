import { expect, it, vi } from 'vitest'
import {
  dropRememberedModel,
  modelAvailable,
  recordedProviderText,
  staleRememberedModel,
} from '../src/model-choice.mjs'
import { preferenceKey } from '../src/workspace-preferences.mjs'

const synthetic = { profile: 'synthetic-profile', model: 'synthetic-cua', reasoningEffort: 'high' }
const cedar = { profile: 'north', model: 'cedar' }
const cedarHigh = { ...cedar, reasoningEffort: 'high' }
const choices = [cedar, { profile: 'south', model: 'cedar' }]
const scope = 'folder-fixture'

it('names past subscriptions without showing the opaque key and keeps distinct API profiles recognizable', () => {
  const profile = 'codex-sub-0123456789abcdef'
  expect(recordedProviderText({ profile, model: 'old' }, null)).toBe('ChatGPT 訂閱')
  expect(recordedProviderText({ profile: 'codex-sub-development', model: 'old' })).toBe('codex-sub-development')
  expect(recordedProviderText(cedar, choices.map(c => ({ ...c, providerLabel: 'Cloud' })))).toBe('Cloud (north)')
  expect(recordedProviderText({ ...cedar, protocol: 'responses' }, [{ ...cedar, providerLabel: 'Other', protocol: 'chat' }]))
    .toBe('north')
  expect(recordedProviderText(null)).toBeUndefined()
})

it('keeps valid remembered selections unchanged and detects only choices absent from the loaded catalog', () => {
  expect(modelAvailable(cedarHigh, choices)).toBe(true)
  expect(modelAvailable(synthetic, choices)).toBe(false)
  expect(modelAvailable(cedar, null)).toBe(false)
  expect(modelAvailable(null, choices)).toBe(false)
  // A direct launch route has no provider profile and remains usable without a directory row.
  expect(modelAvailable({ profile: null, model: 'direct' }, [], { profile: null, model: 'direct' })).toBe(true)
  expect(modelAvailable({ profile: null, model: 'other' }, [], { profile: null, model: 'direct' })).toBe(false)

  const valid = { sessionId: 'session-a', choice: cedarHigh }
  expect(staleRememberedModel(valid, 'session-a', choices)).toBeNull()
  expect(staleRememberedModel({ sessionId: 'session-a', choice: synthetic }, 'session-a', choices)).toEqual(synthetic)
  expect(
    staleRememberedModel({ sessionId: 'session-a', choice: { profile: null, model: 'direct' } }, 'session-a', [], {
      profile: null,
      model: 'direct',
    }),
  ).toBeNull()
  // Loading, absent preference and another session's preference are never treated as stale.
  expect(staleRememberedModel(valid, 'session-a', null)).toBeNull()
  expect(staleRememberedModel(null, 'session-a', choices)).toBeNull()
  expect(staleRememberedModel(valid, 'session-b', choices)).toBeNull()
})

it('removes only the persisted choice that is still stale', () => {
  const key = preferenceKey(scope, 'model', 'session-a')
  const rows = new Map([[key, JSON.stringify({ choice: synthetic, windowId: 'window-1' })]])
  const storage = {
    getItem: vi.fn((name) => rows.get(name) ?? null),
    removeItem: vi.fn((name) => rows.delete(name)),
  }
  // A concurrent newer choice in storage is preserved even if an older stale state is reconciled.
  expect(dropRememberedModel(storage, key, cedar)).toBe(false)
  expect(rows.has(key)).toBe(true)
  expect(dropRememberedModel(storage, key, synthetic)).toBe(true)
  expect(rows.has(key)).toBe(false)
  expect(storage.removeItem).toHaveBeenCalledTimes(1)

  const broken = {
    getItem: vi.fn(() => { throw Error('disabled') }),
    removeItem: vi.fn(),
  }
  expect(dropRememberedModel(broken, key, synthetic)).toBe(false)
  expect(dropRememberedModel(null, key, synthetic)).toBe(false)
  rows.set(key, '{broken')
  expect(dropRememberedModel(storage, key, synthetic)).toBe(false)
  expect(rows.has(key)).toBe(true)
})
