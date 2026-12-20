import { createHash } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
import { openTextSession } from '@ih-neo/core'
import { commitLogJournal } from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { workspaceReadTool } from '@ih-neo/workspace-tools'
import { startLocalModels } from '@ih-neo/test-support'
import { sourceLink, listRecordedSources, openRecordedSource } from '../src/recorded-sources.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime).each([false, true])(
  'opens recorded search and read sources across a cold restart (proposal=%s)',
  async (propose) => {
    const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-evidence-'))
    const workspace = path.join(root, 'repo'),
      home = path.join(root, 'state'),
      name = '計價 函式.ts',
      file = path.join(workspace, name)
    await mkdir(workspace)
    const git = (...a) =>
      execFileSync(
        'git',
        [
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@localhost',
          '-c',
          'core.autocrlf=false',
          '-c',
          'core.hooksPath=/dev/null',
          ...a,
        ],
        { cwd: workspace, encoding: 'utf8', windowsHide: true },
      ).trim()
    git('init', '-q')
    const original =
      '// 🦊\r\n' +
      Array.from({ length: 72 }, (_, i) => '  const freight' + i + ' = "原始🦊"').join('\r\n') +
      '\n'
    await writeFile(file, original)
    git('add', '.')
    git('commit', '-qm', 'versioned file')
    let editing = false,
      hit,
      initialCommit
    const peer = await startLocalModels({
      handleTool({ result }) {
        if (editing)
          return result
            ? { text: 'Edited' }
            : {
                tool: 'edit_file',
                id: 'reusable',
                args: {
                  path: name,
                  version: hit.version,
                  revision: initialCommit,
                  oldText: 'freight0',
                  newText: 'cost0',
                },
              }
        if (!result) return { tool: 'search_text', id: 'reusable', args: { pattern: 'freight', limit: 100 } }
        if (result.id === 'reusable') {
          const page = JSON.parse(result.content)
          hit = page.matches[40]
          initialCommit = page.revision
          return {
            tool: 'read_file',
            id: 'read',
            args: {
              path: name,
              version: hit.version,
              offset: hit.offset,
              maxBytes: 100,
              ...(page.revision && { revision: page.revision }),
            },
          }
        }
        return { text: 'Found the requested function.' }
      },
    })
    vi.stubEnv('IH_NEO_MODEL', 'fixture')
    vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
    vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
    vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
    let ended = Promise.withResolvers(),
      events = []
    const config = { workspace, home, runtime, propose }
    const emit = (e) => {
      if (e.type === 'committed') {
        events.push(e.record)
        if (e.record.fact.type === 'turn/end') ended.resolve()
      }
    }
    let host = await createDesktopHost(config, emit)
    const request = (kind, p = {}) => host.request(kind, { sessionId: 'a', ...p })
    try {
      await request('open')
      await request('submit', { inputId: 'query', text: 'Find the freight references.' })
      await ended.promise
      const success = events.filter((r) => r.fact.type === 'tool/result'),
        turn = events.at(-1)
      expect(events.slice(0, 2).map((r) => r.fact.type)).toEqual(['input/admitted', 'turn/start'])
      expect(success.map((r) => r.source?.kind)).toEqual(['search', 'read'])
      expect(success[0].fact.truncated).toBe(true)
      expect(turn.source?.kind).toBe('turn')
      const search = success[0].source.anchor,
        read = success[1].source.anchor
      const page = await request('source/list', { anchor: search })
      expect(page.items.length).toBeLessThan(41)
      const all = [...page.items]
      let cursor = page.next
      while (cursor) {
        const p = await request('source/list', { anchor: search, cursor })
        all.push(...p.items)
        cursor = p.next
      }
      expect(all).toHaveLength(72)
      expect(all[40]).toMatchObject({ path: name, line: 42, column: 9, receipt: search, index: 40 })
      const item = { anchor: search, index: 40 }
      const exact = await request('source/open', item)
      expect(exact).toMatchObject({ state: 'file', path: name, version: hit.version, offset: hit.lineOffset })
      expect(exact.content).toMatch(/^  const freight40/)
      const readBefore = await request('source/open', { anchor: read, index: 0 })
      expect(readBefore.nextOffset).toBeGreaterThan(readBefore.offset)
      if (propose) {
        editing = true
        ended = Promise.withResolvers()
        await request('submit', { inputId: 'edit', text: 'Edit the proposal.' })
        await ended.promise
      }
      await writeFile(file, 'entirely different working file\n')
      await host.close()
      await peer.close()
      host = await createDesktopHost({ ...config, propose: false }, () => {})
      const history = await request('open')
      expect(history.events.find((r) => r.revision === turn.revision).source.anchor).toBe(turn.source.anchor)
      const graph = await request('source/list', { anchor: turn.source.anchor })
      expect(graph.items[0].receipt).toBe(search)
      const actual = await request('source/open', item)
      if (propose) {
        expect(actual).toMatchObject({ state: 'file', revision: initialCommit, version: hit.version })
        expect(actual.content).toContain('freight40')
      } else {
        expect(actual.state).toBe('recorded')
        expect(actual.content).toBe(hit.preview)
        expect(actual.code).toBe('FILE_CHANGED')
      }
      const retained = await request('source/open', { anchor: read, index: 0 })
      expect(retained.content).toContain('freight40')
      if (!propose) {
        const continuation = await request('source/open', {
          anchor: read,
          index: 0,
          offset: readBefore.nextOffset,
        })
        expect(continuation).toMatchObject({
          state: 'recorded',
          content: readBefore.content,
          offset: readBefore.offset,
        })
        expect(continuation.nextOffset).toBeUndefined()
      }
      await expect(request('source/open', { ...item, path: 'different.ts' })).rejects.toHaveProperty(
        'code',
        'INVALID_SOURCE_QUERY',
      )
      await expect(
        request('source/list', { anchor: search.replace(/\.[a-f0-9]+$/, '.' + '0'.repeat(64)) }),
      ).rejects.toHaveProperty('code', 'STALE_SOURCE_RECEIPT')
      await request('open', { sessionId: 'other' })
      await expect(request('source/open', item)).rejects.toHaveProperty('code', 'VIEW_REPLACED')
      await expect(request('source/open', { ...item, sessionId: 'other' })).rejects.toHaveProperty(
        'code',
        'STALE_SOURCE_RECEIPT',
      )
      expect(await readFile(file, 'utf8')).toBe('entirely different working file\n')
    } finally {
      await host.close()
      await peer.close().catch(() => {})
      vi.unstubAllEnvs()
    }
  },
  45000,
)
it.skipIf(!runtime)(
  'resolves a successful result whose original batched request precedes the 64-event display page',
  async () => {
    const base = await mkdtemp(
        path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-source-batch-'),
      ),
      workspace = path.join(base, 'repo')
    await mkdir(workspace)
    await writeFile(path.join(workspace, 'sample.txt'), 'same original bytes')
    const config = { workspace, home: path.join(base, 'state'), runtime },
      ws = await localWorkspace(workspace, config)
    const read = await workspaceReadTool(workspace)
    let step = 0
    await withResource(await ws.location('batch').writer(false), async (log) => {
      const s = await openTextSession(
        commitLogJournal(log),
        {
          async generate(_request, emit) {
            if (!step++)
              return {
                type: 'tools',
                calls: Array.from({ length: 70 }, (_, i) => ({
                  id: 'part-' + i,
                  name: 'read_file',
                  argumentsJson: '{"path":"sample.txt"}',
                })),
              }
            emit('Read all parts')
            return { type: 'end' }
          },
        },
        { tools: [read] },
      )
      await withResource(s, async (actor) => {
        await actor.submit('many', 'Read the samples.')
        expect((await actor.settled('many')).status).toBe('completed')
      })
    })
    const host = await createDesktopHost(config, () => {})
    try {
      const history = await host.request('open', { sessionId: 'batch' })
      expect(history.events).toHaveLength(64)
      expect(history.events.some((r) => r.fact.type === 'tool/request')).toBe(false)
      const first = history.events[0]
      expect(first.source.kind).toBe('read')
      const archived = await host.request('source/open', {
        sessionId: 'batch',
        anchor: first.source.anchor,
        index: 0,
      })
      expect(archived).toMatchObject({ path: 'sample.txt', content: 'same original bytes', state: 'file' })
      const complete = history.events.at(-1).source.anchor
      let page,
        items = []
      do {
        page = await host.request('source/list', {
          sessionId: 'batch',
          anchor: complete,
          ...(page?.next && { cursor: page.next }),
        })
        items.push(...page.items)
      } while (page.next)
      expect(items).toHaveLength(70)
      expect(new Set(items.map((i) => i.receipt)).size).toBe(70)
    } finally {
      await host.close()
    }
  },
  30000,
)

it('binds result actions to the exact successful call and preserves incomplete search coverage', async () => {
  const args = (id, name, input = {}) => ({ id, name, argumentsJson: JSON.stringify(input) })
  const facts = [
    { type: 'turn/start', inputId: 'one' },
    { type: 'tool/request', calls: [args('same', 'other')] },
    { type: 'tool/result', request: 2, callId: 'same', content: '{"path":"other.ts"}' },
    { type: 'tool/request', calls: [args('same', 'search_text', { pattern: 'rare' })] },
    {
      type: 'tool/result',
      request: 4,
      callId: 'same',
      content: JSON.stringify({
        source: 'workspace',
        matches: [],
        skipped: { invalidUtf8: 1 },
        nextCursor: 'next',
      }),
    },
    { type: 'tool/request', calls: [args('same', 'read_file', { path: 'file.ts' })] },
    {
      type: 'tool/result',
      request: 6,
      callId: 'same',
      errorCode: 'TOOL_APPROVAL_DENIED',
      content: '{"path":"file.ts"}',
    },
    { type: 'turn/end' },
    {
      type: 'tool/request',
      inputId: 'two',
      start: 9,
      calls: [args('same', 'read_file', { path: 'file.ts' })],
    },
    {
      type: 'tool/result',
      inputId: 'two',
      start: 9,
      request: 9,
      callId: 'same',
      content: 'legacy text only',
    },
  ]
  const lookup = (rev) =>
    facts[rev - 1] && {
      anchor: rev + '.' + String(rev).padStart(64, '0'),
      record: { revision: rev, fact: { start: 1, inputId: 'one', ...facts[rev - 1] } },
    }
  const end = lookup(8).anchor
  const run = (q) => listRecordedSources(lookup, undefined, q, new AbortController().signal)
  expect(sourceLink(lookup(3).record, lookup)).toBeUndefined()
  expect(sourceLink(lookup(7).record, lookup)).toBeUndefined()
  expect(sourceLink(lookup(8).record, lookup)).toEqual({ kind: 'turn', anchor: end })
  expect(await run({ anchor: end })).toEqual({
    items: [],
    notes: [{ receipt: lookup(5).anchor, pattern: 'rare', empty: true, omitted: true, continued: true }],
    next: null,
  })
  expect((await run({ anchor: lookup(10).anchor })).notes[0]).toHaveProperty('unavailable', true)
  const read = vi.fn()
  await expect(
    openRecordedSource(
      lookup,
      undefined,
      { anchor: end, receipt: lookup(10).anchor, index: 0 },
      new AbortController().signal,
      read,
    ),
  ).rejects.toHaveProperty('code', 'INVALID_SOURCE_QUERY')
  await expect(run({ anchor: lookup(7).anchor })).rejects.toHaveProperty('code', 'INVALID_SOURCE_QUERY')
  expect(read).not.toHaveBeenCalled()
})

it('pages nested reads inside one program, even after the program fails, without selecting returned text as a source', async () => {
  const code = 'throw Error("later")'
  const sha = (text) => createHash('sha256').update(text).digest('hex')
  const calls = Array.from({ length: 51 }, (_, i) => {
    const path = 'folder/note-' + i + '.md', content = 'captured ' + i
    return {
      callId:'c' + (i+1), tool:'read_file', args:{path}, effect:'read', status:'settled',
      dispatched:true, handlerInvoked:true, started:true, ignoredSettlement:false,
      outcome:i===27 ? { kind:'denied' } : { kind:'success', value:{
        path, offset:0, version:sha(content), totalBytes:Buffer.byteLength(content), content,
      } },
    }
  })
  const record = {
    type:'ptc/run', version:1, runId:'test-run', registry:true, scriptDigest:'sha256:' + sha(code),
    scriptBytes:Buffer.byteLength(code), calls, status:'failed', partial:false,
    value: {calls:[{...calls[0], args:{path:'not-a-receipt.md'}}]},
  }
  const normal = [
    {type:'turn/start'},
    {type:'tool/request',calls:[{ id:'program', name:'run_code', argumentsJson:JSON.stringify({code}) }]},
    {type:'tool/result',callId:'program',request:2,content:JSON.stringify(record),errorCode:'PTC_RUN_FAILED'},
    {type:'turn/failed'},
  ].map((fact,i)=>({
    anchor:(i+1) + '.' + sha(String(i)),
    record:{revision:i+1,fact:{start:1,inputId:'example',...fact}},
  }))
  const lookup = n => normal[n-1]
  const anchor = lookup(4).anchor
  const signal = new AbortController().signal
  const first = await listRecordedSources(lookup,undefined,{anchor},signal)
  const second = await listRecordedSources(lookup,undefined,{anchor,cursor:first.next},signal)
  const third = await listRecordedSources(lookup,undefined,{anchor,cursor:second.next},signal)
  expect([first.items.length,second.items.length,third.items.length,third.next]).toEqual([24,24,2,null])
  const combined = [...first.items,...second.items,...third.items]
  expect(combined.map(r=>r.path)).toEqual(calls.filter(c=>c.outcome.kind==='success').map(c=>c.args.path))
  expect(new Set(combined.map(item=>item.receipt)).size).toBe(50)
  const row = combined.at(-1)
  expect((await openRecordedSource(lookup, undefined,
    {anchor,receipt:row.receipt,index:0},signal,async()=>{ throw Error('moved') })).content).toBe('captured 50')
  await expect(listRecordedSources(lookup,undefined,{anchor:lookup(3).anchor + '.p28'},signal))
    .rejects.toHaveProperty('code')
  await expect(listRecordedSources(lookup,undefined,{anchor,cursor:anchor+':3.p28:0'},signal))
    .rejects.toHaveProperty('code')
})
