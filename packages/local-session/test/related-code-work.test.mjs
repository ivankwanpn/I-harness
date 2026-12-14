import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it } from 'vitest'
import { localWorkspace, withResource } from '@ih-neo/local-session'

const installed = path.join(
  process.env.ProgramFiles || 'C:/Program Files',
  'I-harness Desktop',
  'resources',
  'gateway',
)
const runtime =
  process.env.IH_AUDIT_GATEWAY ||
  process.env.IH_NEO_RUNTIME ||
  (process.platform === 'win32' && existsSync(installed) ? installed : undefined)
const cliEntry = fileURLToPath(new URL('../../../apps/cli/src/cli.mjs', import.meta.url))
const session = 'retrieval'
const query = { text: 'quartzledger', directory: 'src', limit: 20 }
const prefix = '// 計價 🦊\r\n'
const snippet = 'export function quartzledger() {\r\n  return "原始 🧾"\r\n}\r\n'
const paths = Array.from({ length: 8 }, (_, i) => `src/item-${i}.ts`)

async function fixture(onTestFinished) {
  const root = await mkdtemp(path.join(tmpdir(), 'neo-related-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const work = path.join(root, 'repo')
  const home = path.join(root, 'state')
  await mkdir(path.join(work, 'src'), { recursive: true })
  const put = (name, content) => writeFile(path.join(work, name), content)
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Retrieval Fixture',
        '-c',
        'user.email=fixture@localhost',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'core.hooksPath=' + path.join(root, 'no-hooks'),
        ...args,
      ],
      { cwd: work, windowsHide: true },
    )
  git('init', '--quiet', '--template=', '--object-format=sha1', '--initial-branch=fixture')
  git('config', 'core.autocrlf', 'false')
  await Promise.all([
    ...paths.map((name) => put(name, prefix + snippet)),
    put('outside.ts', prefix + snippet),
  ])
  git('add', '.')
  git('commit', '--quiet', '-m', 'Seed TypeScript sources')
  return {
    work,
    git,
    put,
    open: () => localWorkspace(work, { home, runtime }),
    cli: (...args) =>
      JSON.parse(
        execFileSync(
          process.execPath,
          [
            '--no-experimental-sqlite',
            cliEntry,
            'related',
            ...args,
            '--workspace',
            work,
            '--session',
            session,
            '--json',
          ],
          {
            cwd: work,
            encoding: 'utf8',
            timeout: 30_000,
            windowsHide: true,
            env: { ...process.env, IH_NEO_HOME: home, IH_NEO_RUNTIME: runtime },
          },
        ),
      ),
  }
}

async function completed(ws, jobs, operationId, options = query) {
  const job = await ws.relatedCode.start(session, operationId, options, jobs)
  expect(job.owned).toBe(true)
  const receipt = await jobs.join(session, job.id)
  expect(receipt, JSON.stringify(receipt)).toMatchObject({ status: 'completed' })
  return ws.relatedCode.page(session, { id: job.id }, jobs)
}

it.skipIf(!runtime)(
  'attests original snippets, refreshes a warm index and reopens pages and a saved note',
  async ({ onTestFinished }) => {
    const f = await fixture(onTestFinished)
    const revision = f.git('rev-parse', 'HEAD').toString().trim()
    const committed = f.cli(
      query.text,
      '--directory',
      query.directory,
      '--limit',
      String(query.limit),
      '--revision',
      revision,
      '--operation-id',
      'committed',
    )
    expect(committed).toMatchObject({ status: 'completed', source: 'proposal', revision, total: 8 })
    for (const hit of committed.hits) {
      const blob = f.git('rev-parse', `${revision}:${hit.path}`).toString().trim()
      expect(hit.version).toBe(blob)
      expect(f.git('cat-file', 'blob', blob).subarray(hit.startByte, hit.endByte)).toEqual(
        Buffer.from(hit.text),
      )
    }

    const { first, second, note } = await withResource(await f.open(), (ws) =>
      withResource(ws.backgroundJobs(), async (jobs) => {
        const first = await completed(ws, jobs, 'original')
        expect(first).toMatchObject({
          status: 'completed',
          source: 'workspace',
          revision: null,
          total: 8,
          coverage: { considered: 8, indexed: 8 },
        })
        expect(first.nextCursor).toEqual(expect.any(String))
        const second = await ws.relatedCode.page(session, { id: first.id, cursor: first.nextCursor }, jobs)
        expect(second).toMatchObject({ id: first.id, start: first.hits.length, nextCursor: null })
        const hits = [...first.hits, ...second.hits]
        expect(hits.map((hit) => hit.path).sort()).toEqual(paths)
        for (const hit of hits) {
          const original = f.git('show', `${revision}:${hit.path}`)
          expect(hit).toMatchObject({
            startByte: Buffer.byteLength(prefix),
            endByte: original.length,
            startLine: 2,
            endLine: 4,
            text: snippet,
          })
          expect(original.subarray(hit.startByte, hit.endByte)).toEqual(Buffer.from(hit.text))
          const read = await ws.previewFile(
            session,
            false,
            undefined,
            {
              path: hit.path,
              version: hit.version,
              offset: hit.startByte,
              maxBytes: hit.endByte - hit.startByte,
            },
            ws.load.signal,
          )
          expect(read).toMatchObject({ source: 'workspace', version: hit.version, content: hit.text })
        }

        const pin = hits.find((hit) => hit.path === paths[0])
        const body = JSON.stringify({ job: first.id, hit: pin })
        const saved = await ws.notes.create({
          id: 'source-evidence',
          title: 'Original retrieval hit',
          body,
          provenance: { kind: 'user' },
        })
        expect(saved).toMatchObject({ status: 'saved', note: { id: 'source-evidence', body } })

        await expect(
          ws.relatedCode.start(session, 'original', { ...query, limit: 9 }, jobs),
        ).rejects.toMatchObject({ code: 'JOB_IDENTITY_MISMATCH' })
        await expect(ws.relatedCode.start(session, 'wrong/id', query, jobs)).rejects.toMatchObject({
          code: 'INVALID_RELATED_QUERY',
        })
        await expect(ws.relatedCode.page(session, { id: 'original' }, jobs)).rejects.toMatchObject({
          code: 'INVALID_RELATED_QUERY',
        })
        await withResource(await ws.location('another-session').writer(false), () => {})
        await expect(ws.relatedCode.page('another-session', { id: first.id }, jobs)).rejects.toMatchObject({
          code: 'RELATED_JOB_UNAVAILABLE',
        })
        await expect(
          ws.relatedCode.page(session, { id: first.id, cursor: committed.nextCursor }, jobs),
        ).rejects.toMatchObject({ code: 'INVALID_RELATED_QUERY' })

        // Keep the same directory and open host so the new operation exercises incremental indexing.
        await f.put(paths[0], 'export const replacement = "west"\r\n')
        await unlink(path.join(f.work, paths[1]))
        const refreshed = await completed(ws, jobs, 'refreshed')
        expect(refreshed.id).not.toBe(first.id)
        expect(refreshed).toMatchObject({ total: 6, coverage: { updated: 1, removed: 1 }, nextCursor: null })
        expect(refreshed.hits.map((hit) => hit.path).sort()).toEqual(paths.slice(2))
        await expect(
          ws.previewFile(session, false, undefined, { path: pin.path, version: pin.version }, ws.load.signal),
        ).rejects.toMatchObject({ code: 'FILE_CHANGED' })
        await expect(
          ws.relatedCode.page(session, { id: refreshed.id, cursor: first.nextCursor }, jobs),
        ).rejects.toMatchObject({ code: 'INVALID_RELATED_QUERY' })
        return { first, second, note: saved.note }
      }),
    )

    await withResource(await f.open(), (ws) =>
      withResource(ws.backgroundJobs(), async (jobs) => {
        expect(await ws.notes.read(note.id)).toEqual(note)
        expect(await ws.relatedCode.page(session, { id: first.id }, jobs)).toEqual(first)
        expect(await ws.relatedCode.start(session, 'original', query, jobs)).toMatchObject({
          id: first.id,
          status: 'completed',
          owned: false,
        })
        await expect(ws.relatedCode.page('another-session', { id: first.id }, jobs)).rejects.toMatchObject({
          code: 'RELATED_JOB_UNAVAILABLE',
        })
      }),
    )
    expect(f.cli('--job', first.id, '--cursor', first.nextCursor)).toEqual(second)
  },
  90_000,
)

it.skipIf(!runtime)(
  'checks the 1024 UTF-16 unit limit after trimming and preserves job identity and the warm index',
  async ({ onTestFinished }) => {
    const f = await fixture(onTestFinished)
    await withResource(await f.open(), (ws) =>
      withResource(ws.backgroundJobs(), async (jobs) => {
        const text = query.text.padEnd(1022) + '🦊'
        const first = await completed(ws, jobs, 'at-limit', { ...query, text })
        expect(first).toMatchObject({ text, total: paths.length, coverage: { updated: paths.length } })
        const replay = await ws.relatedCode.start(session, 'at-limit', { ...query, text: text + ' ' }, jobs)
        expect(replay).toMatchObject({ id: first.id, status: 'completed', owned: false })

        // An unscoped search would replace the cached src/ index with a workspace-wide one.
        for (const invalidText of [text + 'x', text.repeat(2), '   ']) {
          await expect(
            ws.relatedCode.start(session, 'invalid', { text: invalidText }, jobs),
          ).rejects.toMatchObject({ code: 'INVALID_RELATED_QUERY' })
        }
        expect((await jobs.list(session)).map((job) => job.id)).toEqual([first.id])
        expect(await completed(ws, jobs, 'after-oversized')).toMatchObject({
          total: paths.length,
          coverage: { updated: 0, reused: paths.length },
        })
      }),
    )
  },
  60_000,
)

it.skipIf(!runtime)(
  'cancels its own accepted retrieval in a session with no conversation journal',
  async ({ onTestFinished }) => {
    const f = await fixture(onTestFinished)
    await withResource(await f.open(), async (ws) => {
      let stopping
      const jobs = ws.backgroundJobs((job) => {
        if (job.status === 'accepted' && job.owned && job.operationId === 'cancel-retrieval') {
          stopping = jobs.cancel(session, job.id)
          // The expectation below owns this rejection even if cancellation settles before start returns.
          void stopping.catch(() => {})
        }
      })
      await withResource(jobs, async () => {
        expect(await ws.location(session).read(true)).toBeUndefined()
        const job = await ws.relatedCode.start(session, 'cancel-retrieval', query, jobs)
        expect(job.owned).toBe(true)
        expect(stopping).toBeDefined()
        await expect(stopping).resolves.toMatchObject({ id: job.id, stopRequested: true })
        expect(await jobs.join(session, job.id)).toMatchObject({
          status: 'stopped',
          code: 'RELATED_CANCELLED',
        })
        const page = await ws.relatedCode.page(session, { id: job.id }, jobs)
        expect(page).toMatchObject({ status: 'stopped', code: 'RELATED_CANCELLED' })
        expect(page).not.toHaveProperty('hits')
        expect((await completed(ws, jobs, 'after-cancel')).total).toBe(paths.length)
      })
    })
  },
  60_000,
)
