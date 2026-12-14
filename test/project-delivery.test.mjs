import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, mkdtempDisposable, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { newProposalBinding, openGitProposal } from '@ih-neo/git-workspace'
import { expect, it, onTestFinished, vi } from 'vitest'
import { workspaceDeliveries } from '../packages/local-session/src/deliveries.mjs'
import { projectDeliveries } from '../packages/local-session/src/project-delivery.mjs'
import { projectSources } from '../packages/local-session/src/project-sources.mjs'
import { withResource } from '../packages/local-session/src/resource.mjs'
import { openRuntime } from '../packages/local-session/src/runtime-modules.mjs'

const runtime = process.env.IH_AUDIT_GATEWAY
const hash = (value) => createHash('sha256').update(value).digest('hex')
const pathKey = (value) => (process.platform === 'win32' ? value.toLowerCase() : value)
const sessionId = 'same-session'
const file = 'same.txt'
const base = 'original\nsecond\nthird\n'
const otherOriginal = 'a different original\n'
const result = base.replace('original', 'proposed')
const unavailable = { code: 'PROJECT_SOURCE_UNAVAILABLE' }
const signal = new AbortController().signal

async function repository(cwd, existingOther) {
  const git = (...args) =>
    execFileSync(
      'git',
      [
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
        cwd,
        windowsHide: true,
        encoding: 'utf8',
        timeout: 15000,
        env: {
          PATH: process.env.PATH,
          SystemRoot: process.env.SystemRoot,
          HOME: cwd,
          USERPROFILE: cwd,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
          GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
        },
      },
    ).trimEnd()
  git('init', '-q', '--template=', '--initial-branch=fixture')
  await writeFile(path.join(cwd, file), base)
  if (existingOther) await writeFile(path.join(cwd, 'other.txt'), otherOriginal)
  git('add', '--', file, ...(existingOther ? ['other.txt'] : []))
  git('commit', '-qm', 'base')
  return git
}

// Fixed trees, parent, author and timestamps make the proposal SHA and review version identical.
async function populate(folder, binding, note) {
  const { git, path: cwd } = folder
  await writeFile(path.join(cwd, file), result)
  git('add', '--', file)
  git('update-index', '--add', '--cacheinfo', '100644', git('rev-parse', ':' + file), 'other.txt')
  const tip = git('commit-tree', git('write-tree'), '-p', binding.base, '-m', 'proposal')
  git('update-ref', binding.ref.replace('/proposals/', '/bases/'), binding.base)
  git('update-ref', binding.ref, tip)
  git('read-tree', 'HEAD')
  await writeFile(path.join(cwd, file), base + note)
  return openGitProposal(cwd, binding)
}

async function fixture({ pair = false, existingOther = false } = {}) {
  const temp = await mkdtempDisposable(path.join(tmpdir(), 'neo-delivery-'))
  const home = await realpath(temp.path)
  // Git consults checkout settings during preview. Keep these lookups inside the fixture too.
  for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME']) vi.stubEnv(key, home)
  let load
  onTestFinished(async () => {
    vi.unstubAllEnvs()
    await load?.close()
    await temp.remove()
  })
  const sessionsRoot = path.join(home, 'sessions')
  const project = randomUUID()
  async function folder(relative, git = true) {
    const directory = path.join(home, relative)
    await mkdir(directory, { recursive: true })
    const info = await stat(directory, { bigint: true })
    const directoryId = hash(info.dev + ':' + info.ino)
    const key = pathKey(directory)
    const state = path.join(sessionsRoot, hash(key))
    const id = hash(JSON.stringify([key, directoryId, pathKey(state)]))
    const run = git && (await repository(directory, existingOther))
    return { id, directoryId, path: directory, project, state, git: run }
  }
  const main = await folder('main')
  const left = await folder('left/repo')
  const right = pair && (await folder('right/repo'))
  const plain = await folder('plain', false)
  const catalog = {
    id: project,
    primaryFolderId: main.id,
    folders: [main, left, plain, right].filter(Boolean),
  }
  const roots = projectSources({
    owner: main.id,
    workspace: main.path,
    directoryId: main.directoryId,
    lookup: async () => catalog,
    assertWorkspace: async () => {},
  })
  const header = {
    workspace: pathKey(main.path),
    directoryId: main.directoryId,
    proposal: await newProposalBinding(main.path),
    projectSources: await roots.capture({ proposal: true }),
  }
  const saved = (folder) => header.projectSources.roots.find((r) => r.id === folder.id)
  const journal = { header, birth: hash('first') }
  const location = (id) => ({
    async read() {
      expect(id).toBe(sessionId)
      return {
        header: () => structuredClone(journal.header),
        records: () => [{ digest: journal.birth }],
        close() {},
      }
    },
  })
  const options = { sessionsRoot, location, roots, owner: main.id }
  async function native() {
    load = await openRuntime(runtime)
    return load('session-commit-log')
  }
  return { main, left, right, plain, catalog, header, saved, journal, options, native }
}

it('requires an explicit captured Git source and a proposal session, even for a retained service', async () => {
  const { main, left, plain, catalog, header, saved, journal, options } = await fixture()
  const { forSource } = projectDeliveries(options)
  for (const id of [undefined, main.id, 'repo', left.path, left.directoryId, hash('new')])
    await expect(forSource(sessionId, id)).rejects.toMatchObject(unavailable)
  await expect(forSource(sessionId, plain.id)).rejects.toMatchObject({ code: 'NO_PROPOSAL' })
  const service = await forSource(sessionId, left.id)
  await expect(service.prepare('other', { all: true })).rejects.toMatchObject(unavailable)
  journal.header = { ...header, proposal: undefined }
  await expect(service.prepare(sessionId, { all: true })).rejects.toMatchObject({ code: 'NO_PROPOSAL' })
  await expect(service.confirm(sessionId, { all: true, confirm: hash('unverified') })).rejects.toMatchObject({
    code: 'NO_PROPOSAL',
  })
  journal.header = { ...header, projectSources: await options.roots.capture({ proposal: false }) }
  await expect(forSource(sessionId, left.id)).rejects.toMatchObject({ code: 'NO_PROPOSAL' })
  journal.header = { ...header, projectSources: { ...header.projectSources, roots: [saved(plain)] } }
  await expect(service.get(sessionId)).rejects.toMatchObject(unavailable)
  journal.header = header
  catalog.folders = [main, plain]
  await expect(service.get(sessionId)).rejects.toMatchObject(unavailable)
  catalog.folders.push({ ...left, project: randomUUID() })
  await expect(service.preview(sessionId, { all: true })).rejects.toMatchObject(unavailable)
  catalog.folders = [main, left]
  await rename(left.path, left.path + '-parked')
  await mkdir(left.path)
  await expect(service.prepare(sessionId, { all: true })).rejects.toMatchObject(unavailable)
}, 30000)

it.skipIf(!runtime)(
  'binds previews and originals to the selected repository and sharing session',
  async () => {
    const { main, left, right, saved, journal, options, native } = await fixture({ pair: true })
    const storage = await native()
    const a = await populate(left, saved(left).proposal, 'left note\n')
    const b = await populate(right, saved(right).proposal, 'right note\n')
    const { version, revision } = await a.review({})
    expect(await b.review({})).toMatchObject({ version, revision })
    const { forSource } = projectDeliveries({ ...options, storage })
    const first = await forSource(sessionId, left.id)
    const second = await forSource(sessionId, right.id)
    const selection = { version, paths: [file] }
    const other = await second.preview(sessionId, selection, signal)
    expect(other).toMatchObject({ workspace: right.path, ref: saved(right).proposal.ref, canApply: true })
    const selected = await options.roots.resolve(journal.header, left.id)
    const mismatched = await projectDeliveries({
      ...options,
      storage,
      roots: { resolve: async () => ({ ...selected, proposal: b }) },
    }).forSource(sessionId, left.id)
    await expect(mismatched.preview(sessionId, { version, paths: ['other.txt'] })).rejects.toMatchObject({
      code: 'DELIVERY_STORE_MISMATCH',
    })
    const index = await readFile(path.join(left.path, '.git', 'index'))
    const primarySource = vi.fn(async () => a)
    const standard = workspaceDeliveries({
      storage,
      root: path.join(left.state, '.deliveries', left.directoryId),
      directoryId: left.directoryId,
      source: primarySource,
    })
    const ordinary = await standard.preview(sessionId, selection, signal)
    const receipt = await withResource(await first.prepare(sessionId, selection, signal), async (view) => {
      const { id } = view.summary
      expect(view.summary).toMatchObject({
        sourceId: left.id,
        workspace: left.path,
        ref: saved(left).proposal.ref,
        canApply: true,
      })
      expect(new Set([other.id, ordinary.id, id]).size).toBe(3)
      expect(await view.diff(file, signal)).toContain('+proposed')
      expect(await readFile(path.join(left.path, file), 'utf8')).toBe(base + 'left note\n')
      const args = { ...selection, confirm: id }
      await expect(second.confirm(sessionId, args, signal, view)).rejects.toMatchObject({
        code: 'DELIVERY_PREVIEW_REQUIRED',
      })
      await expect(
        first.confirm(sessionId, { ...args, confirm: other.id }, signal, view),
      ).rejects.toMatchObject({ code: 'DELIVERY_TARGET_CHANGED' })
      await expect(
        first.confirm(sessionId, { ...args, paths: ['other.txt'] }, signal, view),
      ).rejects.toMatchObject({ code: 'DELIVERY_SELECTION_MISMATCH' })
      await expect(standard.confirm(sessionId, args, signal, view)).rejects.toMatchObject({
        code: 'DELIVERY_TARGET_CHANGED',
      })
      expect(await first.get(sessionId)).toBeNull()
      return first.confirm(sessionId, args, signal, view)
    })
    expect(receipt).toMatchObject({ status: 'applied', sessionId, sourceId: left.id })
    expect(await readFile(path.join(left.path, file), 'utf8')).toBe(result + 'left note\n')
    await expect(stat(path.join(left.path, 'other.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await readFile(path.join(right.path, file), 'utf8')).toBe(base + 'right note\n')
    expect(await readFile(path.join(main.path, file), 'utf8')).toBe(base)
    expect(await readFile(path.join(left.path, '.git', 'index'))).toEqual(index)
    expect(left.git('rev-parse', 'HEAD')).toBe(saved(left).proposal.base)
    const reopened = await projectDeliveries({ ...options, storage }).forSource(sessionId, left.id)
    expect(await reopened.get(sessionId, undefined, true)).toMatchObject({
      id: receipt.id,
      receipt: receipt.receipt,
      current: [{ path: file, state: 'matches-result' }],
    })
    expect(await reopened.original(sessionId, receipt.id, file)).toEqual(Buffer.from(base + 'left note\n'))
    expect(await reopened.confirm(sessionId, { ...selection, confirm: receipt.id })).toMatchObject({
      replayed: true,
      receipt: receipt.receipt,
    })
    for (const service of [second, standard]) {
      expect(await service.get(sessionId)).toBeNull()
      expect(await service.get(sessionId, receipt.id)).toBeNull()
      await expect(service.original(sessionId, receipt.id, file)).rejects.toMatchObject({
        code: 'DELIVERY_ORIGINAL_UNAVAILABLE',
      })
    }
    const next = await standard.preview(sessionId, { paths: ['other.txt'] })
    const own = await standard.confirm(sessionId, { paths: ['other.txt'], confirm: next.id })
    // Both writers append to the same physical log. Each sees its own latest receipt only.
    expect(own.receipt.sequence).toBe(receipt.receipt.sequence + 2)
    primarySource.mockClear().mockRejectedValue(Error('offline'))
    expect((await standard.get(sessionId)).id).toBe(own.id)
    expect(primarySource).not.toHaveBeenCalled()
    expect((await first.get(sessionId)).id).toBe(receipt.id)
    expect(await first.get(sessionId, own.id)).toBeNull()
    journal.birth = hash('replacement')
    await expect(first.original(sessionId, receipt.id, file)).rejects.toMatchObject(unavailable)
    const replacement = await forSource(sessionId, left.id)
    expect(await replacement.get(sessionId)).toBeNull()
    await expect(replacement.original(sessionId, receipt.id, file)).rejects.toMatchObject({
      code: 'DELIVERY_ORIGINAL_UNAVAILABLE',
    })
  },
  90000,
)

// Revoke only once the native writer has committed the originals and the issued receipt.
function revokeAfterBackup(storage, revoke) {
  return {
    ...storage,
    async createCommitLog(options, initial) {
      const writer = await storage.createCommitLog(options, initial)
      return {
        close: () => writer.close(),
        records: () => writer.records(),
        writeSidecar: (bytes) => writer.writeSidecar(bytes),
        async append(data) {
          const record = await writer.append(data)
          await revoke()
          return record
        },
      }
    },
  }
}

it.skipIf(!runtime)(
  'rechecks a retained plan under the writer and after the durable backup',
  async () => {
    const { main, left, catalog, journal, saved, options, native } = await fixture()
    const storage = await native()
    await populate(left, saved(left).proposal, 'local\n')
    const primaryWriter = {
      root: path.join(left.state, '.deliveries', left.directoryId),
      sessionId: 'worktree',
      lease: { deadlineMs: 0 },
    }
    let issued = false,
      lockError
    const controlled = revokeAfterBackup(storage, async () => {
      issued = true
      try {
        const competing = await storage.openCommitLog(primaryWriter, 'write')
        await competing.close()
      } catch (error) {
        lockError = error.name
      }
      catalog.folders = [main]
    })
    const { forSource } = projectDeliveries({ ...options, storage: controlled })
    const service = await forSource(sessionId, left.id)
    const view = await service.prepare(sessionId, { all: true }, signal)
    const args = { all: true, confirm: view.summary.id }
    const confirm = () => service.confirm(sessionId, args, signal, view)
    await withResource(view, async () => {
      const birth = journal.birth
      journal.birth = hash('new session with the same name and refs')
      await expect(confirm()).rejects.toMatchObject(unavailable)
      const replacement = await forSource(sessionId, left.id)
      expect((await replacement.preview(sessionId, { all: true })).id).not.toBe(args.confirm)
      journal.birth = birth
      catalog.folders = [main]
      await expect(view.diff(file, signal)).rejects.toMatchObject(unavailable)
      await expect(confirm()).rejects.toMatchObject(unavailable)
      expect(issued).toBe(false)
      catalog.folders = [main, left]
      await expect(confirm()).rejects.toMatchObject(unavailable)
      expect(issued).toBe(true)
      expect(lockError).toBe('SessionLockConflictError')
      await expect(service.get(sessionId, args.confirm, true)).rejects.toMatchObject(unavailable)
      await expect(service.original(sessionId, args.confirm, file)).rejects.toMatchObject(unavailable)
    })
    expect(await readFile(path.join(left.path, file), 'utf8')).toBe(base + 'local\n')
    await expect(stat(path.join(left.path, 'other.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    catalog.folders = [main, left]
    await expect(confirm()).rejects.toMatchObject({ code: 'DELIVERY_PREVIEW_REQUIRED' })
    expect(await service.get(sessionId, args.confirm, true)).toMatchObject({
      phase: 'issued',
      status: 'unconfirmed',
      current: [{ state: 'original' }, { state: 'original' }],
    })
  },
  60000,
)

it.skipIf(!runtime || process.platform !== 'win32').each(['apply', 'revoke'])(
  'checks two existing files through Windows PowerShell and Git on %s',
  async (action) => {
    const { main, left, catalog, saved, options, native } = await fixture({ existingOther: true })
    const storage = await native()
    const revoked = action === 'revoke'
    const target = revoked
      ? revokeAfterBackup(storage, () => {
          catalog.folders = [main]
        })
      : storage
    await populate(left, saved(left).proposal, 'local\n')
    const index = await readFile(path.join(left.path, '.git', 'index'))
    const service = await projectDeliveries({ ...options, storage: target }).forSource(sessionId, left.id)
    const view = await service.prepare(sessionId, { all: true }, signal)
    const { id } = view.summary
    await withResource(view, async () => {
      expect(view.summary.files).toMatchObject([
        { path: 'other.txt', action: 'modify', state: 'ready' },
        { path: file, action: 'modify', state: 'ready' },
      ])
      const confirmation = service.confirm(sessionId, { all: true, confirm: id }, signal, view)
      if (revoked) {
        await expect(confirmation).rejects.toMatchObject(unavailable)
        await expect(service.get(sessionId, id)).rejects.toMatchObject(unavailable)
      } else {
        await expect(confirmation).resolves.toMatchObject({ id, status: 'applied', nativeExit: 0 })
      }
    })
    expect(await readFile(path.join(left.path, '.git', 'index'))).toEqual(index)
    expect(left.git('rev-parse', 'HEAD')).toBe(saved(left).proposal.base)
    // Restore membership only for inspecting the durable receipt and both original images.
    if (revoked) catalog.folders = [main, left]
    const state = revoked ? 'original' : 'matches-result'
    expect(await service.get(sessionId, id, true)).toMatchObject({
      phase: revoked ? 'issued' : 'settled',
      status: revoked ? 'unconfirmed' : 'applied',
      current: [
        { path: 'other.txt', state },
        { path: file, state },
      ],
    })
    for (const [name, before, after] of [
      ['other.txt', otherOriginal, result],
      [file, base + 'local\n', result + 'local\n'],
    ]) {
      expect(await readFile(path.join(left.path, name), 'utf8')).toBe(revoked ? before : after)
      expect(await service.original(sessionId, id, name)).toEqual(Buffer.from(before))
    }
  },
  60000,
)
