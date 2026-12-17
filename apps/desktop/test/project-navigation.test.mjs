import { expect, it, onTestFinished, vi } from 'vitest'
import { mkdir, mkdtemp, mkdtempDisposable, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { localWorkspace, openLocalSettings, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../src/host.mjs'
import { projectCatalog, projectNavigation, projectSettings } from '../src/project-navigation.mjs'
import { bindPreferences, preferenceKey } from '../src/workspace-preferences.mjs'

const runtime = Object.freeze({
  load() {
    throw new Error('The legacy runtime must not be called')
  },
})

async function settingsFixture() {
  const scratch = await mkdtempDisposable(
    path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-projects-'),
  )
  onTestFinished(() => scratch.remove())
  const desktopHome = path.join(scratch.path, 'desktop')
  const home = path.join(scratch.path, 'state')
  const local = await openLocalSettings({ home, runtime })
  onTestFinished(() => local.close())
  const storage = local.storage
  const { storageId } = local
  return {
    home,
    desktopHome,
    catalog: projectCatalog(storage, desktopHome, storageId),
    settings: () => projectSettings(storage, desktopHome, storageId),
    staged: (id) => ({ id, path: path.join(scratch.path, id), directoryId: 'original-' + id, project: null }),
    navigation: (id, workspace = path.join(scratch.path, id)) =>
      projectNavigation(storage, desktopHome, {
        storageId,
        workspace,
        sessionScope: id,
        directoryId: 'original-' + id,
      }),
  }
}

function save(name, folderIds, primaryFolderId, revision, project = null) {
  return { action: 'save', project, name, folderIds, primaryFolderId, revision }
}

it.skipIf(!runtime)('saves ordered sources and a separate primary without opening folders', async () => {
  const { home, catalog, settings, navigation, staged } = await settingsFixture()
  const { edit } = settings()
  const start = Date.now()
  const empty = await edit(save(' Draft ', [], null, null))
  const [{ id: project, updatedAt }] = empty.projects
  expect(updatedAt).toBeGreaterThanOrEqual(start)
  expect(updatedAt).toBeLessThanOrEqual(Date.now())
  expect(empty.projects).toEqual([
    { id: project, name: 'Draft', folderIds: [], primaryFolderId: null, updatedAt },
  ])
  expect(empty.folders).toEqual([])

  const registered = await navigation('a').list()
  const file = path.join(staged('a').path, 'source.txt')
  await mkdir(staged('a').path)
  await writeFile(file, 'keep')
  const named = await edit({ action: 'label', folderId: 'a', name: 'Local', revision: registered.revision })
  const command = save(' Joined ', ['c', 'a', 'b'], 'a', named.revision, project)
  const grants = [staged('b'), staged('c')]
  const pending = edit(command, grants)
  command.folderIds.reverse()
  grants[0].path = staged('other').path
  grants.pop()
  const joined = await pending
  expect(joined.projects).toEqual([
    {
      id: project,
      name: 'Joined',
      folderIds: ['c', 'a', 'b'],
      primaryFolderId: 'a',
      memberships: ['c', 'a', 'b'].map((id) => [id, expect.stringMatching(/^[a-f\d-]{36}$/)]),
      updatedAt: expect.any(Number),
    },
  ])
  expect(joined.folders).toHaveLength(3)
  expect(joined.folders).toContainEqual({ ...named.folders[0], project })
  for (const id of ['b', 'c']) {
    const source = staged(id)
    expect(joined.folders).toContainEqual({ ...source, project })
    expect(await catalog.resolve(id)).toEqual({ id, path: source.path, directoryId: source.directoryId })
    await expect(stat(source.path)).rejects.toMatchObject({ code: 'ENOENT' })
  }
  const reordered = await edit(save('Edited', ['b', 'c'], 'c', joined.revision, project))
  expect(reordered.projects[0]).toMatchObject({ id: project, folderIds: ['b', 'c'], primaryFolderId: 'c' })
  expect(reordered.folders.map((f) => f.id)).toEqual(['c', 'b'])
  await expect(catalog.resolve('a')).rejects.toMatchObject({ code: 'WORKSPACE_UNKNOWN' })
  const cleared = await edit(save('Edited', [], null, reordered.revision, project))
  expect(cleared.projects[0]).toMatchObject({ id: project, folderIds: [], primaryFolderId: null })
  expect(cleared.folders).toEqual([])
  expect(await catalog.list()).toEqual(cleared)
  expect(await readFile(file, 'utf8')).toBe('keep')
  await expect(stat(home)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.skipIf(!runtime)(
  'updates a pinned single-folder entry in place even if its only source is replaced',
  async () => {
    const { settings, navigation, staged, catalog } = await settingsFixture()
    const existing = await navigation('a').list()
    const pin = await settings().edit({
      action: 'pin-folder',
      folderId: 'a',
      pinned: true,
      revision: existing.revision,
    })
    const command = save('Renamed', ['b'], 'b', pin.revision, 'single:a')
    const saved = await settings().edit(command, [staged('b')])
    expect(saved.projects).toMatchObject([
      { name: 'Renamed', folderIds: ['b'], primaryFolderId: 'b', pinned: true },
    ])
    expect(saved.folders).toEqual([{ ...staged('b'), project: saved.projects[0].id }])
    await expect(catalog.resolve('a')).rejects.toMatchObject({ code: 'WORKSPACE_UNKNOWN' })
    await expect(settings().edit({ ...command, revision: saved.revision })).rejects.toMatchObject({
      code: 'INVALID_PROJECT',
    })
    expect(await catalog.list()).toEqual(saved)
  },
)

it.skipIf(!runtime)('commits only the winning project and its bookmarks across windows', async () => {
  const { settings, catalog, staged } = await settingsFixture()
  const results = await Promise.allSettled(
    ['a', 'b'].map((id) => settings().edit(save(id, [id], id, null), [staged(id)])),
  )
  const saved = await catalog.list()
  expect(results).toEqual(
    expect.arrayContaining([
      { status: 'fulfilled', value: saved },
      { status: 'rejected', reason: expect.objectContaining({ code: 'NAVIGATION_CHANGED' }) },
    ]),
  )
  expect(saved.projects).toHaveLength(1)
  const [{ id: project, name }] = saved.projects
  expect(saved.projects[0]).toMatchObject({ folderIds: [name], primaryFolderId: name })
  expect(saved.folders).toEqual([{ ...staged(name), project }])
  const pinned = await settings().edit({ action: 'pin', project, pinned: true, revision: saved.revision })
  const stale = save('Stale', ['extra'], 'extra', saved.revision, project)
  await expect(settings().edit(stale, [staged('extra')])).rejects.toMatchObject({
    code: 'NAVIGATION_CHANGED',
  })
  expect(await catalog.list()).toEqual(pinned)
})

it.skipIf(!runtime)('rejects invalid sources and conflicting ownership without a partial save', async () => {
  const { settings, catalog, staged, navigation } = await settingsFixture()
  const { edit } = settings()
  const worker = navigation('a')
  const registered = await worker.list()
  const first = await edit(save('First', ['a'], 'a', registered.revision))
  const project = first.projects[0].id
  const saved = await edit(save('Other', ['b'], 'b', first.revision), [staged('b')])
  const { revision } = saved
  const command = save('Changed', ['a'], 'a', revision, project)
  const extra = staged('c')
  for (const invalid of [
    { project: 'missing' },
    { folderIds: 'a' },
    { folderIds: ['a', 'a'] },
    { folderIds: ['a', ''] },
    { folderIds: ['a', 1] },
    { folderIds: ['a', extra] },
    { folderIds: [] },
    { primaryFolderId: null },
    { primaryFolderId: 'b' },
    { path: extra.path },
    { stagedFolders: [extra] },
    { pinned: true },
  ])
    await expect(edit({ ...command, ...invalid })).rejects.toMatchObject({ code: 'INVALID_PROJECT' })
  await expect(edit({ ...command, name: '  ' })).rejects.toMatchObject({ code: 'INVALID_PROJECT_NAME' })
  for (const id of ['c', extra.path])
    await expect(edit({ ...command, folderIds: ['a', id] })).rejects.toMatchObject({
      code: 'WORKSPACE_UNKNOWN',
    })
  const add = save('Changed', ['c', 'a'], 'c', revision, project)
  for (const grants of [
    null,
    [null],
    [extra, extra],
    [extra, staged('unused')],
    [{ ...extra, directoryId: '' }],
    [{ ...extra, path: 'relative' }],
    [{ ...extra, project }],
    [{ ...extra, pinned: true }],
  ])
    await expect(edit(add, grants)).rejects.toMatchObject({ code: 'INVALID_PROJECT' })
  for (const conflict of [{ directoryId: 'different' }, { path: extra.path }])
    await expect(edit(command, [{ ...staged('a'), ...conflict }])).rejects.toMatchObject({
      code: 'WORKSPACE_CHANGED',
    })
  for (const target of [project, null]) {
    const conflict = save('Conflict', ['c', 'b'], 'c', revision, target)
    await expect(edit(conflict, [extra, staged('b')])).rejects.toMatchObject({ code: 'INVALID_PROJECT' })
  }
  await expect(edit(save('Other', ['c', 'missing'], 'c', revision, project), [extra])).rejects.toMatchObject({
    code: 'WORKSPACE_UNKNOWN',
  })
  for (const action of [
    command,
    { action: 'pin', project, pinned: true, revision },
    { action: 'pin-folder', folderId: 'a', pinned: true, revision },
  ])
    await expect(worker.edit(action)).rejects.toMatchObject({ code: 'INVALID_PROJECT' })
  expect(await catalog.list()).toEqual(saved)
})

it.skipIf(!runtime)('preserves legacy projects and pins projects and ungrouped folders', async () => {
  const { settings, catalog, navigation, staged } = await settingsFixture()
  const { edit } = settings()
  const worker = navigation('a')
  const initial = await worker.list()
  const legacy = await worker.edit({ action: 'create', name: 'Legacy', revision: initial.revision })
  const project = legacy.projects[0].id
  expect(legacy.projects).toEqual([{ id: project, name: 'Legacy' }])
  expect(await catalog.list()).toEqual(legacy)
  const saved = await navigation('b').list()
  const pin = { action: 'pin', project, pinned: true, revision: saved.revision }
  const folder = { action: 'pin-folder', folderId: 'b', pinned: true, revision: saved.revision }
  for (const invalid of [
    { ...pin, project: 'missing' },
    { ...pin, pinned: 1 },
    { ...folder, pinned: 'true' },
    { ...folder, folderId: 'a' },
    { ...folder, path: staged('b').path },
  ])
    await expect(edit(invalid)).rejects.toMatchObject({ code: 'INVALID_PROJECT' })
  await expect(edit({ ...folder, folderId: 'missing' })).rejects.toMatchObject({ code: 'WORKSPACE_UNKNOWN' })
  await expect(edit(pin, [staged('b')])).rejects.toMatchObject({ code: 'INVALID_PROJECT' })
  const pinned = await edit(pin)
  expect(pinned.projects).toEqual([{ ...legacy.projects[0], pinned: true }])
  await expect(edit(folder)).rejects.toMatchObject({ code: 'NAVIGATION_CHANGED' })
  const both = await edit({ ...folder, revision: pinned.revision })
  expect(both.folders).toEqual([saved.folders[0], { ...saved.folders[1], pinned: true }])
  await expect(edit({ ...pin, pinned: false })).rejects.toMatchObject({ code: 'NAVIGATION_CHANGED' })
  const converted = await edit(save('Ordered', ['b', 'a'], 'a', both.revision, project), [staged('b')])
  expect(converted.projects[0]).toMatchObject({ id: project, pinned: true, folderIds: ['b', 'a'] })
  const unpinned = await edit({ ...pin, pinned: false, revision: converted.revision })
  expect(unpinned.projects[0]).toMatchObject({ pinned: false, folderIds: ['b', 'a'], primaryFolderId: 'a' })
  const removed = await edit({ action: 'remove', project, revision: unpinned.revision })
  expect(removed.projects).toEqual([])
  expect(removed.folders).toEqual([staged('a'), { ...staged('b'), pinned: true }])
  const cleared = await edit({ ...folder, pinned: false, revision: removed.revision })
  expect(cleared.folders[1].pinned).toBe(false)
  expect(await worker.list()).toEqual(cleared)
})

it.skipIf(!runtime)('repairs ordered membership and primary after legacy moves and forgets', async () => {
  const { settings, catalog, navigation, staged } = await settingsFixture()
  const { edit } = settings()
  const worker = navigation('a')
  const initial = await worker.list()
  const first = await edit(save('First', ['c', 'b', 'a'], 'b', initial.revision), [staged('b'), staged('c')])
  const project = first.projects[0].id
  const second = await edit(save('Second', [], null, first.revision))
  const other = second.projects[1].id
  const pinned = await edit({ action: 'pin', project, pinned: true, revision: second.revision })
  const moved = await edit({ action: 'assign', folderId: 'b', project: other, revision: pinned.revision })
  expect(moved.projects[0]).toMatchObject({ pinned: true, folderIds: ['c', 'a'], primaryFolderId: 'c' })
  expect(moved.projects[1]).toMatchObject({ folderIds: ['b'], primaryFolderId: 'b' })
  const joined = await worker.edit({ action: 'assign', project: other, revision: moved.revision })
  expect(joined.projects[0]).toMatchObject({ folderIds: ['c'], primaryFolderId: 'c' })
  expect(joined.projects[1]).toMatchObject({ folderIds: ['b', 'a'], primaryFolderId: 'b' })
  const renamed = await edit({ action: 'rename', project, name: 'New', revision: joined.revision })
  const detached = await edit({ action: 'assign', folderId: 'c', project: null, revision: renamed.revision })
  expect(detached.projects[0]).toMatchObject({
    name: 'New',
    pinned: true,
    folderIds: [],
    primaryFolderId: null,
  })
  expect(detached.folders).toContainEqual(staged('c'))
  const forgotten = await edit({ action: 'forget', folderId: 'b', revision: detached.revision })
  expect(forgotten.projects[1]).toMatchObject({ folderIds: ['a'], primaryFolderId: 'a' })
  await expect(catalog.resolve('b')).rejects.toMatchObject({ code: 'WORKSPACE_UNKNOWN' })
  const created = await worker.edit({ action: 'create', name: 'Third', revision: forgotten.revision })
  expect(created.projects[1]).toMatchObject({ folderIds: [], primaryFolderId: null })
  expect(created.folders).toContainEqual({ ...staged('a'), project: created.projects[2].id })
  expect(await catalog.list()).toEqual(created)
})

it.skipIf(!runtime)('accepts only one first project edit from two windows without a workspace', async () => {
  const { catalog, settings, home } = await settingsFixture()
  const first = settings()
  const second = settings()
  expect(Object.keys(first)).toEqual(['edit'])
  const empty = await catalog.list()
  expect(empty).toEqual({ projects: [], folders: [], revision: null })
  const create = { action: 'create', revision: empty.revision }
  await expect(first.edit({ ...create, name: '  ' })).rejects.toMatchObject({ code: 'INVALID_PROJECT_NAME' })
  expect(await catalog.list()).toEqual(empty)

  const results = await Promise.allSettled([
    first.edit({ ...create, name: ' One ' }),
    second.edit({ ...create, name: ' Two ' }),
  ])
  const saved = await catalog.list()
  expect(results).toEqual(
    expect.arrayContaining([
      { status: 'fulfilled', value: saved },
      { status: 'rejected', reason: expect.objectContaining({ code: 'NAVIGATION_CHANGED' }) },
    ]),
  )
  expect(saved).toEqual({
    projects: [{ id: expect.any(String), name: expect.stringMatching(/^(One|Two)$/) }],
    folders: [],
    revision: expect.any(String),
  })
  const cleared = await second.edit({
    action: 'remove',
    project: saved.projects[0].id,
    revision: saved.revision,
  })
  expect(cleared).toEqual({ projects: [], folders: [], revision: expect.any(String) })
  await expect(first.edit({ ...create, name: 'Stale' })).rejects.toMatchObject({ code: 'NAVIGATION_CHANGED' })
  expect(await catalog.list()).toEqual(cleared)
  await expect(stat(home)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.skipIf(!runtime)('edits all saved folders through settings while workspace edits stay local', async () => {
  const { catalog, settings, navigation, home } = await settingsFixture()
  const a = navigation('a')
  const b = navigation('b')
  await a.list()
  await b.list()
  const registered = await navigation('c').list()
  const file = path.join(registered.folders[0].path, 'note.txt')
  await mkdir(registered.folders[0].path)
  await writeFile(file, 'keep')
  const original = await a.edit({ action: 'create', name: 'First', revision: registered.revision })
  const project = original.projects[0].id
  expect(original.folders.map((f) => f.project)).toEqual([project, null, null])
  const joined = await b.edit({ action: 'assign', folderId: 'c', project, revision: original.revision })
  expect(joined.folders.map((f) => f.project)).toEqual([project, project, null])
  await expect(a.edit({ action: 'remove', project, revision: joined.revision })).rejects.toMatchObject({
    code: 'INVALID_PROJECT',
  })

  const { edit } = settings()
  const created = await edit({ action: 'create', name: 'Second', revision: joined.revision })
  expect(created.folders).toEqual(joined.folders)
  const other = created.projects[1].id
  const renamed = await edit({ action: 'rename', project: other, name: ' New ', revision: created.revision })
  expect(renamed.projects).toEqual([...original.projects, { id: other, name: 'New' }])
  const assigned = await edit({ action: 'assign', folderId: 'c', project: other, revision: renamed.revision })
  const detached = await edit({ action: 'assign', folderId: 'a', project: null, revision: assigned.revision })
  expect(detached.folders.map((f) => f.project)).toEqual([null, project, other])
  const restored = await edit({ action: 'assign', folderId: 'a', project, revision: detached.revision })
  const stale = { action: 'remove', project, revision: detached.revision }
  const pending = edit(stale)
  stale.revision = restored.revision
  await expect(pending).rejects.toMatchObject({ code: 'NAVIGATION_CHANGED' })
  const removed = await edit({ action: 'remove', project, revision: restored.revision })
  expect(removed.projects).toEqual([{ id: other, name: 'New' }])
  expect(removed.folders).toEqual(
    registered.folders.map((f) => (f.id === 'c' ? { ...f, project: other } : f)),
  )
  expect(await a.list()).toEqual(removed)
  expect(await catalog.list()).toEqual(removed)
  expect(await readFile(file, 'utf8')).toBe('keep')
  for (const { id, path, directoryId } of registered.folders) {
    expect(await catalog.resolve(id)).toEqual({ id, path, directoryId })
    if (id !== 'a') await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  }
  await expect(stat(home)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.skipIf(!runtime)('labels a saved folder without opening it and clears only its display name', async () => {
  const { catalog, settings, navigation, home } = await settingsFixture()
  const a = navigation('a')
  await a.list()
  const registered = await navigation('b').list()
  const grouped = await a.edit({ action: 'create', name: 'Group', revision: registered.revision })
  const [folder, other] = grouped.folders
  const { id: folderId, path, directoryId } = folder
  const { edit } = settings()
  const label = { action: 'label', folderId, name: '  開發目錄  ', revision: grouped.revision }
  const named = await edit(label)
  expect(named.projects).toEqual(grouped.projects)
  expect(named.folders).toEqual([{ ...folder, name: '開發目錄' }, other])
  expect(await catalog.resolve(folderId)).toEqual({ id: folderId, path, directoryId })
  expect(await a.list()).toEqual(named)
  await expect(edit(label)).rejects.toMatchObject({ code: 'NAVIGATION_CHANGED' })
  await expect(edit({ action: 'forget', folderId, revision: grouped.revision })).rejects.toMatchObject({
    code: 'NAVIGATION_CHANGED',
  })
  const cleared = await edit({ ...label, name: '   ', revision: named.revision })
  expect(cleared.folders).toStrictEqual(grouped.folders)
  expect(await catalog.list()).toEqual(cleared)
  await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(home)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.skipIf(!runtime)('forgets only the bookmark until the same workspace is explicitly reopened', async () => {
  const { catalog, settings, navigation, home, desktopHome } = await settingsFixture()
  const workspace = path.join(path.dirname(home), 'work')
  const file = path.join(workspace, 'note.txt')
  await mkdir(workspace)
  await writeFile(file, 'keep')
  const open = () => createDesktopHost({ home, desktopHome, workspace, runtime }, () => {})
  const host = await open()
  onTestFinished(() => host.close())
  const { sessionId } = await host.request('create', { mode: 'read' })
  const initial = await host.request('navigation/list')
  const [folder] = initial.folders
  const folderId = folder.id
  const grouped = await host.request('navigation/edit', {
    action: 'create',
    name: 'Group',
    revision: initial.revision,
  })
  const { edit } = settings()
  await edit({ action: 'label', folderId, name: 'Work', revision: grouped.revision })
  // A different physical directory can have a bookmark at the very same path.
  const other = navigation('older', folder.path)
  const [saved, concurrent] = await Promise.all([other.list(), other.list()])
  expect(concurrent).toEqual(saved)
  const forgotten = await edit({ action: 'forget', folderId, revision: saved.revision })
  expect(forgotten.projects).toEqual(grouped.projects)
  expect(forgotten.folders).toEqual([saved.folders[1]])
  await expect(catalog.resolve(folderId)).rejects.toMatchObject({ code: 'WORKSPACE_UNKNOWN' })
  expect(await host.request('navigation/list')).toEqual(forgotten)
  await expect(
    host.request('navigation/edit', { action: 'assign', project: null, revision: forgotten.revision }),
  ).rejects.toMatchObject({ code: 'WORKSPACE_UNKNOWN' })
  expect(await host.request('navigation/list')).toEqual(forgotten)
  expect(await other.list()).toEqual(forgotten)
  expect(await catalog.list()).toEqual(forgotten)
  expect((await host.request('list')).map((s) => s.id)).toEqual([sessionId])
  expect(await readFile(file, 'utf8')).toBe('keep')

  const reopened = await open()
  onTestFinished(() => reopened.close())
  const restored = await reopened.request('navigation/list')
  expect(restored.folders).toStrictEqual([...forgotten.folders, folder])
  expect(await host.request('navigation/list')).toEqual(restored)
})

it.skipIf(!runtime)('rejects unknown IDs, paths and invalid names without changing the catalog', async () => {
  const { catalog, settings, navigation } = await settingsFixture()
  const { edit } = settings()
  const worker = navigation('saved')
  const registered = await worker.list()
  const saved = await edit({ action: 'create', name: 'Group', revision: registered.revision })
  const { revision } = saved
  const project = saved.projects[0].id
  const { id: folderId, path } = saved.folders[0]
  for (const command of [
    { action: 'create', name: 'New', folderId },
    { action: 'rename', project, name: 'New', path },
    { action: 'assign', project, folderId, path },
    { action: 'assign', project, folderId, directoryId: 'changed' },
    { action: 'assign', project },
    { action: 'assign', project: 'missing', folderId },
    { action: 'rename', project: 'missing', name: 'New' },
    { action: 'remove', project: 'missing' },
    { action: 'remove', project, folderId },
    { action: 'label', name: 'New' },
    { action: 'label', folderId },
    { action: 'label', folderId, name: 'New', path },
    { action: 'forget' },
    { action: 'forget', folderId, directoryId: 'changed' },
    { action: 'register', path },
  ])
    await expect(edit({ ...command, revision })).rejects.toMatchObject({ code: 'INVALID_PROJECT' })
  const label = { action: 'label', folderId, name: 'New', revision }
  const forget = { action: 'forget', folderId, revision }
  for (const command of [label, forget])
    await expect(worker.edit(command)).rejects.toMatchObject({ code: 'INVALID_PROJECT' })
  for (const command of [{ action: 'assign', project, revision }, label, forget])
    for (const id of [path, 'missing'])
      await expect(edit({ ...command, folderId: id })).rejects.toMatchObject({ code: 'WORKSPACE_UNKNOWN' })
  for (const name of ['one\ntwo', '字'.repeat(129), null]) {
    await expect(edit({ action: 'rename', project, name, revision })).rejects.toMatchObject({
      code: 'INVALID_PROJECT_NAME',
    })
    await expect(edit({ ...label, name })).rejects.toMatchObject({ code: 'INVALID_PROJECT_NAME' })
  }
  expect(await catalog.list()).toEqual(saved)
})

it.skipIf(!runtime)('reads one catalog partition without creating it or opening saved folders', async () => {
  const scratch = await mkdtempDisposable(
    path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-projects-'),
  )
  onTestFinished(() => scratch.remove())
  const desktopHome = path.join(scratch.path, 'desktop')
  const home = path.join(scratch.path, 'state')
  await withResource(await localWorkspace(scratch.path, { home, runtime }), async (ws) => {
    const storage = ws.storage
    const catalog = projectCatalog(storage, desktopHome, ws.storageId)
    const empty = { projects: [], folders: [], revision: null }
    expect(Object.keys(catalog).sort()).toEqual(['list', 'resolve'])
    expect(await catalog.list()).toEqual(empty)
    await expect(catalog.resolve(ws.sessionScope)).rejects.toMatchObject({ code: 'WORKSPACE_UNKNOWN' })
    await expect(stat(desktopHome)).rejects.toMatchObject({ code: 'ENOENT' })

    const offline = path.join(scratch.path, 'unavailable')
    const navigation = projectNavigation(storage, desktopHome, {
      storageId: ws.storageId,
      workspace: offline,
      sessionScope: 'saved',
      directoryId: 'original',
    })
    const { revision } = await navigation.list()
    const saved = await navigation.edit({ action: 'create', name: 'Saved', revision })
    expect(await catalog.list()).toEqual(saved)
    expect(await catalog.resolve('saved')).toEqual({ id: 'saved', path: offline, directoryId: 'original' })
    await expect(catalog.resolve(offline)).rejects.toMatchObject({ code: 'WORKSPACE_UNKNOWN' })
    await expect(stat(offline)).rejects.toMatchObject({ code: 'ENOENT' })

    const other = projectCatalog(storage, desktopHome, 'other')
    expect(await other.list()).toEqual(empty)
    await expect(other.resolve('saved')).rejects.toMatchObject({ code: 'WORKSPACE_UNKNOWN' })
    await expect(stat(path.join(desktopHome, 'navigation', 'other'))).rejects.toMatchObject({
      code: 'ENOENT',
    })
    expect(await navigation.list()).toEqual(saved)
  })
})

it('closes the read handle and reports incompatible navigation data', async () => {
  const close = vi.fn()
  const openCommitLog = vi.fn(async () => ({
    header: () => ({ kind: 'neo-project-navigation', version: 2 }),
    close,
  }))
  const catalog = projectCatalog({ openCommitLog }, 'desktop', 'partition')
  await expect(catalog.list()).rejects.toMatchObject({ code: 'NAVIGATION_FORMAT' })
  expect(openCommitLog).toHaveBeenCalledWith(
    expect.objectContaining({
      root: path.join('desktop', 'navigation', 'partition'),
      sessionId: 'local-projects',
    }),
    'read',
  )
  expect(close).toHaveBeenCalledTimes(1)
})

it.skipIf(!runtime)(
  'groups separate workspaces without changing either conversation, tool grant or home',
  async () => {
    const base = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-projects-'))
    const config = { home: path.join(base, 'state'), desktopHome: path.join(base, 'desktop'), runtime }
    const hosts = []
    const open = async (name, options = config) => {
      const workspace = path.join(base, name)
      await mkdir(workspace, { recursive: true })
      const host = await createDesktopHost({ ...options, workspace }, () => {})
      hosts.push(host)
      return host
    }
    try {
      const a = await open('repo-a'),
        b = await open('repo-b')
      await Promise.all([a.request('navigation/list'), b.request('navigation/list')])
      const state = await a.request('navigation/list')
      expect(state.folders).toHaveLength(2)
      const created = await a.request('navigation/edit', {
        action: 'create',
        name: '一個專案',
        revision: state.revision,
      })
      const project = created.projects[0].id
      await expect(
        b.request('navigation/edit', { action: 'assign', project, revision: state.revision }),
      ).rejects.toMatchObject({ code: 'NAVIGATION_CHANGED' })
      const assigned = await b.request('navigation/edit', {
        action: 'assign',
        project,
        revision: created.revision,
      })
      expect(assigned.folders.map((f) => f.project)).toEqual([project, project])
      const mine = await a.request('create', { mode: 'read' })
      expect((await a.request('list')).map((s) => s.id)).toEqual([mine.sessionId])
      expect(await b.request('list')).toEqual([])
      expect((await a.request('open', mine)).writable).toBe(false)
      await expect(a.request('navigation/resolve', { folderId: base })).rejects.toMatchObject({
        code: 'WORKSPACE_UNKNOWN',
      })
      const again = await open('repo-a')
      expect(await again.request('navigation/list')).toEqual(assigned)
      const separate = await open('repo-a', { ...config, home: path.join(base, 'another-state') })
      expect((await separate.request('navigation/list')).projects).toEqual([])
    } finally {
      await Promise.all(hosts.map((h) => h.close()))
    }
  },
)
it('restores path-only preferences solely for host-verified historical sessions and never imports drafts', () => {
  const data = new Map()
  const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) }
  const info = { workspace: 'work', sessionScope: 'original' }
  const legacyDraft = JSON.stringify(['neo-draft', 'work', 'main'])
  const legacyModel = JSON.stringify(['neo-model', 'work', 'main'])
  storage.setItem(legacyDraft, JSON.stringify({ text: 'an original draft' }))
  storage.setItem(legacyModel, JSON.stringify({ choice: { profile: 'p', model: 'm' } }))
  bindPreferences(storage, { ...info, sessionScope: 'other' }, [{ id: 'main' }])
  expect(storage.getItem(preferenceKey('other', 'draft', 'main'))).toBeNull()
  expect(storage.getItem(preferenceKey('other', 'model', 'main'))).toBeNull()
  bindPreferences(storage, info, [{ id: 'main', legacyLocation: true }])
  expect(storage.getItem(preferenceKey('original', 'draft', 'main'))).toBeNull()
  expect(storage.getItem(legacyDraft)).toBe(JSON.stringify({ text: 'an original draft' }))
  expect(JSON.parse(storage.getItem(preferenceKey('original', 'model', 'main')))).toEqual({
    choice: { profile: 'p', model: 'm' },
  })
  storage.setItem(preferenceKey('original', 'model', 'main'), JSON.stringify({ choice: { profile: 'kept', model: 'm' } }))
  bindPreferences(storage, info, [{ id: 'main', legacyLocation: true }])
  expect(JSON.parse(storage.getItem(preferenceKey('original', 'model', 'main'))).choice.profile).toBe('kept')
})
