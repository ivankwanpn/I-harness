import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { createProviderConfig, resolveSettingsPath } from '@ih-neo/provider-config'
import { providerSettings } from '../src/provider-settings.mjs'

test('preserves comments, unknown fields and legacy TUI fallback through Neo edit and removal', async () => {
  const env = process.env
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-provider-config-wiring-'))
  const config = path.join(scratch.path, 'config')
  const home = path.join(scratch.path, 'state')
  const settingsPath = path.join(config, 'settings.json')
  onTestFinished(async () => {
    process.env = env
    await scratch.remove()
  })
  await mkdir(config)
  process.env = { ...env, IH_CONFIG_DIR: config, HOME: home, USERPROFILE: home }
  const id = 'neo-comment'
  const legacyId = 'neo-legacy'
  const model = 'fixture/old'
  const seeded = {
    llm: {
      providers: {
        [id]: {
          displayName: 'Commented',
          protocol: 'openai-completions',
          baseURL: 'https://fixture.invalid',
          models: [{ id: model, name: 'Original', contextWindow: 8192 }],
          unknownProviderField: { keep: true },
        },
      },
      defaultModel: { provider: id, model },
      unknownLlmField: 'keep',
    },
    tui: {
      providers: {
        providers: {
          [legacyId]: {
            baseUrl: 'https://legacy.invalid',
            name: 'Legacy fixture',
            protocol: 'openai-compatible',
            apiKeyRef: 'LEGACY_FIXTURE_KEY',
            unknownTuiRowField: 'keep',
          },
        },
      },
    },
    onboarding: { welcomeNoticeVersion: 'fixture' },
    unknownTopLevel: { keep: true },
    _revision: { llm: 3, onboarding: 7 },
  }
  const original =
    '// leading provider comment\n' + JSON.stringify(seeded, null, 2) + '\n// trailing provider comment\n'
  await writeFile(settingsPath, original)
  expect(resolveSettingsPath()).toBe(settingsPath)
  const store = createProviderConfig({ path: settingsPath })
  const rows = [
    {
      id,
      configured: true,
      displayName: 'Commented',
      protocol: 'openai-completions',
      baseURL: 'https://fixture.invalid',
      models: [{ id: model, name: 'Original', contextWindow: 8192 }],
      auth: { configured: false, writable: true },
    },
    {
      id: legacyId,
      configured: true,
      displayName: 'Legacy fixture',
      protocol: 'openai-completions',
      baseURL: 'https://legacy.invalid',
      models: [],
      auth: { configured: false, writable: true },
    },
  ]
  const requested = []
  const load = async (name) => {
    requested.push(name)
    if (name !== 'provider-runtime/file') throw new Error('Unexpected runtime entry: ' + name)
    return { createFileProviderRuntime: () => ({ directory: async () => structuredClone(rows) }) }
  }
  const api = providerSettings(load)
  const current = (await api.list()).rows.find((row) => row.id === id)
  expect((await store.load()).llm.providers[legacyId]).toMatchObject({
    displayName: 'Legacy fixture',
    baseURL: 'https://legacy.invalid',
    protocol: 'openai-completions',
  })

  await api.change({
    action: 'edit-model',
    id,
    revision: current.revision,
    model,
    fields: { name: 'Renamed', contextWindow: 65536 },
  })
  const edited = await store.load()
  expect(edited.revision).toBe(4)
  expect(edited.canonicalLlm.providers[id].models[0]).toMatchObject({
    id: model,
    name: 'Renamed',
    contextWindow: 65536,
  })
  expect(edited.llm.providers[legacyId]).toBeDefined()
  const afterEdit = await readFile(settingsPath, 'utf8')
  expect(afterEdit).toContain('// leading provider comment')
  expect(afterEdit).toContain('// trailing provider comment')
  for (const preserved of [
    'unknownProviderField',
    'unknownLlmField',
    'unknownTuiRowField',
    'welcomeNoticeVersion',
    'unknownTopLevel',
  ])
    expect(afterEdit).toContain(preserved)
  expect(JSON.parse(afterEdit.replace(/^\/\/.*$/gm, ''))._revision).toEqual({ llm: 4, onboarding: 7 })

  const legacy = (await api.list()).rows.find((row) => row.id === legacyId)
  expect(legacy.removal).toBe('connection')
  await api.change({ action: 'remove', id: legacyId, revision: legacy.revision })
  const removed = await store.load()
  expect(removed.llm.providers[legacyId]).toBeUndefined()
  expect(removed.llm.providers[id]).toBeDefined()
  expect(removed.revision).toBe(5)
  const afterRemove = await readFile(settingsPath, 'utf8')
  expect(afterRemove).not.toContain('unknownTuiRowField')
  expect(afterRemove).toContain('// leading provider comment')
  expect(afterRemove).toContain('// trailing provider comment')
  expect(afterRemove).toContain('unknownProviderField')
  expect(requested.every((name) => name === 'provider-runtime/file')).toBe(true)
  expect(requested).not.toContain('settings')
})
