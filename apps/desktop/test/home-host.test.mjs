import { mkdir, mkdtempDisposable, readdir, realpath, rmdir, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'

const codexFactories = vi.hoisted(() => ({ pending: [] }))
vi.mock('@ih-neo/codex-subscription', async (importOriginal) => {
  const actual = await importOriginal()
  return {
    ...actual,
    createCodexManagement(options) {
      const factory = codexFactories.pending.shift()
      return factory ? factory(options) : actual.createCodexManagement(options)
    },
  }
})

const gateway = process.env.IH_AUDIT_GATEWAY
const integration = it.skipIf(!gateway)

async function fixture() {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-home-host-'))
  const root = scratch.path
  const home = path.join(root, 'state')
  const desktopHome = path.join(root, 'desktop')
  const config = path.join(root, 'config')
  const env = process.env
  const fetch = vi.fn(() => {
    throw new Error('The home host fixture must stay offline')
  })
  onTestFinished(async () => {
    process.env = env
    vi.unstubAllGlobals()
    codexFactories.pending.length = 0
    await scratch.remove()
  })
  // Provider discovery also consults environment references. Expose only the fixture profile.
  // no_proxy keeps the fixture's Neo system fetch away from real Windows registry proxies.
  process.env = {
    IH_CONFIG_DIR: config,
    IH_NEO_HOME: home,
    HOME: root,
    USERPROFILE: root,
    no_proxy: '*',
  }
  vi.stubGlobal('fetch', fetch)
  await mkdir(config)
  const openLocalRunner = vi.fn()
  const events = []
  async function open(options, onProcessTransport) {
    const host = await createDesktopHost(
      { home, desktopHome, runtime: gateway, openLocalRunner, ...options },
      (event) => events.push(event),
      onProcessTransport,
    )
    onTestFinished(() => host.close())
    return host
  }
  return { root, config, desktopHome, open, openLocalRunner, events, fetch }
}

it('boots without a folder and rejects workspace operations before mounting any services', async () => {
  const { root, open, openLocalRunner, events, fetch } = await fixture()
  const runtime = { load: vi.fn() }
  const host = await open({ mode: 'home', runtime })
  const info = await host.request('bootstrap')
  expect(info).toStrictEqual({
    mode: 'home',
    workspace: null,
    windowId: expect.stringMatching(/\S/),
    nodeVersion: process.versions.node,
  })
  for (const kind of [
    'list',
    'create',
    'open',
    'submit',
    'models',
    'model-work/start',
    'model-work/compact',
    'automations/create',
    'terminal/start',
    'files/watch',
    'approval/native-full',
    'settings/save-role-model',
    'navigation/edit',
    'unknown',
  ]) {
    const params = { workspace: root, sessionId: 'main', mode: 'read', inputId: 'one', text: 'Hello' }
    await expect(host.request(kind, params), kind).rejects.toMatchObject({ code: 'WORKSPACE_REQUIRED' })
  }
  expect(await host.request('bootstrap')).toEqual(info)
  await host.close()
  expect(openLocalRunner).not.toHaveBeenCalled()
  expect(runtime.load).not.toHaveBeenCalled()
  expect(events).toEqual([])
  expect(await readdir(root)).toEqual(['config'])
  expect(fetch).not.toHaveBeenCalled()
})

it('waits for a pending login and checks its current state even after leaving the settings page', async () => {
  const { open, config, fetch } = await fixture()
  const gate = Promise.withResolvers()
  let status = 'disconnected'
  const manager = {
    state: async () => ({ status }),
    start: async () => {
      await gate.promise
      status = 'pending'
    },
    close: vi.fn(),
  }
  codexFactories.pending.push((options) => {
    expect(options?.directory).toBe(path.join(config, 'coding-plans', 'openai-codex'))
    return manager
  })
  const services = {
    settings: { resolveSettingsPath: () => path.join(config, 'settings.json') },
  }
  const runtime = {
    load: vi.fn((id) => {
      if (!Object.hasOwn(services, id)) throw Error('Unexpected runtime dependency: ' + id)
      return services[id]
    }),
  }
  const host = await open({ mode: 'home', runtime })
  expect(await host.request('home/prepare')).toEqual({ pendingLogin: false })
  expect(runtime.load).not.toHaveBeenCalled()
  const start = host.request('coding-plans/change', { action: 'start' })
  const prepare = host.request('home/prepare')
  gate.resolve()
  expect(await start).toMatchObject({ status: 'pending' })
  expect(await prepare).toEqual({ pendingLogin: true })
  status = 'connected'
  expect(await host.request('home/prepare')).toEqual({ pendingLogin: false })
  await host.close()
  expect(manager.close).toHaveBeenCalledOnce()
  expect(fetch).not.toHaveBeenCalled()
})

it('discovers models offline and drains an accepted plan change before releasing its services', async () => {
  const { open, config, openLocalRunner, events, fetch } = await fixture()
  const row = { id: 'lab', protocol: 'openai-completions', baseURL: 'https://fixture.invalid/v1', models: [] }
  fetch.mockImplementation(async () => Response.json({ data: [{ id: 'dawn' }] }))
  const register = vi.fn().mockRejectedValueOnce(Error('Transport temporarily unavailable'))
  const released = []
  const manager = {
    state: async () => ({ status: 'disconnected' }),
    cancel: vi.fn(),
    close: () => released.push('manager'),
  }
  codexFactories.pending.push((options) => {
    expect(options?.directory).toBe(path.join(config, 'coding-plans', 'openai-codex'))
    return manager
  })
  const services = {
    settings: { resolveSettingsPath: () => path.join(config, 'settings.json') },
    'provider-runtime/file': { createFileProviderRuntime: () => ({ directory: async () => [row] }) },
  }
  const runtime = {
    load(id, scope) {
      if (!Object.hasOwn(services, id)) throw Error('Unexpected runtime dependency: ' + id)
      scope.onDispose(() => released.push(id))
      return services[id]
    },
  }
  const host = await open({ mode: 'home', runtime }, register)
  const plan = { provider: 'openai-codex', status: 'disconnected', account: null }
  expect(await host.request('coding-plans/read')).toMatchObject(plan)
  const { id, revision } = (await host.request('settings/providers')).rows[0]
  expect(register).not.toHaveBeenCalled()
  expect(fetch).not.toHaveBeenCalled()
  await expect(host.request('settings/discover-models', { id, revision })).rejects.toThrow(
    'Transport temporarily unavailable',
  )
  expect(fetch).not.toHaveBeenCalled()
  const preview = await host.request('settings/discover-models', { id, revision })
  expect(preview.models).toMatchObject([{ id: 'dawn' }])
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(fetch.mock.calls[0][0]).toBe('https://fixture.invalid/v1/models')
  expect(register).toHaveBeenCalledTimes(2)
  expect(register.mock.calls[0][0]).toBe(register.mock.calls[1][0])
  expect(typeof register.mock.calls[0][0].closeSystemFetch).toBe('function')
  expect(events).toEqual([])

  const pending = host.request('coding-plans/change', { action: 'cancel' })
  const stale = host.request('settings/discover-models', { id, revision: 'stale' })
  const closing = host.close()
  await Promise.all([
    expect(host.request('settings/providers')).rejects.toMatchObject({ code: 'HOST_CLOSED' }),
    expect(pending).resolves.toMatchObject(plan),
    expect(stale).rejects.toMatchObject({ code: 'PROVIDER_CHANGED' }),
    closing,
  ])
  await host.close()
  await expect(host.request('bootstrap')).rejects.toMatchObject({ code: 'HOST_CLOSED' })
  expect(manager.cancel).toHaveBeenCalledTimes(1)
  expect(fetch).toHaveBeenCalledTimes(1)
  expect(register).toHaveBeenCalledTimes(2)
  expect(events).toEqual([{ type: 'coding-plans/changed' }, { type: 'models/changed' }])
  expect(released[0]).toBe('manager')
  expect(released.slice(1).sort()).toEqual(Object.keys(services).sort())
  expect(openLocalRunner).not.toHaveBeenCalled()
})

integration('reuses the home connection in a new workspace', { timeout: 15000 }, async () => {
  const { root, open, openLocalRunner, events } = await fixture()
  const home = await open({ mode: 'home' })
  const id = 'home-fixture'
  const model = 'dawn'
  const value = 'synthetic-home-fixture-only'
  const row = ({ rows }) => rows.find((item) => item.id === id)
  const change = (input) => home.request('settings/change-provider', { id, ...input })
  expect(row(await home.request('settings/providers'))).toBeUndefined()
  const created = row(
    await change({
      action: 'create',
      name: 'Offline fixture',
      protocol: 'openai-completions',
      url: 'https://fixture.invalid/v1',
      models: [model],
    }),
  )
  expect(created).toMatchObject({ credential: false, models: [{ id: model }] })
  const keyed = await change({ action: 'credential', revision: created.revision, value })
  expect(row(keyed).credential).toBe(true)
  await expect(change({ action: 'default', revision: created.revision, model })).rejects.toMatchObject({
    code: 'PROVIDER_CHANGED',
  })
  expect(events).toEqual([{ type: 'models/changed' }, { type: 'models/changed' }])
  const selection = change({ action: 'default', revision: row(keyed).revision, model })
  await home.request('home/prepare')
  expect(row(await home.request('settings/providers')).defaultModel).toBe(model)
  const saved = await selection
  expect(row(saved)).toMatchObject({ credential: true, defaultModel: model })
  expect(events.map((event) => event.type)).toEqual(['models/changed', 'models/changed', 'models/changed'])
  await home.close()
  expect(openLocalRunner).not.toHaveBeenCalled()
  expect(await readdir(root)).toEqual(['config'])

  const workspace = path.join(root, 'chosen')
  await mkdir(workspace)
  const workbench = await open({ workspace })
  const info = await workbench.request('bootstrap')
  expect(info.workspace).toBe(await realpath(workspace))
  expect(openLocalRunner).toHaveBeenCalledExactlyOnceWith({
    workspace: info.workspace,
    directoryId: info.directoryId,
  })
  const providers = await workbench.request('settings/providers')
  expect(row(providers)).toEqual(row(saved))
  const directory = await workbench.request('models')
  expect(directory.preferred).toEqual({ profile: id, model })
  expect(directory.choices).toContainEqual(expect.objectContaining({ profile: id, model }))
  expect(JSON.stringify([keyed, saved, providers, directory, events])).not.toContain(value)
  const removed = await workbench.request('settings/change-provider', {
    action: 'remove',
    id,
    revision: row(providers).revision,
  })
  expect(row(removed)).toBeUndefined()
  expect(events.at(-1)?.type).toBe('models/changed')
  const refreshed = await workbench.request('models')
  expect(refreshed.preferred).toBeNull()
  expect(refreshed.choices.some((choice) => choice.profile === id)).toBe(false)
  expect(await workbench.request('list')).toEqual([])
  expect(await workbench.request('automations/list')).toEqual([])
})

integration('reads saved navigation without registering or reopening an offline workspace', async () => {
  const { root, desktopHome, open, openLocalRunner } = await fixture()
  const home = await open({ mode: 'home' })
  const empty = { folders: [], projects: [], revision: null }
  expect(await home.request('navigation/list')).toEqual(empty)
  await expect(stat(desktopHome)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(openLocalRunner).not.toHaveBeenCalled()

  const workspace = path.join(root, 'chosen')
  await mkdir(workspace)
  const workbench = await open({ workspace })
  const { sessionScope: id, directoryId, workspace: folder } = await workbench.request('bootstrap')
  const { revision } = await workbench.request('navigation/list')
  const saved = await workbench.request('navigation/edit', { action: 'create', name: 'Saved', revision })
  await workbench.close()
  await rmdir(workspace)

  expect(await home.request('navigation/list')).toEqual(saved)
  await home.close()
  const reopened = await open({ mode: 'home' })
  expect(await reopened.request('bootstrap')).toMatchObject({ mode: 'home', workspace: null })
  expect(await reopened.request('navigation/resolve', { folderId: id })).toEqual({
    id,
    path: folder,
    directoryId,
  })
  await expect(reopened.request('navigation/resolve', { folderId: folder })).rejects.toMatchObject({
    code: 'WORKSPACE_UNKNOWN',
  })
  await expect(
    reopened.request('navigation/edit', { action: 'create', name: 'Unexpected', revision: saved.revision }),
  ).rejects.toMatchObject({ code: 'WORKSPACE_REQUIRED' })
  expect(await reopened.request('navigation/list')).toEqual(saved)
  const separate = await open({ mode: 'home', home: path.join(root, 'other-state') })
  expect(await separate.request('navigation/list')).toEqual(empty)
  expect(openLocalRunner).toHaveBeenCalledTimes(1)
  await expect(stat(workspace)).rejects.toMatchObject({ code: 'ENOENT' })
})
