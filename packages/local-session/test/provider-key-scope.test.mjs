import { createHash } from 'node:crypto'
import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, onTestFinished, test, vi } from 'vitest'
import { localWorkspace, modelDirectory, withResource } from '@ih-neo/local-session'
import { resolveSettingsPath } from '@ih-neo/provider-config'
import { providerSettings } from '../src/provider-settings.mjs'
import { profileRuntime } from '../src/model.mjs'
import { setModelRuntimeFactoryForTest } from '../src/model-runtime-host.mjs'

const lockHook = vi.hoisted(() => ({ afterRelease: undefined, active: false }))
vi.mock('@ih-neo/fs-lock', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    async acquireSessionLock(options) {
      const lease = await actual.acquireSessionLock(options)
      const afterRelease = lockHook.afterRelease
      if (
        !afterRelease ||
        lockHook.active ||
        !String(options.lockPath).endsWith('.neo-provider-changes.lock')
      )
        return lease
      return {
        get held() {
          return lease.held
        },
        async release() {
          await lease.release()
          if (lockHook.active) return
          lockHook.active = true
          try {
            await afterRelease()
          } finally {
            lockHook.active = false
          }
        },
      }
    },
  }
})

const runtime = process.env.IH_AUDIT_GATEWAY
const it = test.skipIf(!runtime)
const model = 'fixture-shared-model'
const route = {
  protocol: 'openai-completions',
  baseURL: 'https://fixture.invalid/v1',
  models: [{ id: model }],
}
const create = (id) => ({
  action: 'create',
  id,
  name: 'Fixture ' + id,
  protocol: route.protocol,
  url: route.baseURL,
  models: [model],
})
const credential = ({ id, revision }, value) => ({ action: 'credential', id, revision, value })
const row = ({ rows }, id) => rows.find((entry) => entry.id === id)

async function fixture() {
  const env = process.env
  const root = env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT
  if (!root) throw new Error('Run with scripts/test-env.mjs')
  const scratch = await mkdtempDisposable(path.join(root, 'provider-key-'))
  const config = path.join(scratch.path, 'config')
  const workspace = path.join(scratch.path, 'project')
  const home = path.join(scratch.path, 'state')
  const settingsPath = path.join(config, 'settings.json')
  const credentialsPath = path.join(config, 'credentials.json')
  const fetch = vi.fn(() => {
    throw new Error('Provider settings must stay offline')
  })
  let ws
  onTestFinished(async () => {
    try {
      await ws?.close()
    } finally {
      process.env = env
      vi.unstubAllGlobals()
      await scratch.remove()
    }
    expect(fetch).not.toHaveBeenCalled()
  })
  await mkdir(config)
  await mkdir(workspace)
  // The file runtime consults the environment even for directory reads.
  process.env = { IH_CONFIG_DIR: config }
  vi.stubGlobal('fetch', fetch)
  async function checkSettings() {
    expect(resolveSettingsPath() === settingsPath).toBe(true)
  }
  ws = await localWorkspace(workspace, { home, runtime })
  await checkSettings()
  const file = await profileRuntime(ws.load, settingsPath)
  const api = ws.providerSettings
  const digest = async (filename) =>
    createHash('sha256')
      .update(await readFile(filename))
      .digest('hex')
  const hashes = () => Promise.all([digest(settingsPath), digest(credentialsPath)])
  async function rejectUnchanged(change, code = 'PROVIDER_KEY_CONFLICT') {
    const before = await hashes()
    const directory = await api.list()
    await expect(api.change(change)).rejects.toMatchObject({
      code,
      publicMessage: expect.stringMatching(/金鑰/),
    })
    expect(await hashes()).toEqual(before)
    expect(await api.list()).toEqual(directory)
  }
  async function withPeer(run) {
    const project = path.join(scratch.path, 'peer')
    await mkdir(project)
    const peer = await localWorkspace(project, { home: path.join(scratch.path, 'peer-state'), runtime })
    return withResource(peer, async (client) => {
      await checkSettings()
      return run(client.providerSettings)
    })
  }
  function withHooks({ afterRelease, ...methods }) {
    const hookedLoad = async (name) => {
      if (name === 'provider-runtime/file')
        throw Error('Legacy provider-runtime/file must not be requested')
      return ws.load(name)
    }
    onTestFinished(
      setModelRuntimeFactoryForTest(async (load) =>
        load === hookedLoad ? { ...file, ...methods } : undefined,
      ),
    )
    const client = providerSettings(hookedLoad)
    if (!afterRelease) return client
    return new Proxy(client, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver)
        if (typeof value !== 'function') return value
        return async (...args) => {
          lockHook.afterRelease = afterRelease
          lockHook.active = false
          try {
            return await value.apply(target, args)
          } finally {
            lockHook.afterRelease = undefined
            lockHook.active = false
          }
        }
      },
    })
  }
  return {
    api,
    file,
    settingsPath,
    credentialsPath,
    load: ws.load,
    hashes,
    rejectUnchanged,
    withPeer,
    withHooks,
  }
}

it('lists a legacy-only TUI connection but refuses to rename it without changing either file', async () => {
  const { api, file, settingsPath, credentialsPath, hashes } = await fixture()
  const id = 'neo-legacy'
  const legacy = {
    baseUrl: 'https://legacy.invalid',
    protocol: 'openai-compatible',
    name: 'Legacy fixture',
    apiKeyRef: 'NEO_LEGACY_API_KEY',
  }
  await writeFile(settingsPath, JSON.stringify({ tui: { providers: { providers: { [id]: legacy } } } }))
  await writeFile(credentialsPath, JSON.stringify({ refs: { [legacy.apiKeyRef]: 'fixture-legacy-key' } }))
  const before = await hashes()
  // Confirm the file runtime's read projection and its stricter mutation contract independently.
  expect((await file.directory()).find((entry) => entry.id === id)).toMatchObject({
    configured: true,
    displayName: legacy.name,
    baseURL: legacy.baseUrl,
    protocol: route.protocol,
  })
  await expect(file.patchProvider(id, { displayName: 'Renamed fixture' })).rejects.toThrow(/not configured/)
  expect(await hashes()).toEqual(before)

  const current = row(await api.list(), id)
  expect(current).toMatchObject({
    name: legacy.name,
    configured: true,
    credential: true,
    renameWritable: false,
  })
  expect(JSON.stringify(current)).not.toContain(legacy.apiKeyRef)
  expect(current).not.toHaveProperty('readOnlyReason')
  await expect(
    api.change({ action: 'rename', id, revision: current.revision, name: 'New name', renameWritable: true }),
  ).rejects.toMatchObject({ code: 'PROVIDER_RENAME_READ_ONLY', publicMessage: expect.stringMatching(/名稱/) })
  expect(await hashes()).toEqual(before)
  expect(row(await api.list(), id)).toEqual(current)
})

it('lists saved IDs outside Neo naming rules as read-only and refuses every write', async () => {
  const { api, file, settingsPath, credentialsPath, hashes } = await fixture()
  const id = '_team'
  const providers = {
    [id]: { ...route, displayName: 'Imported team', apiKeyEnv: 'TEAM_API_KEY' },
    'neo-team': route,
  }
  await writeFile(settingsPath, JSON.stringify({ llm: { providers } }))
  await writeFile(credentialsPath, JSON.stringify({ refs: { TEAM_API_KEY: 'fixture-imported' } }))
  const before = await hashes()
  expect((await file.directory()).find((entry) => entry.id === id)).toMatchObject({ configured: true })
  const directory = await api.list()
  const current = row(directory, id)
  expect(current).toMatchObject({
    name: 'Imported team',
    credential: true,
    renameWritable: false,
    credentialWritable: false,
    readOnlyReason: '此連線 ID 只能檢視，請另建符合命名規則的連線。',
  })
  const valid = row(directory, 'neo-team')
  expect(valid).not.toHaveProperty('readOnlyReason')
  expect(valid).toMatchObject({ renameWritable: true, credentialWritable: true })
  const { revision } = current
  for (const input of [
    create(id),
    credential(current, 'fixture-replacement'),
    { action: 'rename', id, revision, name: 'New name' },
    { action: 'models', id, revision, models: ['fixture-new-model'] },
    { action: 'default', id, revision, model },
  ]) {
    await expect(api.change(input)).rejects.toMatchObject({ code: 'INVALID_PROVIDER_ID' })
  }
  expect(await hashes()).toEqual(before)
  expect(await api.list()).toEqual(directory)
})

it('allows renaming a saved connection independently of whether its key is writable', async () => {
  const { api } = await fixture()
  const id = 'neo-current'
  process.env.NEO_CURRENT_API_KEY = 'fixture-in-environment'
  const created = row(await api.change(create(id)), id)
  expect(created).toMatchObject({ configured: true, renameWritable: true, credentialWritable: false })
  const name = 'New fixture name'
  const result = await api.change({ action: 'rename', id, revision: created.revision, name })
  expect(row(result, id)).toMatchObject({ name, renameWritable: true })
  expect(await api.list()).toEqual(result)
  for (const entry of result.rows) {
    expect(typeof entry.renameWritable).toBe('boolean')
    if (!entry.configured) expect(entry.renameWritable).toBe(false)
  }
})

it('keeps the same model independent on two named connections using the shipped key mapping', async () => {
  const { api, file, load, credentialsPath } = await fixture()
  const first = '7Neo.-_Alpha.'
  const second = '7neo.beta'
  for (const id of [first, second]) {
    const created = row(await api.change(create(id)), id)
    expect(created).toMatchObject({ credential: false, credentialWritable: true })
    await api.change(credential(created, 'fixture-' + id))
  }
  const updated = await api.change(credential(row(await api.list(), first), 'fixture-rotated'))
  const directory = await file.directory()
  for (const [id, ref] of [
    [first, 'PROVIDER_7NEO_ALPHA_API_KEY'],
    [second, 'PROVIDER_7NEO_BETA_API_KEY'],
  ]) {
    expect(directory.find((entry) => entry.id === id)).toMatchObject({
      apiKeyEnv: ref,
      auth: { configured: true, source: 'file', writable: true },
    })
    expect(row(updated, id)).toMatchObject({ credential: true, credentialWritable: true })
    expect(JSON.stringify(updated)).not.toContain(ref)
  }
  expect(JSON.parse(await readFile(credentialsPath, 'utf8')).refs).toEqual({
    PROVIDER_7NEO_ALPHA_API_KEY: 'fixture-rotated',
    PROVIDER_7NEO_BETA_API_KEY: 'fixture-' + second,
  })
  expect(JSON.stringify(updated)).not.toContain('fixture-rotated')
  const { revision } = row(updated, second)
  await api.change({ action: 'default', id: second, model, revision })
  const { choices, preferred } = await modelDirectory(load)
  expect(
    choices
      .filter((entry) => entry.model === model)
      .map((entry) => entry.profile)
      .sort(),
  ).toEqual([first, second])
  expect(preferred).toEqual({ profile: second, model })
})

it.each([
  { reason: 'mixed separators and case', owner: 'Neo.-_Scope.', id: 'neo_scope' },
  { reason: 'a numeric prefix', owner: '7neo.scope', id: 'provider-7neo_scope' },
  { reason: 'a custom reference', owner: 'fixture-other', id: 'neo.scope', apiKeyEnv: 'NEO_SCOPE_API_KEY' },
  {
    reason: 'a mixed-case reference',
    owner: 'fixture-other',
    id: 'neo.scope',
    apiKeyEnv: 'Neo_Scope_Api_Key',
  },
])('rejects creation and existing key writes for $reason', async ({ owner, id, apiKeyEnv }) => {
  const { api, file, credentialsPath, rejectUnchanged } = await fixture()
  // An unkeyed ID also reserves its future name. Only the custom cases have an explicit reference.
  const refs = { [apiKeyEnv ?? 'FIXTURE_UNRELATED_API_KEY']: 'fixture-original' }
  await writeFile(credentialsPath, JSON.stringify({ refs }))
  await file.createProvider(owner, { ...route, apiKeyEnv })
  const original = row(await api.list(), owner)
  expect(original).toMatchObject({ credential: !!apiKeyEnv, credentialWritable: true })
  await rejectUnchanged(create(id))

  // The public Gateway API can import a pair that Neo would now refuse to create.
  await file.createProvider(id, route)
  const existing = await api.list()
  expect(row(existing, owner)).toMatchObject({ id: owner, credential: !!apiKeyEnv })
  if (apiKeyEnv) expect(JSON.stringify(existing)).not.toContain(apiKeyEnv)
  const target = row(existing, id)
  expect(target).toMatchObject({ credentialWritable: false, credentialIssue: expect.stringMatching(/金鑰/) })
  await rejectUnchanged(credential(target, 'fixture-replacement'))
  if (!apiKeyEnv) {
    expect(row(existing, owner)).toMatchObject({ credentialWritable: false })
    await rejectUnchanged(credential(original, 'fixture-from-open-editor'))
  }
})

it('allows only one concurrent claim on a key name across two workspaces sharing settings', async () => {
  const { api, file, credentialsPath, withPeer } = await fixture()
  await withPeer(async (peer) => {
    const clients = [api, peer]
    const ids = ['neo.race', 'neo-race']
    for (const directory of await Promise.all(clients.map((client) => client.list()))) {
      for (const id of ids) expect(row(directory, id)).toBeUndefined()
    }

    const results = await Promise.allSettled(clients.map((client, i) => client.change(create(ids[i]))))
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected'])
    const winner = results.findIndex((result) => result.status === 'fulfilled')
    const other = 1 - winner
    expect(results[other].reason).toMatchObject({
      code: 'PROVIDER_KEY_CONFLICT',
      publicMessage: expect.stringMatching(/金鑰/),
    })
    const directory = results[winner].value
    expect(row(directory, ids[other])).toBeUndefined()
    expect(await clients[other].list()).toEqual(directory)
    const created = row(directory, ids[winner])
    expect(created).toMatchObject({ credential: false, credentialWritable: true })

    // The losing workspace can immediately use the winning revision and the original slot.
    const saved = await clients[other].change(credential(created, 'fixture-after-race'))
    expect(row(saved, ids[winner])).toMatchObject({ credential: true, credentialWritable: true })
    expect(row(saved, ids[other])).toBeUndefined()
    expect(await clients[winner].list()).toEqual(saved)
    expect((await file.directory()).filter((entry) => ids.includes(entry.id))).toMatchObject([
      { id: ids[winner], apiKeyEnv: 'NEO_RACE_API_KEY', auth: { source: 'file', configured: true } },
    ])
    expect(JSON.parse(await readFile(credentialsPath, 'utf8')).refs).toEqual({
      NEO_RACE_API_KEY: 'fixture-after-race',
    })
  })
})

it('protects a file key referenced by an OAuth-marked connection without an account', async () => {
  const { api, file, credentialsPath, rejectUnchanged } = await fixture()
  const owner = 'fixture-import'
  const id = 'neo.reserved'
  const apiKeyEnv = 'NEO_RESERVED_API_KEY'
  await writeFile(credentialsPath, JSON.stringify({ refs: { [apiKeyEnv]: 'fixture-imported-key' } }))
  await file.createProvider(owner, { ...route, oauthProvider: 'openai-codex', apiKeyEnv })
  const imported = (await file.directory()).find((entry) => entry.id === owner)
  expect(imported).toMatchObject({
    oauthProvider: 'openai-codex',
    apiKeyEnv,
    auth: { configured: true, source: 'file' },
  })
  expect(imported.oauthAccountId).toBeUndefined()
  await rejectUnchanged(create(id))

  await file.createProvider(id, route)
  const existing = await api.list()
  expect(row(existing, owner)).toMatchObject({ credential: true, renameWritable: false })
  const target = row(existing, id)
  expect(target).toMatchObject({ credentialWritable: false, credentialIssue: expect.stringMatching(/金鑰/) })
  await rejectUnchanged(credential(target, 'fixture-replacement'))
})

it('lists both aliases and refuses to rotate their shared key through either connection', async () => {
  const { api, file, rejectUnchanged } = await fixture()
  const aliases = ['neo.team', 'neo-team']
  for (const id of aliases) {
    await file.createProvider(id, route)
    await file.setApiKey(id, 'fixture-shared')
  }
  const directory = await file.directory()
  const existing = await api.list()
  for (const id of aliases) {
    expect(directory.find((entry) => entry.id === id)).toMatchObject({
      apiKeyEnv: 'NEO_TEAM_API_KEY',
      auth: { configured: true, writable: true },
    })
    const current = row(existing, id)
    expect(current).toMatchObject({
      credential: true,
      credentialWritable: false,
      credentialIssue: expect.stringMatching(/金鑰/),
    })
    await rejectUnchanged(credential(current, 'fixture-rotated'))
  }
})

it.each(['NEO_MANAGED_API_KEY', 'FIXTURE_CUSTOM_KEY'])(
  'keeps a connection managed by %s read-only even with a writable file underneath',
  async (apiKeyEnv) => {
    const { api, file, rejectUnchanged } = await fixture()
    const id = 'neo.managed'
    await file.createProvider(id, route)
    await file.setApiKey(id, 'fixture-on-disk')
    await file.patchProvider(id, { apiKeyEnv })
    process.env[apiKeyEnv] = 'fixture-in-environment'
    const managed = (await file.directory()).find((entry) => entry.id === id)
    expect(managed.auth).toMatchObject({ configured: true, source: 'env', writable: false })
    const current = row(await api.list(), id)
    expect(current).toMatchObject({ credential: true, credentialWritable: false })
    expect(JSON.stringify(current)).not.toContain('fixture-in-environment')
    await rejectUnchanged(credential(current, 'fixture-replacement'), 'PROVIDER_KEY_READ_ONLY')
  },
)

it('cannot shadow an environment key on the first assignment before a reference is bound', async () => {
  const { api, file, hashes } = await fixture()
  await file.createProvider('fixture-other', route)
  await file.setApiKey('fixture-other', 'fixture-on-disk')
  process.env.NEO_FRESH_API_KEY = 'fixture-in-environment'
  const id = 'neo.fresh'
  const created = row(await api.change(create(id)), id)
  expect(created).toMatchObject({ credential: false, credentialWritable: false })
  const before = await hashes()
  const failure = await api.change(credential(created, 'fixture-replacement')).catch((error) => error)
  expect(failure).toBeInstanceOf(Error)
  expect(failure).toMatchObject({ code: 'PROVIDER_KEY_READ_ONLY' })
  expect(failure.message).toMatch(/environment variable|執行環境/)
  expect(await hashes()).toEqual(before)
  expect(row(await api.list(), id)).toEqual(created)
  expect(process.env.NEO_FRESH_API_KEY).toBe('fixture-in-environment')
})

it('requires a new directory revision after another window rotates an already configured key', async () => {
  const { api, withPeer, hashes } = await fixture()
  const id = 'neo-rotation'
  const newRow = row(await api.change(create(id)), id)
  await api.change(credential(newRow, 'test-early'))
  await withPeer(async (peer) => {
    const old = row(await api.list(), id)
    const peerRow = row(await peer.list(), id)
    expect(peerRow).toEqual(old)
    const updated = row(await peer.change(credential(peerRow, 'test-later')), id)
    expect(updated.revision).not.toBe(old.revision)
    const after = await hashes()
    await expect(api.change(credential(old, 'test-third'))).rejects.toMatchObject({
      code: 'PROVIDER_CHANGED',
    })
    expect(await hashes()).toEqual(after)
    expect(row(await api.list(), id)).toEqual(updated)
  })
})

it.each([
  { reason: 'stale revision', code: 'PROVIDER_CHANGED', attempts: 0 },
  { reason: 'invalid value', code: 'CREDENTIAL_INVALID', attempts: 0 },
  { reason: 'runtime refusal before writing', code: 'FIXTURE_REFUSED', attempts: 1 },
])('preserves $reason when a peer rotates the key immediately after release', async ({ code, attempts }) => {
  const { api, withPeer, withHooks } = await fixture()
  const id = 'neo-release'
  const initial = row(await api.change(create(id)), id)
  const current = row(await api.change(credential(initial, 'fixture-first')), id)
  const setApiKey = vi.fn(async () => {
    throw Object.assign(Error('fixture: refused before publishing'), { code: 'FIXTURE_REFUSED' })
  })
  await withPeer(async (peer) => {
    let rotated
    const client = withHooks({
      setApiKey,
      async afterRelease() {
        rotated = await peer.change(credential(current, 'fixture-peer'))
      },
    })
    const editor = code === 'PROVIDER_CHANGED' ? initial : current
    const value = code === 'CREDENTIAL_INVALID' ? ' ' : 'fixture-rejected'
    await expect(client.change(credential(editor, value))).rejects.toMatchObject({ code })
    expect(setApiKey).toHaveBeenCalledTimes(attempts)
    expect(row(rotated, id).revision).not.toBe(current.revision)
    expect(await api.list()).toEqual(rotated)
  })
})

it('keeps a validation failure as the primary error when lease cleanup also fails', async () => {
  const { api, file, withHooks } = await fixture()
  const id = 'neo-invalid'
  const created = row(await api.change(create(id)), id)
  const client = withHooks({
    async afterRelease() {
      await file.setApiKey(id, 'fixture-after-release')
      throw Error('fixture: release unconfirmed')
    },
  })
  await expect(client.change(credential(created, ' '))).rejects.toMatchObject({
    cause: { code: 'CREDENTIAL_INVALID' },
    errors: [{ code: 'CREDENTIAL_INVALID' }, { code: 'PROVIDER_RELEASE_FAILED' }],
  })
  expect(row(await api.list(), id).credential).toBe(true)
})

it.each(['setApiKey', 'directory'])(
  'reports an uncertain update without retrying when %s fails after a key was published',
  async (failure) => {
    const { api, file, withHooks } = await fixture()
    const id = 'neo-unknown'
    const made = row(await api.change(create(id)), id)
    const original = row(await api.change(credential(made, 'test-first')), id)
    const setApiKey = vi.fn(async (key, value) => {
      await file.setApiKey(key, value)
      if (failure === 'setApiKey') throw Error('synthetic acknowledgement loss')
    })
    const delayed = withHooks({
      setApiKey,
      directory() {
        if (setApiKey.mock.calls.length) throw Error('fixture: refresh failed')
        return file.directory()
      },
    })
    const error = await delayed.change(credential(original, 'test-second')).catch((e) => e)
    expect(setApiKey).toHaveBeenCalledTimes(1)
    expect(error).toMatchObject({ code: 'PROVIDER_KEY_UNCONFIRMED' })
    expect(error.message).not.toContain('test-second')
    expect(row(await api.list(), id).revision).not.toBe(original.revision)
  },
)

it.each([false, true])(
  'keeps the key warning across a failed lease release (lost acknowledgement %s)',
  async (lost) => {
    const { api, file, withHooks, credentialsPath, hashes } = await fixture()
    const id = 'neo-pending'
    const original = row(await api.change(create(id)), id)
    let writes = 0
    const fake = withHooks({
      afterRelease() {
        throw Error('fixture: release unconfirmed')
      },
      async setApiKey(key, value) {
        writes++
        if (!lost) return file.setApiKey(key, value)
        await writeFile(credentialsPath, JSON.stringify({ refs: { NEO_PENDING_API_KEY: value } }))
        throw Error('fixture: could not bind credential')
      },
    })
    const error = await fake.change(credential(original, 'fixture-key-one')).catch((e) => e)
    expect(writes).toBe(1)
    expect(error).toMatchObject({ code: 'PROVIDER_KEY_UNCONFIRMED', cleanupCode: 'PROVIDER_RELEASE_FAILED' })
    expect(error.message).not.toContain('fixture-key-one')
    const after = await hashes()
    expect(row(await api.list(), id).revision).not.toBe(original.revision)
    await expect(api.change(credential(original, 'fixture-key-two'))).rejects.toMatchObject({
      code: 'PROVIDER_CHANGED',
    })
    expect(await hashes()).toEqual(after)
  },
)
