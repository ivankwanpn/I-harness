import { mkdir, mkdtempDisposable, readFile, readdir, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { localWorkspace, modelDirectory, openLocalSettings, withResource } from '@ih-neo/local-session'
import { ProviderConfigStore, PROVIDER_PROTOCOLS, resolveSettingsPath } from '@ih-neo/provider-config'
import { profileRuntime } from '../src/model.mjs'

const lockOverride = vi.hoisted(() => ({ acquireSessionLock: undefined }))
vi.mock('@ih-neo/fs-lock', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    acquireSessionLock(options) {
      const override = lockOverride.acquireSessionLock
      return override ? override(options) : actual.acquireSessionLock(options)
    },
  }
})
const providerConfigOverride = vi.hoisted(() => ({ createProviderConfig: undefined }))
vi.mock('@ih-neo/provider-config', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    createProviderConfig(options) {
      const store = actual.createProviderConfig(options)
      const override = providerConfigOverride.createProviderConfig
      return override ? override(store) : store
    },
  }
})

const runtime = process.env.IH_AUDIT_GATEWAY
const it = test.skipIf(!runtime)
const id = 'model-edit'
const model = 'fixture/old'
const newId = 'fixture/new:1'
const other = { id: 'sibling', name: 'Sibling', inputTokenLimit: 7000 }
const original = { id: model, name: 'Original', contextWindow: 8192, maxTokens: 512 }
const route = {
  displayName: 'Edit fixture',
  protocol: 'openai-completions',
  baseURL: 'https://fixture.invalid',
  modelsURL: 'https://fixture.invalid/models',
  headers: { 'x-fixture': 'private-header' },
  apiKeyEnv: 'FIXTURE_MODEL_KEY',
  promptCache: { mode: 'automatic', retention: '5m' },
  usageInStream: false,
  inputModalities: ['text', 'image'],
  models: [other, original],
}
const row = (directory, provider = id) => directory.rows.find((r) => r.id === provider)
const target = (r, oldId = model) => ({ id: r.id, revision: r.revision, model: oldId })
const edit = (r, fields, oldId) => ({ action: 'edit-model', ...target(r, oldId), fields })

async function fixture(extraProviders = {}) {
  const env = process.env
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-model-edit-'))
  const config = path.join(scratch.path, 'config')
  const home = path.join(scratch.path, 'state')
  const settingsPath = path.join(config, 'settings.json')
  const credentialsPath = path.join(config, 'credentials.json')
  const fetch = vi.fn(() => {
    throw new Error('Model editing must be offline')
  })
  let local
  onTestFinished(async () => {
    try {
      await local?.close()
    } finally {
      process.env = env
      vi.unstubAllGlobals()
      await scratch.remove()
    }
    expect(fetch).not.toHaveBeenCalled()
  })
  await mkdir(config)
  process.env = { IH_CONFIG_DIR: config, HOME: home, USERPROFILE: home }
  vi.stubGlobal('fetch', fetch)
  local = await openLocalSettings({ home, runtime })
  expect(resolveSettingsPath()).toBe(settingsPath)
  await writeFile(
    settingsPath,
    JSON.stringify({
      llm: {
        providers: {
          [id]: route,
          peer: { protocol: 'gemini', models: [{ id: model }, { id: newId }] },
          ...extraProviders,
        },
        defaultModel: { provider: id, model, reasoningEffort: 'medium' },
        videoAudio: { provider: 'peer', model },
      },
      onboarding: { welcomeNoticeVersion: 'fixture' },
    }),
  )
  const store = new ProviderConfigStore({ path: settingsPath })
  await writeFile(credentialsPath, JSON.stringify({ refs: { FIXTURE_MODEL_KEY: 'synthetic-only' } }))
  async function snapshot(file) {
    const { ino, mtimeNs } = await stat(file, { bigint: true })
    return { ino, mtimeNs, text: await readFile(file, 'utf8') }
  }
  const credentials = () => snapshot(credentialsPath)
  const files = () => Promise.all([snapshot(settingsPath), credentials()])
  return {
    api: local.providerSettings,
    load: local.load,
    home,
    root: scratch.path,
    paths: { settingsPath, credentialsPath },
    store,
    credentials,
    files,
  }
}

it('renames a default and edits its overrides in one revision before a workspace exists', async () => {
  const { api, store, credentials, files, home, root, paths } = await fixture()
  const before = await files()
  const expected = (await store.load()).llm
  const revision = (await store.load()).revision
  const current = row(await api.list())
  expect(current.models).toStrictEqual([other, original].map(({ id, name }) => ({ id, name })))
  expect(await api.getModel(target(current))).toStrictEqual({
    id: model,
    name: original.name,
    fields: original,
  })
  expect(await files()).toEqual(before)

  const fields = {
    id: newId,
    name: 'New model',
    contextWindow: 65536,
    inputTokenLimit: 60000,
    outputTokenLimit: 4096,
    maxTokens: 2048,
    protocol: 'openai-responses',
    inputModalities: ['text'],
  }
  const result = await api.change(edit(current, fields))
  const saved = row(result)
  expect(saved.defaultModel).toBe(fields.id)
  expect(saved.revision).not.toBe(current.revision)
  expect(saved.models).toStrictEqual([other, fields].map(({ id, name }) => ({ id, name })))
  expect(JSON.stringify(result)).not.toMatch(/FIXTURE_MODEL_KEY|synthetic-only|private-header/)
  expect(await credentials()).toEqual(before[1])
  expected.providers[id].models[1] = fields
  expected.defaultModel.model = fields.id
  expect((await store.load()).llm).toStrictEqual(expected)
  expect((await store.load()).revision).toBe(revision + 1)
  expect(await readdir(root)).toEqual(['config'])

  const project = path.join(root, 'project')
  await mkdir(project)
  await withResource(await localWorkspace(project, { home, runtime }), async (ws) => {
    expect(await ws.providerSettings.list()).toEqual(result)
    expect(await ws.providerSettings.getModel(target(saved, fields.id))).toStrictEqual({
      id: fields.id,
      name: fields.name,
      fields,
    })
    const { preferred, choices } = await modelDirectory(ws.load)
    expect(preferred).toMatchObject({ profile: id, model: fields.id, reasoningEffort: 'medium' })
    expect(choices.filter((c) => c.profile === id).map((c) => c.model)).toEqual([other.id, newId])
    const writer = await profileRuntime(ws.load, paths.settingsPath)
    expect(await writer.describeModelBindingMetadata({})).toMatchObject({
      providerId: id,
      modelId: fields.id,
      protocol: fields.protocol,
      contextWindow: fields.contextWindow,
      maxOutputTokens: fields.maxTokens,
    })
    // A different provider has the same ID. Renaming it must not move the default.
    const peer = row(result, 'peer')
    expect(await ws.providerSettings.getModel(target(peer, newId))).toStrictEqual({
      id: newId,
      name: newId,
      fields: { id: newId },
    })
    const renamed = await ws.providerSettings.change(edit(peer, { id: 'other-id' }, newId))
    expect(row(renamed).defaultModel).toBe(newId)
    expected.providers.peer.models[1].id = 'other-id'
    expect((await store.load()).llm).toStrictEqual(expected)
    expect(await credentials()).toEqual(before[1])
  })
})

it('distinguishes inherited overrides and preserves omitted fields', async () => {
  const { api, files } = await fixture()
  const initial = row(await api.list())
  const explicit = row(await api.change(edit(initial, { inputModalities: route.inputModalities })))
  expect(explicit.models).toEqual(initial.models)
  expect(explicit.revision).not.toBe(initial.revision)
  expect((await api.getModel(target(explicit))).fields).toEqual({
    ...original,
    inputModalities: route.inputModalities,
  })
  const before = await files()
  await expect(api.getModel(target(initial))).rejects.toMatchObject({ code: 'PROVIDER_CHANGED' })
  await expect(api.change(edit(initial, { name: 'Stale' }))).rejects.toMatchObject({
    code: 'PROVIDER_CHANGED',
  })
  await api.change(edit(explicit, { id: model, name: original.name }))
  expect(await files()).toEqual(before)
  const reset = { inputModalities: null, name: null, maxTokens: null }
  const cleared = row(await api.change(edit(explicit, reset)))
  expect(await api.getModel(target(cleared))).toStrictEqual({
    id: model,
    name: model,
    fields: { id: model, contextWindow: original.contextWindow },
  })
})

it('accepts shared labels, the gateway protocols and both ends of each token range', async () => {
  const { api } = await fixture()
  const directory = await api.list()
  expect(directory.protocols).toEqual(PROVIDER_PROTOCOLS)
  let current = row(directory)
  for (const [i, protocol] of directory.protocols.entries()) {
    const limit = i % 2 ? Number.MAX_SAFE_INTEGER : 1
    const fields = {
      name: other.name,
      protocol,
      contextWindow: limit,
      inputTokenLimit: limit,
      outputTokenLimit: limit,
      maxTokens: limit,
    }
    current = row(await api.change(edit(current, fields)))
    expect(current.models).toEqual([
      { id: other.id, name: other.name },
      { id: model, name: other.name },
    ])
    expect((await api.getModel(target(current))).fields).toEqual({ id: model, ...fields })
  }
})

it('rejects duplicate IDs, invalid overrides and unrelated fields without writing', async () => {
  const { api, files } = await fixture()
  const current = row(await api.list())
  const before = await files()
  await expect(api.change(edit(current, { id: other.id }))).rejects.toMatchObject({
    code: 'MODEL_ALREADY_EXISTS',
  })
  const invalidId = { code: 'MODEL_ID_INVALID' }
  for (const value of [null, '', ' ', ' leading', 'bad\nid', 'a'.repeat(257)])
    await expect(api.change(edit(current, { id: value }))).rejects.toMatchObject(invalidId)
  await expect(api.change(edit(current, { name: 'New' }, 'unknown'))).rejects.toMatchObject(invalidId)
  for (const fields of [
    null,
    {},
    [],
    { name: ' ' },
    { id: 'new', contextWindow: 0 },
    { inputTokenLimit: -1 },
    { outputTokenLimit: 3.5 },
    { maxTokens: Number.MAX_SAFE_INTEGER + 1 },
    { maxTokens: '123' },
    { contextWindow: Infinity },
    { inputTokenLimit: NaN },
    { protocol: 'unknown' },
    { protocol: 'openai-compatible' },
    { inputModalities: [] },
    { inputModalities: ['text', 'text'] },
    { inputModalities: ['audio'] },
    { name: 'New', apiKeyEnv: 'OTHER' },
    { headers: null },
  ])
    await expect(api.change(edit(current, fields))).rejects.toMatchObject({ code: 'MODEL_FIELDS_INVALID' })
  expect(await files()).toEqual(before)
})

it('keeps subscriptions and ambiguous saved rows read-only and omits their fields', async () => {
  const { api, files } = await fixture({
    managed: {
      protocol: 'openai-responses',
      oauthProvider: 'openai-codex',
      oauthAccountId: 'fixture-account',
      models: [original],
    },
    marked: { oauthProvider: 'openai-codex', models: [original] },
    duplicate: { protocol: 'gemini', models: [original, { id: model }] },
  })
  const before = await files()
  const directory = await api.list()
  const cases = [
    ['managed', 'BILLING_IS_SUBSCRIPTION'],
    ['marked', 'BILLING_IS_SUBSCRIPTION'],
    ['duplicate', 'MODEL_READ_ONLY'],
  ]
  for (const [provider, code] of cases) {
    const current = row(directory, provider)
    expect(await api.getModel(target(current))).toStrictEqual({ id: model, name: original.name })
    await expect(api.change(edit(current, { name: 'Replacement' }))).rejects.toMatchObject({ code })
  }
  expect(await files()).toEqual(before)
})

async function intercept({ load, home }, service, wrap) {
  if (service === 'fs-lock') {
    const locks = await vi.importActual('@ih-neo/fs-lock')
    const wrapped = { ...locks, ...wrap(locks) }
    const client = await openLocalSettings({ home, runtime })
    const settings = new Proxy(client.providerSettings, {
      get(target, key, receiver) {
        const method = Reflect.get(target, key, receiver)
        if (typeof method !== 'function') return method
        return (...args) => {
          lockOverride.acquireSessionLock = wrapped.acquireSessionLock
          try {
            return Promise.resolve(method.apply(target, args)).finally(() => {
              lockOverride.acquireSessionLock = undefined
            })
          } catch (error) {
            lockOverride.acquireSessionLock = undefined
            throw error
          }
        }
      },
    })
    return { ...client, providerSettings: settings }
  }
  if (service === 'provider-config') {
    providerConfigOverride.createProviderConfig = (store) => {
      const overrides = wrap(store)
      if (!overrides) return store
      return new Proxy(store, {
        get(target, property, receiver) {
          if (Object.hasOwn(overrides, property)) {
            const value = overrides[property]
            return typeof value === 'function' ? value.bind(target) : value
          }
          return Reflect.get(target, property, receiver)
        },
      })
    }
    onTestFinished(() => {
      providerConfigOverride.createProviderConfig = undefined
    })
    return openLocalSettings({
      home,
      runtime: {
        async load(name) {
          return load(name)
        },
      },
    })
  }
  return openLocalSettings({
    home,
    runtime: {
      async load(name) {
        const entry = await load(name)
        return name === service ? { ...entry, ...wrap(entry) } : entry
      },
    },
  })
}

it('edits through the Neo store without requesting legacy settings from the runtime', async () => {
  const f = await fixture()
  const before = await f.files()
  const requested = []
  const peer = await openLocalSettings({
    home: f.home,
    runtime: {
      async load(name) {
        requested.push(name)
        if (name === 'settings') throw Error('Legacy settings must not be requested')
        return f.load(name)
      },
    },
  })
  onTestFinished(() => peer.close())
  await withResource(peer, async ({ providerSettings }) => {
    const current = row(await providerSettings.list())
    expect((await providerSettings.change(edit(current, { id: newId }))).rows.find((r) => r.id === id).defaultModel).toBe(newId)
  })
  expect(requested).not.toContain('provider-runtime/file')
  expect(requested).not.toContain('settings')
  expect(await f.credentials()).toEqual(before[1])
})

it('rejects a stale directory if another file runtime writes before the first file lease', async () => {
  const f = await fixture()
  const writer = await profileRuntime(f.load, f.paths.settingsPath)
  const current = row(await f.api.list())
  const expected = (await f.store.load()).llm
  expected.providers[id].displayName = 'Changed during handoff'
  let changed = false
  const peer = await intercept(f, 'fs-lock', (locks) => ({
    async acquireSessionLock(options) {
      if (!changed && options.lockPath.endsWith('.provider.lock')) {
        changed = true
        await writer.patchProvider(id, { displayName: expected.providers[id].displayName })
      }
      return locks.acquireSessionLock(options)
    },
  }))
  await withResource(peer, async ({ providerSettings }) => {
    await expect(providerSettings.change(edit(current, { id: newId }))).rejects.toMatchObject({
      code: 'PROVIDER_CHANGED',
    })
  })
  expect(changed).toBe(true)
  expect((await f.store.load()).llm).toStrictEqual(expected)
  expect(row(await f.api.list()).name).toBe(expected.providers[id].displayName)
})

it('holds both file leases through commit and lets a waiting gateway writer keep both edits', async () => {
  const f = await fixture()
  const writer = await profileRuntime(f.load, f.paths.settingsPath)
  const locks = await vi.importActual('@ih-neo/fs-lock')
  const current = row(await f.api.list())
  const expected = (await f.store.load()).llm
  const revision = (await f.store.load()).revision
  expected.providers[id].models[1].id = newId
  expected.defaultModel.model = newId
  expected.providers.peer.displayName = 'Waiting writer'
  async function expectLocked() {
    for (const file of Object.values(f.paths)) {
      const normalized = process.platform === 'win32' ? file.toLowerCase() : file
      const probe = locks.acquireSessionLock({ lockPath: normalized + '.provider.lock', deadlineMs: 0 })
      await expect(probe.then((lease) => lease.release())).rejects.toBeInstanceOf(
        locks.SessionLockConflictError,
      )
    }
  }
  let pending
  const peer = await intercept(f, 'provider-config', (store) => ({
    async mutateLlm(...args) {
      await expectLocked()
      pending = writer.patchProvider('peer', { displayName: expected.providers.peer.displayName })
      const result = await store.mutateLlm(...args)
      await expectLocked()
      return result
    },
  }))
  try {
    await withResource(peer, async ({ providerSettings }) => {
      const result = await providerSettings.change(edit(current, { id: newId }))
      expect(row(result).defaultModel).toBe(newId)
    })
  } finally {
    await pending
  }
  expect((await f.store.load()).llm).toStrictEqual(expected)
  expect((await f.store.load()).revision).toBe(revision + 2)
})

it('releases the first file lease and leaves both files intact when the second is busy', async () => {
  const f = await fixture()
  const current = row(await f.api.list())
  const before = await f.files()
  let first
  let providerLocks = 0
  const peer = await intercept(f, 'fs-lock', (locks) => ({
    async acquireSessionLock(options) {
      if (!options.lockPath.endsWith('.provider.lock')) return locks.acquireSessionLock(options)
      // The Neo runtime's directory snapshot takes and releases its own two
      // leases before provider-settings takes the outer save leases.
      if (++providerLocks <= 2) return locks.acquireSessionLock(options)
      if (!first) {
        first = await locks.acquireSessionLock(options)
        return first
      }
      const blocker = await locks.acquireSessionLock(options)
      try {
        return await locks.acquireSessionLock({ ...options, deadlineMs: 0 })
      } finally {
        await blocker.release()
      }
    },
  }))
  await withResource(peer, async ({ providerSettings }) => {
    await expect(providerSettings.change(edit(current, { id: newId }))).rejects.toMatchObject({
      code: 'PROVIDER_BUSY',
    })
  })
  expect(first.held).toBe(false)
  expect(await f.files()).toEqual(before)
  expect(row(await f.api.change(edit(current, { id: newId }))).defaultModel).toBe(newId)
})

it('also checks the section revision when a store writes without cooperating on leases', async () => {
  const f = await fixture()
  const current = row(await f.api.list())
  const expected = (await f.store.load()).llm
  expected.providers.peer.displayName = 'Changed elsewhere'
  const peer = await intercept(f, 'provider-config', (store) => ({
    async mutateLlm(...args) {
      await f.store.setLlm(expected)
      return store.mutateLlm(...args)
    },
  }))
  await withResource(peer, async ({ providerSettings }) => {
    await expect(providerSettings.change(edit(current, { id: 'renamed' }))).rejects.toMatchObject({
      code: 'PROVIDER_CHANGED',
    })
  })
  expect((await f.store.load()).llm).toStrictEqual(expected)
})
