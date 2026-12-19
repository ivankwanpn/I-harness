import { expect, it } from 'vitest'
import { isApprovalPolicy, modelActivityPhases, modelInput, modelFormat } from '@ih-neo/contracts'

it('validates the wire approval values and exposes an immutable activity vocabulary', () => {
  expect(['scoped', 'ask-changes', 'ask-all', 'automatic', null].map(isApprovalPolicy)).toEqual([
    true,
    true,
    true,
    false,
    false,
  ])
  expect(modelActivityPhases).toContain('reasoning')
  expect(() => modelActivityPhases.push('completed')).toThrow()
})

it('keeps provider continuations, abort signals and local request identities outside the portable model input', () => {
  const messages = [{ role: 'user', content: 'original' }]
  const wire = modelInput({
    messages,
    signal: new AbortController().signal,
    sessionId: 'local',
    continuation: { token: 'private' },
    historyWindow: { throughRevision: 18, checkpoint: 13 },
  })
  expect(JSON.parse(JSON.stringify(wire))).toEqual({ ...modelFormat, messages })
  expect(() => modelInput({ ...wire, version: 2 })).toThrow(
    expect.objectContaining({ code: 'MODEL_FORMAT_UNSUPPORTED' }),
  )
})

it('projects only portable model data and never live extension or legacy provider fields', () => {
  const messages = [{ role: 'user', content: 'find and invoke an authorized tool' }]
  const extension = {
    capability: 'test.adapter/tool-extension',
    payload: { candidates: ['read', 'write'], opaque: true },
  }
  const wire = modelInput({
    messages,
    extension,
    nativeToolSearch: { mode: 'legacy-live-field' },
    nativeProgrammatic: { mode: 'legacy-live-field' },
    toolBudgetExhausted: true,
  })
  expect(Object.isFrozen(wire)).toBe(true)
  expect(wire).toEqual({ ...modelFormat, messages, toolBudgetExhausted: true })
  expect(JSON.parse(JSON.stringify(wire))).toEqual({ ...modelFormat, messages, toolBudgetExhausted: true })
  expect(wire).not.toHaveProperty('extension')
  expect(wire).not.toHaveProperty('nativeToolSearch')
  expect(wire).not.toHaveProperty('nativeProgrammatic')
})
