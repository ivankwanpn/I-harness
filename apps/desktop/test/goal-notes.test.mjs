import { it, expect } from 'vitest'
import { mkdir, mkdtemp } from 'node:fs/promises'
import path from 'node:path'
import { createDesktopHost } from '../src/host.mjs'
import { withResource } from '@ih-neo/local-session'
const runtime = process.env.IH_AUDIT_GATEWAY

it.skipIf(!runtime)(
  'persists an explicit goal per session and conditional human-authored notes per physical workspace',
  async () => {
    const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-note-goal-'))
    const home = path.join(root, 'state'),
      workspace = path.join(root, 'A'),
      other = path.join(root, 'B')
    await Promise.all([mkdir(workspace), mkdir(other)])
    let first, second, rev
    const visit = async (folder, task) =>
      withResource(await createDesktopHost({ workspace: folder, home, runtime }, () => {}), task)
    await visit(workspace, async (host) => {
      first = (await host.request('create', { mode: 'read' })).sessionId
      second = (await host.request('create', { mode: 'read' })).sessionId
      await host.request('open', { sessionId: first })
      const goal = await host.request('goal/edit', {
        sessionId: first,
        command: {
          type: 'create',
          commandId: 'first-goal',
          actor: 'user',
          expected: null,
          objective: 'Reconcile the ledger',
        },
      })
      expect(goal).toMatchObject({ status: 'active', budgetTokens: null })
      const note = (
        await host.request('notes/save', {
          sessionId: first,
          id: 'tax',
          expectedRevision: null,
          title: 'Tax year',
          body: 'April closes the prior year.',
        })
      ).note
      rev = note.revision
      const pause = { type: 'pause', actor: 'user', commandId: 'pause-1', expected: goal.ref }
      expect((await host.request('goal/edit', { sessionId: first, command: pause })).status).toBe('paused')
      expect((await host.request('goal/edit', { sessionId: first, command: pause })).ref.revision).toBe(2)
      await expect(
        host.request('goal/edit', { sessionId: first, command: { ...pause, commandId: 'stale' } }),
      ).rejects.toMatchObject({ code: 'GOAL_COMMAND_REJECTED' })
      await host.request('open', { sessionId: second })
      expect(await host.request('goal/read', { sessionId: second })).toBeNull()
      expect(await host.request('notes/list', { sessionId: second, query: 'April' })).toMatchObject([
        { id: 'tax', origin: { kind: 'user' } },
      ])
      await expect(
        host.request('notes/save', {
          sessionId: second,
          id: 'tax',
          expectedRevision: 'outdated',
          title: 'overwritten',
          body: 'stale',
        }),
      ).rejects.toMatchObject({ code: 'NOTE_CHANGED' })
    })
    await visit(workspace, async (host) => {
      await host.request('open', { sessionId: first })
      const goal = await host.request('goal/read', { sessionId: first })
      expect(goal.status).toBe('paused')
      const resumed = await host.request('goal/edit', {
        sessionId: first,
        command: { type: 'resume', actor: 'user', commandId: 'resume', expected: goal.ref },
      })
      const completed = await host.request('goal/edit', {
        sessionId: first,
        command: {
          type: 'complete',
          actor: 'user',
          commandId: 'complete',
          expected: resumed.ref,
          evidence: ['Monthly reconciliation reviewed.'],
        },
      })
      expect(completed.completion.evidence).toEqual(['Monthly reconciliation reviewed.'])
      expect((await host.request('open', { sessionId: first })).inputCount).toBe(0)
      expect((await host.request('notes/read', { sessionId: first, id: 'tax' })).body).toContain('April')
      expect(
        (await host.request('notes/remove', { sessionId: first, id: 'tax', expectedRevision: rev })).status,
      ).toBe('removed')
    })
    await visit(other, async (host) => {
      await host.request('open', { sessionId: first })
      expect(await host.request('notes/list', { sessionId: first })).toEqual([])
      expect(await host.request('goal/read', { sessionId: first })).toBeNull()
    })
  },
  20000,
)
