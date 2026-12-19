import { it, expect } from 'vitest'
import { mkdtemp, mkdir, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../src/host.mjs'
import { desktopForkClient } from '../src/fork-client.mjs'
const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime).each([true, false])(
  'recovers an unsent draft and the directory capability from the original fork after reply loss (workspace=%s)',
  async (workspaceEdits) => {
    const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'desktop-branch-')),
      workspace = path.join(root, 'repo'),
      home = path.join(root, 'state'),
      desktopHome = path.join(root, 'desktop')
    await mkdir(workspace)
    const config = { workspace, home, desktopHome, runtime }
    await withResource(await localWorkspace(workspace, config), async (ws) => {
      const loc = ws.location('parent', { workspaceEdits }),
        model = {
          async generate(req, emit) {
            emit('reply ' + req.messages.at(-1).content)
            return { type: 'end' }
          },
        }
      await withResource(await loc.writer(false), async (writer) =>
        withResource(await loc.execute(writer, model), async (run) => {
          for (const [id, text] of [
            ['one', 'First design'],
            ['two', 'Try a second approach'],
          ]) {
            await run.submit(id, text)
            expect((await run.session.settled(id)).status).toBe('completed')
          }
        }),
      )
    })
    const action = { sessionId: 'parent', intentId: randomUUID(), before: 'two' }
    let target,
      firstHost = await createDesktopHost(config, () => {})
    const codec = { encode: (s) => Buffer.from(s, 'utf8'), decode: (b) => b.toString('utf8') }
    try {
      const { sessionScope } = await firstHost.request('bootstrap')
      await firstHost.request('open', { sessionId: 'parent' })
      const branch = desktopForkClient({
        home: desktopHome,
        scope: sessionScope,
        codec,
        rpc: async (kind, params) => {
          const result = await firstHost.request(kind, params)
          if (kind === 'fork/open') {
            target = result.sessionId
            throw Error('reply lost after commit')
          }
          return result
        },
      })
      await expect(branch(action)).rejects.toThrow('reply lost')
    } finally {
      await firstHost.close()
    }
    const reopened = await createDesktopHost(config, () => {})
    await withResource(reopened, async (host) => {
      const { sessionScope } = await host.request('bootstrap')
      await host.request('open', { sessionId: 'parent' })
      const commands = []
      const branch = desktopForkClient({
        home: desktopHome,
        scope: sessionScope,
        codec,
        rpc: (kind, p) => {
          commands.push(kind)
          return host.request(kind, p)
        },
      })
      const result = await branch(action)
      expect(commands).toEqual(['fork/open'])
      expect(result).toMatchObject({
        status: 'ready',
        sessionId: target,
        draft: { content: 'Try a second approach' },
        inheritedTurns: 1,
      })
      const ticket = JSON.parse(
        await readFile(
          path.join(desktopHome, 'fork-tickets', sessionScope, action.intentId + '.ticket'),
          'utf8',
        ),
      )
      expect(JSON.stringify(result)).not.toContain(ticket.proof)
      const opened = await host.request('open', { sessionId: target })
      expect(Boolean(opened.workspaceEdits)).toBe(workspaceEdits)
      expect(opened.fullAccessActive).toBe(false)
      expect(opened.proposal).toBeNull()
      expect(opened.fileSourceKind).toBe('workspace')
      for (const method of ['teammates/mode/read', 'ptc/mode/read']) {
        const status = await host.request(method, { sessionId: target })
        expect(status).toMatchObject({ eligible: workspaceEdits, enabled: false })
      }
      expect(opened).toMatchObject({
        pending: [],
        headRevision: 0,
        branch: { sourceSessionId: 'parent', inheritedTurns: 1 },
      })
      expect(await host.request('fork/history', { sessionId: target })).toMatchObject({
        rows: [
          {
            messages: [
              { role: 'user', content: 'First design' },
              { role: 'assistant', content: 'reply First design' },
            ],
          },
        ],
      })
      expect((await host.request('list', { withIssues: true })).sessions.map((s) => s.id).sort()).toEqual(
        [target, 'parent'].sort(),
      )
      expect(await readdir(path.join(desktopHome, 'fork-tickets', sessionScope))).toEqual([
        action.intentId + '.ticket',
      ])
    })
  },
  20000,
)
