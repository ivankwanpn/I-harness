import { expect, it } from 'vitest'
import { loggedApproval, rememberedPolicy, savedApproval } from '../src/workspace-preferences.mjs'

it('reads the saved approval choice, including older bare policy strings', () => {
  expect(savedApproval(null)).toBeUndefined()
  expect(savedApproval('ask-all')).toEqual({ policy: 'ask-all', at: 0 })
  expect(savedApproval('full-access')).toEqual({ policy: 'full-access', at: 0 })
  expect(savedApproval('not-a-policy')).toBeUndefined()
  expect(savedApproval('{broken')).toBeUndefined()
  expect(savedApproval(JSON.stringify({ policy: 'full-access', at: 123 }))).toEqual({
    policy: 'full-access',
    at: 123,
  })
  expect(savedApproval(JSON.stringify({ policy: 'bogus', at: 123 }))).toBeUndefined()
  expect(savedApproval(JSON.stringify({ policy: 'ask-all', at: 'now' }))).toBeUndefined()
})

it('reads the session log choice with the commit time when present', () => {
  const at = '2026-12-15T09:00:00.000Z'
  expect(loggedApproval({ policy: 'delegate', at })).toEqual({ policy: 'delegate', at: Date.parse(at) })
  expect(loggedApproval({ policy: 'ask-all' })).toEqual({ policy: 'ask-all', at: 0 })
  expect(loggedApproval({ policy: 'bogus', at })).toBeUndefined()
  expect(loggedApproval(undefined)).toBeUndefined()
})

it('restores the newest choice and falls back to the conversation default', () => {
  expect(rememberedPolicy(undefined, undefined, true)).toBe('ask-changes')
  expect(rememberedPolicy(undefined, undefined, false)).toBe('scoped')
  expect(rememberedPolicy(undefined, { policy: 'delegate', at: 10 }, true)).toBe('delegate')
  expect(rememberedPolicy({ policy: 'ask-all', at: 0 }, undefined, true)).toBe('ask-all')
  expect(rememberedPolicy({ policy: 'ask-all', at: 20 }, { policy: 'full-access', at: 10 }, true)).toBe('ask-all')
  expect(rememberedPolicy({ policy: 'ask-all', at: 10 }, { policy: 'full-access', at: 20 }, true)).toBe('full-access')
  expect(rememberedPolicy({ policy: 'ask-all', at: 10 }, { policy: 'full-access', at: 10 }, true)).toBe('ask-all')
})
