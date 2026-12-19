import * as fsp from 'node:fs/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { ProviderConfigValidationError, createProviderConfig, normalizeLlm } from '@ih-neo/provider-config'

const deepFrozen = (value) => {
  if (value === null || typeof value !== 'object') return true
  return Object.isFrozen(value) && Object.values(value).every(deepFrozen)
}

it('passes legacy native setting keys through as opaque plain frozen JSON without owning vocabulary', () => {
  const search = {
    mode: 'anthropic-server-regex',
    models: ['m1', 'm1'],
    future: { enabled: true, list: [1, null, 'x'] },
  }
  const programmatic = { mode: 'future-vendor-mode', models: [], extra: 1 }
  const provider = normalizeLlm({
    providers: { p: { nativeToolSearch: search, nativeProgrammatic: programmatic } },
  }).providers.p
  expect(provider.nativeToolSearch).toEqual(search)
  expect(provider.nativeProgrammatic).toEqual(programmatic)
  expect(deepFrozen(provider.nativeToolSearch)).toBe(true)
  expect(deepFrozen(provider.nativeProgrammatic)).toBe(true)
  expect(Object.keys(normalizeLlm({ providers: { p: { nativeToolSearch: { mode: 'x' } } } }).providers.p.nativeToolSearch)).toEqual(['mode'])
  expect(provider.nativeToolSearch).not.toBe(search)

  const cyclic = { mode: 'hosted' }
  cyclic.self = cyclic
  const sparse = []
  sparse[1] = 'x'
  const withGetter = {}
  Object.defineProperty(withGetter, 'mode', { enumerable: true, get: () => 'hosted' })
  class VendorProfile { constructor() { this.mode = 'hosted' } }
  const inherited = Object.assign(Object.create({ inherited: true }), { mode: 'hosted' })
  for (const value of [
    undefined, null, 'hosted', 7, true, [], ['hosted'], { mode: undefined }, { models: ['m1', 2n] },
    { mode: NaN }, { nested: Infinity }, { fn: () => {} }, { when: new Date() }, new VendorProfile(),
    cyclic, sparse, withGetter, Object.defineProperty({}, 'hidden', { value: 1, enumerable: false }),
    inherited, { [Symbol('hidden')]: 1 },
  ]) {
    const out = normalizeLlm({ providers: { p: { nativeToolSearch: value, nativeProgrammatic: value } } }).providers.p
    expect(out?.nativeToolSearch, String(typeof value)).toBeUndefined()
    expect(out?.nativeProgrammatic, String(typeof value)).toBeUndefined()
  }
  // A null-prototype plain object is still a plain JSON object.
  const nullProto = Object.assign(Object.create(null), { mode: 'disabled' })
  expect(normalizeLlm({ providers: { p: { nativeToolSearch: nullProto } } }).providers.p.nativeToolSearch).toEqual({ mode: 'disabled' })
})

it('persists opaque native setting objects through setLlm and rejects non-object operator mutations atomically', async () => {
  const root = await mkdtemp(join(tmpdir(), 'neo-native-tool-search-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'settings.json')
  const store = createProviderConfig({ path: file })
  const valid = { mode: 'hosted', models: ['gpt-5.2', 'gpt-5.2'], extra: { keep: [true, null, 1] } }
  const snapshot = await store.setLlm({
    providers: { openai: { protocol: 'openai-responses', baseURL: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_KEY', models: [{ id: 'gpt-5.2' }], nativeToolSearch: valid } },
    defaultModel: { provider: 'openai', model: 'gpt-5.2' },
  })
  expect(snapshot.llm.providers.openai.nativeToolSearch).toEqual(valid)
  expect(deepFrozen(snapshot.llm.providers.openai.nativeToolSearch)).toBe(true)
  const persisted = JSON.parse(await fsp.readFile(file, 'utf8'))
  expect(persisted.llm.providers.openai.nativeToolSearch).toEqual(valid)
  const before = await fsp.readFile(file, 'utf8')
  for (const bad of [null, [], 'hosted', 7, { mode: 'hosted', models: undefined }, { fn: () => {} }]) {
    const error = await store.mutateLlm([{ op: 'set', path: ['providers', 'openai', 'nativeToolSearch'], value: bad }]).then(() => null, (caught) => caught)
    expect(error).toBeInstanceOf(ProviderConfigValidationError)
    expect(await fsp.readFile(file, 'utf8')).toBe(before)
  }
  // Unknown modes and extra fields are no longer judged by generic config.
  const accepted = { mode: 'future-mode', models: [], extra: true }
  const mutated = await store.mutateLlm([
    { op: 'set', path: ['providers', 'openai', 'nativeToolSearch'], value: accepted },
    { op: 'set', path: ['providers', 'openai', 'nativeProgrammatic'], value: { mode: 'opaque', nested: [1, 2] } },
  ])
  expect(mutated.llm.providers.openai.nativeToolSearch).toEqual(accepted)
  expect(mutated.llm.providers.openai.nativeProgrammatic).toEqual({ mode: 'opaque', nested: [1, 2] })
  const removed = await store.mutateLlm([
    { op: 'unset', path: ['providers', 'openai', 'nativeToolSearch'] },
    { op: 'unset', path: ['providers', 'openai', 'nativeProgrammatic'] },
  ])
  expect(removed.llm.providers.openai.nativeToolSearch).toBeUndefined()
  expect(removed.llm.providers.openai.nativeProgrammatic).toBeUndefined()
})
