import { createHash } from 'node:crypto'
import { mkdir, mkdtempDisposable, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { localWorkspace, openLocalSettings, withResource } from '@ih-neo/local-session'

async function scratch() {
  const root = await mkdtempDisposable(path.join(tmpdir(), 'neo-local-settings-'))
  onTestFinished(() => root.remove())
  return root.path
}

it('keeps the existing storage identity without opening a workspace or mounting session storage', async () => {
  const root = await scratch()
  const home = path.join(root, 'MixedCase')
  const sessions = path.join(home, 'sessions')
  const expected = createHash('sha256')
    .update(process.platform === 'win32' ? sessions.toLowerCase() : sessions)
    .digest('hex')
  const runtime = {
    load: vi.fn((id) => (id === 'session-commit-log' ? { COMMIT_LOG_GENERATION: 1 } : undefined)),
  }
  await withResource(await openLocalSettings({ home, runtime }), async (settings) => {
    expect(Object.keys(settings).sort()).toEqual(['close', 'load', 'providerSettings', 'storageId'])
    expect(settings.storageId).toBe(expected)
    await withResource(await openLocalSettings({ home: path.join(root, 'other'), runtime }), (peer) => {
      expect(peer.storageId).not.toBe(settings.storageId)
    })
    expect(runtime.load).not.toHaveBeenCalled()
    expect(await readdir(root)).toEqual([])

    await withResource(await localWorkspace(root, { home, runtime }), (ws) => {
      expect(ws.storageId).toBe(settings.storageId)
      expect(path.dirname(ws.root)).toBe(sessions)
      expect(ws.load).not.toBe(settings.load)
    })
    expect(settings.load.signal.aborted).toBe(false)
  })
})

it('aborts the loader and waits for mounted services to close, including a failed cleanup retry', async () => {
  const home = await scratch()
  const release = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue(undefined)
  const runtime = {
    load(id, scope) {
      if (id !== 'settings') throw new Error('Unexpected service')
      scope.onDispose(release)
      return { signal: scope.signal }
    },
  }
  const settings = await openLocalSettings({ home, runtime })
  await withResource(settings, async ({ load, close }) => {
    const service = await load('settings')
    await expect(close()).rejects.toMatchObject({ code: 'PACKAGE_CLEANUP_FAILED' })
    expect(load.signal.aborted).toBe(true)
    expect(service.signal.aborted).toBe(true)
    await expect(settings.providerSettings.list()).rejects.toMatchObject({ code: 'PACKAGE_HOST_CLOSED' })
  })
  await settings.close()
  expect(release).toHaveBeenCalledTimes(2)
})

const gateway = process.env.IH_AUDIT_GATEWAY
it.skipIf(!gateway)('stores a connection in the selected configuration before a project exists', async () => {
  const root = await scratch()
  const config = path.join(root, 'config')
  const home = path.join(root, 'state')
  await mkdir(config)
  const env = process.env
  const fetch = vi.fn(() => {
    throw new Error('Connection settings must stay offline')
  })
  onTestFinished(() => {
    process.env = env
    vi.unstubAllGlobals()
    expect(fetch).not.toHaveBeenCalled()
  })
  process.env = { IH_CONFIG_DIR: config, IH_NEO_HOME: home, IH_NEO_RUNTIME: gateway }
  vi.stubGlobal('fetch', fetch)
  async function checkConfig(load) {
    const { resolveSettingsPath } = await load('settings')
    expect(resolveSettingsPath() === path.join(process.env.IH_CONFIG_DIR, 'settings.json')).toBe(true)
  }
  const connection = {
    action: 'create',
    id: 'fixture-local',
    name: 'Offline fixture',
    protocol: 'openai-completions',
    url: 'https://fixture.invalid/v1',
    models: ['fixture-model'],
  }
  const settings = await openLocalSettings()
  await withResource(settings, async ({ load, providerSettings }) => {
    await checkConfig(load)
    await providerSettings.change(connection)
  })
  expect(await readdir(root)).toEqual(['config'])

  const project = path.join(root, 'project')
  await mkdir(project)
  await withResource(await localWorkspace(project, { home, runtime: gateway }), async (ws) => {
    expect(ws.storageId).toBe(settings.storageId)
    await checkConfig(ws.load)
    const { rows } = await ws.providerSettings.list()
    expect(rows.find((row) => row.id === connection.id)?.name).toBe(connection.name)
  })

  process.env.IH_CONFIG_DIR = path.join(root, 'other-config')
  await mkdir(process.env.IH_CONFIG_DIR)
  await withResource(await openLocalSettings(), async (peer) => {
    expect(peer.storageId).toBe(settings.storageId)
    await checkConfig(peer.load)
    const { rows } = await peer.providerSettings.list()
    expect(rows.some((row) => row.id === connection.id)).toBe(false)
  })
})
