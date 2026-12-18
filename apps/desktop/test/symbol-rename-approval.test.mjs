import { afterEach, expect, it, vi } from 'vitest'
import { execFileSync } from 'node:child_process'
import { mkdtemp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { once, EventEmitter } from 'node:events'
import path from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../src/host.mjs'
import { startLocalModels } from '../../../audit/local-model-server.mjs'

afterEach(() => vi.unstubAllEnvs())
it.skipIf(!process.env.IH_AUDIT_GATEWAY)(
  'requires proposal edit access and presents the original compiler changes to the operator before a model rename',
  async () => {
    const root = await mkdtemp(path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'rename-approval-'))
    const workspace = path.join(root, 'work'),
      home = path.join(root, 'home'),
      runtime = process.env.IH_AUDIT_GATEWAY
    await mkdir(workspace)
    const git = (...args) =>
      execFileSync(
        'git',
        [
          '-c',
          'core.hooksPath=' + path.join(root, 'empty-hooks'),
          '-c',
          'commit.gpgSign=false',
          '-c',
          'user.name=QA',
          '-c',
          'user.email=qa@invalid',
          ...args,
        ],
        { cwd: workspace, encoding: 'utf8', windowsHide: true },
      ).trim()
    git('init', '-q')
    git('config', 'core.autocrlf', 'false')
    const source =
      'export function unitPrice(n: number) { return n * 3 }\nexport const sample = unitPrice(2)\n'
    await writeFile(path.join(workspace, 'price.ts'), source)
    await writeFile(
      path.join(workspace, 'tsconfig.json'),
      '{"compilerOptions":{"strict":true,"types":[]},"files":["price.ts"]}',
    )
    git('add', '.')
    git('commit', '-qm', 'price fixture')
    const revision = git('rev-parse', 'HEAD'),
      sessionId = 'demo'
    const p = await withResource(await localWorkspace(workspace, { home, runtime }), async (ws) => {
      await withResource(await ws.location(sessionId, { propose: true }).writer(false), async () => {})
      return withResource(ws.backgroundJobs(), async (jobs) => {
        const job = await ws.renames.start(
          sessionId,
          'plan',
          { revision, path: 'price.ts', line: 1, column: 17, newName: 'netPrice', project: 'tsconfig.json' },
          jobs,
        )
        await jobs.join(sessionId, job.id)
        return ws.renames.page(sessionId, { id: job.id }, jobs)
      })
    })
    expect(p).toMatchObject({ status: 'completed', warningCodes: ['exported-name', 'runtime-name'] })
    const proof = { id: p.id, revision, digest: p.digest },
      seen = [],
      updates = new EventEmitter()
    const peer = await startLocalModels({
      handleTool({ result }) {
        if (!result) return { tool: 'tool_search', id: 'discover', args: { names: ['apply_symbol_rename'] } }
        if (result.id === 'discover') return { tool: 'apply_symbol_rename', id: 'publication', args: proof }
        return { text: 'The operator decision was received.' }
      },
    })
    vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
    vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
    vi.stubEnv('IH_NEO_MODEL', 'fixture')
    vi.stubEnv('IH_NEO_API_KEY', 'local-fixture')
    let host
    const next = async (predicate) => {
      const signal = AbortSignal.timeout(15000)
      while (!seen.some(predicate)) await once(updates, 'notice', { signal })
      return seen.find(predicate)
    }
    try {
      host = await createDesktopHost({ workspace, home, runtime, propose: true }, (e) => {
        seen.push(e)
        updates.emit('notice')
      })
      const ask = (name, data = {}) => host.request(name, { sessionId, ...data })
      await ask('open')
      await ask('mode', { mode: 'read' })
      await expect(ask('renames/apply', { query: proof })).rejects.toMatchObject({
        code: 'PROPOSAL_WRITES_DISABLED',
      })
      expect(await ask('renames/observe', { query: proof })).toMatchObject({ status: 'not-published' })
      await ask('mode', { mode: 'proposal' })
      await ask('submit', {
        inputId: 'deny-rename',
        text: 'Use the proposed name.',
        mode: 'proposal',
        approval: 'ask-changes',
      })
      const { item } = await next((e) => e.type === 'approval/pending' && e.item?.inputId === 'deny-rename')
      expect(item).toMatchObject({
        tool: 'apply_symbol_rename',
        effect: 'write',
        source: {
          rename: {
            ...proof,
            config: 'tsconfig.json',
            symbolKind: 'function',
            complete: true,
            total: 2,
            warningCodes: ['exported-name', 'runtime-name'],
          },
        },
      })
      expect(item.source.rename.changes).toEqual(
        p.rows.map(({ path, line, column, oldText, newText }) => ({ path, line, column, oldText, newText })),
      )
      await ask('approval/decide', { token: item.token, decision: 'deny' })
      await next((e) => e.record?.fact.type === 'turn/end' && e.record.fact.inputId === 'deny-rename')
      expect(await ask('renames/observe', { query: proof })).toMatchObject({ status: 'not-published' })
      const published = await ask('renames/apply', { query: proof })
      const event = await next((e) => e.type === 'proposal/rename-applied')
      expect(event).toMatchObject({ revision: published.revision, sessionId, sequence: expect.any(Number) })
      expect(await ask('renames/observe', { query: proof })).toEqual(published)
      const countAt = async (revision) =>
        await ask('searchFileText', {
          searchId: 'old-names',
          revision,
          query: { pattern: 'unitPrice', caseSensitive: true },
        })
      const current = await countAt(published.revision),
        original = await countAt(revision)
      expect(current).toMatchObject({ source: 'proposal', revision: published.revision, matches: [] })
      expect(original.matches.map((m) => m.line)).toEqual([1, 2])
      expect(original.revision).toBe(revision)
      expect(git('rev-parse', 'HEAD')).toBe(revision)
      expect(await readFile(path.join(workspace, 'price.ts'), 'utf8')).toBe(source)
    } finally {
      try {
        await host?.close()
      } finally {
        await peer.close()
      }
    }
  },
  45000,
)
