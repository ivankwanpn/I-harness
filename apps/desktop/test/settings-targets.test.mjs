import { mkdir, mkdtempDisposable, realpath, rename, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import * as local from '@ih-neo/local-session'
import { createDesktopHost } from '../src/host.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY || path.resolve(import.meta.dirname, '../../../.tmp/gateway')
const emptyWait = { revision: 0, idleMinutes: 10 }
const staleTarget = { code: 'SETTINGS_TARGET_CHANGED' }

async function fixture(mode = 'home') {
  const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-settings-targets-'))
  const root = await realpath(scratch.path)
  const home = path.join(root, 'state')
  const config = { home, desktopHome: path.join(root, 'desktop'), runtime }
  const env = process.env
  const fetch = vi.fn(() => {
    throw Error('Settings fixture must stay offline')
  })
  onTestFinished(async () => {
    process.env = env
    vi.unstubAllGlobals()
    await scratch.remove()
    expect(fetch).not.toHaveBeenCalled()
  })
  process.env = { IH_CONFIG_DIR: path.join(root, 'config'), IH_NEO_HOME: home, HOME: root, USERPROFILE: root }
  vi.stubGlobal('fetch', fetch)

  // Obtain the physical identity independently, without opening a conversation or a second desktop host.
  async function folder(name) {
    const directory = path.join(root, name)
    await mkdir(directory)
    return local.withResource(await local.localWorkspace(directory, config), (ws) => ({
      workspace: ws.workspace,
      directoryId: ws.directoryId,
      sessionScope: ws.sessionScope,
    }))
  }
  const current = mode === 'home' ? null : await folder('current')
  const run = vi.fn()
  const openLocalRunner = vi.fn(() => ({ shell: 'sh', run }))
  const events = []
  const host = await createDesktopHost(
    { ...config, openLocalRunner, ...(current ? { workspace: current.workspace } : { mode: 'home' }) },
    (event) => events.push(event),
  )
  onTestFinished(async () => {
    await host.close()
    if (current) {
      expect(openLocalRunner).toHaveBeenCalledExactlyOnceWith({
        workspace: current.workspace,
        directoryId: current.directoryId,
      })
    } else expect(openLocalRunner).not.toHaveBeenCalled()
    expect(run).not.toHaveBeenCalled()
    await expect(stat(path.join(home, 'sessions'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
  const { request } = host
  async function bind({ workspace, directoryId, sessionScope }, folderId) {
    const target = await request('settings/bind-folder', { workspace, directoryId, folderId })
    expect(target).toStrictEqual({ token: expect.stringMatching(/\S/), workspace, directoryId, sessionScope })
    return target.token
  }
  const scoped = (token, kind, params) => request('settings/for-folder', { token, kind, params })
  return { config, current, folder, request, bind, scoped, events, close: host.close }
}

it('persists a shared active subagent limit per workspace and rejects stale edits', async () => {
  const { bind, folder, scoped, events } = await fixture()
  const a = await folder('alpha'), b = await folder('beta')
  const get = token => scoped(token, 'settings/subagent-capacity')
  const save = (token, maxActiveSubagents) =>
    scoped(token, 'settings/save-subagent-capacity', { revision: 0, maxActiveSubagents })
  const token = await bind(a)
  const initial = { revision: 0, maxActiveSubagents: 8 }
  expect(await get(token)).toEqual(initial)
  for (const value of [0, -1, 1.5, '2', Number.MAX_SAFE_INTEGER + 1])
    await expect(save(token, value)).rejects.toMatchObject({ code: 'SUBAGENT_CAPACITY_INVALID' })
  const saved = { revision: 1, maxActiveSubagents: 3 }
  expect(await save(token, 3)).toEqual(saved)
  expect(events).toContainEqual(expect.objectContaining({
    type: 'subagent-capacity/changed', settingsWorkspace: a.sessionScope, ...saved,
  }))
  await expect(save(token, 9)).rejects.toMatchObject({ code: 'SUBAGENT_CAPACITY_CHANGED' })
  expect(await get(await bind(b))).toEqual(initial)
  expect(await get(await bind(a))).toEqual(saved)
})

it('persists prices and creates an empty project at home without inventing a workspace', async () => {
  const mount = vi.spyOn(local, 'localWorkspace')
  onTestFinished(() => mount.mockRestore())
  const { config, request, events } = await fixture()
  const initial = await request('bootstrap')
  expect(initial).toMatchObject({ mode: 'home', workspace: null })
  expect(await request('navigation/list')).toEqual({ projects: [], folders: [], revision: null })
  const before = await request('settings/prices')
  expect(before).toEqual({
    priceList: { revision: 0, catalog: [] },
    priceStamp: expect.stringMatching(/^[0-9a-f]{64}$/),
  })
  const catalog = [
    {
      profile: null,
      protocol: 'openai-responses',
      model: 'fixture-model',
      billing: 'api',
      rates: { currency: 'USD', input: 3, output: 8, cacheRead: 0.75, cacheWrite: 'input' },
    },
  ]
  const saved = await request('usage/save-prices', {
    revision: before.priceList.revision,
    priceStamp: before.priceStamp,
    catalog,
  })
  expect(saved).toEqual({ revision: 1, catalog })
  await expect(
    request('usage/save-prices', { revision: saved.revision, priceStamp: before.priceStamp, catalog: [] }),
  ).rejects.toMatchObject({ code: 'PRICE_CATALOG_CHANGED' })
  await local.withResource(await local.openLocalSettings(config), async ({ prices }) => {
    expect(await prices.read()).toEqual(saved)
    expect(await request('settings/prices')).toEqual({ priceList: saved, priceStamp: prices.stamp(catalog) })
  })
  expect(events).toEqual([{ type: 'usage/prices-changed', revision: 1 }])

  const project = await request('settings/projects-edit', { action: 'create', name: 'Lab', revision: null })
  expect(project).toEqual({
    projects: [{ id: expect.stringMatching(/\S/), name: 'Lab' }],
    folders: [],
    revision: expect.any(String),
  })
  for (const kind of ['settings/register-folder', 'settings/bind-folder']) {
    await expect(request(kind), kind).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
    await expect(request(kind, { workspace: '.', directoryId: 'missing' }), kind).rejects.toMatchObject({
      code: 'WORKSPACE_CHANGED',
    })
  }
  await expect(request('settings/question-wait')).rejects.toMatchObject({ code: 'WORKSPACE_REQUIRED' })
  await expect(request('settings/for-folder', { kind: 'settings/question-wait' })).rejects.toMatchObject(
    staleTarget,
  )
  expect(await request('navigation/list')).toEqual(project)
  expect(await request('bootstrap')).toEqual(initial)
  expect(mount).not.toHaveBeenCalled()
})

it('switches between a bookmark and a temporary target without reusing a stale selection', async () => {
  const { request, folder, bind, scoped } = await fixture()
  const a = await folder('first')
  const b = await folder('second')
  const { workspace, directoryId, sessionScope } = a
  const registered = await request('settings/register-folder', { workspace, directoryId })
  expect(registered).toEqual({ folderId: sessionScope })
  expect(await request('navigation/resolve', registered)).toEqual({
    id: sessionScope,
    path: workspace,
    directoryId,
  })
  const navigation = await request('navigation/list')
  expect(navigation.folders).toEqual([{ id: sessionScope, path: workspace, directoryId, project: null }])
  await expect(scoped(sessionScope, 'settings/question-wait')).rejects.toMatchObject(staleTarget)
  await expect(
    request('settings/bind-folder', { workspace: b.workspace, directoryId: b.directoryId, ...registered }),
  ).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })

  const first = await bind(a, registered.folderId)
  const read = (token) => scoped(token, 'settings/question-wait')
  const save = (token, idleMinutes) =>
    scoped(token, 'settings/save-question-wait', { revision: 0, idleMinutes })
  expect(await read(first)).toEqual(emptyWait)
  expect(await save(first, 30)).toEqual({ revision: 1, idleMinutes: 30 })
  expect(await read(first)).toEqual({ revision: 1, idleMinutes: 30 })

  const second = await bind(b)
  expect(second).not.toBe(first)
  await expect(read(first)).rejects.toMatchObject(staleTarget)
  await expect(save(first, 60)).rejects.toMatchObject(staleTarget)
  expect(await request('settings/unbind', { token: first })).toBe(false)
  expect(await read(second)).toEqual(emptyWait)
  expect(await save(second, 5)).toEqual({ revision: 1, idleMinutes: 5 })
  expect(await request('settings/unbind', { token: second })).toBe(true)
  await expect(read(second)).rejects.toMatchObject(staleTarget)

  const again = await bind(a, registered.folderId)
  expect(again).not.toBe(first)
  await expect(read(first)).rejects.toMatchObject(staleTarget)
  expect(await read(again)).toEqual({ revision: 1, idleMinutes: 30 })
  expect(await read(await bind(b))).toEqual({ revision: 1, idleMinutes: 5 })
  expect(await request('navigation/list')).toEqual(navigation)
  expect(await request('bootstrap')).toMatchObject({ mode: 'home', workspace: null })
})

it('stops using a registered target as soon as its bookmark is forgotten', async () => {
  const { request, folder, bind, scoped } = await fixture()
  const target = await folder('bookmark')
  const { workspace, directoryId } = target
  const { folderId } = await request('settings/register-folder', { workspace, directoryId })
  const token = await bind(target, folderId)
  expect(await scoped(token, 'settings/question-wait')).toEqual(emptyWait)
  const { revision } = await request('navigation/list')
  await request('settings/projects-edit', { action: 'forget', folderId, revision })
  await expect(
    scoped(token, 'settings/save-question-wait', { revision: 0, idleMinutes: 1 }),
  ).rejects.toMatchObject({ code: 'WORKSPACE_UNKNOWN' })
  expect((await request('navigation/list')).folders).toEqual([])
  expect(await scoped(await bind(target), 'settings/question-wait')).toEqual(emptyWait)
})

it('rejects reads, writes and a repeat selection after replacement at the same path', async () => {
  const { request, folder, bind, scoped } = await fixture()
  const original = await folder('chosen')
  const { workspace, directoryId } = original
  const token = await bind(original)
  expect(await scoped(token, 'settings/question-wait')).toEqual(emptyWait)
  await rename(workspace, workspace + '-moved')
  const replacement = await folder('chosen')
  expect(replacement.workspace).toBe(workspace)
  expect(replacement.directoryId).not.toBe(directoryId)
  const changed = { code: 'WORKSPACE_CHANGED' }
  await expect(scoped(token, 'settings/question-wait')).rejects.toMatchObject(changed)
  await expect(
    scoped(token, 'settings/save-question-wait', { revision: 0, idleMinutes: 1 }),
  ).rejects.toMatchObject(changed)
  for (const kind of ['settings/bind-folder', 'settings/register-folder'])
    await expect(request(kind, { workspace, directoryId }), kind).rejects.toMatchObject(changed)
  expect(await scoped(await bind(replacement), 'settings/question-wait')).toEqual(emptyWait)
  expect((await request('navigation/list')).folders).toEqual([])
})

it.each(['home', 'workspace'])('%s rejects execution through folder settings', async (mode) => {
  const { current, request, folder, bind, scoped, events } = await fixture(mode)
  const initial = await request('bootstrap')
  if (current) {
    expect(initial).toMatchObject({ ...current, fullAccessAvailable: true })
    expect(await request('settings/reviewer')).toMatchObject({ fullAccess: true })
  } else expect(initial).toMatchObject({ mode: 'home', workspace: null })

  const other = await folder('other')
  const token = await bind(other)
  expect(await scoped(token, 'settings/reviewer')).toMatchObject({ fullAccess: false })
  const params = {
    sessionId: 'fixture',
    mode: 'read',
    text: 'Fixture',
    inputId: 'one',
    policy: 'full-access',
  }
  for (const kind of [
    'create',
    'open',
    'submit',
    'mode',
    'commands/start',
    'terminal/start',
    'model-work/start',
    'model-work/compact',
    'commands/approve-plugin',
    'approval/native-full',
    'approval/change',
    'approval/decide',
    'services/start',
    'services/call',
    'automations/create',
    'question/wake',
    'settings/register-folder',
    'settings/bind-folder',
    'settings/for-folder',
  ]) {
    await expect(scoped(token, kind, params), kind).rejects.toMatchObject({ code: 'UNKNOWN_DESKTOP_REQUEST' })
  }
  expect(await scoped(token, 'automations/list')).toEqual([])
  const saved = await scoped(token, 'settings/save-question-wait', { revision: 0, idleMinutes: 60 })
  expect(saved).toEqual({ revision: 1, idleMinutes: 60 })
  expect(await scoped(token, 'settings/question-wait')).toEqual(saved)
  if (current) expect(await request('settings/question-wait')).toEqual(emptyWait)
  else await expect(request('settings/question-wait')).rejects.toMatchObject({ code: 'WORKSPACE_REQUIRED' })
  expect(await request('bootstrap')).toEqual(initial)
  expect(events).toEqual([
    { type: 'question-wait/changed', settingsTarget: token, settingsWorkspace: other.sessionScope },
  ])
})

it.each(['home', 'workspace'])('%s can manage a due reminder without dispatching it', async (mode) => {
  const { config, folder, bind, scoped, events, close } = await fixture(mode)
  const target = await folder('reminders')
  // Seed only the schedule store. No dispatcher or conversation is needed for the fixture.
  const reminder = await local.withResource(await local.localWorkspace(target.workspace, config), (ws) =>
    ws.automations.create(
      {
        id: 'due',
        scope: { sessionId: 'fixture' },
        timing: { kind: 'once', dueAt: '2000-01-01T00:00:00.000Z' },
        input: { kind: 'reminder', text: 'Synthetic reminder' },
      },
      { birth: 'fixture' },
    ),
  )
  const token = await bind(target)
  expect(await scoped(token, 'automations/list')).toEqual([reminder])
  const change = (action, version) => scoped(token, 'automations/change', { action, id: 'due', version })
  const paused = await change('pause', reminder.state.version)
  expect(paused.state).toMatchObject({ status: 'paused', delivery: null })
  const resumed = await change('resume', paused.state.version)
  expect(resumed.state).toMatchObject({ status: 'active', delivery: null, nextSlot: reminder.state.nextSlot })
  await close()
  await local.withResource(await local.localWorkspace(target.workspace, config), async (ws) => {
    expect(await ws.automations.list()).toEqual([resumed])
  })
  const changed = {
    type: 'automations/changed',
    settingsTarget: token,
    settingsWorkspace: target.sessionScope,
  }
  expect(events).toEqual([changed, changed])
})

it('reconciles a resumed schedule on return without dispatching it from the settings host', async () => {
  const { config, folder, bind, scoped } = await fixture('workspace')
  const target = await folder('visited')
  const token = await bind(target)
  const reminder = await local.withResource(await local.localWorkspace(target.workspace, config), (ws) =>
    ws.automations.create(
      {
        id: 'once',
        scope: { sessionId: 'fixture' },
        timing: { kind: 'once', dueAt: '2000-01-01T00:00:00.000Z' },
        input: { kind: 'reminder', text: 'Just one reminder' },
      },
      { birth: 'fixture' },
    ),
  )
  const change = (action, version) => scoped(token, 'automations/change', { action, id: 'once', version })
  const paused = await change('pause', reminder.state.version)
  const delivered = []
  const other = await createDesktopHost({ ...config, workspace: target.workspace, deferred: true }, (e) => {
    if (e.reminder) delivered.push(e.reminder.text)
  })
  await local.withResource(other, async (host) => {
    await host.request('workspace/activated')
    await change('resume', paused.state.version)
    expect((await scoped(token, 'automations/list'))[0].state.delivery).toBeNull()
    expect(delivered).toEqual([])
    await host.request('workspace/activated')
    await vi.waitFor(() => expect(delivered).toEqual(['Just one reminder']), { timeout: 5000 })
    await host.request('workspace/activated')
    expect((await scoped(token, 'automations/list'))[0].state.delivery.status).toBe('acknowledged')
    expect(delivered).toHaveLength(1)
  })
}, 12000)
