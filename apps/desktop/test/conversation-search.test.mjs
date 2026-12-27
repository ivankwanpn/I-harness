import { expect, it } from 'vitest'
import { mkdir, mkdtemp, mkdtempDisposable, readFile, readdir, rename, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { commitLogJournal } from '@ih-neo/commit-log-journal'

const runtime = process.env.IH_AUDIT_GATEWAY
it('finds individual occurrences only in the selected generation and verifies the passage on open', async () => {
  const root = await mkdtempDisposable(path.join(tmpdir(), 'neo-find-chat-'))
  const config = { workspace: path.join(root.path, 'project'), home: path.join(root.path, 'state') }
  await mkdir(config.workspace)
  const answer = '🙂 First a[1]   code, second A[1]\ncode, last a[1] code.\n## 四月結帳\n\n第一步先核對 **月結日期**，第二步才產生月結報表。'
  let host
  try {
    const birth = await withResource(await localWorkspace(config.workspace, config), async ws => {
      let selected
      for (const id of ['only-this', 'another']) {
        await withResource(await ws.location(id).writer(false), async log => {
          for (const neoTextFact of [
            { type: 'input/admitted', inputId: 'q', text: 'Question', origin: { kind: 'human' } },
            { type: 'turn/start', inputId: 'q' },
            { type: 'turn/end', inputId: 'q', start: 2, answer },
          ]) await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact } }] })
          if (id === 'only-this') selected = log.records()[0].digest
        })
      }
      return selected
    })
    host = await createDesktopHost(config, () => {})
    const context = { dialog: 'find', id: 'local' }
    const params = { ...context, scope: 'session', sessionId: 'only-this', birth, query: 'a[1] code', limit: 2 }
    const page = await host.request('search/start', params)
    expect(page).toMatchObject({ scanned: 1, issues: [], next: expect.any(String) })
    const tail = await host.request('search/more', { ...context, cursor: page.next })
    const hits = [...page.hits, ...tail.hits]
    expect(hits.map(h => [h.sessionId, h.revision, answer.slice(h.offset, h.offset + h.length)])).toEqual([
      ['only-this', 3, 'a[1]   code'], ['only-this', 3, 'A[1]\ncode'], ['only-this', 3, 'a[1] code'],
    ])
    expect(new Set(hits.map(h => h.anchor)).size).toBe(1)
    expect(hits.map(h => h.before + h.match + h.after)).toEqual([
      '🙂 First a[1] code,', 'second A[1] code,', 'last a[1] code.',
    ])
    expect(tail.next).toBeNull()
    const { anchor, sessionId, folderId } = hits[0]
    const choice = { ...context, anchor, sessionId, folderId }
    expect(await host.request('search/resolve', choice)).toMatchObject({ sessionId, anchor })
    await expect(host.request('search/resolve', { ...choice, sessionId: 'another' }))
      .rejects.toMatchObject({ code: 'STALE_SEARCH' })
    const opened = await host.request('open', { sessionId, anchor })
    expect(opened.passage).toMatchObject({ revision: 3, anchor })
    expect(opened.events.find(event => event.revision === 3)?.historyAnchor).toBe(anchor)
    await expect(host.request('search/start', { ...params, birth: undefined }))
      .rejects.toMatchObject({ code: 'INVALID_SEARCH' })
    const stale = await host.request('search/start', { ...params, id: 'different', birth: '0'.repeat(64) })
    expect(stale).toMatchObject({ hits: [], issues: [{ code: 'STALE_HISTORY_CURSOR' }] })
    await expect(host.request('search/resolve', choice)).rejects.toMatchObject({ code: 'STALE_SEARCH' })
    const all = await host.request('search/start', { ...context, id: 'workspace', scope: 'workspace', query: params.query })
    expect(all.hits.map(hit => hit.sessionId).sort()).toEqual(['another', 'only-this'])
    expect(all.hits.find(hit => hit.sessionId === 'only-this').birth).toBe(birth)
    const local = await host.request('search/start', { ...params, id: 'compact', query: '月結', limit: 10 })
    expect(local.hits.map(h => h.before + h.match + h.after)).toEqual([
      '四月結帳', '第一步先核對 月結日期，', '第二步才產生月結報表。',
    ])
  } finally {
    await host?.close()
    await root.remove()
  }
}, 30000)

it('distinguishes repeated local snippets using only a short heading from the same public passage', async () => {
  const root = await mkdtempDisposable(path.join(tmpdir(), 'neo-find-heading-'))
  const config = { workspace: path.join(root.path, 'project'), home: path.join(root.path, 'state') }
  const body = '本項佐證紀錄已覆核，請繼續。'
  const repeatedBody = Array(100).fill(body).join('\n')
  const long = '甲'.repeat(54)
  const samples = [
    ['## 四月結帳\n' + repeatedBody + '\n' + body, '四月結帳'],
    [' \r\n  ###  **五月結帳**  ###\r\n\r\n' + repeatedBody, '五月結帳'],
    ['# [六月結帳](https://fixture.invalid/private-target)\n' + repeatedBody, '六月結帳'],
    ['###### ' + long + '👩‍💻覆核\n' + repeatedBody, long + '…'],
    [body],
    ['Introduction\n## Not at the start\n' + body],
    ['    # Indented code\n' + body],
    ['```sh\n# A code comment\n```\n' + body],
    ['## `inline code`\n' + body],
    ['## Hidden <!-- not visible -->\n' + body],
    ['## ![image](private-image.png)\n' + body],
    ['## https://fixture.invalid/target\n' + body],
    ['## ' + 'x'.repeat(100000) + '\n' + body],
  ]
  const passages = new Map()
  await mkdir(config.workspace)
  let host
  try {
    const birth = await withResource(await localWorkspace(config.workspace, config), async ws => {
      let selected
      for (const sessionId of ['selected', 'other']) {
        await withResource(await ws.location(sessionId).writer(false), async log => {
          const own = sessionId === 'selected'
          const input = own ? samples : [['## Other session\n' + body]]
          let revision = 0
          for (const [answer, heading] of input) {
            const inputId = 'q-' + revision, start = revision + 2
            for (const neoTextFact of [
              { type: 'input/admitted', inputId, text: '## Adjacent question\nRequest', origin: { kind: 'human' } },
              { type: 'turn/start', inputId },
              { type: 'turn/end', inputId, start, answer },
            ]) await log.append({ ops: [{ kind: 'meta', patch: { neoTextFact } }] })
            revision += 3
            if (own) passages.set(revision, { answer, heading })
          }
          if (own) selected = log.records()[0].digest
        })
      }
      return selected
    })
    host = await createDesktopHost(config, () => {})
    const query = '佐證紀錄', context = { dialog: 'find', id: 'local-headings' }
    const params = { ...context, query, limit: 100, scope: 'session', sessionId: 'selected', birth }
    let page = await host.request('search/start', params)
    const hits = [...page.hits]
    while (page.next) {
      page = await host.request('search/more', { ...context, cursor: page.next })
      hits.push(...page.hits)
    }
    expect(hits).toHaveLength(410)
    for (const hit of hits) {
      const { answer, heading } = passages.get(hit.revision)
      expect(hit).toMatchObject({ sessionId: 'selected', birth, role: 'assistant', before: '本項', match: query, after: '已覆核，' })
      expect(answer.slice(hit.offset, hit.offset + hit.length)).toBe(query)
      if (heading) expect(hit.heading).toBe(heading)
      else expect(hit).not.toHaveProperty('heading')
    }
    expect(hits.at(-1).anchor).toBe(hits.at(-2).anchor)
    expect(hits.at(-1).offset).toBeGreaterThan(hits.at(-2).offset)
    const title = await host.request('search/start', { ...params, id: 'in-heading', query: '四月結帳' })
    expect(title.hits).toHaveLength(1)
    expect(title.hits[0]).not.toHaveProperty('heading')
    const broad = await host.request('search/start', { ...context, id: 'all-headings', query, limit: 100, scope: 'workspace' })
    expect(broad.hits).toHaveLength(samples.length + 1)
    expect(broad.hits.every(hit => !Object.hasOwn(hit, 'heading'))).toBe(true)
    const repeated = await host.request('search/start', { ...params, id: 'warm-headings' })
    expect(repeated.reused).toBe(1)
    expect(repeated.hits).toEqual(hits.slice(0, params.limit))
  } finally {
    await host?.close()
    await root.remove()
  }
}, 30000)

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
    const aw = await seed(a, 'first title', '## First heading\nFirst 工作區 · Needle[42]'),
      bw = await seed(b, 'other title', '## Second heading\nSecond 工作區 · needle[42]')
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
      expect(only.hits[0]).not.toHaveProperty('heading')
      const warm = await find('工作區')
      expect(warm).toMatchObject({ scanned: 0, reused: 1 })
      expect((await find('TOOL_ONLY_PRIVATE_MARK', 'all')).hits).toEqual([])
      expect((await find('needle[42]', 'all')).hits[0]).not.toHaveProperty('heading')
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
      for (const hit of [...both.hits, ...more.hits]) expect(hit).not.toHaveProperty('heading')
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
