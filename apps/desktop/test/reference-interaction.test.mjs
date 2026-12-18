import { it, expect, vi } from 'vitest'
import { EventEmitter, once } from 'node:events'
import { watch } from 'node:fs'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime)(
  'answers an ordinary prompt on the same session while its model-requested reference lookup waits, then reads only the original source receipt',
  async () => {
    const dir = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'ref-turn-')),
      workspace = path.join(dir, 'books'),
      home = path.join(dir, 'state'),
      id = 'editor'
    await mkdir(workspace)
    await writeFile(path.join(workspace, 'book.ts'), 'export const price = 1\n')
    await withResource(await localWorkspace(workspace, { home, runtime }), async (ws) =>
      withResource(await ws.location(id).writer(false), () => {}),
    )
    let instance, job, page
    const peer = await startLocalModels({
      handleTool({ body, result }) {
        const msg = body.messages.findLast((m) => m.role === 'user')?.content
        if (msg === 'interjection') return { text: 'The background lookup is still independent.' }
        if (msg === 'read original') {
          if (!result)
            return { tool: 'tool_search', id: 'discover_page', args: { names: ['read_references'] } }
          if (result.id === 'discover_page')
            return { tool: 'read_references', id: 'original_page', args: { id: job } }
          page = JSON.parse(result.content)
          return { text: 'The recorded workspace range is available.' }
        }
        if (!result) return { tool: 'tool_search', id: 'discover_refs', args: { names: ['find_references'] } }
        if (result.id === 'discover_refs')
          return {
            tool: 'find_references',
            id: 'start_refs',
            args: { instanceId: instance, path: 'book.ts', line: 1, column: 14 },
          }
        job = JSON.parse(result.content).id
        return { text: 'The lookup was submitted.' }
      },
    })
    vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
    vi.stubEnv('IH_NEO_MODEL', 'fixture')
    vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
    vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
    const bus = new EventEmitter(),
      seen = []
    const until = async (fn) => {
      for (;;) {
        const hit = seen.find(fn)
        if (hit) return hit
        await once(bus, 'change')
      }
    }
    const host = await createDesktopHost({ workspace, home, runtime }, (e) => {
      seen.push(e)
      bus.emit('change')
    })
    const req = (k, p = {}) => host.request(k, { sessionId: id, ...p }),
      program = fileURLToPath(new URL('./fixtures/reference-peer.mjs', import.meta.url))
    let watcher
    try {
      await req('open')
      await req('services/save', {
        revision: 0,
        profile: {
          id: 'test-lsp',
          kind: 'lsp',
          label: 'Synthetic',
          executable: process.execPath,
          args: [program, dir],
          languageId: 'typescript',
        },
      })
      instance = (await req('services/start', { revision: 1, profileId: 'test-lsp' })).id
      const ready = Promise.withResolvers()
      watcher = watch(dir, (_, n) => {
        if (n === 'ready') ready.resolve()
      })
      const prompt = async (inputId, text) => {
        await req('submit', { inputId, text, mode: 'read', approval: 'scoped' })
        return until((e) => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === inputId)
      }
      const first = prompt('lookup', 'find it')
      await ready.promise
      await first
      expect(typeof job).toBe('string')
      const pid = Number(await readFile(path.join(dir, 'ready'), 'utf8'))
      await prompt('ordinary', 'interjection')
      process.kill(pid, 0)
      expect((await req('job', { id: job })).status).toBe('running')
      await writeFile(path.join(dir, 'release'), 'yes')
      await until((e) => e.type === 'job' && e.job.id === job && e.job.status === 'completed')
      await req('services/stop', { instanceId: instance })
      await prompt('evidence', 'read original')
      const event = await until(
        (e) => e.record?.fact.callId === 'original_page' && e.record.fact.type === 'tool/result',
      )
      const anchor = event.record.source.anchor
      expect((await req('source/list', { anchor })).items[0]).toMatchObject({
        path: 'book.ts',
        tool: 'read_references',
        offset: 13,
      })
      expect(page).toMatchObject({
        kind: 'symbol-references',
        total: 1,
        matches: [{ path: 'book.ts', offset: 13, matchBytes: 5 }],
      })
      const count = peer.calls.length
      await writeFile(path.join(workspace, 'book.ts'), 'export const changed = true\n')
      expect((await req('references/page', { query: { id: job } })).matches).toEqual(page.matches)
      expect(await req('source/open', { anchor, index: 0 })).toMatchObject({
        state: 'recorded',
        content: page.matches[0].preview,
        offset: page.matches[0].previewOffset,
      })
      expect(peer.calls.length).toBe(count)
      expect(
        seen.filter((e) => e.type === 'job' && e.job.id === job && e.job.status === 'completed'),
      ).toHaveLength(1)
    } finally {
      watcher?.close()
      await host.close()
      await peer.close()
      vi.unstubAllEnvs()
    }
  },
  45000,
)
