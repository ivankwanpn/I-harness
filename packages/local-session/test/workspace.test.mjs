import { expect, it } from 'vitest'
import { appendFile, mkdir, mkdtemp, readFile, readdir, rename } from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { toolJournalHeader } from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource } from '@ih-neo/local-session'
const runtime = process.env.IH_AUDIT_GATEWAY
it.skipIf(!runtime)(
  'keeps a replaced folder independent, including the old layout and a reused main session ID',
  async () => {
    const base = await mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir(), 'neo-scope-'),
    )
    const work = path.join(base, 'work'),
      parked = path.join(base, 'parked')
    const options = { home: path.join(base, 'state'), runtime }
    await mkdir(work)
    const original = await localWorkspace(work, options)
    const storage = await original.load('session-commit-log')
    const canonical = process.platform === 'win32' ? original.workspace.toLowerCase() : original.workspace
    const legacyRoot = path.join(
      options.home,
      'sessions',
      createHash('sha256').update(canonical).digest('hex'),
    )
    await mkdir(legacyRoot, { recursive: true })
    const legacy = await storage.createCommitLog(
      { root: legacyRoot, sessionId: 'main' },
      {
        header: { ...toolJournalHeader('main'), workspace: canonical, directoryId: original.directoryId },
      },
    )
    await legacy.close()
    const generation = path.join(legacyRoot, 'main', 'session.v' + storage.COMMIT_LOG_GENERATION + '.jsonl')
    const before = await readFile(generation)
    expect((await original.list()).map((row) => row.id)).toEqual(['main'])
    await withResource(await original.location('main').writer(true), (log) =>
      original.location('main').check(log.header()),
    )
    await rename(work, parked)
    await mkdir(work)
    const replacement = await localWorkspace(work, options)
    expect(replacement.directoryId).not.toEqual(original.directoryId)
    expect(await replacement.list()).toEqual([])
    expect(await replacement.location('main').read(true)).toBeUndefined()
    await expect(original.location('late-create').writer(false)).rejects.toMatchObject({
      code: 'WORKSPACE_CHANGED',
    })
    await withResource(await replacement.location('main').writer(false), (log) => {
      expect(log.header().directoryId).toBe(replacement.directoryId)
    })
    expect((await replacement.list()).map((row) => row.id)).toEqual(['main'])
    await rename(work, path.join(base, 'replacement'))
    await rename(parked, work)
    const restored = await localWorkspace(work, options)
    await withResource(await restored.location('main').read(), (log) => {
      expect(log.header().directoryId).toBe(original.directoryId)
    })
    expect(await readFile(generation)).toEqual(before)
  },
)
it.skipIf(!runtime)(
  'the shared host refuses a mismatched proposal before an older writable open can repair the original bytes',
  async () => {
    const base = await mkdtemp(
      path.join(process.env.IH_NATIVE_DEPENDENCY_EVIDENCE_ROOT ?? tmpdir(), 'neo-writer-boundary-'),
    )
    const project = path.join(base, 'project')
    await mkdir(project)
    const ws = await localWorkspace(project, { home: path.join(base, 'state'), runtime })
    expect(() => ws.location('s', { verifyNode: '' })).toThrow('absolute Linux Node executable')
    const loc = ws.location('s')
    await withResource(await loc.writer(false), (log) => loc.check(log.header()))
    const filename = (await readdir(path.join(ws.root, 's'))).find((f) => f.endsWith('.jsonl'))
    const disk = path.join(ws.root, 's', filename)
    await appendFile(disk, '{"torn":')
    const bytes = await readFile(disk)
    await expect(ws.location('s', { propose: true }).writer(true)).rejects.toMatchObject({
      code: 'SESSION_NOT_PROPOSAL',
    })
    expect(await readFile(disk)).toEqual(bytes)
    expect((await ws.list()).map((s) => s.id)).toEqual(['s'])
  },
)
it('retains primary and close failures when releasing the original handle', async () => {
  const primary = Error('operation'),
    cleanup = Error('close')
  await expect(
    withResource(
      {
        close() {
          throw cleanup
        },
      },
      () => {
        throw primary
      },
    ),
  ).rejects.toMatchObject({ code: 'CLEANUP_FAILED', cause: primary, errors: [primary, cleanup] })
})
import { tmpdir } from 'node:os'
