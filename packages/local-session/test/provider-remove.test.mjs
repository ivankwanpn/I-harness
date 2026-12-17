import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { modelDirectory, openLocalSettings, withResource } from '@ih-neo/local-session'
import { ProviderConfigStore, resolveSettingsPath } from '@ih-neo/provider-config'
import { providerSettings } from '../src/provider-settings.mjs'

const credentialOverride = vi.hoisted(() => ({ createCredentialStore: undefined }))
vi.mock('@ih-neo/credential-refs', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    createCredentialStore(documentPath, options) {
      const store = actual.createCredentialStore(documentPath, options)
      const override = credentialOverride.createCredentialStore
      return override ? override(documentPath, options, store) : store
    },
  }
})

const runtime = process.env.IH_AUDIT_GATEWAY
const it = test.skipIf(!runtime)
const id = 'neo-remove'
const slot = 'NEO_REMOVE_API_KEY'
const model = 'fixture-shared'
const route = { protocol: 'openai-completions', baseURL: 'https://fixture.invalid', models: [{ id: model }] }
const peer = { ...route, apiKeyEnv: 'FIXTURE_PEER_KEY' }
const refs = { FIXTURE_PEER_KEY: 'fixture-peer', FIXTURE_UNRELATED_KEY: 'fixture-unrelated' }
const row = ({ rows }, provider = id) => rows.find((r) => r.id === provider)
const remove = ({ id, revision }) => ({ action: 'remove', id, revision })
const credential = ({ id, revision }, value) => ({ action: 'credential', id, revision, value })

async function fixture(providers = {}, keys = refs) {
  const env = process.env
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-provider-remove-'))
  const config = path.join(scratch.path, 'config')
  const home = path.join(scratch.path, 'state')
  const settingsPath = path.join(config, 'settings.json')
  const credentialsPath = path.join(config, 'credentials.json')
  const fetch = vi.fn(() => {
    throw new Error('Provider removal must stay offline')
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
  const store = new ProviderConfigStore({ path: settingsPath })
  await store.setLlm({ providers: { [id]: route, peer, ...providers }, defaultModel: { provider: 'peer', model } })
  await writeFile(credentialsPath, JSON.stringify({ refs: keys }))
  const readKeys = async () => JSON.parse(await readFile(credentialsPath, 'utf8')).refs
  const files = () => Promise.all([readFile(settingsPath, 'utf8'), readFile(credentialsPath, 'utf8')])
  const api = local.providerSettings
  async function rejectUnchanged(change, code) {
    const before = await files()
    const directory = await api.list()
    await expect(api.change(change)).rejects.toMatchObject({ code })
    expect(await files()).toEqual(before)
    expect(await api.list()).toEqual(directory)
  }
  return { api, load: local.load, home, store, readKeys, rejectUnchanged }
}

it('removes only the selected API connection, its default, models and dedicated key on reload', async () => {
  const { api, load, home, store, readKeys } = await fixture({
    [id]: { ...route, models: [{ id: model }, { id: 'fixture-only' }] },
  })
  const initial = row(await api.list())
  const keyed = row(await api.change(credential(initial, 'fixture-dedicated')))
  const current = row(await api.change({ action: 'default', id, revision: keyed.revision, model }))
  expect(current).toMatchObject({ credential: true, defaultModel: model })
  expect(await readKeys()).toEqual({ ...refs, [slot]: 'fixture-dedicated' })
  const before = await modelDirectory(load)
  expect(before.preferred).toEqual({ profile: id, model })
  expect(before.choices.filter((c) => c.profile === id).map((c) => c.model)).toEqual([model, 'fixture-only'])
  const choices = before.choices.filter((c) => c.profile !== id)
  expect(choices).toContainEqual(expect.objectContaining({ profile: 'peer', model }))

  const result = await api.change(remove(current))
  expect(row(result)).toBeUndefined()
  expect(row(result, 'peer')).toMatchObject({ credential: true, models: [{ id: model }], defaultModel: null })
  expect((await store.load()).llm).toEqual({ providers: { peer }, defaultModel: { provider: '', model: '' } })
  expect(await readKeys()).toEqual(refs)
  expect(await modelDirectory(load)).toEqual({ choices, preferred: null })
  await withResource(await openLocalSettings({ home, runtime }), async (fresh) => {
    expect(await fresh.providerSettings.list()).toEqual(result)
    expect(await modelDirectory(fresh.load)).toEqual({ choices, preferred: null })
  })
})

it.each(['shared', 'environment'])('keeps the %s key and the other default', async (source) => {
  const bound = { ...route, apiKeyEnv: slot }
  const keys = { ...refs, [slot]: 'fixture-on-disk' }
  const providers = { [id]: bound, peer: source === 'shared' ? bound : peer }
  const { api, load, readKeys } = await fixture(providers, keys)
  if (source === 'environment') process.env[slot] = 'fixture-env'
  const current = row(await api.list())
  expect(current).toMatchObject({ credential: true, credentialWritable: false })

  const result = await api.change(remove(current))
  expect(row(result)).toBeUndefined()
  expect(row(result, 'peer')).toMatchObject({ credential: true, defaultModel: model })
  expect(await api.list()).toEqual(result)
  expect((await modelDirectory(load)).preferred).toEqual({ profile: 'peer', model })
  expect(await readKeys()).toEqual(keys)
  if (source === 'environment') expect(process.env[slot]).toBe('fixture-env')
})

it('rejects invalid IDs and stale or missing revisions, then accepts the current revision', async () => {
  const { api, readKeys, rejectUnchanged } = await fixture()
  const initial = row(await api.list())
  const old = row(await api.change(credential(initial, 'fixture-first')))
  const current = row(await api.change(credential(old, 'fixture-next')))
  expect(current.revision).not.toBe(old.revision)
  await rejectUnchanged(remove({ ...current, id: '_invalid' }), 'INVALID_PROVIDER_ID')
  for (const revision of [undefined, 'invalid', old.revision]) {
    await rejectUnchanged(remove({ id, revision }), 'PROVIDER_CHANGED')
  }
  expect(row(await api.change(remove(current)))).toBeUndefined()
  expect(await readKeys()).toEqual(refs)
})

it('clears the matching video route and keeps a custom key reference outside the connection', async () => {
  const { api, store, readKeys } = await fixture({ [id]: { ...route, apiKeyEnv: 'FIXTURE_UNRELATED_KEY' } })
  const { llm } = await store.load()
  await store.setLlm({ ...llm, videoAudio: { provider: id, model } })
  const current = row(await api.list())
  expect(current.removal).toBe('connection')
  await api.change(remove(current))
  expect((await store.load()).llm).toEqual({ providers: { peer }, defaultModel: llm.defaultModel })
  expect(await readKeys()).toEqual(refs)
})

it('expires confirmation when a non-displayed provider setting changes', async () => {
  const { api, store, rejectUnchanged } = await fixture()
  const original = row(await api.list())
  const { llm } = await store.load()
  llm.providers[id].promptCache = { mode: 'automatic', retention: '5m' }
  await store.setLlm(llm)
  await rejectUnchanged(remove(original), 'PROVIDER_CHANGED')
})

it.each([false, true])(
  'keeps removal retryable on key write failure without overwriting a newer edit (concurrent: %s)',
  async (concurrent) => {
    const { api, load, store, readKeys } = await fixture()
    const keyed = row(await api.change(credential(row(await api.list()), 'fixture-dedicated')))
    const current = row(await api.change({ action: 'default', id, revision: keyed.revision, model }))
    const original = (await store.load()).llm
    onTestFinished(() => {
      credentialOverride.createCredentialStore = undefined
    })
    const unset = vi.fn(async () => {
      if (concurrent) {
        const { llm } = await store.load()
        llm.providers.peer.displayName = 'Newer write'
        await store.setLlm(llm)
      }
      throw Error('Simulated read-only credentials file')
    })
    credentialOverride.createCredentialStore = (documentPath, options, actualStore) => {
      expect(options).toBeUndefined()
      expect(path.basename(documentPath)).toBe('credentials.json')
      return { ...actualStore, unset }
    }
    const blocked = providerSettings(async (name) => {
      if (name === 'settings' || name === 'credentials' || name === 'coding-plans')
        throw Error('Legacy runtime entry must not be requested: ' + name)
      return load(name)
    })
    await expect(blocked.change(remove(current))).rejects.toMatchObject({
      code: concurrent ? 'PROVIDER_REMOVE_UNCONFIRMED' : 'PROVIDER_REMOVE_RETRY',
    })
    expect(unset).toHaveBeenCalledTimes(1)
    expect(unset).toHaveBeenCalledWith(slot)
    credentialOverride.createCredentialStore = undefined
    expect(await readKeys()).toEqual({ ...refs, [slot]: 'fixture-dedicated' })
    const saved = (await store.load()).llm
    if (concurrent) {
      expect(saved.providers.peer.displayName).toBe('Newer write')
      expect(saved.providers[id]).toBeUndefined()
    } else {
      expect(saved).toEqual(original)
      const retry = row(await api.list())
      expect(retry).toMatchObject({ credential: true, defaultModel: model })
      expect(row(await api.change(remove(retry)))).toBeUndefined()
      expect(await readKeys()).toEqual(refs)
    }
  },
)

it('refuses to remove subscriptions even without a linked account', async () => {
  const marked = { protocol: 'openai-responses', oauthProvider: 'openai-codex' }
  const { api, rejectUnchanged } = await fixture({
    managed: { ...marked, oauthAccountId: 'fixture-account' },
    marked,
  })
  const directory = await api.list()
  for (const provider of ['managed', 'marked']) {
    await rejectUnchanged(remove(row(directory, provider)), 'BILLING_IS_SUBSCRIPTION')
  }
})
