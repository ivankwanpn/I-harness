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

it('projects explicit native tool search and programmatic options without changing their shape', () => {
  const messages = [{ role: 'user', content: 'find and invoke an authorized tool' }]
  const nativeToolSearch = {
    mode: 'client',
    candidates: ['read', 'write'],
    description: 'Search authorized tools',
    parameters: { type: 'object', properties: { query: { type: 'string' } } },
  }
  const nativeProgrammatic = {
    mode: 'openai-hosted',
    candidates: ['read', 'write'],
    programmaticOnly: ['write'],
    explicitDirect: true,
  }
  const wire = modelInput({ messages, nativeToolSearch, nativeProgrammatic })
  expect(Object.isFrozen(wire)).toBe(true)
  expect(wire.nativeToolSearch).toEqual(nativeToolSearch)
  expect(wire.nativeProgrammatic).toEqual(nativeProgrammatic)
  expect(JSON.parse(JSON.stringify(wire))).toEqual({
    ...modelFormat,
    messages,
    nativeToolSearch,
    nativeProgrammatic,
  })
  const plain = modelInput({ messages })
  expect(plain).not.toHaveProperty('nativeToolSearch')
  expect(plain).not.toHaveProperty('nativeProgrammatic')
})
