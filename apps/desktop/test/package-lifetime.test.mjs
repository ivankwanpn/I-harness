import { it, expect, vi } from 'vitest'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, mkdir } from 'node:fs/promises'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'

const gateway = process.env.IH_AUDIT_GATEWAY
it.skipIf(!gateway)(
  'drains the mounted tool package without closing another owner’s live HTTP response',
  async () => {
    const base = await mkdtemp(
        path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-mounted-tool-'),
      ),
      workspace = path.join(base, 'repo')
    await mkdir(workspace)
    const changes = [],
      offered = [],
      ends = new Map(),
      release = []
    const peer = await startLocalModels({
      handleTool({ result, offered: tools }) {
        offered.push(tools)
        if (!result) return { tool: 'stamp', id: 'use', args: {} }
        return { text: 'Recorded ' + result.content }
      },
    })
    vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
    vi.stubEnv('IH_NEO_MODEL', 'fixture')
    vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
    const host = await createDesktopHost(
      {
        workspace,
        runtime: gateway,
        home: path.join(base, 'home'),
        toolPackages: [
          {
            id: 'prefix',
            mount(ctx) {
              ctx.onDispose(() => release.push('prefix'))
              return 'selected package'
            },
          },
          {
            id: 'stamp-tool',
            requires: ['prefix'],
            tools: [
              {
                effect: 'read',
                requiresLiveAdmission: false,
                definition: {
                  name: 'stamp',
                  description: 'Return the fixture receipt.',
                  inputSchema: { type: 'object', properties: {} },
                },
              },
            ],
            mount(ctx) {
              const prefix = ctx.get('prefix')
              ctx.onDispose(() => release.push('stamp'))
              return {
                async execute(name) {
                  return { content: prefix + '/' + name }
                },
              }
            },
          },
        ],
      },
      (event) => {
        if (event.type === 'package/state') changes.push(event.state)
        if (event.record?.fact.type === 'turn/end')
          ends.get(event.record.fact.inputId)?.resolve(event.record.fact.answer)
      },
    )
    const continueBody = Promise.withResolvers()
    const server = createServer(async (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.write('still ')
      await continueBody.promise
      res.end('connected')
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const load = createRequire(path.join(gateway, 'cli/package.json')),
      http = await import(pathToFileURL(load.resolve('@i-harness/http-transport')).href)
    try {
      const end = Promise.withResolvers()
      ends.set('one', end)
      await host.request('submit', { sessionId: 'main', inputId: 'one', text: 'Use the mounted stamp tool.' })
      expect(await end.promise).toBe('Recorded selected package/stamp')
      expect(offered[0]).toContain('stamp')
      const independent = await http.systemFetch('http://127.0.0.1:' + server.address().port)
      const body = independent.text()
      void body.catch(() => {})
      await host.close()
      continueBody.resolve()
      expect(await body).toBe('still connected')
      expect(release).toEqual(['stamp', 'prefix'])
      expect(changes).toContainEqual(expect.objectContaining({ id: 'stamp-tool', phase: 'mounted' }))
    } finally {
      continueBody.resolve()
      await host.close()
      await http.closeSystemFetch()
      server.closeAllConnections()
      await new Promise((r) => server.close(r))
      await peer.close()
      vi.unstubAllEnvs()
    }
  },
  20000,
)
