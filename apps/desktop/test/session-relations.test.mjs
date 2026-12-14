import { expect, it } from 'vitest'
import { mkdtemp, mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../src/host.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime)(
  'opens only the verified relation generation and keeps the selected fork on a stale hop',
  async () => {
    const tmp = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'desktop-relations-'))
    const workspace = path.join(tmp, 'work'),
      home = path.join(tmp, 'home')
    await mkdir(workspace)
    const config = { workspace, home, runtime, desktopHome: path.join(tmp, 'desktop') },
      seen = []
    await withResource(await localWorkspace(workspace, config), async (ws) => {
      const loc = ws.location('source')
      let calls = 0
      await withResource(await loc.writer(false), async (log) =>
        withResource(
          await loc.execute(log, {
            async generate(_q, emit) {
              calls++
              emit('the retained answer')
              return { type: 'end' }
            },
          }),
          async (actor) => {
            await actor.submit('question', 'show the completed answer')
            expect((await actor.session.settled('question')).status).toBe('completed')
          },
        ),
      )
      const ticket = await ws.forks.request('source', { through: 'question' }),
        child = ticket.operation.targetSessionId
      const host = await createDesktopHost(config, (_id, n) => seen.push(n))
      try {
        const parent = await host.request('open', { sessionId: 'source' })
        const ready = await host.request('fork/open', { sessionId: 'source', ticket })
        expect(ready.status).toBe('ready')
        const rel = await host.request('relations/page', { sessionId: 'source', birth: parent.birth })
        expect(rel.rows.map((r) => r.sessionId)).toEqual([child])
        const row = rel.rows[0]
        const jump = await host.request('relations/target', {
          sessionId: 'source',
          birth: parent.birth,
          target: row,
        })
        expect((await host.request('open', { ...jump, expectedBirth: jump.birth })).birth).toBe(row.birth)
        const branch = await host.request('relations/page', { sessionId: child, birth: row.birth })
        expect(branch.source).toMatchObject({
          sessionId: 'source',
          birth: parent.birth,
          sourceAnchor: ticket.operation.sourceAnchor,
        })
        const target = await host.request('relations/target', {
          sessionId: child,
          birth: row.birth,
          target: { ...branch.source, kind: 'source' },
        })
        const generation =
          'session.v' + (await ws.load('session-commit-log')).COMMIT_LOG_GENERATION + '.jsonl'
        const file = path.join(ws.root, 'source', generation),
          before = await readFile(file)
        for (const bad of [{ expectedBirth: 'a'.repeat(64) }, { anchor: '1.' + 'a'.repeat(64) }]) {
          await expect(
            host.request('open', {
              sessionId: target.sessionId,
              anchor: target.anchor,
              expectedBirth: target.birth,
              ...bad,
            }),
          ).rejects.toMatchObject({ code: 'RELATION_UNAVAILABLE' })
          expect((await host.request('relations/page', { sessionId: child, birth: row.birth })).birth).toBe(
            row.birth,
          )
          // A failed preview cannot release the desktop caller's already-held ready lease.
          await expect(ws.forks.open(ticket, { recover: true })).rejects.toMatchObject({
            code: 'FACT_OWNER_UNSUPPORTED',
          })
        }
        const destination = await host.request('open', {
          sessionId: target.sessionId,
          expectedBirth: target.birth,
          anchor: target.anchor,
        })
        expect(destination.passage.anchor).toBe(ticket.operation.sourceAnchor)
        expect(await readFile(file)).toEqual(before)
        expect(calls).toBe(1)
      } finally {
        await host.close()
      }
    })
  },
)
