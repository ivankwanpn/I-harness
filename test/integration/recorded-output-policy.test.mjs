import { it, expect } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { localWorkspace, withResource } from '@ih-neo/local-session'
const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime)(
  'keeps captured text retrievable across turns and respects a deliberately full or reader-disabled session',
  async () => {
    const dir = await fs.mkdtemp(
        path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'saved-output-policy-'),
      ),
      workspace = path.join(dir, 'work')
    await fs.mkdir(workspace)
    const filename = path.join(workspace, 'receipt.txt'),
      mark = 'ORIGINAL-MIDDLE-MARK',
      captured = 'start\n' + 'x'.repeat(24400) + mark + 'y'.repeat(23000) + '\nend'
    await fs.writeFile(filename, captured)
    await withResource(
      await localWorkspace(workspace, { runtime, home: path.join(dir, 'state') }),
      async (ws) => {
        const loc = ws.location('ledger'),
          views = new Map()
        const model = {
          async generate(r, emit) {
            if (r.inputId === 'capture' && r.step === r.start)
              return {
                type: 'tools',
                calls: [
                  {
                    id: 'raw-call',
                    name: 'read_file',
                    argumentsJson: JSON.stringify({ path: 'receipt.txt', maxBytes: 65000 }),
                  },
                ],
              }
            views.set(r.inputId, r)
            emit('Recorded the requested observation.')
            return { type: 'end' }
          },
        }
        async function ask(id, opts = {}) {
          await withResource(await loc.writer(id !== 'capture'), async (log) => {
            await withResource(await loc.execute(log, model, opts), async (actor) => {
              await actor.submit(id, 'Read the saved receipt ' + id)
              expect((await actor.session.settled(id)).status).toBe('completed')
            })
          })
          return views.get(id)
        }
        const original = await ask('capture')
        const text = (r) => r.messages.find((m) => m.role === 'tool' && m.callId === 'raw-call').content
        const live = JSON.parse(text(original))
        expect(live.reader).toBe('read_tool_result')
        expect(live.outputRef).toMatch(/^ro1\.[\da-f]{64}$/)
        await fs.writeFile(filename, 'REPLACED-FILE')
        // Lead sessions keep file reads verbatim in the two most recent completed turns.
        const recent = await ask('follow-up')
        const { version } = JSON.parse(text(recent))
        expect(version).toMatch(/^[\da-f]{64}$/)
        const file = { path: 'receipt.txt', version, offset: 0, totalBytes: Buffer.byteLength(captured) }
        function expectFull(r) {
          expect(r.historyWindow?.outputReferencesOnly).toBeUndefined()
          expect(r.historyWindow?.outputExcerpts).toBeUndefined()
          expect(JSON.parse(text(r))).toMatchObject({ ...file, content: captured })
          expect(text(r)).toContain(mark)
          expect(text(r)).not.toContain('REPLACED-FILE')
        }
        expectFull(recent)
        expectFull(await ask('second-follow-up'))
        const next = await ask('older-read')
        expect(next.historyWindow.outputReferencesOnly).toBe(true)
        expect(next.historyWindow.outputExcerpts).toEqual({
          count: 1, turns: 1, previousTurn: false,
          savedBytes: Buffer.byteLength(JSON.stringify(text(recent))) - Buffer.byteLength(JSON.stringify(text(next))),
        })
        expect(JSON.parse(text(next))).toEqual({
          projection: 'historical-file-read',
          files: [{ ...file, bytesRead: file.totalBytes }],
          reader: 'read_saved_output',
          outputRef: live.outputRef,
          note: 'Historical version only. Read again before editing.',
        })
        expect(text(next)).not.toContain(mark)
        expect(next.tools.map((t) => t.name)).not.toContain('read_saved_output')
        expectFull(await ask('keep-full', { historyBytes: 1024 * 1024 }))
        expectFull(await ask('only-one-tool', { maxToolCalls: 1 }))
        const catalog = await ws.extensions.read()
        await ws.extensions.change({
          operationId: randomUUID(),
          expectedRevision: catalog.snapshot.revision,
          bundleId: 'workspace-context',
          action: 'disable',
        })
        expectFull(await ask('reader-disabled'))
        const snapshot = await ws.outputs.open('ledger')
        try {
          const originalPage = await snapshot.page({ kind: 'find', ref: live.outputRef, query: mark })
          expect(originalPage.rows).toHaveLength(1)
          const page = await snapshot.page({
            kind: 'read',
            ref: live.outputRef,
            offset: originalPage.rows[0].offset,
            limit: mark.length,
          })
          expect(page.text).toBe(mark)
        } finally {
          snapshot.dispose()
        }
        expect(await fs.readFile(filename, 'utf8')).toBe('REPLACED-FILE')
      },
    )
  },
  30000,
)
