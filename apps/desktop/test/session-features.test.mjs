import { it, expect, vi, afterEach } from 'vitest'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
afterEach(() => vi.unstubAllEnvs())

it.skipIf(!runtime)(
  'runs project skills, todos and TypeScript checks through the model, then reads the same session from a cold desktop',
  async () => {
    const root = await mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'neo-feature-session-'),
    )
    const workspace = path.join(root, 'work'),
      home = path.join(root, 'home')
    await mkdir(path.join(workspace, '.agents', 'skills', 'ledger'), { recursive: true })
    await writeFile(
      path.join(workspace, '.agents', 'skills', 'ledger', 'SKILL.md'),
      '---\nname: ledger\ndescription: Reconcile the monthly entries.\n---\nUse the committed chart of accounts.\n',
    )
    await writeFile(
      path.join(workspace, 'tsconfig.json'),
      JSON.stringify({ compilerOptions: { strict: true, noEmit: true }, files: ['ledger.ts'] }),
    )
    await writeFile(path.join(workspace, 'ledger.ts'), "export const total: number = 'unbalanced'\n")
    const git = (...args) =>
      execFileSync('git', args, { cwd: workspace, encoding: 'utf8', windowsHide: true })
    git('init', '-q')
    git('add', '.')
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@invalid.test', 'commit', '-qm', 'Ledger fixture')
    const commit = git('rev-parse', 'HEAD').trim()
    const notes = [],
      stage = []
    let selected, taskResult, jobId
    const peer = await startLocalModels({
      handleTool({ result, body, offered }) {
        const recent = body.messages?.filter((m) => m.role === 'user').at(-1)?.content
        if (recent === 'separate question') return { text: 'The unrelated question is answered.' }
        if (!result) {
          expect(offered).toContain('tool_search')
          expect(offered).not.toContain('start_typecheck')
          return {
            tool: 'tool_search',
            id: 'discover',
            args: { names: ['project_skills', 'update_todos', 'start_typecheck'] },
          }
        }
        const data = JSON.parse(result.content)
        if (result.id === 'discover') {
          expect(data.items).toHaveLength(3)
          return { tool: 'project_skills', id: 'list', args: {} }
        }
        if (result.id === 'list') {
          selected = data.skills[0]
          return { tool: 'project_skills', id: 'read', args: { id: selected.id } }
        }
        if (result.id === 'read') {
          notes.push(data.body)
          return {
            tool: 'update_todos',
            id: 'task',
            args: {
              revision: 0,
              changes: [{ type: 'add', id: 'ts', content: 'Check ledger types', status: 'in_progress' }],
            },
          }
        }
        if (result.id === 'task') {
          taskResult = data
          return { tool: 'start_typecheck', id: 'check', args: { revision: commit } }
        }
        if (result.id === 'check') {
          jobId = data.id
          stage.push(...offered)
          return { text: 'The background check was submitted.' }
        }
        throw Error('Unexpected tool response')
      },
    })
    vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
    vi.stubEnv('IH_NEO_MODEL', 'fixture')
    vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
    vi.stubEnv('IH_NEO_API_KEY', 'fixture')
    const config = { workspace, home, runtime },
      events = [],
      listeners = new Set()
    const host = await createDesktopHost(config, (n) => {
      events.push(n)
      for (const f of [...listeners]) f(n)
    })
    const observe = (match) =>
      events.some(match)
        ? Promise.resolve(events.find(match))
        : new Promise((resolve) => {
            const f = (n) => {
              if (match(n)) {
                listeners.delete(f)
                resolve(n)
              }
            }
            listeners.add(f)
          })
    let cold
    try {
      const { sessionId } = await host.request('create', { mode: 'proposal' })
      await host.request('open', { sessionId })
      const manual = await host.request('skills/list', { sessionId })
      expect(manual.skills.map((s) => s.name)).toEqual(['ledger'])
      // The proposal keeps its committed instructions while the working copy changes.
      await writeFile(path.join(workspace, '.agents', 'skills', 'ledger', 'SKILL.md'), 'dirty working copy')
      const opened = await host.request('skills/open', { sessionId, id: manual.skills[0].id })
      expect(opened.body).toContain('committed chart')
      await host.request('submit', {
        sessionId,
        inputId: 'plan',
        text: 'Review the ledger.',
        mode: 'proposal',
      })
      await observe((n) => n.record?.fact.type === 'turn/end' && n.record.fact.inputId === 'plan')
      expect(stage).toContain('start_typecheck')
      expect(notes[0]).toContain('committed chart')
      expect(taskResult).toMatchObject({
        status: 'applied',
        snapshot: { revision: 1, items: [{ id: 'ts', status: 'in_progress' }] },
      })
      await host.request('submit', { sessionId, inputId: 'side', text: 'separate question', mode: 'read' })
      await observe((n) => n.record?.fact.type === 'turn/end' && n.record.fact.inputId === 'side')
      await observe(
        (n) =>
          n.type === 'job' &&
          n.job.id === jobId &&
          ['passed', 'failed', 'stopped', 'incomplete', 'unconfirmed'].includes(n.job.status),
      )
      expect(
        events.filter((n) => n.type === 'job' && n.job.id === jobId && n.job.status === 'failed'),
      ).toHaveLength(1)
      const receipt = await host.request('job', { sessionId, id: jobId })
      expect(receipt).toMatchObject({
        status: 'failed',
        revision: commit,
        runId: expect.stringMatching(/^thread-/),
        result: {
          compilerVersion: '5.9.3',
          checkedFiles: 1,
          worker: { exitCode: 0 },
          dependencies: { sha256: expect.stringMatching(/^[a-f0-9]{64}$/) },
          diagnostics: [expect.objectContaining({ code: 2322, file: 'ledger.ts', line: 1 })],
        },
      })
      await host.close()
      cold = await createDesktopHost(config, () => {})
      await cold.request('open', { sessionId })
      expect((await cold.request('todos', { sessionId })).items[0].content).toBe('Check ledger types')
      expect((await cold.request('job', { sessionId, id: jobId })).receipt.sha256).toBe(
        receipt.receipt.sha256,
      )
      await cold.request('open', { sessionId: 'unrelated' })
      expect((await cold.request('todos', { sessionId: 'unrelated' })).items).toEqual([])
    } finally {
      await cold?.close()
      await host.close()
      await peer.close()
    }
  },
  30000,
)
