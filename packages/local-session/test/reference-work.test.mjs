import { expect, it } from 'vitest'
import { mkdtemp, writeFile, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { decodeRecordedSource, recordedExcerpt } from '@ih-neo/history-context'
import { seedReferences } from '../../../audit/reference-fixture.mjs'
const runtime = process.env.IH_AUDIT_GATEWAY
async function fixture() {
  const base = await mkdtemp(
    path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir(), 'references-'),
  )
  const workspace = path.join(base, 'work'),
    home = path.join(base, 'state'),
    f = await seedReferences(workspace)
  const ws = await localWorkspace(workspace, { home, runtime }),
    jobs = ws.backgroundJobs()
  return {
    ...f,
    ws,
    jobs,
    workspace,
    home,
    async close() {
      await jobs.close()
      await ws.close()
    },
  }
}
it.skipIf(!runtime)(
  'persists semantic proposal results across pages and restart without reopening a changed worktree, adopting a session, or charging a model',
  async () => {
    const f = await fixture(),
      { ws, jobs, revision, files } = f,
      session = 'billing'
    let next, id, before
    try {
      await withResource(await ws.location(session, { propose: true }).writer(false), () => {})
      await writeFile(path.join(f.workspace, 'domain.ts'), 'export function quote(n: number) { return n }\n')
      await writeFile(path.join(f.workspace, 'uses.ts'), 'export const bypass = 0\n')
      const query = { ...f.query, revision }
      const started = await ws.references.start(session, 'original-click', query, jobs)
      id = started.id
      const end = await jobs.join(session, id)
      expect(end, JSON.stringify(end?.result)).toMatchObject({ status: 'completed', sourceKind: 'proposal' })
      expect((await ws.references.start(session, 'original-click', query, jobs)).id).toBe(id)
      await expect(
        ws.references.start(session, 'original-click', { ...query, includeDeclaration: true }, jobs),
      ).rejects.toMatchObject({ code: 'JOB_IDENTITY_MISMATCH' })
      const all = [],
        seen = new Set()
      let cursor
      do {
        const page = await ws.references.page(session, { id, ...(cursor && { cursor }) }, jobs)
        expect(page.kind).toBe('symbol-references')
        expect(page.query.offset).toBe(query.offset)
        const decoded = decodeRecordedSource({
          tool: cursor ? 'read_references' : 'find_references',
          argumentsJson: JSON.stringify(cursor ? { id, cursor } : query),
          content: JSON.stringify(page),
          proposal: true,
        })
        expect(decoded?.kind).toBe('references')
        if (!cursor) {
          next = page.nextCursor
          before = page
        }
        all.push(...page.matches)
        for (const [index, hit] of page.matches.entries()) {
          const key = JSON.stringify([hit.path, hit.offset])
          expect(seen.has(key)).toBe(false)
          seen.add(key)
          const text = Buffer.from(files[hit.path])
          expect(text.subarray(hit.offset, hit.offset + hit.matchBytes).toString()).toMatch(
            /^(quote|shipping)$/,
          )
          const slice = recordedExcerpt(decoded, { index })
          expect(text.subarray(slice.offset, slice.offset + slice.bytes).toString()).toBe(slice.text)
        }
        cursor = page.nextCursor
      } while (cursor)
      expect(all.filter((m) => m.path === 'uses.ts' && m.line > 1)).toHaveLength(54)
      expect(all.some((m) => m.path === 'shadow.ts' || m.path === 'domain.ts')).toBe(false)
      expect(next).toBeTruthy()
      const on = await ws.references.start(
        session,
        'include-declarations',
        { ...query, includeDeclaration: true },
        jobs,
      )
      await jobs.join(session, on.id)
      expect(
        (await ws.references.page(session, { id: on.id }, jobs)).matches.some(
          (m) => m.path === 'domain.ts' && m.offset === query.offset,
        ),
      ).toBe(true)
      await expect(ws.references.page(session, { id: on.id, cursor: next }, jobs)).rejects.toMatchObject({
        code: 'INVALID_REFERENCE_QUERY',
      })
      await expect(ws.references.page('different', { id }, jobs)).rejects.toMatchObject({
        code: 'REFERENCE_JOB_UNAVAILABLE',
      })
      expect(await ws.location('different').read(true)).toBeUndefined()
      expect(
        await jobs.usage(session, end.birth, () => {
          throw Error('No provider call permitted')
        }),
      ).toEqual({ receipts: 0, unconfirmed: 0 })
      expect(await readFile(path.join(f.workspace, 'uses.ts'), 'utf8')).toBe('export const bypass = 0\n')
    } finally {
      await f.close()
    }
    const cold = await localWorkspace(f.workspace, { home: f.home, runtime }),
      registry = cold.backgroundJobs()
    try {
      expect(await cold.references.page(session, { id }, registry)).toEqual(before)
      expect((await cold.references.page(session, { id, cursor: next }, registry)).start).toBe(16)
    } finally {
      await registry.close()
      await cold.close()
    }
  },
  90000,
)

it.skipIf(!runtime)(
  'does not create an executable session for workspace navigation and never assigns its receipts to a later conversation',
  async () => {
    const f = await fixture(),
      { ws, jobs } = f
    try {
      const q = { ...f.query, instanceId: 'unconnected' }
      const j = await ws.references.start('prechat', 'original', q, jobs)
      const end = await jobs.join('prechat', j.id)
      expect(end.status).toBe('failed')
      expect((await ws.references.page('prechat', { id: j.id }, jobs)).code).toBeTruthy()
      expect(await ws.location('prechat').read(true)).toBeUndefined()
      await withResource(await ws.location('prechat').writer(false), () => {})
      expect(await jobs.get('prechat', j.id)).toBeUndefined()
      expect(await jobs.list('prechat')).toEqual([])
      await expect(ws.references.page('prechat', { id: j.id }, jobs)).rejects.toMatchObject({
        code: 'REFERENCE_JOB_UNAVAILABLE',
      })
    } finally {
      await f.close()
    }
  },
  30000,
)
