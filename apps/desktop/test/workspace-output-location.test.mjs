import { mkdir, mkdtempDisposable, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { createDesktopHost } from '../src/host.mjs'
import { publicFailure } from '../src/records.mjs'
import { translatedFailure } from '../src/display-bridge.mjs'
import { setLanguage } from '../src/ui-language.mjs'

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it('limits a nested output location to the affected tool, rejects the state root itself, and accepts a narrower project', async () => {
  const base = await mkdtempDisposable(path.join(await realpath(tmpdir()), 'neo-output-location-'))
  onTestFinished(() => base.remove())
  const home = path.join(base.path, 'state')
  const project = path.join(base.path, 'project')
  const settings = path.join(base.path, 'settings')
  await mkdir(project)
  await mkdir(settings)
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('IH_NEO_HOME', home)
  vi.stubGlobal('localStorage', { setItem: vi.fn() })
  const open = (workspace) => createDesktopHost({ workspace, managedCommands: false }, vi.fn())
  const broad = await open(base.path)
  try {
    const {sessionId} = await broad.request('create', {mode:'workspace'})
    expect(await broad.request('open',{sessionId})).toMatchObject({
      workspaceEdits: true, managedCommandIssue:'COMMAND_OUTPUT_LOCATION_INVALID',
    })
  } finally {
    await broad.close()
  }
  const failure = await open(home).then(async (host) => {
    await host.close()
    throw Error('The desktop host accepted a nested state directory')
  }, publicFailure)
  expect(failure.code).toBe('COMMAND_OUTPUT_LOCATION_INVALID')
  expect(failure.message).not.toContain(base.path)
  for (const [language, action, location] of [
    ['en', 'Open workspace', 'outside the workspace'],
    ['zh-Hans', '打开工作区', '工作区外'],
    ['zh-Hant', '開啟工作區', '工作區外'],
  ]) {
    setLanguage(language)
    const message = translatedFailure(`${failure.code} · ${failure.message}`)
    expect(message).toContain(action)
    expect(message).toContain(location)
    expect(message).toContain('IH_NEO_HOME')
  }
  const host = await open(project)
  const {sessionId} = await host.request('create', {mode:'workspace'})
  expect(await host.request('open',{sessionId})).not.toHaveProperty('managedCommandIssue')
  await host.close()
})
