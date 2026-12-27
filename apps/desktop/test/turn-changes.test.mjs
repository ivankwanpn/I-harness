import { execFileSync } from 'node:child_process'
import { mkdir, mkdtempDisposable, readFile, readdir, realpath, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { commitLogJournal } from '@ih-neo/commit-log-journal'
import { localWorkspace, withResource } from '@ih-neo/local-session'
import { createDesktopHost } from '../src/host.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
const sessionId = 'turn-source'
const source = 'src/count.mjs'
const draft = 'src/draft.mjs'
const added = 'src/final.mjs'

function call(id, name, args) {
  return { type: 'tools', calls: [{ id, name, argumentsJson: JSON.stringify(args) }] }
}

// Reuse call IDs across turns. The writer and the proposal tools produce all the actual receipts.
async function seed(config, base) {
  let revision = base
  const model = {
    async generate({ inputId, messages }, emit) {
      const last = messages.at(-1)
      if (inputId !== 'explain' && last.role !== 'tool') {
        const lines =
          inputId === 'first'
            ? [
                '-export const count = 0',
                '+export const count = 10',
                '*** Add File: ' + draft,
                '+export const draft = true',
              ]
            : [
                '-export const count = 1',
                '-export const step = 1',
                '+export const count = 20',
                '*** Delete File: ' + draft,
                '*** Add File: ' + added,
                '+export const final = true',
              ]
        const input = ['*** Begin Patch', '*** Update File: ' + source, '@@', ...lines, '*** End Patch']
        return call('patch', 'apply_patch', { revision, input: input.join('\n') })
      }
      if (last.callId === 'patch') return call('read', 'read_file', { path: source })
      if (last.callId === 'read') {
        const { revision, version } = JSON.parse(last.content)
        return call('edit', 'edit_file', {
          path: source,
          revision,
          version,
          oldText: inputId === 'first' ? '10' : '20',
          newText: inputId === 'first' ? '1\nexport const step = 1' : '2',
        })
      }
      emit('Done.')
      return { type: 'end' }
    },
  }
  return withResource(await localWorkspace(config.workspace, config), async (ws) => {
    const loc = ws.location(sessionId, { propose: true })
    return withResource(await loc.writer(false), async (log) =>
      withResource(await loc.execute(log, model, { maxToolCalls: 3 }), async (run) => {
        async function turn(inputId) {
          await run.submit(inputId, inputId)
          expect(await run.session.settled(inputId)).toMatchObject({ status: 'completed' })
          revision = (await run.proposal.status()).revision
        }
        await turn('first')
        const previous = await run.proposal.previewRewind({ revision, target: base })
        await turn('explain')
        expect(revision).toBe(previous.revision)
        await turn('last')
        return { previous, ...(await run.proposal.status()) }
      }),
    )
  })
}

async function fixture(scratch) {
  const workspace = path.join(scratch.path, 'repo')
  const home = path.join(scratch.path, 'state')
  const settings = path.join(scratch.path, 'settings')
  await mkdir(path.join(workspace, 'src'), { recursive: true })
  await mkdir(settings)
  vi.stubEnv('IH_CONFIG_DIR', settings)
  vi.stubEnv('IH_NEO_HOME', home)
  const config = { workspace, home, runtime, propose: true }
  const git = (...args) =>
    execFileSync(
      'git',
      [
        '--no-optional-locks',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'core.autocrlf=false',
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        ...args,
      ],
      {
        cwd: workspace,
        windowsHide: true,
        encoding: 'utf8',
        timeout: 30000,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: scratch.path,
          USERPROFILE: scratch.path,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
        },
      },
    ).trimEnd()
  const put = (file, text) => writeFile(path.join(workspace, file), text)
  const read = (file) => readFile(path.join(workspace, file))
  git('init', '-q', '--template=', '--initial-branch=fixture')
  await put(source, 'export const count = 0\n')
  git('add', '--', source)
  const base = git('commit-tree', git('write-tree'), '-m', 'Base')
  git('update-ref', 'HEAD', base)
  await put(source, 'export const count = 101\n')
  git('add', '--', source)
  const index = await read('.git/index')
  await put(source, 'export const count = 102\n')
  await put(draft, 'export const untracked = true\n')

  const { previous, ref, revision: tip } = await seed(config, base)
  const middle = previous.revision
  expect(git('rev-parse', tip + '^^', middle + '^^').split(/\r?\n/)).toEqual([middle, base])
  expect(git('show', middle + ':' + source)).toBe('export const count = 1\nexport const step = 1')
  expect(git('show', tip + ':' + source)).toBe('export const count = 2')
  const steps = git(
    'log',
    '--reverse',
    '--format=%P %H %(trailers:key=IH-Neo-Operation,valueonly)',
    base + '..' + middle,
  )
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [parent, revision, operation] = line.split(' ')
      expect(operation).toMatch(/^[a-f0-9]{64}$/)
      return { parent, revision, operation }
    })
  expect(steps).toHaveLength(2)
  async function preserved() {
    expect(git('symbolic-ref', 'HEAD')).toBe('refs/heads/fixture')
    expect(git('rev-parse', 'HEAD', ref).split(/\r?\n/)).toEqual([base, tip])
    expect(await read('.git/index')).toEqual(index)
    expect((await readdir(workspace)).sort()).toEqual(['.git', 'src'])
    expect((await readdir(path.join(workspace, 'src'))).sort()).toEqual(['count.mjs', 'draft.mjs'])
    expect(await read(source)).toEqual(Buffer.from('export const count = 102\n'))
    expect(await read(draft)).toEqual(Buffer.from('export const untracked = true\n'))
  }
  return { config, git, base, middle, tip, ref, previous, steps, preserved }
}

function locate({ events, birth }, inputId) {
  const rows = events.filter(({ fact }) => fact.inputId === inputId)
  const start = rows.find(({ fact }) => fact.type === 'turn/start').revision
  const end = rows.find(({ fact }) => fact.type === 'turn/end')
  expect(end.fact).toMatchObject({ inputId, start })
  expect(end.revision).toBeGreaterThan(start)
  return { sessionId, birth, start, inputId }
}

// Leave the last turn without a terminal fact, as a second writer could after losing its process.
async function startUnfinishedTurn(config, head) {
  return withResource(await localWorkspace(config.workspace, config), async (ws) =>
    withResource(await ws.location(sessionId).writer(true), async (log) => {
      const journal = commitLogJournal(log)
      const detach = journal.subscribe(() => {})
      const inputId = 'unfinished'
      try {
        const admission = await journal.append(head, {
          type: 'input/admitted',
          inputId,
          text: 'Keep working.',
        })
        const row = await journal.append(admission.revision, { type: 'turn/start', inputId })
        return { inputId, start: row.revision }
      } finally {
        detach()
      }
    }),
  )
}

describe.runIf(runtime)('Desktop turn/changes', () => {
  let scratch, repo, host, opened, first, empty, last
  const changes = (query) => host.request('turn/changes', query)
  const preview = ({ revision, parent }) =>
    host.request('rewind/preview', { sessionId, query: { revision, target: parent } })
  const apply = ({ revision, target, digest }) =>
    host.request('rewind/apply', { sessionId, query: { revision, target, digest } })

  beforeAll(async () => {
    scratch = await mkdtempDisposable(path.join(await realpath(tmpdir()), 'neo-turn-changes-'))
    repo = await fixture(scratch)
    host = await createDesktopHost(repo.config, () => {})
    opened = await host.request('open', { sessionId })
    expect(opened).toMatchObject({ proposal: repo.ref, writable: true, completedCount: 3, pending: [] })
    expect(opened.birth).toMatch(/^[a-f0-9]{64}$/)
    first = locate(opened, 'first')
    empty = locate(opened, 'explain')
    last = locate(opened, 'last')
  }, 90000)

  afterEach(async () => {
    await repo.preserved()
  })

  afterAll(async () => {
    try {
      await host?.close()
    } finally {
      vi.unstubAllEnvs()
      await scratch?.remove()
    }
  })

  it('shows each turn from its first parent through its last edit, even after later commits', async () => {
    const { base, middle, tip, git } = repo
    const earlier = await changes(first)
    expect(earlier).toMatchObject({
      currentRevision: tip,
      parent: base,
      revision: middle,
      version: expect.any(String),
      statistics: { files: 2, insertions: 3, deletions: 1, binary: 0 },
      files: [
        { path: source, status: 'M', insertions: 2, deletions: 1 },
        { path: draft, status: 'A', insertions: 1, deletions: 0 },
      ],
      canRewind: false,
    })
    const latest = await changes(last)
    expect(latest).toMatchObject({
      parent: middle,
      revision: tip,
      version: expect.any(String),
      statistics: { files: 3, insertions: 2, deletions: 3, binary: 0 },
      files: [
        { path: source, status: 'M', insertions: 1, deletions: 2 },
        { path: draft, status: 'D', insertions: 0, deletions: 1 },
        { path: added, status: 'A', insertions: 1, deletions: 0 },
      ],
      canRewind: true,
    })
    expect(earlier.version).not.toBe(latest.version)
    for (const [anchor, paths] of [[first, [source, draft]], [last, [source, draft, added]]]) {
      const results = opened.events.filter(row => row.fact.type === 'tool/result' && row.fact.start === anchor.start)
      const patch = results.find(row => row.fact.callId === 'patch')
      expect(patch.editTargets.map(t => t.path).sort()).toEqual(paths.slice().sort())
      expect(results.find(row => row.fact.callId === 'edit').editTargets).toEqual([{ path: source }])
      expect(results.find(row => row.fact.callId === 'read').editTargets).toBeUndefined()
    }
    for (const [anchor, summary] of [
      [first, earlier],
      [last, latest],
    ]) {
      const { version, parent, revision } = summary
      const detail = await changes({ ...anchor, path: source, version })
      expect(detail.diff).toBe(git('diff', '--full-index', parent, revision, '--', source) + '\n')
    }
    await expect(preview(earlier)).rejects.toMatchObject({ code: 'STALE_PROPOSAL' })
    expect(await preview(latest)).toMatchObject({
      revision: tip,
      target: middle,
      digest: expect.stringMatching(/^[a-f0-9]{64}$/),
      files: [
        { path: source, status: 'M' },
        { path: draft, status: 'A' },
        { path: added, status: 'D' },
      ],
    })
  }, 60000)

  it('returns null for the completed turn between edits', async () => {
    expect(await changes(empty)).toBeNull()
  })

  it('checks the session birth, start and input ID against the selected turn', async () => {
    const end = opened.events.find(({ fact }) => fact.type === 'turn/end' && fact.inputId === first.inputId)
    expect(await changes(first)).toMatchObject({ revision: repo.middle })
    for (const wrong of [
      { birth: '0'.repeat(64) },
      { start: last.start },
      { inputId: last.inputId },
      { start: end.revision },
    ]) {
      await expect(changes({ ...first, ...wrong })).rejects.toMatchObject({ code: expect.any(String) })
    }
  }, 30000)

  it('rejects cross-turn versions, unrelated paths and caller-supplied Git ranges', async () => {
    const { base, middle, steps } = repo
    const { version } = await changes(first)
    const detail = { ...first, path: source, version }
    const other = await changes(last)
    await expect(changes({ ...detail, version: other.version })).rejects.toMatchObject({
      code: 'REVIEW_CHANGED',
    })
    await expect(changes({ ...detail, path: added })).rejects.toMatchObject({ code: 'REVIEW_CHANGED' })
    await expect(changes({ ...first, path: source })).rejects.toMatchObject({ code: expect.any(String) })

    // Even authentic commits and operations must come from the host's verified journal.
    for (const request of [first, detail]) {
      for (const extra of [{ parent: base }, { revision: middle }, { steps }]) {
        await expect(changes({ ...request, ...extra })).rejects.toMatchObject({ code: expect.any(String) })
      }
    }
  }, 30000)

  it('refuses to overwrite subsequent edits using a genuine earlier rewind confirmation', async () => {
    await expect(apply(repo.previous)).rejects.toMatchObject({ code: 'STALE_PROPOSAL' })
  }, 30000)

  it('keeps review and rewind tied to the original selected proposal', async () => {
    const undo = await preview({ revision: repo.tip, parent: repo.middle })
    await host.request('open', { sessionId: 'other-session' })
    try {
      await expect(apply(undo)).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
      await expect(changes(last)).rejects.toMatchObject({ code: 'VIEW_REPLACED' })
    } finally {
      await host.request('open', { sessionId })
    }
  }, 30000)

  it('disables rewind while a subsequent turn has a start but no end', async () => {
    const undo = await preview({ revision: repo.tip, parent: repo.middle })
    const active = await startUnfinishedTurn(repo.config, opened.headRevision)
    try {
      const busy = await host.request('open', { sessionId })
      expect(busy.unconfirmed).toMatchObject(active)
      await expect(apply(undo)).rejects.toMatchObject({ code: 'SESSION_BUSY' })
      expect(await changes(last)).toMatchObject({ revision: repo.tip, canRewind: false })
      await expect(changes({ sessionId, birth: busy.birth, ...active })).rejects.toMatchObject({
        code: expect.any(String),
      })
    } finally {
      await host.request('acknowledge', { sessionId, ...active })
    }
  }, 30000)
})
