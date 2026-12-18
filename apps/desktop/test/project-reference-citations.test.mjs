import { it, expect, vi } from 'vitest'
import { EventEmitter, once } from 'node:events'
import { mkdtemp } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'
import { seedProjectReferences } from '../../../audit/project-reference-fixture.mjs'
const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime)(
  'retains the original graph on a model citation, while the file list of the graph cannot become a source citation',
  async () => {
    const folder = await mkdtemp(
        path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir(), 'graph-proof-'),
      ),
      workspace = path.join(folder, 'books'),
      home = path.join(folder, 'state'),
      id = 'model-citation',
      f = await seedProjectReferences(workspace)
    await withResource(await localWorkspace(workspace, { home, runtime }), async (w) =>
      withResource(await w.location(id, { propose: true }).writer(false), () => {}),
    )
    let job, scope, hits
    const peer = await startLocalModels({
      handleTool({ body, result }) {
        const user = body.messages.findLast((m) => m.role === 'user')?.content,
          create = user === 'Analyze the rate'
        if (!result)
          return {
            tool: 'tool_search',
            id: create ? 'find' : 'read',
            args: { names: [create ? 'find_references' : 'read_references'] },
          }
        if (result.id === 'find')
          return {
            tool: 'find_references',
            id: 'analyze',
            args: { revision: f.revision, path: f.path, offset: f.offset, includeDeclaration: true },
          }
        if (result.id === 'analyze') {
          job = JSON.parse(result.content).id
          return { text: 'I submitted the lookup.' }
        }
        if (result.id === 'read')
          return { tool: 'read_references', id: 'configs', args: { id: job, view: 'projects' } }
        if (result.id === 'configs') {
          scope = JSON.parse(result.content)
          return { tool: 'read_references', id: 'original', args: { id: job } }
        }
        if (result.id === 'original') {
          hits = JSON.parse(result.content)
          return { text: 'The reference belongs to the selected solution.' }
        }
        return { text: 'Unknown tool receipt.' }
      },
    })
    vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
    vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
    vi.stubEnv('IH_NEO_MODEL', 'fixture')
    vi.stubEnv('IH_NEO_API_KEY', 'synthetic')
    const bus = new EventEmitter(),
      events = []
    const until = async (fn) => {
      for (;;) {
        const n = events.find(fn)
        if (n) return n
        await once(bus, 'change', { signal: AbortSignal.timeout(25000) })
      }
    }
    const host = await createDesktopHost({ workspace, home, runtime, propose: true }, (e) => {
      events.push(e)
      bus.emit('change')
    })
    const req = (k, p = {}) => host.request(k, { sessionId: id, ...p }),
      prompt = async (key, text) => {
        await req('submit', { inputId: key, text, mode: 'proposal', approval: 'scoped' })
        return until((e) => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === key)
      }
    try {
      await req('open')
      await prompt('plan', 'Analyze the rate')
      expect(job).toMatch(/^[0-9a-f]{64}$/)
      await until((e) => e.type === 'job' && e.job.id === job && e.job.status === 'completed')
      await prompt('source', 'Open the original scope and references')
      expect(scope.kind).toBe('reference-projects')
      expect(hits.coverage).toEqual(scope.coverage)
      expect(hits.coverage).toMatchObject({ config: 'tsconfig.json', projects: 4, programs: 3, files: 4 })
      const result = (call) =>
        events.find((e) => e.record?.fact.type === 'tool/result' && e.record.fact.callId === call).record
      expect(result('configs').source).toBeUndefined()
      expect(result('original').source).toMatchObject({ kind: 'references', tool: 'read_references' })
      const anchor = result('original').source.anchor
      const listed = await req('source/list', { anchor }),
        index = listed.items.findIndex((h) => h.path === f.consumer && h.line === 2)
      expect(index).toBeGreaterThanOrEqual(0)
      const count = peer.calls.length
      const original = await req('source/open', { anchor, index }),
        focused = await req('source/open', { anchor, index, focus: { index } })
      expect(original).toMatchObject({
        state: 'file',
        path: f.consumer,
        revision: f.revision,
        analysis: hits.coverage,
      })
      expect(focused).toMatchObject({
        state: 'excerpt',
        path: f.consumer,
        analysis: hits.coverage,
        content: hits.matches[index].preview,
      })
      expect(peer.calls.length).toBe(count)
    } finally {
      await host.close()
      await peer.close()
      vi.unstubAllEnvs()
    }
  },
  45000,
)
