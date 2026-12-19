import { expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { commitLogJournal } from '@ih-neo/commit-log-journal'

const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime)('keeps actor-only transcripts out of navigation and search without hiding human sessions', async () => {
  const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-search-team-'))
  const config = { runtime, workspace: path.join(root, 'work'), home: path.join(root, 'state') }
  await mkdir(config.workspace)
  const ws = await localWorkspace(config.workspace, config)
  const actor = 'teammates-' + 'a'.repeat(32)
  const namedByUser = 'teammates-' + 'b'.repeat(32)
  const mixed = 'teammates-' + 'c'.repeat(32)
  const host = { kind: 'host', purpose: 'teammate' }
  const human = { kind: 'human' }
  async function seed(id, origins) {
    await withResource(await ws.location(id).writer(false), async (log) => {
      const journal = commitLogJournal(log)
      const detach = journal.subscribe(() => {})
      let revision = 0
      try {
        for (const origin of origins) {
          const inputId = 'sample-' + revision
          const text = origin === host ? 'private-actor-payload' : 'public-work-request'
          await journal.append(revision++, { type: 'input/admitted', inputId, text, origin })
          await journal.append(revision++, { type: 'turn/start', inputId })
          const start = revision
          await journal.append(revision++, { type: 'turn/end', inputId, start, answer: 'done' })
        }
      } finally {
        detach()
      }
    })
  }
  await seed(actor, [host])
  await seed(namedByUser, [human])
  await seed(mixed, [host, human])
  await seed('main', [human, host])
  const h = await createDesktopHost(config, () => {})
  const search = (query) => h.request('search/start', { dialog: 'find', id: crypto.randomUUID(), scope: 'workspace', query })
  try {
    const visible = ['main', namedByUser, mixed].sort()
    const listed = await h.request('list')
    expect(listed.map(({ id }) => id).sort()).toEqual(visible)
    expect(listed.find((row) => row.id === mixed).title).toBe('public-work-request')
    expect((await search('public-work-request')).hits.map((row) => row.sessionId).sort()).toEqual(visible)
    expect((await search('private-actor-payload')).hits).toEqual([])
    expect((await search(actor)).hits).toEqual([])
    expect((await ws.candidates()).some((row) => row.id === actor)).toBe(true)
  } finally {
    await h.close()
  }
})

it.skipIf(!runtime)(
  'drops the superseded search while its reader is active and releases the next search on close',
  async () => {
    const root = await mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-search-cancel-'),
    )
    const workspace = path.join(root, 'work'),
      config = { runtime, workspace, home: path.join(root, 'state') }
    await mkdir(workspace)
    const ws = await localWorkspace(workspace, config)
    await withResource(await ws.location('.review').writer(false), () => {})
    let replacement
    const h = await createDesktopHost(config, (e) => {
      if (e.type === 'search/progress' && e.id === 'old' && !replacement)
        replacement = h.request('search/start', {
          dialog: 'd',
          id: 'new',
          scope: 'workspace',
          query: '.REVIEW',
        })
    })
    try {
      await expect(
        h.request('search/start', { dialog: 'd', id: 'old', scope: 'workspace', query: 'review' }),
      ).rejects.toMatchObject({ code: 'STALE_SEARCH' })
      expect((await replacement).hits).toMatchObject([{ role: 'session', sessionId: '.review', revision: 0 }])
      await h.request('search/close', { dialog: 'd' })
      await expect(
        h.request('search/more', { dialog: 'd', id: 'new', cursor: 'expired' }),
      ).rejects.toMatchObject({ code: 'STALE_SEARCH' })
      await withResource(await ws.location('.review').writer(true), (log) =>
        expect(log.header().directoryId).toBe(ws.directoryId),
      )
    } finally {
      await h.close()
    }
  },
)
it.skipIf(!runtime)(
  'finds committed public passages across only the chosen physical workspaces and opens their verified revision',
  async () => {
    const base = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-transcript-'))
    const config = { runtime, home: path.join(base, 'state'), desktopHome: path.join(base, 'profile') }
    const a = path.join(base, 'one'),
      b = path.join(base, 'two')
    await Promise.all([mkdir(a), mkdir(b)])
    async function seed(folder, question, answer) {
      const ws = await localWorkspace(folder, config),
        loc = ws.location('same')
      await withResource(await loc.writer(false), async (log) => {
        const journal = commitLogJournal(log),
          detach = journal.subscribe(() => {})
        try {
          await journal.append(0, { type: 'input/admitted', inputId: 'i', text: question })
          await journal.append(1, { type: 'turn/start', inputId: 'i' })
          await journal.append(2, {
            type: 'tool/request',
            inputId: 'i',
            start: 2,
            text: '',
            calls: [
              {
                name: 'read_file',
                id: 'c',
                argumentsJson: JSON.stringify({ path: 'TOOL_ONLY_PRIVATE_MARK' }),
              },
            ],
          })
          await journal.append(3, {
            type: 'tool/result',
            inputId: 'i',
            start: 2,
            request: 3,
            callId: 'c',
            content: 'TOOL_ONLY_PRIVATE_MARK',
          })
          await journal.append(4, { type: 'turn/end', inputId: 'i', start: 2, answer })
        } finally {
          detach()
        }
      })
      return ws
    }
    const aw = await seed(a, 'first title', 'First 工作區 · Needle[42]'),
      bw = await seed(b, 'other title', 'Second 工作區 · needle[42]')
    const h = await createDesktopHost({ ...config, workspace: a }, () => {}),
      other = await createDesktopHost({ ...config, workspace: b }, () => {})
    const find = (query, scope = 'workspace', id = crypto.randomUUID()) =>
      h.request('search/start', { dialog: 'find', id, scope, query, limit: 1 })
    try {
      await other.request('navigation/list')
      const nav = await h.request('navigation/list')
      const only = await find('NEEDLE[42]')
      expect(only.hits.map((x) => x.folderId)).toEqual([aw.sessionScope])
      expect(only.hits[0]).toMatchObject({
        sessionId: 'same',
        title: 'first title',
        role: 'assistant',
        revision: 5,
        match: 'Needle[42]',
      })
      expect(only.next).toBeNull()
      const warm = await find('工作區')
      expect(warm).toMatchObject({ scanned: 0, reused: 1 })
      expect((await find('TOOL_ONLY_PRIVATE_MARK', 'all')).hits).toEqual([])
      const ids = await find('same', 'all')
      expect(ids.hits[0].role).toBe('session')
      expect(ids.next).toBeTruthy()
      const created = await h.request('navigation/edit', {
        action: 'create',
        name: 'Project',
        revision: nav.revision,
      })
      expect((await find('needle[42]', 'project')).hits.map((x) => x.folderId)).toEqual([aw.sessionScope])
      await other.request('navigation/edit', {
        action: 'assign',
        project: created.projects[0].id,
        revision: created.revision,
      })
      const both = await find('needle[42]', 'project', 'paged')
      const more = await h.request('search/more', { dialog: 'find', id: 'paged', cursor: both.next })
      expect(await h.request('search/more', { dialog: 'find', id: 'paged', cursor: both.next })).toEqual(more)
      const hit = [...both.hits, ...more.hits].find((x) => x.folderId === bw.sessionScope)
      const selection = {
        dialog: 'find',
        id: 'paged',
        folderId: hit.folderId,
        sessionId: hit.sessionId,
        anchor: hit.anchor,
      }
      expect((await h.request('search/resolve', selection)).folder.id).toBe(bw.sessionScope)
      const passage = await other.request('history/window', {
        sessionId: 'same',
        anchor: hit.anchor,
        direction: 'around',
      })
      expect(passage.events.find((e) => e.revision === 5).fact.answer).toContain('Second')
      await expect(
        h.request('history/window', { sessionId: 'same', anchor: hit.anchor, direction: 'around' }),
      ).rejects.toMatchObject({ code: 'STALE_HISTORY_CURSOR' })
      const disk = path.join(
        bw.root,
        'same',
        (await readdir(path.join(bw.root, 'same'))).find((x) => x.endsWith('.jsonl')),
      )
      const original = await readFile(disk)
      await withResource(await bw.location('same').writer(true), async (log) => {
        const j = commitLogJournal(log),
          detach = j.subscribe(() => {})
        try {
          await j.append(5, { type: 'input/admitted', inputId: 'late', text: 'New append after indexing' })
        } finally {
          detach()
        }
      })
      expect((await h.request('search/resolve', selection)).anchor).toBe(hit.anchor)
      expect((await find('New append', 'all')).hits[0].folderId).toBe(bw.sessionScope)
      await expect(
        h.request('search/more', { dialog: 'find', id: 'paged', cursor: both.next }),
      ).rejects.toMatchObject({ code: 'STALE_SEARCH' })
      await expect(h.request('search/resolve', selection)).rejects.toMatchObject({ code: 'STALE_SEARCH' })
      const replaced = await find('Second', 'all', 'changed')
      const otherHome = await localWorkspace(b, { ...config, home: path.join(base, 'alternate-state') })
      await withResource(await otherHome.location('same').writer(false), () => {})
      const shadow = path.join(otherHome.root, 'same', path.basename(disk))
      await writeFile(disk, await readFile(shadow))
      await expect(
        h.request('search/resolve', { ...selection, id: 'changed', anchor: replaced.hits[0].anchor }),
      ).rejects.toMatchObject({ code: 'STALE_HISTORY_CURSOR' })
      await writeFile(disk, original)
      const broken = await aw.location('unreadable').writer(false)
      await broken.close()
      const bad = path.join(aw.root, 'unreadable', path.basename(disk))
      const corrupt = Buffer.concat([await readFile(bad), Buffer.from('invalid-complete-line\n')])
      await writeFile(bad, corrupt)
      const partial = await find('First 工作區')
      expect(partial.hits[0].folderId).toBe(aw.sessionScope)
      expect(partial.issues).toHaveLength(1)
      expect(await h.request('list', { withIssues: true })).toMatchObject({
        unavailable: 1,
        sessions: [{ id: 'same', title: 'first title' }],
      })
      expect(await readFile(bad)).toEqual(corrupt)
      await rename(b, b + '-original')
      await mkdir(b)
      const missing = await find('needle[42]', 'all')
      expect(missing.hits.map((x) => x.folderId)).toEqual([aw.sessionScope])
      expect(missing.issues.some((x) => x.folderId === bw.sessionScope)).toBe(true)
      expect(await readFile(disk)).toEqual(original)
    } finally {
      await h.close()
      await other.close()
    }
  },
)
