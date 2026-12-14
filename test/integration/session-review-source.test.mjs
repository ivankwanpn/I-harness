import { it, expect, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { openGitProposal } from '@ih-neo/git-workspace'
import { startLocalModels } from '../../audit/local-model-server.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime)(
  'distinguishes review completion, captured text, proposal revision and current blob without rerunning the review',
  async () => {
    const root = await fs.mkdtemp(
        path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT, 'relation-review-source-'),
      ),
      workspace = path.join(root, 'project'),
      home = path.join(root, 'state')
    await fs.mkdir(workspace)
    const git = (...args) =>
      execFileSync('git', args, { cwd: workspace, encoding: 'utf8', windowsHide: true }).trim()
    git('init', '-q')
    git('config', 'user.name', 'Neo fixture')
    git('config', 'user.email', 'neo@example.invalid')
    await fs.writeFile(path.join(workspace, 'review.txt'), 'emoji 😀 / final\n')
    await fs.writeFile(path.join(workspace, 'other.txt'), 'other\n')
    git('add', '.')
    git('commit', '-qm', 'base')
    const physical = await fs.readFile(path.join(workspace, 'review.txt'))
    const packets = [],
      peer = await startLocalModels({
        handleTool({ body }) {
          packets.push(body)
          return { text: 'Read the supplied test excerpt. No tests were executed.' }
        },
      })
    vi.stubEnv('IH_NEO_PROTOCOL', 'chat')
    vi.stubEnv('IH_NEO_MODEL', 'local-review')
    vi.stubEnv('IH_NEO_BASE_URL', peer.baseUrl)
    vi.stubEnv('IH_NEO_API_KEY', 'test-only')
    try {
      await withResource(await localWorkspace(workspace, { home, runtime }), async (ws) =>
        withResource(ws.backgroundJobs(), async (jobs) => {
          const signal = new AbortController().signal,
            loc = ws.location('source', { propose: true })
          const { birth, binding } = await withResource(await loc.writer(false), async (log) => ({
            birth: log.records()[0].digest,
            binding: log.header().proposal,
          }))
          const p = await openGitProposal(workspace, binding)
          const apply = p.tools(true).find((t) => t.definition.name === 'apply_patch')
          async function patch(revision, file, from, to) {
            const result = await apply.execute(
              {
                revision,
                input: [
                  '*** Begin Patch',
                  '*** Update File: ' + file,
                  '@@',
                  '-' + from,
                  '+' + to,
                  '*** End Patch',
                ].join('\n'),
              },
              {
                sessionId: 'source',
                inputId: 'fixture-edit',
                start: 2,
                request: 3,
                callId: randomUUID(),
                signal,
              },
            )
            expect(result.errorCode).toBeUndefined()
            return JSON.parse(result.content).revision
          }
          const req = {
            kind: 'review',
            operationId: 'check-emoji',
            selection: { profile: null, model: 'local-review' },
            brief: 'Check the emoji excerpt.',
            revision: binding.base,
            files: [{ path: 'review.txt', offset: 6, maxBytes: 4 }],
          }
          const job = await ws.modelWork.start('source', req, jobs, signal)
          expect((await jobs.join('source', job.id)).status).toBe('completed')
          expect(packets).toHaveLength(1)
          expect(JSON.stringify(packets[0])).not.toContain('excerptSha256')
          const detail = () => ws.relations.review('source', birth, job.id, signal, jobs)
          const orig = await detail()
          expect(orig.evidence).toEqual({ kind: 'proposal', revision: binding.base, comparison: 'same' })
          expect(orig.sources).toEqual([
            expect.objectContaining({
              path: 'review.txt',
              offset: 6,
              bytes: 4,
              totalBytes: physical.length,
              blob: git('rev-parse', 'HEAD:review.txt'),
              comparison: 'same',
              excerptSha256: createHash('sha256').update('😀').digest('hex'),
            }),
          ])
          const b = await patch(binding.base, 'other.txt', 'other', 'else')
          const preserved = await detail()
          expect(preserved).toMatchObject({
            status: 'completed',
            evidence: { comparison: 'different' },
            comparedRevision: b,
            sources: [{ comparison: 'same' }],
          })
          const c = await patch(b, 'review.txt', 'emoji 😀 / final', 'emoji changed')
          const changed = await detail()
          expect(changed).toMatchObject({
            status: 'completed',
            evidence: { comparison: 'different' },
            comparedRevision: c,
            sources: [{ comparison: 'different' }],
          })
          const forged = vi.fn()
          await expect(
            ws.relations.page('source', { birth }, signal, { listReviews: forged }),
          ).rejects.toMatchObject({ code: 'INVALID_RELATION_QUERY' })
          expect(forged).not.toHaveBeenCalled()
          const page = await ws.relations.page('source', { birth }, signal, jobs)
          expect(page.rows).toHaveLength(1)
          expect(page.rows[0].evidence).toEqual(changed.evidence)
          expect(JSON.stringify(page)).not.toMatch(
            /review\.txt|Check the emoji excerpt|No tests were executed|excerptSha256/,
          )
          expect(await ws.modelWork.start('source', req, jobs, signal)).toMatchObject({ id: job.id })
          expect(packets).toHaveLength(1)
          expect(await fs.readFile(path.join(workspace, 'review.txt'))).toEqual(physical)
        }),
      )
    } finally {
      vi.unstubAllEnvs()
      await peer.close()
    }
  },
  30000,
)
