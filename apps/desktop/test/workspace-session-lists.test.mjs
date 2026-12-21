import { expect, it, onTestFinished, vi } from 'vitest'
import { mkdir, mkdtempDisposable, rename, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { localWorkspace, openLocalSettings, withResource } from '@ih-neo/local-session'
import { workspaceSessionLists } from '../src/conversation-search.mjs'
import { projectCatalog, projectNavigation, projectSettings } from '../src/project-navigation.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY

it('rejects caller-supplied folders, mismatched resolutions and late lookups after close', async () => {
  const folder = { id: 'saved', path: path.join(tmpdir(), 'neo-saved'), directoryId: 'original' }
  const late = Promise.withResolvers()
  const resolve = vi
    .fn()
    .mockResolvedValueOnce(folder)
    .mockResolvedValueOnce({ ...folder, path: '.' })
    .mockReturnValueOnce(late.promise)
  const lists = workspaceSessionLists({}, resolve)
  await expect(lists.list(folder)).rejects.toMatchObject({ code: 'WORKSPACE_UNKNOWN' })
  expect(resolve).not.toHaveBeenCalled()
  await expect(lists.list('other')).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
  await expect(lists.list(folder.id)).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' })
  const pending = lists.list(folder.id)
  await lists.close()
  late.resolve(folder)
  await expect(pending).rejects.toMatchObject({ code: 'HOST_CLOSED' })
  await expect(lists.list(folder.id)).rejects.toMatchObject({ code: 'HOST_CLOSED' })
  expect(resolve).toHaveBeenCalledTimes(3)
})

it.skipIf(!runtime)(
  'reuses a read-only worker across related requests, revalidates each folder and releases the worker on idle or close',
  async () => {
    const scratch = await mkdtempDisposable(path.join(tmpdir(), 'neo-workspace-lists-'))
    onTestFinished(() => scratch.remove())
    const config = { runtime, home: path.join(scratch.path, 'state') }
    const desktopHome = path.join(scratch.path, 'desktop')
    const local = await openLocalSettings(config)
    onTestFinished(() => local.close())
    const storage = local.storage
    const catalog = projectCatalog(storage, desktopHome, local.storageId)
    async function register(name, title) {
      const folder = path.join(scratch.path, name)
      await mkdir(folder)
      return withResource(await localWorkspace(folder, config), async (ws) => {
        await projectNavigation(storage, desktopHome, ws).list()
        if (title) {
          await withResource(await ws.location('same').writer(false), () => {})
          await ws.titles.rename('same', (await ws.titles.read('same')).current, title)
        }
        return { id: ws.sessionScope, path: ws.workspace, root: ws.root, sessions: await ws.list() }
      })
    }
    const a = await register('one', 'First')
    const b = await register('two', 'Second')
    const empty = await register('empty')
    const invalid = path.join(a.root, 'broken', 'session.v' + storage.COMMIT_LOG_GENERATION + '.jsonl')
    await mkdir(invalid, { recursive: true })
    const before = await catalog.list()
    const events = []
    function observe(worker) {
      events.push('start')
      worker.once('exit', () => events.push('exit'))
    }
    process.on('worker', observe)
    onTestFinished(() => process.off('worker', observe))
    const resolve = vi.fn(catalog.resolve)
    const lists = workspaceSessionLists(config, resolve)
    onTestFinished(() => lists.close())
    await expect(lists.list(a.path)).rejects.toMatchObject({ code: 'WORKSPACE_UNKNOWN' })
    expect(events).toEqual([])
    const rows = await Promise.all([lists.list(a.id), lists.list(b.id), lists.list(empty.id)])
    expect(rows).toEqual([
      { sessions: a.sessions, unavailable: 1 },
      { sessions: b.sessions, unavailable: 0 },
      { sessions: [], unavailable: 0 },
    ])
    expect(rows.map((row) => row.sessions[0]?.title)).toEqual(['First', 'Second', undefined])

    // Keep one identity correct at a time, then replace a registered directory at its original path.
    const saved = await catalog.resolve(b.id)
    resolve
      .mockResolvedValueOnce({ ...saved, directoryId: (await catalog.resolve(empty.id)).directoryId })
      .mockResolvedValueOnce({ ...saved, id: empty.id })
    await rename(a.path, a.path + '-original')
    await mkdir(a.path)
    await Promise.all([
      expect(lists.list(b.id)).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' }),
      expect(lists.list(empty.id)).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' }),
      expect(lists.list(a.id)).rejects.toMatchObject({ code: 'WORKSPACE_CHANGED' }),
      expect(lists.list(b.id)).resolves.toEqual(rows[1]),
    ])
    // Resolving a new request, including a replacement at a known path,
    // must not require another cold start or reuse stale directory contents.
    expect(events).toEqual(['start'])
    await vi.waitFor(() => expect(events).toEqual(['start', 'exit']), { timeout: 4000 })
    expect(await lists.list(b.id)).toEqual(rows[1])
    expect(events).toEqual(['start', 'exit', 'start'])
    await expect(stat(empty.root)).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await catalog.list()).toEqual(before)

    await projectSettings(storage, desktopHome, local.storageId).edit({
      action: 'forget',
      folderId: b.id,
      revision: before.revision,
    })
    await expect(lists.list(b.id)).rejects.toMatchObject({ code: 'WORKSPACE_UNKNOWN' })
    await lists.close()
    expect(events).toEqual(['start', 'exit', 'start', 'exit'])
    await expect(lists.list(a.id)).rejects.toMatchObject({ code: 'HOST_CLOSED' })
  },
  15000,
)
