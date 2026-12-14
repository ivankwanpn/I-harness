import { expect, it } from 'vitest'
import { mkdir, mkdtemp } from 'node:fs/promises'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
import { bindPreferences, preferenceKey } from '../src/workspace-preferences.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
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
it('restores path-only preferences solely for host-verified historical sessions and preserves unbound originals', () => {
  const data = new Map()
  const storage = { getItem: (k) => data.get(k) ?? null, setItem: (k, v) => data.set(k, v) }
  const info = { workspace: 'work', sessionScope: 'original' }
  const legacy = JSON.stringify(['neo-draft', 'work', 'main'])
  storage.setItem(legacy, JSON.stringify({ text: 'an original draft' }))
  bindPreferences(storage, { ...info, sessionScope: 'other' }, [{ id: 'main' }])
  expect(storage.getItem(preferenceKey('other', 'draft', 'main'))).toBeNull()
  bindPreferences(storage, info, [{ id: 'main', legacyLocation: true }])
  expect(storage.getItem(preferenceKey('original', 'draft', 'main'))).toBe(storage.getItem(legacy))
  storage.setItem(preferenceKey('original', 'draft', 'main'), JSON.stringify({ text: '' }))
  bindPreferences(storage, info, [{ id: 'main', legacyLocation: true }])
  expect(JSON.parse(storage.getItem(preferenceKey('original', 'draft', 'main'))).text).toBe('')
})
