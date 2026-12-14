import { mkdir, mkdtempDisposable, readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import { openLocalSettings, withResource } from '@ih-neo/local-session'
import {
  projectCatalog,
  projectNavigation,
  projectSettings,
} from '../apps/desktop/src/project-navigation.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
const main = { id: 'main', birth: 'a'.repeat(64) }
const replacement = { id: main.id, birth: 'b'.repeat(64) }
const other = { id: 'other', birth: 'c'.repeat(64) }
const select = (folderId, session = main) => ({ folderId, ...session })

async function fixture() {
  const temp = await mkdtempDisposable(
    path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-projects-'),
  )
  onTestFinished(() => temp.remove())
  const home = path.join(temp.path, 'state')
  const desktop = path.join(temp.path, 'desktop')
  const local = await openLocalSettings({ home, runtime })
  onTestFinished(() => local.close())
  const storage = await local.load('session-commit-log')
  const { storageId } = local
  const catalog = projectCatalog(storage, desktop, storageId)
  const { edit } = projectSettings(storage, desktop, storageId)
  const bookmark = (id) => ({
    id,
    path: path.join(temp.path, id),
    directoryId: 'original-' + id,
    project: null,
  })
  function worker(id) {
    const { path: workspace, directoryId } = bookmark(id)
    return projectNavigation(storage, desktop, { storageId, sessionScope: id, workspace, directoryId })
  }
  const save = (folderIds, revision) =>
    edit(
      { action: 'save', project: null, name: 'Same', folderIds, primaryFolderId: folderIds[0], revision },
      folderIds.map(bookmark),
    )
  const first = await save(['a', 'b'], null)
  await save(['c'], first.revision)
  const state = await worker('single').list()
  const archive = {
    action: 'archive',
    project: state.projects[0].id,
    folderIds: ['b', 'a'],
    sessions: [select('a')],
    archived: true,
    revision: state.revision,
  }
  async function records() {
    const options = { root: path.join(desktop, 'navigation', storageId), sessionId: 'local-projects' }
    return withResource(await storage.openCommitLog(options, 'read'), (log) => log.records().length)
  }
  return { home, catalog, edit, worker, state, archive, records }
}

it.skipIf(!runtime)('commits a batch once and distinguishes replacement logs by birth', async () => {
  const { edit, catalog, state, archive, records, home } = await fixture()
  const [a, b, c, single] = state.folders
  const count = await records()
  const sessions = [select('a'), select('a', other), select('b')]
  const pending = edit({ ...archive, sessions })
  sessions[0].birth = replacement.birth
  sessions.pop()
  archive.folderIds[0] = 'c'
  const saved = await pending
  expect(await records()).toBe(count + 1)
  expect(saved.projects).toEqual(state.projects)
  expect(saved.folders).toEqual([{ ...a, archived: [main, other] }, { ...b, archived: [main] }, c, single])
  expect(await catalog.list()).toEqual(saved)

  const target = { ...archive, folderIds: ['a', 'b'], revision: saved.revision }
  expect(await edit(target)).toEqual(saved)
  const restore = { ...target, archived: false }
  expect(await edit({ ...restore, sessions: [select('a', replacement)] })).toEqual(saved)
  const renewed = await edit({ ...target, sessions: [select('a', replacement)] })
  const restored = await edit({
    ...restore,
    sessions: [select('a'), select('b')],
    revision: renewed.revision,
  })
  expect(restored.folders).toEqual([
    { ...a, archived: [other, replacement] },
    { ...b, archived: [] },
    c,
    single,
  ])
  expect(await records()).toBe(count + 3)
  expect(await catalog.list()).toEqual(restored)
  for (const folder of state.folders)
    await expect(stat(folder.path)).rejects.toMatchObject({ code: 'ENOENT' })
  await expect(stat(home)).rejects.toMatchObject({ code: 'ENOENT' })
})

it.skipIf(!runtime)(
  'restores just one of three identical log identities in same-named projects',
  async () => {
    const { edit, state, archive, catalog } = await fixture()
    const [a, b, c, single] = state.folders
    const first = await edit({ ...archive, sessions: [select('a'), select('b')] })
    const second = await edit({
      ...archive,
      project: c.project,
      folderIds: [c.id],
      sessions: [select(c.id)],
      revision: first.revision,
    })
    const restored = await edit({ ...archive, archived: false, revision: second.revision })
    expect(restored.folders).toEqual([
      { ...a, archived: [] },
      { ...b, archived: [main] },
      { ...c, archived: [main] },
      single,
    ])
    expect(await catalog.list()).toEqual(restored)
  },
)

it.skipIf(!runtime)('supports an ungrouped folder and legacy project membership', async () => {
  const { edit, state, archive, worker, catalog } = await fixture()
  const single = { ...archive, project: null, folderIds: ['single'], sessions: [select('single')] }
  const saved = await edit(single)
  expect(saved.folders).toEqual([...state.folders.slice(0, 3), { ...state.folders[3], archived: [main] }])
  const legacy = await worker('single').edit({ action: 'create', name: 'Same', revision: saved.revision })
  const project = legacy.projects.at(-1).id
  expect(legacy.projects.at(-1)).toEqual({ id: project, name: 'Same' })
  await expect(edit({ ...single, revision: legacy.revision })).rejects.toMatchObject({
    code: 'INVALID_PROJECT',
  })
  const restored = await edit({ ...single, project, archived: false, revision: legacy.revision })
  expect(restored.folders.at(-1)).toEqual({ ...state.folders[3], project, archived: [] })
  const removed = await edit({ action: 'remove-project', project, revision: restored.revision })
  expect(removed.projects).toEqual(state.projects)
  expect(removed.folders).toEqual(state.folders.slice(0, 3))
  expect(await catalog.list()).toEqual(removed)
})

it.skipIf(!runtime)('rejects invalid membership and malformed or duplicate rows atomically', async () => {
  const { edit, catalog, state, archive, worker } = await fixture()
  const bad = { code: 'INVALID_PROJECT' }
  for (const change of [
    { project: 'missing' },
    { project: state.projects[1].id },
    { project: null, folderIds: ['a'] },
    { project: null, folderIds: ['a', 'single'], sessions: [select('single')] },
    { folderIds: ['a'] },
    { folderIds: ['a', 'c'] },
    { folderIds: ['a', 'b', 'single'] },
    { folderIds: ['a', 'b', 'a'] },
    { folderIds: 'a' },
    { sessions: [] },
    { sessions: select('a') },
    { archived: 1 },
    { path: 'other' },
  ])
    await expect(edit({ ...archive, ...change })).rejects.toMatchObject(bad)
  for (const row of [
    null,
    select('a'),
    select('a', replacement),
    select('c'),
    select('single'),
    select('missing'),
    { ...select('b'), title: 'extra' },
    { folderId: 'b', id: 'main' },
    ...['', ' ', '../other', '..', 'a\\b', 'a\0b', 1].map((id) => ({ ...select('b'), id })),
    ...[null, 'g'.repeat(64), 'a'.repeat(63), 'a'.repeat(65)].map((birth) => ({ ...select('b'), birth })),
  ])
    await expect(edit({ ...archive, sessions: [select('a'), row] })).rejects.toMatchObject(bad)
  await expect(edit(archive, [state.folders[3]])).rejects.toMatchObject(bad)
  await expect(worker('a').edit(archive)).rejects.toMatchObject(bad)
  expect(await catalog.list()).toEqual(state)
})

it.skipIf(!runtime)('rejects stale revisions even when the sources still match', async () => {
  const { archive, edit, catalog } = await fixture()
  const { project, revision } = archive
  const pinned = await edit({ action: 'pin', project, pinned: true, revision })
  for (const command of [archive, { action: 'remove-project', project, revision }])
    await expect(edit(command)).rejects.toMatchObject({ code: 'NAVIGATION_CHANGED' })
  expect(await catalog.list()).toEqual(pinned)
})

it.skipIf(!runtime)('removes only the chosen project and its bookmarks and preserves files', async () => {
  const { edit, state, archive, catalog, worker, records } = await fixture()
  const open = worker('a')
  await open.list()
  const [a, b, c, single] = state.folders
  const file = path.join(a.path, 'note.txt')
  await mkdir(a.path)
  await writeFile(file, 'keep')
  const saved = await edit(archive)
  const command = { action: 'remove-project', project: archive.project, revision: saved.revision }
  const bad = { code: 'INVALID_PROJECT' }
  for (const change of [{ project: null }, { project: 'missing' }, { folderIds: ['a'] }])
    await expect(edit({ ...command, ...change })).rejects.toMatchObject(bad)
  await expect(open.edit(command)).rejects.toMatchObject(bad)
  expect(await catalog.list()).toEqual(saved)
  const count = await records()
  const removed = await edit(command)
  expect(await records()).toBe(count + 1)
  expect(removed.projects).toEqual([state.projects[1]])
  expect(removed.folders).toEqual([c, single])
  expect(await open.list()).toEqual(removed)
  for (const folder of [a, b])
    await expect(catalog.resolve(folder.id)).rejects.toMatchObject({ code: 'WORKSPACE_UNKNOWN' })
  expect(await readFile(file, 'utf8')).toBe('keep')
  await expect(stat(b.path)).rejects.toMatchObject({ code: 'ENOENT' })

  const ungrouped = await edit({ action: 'remove', project: c.project, revision: removed.revision })
  expect(ungrouped.folders).toEqual([{ ...c, project: null }, single])
  const forgotten = await edit({ action: 'forget', folderId: single.id, revision: ungrouped.revision })
  expect(forgotten.folders).toEqual([{ ...c, project: null }])
})
