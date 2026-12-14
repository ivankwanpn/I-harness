import { it, expect } from 'vitest'
import { mkdtemp, writeFile, readFile } from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { decodeRecordedSource } from '@ih-neo/history-context'
import { openGitProposal } from '@ih-neo/git-workspace'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { seedProjectReferences } from '../../../audit/project-reference-fixture.mjs'
const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime)(
  'records the selected solution, pages its original configs independently from hits and can reopen both without a compiler',
  async () => {
    const base = await mkdtemp(
        path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir(), 'project-refs-'),
      ),
      workspace = path.join(base, 'books'),
      home = path.join(base, 'state')
    const f = await seedProjectReferences(workspace, { extraScopes: 17, extraCandidates: 6 }),
      opts = { home, runtime },
      id = 'billing'
    let first, after, configPage, secondConfig, job
    const ws = await localWorkspace(workspace, opts),
      jobs = ws.backgroundJobs()
    try {
      await expect(
        ws.references.projects('uncreated', { path: f.path, revision: f.revision }),
      ).rejects.toMatchObject({ code: 'NO_PROPOSAL' })
      expect(await ws.location('uncreated').read(true)).toBeUndefined()
      await withResource(await ws.location(id, { propose: true }).writer(false), () => {})
      const list = await ws.references.projects(id, { path: f.path, revision: f.revision })
      expect(list).toMatchObject({ defaultProject: 'tsconfig.json', basis: 'root', start: 0 })
      expect(list.items).toHaveLength(24)
      expect(list.nextCursor).toMatch(/^c1\.24\./)
      const later = await ws.references.projects(id, {
        path: f.path,
        revision: f.revision,
        cursor: list.nextCursor,
      })
      expect(new Set([...list.items, ...later.items]).size).toBe(list.total)
      await expect(
        ws.references.projects(id, { path: f.consumer, revision: f.revision, cursor: list.nextCursor }),
      ).rejects.toMatchObject({ code: 'INVALID_REFERENCE_PROJECTS' })
      // The worktree no longer has the proposed usage or its actual compiler config.
      await writeFile(path.join(workspace, f.consumer), 'export const scratch = true\n')
      await writeFile(path.join(workspace, 'packages/orders/tsconfig.json'), '{"files":[]}')
      const args = { revision: f.revision, path: f.path, offset: f.offset, includeDeclaration: true }
      job = (await ws.references.start(id, 'analyze', args, jobs)).id
      const end = await jobs.join(id, job)
      expect(end, JSON.stringify(end.result)).toMatchObject({ status: 'completed' })
      first = await ws.references.page(id, { id: job }, jobs)
      const pageArgs = { id: job, view: 'projects' }
      configPage = await ws.references.page(id, pageArgs, jobs)
      expect(first.coverage).toMatchObject({
        kind: 'tsconfig',
        config: 'tsconfig.json',
        programs: 3,
        projects: 21,
        files: 4,
      })
      expect(configPage.coverage).toEqual(first.coverage)
      expect(configPage.projects[0]).toMatchObject({
        config: 'tsconfig.json',
        version: f.git('rev-parse', f.revision + ':tsconfig.json'),
        checked: false,
      })
      expect(configPage.nextCursor).toMatch(/^g1\.16\./)
      expect(first.nextCursor).toMatch(/^r1\.16\./)
      secondConfig = await ws.references.page(id, { ...pageArgs, cursor: configPage.nextCursor }, jobs)
      expect(secondConfig.nextCursor).toBe(null)
      const configs = [...configPage.projects, ...secondConfig.projects]
      expect(new Set(configs.map((p) => p.config)).size).toBe(21)
      expect(configs.some((p) => p.config.startsWith('detached/'))).toBe(false)
      const order = configs.find((p) => p.config === 'packages/orders/tsconfig.json')
      expect(order.version).toBe(f.git('rev-parse', f.revision + ':' + order.config))
      expect(
        (
          await ws.previewFile(
            id,
            false,
            undefined,
            { path: order.config, revision: f.revision, version: order.version },
            ws.load.signal,
          )
        ).content,
      ).toBe(f.files[order.config])
      await expect(
        ws.references.page(id, { ...pageArgs, cursor: first.nextCursor }, jobs),
      ).rejects.toMatchObject({ code: 'INVALID_REFERENCE_QUERY' })
      await expect(
        ws.references.page(id, { id: job, cursor: configPage.nextCursor }, jobs),
      ).rejects.toMatchObject({ code: 'INVALID_REFERENCE_QUERY' })
      after = await ws.references.page(id, { id: job, cursor: first.nextCursor }, jobs)
      const all = [...first.matches, ...after.matches]
      expect(all.filter((h) => h.path === f.consumer && h.line >= 2)).toHaveLength(24)
      expect(all.some((h) => h.path.endsWith('shadow.ts') || h.path.startsWith('detached/'))).toBe(false)
      const decode = (tool, args, page) =>
        decodeRecordedSource({
          tool,
          argumentsJson: JSON.stringify(args),
          content: JSON.stringify(page),
          proposal: true,
        })
      expect(decode('find_references', args, first)?.coverage).toEqual(first.coverage)
      expect(decode('read_references', pageArgs, configPage)).toBeUndefined()
      expect(decode('read_references', pageArgs, first)).toBeUndefined()
      const binding = await withResource(await ws.location(id).read(), (log) => log.header().proposal)
      const proposal = await openGitProposal(workspace, binding)
      const edit = proposal.tools(true).find((t) => t.definition.name === 'edit_file')
      const written = await edit.execute(
        {
          path: f.path,
          version: first.query.version,
          revision: f.revision,
          oldText: 'function quote',
          newText: 'function newRate',
        },
        { sessionId: id, inputId: 'edit', callId: 'change', start: 2, request: 3, signal: ws.load.signal },
      )
      expect(written.errorCode, written.content).toBeUndefined()
      expect((await proposal.status()).revision).not.toBe(f.revision)
      const intent = { id: job, project: 'packages/rates', operationId: 'narrow' }
      const narrow = await ws.references.rescope(id, intent, jobs)
      expect(await jobs.join(id, narrow.id)).toMatchObject({
        status: 'completed',
        previousReference: job,
        revision: f.revision,
      })
      expect(await ws.references.rescope(id, intent, jobs)).toMatchObject({
        id: narrow.id,
        status: 'completed',
      })
      expect(await ws.references.page(id, { id: narrow.id }, jobs)).toMatchObject({
        revision: f.revision,
        total: 1,
        coverage: { config: 'packages/rates/tsconfig.json', programs: 1 },
        matches: [{ path: f.path, version: first.query.version }],
      })
      await expect(ws.references.rescope('another', intent, jobs)).rejects.toMatchObject({
        code: 'REFERENCE_JOB_UNAVAILABLE',
      })
      await expect(ws.references.rescope(id, { ...intent, path: f.consumer }, jobs)).rejects.toMatchObject({
        code: 'INVALID_REFERENCE_QUERY',
      })
      await expect(ws.references.rescope(id, { ...intent, id: narrow.id }, jobs)).rejects.toMatchObject({
        code: 'JOB_IDENTITY_MISMATCH',
      })
      expect(await readFile(path.join(workspace, f.consumer), 'utf8')).toBe('export const scratch = true\n')
    } finally {
      await jobs.close()
      await ws.close()
    }
    const cold = await localWorkspace(workspace, opts),
      reader = cold.backgroundJobs()
    try {
      expect(await cold.references.page(id, { id: job }, reader)).toEqual(first)
      expect(await cold.references.page(id, { id: job, cursor: first.nextCursor }, reader)).toEqual(after)
      expect(await cold.references.page(id, { id: job, view: 'projects' }, reader)).toEqual(configPage)
      expect(
        await cold.references.page(id, { id: job, view: 'projects', cursor: configPage.nextCursor }, reader),
      ).toEqual(secondConfig)
      await expect(
        cold.references.page('uncreated', { id: job, view: 'projects' }, reader),
      ).rejects.toMatchObject({ code: 'REFERENCE_JOB_UNAVAILABLE' })
    } finally {
      await reader.close()
      await cold.close()
    }
  },
  120000,
)
