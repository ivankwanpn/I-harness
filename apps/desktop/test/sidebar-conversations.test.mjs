import { expect, it, onTestFinished } from 'vitest'
import { mkdir, mkdtempDisposable } from 'node:fs/promises'
import path from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../src/host.mjs'
import { projectNavigation } from '../src/project-navigation.mjs'

async function workspaces() {
  const scratch = await mkdtempDisposable(
    path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'sidebar-rows-'),
  )
  onTestFinished(() => scratch.remove())
  const home = path.join(scratch.path, 'home')
  const desktopHome = path.join(scratch.path, 'desktop')
  const sessionId = 'same'
  const workspaces = []
  for (const who of ['shop', 'mobile']) {
    const workspace = path.join(scratch.path, who, 'app')
    workspaces.push(workspace)
    await mkdir(workspace, { recursive: true })
    await withResource(await localWorkspace(workspace, { home }), async (ws) => {
      await projectNavigation(ws.storage, desktopHome, ws).list()
      const loc = ws.location(sessionId, { workspaceEdits: true })
      const model = {
        async generate(_req, emit) {
          emit('Answer for ' + who)
          return { type: 'end' }
        },
      }
      await withResource(await loc.writer(false), async (writer) =>
        withResource(await loc.execute(writer, model), async (run) => {
          await run.submit('start', 'Review ' + who)
          expect((await run.session.settled('start')).status).toBe('completed')
        }),
      )
    })
  }
  const host = await createDesktopHost({ workspace: workspaces[0], home, desktopHome }, () => {})
  onTestFinished(() => host.close())
  const request = (kind, params) => host.request(kind, params)
  const {
    folders: [local, remote],
    revision,
  } = await request('navigation/list')
  const list = async (folderId) => (await request('navigation/sessions', { folderId })).sessions[0]
  const { birth } = await list(remote.id)
  const target = { sessionId, folderId: remote.id, birth }
  return { request, local, remote, list, revision, target }
}

it('pins and renames a sibling without switching, lending its path or renaming a namesake', async () => {
  const { request, local, remote, list, revision, target } = await workspaces()
  const { birth, sessionId } = target
  const input = {
    action: 'pin-session',
    pinned: true,
    project: null,
    folderIds: [remote.id],
    sessions: [{ id: sessionId, birth, folderId: remote.id }],
    revision,
  }
  const open = await request('open', { sessionId })
  expect(open.birth).not.toBe(birth)
  const expected = await request('navigation/title', target)
  expect(expected.title).toContain('mobile')
  expect(expected).not.toHaveProperty('excerpt')
  await expect(request('navigation/rename', { ...target, expected, title: '手機版' })).resolves.toMatchObject(
    { title: '手機版' },
  )
  await expect(request('navigation/rename', { ...target, expected, title: '舊視窗' })).rejects.toThrow()
  await expect(request('navigation/title', { ...target, birth: open.birth })).rejects.toThrow()
  await expect(request('navigation/title', { ...target, folderId: 'unregistered' })).rejects.toThrow()
  expect((await list(local.id)).title).toContain('shop')
  expect((await list(remote.id)).title).toBe('手機版')
  expect((await request('title/read', { sessionId, birth: open.birth })).current.title).toContain('shop')
  await expect(
    request('settings/projects-edit', { ...input, sessions: [{ ...input.sessions[0], birth: open.birth }] }),
  ).rejects.toThrow()
  await expect(request('settings/projects-edit', { ...input, pinned: 'yes' })).rejects.toThrow()
  const pinned = await request('settings/projects-edit', input)
  expect(pinned.folders[0].pinnedSessions).toBeUndefined()
  expect(pinned.folders[1].pinnedSessions).toEqual([{ id: sessionId, birth }])
  await expect(request('settings/projects-edit', input)).rejects.toMatchObject({ code: 'NAVIGATION_CHANGED' })
  const unpinned = await request('settings/projects-edit', {
    ...input,
    pinned: false,
    revision: pinned.revision,
  })
  expect(unpinned.folders[1].pinnedSessions).toEqual([])
})
