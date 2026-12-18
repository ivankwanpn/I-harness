import * as fsp from 'node:fs/promises'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { ProviderConfigValidationError, createProviderConfig, normalizeLlm } from '@ih-neo/provider-config'

it('normalizes only explicit hosted native tool search with non-empty unique verified models', () => {
  expect(normalizeLlm({ providers: { p: { nativeToolSearch: { mode: 'hosted', models: ['m1', 'm2', 'm1'] } } } }).providers.p.nativeToolSearch)
    .toEqual({ mode: 'hosted', models: ['m1', 'm2'] })
  for (const mode of ['anthropic-server-regex', 'anthropic-server-bm25']) {
    expect(normalizeLlm({ providers: { p: { nativeToolSearch: { mode, models: ['claude-sonnet-4-6', 'claude-sonnet-4-6'] } } } }).providers.p.nativeToolSearch)
      .toEqual({ mode, models: ['claude-sonnet-4-6'] })
  }
  for (const value of [
    undefined, null, 'hosted', { mode: 'disabled', models: ['m1'] }, { mode: 'hosted', models: [] },
    { mode: 'hosted', models: [''] }, { mode: 'hosted', models: ['m1', 2] }, { mode: 'hosted' },
  ]) {
    const provider = normalizeLlm({ providers: { p: { nativeToolSearch: value } } }).providers.p
    expect(provider?.nativeToolSearch).toBeUndefined()
  }
})

it('persists validated nativeToolSearch through setLlm and rejects invalid operator mutations atomically', async () => {
  const root = await mkdtemp(join(tmpdir(), 'neo-native-tool-search-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const file = join(root, 'settings.json')
  const store = createProviderConfig({ path: file })
  const valid = { mode: 'hosted', models: ['gpt-5.2'] }
  const snapshot = await store.setLlm({
    providers: { openai: { protocol: 'openai-responses', baseURL: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_KEY', models: [{ id: 'gpt-5.2' }], nativeToolSearch: valid } },
    defaultModel: { provider: 'openai', model: 'gpt-5.2' },
  })
  expect(snapshot.llm.providers.openai.nativeToolSearch).toEqual(valid)
  const persisted = JSON.parse(await fsp.readFile(file, 'utf8'))
  expect(persisted.llm.providers.openai.nativeToolSearch).toEqual(valid)
  const before = await fsp.readFile(file, 'utf8')
  for (const bad of [{ mode: 'server', models: ['gpt-5.2'] }, { mode: 'hosted', models: [] }, { mode: 'hosted', models: ['gpt-5.2', 'gpt-5.2'] }, { mode: 'hosted', models: ['gpt-5.2'], extra: true }]) {
    const error = await store.mutateLlm([{ op: 'set', path: ['providers', 'openai', 'nativeToolSearch'], value: bad }]).then(() => null, (caught) => caught)
    expect(error).toBeInstanceOf(ProviderConfigValidationError)
    expect(await fsp.readFile(file, 'utf8')).toBe(before)
  }
  const removed = await store.mutateLlm([{ op: 'unset', path: ['providers', 'openai', 'nativeToolSearch'] }])
  expect(removed.llm.providers.openai.nativeToolSearch).toBeUndefined()
})
