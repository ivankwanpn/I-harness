import { expect, it, onTestFinished, vi } from 'vitest'
import { mkdir, mkdtempDisposable, readdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { localWorkspace, openLocalSettings, withResource } from '@ih-neo/local-session'
import * as neoCommitLog from '@ih-neo/session-commit-log'
import { openRuntime, protocolAdapters, runtimeEntries } from '../src/runtime-modules.mjs'
import { getModelRuntimeHost, registerModelRuntimeHost } from '../src/model-runtime-lifecycle.mjs'

it('opens a Neo runtime without any gateway directory, never delegates injected entries, and cleans up on close', async () => {
  expect(runtimeEntries).toEqual([])
  expect(protocolAdapters).toEqual({})
  expect(Object.isFrozen(runtimeEntries)).toBe(true)
  expect(Object.isFrozen(protocolAdapters)).toBe(true)

  const requested = []
  const load = await openRuntime({
    load: async (id) => {
      requested.push(id)
      return { marker: id }
    },
  })
  onTestFinished(() => load.close())
  for (const id of ['settings', 'http-transport', 'llm-openai', 'provider-runtime/file'])
    await expect(load(id)).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
  expect(requested).toEqual([])

  const closeCodex = vi.fn(async () => {})
  const codex = new Map([['fixture', { close: closeCodex }]])
  registerModelRuntimeHost(load, { codex })
  expect(getModelRuntimeHost(load)).toBeDefined()
  expect(load.signal.aborted).toBe(false)
  await load.close()
  expect(load.signal.aborted).toBe(true)
  expect(closeCodex).toHaveBeenCalledTimes(1)
  expect(codex.size).toBe(0)
  expect(getModelRuntimeHost(load)).toBeUndefined()
})

it('opens settings and a workspace with a clean temporary home and no IH_NEO_RUNTIME or old gateway directory', async () => {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-runtime-boundary-'))
  const env = process.env
  onTestFinished(async () => {
    process.env = env
    vi.unstubAllGlobals()
    await scratch.remove()
  })
  const base = scratch.path
  const config = path.join(base, 'config')
  const state = path.join(base, 'state')
  const workspace = path.join(base, 'project')
  const missingRuntime = path.join(base, 'absent-gateway')
  await mkdir(config)
  await mkdir(workspace)
  process.env = {
    ...env,
    HOME: base,
    USERPROFILE: base,
    IH_CONFIG_DIR: config,
    IH_NEO_HOME: state,
    IH_NEO_RUNTIME: missingRuntime,
    NO_PROXY: '*',
    no_proxy: '*',
  }
  for (const name of ['IH_NEO_BASE_URL', 'IH_NEO_MODEL', 'IH_NEO_API_KEY', 'IH_NEO_PROTOCOL'])
    delete process.env[name]
  const fetch = vi.fn(() => {
    throw new Error('Opening local settings and a workspace must stay offline')
  })
  vi.stubGlobal('fetch', fetch)

  const settings = await openLocalSettings()
  onTestFinished(() => settings.close())
  expect(settings.storage).toBe(neoCommitLog)
  expect(settings.storageId).toMatch(/^[0-9a-f]{64}$/)
  await expect(settings.load('settings')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })

  const connection = {
    action: 'create',
    id: 'fixture-local',
    name: 'Offline fixture',
    protocol: 'openai-completions',
    url: 'https://fixture.invalid/v1',
    models: ['fixture-model'],
  }
  await settings.providerSettings.change(connection)
  expect((await settings.providerSettings.list()).rows).toContainEqual(
    expect.objectContaining({ id: 'fixture-local', name: 'Offline fixture' }),
  )
  expect(await readdir(config)).toContain('settings.json')

  const ws = await localWorkspace(workspace)
  onTestFinished(() => ws.close())
  expect(ws.storage).toBe(neoCommitLog)
  expect(ws.storageId).toBe(settings.storageId)
  expect(ws.workspace).toBe(await realpath(workspace))
  expect(path.relative(path.join(state, 'sessions'), path.dirname(ws.root))).toBe('')
  await expect(ws.load('settings')).rejects.toMatchObject({ code: 'RUNTIME_ENTRY_UNQUALIFIED' })
  expect((await ws.providerSettings.list()).rows.find((row) => row.id === 'fixture-local')?.name).toBe(
    'Offline fixture',
  )
  await expect(readdir(missingRuntime)).rejects.toMatchObject({ code: 'ENOENT' })
  expect(fetch).not.toHaveBeenCalled()

  delete process.env.IH_NEO_RUNTIME
  const unsetHome = path.join(base, 'unset-home')
  const unset = await openLocalSettings({ home: unsetHome })
  onTestFinished(() => unset.close())
  expect((await unset.providerSettings.list()).rows).toEqual(
    expect.arrayContaining([expect.objectContaining({ id: 'fixture-local' })]),
  )
})
