import { createHash } from 'node:crypto'
import { mkdir, mkdtempDisposable, readdir, rename } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { localWorkspace, openLocalSettings, withResource } from '@ih-neo/local-session'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import { resolveSettingsPath } from '@ih-neo/provider-config'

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
    load: vi.fn(() => {
      throw new Error('The Neo commit log must not be requested from the legacy runtime')
    }),
  }
  await withResource(await openLocalSettings({ home, runtime }), async (settings) => {
    expect(Object.keys(settings).sort()).toEqual([
      'close',
      'load',
      'prices',
      'providerSettings',
      'storage',
      'storageId',
    ])
    expect(settings.storage).toBe(neoCommitLog)
    expect(settings.storageId).toBe(expected)
    await withResource(await openLocalSettings({ home: path.join(root, 'other'), runtime }), (peer) => {
      expect(peer.storageId).not.toBe(settings.storageId)
    })
    expect(runtime.load).not.toHaveBeenCalled()
    expect(await readdir(root)).toEqual([])

    await withResource(await localWorkspace(root, { home, runtime }), (ws) => {
      expect(ws.storageId).toBe(settings.storageId)
      expect(ws.storage).toBe(neoCommitLog)
      expect(path.dirname(ws.root)).toBe(sessions)
      expect(ws.load).not.toBe(settings.load)
    })
    expect(runtime.load).not.toHaveBeenCalled()
    expect(settings.load.signal.aborted).toBe(false)
  })
})

it('reads the price journal lazily through injected storage and stops after close', async () => {
  const home = await scratch()
  class CommitLogNotFoundError extends Error {}
  const failure = new Error('Price journal unavailable')
  const openCommitLog = vi.fn().mockRejectedValueOnce(failure).mockRejectedValue(new CommitLogNotFoundError())
  const storage = { COMMIT_LOG_GENERATION: 15, CommitLogNotFoundError, openCommitLog }
  const runtime = {
    load: vi.fn(() => {
      throw new Error('The Neo commit log must not be requested from the legacy runtime')
    }),
  }
  const settings = await openLocalSettings({ home, runtime, storage })
  await withResource(settings, async ({ prices }) => {
    expect(prices.stamp([])).toMatch(/^[0-9a-f]{64}$/)
    expect(runtime.load).not.toHaveBeenCalled()
    await expect(prices.read()).rejects.toBe(failure)
    expect(await prices.read()).toEqual({ revision: 0, catalog: [] })
    expect(openCommitLog).toHaveBeenCalledWith(
      expect.objectContaining({ root: path.join(home, 'settings'), sessionId: 'usage-prices' }),
      'read',
    )
  })
  await expect(settings.prices.read()).rejects.toMatchObject({ code: 'PACKAGE_HOST_CLOSED' })
  await expect(settings.prices.save(0, [])).rejects.toMatchObject({ code: 'PACKAGE_HOST_CLOSED' })
  expect(openCommitLog).toHaveBeenCalledTimes(2)
  expect(runtime.load).not.toHaveBeenCalled()
  expect(await readdir(home)).toEqual([])
})

it('checks the selected directory identity before workspace settings operations', async () => {
  const root = await scratch()
  const project = path.join(root, 'project')
  const home = path.join(root, 'state')
  const runtime = {
    load: vi.fn(() => {
      throw new Error('The Neo commit log must not be requested from the legacy runtime')
    }),
  }
  await mkdir(project)
  await withResource(await localWorkspace(project, { home, runtime }), async (ws) => {
    expect(ws.storage).toBe(neoCommitLog)
    await expect(ws.assertWorkspace()).resolves.toBeUndefined()
    await rename(project, path.join(root, 'original'))
    await mkdir(project)
    await expect(ws.assertWorkspace()).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
  })
  expect(runtime.load).not.toHaveBeenCalled()
  expect((await readdir(root)).sort()).toEqual(['original', 'project'])
})

it('aborts the loader and waits for mounted services to close, including a failed cleanup retry', async () => {
  const home = await scratch()
  const release = vi.fn().mockRejectedValueOnce(new Error('busy')).mockResolvedValue(undefined)
  const runtime = {
    load(id, scope) {
      if (id !== 'provider-runtime/file') throw new Error('Unexpected service')
      scope.onDispose(release)
      return { signal: scope.signal }
    },
  }
  const settings = await openLocalSettings({ home, runtime })
  await withResource(settings, async ({ load, close }) => {
    const service = await load('provider-runtime/file')
    await expect(close()).rejects.toMatchObject({ code: 'PACKAGE_CLEANUP_FAILED' })
    expect(load.signal.aborted).toBe(true)
    expect(service.signal.aborted).toBe(true)
    await expect(settings.providerSettings.list()).rejects.toMatchObject({ code: 'PACKAGE_HOST_CLOSED' })
  })
  await settings.close()
  expect(release).toHaveBeenCalledTimes(2)
})

it('rejects malformed injected commit-log storage instead of forging paths or retaining a settings host', async () => {
  const root = await scratch()
  const project = path.join(root, 'project')
  const home = path.join(root, 'state')
  await mkdir(project)
  const runtime = {
    load: vi.fn(() => {
      throw new Error('Malformed storage must be rejected without mounting legacy services')
    }),
  }
  await expect(openLocalSettings({ home, runtime, storage: null })).rejects.toThrow('compatible commit-log storage')
  await expect(
    openLocalSettings({ home, runtime, storage: { COMMIT_LOG_GENERATION: Number.NaN } }),
  ).rejects.toThrow('positive integer format generation')
  await expect(
    localWorkspace(project, { home, runtime, storage: { COMMIT_LOG_GENERATION: 15 } }),
  ).rejects.toThrow('must implement openCommitLog and createCommitLog')
  expect(runtime.load).not.toHaveBeenCalled()
  expect(await readdir(root)).toEqual(['project'])
})

const gateway = process.env.IH_AUDIT_GATEWAY
it.skipIf(!gateway)('shares prices in both directions without creating any sessions', async () => {
  const root = await scratch()
  const home = path.join(root, 'state')
  const project = path.join(root, 'project')
  const options = { home, runtime: gateway }
  const catalog = [
    {
      profile: null,
      protocol: 'openai-responses',
      model: 'fixture-model',
      billing: 'api',
      rates: { currency: 'USD', input: 2, output: 5, cacheRead: 0.5, cacheWrite: 'input' },
    },
  ]
  await withResource(await openLocalSettings(options), async ({ prices }) => {
    const initial = await prices.read()
    expect(initial).toEqual({ revision: 0, catalog: [] })
    expect(await readdir(root)).toEqual([])
    const first = await prices.save(initial.revision, catalog, prices.stamp(initial.catalog))
    expect(first).toEqual({ revision: 1, catalog })
    expect(await readdir(home)).toEqual(['settings'])

    await mkdir(project)
    await withResource(await localWorkspace(project, options), async (ws) => {
      expect(await ws.prices.read()).toEqual(first)
      const updated = [{ ...catalog[0], rates: { ...catalog[0].rates, input: 3 } }]
      const second = await ws.prices.save(first.revision, updated, prices.stamp(first.catalog))
      expect(second).toEqual({ revision: 2, catalog: updated })
      expect(await prices.read()).toEqual(second)
    })
    expect(await readdir(home)).toEqual(['settings'])
    const other = await openLocalSettings({ ...options, home: path.join(root, 'other') })
    await withResource(other, async (peer) => {
      expect(await peer.prices.read()).toEqual(initial)
    })
  })
})

it.skipIf(!gateway)('rejects stale or invalid price edits without replacing the saved catalog', async () => {
  const home = await scratch()
  await withResource(await openLocalSettings({ home, runtime: gateway }), async ({ prices }) => {
    const entry = {
      profile: null,
      protocol: 'openai-responses',
      model: 'fixture-model',
      billing: 'subscription',
    }
    const oldStamp = prices.stamp([])
    const saved = await prices.save(0, [entry], oldStamp)
    const stamp = prices.stamp(saved.catalog)
    await expect(prices.save(0, [], stamp)).rejects.toMatchObject({ code: 'PRICE_CATALOG_CHANGED' })
    await expect(prices.save(saved.revision, [], oldStamp)).rejects.toMatchObject({
      code: 'PRICE_CATALOG_CHANGED',
    })
    await expect(prices.save(saved.revision, [{ ...entry, extra: true }], stamp)).rejects.toMatchObject({
      code: 'PRICE_CATALOG_INVALID',
    })
    expect(await prices.save(0, [entry], oldStamp)).toEqual(saved)
    expect(await prices.read()).toEqual(saved)
  })
})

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
  async function checkConfig() {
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
    await checkConfig()
    await expect(load('settings')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
    await providerSettings.change(connection)
  })
  expect(await readdir(root)).toEqual(['config'])

  const project = path.join(root, 'project')
  await mkdir(project)
  await withResource(await localWorkspace(project, { home, runtime: gateway }), async (ws) => {
    expect(ws.storageId).toBe(settings.storageId)
    await checkConfig()
    await expect(ws.load('settings')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
    const { rows } = await ws.providerSettings.list()
    expect(rows.find((row) => row.id === connection.id)?.name).toBe(connection.name)
  })

  process.env.IH_CONFIG_DIR = path.join(root, 'other-config')
  await mkdir(process.env.IH_CONFIG_DIR)
  await withResource(await openLocalSettings(), async (peer) => {
    expect(peer.storageId).toBe(settings.storageId)
    await checkConfig()
    const { rows } = await peer.providerSettings.list()
    expect(rows.some((row) => row.id === connection.id)).toBe(false)
  })
})
